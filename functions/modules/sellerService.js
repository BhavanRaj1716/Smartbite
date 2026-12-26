const crypto = require("node:crypto");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");

const MAX_FAILED_PICKUP_ATTEMPTS = 5;
const PICKUP_LOCKOUT_MS = 2 * 60 * 1000;
const MAX_ITEM_STOCK = 10_000;

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function formatWait(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

async function markOrderReady(db, { orderId, shopId }) {
  const orderRef = db.collection("orders").doc(orderId);
  return db.runTransaction(async (transaction) => {
    const order = await transaction.get(orderRef);
    if (!order.exists || order.get("shopId") !== shopId) {
      throw new HttpsError("not-found", "Order not found in this shop.");
    }
    if (order.get("status") !== "Confirmed" || order.get("paymentStatus") !== "SUCCESS") {
      throw new HttpsError("failed-precondition", "Only a confirmed paid order can be marked ready.");
    }
    transaction.update(orderRef, {
      status: "Ready",
      readyAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { status: "Ready" };
  });
}

async function collectOrder(db, { shopId, pickupQrToken, pickupCode }) {
  const hasQr = typeof pickupQrToken === "string" && pickupQrToken.trim().length > 0;
  const hasCode = typeof pickupCode === "string" && pickupCode.trim().length > 0;
  if (!hasQr && !hasCode) {
    throw new HttpsError("invalid-argument", "Scan the customer's QR code or enter their 6-digit code.");
  }

  const isQr = hasQr;
  const normalizedQr = hasQr ? pickupQrToken.trim() : "";
  const normalizedCode = hasCode ? pickupCode.trim().replace(/\s+/g, "") : "";
  if (isQr && normalizedQr.length < 32) {
    throw new HttpsError("invalid-argument", "Could not read that QR code. Scan again or enter the 6-digit code.");
  }
  if (!isQr && !/^\d{6}$/.test(normalizedCode)) {
    throw new HttpsError("invalid-argument", "Enter the 6 digits shown under the customer's QR code.");
  }

  const submittedHash = hash(isQr ? normalizedQr : normalizedCode);
  const lookupRef = db.collection(isQr ? "pickupTokens" : "pickupCodes").doc(submittedHash);
  const limitRef = db.collection("pickupAttemptLimits").doc(shopId);

  const outcome = await db.runTransaction(async (transaction) => {
    const [limitSnap, lookupSnap] = await Promise.all([
      transaction.get(limitRef),
      transaction.get(lookupRef),
    ]);
    const nowMs = Date.now();
    const lockedUntilMs = limitSnap.get("lockedUntil")?.toMillis?.() ?? 0;
    if (lockedUntilMs > nowMs) {
      return {
        ok: false,
        code: "resource-exhausted",
        message: `Too many wrong codes. Wait ${formatWait(lockedUntilMs - nowMs)} and try again.`,
      };
    }

    const recordFailure = (code, message) => {
      const prevFailures = lockedUntilMs > 0 && lockedUntilMs <= nowMs
        ? 0
        : (limitSnap.get("failedAttempts") ?? 0);
      const nextFailures = prevFailures + 1;
      if (nextFailures >= MAX_FAILED_PICKUP_ATTEMPTS) {
        transaction.set(limitRef, {
          failedAttempts: 0,
          lockedUntil: Timestamp.fromMillis(nowMs + PICKUP_LOCKOUT_MS),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return {
          ok: false,
          code: "resource-exhausted",
          message: `Too many wrong codes. Wait ${formatWait(PICKUP_LOCKOUT_MS)} and try again.`,
        };
      }
      transaction.set(limitRef, {
        failedAttempts: nextFailures,
        lockedUntil: null,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { ok: false, code, message };
    };

    if (!lookupSnap.exists) {
      return recordFailure(
        "not-found",
        "That code didn't match an active order. Check the customer's phone and try again.",
      );
    }
    if (lookupSnap.get("shopId") !== shopId) {
      return recordFailure(
        "not-found",
        "That order is for another shop. Ask the customer to check their shop name.",
      );
    }

    const orderId = lookupSnap.get("orderId");
    const orderRef = db.collection("orders").doc(orderId);
    const secretRef = db.collection("pickupSecrets").doc(orderId);
    const [orderSnap, secretSnap] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(secretRef),
    ]);
    if (!orderSnap.exists || orderSnap.get("shopId") !== shopId) {
      return recordFailure(
        "not-found",
        "Order not found for your shop. Check the customer's phone and try again.",
      );
    }

    const order = orderSnap.data();
    if (order.status !== "Ready") {
      if (order.status === "Collected") {
        return recordFailure(
          "failed-precondition",
          "This order was already picked up. Check the customer's order number.",
        );
      }
      if (order.status === "Confirmed") {
        return recordFailure(
          "failed-precondition",
          "This order isn't Ready yet. Tap Mark Ready on the order first, then try again.",
        );
      }
      return recordFailure(
        "failed-precondition",
        "This order can't be picked up right now. Check the order list.",
      );
    }

    if (isQr && order.pickupQrTokenHash !== submittedHash) {
      return recordFailure(
        "failed-precondition",
        "That QR code is no longer valid. Ask the customer to refresh their order.",
      );
    }
    if (!isQr && (!secretSnap.exists || secretSnap.get("pickupCodeHash") !== submittedHash)) {
      return recordFailure(
        "failed-precondition",
        "That 6-digit code is no longer valid. Ask the customer to refresh their order.",
      );
    }

    transaction.update(orderRef, {
      status: "Collected",
      pickupQrToken: null,
      pickupQrTokenHash: null,
      collectedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (typeof order.pickupQrTokenHash === "string" && order.pickupQrTokenHash) {
      transaction.delete(db.collection("pickupTokens").doc(order.pickupQrTokenHash));
    }
    if (secretSnap.exists) {
      const secretCodeHash = secretSnap.get("pickupCodeHash");
      if (typeof secretCodeHash === "string" && secretCodeHash) {
        transaction.delete(db.collection("pickupCodes").doc(secretCodeHash));
      }
      transaction.delete(secretRef);
    }
    transaction.set(limitRef, {
      failedAttempts: 0,
      lockedUntil: null,
      updatedAt: FieldValue.serverTimestamp(),
    });

    return {
      ok: true,
      result: {
        status: "Collected",
        orderId,
        shortToken: order.shortToken ?? null,
        name: order.name ?? "Customer",
        items: (order.items ?? []).map((item) => ({ name: item.name, quantity: item.quantity })),
      },
    };
  });

  if (!outcome.ok) {
    throw new HttpsError(outcome.code, outcome.message);
  }
  return outcome.result;
}

async function updateItemStock(db, { shopId, itemId, delta }) {
  if (typeof itemId !== "string" || !itemId) {
    throw new HttpsError("invalid-argument", "Choose an item to update.");
  }
  if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > MAX_ITEM_STOCK) {
    throw new HttpsError("invalid-argument", "Enter how many to add or remove (a whole number, not 0).");
  }
  const itemRef = db.collection("items").doc(itemId);
  return db.runTransaction(async (transaction) => {
    const itemSnap = await transaction.get(itemRef);
    if (!itemSnap.exists || itemSnap.get("shopId") !== shopId) {
      throw new HttpsError("not-found", "This item was not found in your shop.");
    }
    const currentStock = itemSnap.get("stock");
    const reserved = itemSnap.get("reserved") ?? 0;
    if (
      !Number.isSafeInteger(currentStock)
      || currentStock < 0
      || !Number.isSafeInteger(reserved)
      || reserved < 0
    ) {
      throw new HttpsError("failed-precondition", "Stock couldn't be updated right now. Try again shortly.");
    }
    const nextStock = currentStock + delta;
    if (!Number.isSafeInteger(nextStock) || nextStock > MAX_ITEM_STOCK) {
      throw new HttpsError("invalid-argument", `Stock can't go above ${MAX_ITEM_STOCK}. Enter a smaller amount.`);
    }
    if (nextStock < 0) {
      throw new HttpsError(
        "failed-precondition",
        `Only ${currentStock} in stock right now. Enter a smaller number to remove.`,
      );
    }
    if (nextStock < reserved) {
      throw new HttpsError(
        "failed-precondition",
        `${reserved} ${reserved === 1 ? "is" : "are"} held by customers paying right now. Keep at least ${reserved} in stock.`,
      );
    }
    transaction.update(itemRef, {
      stock: nextStock,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { itemId, stock: nextStock, reserved, available: nextStock - reserved, delta };
  });
}

async function createWalkInBill(db, { shopId, uid, items, paymentMethod }) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 12) {
    throw new HttpsError("invalid-argument", "A bill must contain between 1 and 12 different items.");
  }
  if (!["Cash", "Shop UPI"].includes(paymentMethod)) {
    throw new HttpsError("invalid-argument", "Choose Cash or Shop UPI paid outside the app.");
  }
  const seen = new Set();
  for (const item of items) {
    if (
      typeof item?.itemId !== "string"
      || !Number.isSafeInteger(item.quantity)
      || item.quantity < 1
      || item.quantity > 50
      || seen.has(item.itemId)
    ) {
      throw new HttpsError("invalid-argument", "Each item needs a unique ID and quantity from 1 to 50.");
    }
    seen.add(item.itemId);
  }

  const billRef = db.collection("bills").doc();
  const itemRefs = items.map((item) => db.collection("items").doc(item.itemId));
  const shopRef = db.collection("shops").doc(shopId);
  return db.runTransaction(async (transaction) => {
    const [shop, ...snapshots] = await Promise.all([
      transaction.get(shopRef),
      ...itemRefs.map((ref) => transaction.get(ref)),
    ]);
    if (!shop.exists || shop.get("active") !== true) {
      throw new HttpsError("failed-precondition", "This shop is not active.");
    }
    let totalPaise = 0;
    const billItems = snapshots.map((snapshot, index) => {
      const requested = items[index];
      const item = snapshot.data();
      if (!snapshot.exists || item.shopId !== shopId || item.active === false) {
        throw new HttpsError("failed-precondition", "An item is unavailable from this shop.");
      }
      const reserved = item.reserved ?? 0;
      if (
        !Number.isSafeInteger(item.stock)
        || !Number.isSafeInteger(reserved)
        || item.stock - reserved < requested.quantity
      ) {
        throw new HttpsError("failed-precondition", `${item.name ?? "An item"} does not have enough unreserved stock.`);
      }
      if (!Number.isSafeInteger(item.pricePaise) || item.pricePaise < 1) {
        throw new HttpsError("failed-precondition", "An item price is not configured correctly.");
      }
      totalPaise += item.pricePaise * requested.quantity;
      if (!Number.isSafeInteger(totalPaise) || totalPaise > 10_000_000) {
        throw new HttpsError("invalid-argument", "The bill total is outside the supported range.");
      }
      return {
        itemId: requested.itemId,
        name: item.name,
        quantity: requested.quantity,
        unitPricePaise: item.pricePaise,
      };
    });

    snapshots.forEach((snapshot, index) => {
      transaction.update(itemRefs[index], { stock: snapshot.get("stock") - items[index].quantity });
    });
    transaction.create(billRef, {
      shopId,
      sellerUid: uid,
      items: billItems,
      totalPaise,
      currency: "INR",
      paymentMethod,
      paidOutsideApp: true,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { billId: billRef.id, totalPaise };
  });
}

module.exports = { collectOrder, createWalkInBill, markOrderReady, updateItemStock };

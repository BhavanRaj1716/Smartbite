const crypto = require("node:crypto");
const { FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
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

async function collectOrder(db, { shopId, pickupQrToken }) {
  if (typeof pickupQrToken !== "string" || pickupQrToken.length < 32) {
    throw new HttpsError("invalid-argument", "Scan or enter the order QR value.");
  }
  const pickupTokenRef = db.collection("pickupTokens").doc(hash(pickupQrToken));
  return db.runTransaction(async (transaction) => {
    const pickupToken = await transaction.get(pickupTokenRef);
    if (!pickupToken.exists || pickupToken.get("shopId") !== shopId) {
      throw new HttpsError("not-found", "Pickup code is not valid for this shop.");
    }
    const orderId = pickupToken.get("orderId");
    const orderRef = db.collection("orders").doc(orderId);
    const order = await transaction.get(orderRef);
    if (!order.exists || order.get("shopId") !== shopId) {
      throw new HttpsError("not-found", "Order not found in this shop.");
    }
    if (
      order.get("status") !== "Ready"
      || order.get("pickupQrTokenHash") !== hash(pickupQrToken)
    ) {
      throw new HttpsError("failed-precondition", "This pickup code is invalid or already used.");
    }
    transaction.update(orderRef, {
      status: "Collected",
      pickupQrToken: null,
      pickupQrTokenHash: null,
      collectedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.delete(pickupTokenRef);
    return { status: "Collected" };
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

module.exports = { collectOrder, createWalkInBill, markOrderReady };

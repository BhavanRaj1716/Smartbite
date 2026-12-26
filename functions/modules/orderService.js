const crypto = require("node:crypto");
const { randomBytes, randomInt } = require("node:crypto");
const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");

const ORDER_LIMIT = 12;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_ORDERS_PER_WINDOW = 5;
const CASHFREE_MIN_EXPIRY_MS = 15 * 60 * 1000;
const RESERVATION_EXPIRY_MS = 20 * 60 * 1000;
const PICKUP_CODE_GENERATION_ATTEMPTS = 10;

function makePickupCode() {
  return randomInt(100000, 1000000).toString();
}

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function makePrivateToken() {
  return randomBytes(32).toString("base64url");
}

function validateOrderInput({ shopId, slotId, items, idempotencyKey }) {
  if (typeof shopId !== "string" || !shopId || typeof slotId !== "string" || !slotId) {
    throw new HttpsError("invalid-argument", "Choose a shop and pickup slot.");
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > ORDER_LIMIT) {
    throw new HttpsError("invalid-argument", `An order must contain 1 to ${ORDER_LIMIT} different items.`);
  }
  if (!/^[\w-]{16,80}$/.test(idempotencyKey ?? "")) {
    throw new HttpsError("invalid-argument", "A valid checkout request key is required.");
  }
  const seen = new Set();
  for (const item of items) {
    if (
      typeof item?.itemId !== "string"
      || !item.itemId
      || !Number.isSafeInteger(item.quantity)
      || item.quantity < 1
      || item.quantity > 50
      || seen.has(item.itemId)
    ) {
      throw new HttpsError("invalid-argument", "Each item needs a unique ID and quantity from 1 to 50.");
    }
    seen.add(item.itemId);
  }
}

async function reserveOrder(db, input) {
  const {
    uid,
    shopId,
    slotId,
    items,
    idempotencyKey,
    customerName,
    customerEmail,
    customerPhone,
  } = input;
  validateOrderInput(input);

  const nowMs = Date.now();
  const id = randomBytes(16).toString("hex");
  const privateToken = makePrivateToken();
  const orderRef = db.collection("orders").doc(id);
  const slotRef = db.collection("pickupSlots").doc(slotId);
  const shopRef = db.collection("shops").doc(shopId);
  const presenceRef = db.collection("sellerPresence").doc(shopId);
  const idempotencyRef = db.collection("orderIdempotency").doc(hash(`${uid}:${idempotencyKey}`));
  const rateRef = db.collection("orderRateLimits").doc(hash(uid));
  const itemRefs = items.map(({ itemId }) => db.collection("items").doc(itemId));

  return db.runTransaction(async (transaction) => {
    const [existingKey, shopSnap, slotSnap, rateSnap, presenceSnap, ...itemSnaps] = await Promise.all([
      transaction.get(idempotencyRef),
      transaction.get(shopRef),
      transaction.get(slotRef),
      transaction.get(rateRef),
      transaction.get(presenceRef),
      ...itemRefs.map((ref) => transaction.get(ref)),
    ]);

    if (existingKey.exists) {
      const existingOrderRef = db.collection("orders").doc(existingKey.get("orderId"));
      const existingOrder = await transaction.get(existingOrderRef);
      if (!existingOrder.exists || existingOrder.get("uid") !== uid) {
        throw new HttpsError("internal", "The prior checkout request could not be recovered.");
      }
      const existingData = existingOrder.data();
      const existingExpiresAt = existingData.expiresAt?.toMillis();
      const updates = { privateOrderTokenHash: hash(privateToken) };
      if (
        existingData.status === "Awaiting Payment"
        && existingData.paymentSessionId == null
        && existingData.reservationHeld === true
        && Number.isFinite(existingExpiresAt)
        && existingExpiresAt > nowMs
        && existingExpiresAt - nowMs <= CASHFREE_MIN_EXPIRY_MS
      ) {
        const existingSlotRef = db.collection("pickupSlots").doc(existingData.slotId);
        const existingSlot = existingData.slotId === slotId
          ? slotSnap
          : await transaction.get(existingSlotRef);
        const existingSlotEndsAt = existingSlot.get("endsAt")?.toMillis();
        const existingSlotMode = existingSlot.get("mode");
        if (
          !existingSlot.exists
          || existingSlot.get("shopId") !== existingData.shopId
          || existingSlot.get("active") !== true
          || !["immediate", "scheduled"].includes(existingSlotMode)
          || (existingSlotMode === "scheduled" && (
            !Number.isFinite(existingSlotEndsAt)
            || existingSlotEndsAt <= nowMs + RESERVATION_EXPIRY_MS
          ))
        ) {
          throw new HttpsError(
            "failed-precondition",
            "This pickup slot ends too soon to restart payment. Choose a later slot.",
          );
        }
        updates.expiresAt = Timestamp.fromMillis(nowMs + RESERVATION_EXPIRY_MS);
        existingData.expiresAt = updates.expiresAt;
      }
      transaction.update(existingOrderRef, updates);
      return {
        id: existingOrder.id,
        privateToken,
        data: existingData,
        alreadyCreated: true,
      };
    }

    if (!shopSnap.exists || shopSnap.get("active") !== true) {
      throw new HttpsError("failed-precondition", "This shop is not accepting orders.");
    }
    const sellerLastSeen = presenceSnap.get("lastSeenAt")?.toMillis();
    if (
      !presenceSnap.exists
      || presenceSnap.get("online") !== true
      || !Number.isFinite(sellerLastSeen)
      || nowMs - sellerLastSeen > 90_000
    ) {
      throw new HttpsError("failed-precondition", "Ordering is paused because this shop is offline.");
    }
    if (
      !slotSnap.exists
      || slotSnap.get("shopId") !== shopId
      || slotSnap.get("active") !== true
      || !["immediate", "scheduled"].includes(slotSnap.get("mode"))
    ) {
      throw new HttpsError("failed-precondition", "This pickup slot is not available.");
    }

    const startsAt = slotSnap.get("startsAt")?.toMillis();
    const endsAt = slotSnap.get("endsAt")?.toMillis();
    const slotMode = slotSnap.get("mode");
    if (
      slotMode === "scheduled" && (
        !Number.isFinite(startsAt)
        || !Number.isFinite(endsAt)
        || endsAt <= startsAt
        || endsAt <= nowMs + RESERVATION_EXPIRY_MS
        || startsAt <= nowMs
      )
    ) {
      throw new HttpsError("failed-precondition", "This pickup slot is closed. Choose another open time.");
    }
    const reservedCount = slotSnap.get("reservedCount");
    const orderLimit = slotSnap.get("orderLimit");
    if (
      !Number.isSafeInteger(reservedCount)
      || reservedCount < 0
      || !Number.isSafeInteger(orderLimit)
      || orderLimit < 1
    ) {
      throw new HttpsError("failed-precondition", "This pickup slot is not configured correctly.");
    }
    if (reservedCount >= orderLimit) {
      throw new HttpsError("resource-exhausted", "This pickup slot is full.");
    }

    const rateWindowStartedAt = rateSnap.get("windowStartedAt")?.toMillis() ?? 0;
    const rateCount = nowMs - rateWindowStartedAt < RATE_WINDOW_MS
      ? rateSnap.get("count") ?? 0
      : 0;
    if (rateCount >= MAX_ORDERS_PER_WINDOW) {
      throw new HttpsError("resource-exhausted", "Too many order attempts. Please wait a few minutes.");
    }

    let totalPaise = 0;
    const orderItems = itemSnaps.map((itemSnap, index) => {
      const requested = items[index];
      if (!itemSnap.exists || itemSnap.get("shopId") !== shopId || itemSnap.get("active") === false) {
        throw new HttpsError("failed-precondition", "An item is unavailable from this shop.");
      }
      const pricePaise = itemSnap.get("pricePaise");
      const stock = itemSnap.get("stock");
      const reserved = itemSnap.get("reserved") ?? 0;
      if (
        !Number.isSafeInteger(pricePaise)
        || pricePaise < 1
        || !Number.isSafeInteger(stock)
        || stock < 0
        || !Number.isSafeInteger(reserved)
        || reserved < 0
        || stock - reserved < requested.quantity
      ) {
        throw new HttpsError("failed-precondition", `${itemSnap.get("name") ?? "An item"} does not have enough stock.`);
      }
      totalPaise += pricePaise * requested.quantity;
      if (!Number.isSafeInteger(totalPaise) || totalPaise > 10_000_000) {
        throw new HttpsError("invalid-argument", "The order total is outside the supported range.");
      }
      return {
        itemId: requested.itemId,
        name: itemSnap.get("name"),
        quantity: requested.quantity,
        unitPricePaise: pricePaise,
      };
    });
    if (totalPaise < 100) {
      throw new HttpsError("invalid-argument", "The Cashfree order total must be at least INR 1.");
    }

    const expiresAt = Timestamp.fromMillis(nowMs + RESERVATION_EXPIRY_MS);
    for (let index = 0; index < itemSnaps.length; index += 1) {
      transaction.update(itemRefs[index], {
        reserved: (itemSnaps[index].get("reserved") ?? 0) + items[index].quantity,
      });
    }
    transaction.update(slotRef, { reservedCount: reservedCount + 1 });
    transaction.set(rateRef, {
      windowStartedAt: Timestamp.fromMillis(
        nowMs - rateWindowStartedAt >= RATE_WINDOW_MS ? nowMs : rateWindowStartedAt,
      ),
      count: rateCount + 1,
      updatedAt: FieldValue.serverTimestamp(),
    });

    const orderData = {
      uid,
      name: typeof customerName === "string" ? customerName.slice(0, 100) : "Customer",
      email: typeof customerEmail === "string" ? customerEmail.slice(0, 254) : "",
      phone: customerPhone,
      shopId,
      canteenId: shopSnap.get("canteenId"),
      slotId,
      pickupMode: slotSnap.get("mode"),
      items: orderItems,
      totalPaise,
      currency: "INR",
      status: "Awaiting Payment",
      paymentProvider: "Cashfree",
      paymentStatus: "PENDING",
      cashfreeOrderId: id,
      paymentSessionId: null,
      expiresAt,
      reservationHeld: true,
      cancelRequested: false,
      privateOrderTokenHash: hash(privateToken),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.create(orderRef, orderData);
    transaction.create(db.collection("payments").doc(id), {
      orderId: id,
      shopId,
      provider: "Cashfree",
      amountPaise: totalPaise,
      currency: "INR",
      status: "PENDING",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(idempotencyRef, {
      orderId: id,
      uid,
      createdAt: FieldValue.serverTimestamp(),
    });

    return { id, privateToken, data: orderData, alreadyCreated: false };
  });
}

async function savePaymentSession(db, orderId, cashfreeOrder) {
  if (cashfreeOrder.order_id !== orderId || typeof cashfreeOrder.payment_session_id !== "string") {
    throw new Error("Cashfree returned an unexpected order response.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const paymentRef = db.collection("payments").doc(orderId);
  return db.runTransaction(async (transaction) => {
    const order = await transaction.get(orderRef);
    if (!order.exists || ["Cancelled", "Rejected"].includes(order.get("status"))) {
      throw new HttpsError("failed-precondition", "The order is no longer active.");
    }
    transaction.update(orderRef, {
      paymentSessionId: cashfreeOrder.payment_session_id,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(paymentRef, {
      cashfreeOrderId: cashfreeOrder.order_id,
      paymentSessionId: cashfreeOrder.payment_session_id,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return order.get("status");
  });
}

async function getPrivateOrder(db, { orderId, privateToken }) {
  if (typeof orderId !== "string" || typeof privateToken !== "string" || privateToken.length < 32) {
    throw new HttpsError("invalid-argument", "A private order link is required.");
  }
  const orderSnap = await db.collection("orders").doc(orderId).get();
  if (!orderSnap.exists || orderSnap.get("privateOrderTokenHash") !== hash(privateToken)) {
    throw new HttpsError("not-found", "This private order link is invalid or expired.");
  }
  const order = orderSnap.data();
  const canShowPickup = order.status === "Confirmed" || order.status === "Ready";
  let pickupCode = null;
  if (canShowPickup) {
    const secretSnap = await db.collection("pickupSecrets").doc(orderId).get();
    pickupCode = secretSnap.exists ? secretSnap.get("pickupCode") ?? null : null;
  }
  return {
    id: orderSnap.id,
    shopId: order.shopId,
    items: order.items,
    totalPaise: order.totalPaise,
    currency: order.currency,
    status: order.status,
    paymentStatus: order.paymentStatus,
    shortToken: order.shortToken ?? null,
    pickupQrToken: canShowPickup ? order.pickupQrToken ?? null : null,
    pickupCode,
    pickupMode: order.pickupMode,
    expiresAt: order.expiresAt,
  };
}

async function releaseReservation(db, orderId, { reason, status = "Cancelled" }) {
  const orderRef = db.collection("orders").doc(orderId);
  return db.runTransaction(async (transaction) => {
    const orderSnap = await transaction.get(orderRef);
    if (!orderSnap.exists) throw new HttpsError("not-found", "Order not found.");
    const order = orderSnap.data();
    if (order.status !== "Awaiting Payment" || !order.reservationHeld) {
      return { changed: false, status: order.status };
    }
    const slotRef = db.collection("pickupSlots").doc(order.slotId);
    const itemRefs = order.items.map((item) => db.collection("items").doc(item.itemId));
    const [slotSnap, ...itemSnaps] = await Promise.all([
      transaction.get(slotRef),
      ...itemRefs.map((ref) => transaction.get(ref)),
    ]);
    for (let index = 0; index < itemSnaps.length; index += 1) {
      const itemSnap = itemSnaps[index];
      const quantity = order.items[index].quantity;
      if (!itemSnap.exists || (itemSnap.get("reserved") ?? 0) < quantity) {
        throw new HttpsError("internal", "The stock reservation is inconsistent; it was not released.");
      }
      transaction.update(itemRefs[index], { reserved: itemSnap.get("reserved") - quantity });
    }
    if (slotSnap.exists) {
      transaction.update(slotRef, {
        reservedCount: Math.max(0, (slotSnap.get("reservedCount") ?? 0) - 1),
      });
    }
    transaction.update(orderRef, {
      status,
      paymentStatus: status === "Cancelled" ? "EXPIRED" : order.paymentStatus,
      reservationHeld: false,
      cancelRequested: status === "Cancelled" ? order.cancelRequested : false,
      cancellationReason: reason,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(db.collection("payments").doc(orderId), {
      status: status === "Cancelled" ? "EXPIRED" : order.paymentStatus,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { changed: true, status };
  });
}

async function markPaid(db, { orderId, paymentId, amountPaise }, { generatePickupCode = makePickupCode } = {}) {
  if (typeof paymentId !== "string" || !paymentId || !Number.isSafeInteger(amountPaise)) {
    throw new HttpsError("invalid-argument", "The verified payment data is incomplete.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  const paymentRef = db.collection("payments").doc(orderId);
  const eventRef = db.collection("processedWebhookEvents").doc(hash(paymentId));

  return db.runTransaction(async (transaction) => {
    const [orderSnap, paymentSnap, eventSnap] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(paymentRef),
      transaction.get(eventRef),
    ]);
    if (!orderSnap.exists || !paymentSnap.exists) {
      throw new HttpsError("not-found", "The payment does not match a SmartBite order.");
    }
    const order = orderSnap.data();
    if (order.totalPaise !== amountPaise) {
      throw new HttpsError("failed-precondition", "Cashfree payment amount does not match the order.");
    }
    if (eventSnap.exists) return { duplicate: true, status: order.status };
    if (order.paymentStatus === "SUCCESS") {
      transaction.create(eventRef, {
        orderId,
        paymentId,
        outcome: "already-paid",
        receivedAt: FieldValue.serverTimestamp(),
      });
      return { duplicate: true, status: order.status };
    }

    const itemRefs = order.items.map((item) => db.collection("items").doc(item.itemId));
    const slotRef = db.collection("pickupSlots").doc(order.slotId);
    const [slotSnap, ...itemSnaps] = await Promise.all([
      transaction.get(slotRef),
      ...itemRefs.map((ref) => transaction.get(ref)),
    ]);
    const slotCount = slotSnap.get("reservedCount");
    const slotLimit = slotSnap.get("orderLimit");
    const slotEndsAt = slotSnap.get("endsAt")?.toMillis();
    const slotMode = slotSnap.get("mode");
    const slotTimeValid = slotMode === "immediate"
      || (Number.isFinite(slotEndsAt) && slotEndsAt > Date.now());
    const slotOpen = slotSnap.exists
      && slotSnap.get("active") === true
      && Number.isSafeInteger(slotCount)
      && slotCount >= (order.reservationHeld ? 1 : 0)
      && Number.isSafeInteger(slotLimit)
      && slotLimit > 0
      && slotTimeValid
      && (order.reservationHeld || slotCount < slotLimit);
    const stockAvailable = itemSnaps.every((itemSnap, index) => (
      itemSnap.exists
      && itemSnap.get("stock") - (itemSnap.get("reserved") ?? 0) >= order.items[index].quantity
    ));
    const canFulfill = slotOpen && (order.reservationHeld || stockAvailable);
    const cancellationRequested = order.cancelRequested === true;
    const shouldRefund = cancellationRequested || !canFulfill;
    const nextStatus = shouldRefund ? "Refund Pending" : "Confirmed";
    const shortToken = shouldRefund ? null : randomInt(100000, 1000000).toString();
    const pickupQrToken = shouldRefund ? null : makePrivateToken();
    let pickupCode = null;
    let pickupCodeRef = null;
    if (!shouldRefund) {
      for (let attempt = 0; attempt < PICKUP_CODE_GENERATION_ATTEMPTS; attempt += 1) {
        const candidate = generatePickupCode();
        if (typeof candidate !== "string" || !/^\d{6}$/.test(candidate)) continue;
        const candidateRef = db.collection("pickupCodes").doc(hash(candidate));
        const candidateSnap = await transaction.get(candidateRef);
        if (!candidateSnap.exists) {
          pickupCode = candidate;
          pickupCodeRef = candidateRef;
          break;
        }
      }
      if (!pickupCode || !pickupCodeRef) {
        throw new HttpsError("resource-exhausted", "Could not create a unique pickup code right now. Please try again.");
      }
    }

    for (let index = 0; index < itemSnaps.length; index += 1) {
      const itemSnap = itemSnaps[index];
      const item = order.items[index];
      if (!itemSnap.exists) {
        throw new HttpsError("internal", "An order item is missing; the payment needs manual review.");
      }
      const stock = itemSnap.get("stock");
      const reserved = itemSnap.get("reserved") ?? 0;
      if (shouldRefund) {
        if (order.reservationHeld) {
          if (reserved < item.quantity) {
            throw new HttpsError("internal", "The stock reservation is inconsistent; payment needs manual review.");
          }
          transaction.update(itemRefs[index], { reserved: reserved - item.quantity });
        }
      } else if (order.reservationHeld) {
        if (reserved < item.quantity || stock < item.quantity) {
          throw new HttpsError("internal", "The stock reservation is inconsistent; payment needs manual review.");
        }
        transaction.update(itemRefs[index], {
          stock: stock - item.quantity,
          reserved: reserved - item.quantity,
        });
      } else {
        transaction.update(itemRefs[index], { stock: stock - item.quantity });
      }
    }
    if (shouldRefund && order.reservationHeld) {
      if (!slotSnap.exists || !Number.isSafeInteger(slotCount) || slotCount < 1) {
        throw new HttpsError("internal", "The pickup slot reservation is inconsistent; payment needs manual review.");
      }
      transaction.update(slotRef, { reservedCount: slotCount - 1 });
    } else if (!shouldRefund && !order.reservationHeld) {
      transaction.update(slotRef, { reservedCount: slotCount + 1 });
    }

    transaction.update(orderRef, {
      status: nextStatus,
      paymentStatus: "SUCCESS",
      reservationHeld: false,
      shortToken,
      pickupQrToken,
      pickupQrTokenHash: pickupQrToken ? hash(pickupQrToken) : null,
      paidAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(paymentRef, {
      status: shouldRefund ? "REFUND_PENDING" : "SUCCESS",
      cfPaymentId: paymentId,
      amountPaise,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(eventRef, {
      orderId,
      paymentId,
      outcome: shouldRefund ? "refund-pending" : "confirmed",
      receivedAt: FieldValue.serverTimestamp(),
    });
    if (!shouldRefund) {
      transaction.create(
        db.collection("pickupTokens").doc(hash(pickupQrToken)),
        { orderId, shopId: order.shopId, createdAt: FieldValue.serverTimestamp() },
      );
      transaction.create(
        pickupCodeRef,
        { orderId, shopId: order.shopId, createdAt: FieldValue.serverTimestamp() },
      );
      transaction.set(
        db.collection("pickupSecrets").doc(orderId),
        {
          shopId: order.shopId,
          pickupCode,
          pickupCodeHash: hash(pickupCode),
          createdAt: FieldValue.serverTimestamp(),
        },
      );
    }
    return { duplicate: false, status: nextStatus };
  });
}

async function setCancellationRequested(db, orderId, uid) {
  const orderRef = db.collection("orders").doc(orderId);
  await db.runTransaction(async (transaction) => {
    const order = await transaction.get(orderRef);
    if (!order.exists || order.get("uid") !== uid) {
      throw new HttpsError("not-found", "Order not found.");
    }
    if (order.get("status") !== "Awaiting Payment") {
      throw new HttpsError("failed-precondition", "This order cannot be cancelled in its current state.");
    }
    transaction.update(orderRef, {
      cancelRequested: true,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

async function markPaidOrderRefundPending(db, orderId, uid) {
  const orderRef = db.collection("orders").doc(orderId);
  const paymentRef = db.collection("payments").doc(orderId);
  const secretRef = db.collection("pickupSecrets").doc(orderId);
  return db.runTransaction(async (transaction) => {
    const [orderSnap, secretSnap] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(secretRef),
    ]);
    if (!orderSnap.exists || orderSnap.get("uid") !== uid) {
      throw new HttpsError("not-found", "Order not found.");
    }
    const order = orderSnap.data();
    if (
      !["Confirmed", "Ready"].includes(order.status)
      || order.paymentStatus !== "SUCCESS"
    ) {
      throw new HttpsError("failed-precondition", "Only a paid order that has not been collected can be cancelled here.");
    }
    transaction.update(orderRef, {
      status: "Refund Pending",
      cancellationReason: "Customer requested cancellation",
      pickupQrToken: null,
      pickupQrTokenHash: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(paymentRef, {
      status: "REFUND_PENDING",
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (order.pickupQrTokenHash) {
      transaction.delete(db.collection("pickupTokens").doc(order.pickupQrTokenHash));
    }
    if (secretSnap.exists) {
      const pickupCodeHash = secretSnap.get("pickupCodeHash");
      if (typeof pickupCodeHash === "string" && pickupCodeHash) {
        transaction.delete(db.collection("pickupCodes").doc(pickupCodeHash));
      }
      transaction.delete(secretRef);
    }
    return { status: "Refund Pending" };
  });
}

module.exports = {
  savePaymentSession,
  getPrivateOrder,
  hash,
  makePickupCode,
  makePrivateToken,
  markPaid,
  markPaidOrderRefundPending,
  releaseReservation,
  reserveOrder,
  setCancellationRequested,
};

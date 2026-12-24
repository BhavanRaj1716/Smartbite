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

async function collectOrder(db, { orderId, shopId, pickupQrToken }) {
  if (typeof pickupQrToken !== "string" || pickupQrToken.length < 32) {
    throw new HttpsError("invalid-argument", "Scan or enter the order QR value.");
  }
  const orderRef = db.collection("orders").doc(orderId);
  return db.runTransaction(async (transaction) => {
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
    return { status: "Collected" };
  });
}

module.exports = { collectOrder, markOrderReady };

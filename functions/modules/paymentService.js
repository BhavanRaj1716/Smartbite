const { logger } = require("firebase-functions");
const { HttpsError } = require("firebase-functions/v2/https");
const { CashfreeApiError, getOrder, getPayments, terminateOrder } = require("./cashfree");
const {
  markPaid,
  markPaidOrderRefundPending,
  releaseReservation,
  setCancellationRequested,
} = require("./orderService");

function amountToPaise(value) {
  const amount = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) return null;
  const [whole, fraction = ""] = amount.split(".");
  const paise = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(paise) ? paise : null;
}

function successfulPayment(payments) {
  if (!Array.isArray(payments)) return null;
  return payments.find((payment) => payment.payment_status === "SUCCESS") ?? null;
}

function hasPendingPaymentAttempt(payments) {
  return Array.isArray(payments)
    && payments.some((payment) => payment.payment_status === "PENDING");
}

async function finalizeProviderOrder(db, orderId, providerStatus, credentials) {
  if (providerStatus === "PAID") {
    const payments = await getPayments(credentials, orderId);
    const payment = successfulPayment(payments);
    if (!payment) {
      throw new Error("Cashfree reports PAID but returned no successful payment attempt.");
    }
    return markPaid(db, {
      orderId,
      paymentId: String(payment.cf_payment_id),
      amountPaise: amountToPaise(payment.payment_amount),
    });
  }

  if (!["EXPIRED", "TERMINATED"].includes(providerStatus)) {
    return { changed: false, status: providerStatus };
  }

  const payments = await getPayments(credentials, orderId);
  const paidAttempt = successfulPayment(payments);
  if (paidAttempt) {
    return markPaid(db, {
      orderId,
      paymentId: String(paidAttempt.cf_payment_id),
      amountPaise: amountToPaise(paidAttempt.payment_amount),
    });
  }
  if (hasPendingPaymentAttempt(payments)) {
    return { changed: false, status: "PAYMENT_ATTEMPT_PENDING" };
  }
  return releaseReservation(db, orderId, {
    reason: `Cashfree order ${providerStatus.toLowerCase()}`,
  });
}

async function cancelCustomerOrder(db, orderId, uid, credentials) {
  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists || orderSnap.get("uid") !== uid) {
    throw new HttpsError("not-found", "Order not found.");
  }
  if (
    ["Confirmed", "Ready"].includes(orderSnap.get("status"))
    && orderSnap.get("paymentStatus") === "SUCCESS"
  ) {
    return markPaidOrderRefundPending(db, orderId, uid);
  }
  if (orderSnap.get("status") !== "Awaiting Payment") {
    throw new HttpsError("failed-precondition", "This order cannot be cancelled in its current state.");
  }

  await setCancellationRequested(db, orderId, uid);
  let providerOrder;
  try {
    providerOrder = await terminateOrder(credentials, orderId);
  } catch (error) {
    if (!(error instanceof CashfreeApiError) || error.status !== 409) throw error;
    providerOrder = await getOrder(credentials, orderId);
  }
  if (providerOrder.order_status === "PAID") {
    return finalizeProviderOrder(db, orderId, "PAID", credentials);
  }
  if (providerOrder.order_status === "TERMINATED") {
    return finalizeProviderOrder(db, orderId, "TERMINATED", credentials);
  }
  if (providerOrder.order_status === "TERMINATION_REQUESTED" || providerOrder.order_status === "ACTIVE") {
    return { changed: false, status: "Awaiting Payment", cancellationPending: true };
  }
  throw new Error(`Cashfree returned an unsupported cancellation state: ${providerOrder.order_status}`);
}

async function reconcileExpiredOrder(db, orderSnap, credentials) {
  const orderId = orderSnap.id;
  if (orderSnap.get("cancelRequested") === true) {
    let terminated;
    try {
      terminated = await terminateOrder(credentials, orderId);
    } catch (error) {
      if (!(error instanceof CashfreeApiError) || error.status !== 409) throw error;
      terminated = await getOrder(credentials, orderId);
    }
    if (terminated.order_status === "PAID" || terminated.order_status === "TERMINATED") {
      return finalizeProviderOrder(db, orderId, terminated.order_status, credentials);
    }
    if (terminated.order_status === "TERMINATION_REQUESTED" || terminated.order_status === "ACTIVE") {
      return { changed: false, status: terminated.order_status };
    }
    throw new Error(`Cashfree returned an unsupported cancellation state: ${terminated.order_status}`);
  }

  let providerOrder;
  try {
    providerOrder = await getOrder(credentials, orderId);
  } catch (error) {
    if (!(error instanceof CashfreeApiError) || error.status !== 404) throw error;
    return releaseReservation(db, orderId, { reason: "Cashfree order not found after expiry" });
  }
  return finalizeProviderOrder(db, orderId, providerOrder.order_status, credentials);
}

async function reconcileExpiredOrders(db, credentials) {
  const now = new Date();
  const expiredOrders = await db.collection("orders")
    .where("status", "==", "Awaiting Payment")
    .where("expiresAt", "<=", now)
    .limit(50)
    .get();
  const results = await Promise.allSettled(
    expiredOrders.docs.map((order) => reconcileExpiredOrder(db, order, credentials)),
  );
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      logger.error("Could not reconcile an expired Cashfree order.", {
        orderId: expiredOrders.docs[index].id,
        error: result.reason,
      });
    }
  });
  return results.filter((result) => result.status === "fulfilled").length;
}

module.exports = {
  amountToPaise,
  cancelCustomerOrder,
  finalizeProviderOrder,
  hasPendingPaymentAttempt,
  reconcileExpiredOrder,
  reconcileExpiredOrders,
  successfulPayment,
};

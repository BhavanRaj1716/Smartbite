const { FieldValue, Timestamp } = require("firebase-admin/firestore");
const { logger } = require("firebase-functions");
const { HttpsError } = require("firebase-functions/v2/https");
const {
  CashfreeApiError,
  createOrder,
  getOrder,
  getPayments,
  providerCustomerId,
  terminateOrder,
} = require("./cashfree");
const {
  markPaid,
  markPaidOrderRefundPending,
  releaseReservation,
  savePaymentSession,
  setCancellationRequested,
} = require("./orderService");

const CASHFREE_MIN_EXPIRY_MS = 15 * 60 * 1000;
const RESERVATION_EXPIRY_MS = 20 * 60 * 1000;
const RETRYABLE_ATTEMPT_STATES = new Set([
  "FAILED",
  "USER_DROPPED",
  "CANCELLED",
  "NOT_ATTEMPTED",
  "VOID",
]);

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

function paymentSortKey(payment) {
  const time = Date.parse(payment?.payment_time || payment?.payment_completion_time || "");
  if (Number.isFinite(time)) return time;
  const id = Number(payment?.cf_payment_id);
  return Number.isFinite(id) ? id : 0;
}

function classifyProviderPayment(providerOrder, payments) {
  const orderStatus = providerOrder?.order_status;
  if (orderStatus === "PAID" || successfulPayment(payments)) {
    return { state: "SUCCESS", canRetry: false, pending: false, finalizeAs: "PAID" };
  }
  if (hasPendingPaymentAttempt(payments)) {
    return { state: "PENDING", canRetry: false, pending: true, finalizeAs: null };
  }
  if (orderStatus === "EXPIRED" || orderStatus === "TERMINATED") {
    return { state: "EXPIRED", canRetry: false, pending: false, finalizeAs: orderStatus };
  }
  const attempts = Array.isArray(payments)
    ? [...payments].sort((a, b) => paymentSortKey(b) - paymentSortKey(a))
    : [];
  const latestStatus = String(attempts[0]?.payment_status || "NOT_ATTEMPTED").toUpperCase();
  const state = RETRYABLE_ATTEMPT_STATES.has(latestStatus) ? latestStatus : "NOT_ATTEMPTED";
  return { state, canRetry: true, pending: false, finalizeAs: null };
}

async function saveAttemptStatus(db, orderId, state) {
  const orderRef = db.collection("orders").doc(orderId);
  const paymentRef = db.collection("payments").doc(orderId);
  await db.runTransaction(async (transaction) => {
    const orderSnap = await transaction.get(orderRef);
    if (!orderSnap.exists || orderSnap.get("status") !== "Awaiting Payment") return;
    transaction.update(orderRef, {
      paymentAttemptStatus: state,
      paymentCheckedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(paymentRef, {
      lastAttemptStatus: state,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

async function syncCustomerPaymentStatus(db, orderId, uid, credentials, { client } = {}) {
  const getOrderFn = client?.getOrder ?? getOrder;
  const getPaymentsFn = client?.getPayments ?? getPayments;
  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists || orderSnap.get("uid") !== uid) {
    throw new HttpsError("not-found", "Order not found.");
  }
  const order = orderSnap.data();
  if (order.status !== "Awaiting Payment") {
    return {
      orderId,
      status: order.status,
      paymentState: order.paymentAttemptStatus || order.paymentStatus || order.status,
      canRetry: false,
      pending: false,
      paymentSessionId: null,
    };
  }

  let providerOrder;
  try {
    providerOrder = await getOrderFn(credentials, orderId);
  } catch (error) {
    if (error instanceof CashfreeApiError && error.status === 404) {
      if ((order.expiresAt?.toMillis?.() ?? 0) <= Date.now()) {
        const released = await releaseReservation(db, orderId, {
          reason: "Cashfree order not found after expiry",
        });
        return {
          orderId,
          status: released.status,
          paymentState: "EXPIRED",
          canRetry: false,
          pending: false,
          paymentSessionId: null,
        };
      }
      if (!order.paymentSessionId) {
        await saveAttemptStatus(db, orderId, "NOT_ATTEMPTED");
        return {
          orderId,
          status: "Awaiting Payment",
          paymentState: "NOT_ATTEMPTED",
          canRetry: true,
          pending: false,
          paymentSessionId: null,
        };
      }
    }
    throw error;
  }

  const payments = await getPaymentsFn(credentials, orderId);
  const classified = classifyProviderPayment(providerOrder, payments);

  if (classified.finalizeAs === "PAID") {
    const payment = successfulPayment(payments);
    if (!payment) {
      throw new Error("Cashfree reports PAID but returned no successful payment attempt.");
    }
    const finalized = await markPaid(db, {
      orderId,
      paymentId: String(payment.cf_payment_id),
      amountPaise: amountToPaise(payment.payment_amount),
    });
    return {
      orderId,
      status: finalized.status,
      paymentState: "SUCCESS",
      canRetry: false,
      pending: false,
      paymentSessionId: null,
    };
  }

  if (classified.finalizeAs === "EXPIRED" || classified.finalizeAs === "TERMINATED") {
    const released = await releaseReservation(db, orderId, {
      reason: `Cashfree order ${classified.finalizeAs.toLowerCase()}`,
    });
    return {
      orderId,
      status: released.status,
      paymentState: "EXPIRED",
      canRetry: false,
      pending: false,
      paymentSessionId: null,
    };
  }

  await saveAttemptStatus(db, orderId, classified.state);
  return {
    orderId,
    status: "Awaiting Payment",
    paymentState: classified.state,
    canRetry: classified.canRetry,
    pending: classified.pending,
    paymentSessionId: classified.canRetry ? order.paymentSessionId ?? null : null,
  };
}

async function resumeOrderPayment(db, orderId, uid, credentials, { client } = {}) {
  const createOrderFn = client?.createOrder ?? createOrder;
  const getOrderFn = client?.getOrder ?? getOrder;
  const synced = await syncCustomerPaymentStatus(db, orderId, uid, credentials, { client });
  if (synced.pending || synced.status !== "Awaiting Payment") {
    return synced;
  }

  const orderRef = db.collection("orders").doc(orderId);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists || orderSnap.get("uid") !== uid) {
    throw new HttpsError("not-found", "Order not found.");
  }
  const order = orderSnap.data();
  const nowMs = Date.now();
  let expiresAt = order.expiresAt;
  if (!expiresAt || expiresAt.toMillis() <= nowMs) {
    const released = await releaseReservation(db, orderId, { reason: "Order hold expired" });
    return {
      orderId,
      status: released.status,
      paymentState: "EXPIRED",
      canRetry: false,
      pending: false,
      paymentSessionId: null,
    };
  }

  if (synced.paymentSessionId) {
    return synced;
  }

  if (expiresAt.toMillis() - nowMs <= CASHFREE_MIN_EXPIRY_MS) {
    const nextExpiry = Timestamp.fromMillis(nowMs + RESERVATION_EXPIRY_MS);
    const slotRef = db.collection("pickupSlots").doc(order.slotId);
    await db.runTransaction(async (transaction) => {
      const [currentOrder, slotSnap] = await Promise.all([
        transaction.get(orderRef),
        transaction.get(slotRef),
      ]);
      if (!currentOrder.exists || currentOrder.get("status") !== "Awaiting Payment") return;
      const slotMode = slotSnap.get("mode");
      const slotEndsAt = slotSnap.get("endsAt")?.toMillis?.();
      if (
        !slotSnap.exists
        || slotSnap.get("active") !== true
        || (slotMode === "scheduled" && (!Number.isFinite(slotEndsAt) || slotEndsAt <= nowMs + RESERVATION_EXPIRY_MS))
      ) {
        throw new HttpsError(
          "failed-precondition",
          "This pickup time ends too soon to retry payment. Choose a later time.",
        );
      }
      transaction.update(orderRef, {
        expiresAt: nextExpiry,
        updatedAt: FieldValue.serverTimestamp(),
      });
      expiresAt = nextExpiry;
    });
  }

  let providerOrder;
  try {
    providerOrder = await createOrderFn(
      credentials,
      { id: orderId, totalPaise: order.totalPaise, expiresAt },
      { phone: order.phone, providerCustomerId: providerCustomerId(uid) },
    );
  } catch (error) {
    if (!(error instanceof CashfreeApiError) || error.status !== 409) throw error;
    providerOrder = await getOrderFn(credentials, orderId);
  }
  await savePaymentSession(db, orderId, providerOrder);
  return {
    orderId,
    status: "Awaiting Payment",
    paymentState: synced.paymentState,
    canRetry: true,
    pending: false,
    paymentSessionId: providerOrder.payment_session_id,
  };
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

async function retryPendingPayments(db, { limit = 50 } = {}) {
  const pendingSnap = await db.collection("paymentRetries")
    .where("status", "==", "PENDING_RETRY")
    .limit(limit)
    .get();
  if (pendingSnap.empty) return 0;

  let retried = 0;
  for (const docSnap of pendingSnap.docs) {
    const data = docSnap.data();
    try {
      await markPaid(db, {
        orderId: data.orderId,
        paymentId: data.paymentId,
        amountPaise: data.amountPaise,
      });
      await docSnap.ref.set(
        {
          status: "DONE",
          completedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      retried += 1;
    } catch (error) {
      logger.error("Could not retry a pending payment confirmation.", {
        orderId: data.orderId,
        paymentId: data.paymentId,
        error,
      });
    }
  }
  return retried;
}

async function reconcileExpiredOrders(db, credentials) {
  await retryPendingPayments(db);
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
  classifyProviderPayment,
  finalizeProviderOrder,
  hasPendingPaymentAttempt,
  reconcileExpiredOrder,
  reconcileExpiredOrders,
  resumeOrderPayment,
  retryPendingPayments,
  successfulPayment,
  syncCustomerPaymentStatus,
};

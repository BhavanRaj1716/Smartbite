const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { defineSecret } = require("firebase-functions/params");
const { logger } = require("firebase-functions");
const { HttpsError, onCall, onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const {
  CashfreeApiError,
  assertCredentials,
  createOrder: createCashfreeOrderRequest,
  getOrder: getCashfreeOrder,
  providerCustomerId,
  verifyWebhookSignature,
} = require("./modules/cashfree");
const {
  amountToPaise,
  cancelCustomerOrder,
  reconcileExpiredOrders,
  resumeOrderPayment,
  syncCustomerPaymentStatus,
} = require("./modules/paymentService");
const {
  getPrivateOrder,
  markPaid,
  reserveOrder,
  savePaymentSession,
} = require("./modules/orderService");
const {
  collectOrder,
  createWalkInBill,
  markOrderReady,
  updateItemStock,
} = require("./modules/sellerService");

initializeApp();

const CASHFREE_APP_ID = defineSecret("CASHFREE_APP_ID");
const CASHFREE_SECRET_KEY = defineSecret("CASHFREE_SECRET_KEY");
const CASHFREE_WEBHOOK_SECRET = defineSecret("CASHFREE_WEBHOOK_SECRET");
const CASHFREE_SECRETS = [CASHFREE_APP_ID, CASHFREE_SECRET_KEY, CASHFREE_WEBHOOK_SECRET];

function cashfreeCredentials() {
  const credentials = {
    appId: CASHFREE_APP_ID.value(),
    secretKey: CASHFREE_SECRET_KEY.value(),
    webhookSecret: CASHFREE_WEBHOOK_SECRET.value(),
  };
  assertCredentials(credentials);
  return credentials;
}

function requireAuthenticated(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in before placing or managing an order.");
  }
  return request.auth;
}

function requireSellerShop(request) {
  const auth = requireAuthenticated(request);
  if (auth.token.role !== "seller" || typeof auth.token.shopId !== "string") {
    throw new HttpsError("permission-denied", "A seller role and shop assignment are required.");
  }
  return auth.token.shopId;
}

const VALID_ROLES = new Set(["admin", "seller", "customer"]);

exports.assignUserRole = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in before managing roles.");
  }
  if (request.auth.token.role !== "admin") {
    throw new HttpsError("permission-denied", "Only an administrator can manage roles.");
  }

  const { uid, role, shopId } = request.data ?? {};
  if (typeof uid !== "string" || uid.length === 0 || !VALID_ROLES.has(role)) {
    throw new HttpsError("invalid-argument", "Provide a target user ID and a supported role.");
  }
  if (uid === request.auth.uid) {
    throw new HttpsError("failed-precondition", "Administrators cannot change their own role.");
  }
  if (role === "seller" && (typeof shopId !== "string" || shopId.length === 0)) {
    throw new HttpsError("invalid-argument", "A seller must be assigned exactly one shop.");
  }
  if (role !== "seller" && shopId !== undefined) {
    throw new HttpsError("invalid-argument", "Only sellers can have a shop assignment.");
  }

  if (role === "seller") {
    const shop = await getFirestore().collection("shops").doc(shopId).get();
    if (!shop.exists) {
      throw new HttpsError("not-found", `Shop ${shopId} does not exist.`);
    }
  }

  const targetUser = await getAuth().getUser(uid);
  const claims = { ...(targetUser.customClaims ?? {}), role };
  if (role === "seller") {
    claims.shopId = shopId;
  } else {
    delete claims.shopId;
  }

  await getAuth().setCustomUserClaims(uid, claims);
  return { uid, role, ...(role === "seller" ? { shopId } : {}) };
});

exports.createCashfreeOrder = onCall({ secrets: CASHFREE_SECRETS }, async (request) => {
  const auth = requireAuthenticated(request);
  const phone = request.data?.customerPhone;
  if (typeof phone !== "string" || !/^\+?[1-9]\d{9,14}$/.test(phone)) {
    throw new HttpsError("invalid-argument", "Enter a valid phone number for Cashfree checkout.");
  }
  const credentials = cashfreeCredentials();
  const reservation = await reserveOrder(getFirestore(), {
    uid: auth.uid,
    shopId: request.data?.shopId,
    slotId: request.data?.slotId,
    items: request.data?.items,
    idempotencyKey: request.data?.idempotencyKey,
    customerName: auth.token.name,
    customerEmail: auth.token.email,
    customerPhone: phone,
  });

  if (reservation.alreadyCreated && (
    reservation.data.status !== "Awaiting Payment"
    || reservation.data.expiresAt.toMillis() <= Date.now()
  )) {
    return {
      orderId: reservation.id,
      privateOrderToken: reservation.privateToken,
      paymentSessionId: null,
      totalPaise: reservation.data.totalPaise,
      status: reservation.data.status,
    };
  }
  if (reservation.alreadyCreated && reservation.data.paymentSessionId) {
    const synced = await syncCustomerPaymentStatus(getFirestore(), reservation.id, auth.uid, credentials);
    return {
      orderId: reservation.id,
      privateOrderToken: reservation.privateToken,
      paymentSessionId: synced.canRetry ? synced.paymentSessionId : null,
      totalPaise: reservation.data.totalPaise,
      status: synced.status,
      paymentState: synced.paymentState,
      pending: synced.pending,
      canRetry: synced.canRetry,
    };
  }
  if (reservation.alreadyCreated && reservation.data.paymentAttemptStatus === "PENDING") {
    return {
      orderId: reservation.id,
      privateOrderToken: reservation.privateToken,
      paymentSessionId: null,
      totalPaise: reservation.data.totalPaise,
      status: reservation.data.status,
      paymentState: "PENDING",
      pending: true,
      canRetry: false,
    };
  }

  try {
    let providerOrder;
    try {
      providerOrder = await createCashfreeOrderRequest(
        credentials,
        { id: reservation.id, totalPaise: reservation.data.totalPaise, expiresAt: reservation.data.expiresAt },
        { phone, providerCustomerId: providerCustomerId(auth.uid) },
      );
    } catch (error) {
      if (!(error instanceof CashfreeApiError) || error.status !== 409) throw error;
      providerOrder = await getCashfreeOrder(credentials, reservation.id);
    }
    const orderStatus = await savePaymentSession(getFirestore(), reservation.id, providerOrder);
    return {
      orderId: reservation.id,
      privateOrderToken: reservation.privateToken,
      paymentSessionId: providerOrder.payment_session_id,
      totalPaise: reservation.data.totalPaise,
      status: orderStatus,
    };
  } catch (error) {
    logger.error("Cashfree sandbox order creation failed; the reservation remains held for reconciliation.", {
      orderId: reservation.id,
      error,
    });
    throw new HttpsError(
      "unavailable",
      "Payment could not be started. The reserved stock will be reconciled before it is released.",
    );
  }
});

exports.getPrivateOrder = onCall(async (request) => {
  requireAuthenticated(request);
  return getPrivateOrder(getFirestore(), request.data ?? {});
});

exports.verifyCashfreePayment = onCall({ secrets: CASHFREE_SECRETS }, async (request) => {
  const auth = requireAuthenticated(request);
  const orderId = request.data?.orderId;
  if (typeof orderId !== "string" || !/^[a-f0-9]{32}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "A valid order ID is required.");
  }
  return syncCustomerPaymentStatus(getFirestore(), orderId, auth.uid, cashfreeCredentials());
});

exports.resumeOrderPayment = onCall({ secrets: CASHFREE_SECRETS }, async (request) => {
  const auth = requireAuthenticated(request);
  const orderId = request.data?.orderId;
  if (typeof orderId !== "string" || !/^[a-f0-9]{32}$/.test(orderId)) {
    throw new HttpsError("invalid-argument", "A valid order ID is required.");
  }
  return resumeOrderPayment(getFirestore(), orderId, auth.uid, cashfreeCredentials());
});

exports.cancelCustomerOrder = onCall({ secrets: CASHFREE_SECRETS }, async (request) => {
  const auth = requireAuthenticated(request);
  if (typeof request.data?.orderId !== "string") {
    throw new HttpsError("invalid-argument", "An order ID is required.");
  }
  return cancelCustomerOrder(getFirestore(), request.data.orderId, auth.uid, cashfreeCredentials());
});

exports.cashfreeWebhook = onRequest({ secrets: CASHFREE_SECRETS }, async (request, response) => {
  if (request.method !== "POST") {
    response.status(405).send("Method not allowed.");
    return;
  }
  const credentials = cashfreeCredentials();
  const signature = request.get("x-webhook-signature");
  const timestamp = request.get("x-webhook-timestamp");
  if (!verifyWebhookSignature(request.rawBody, timestamp, signature, credentials.webhookSecret)) {
    response.status(401).send("Invalid webhook signature.");
    return;
  }

  let event;
  try {
    event = JSON.parse(request.rawBody.toString("utf8"));
  } catch {
    response.status(400).send("Invalid webhook payload.");
    return;
  }
  const payment = event?.data?.payment;
  const orderId = event?.data?.order?.order_id;
  if (payment?.payment_status !== "SUCCESS") {
    response.status(200).json({ received: true, processed: false });
    return;
  }
  if (
    typeof orderId !== "string"
    || !/^[a-f0-9]{32}$/.test(orderId)
    || payment.cf_payment_id === undefined
  ) {
    response.status(400).send("Webhook order or payment ID is invalid.");
    return;
  }

  try {
    const orderSnap = await getFirestore().collection("orders").doc(orderId).get();
    if (!orderSnap.exists || orderSnap.get("cashfreeOrderId") !== orderId) {
      response.status(404).send("SmartBite order not found.");
      return;
    }
    if (
      orderSnap.get("cancelRequested") === true
      || !["Awaiting Payment", "Confirmed"].includes(orderSnap.get("status"))
    ) {
      const current = await getCashfreeOrder(credentials, orderId);
      if (current.order_status !== "PAID") {
        response.status(503).send("Cashfree payment is not yet final.");
        return;
      }
    }
    const result = await markPaid(getFirestore(), {
      orderId,
      paymentId: String(payment.cf_payment_id),
      amountPaise: amountToPaise(payment.payment_amount),
    });
    response.status(200).json({ received: true, ...result });
  } catch (error) {
    logger.error("Cashfree webhook processing failed.", { orderId, error });
    response.status(500).send("Webhook processing failed.");
  }
});

exports.markOrderReady = onCall(async (request) => {
  const shopId = requireSellerShop(request);
  if (typeof request.data?.orderId !== "string") {
    throw new HttpsError("invalid-argument", "An order ID is required.");
  }
  return markOrderReady(getFirestore(), { orderId: request.data.orderId, shopId });
});

exports.setSellerPresence = onCall(async (request) => {
  const shopId = requireSellerShop(request);
  if (typeof request.data?.online !== "boolean") {
    throw new HttpsError("invalid-argument", "Provide the seller screen online state.");
  }
  await getFirestore().collection("sellerPresence").doc(shopId).set({
    shopId,
    online: request.data.online,
    lastSeenAt: FieldValue.serverTimestamp(),
  });
  return { online: request.data.online };
});

exports.collectOrder = onCall(async (request) => {
  const shopId = requireSellerShop(request);
  return collectOrder(getFirestore(), {
    shopId,
    pickupQrToken: request.data?.pickupQrToken,
    pickupCode: request.data?.pickupCode,
  });
});

exports.updateItemStock = onCall(async (request) => {
  const shopId = requireSellerShop(request);
  return updateItemStock(getFirestore(), {
    shopId,
    itemId: request.data?.itemId,
    delta: request.data?.delta,
  });
});

exports.createWalkInBill = onCall(async (request) => {
  const shopId = requireSellerShop(request);
  return createWalkInBill(getFirestore(), {
    shopId,
    uid: request.auth.uid,
    items: request.data?.items,
    paymentMethod: request.data?.paymentMethod,
  });
});

exports.reconcileExpiredCashfreeOrders = onSchedule(
  { schedule: "every 1 minutes", secrets: CASHFREE_SECRETS },
  async () => reconcileExpiredOrders(getFirestore(), cashfreeCredentials()),
);

exports.reconcileExpiredCashfreeOrdersNow = onCall(
  { secrets: CASHFREE_SECRETS },
  async (request) => {
    const auth = requireAuthenticated(request);
    if (auth.token.role !== "admin") {
      throw new HttpsError("permission-denied", "Only an administrator can run payment reconciliation.");
    }
    return { reconciled: await reconcileExpiredOrders(getFirestore(), cashfreeCredentials()) };
  },
);

const crypto = require("node:crypto");

const API_BASE_URL = "https://sandbox.cashfree.com/pg";
const API_VERSION = "2026-01-01";

class CashfreeApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "CashfreeApiError";
    this.status = status;
  }
}

function assertCredentials(credentials) {
  if (!credentials?.appId || !credentials?.secretKey || !credentials?.webhookSecret) {
    throw new Error("Cashfree sandbox credentials are missing from the server environment.");
  }
}

async function cashfreeRequest(path, credentials, options = {}) {
  assertCredentials(credentials);
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method ?? "GET",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-api-version": API_VERSION,
      "x-client-id": credentials.appId,
      "x-client-secret": credentials.secretKey,
    },
    signal: AbortSignal.timeout(10_000),
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const responseBody = await response.text();
  let data;
  try {
    data = responseBody ? JSON.parse(responseBody) : {};
  } catch {
    throw new CashfreeApiError(response.status, "Cashfree returned an invalid response.");
  }
  if (!response.ok) {
    throw new CashfreeApiError(
      response.status,
      typeof data.message === "string" ? data.message : "Cashfree request failed.",
    );
  }
  return data;
}

function createOrder(credentials, order, customer) {
  const amount = (order.totalPaise / 100).toFixed(2);
  return cashfreeRequest("/orders", credentials, {
    method: "POST",
    body: {
      order_id: order.id,
      order_amount: amount,
      order_currency: "INR",
      order_expiry_time: order.expiresAt.toDate().toISOString(),
      order_note: "SmartBite order",
      customer_details: {
        customer_id: customer.providerCustomerId,
        customer_phone: customer.phone,
      },
    },
  });
}

function getOrder(credentials, orderId) {
  return cashfreeRequest(`/orders/${encodeURIComponent(orderId)}`, credentials);
}

function getPayments(credentials, orderId) {
  return cashfreeRequest(`/orders/${encodeURIComponent(orderId)}/payments`, credentials);
}

function terminateOrder(credentials, orderId) {
  return cashfreeRequest(`/orders/${encodeURIComponent(orderId)}`, credentials, {
    method: "PATCH",
    body: { order_status: "TERMINATED" },
  });
}

function verifyWebhookSignature(rawBody, timestamp, signature, secret) {
  if (!Buffer.isBuffer(rawBody) || !timestamp || !signature || !secret) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(timestamp), rawBody]))
    .digest();
  let received;
  try {
    received = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

function providerCustomerId(uid) {
  return crypto.createHash("sha256").update(uid).digest("hex").slice(0, 24);
}

module.exports = {
  CashfreeApiError,
  assertCredentials,
  createOrder,
  getOrder,
  getPayments,
  providerCustomerId,
  terminateOrder,
  verifyWebhookSignature,
};

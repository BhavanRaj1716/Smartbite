import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { verifyWebhookSignature } = require("../functions/modules/cashfree.js");
const {
  amountToPaise,
  classifyProviderPayment,
  hasPendingPaymentAttempt,
  successfulPayment,
} = require("../functions/modules/paymentService.js");

test("Cashfree webhook signatures cover the timestamp and exact raw request body", () => {
  const secret = "local-test-secret";
  const timestamp = "1700000000000";
  const rawBody = Buffer.from('{"data":{"payment":{"payment_status":"SUCCESS"}}}');
  const signature = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(timestamp), rawBody]))
    .digest("base64");

  assert.equal(verifyWebhookSignature(rawBody, timestamp, signature, secret), true);
  assert.equal(verifyWebhookSignature(Buffer.from(`${rawBody} `), timestamp, signature, secret), false);
  assert.equal(verifyWebhookSignature(rawBody, `${timestamp}1`, signature, secret), false);
});

test("Cashfree amounts are converted without floating-point rounding", () => {
  assert.equal(amountToPaise("10"), 1000);
  assert.equal(amountToPaise("10.05"), 1005);
  assert.equal(amountToPaise("0.01"), 1);
  assert.equal(amountToPaise("1.234"), null);
});

test("provider expiration keeps stock held only while a payment attempt is pending", () => {
  assert.equal(hasPendingPaymentAttempt([{ payment_status: "NOT_ATTEMPTED" }]), false);
  assert.equal(hasPendingPaymentAttempt([{ payment_status: "PENDING" }]), true);
  assert.equal(hasPendingPaymentAttempt([{ payment_status: "USER_DROPPED" }]), false);
  assert.equal(successfulPayment([{ payment_status: "SUCCESS", cf_payment_id: "ok" }]).cf_payment_id, "ok");
  assert.equal(successfulPayment([{ payment_status: "FAILED" }]), null);
});

test("classifyProviderPayment distinguishes paid, pending, dropped, failed, and expired states", () => {
  assert.deepEqual(
    classifyProviderPayment({ order_status: "PAID" }, [{ payment_status: "SUCCESS", cf_payment_id: "1" }]),
    { state: "SUCCESS", canRetry: false, pending: false, finalizeAs: "PAID" },
  );
  assert.deepEqual(
    classifyProviderPayment({ order_status: "ACTIVE" }, [{ payment_status: "SUCCESS", cf_payment_id: "2" }]),
    { state: "SUCCESS", canRetry: false, pending: false, finalizeAs: "PAID" },
  );
  assert.deepEqual(
    classifyProviderPayment({ order_status: "ACTIVE" }, [
      { payment_status: "FAILED", payment_time: "2026-01-01T10:00:00Z" },
      { payment_status: "PENDING", payment_time: "2026-01-01T09:59:00Z" },
    ]),
    { state: "PENDING", canRetry: false, pending: true, finalizeAs: null },
  );
  assert.deepEqual(
    classifyProviderPayment({ order_status: "ACTIVE" }, [
      { payment_status: "FAILED", payment_time: "2026-01-01T10:00:00Z" },
      { payment_status: "USER_DROPPED", payment_time: "2026-01-01T10:01:00Z" },
    ]),
    { state: "USER_DROPPED", canRetry: true, pending: false, finalizeAs: null },
  );
  assert.deepEqual(
    classifyProviderPayment({ order_status: "ACTIVE" }, [
      { payment_status: "USER_DROPPED", payment_time: "2026-01-01T10:00:00Z" },
      { payment_status: "FAILED", payment_time: "2026-01-01T10:02:00Z" },
    ]),
    { state: "FAILED", canRetry: true, pending: false, finalizeAs: null },
  );
  assert.deepEqual(
    classifyProviderPayment({ order_status: "ACTIVE" }, []),
    { state: "NOT_ATTEMPTED", canRetry: true, pending: false, finalizeAs: null },
  );
  assert.deepEqual(
    classifyProviderPayment({ order_status: "EXPIRED" }, [{ payment_status: "FAILED" }]),
    { state: "EXPIRED", canRetry: false, pending: false, finalizeAs: "EXPIRED" },
  );
  assert.deepEqual(
    classifyProviderPayment({ order_status: "TERMINATED" }, []),
    { state: "EXPIRED", canRetry: false, pending: false, finalizeAs: "TERMINATED" },
  );
});

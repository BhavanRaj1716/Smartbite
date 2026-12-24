import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { verifyWebhookSignature } = require("../functions/modules/cashfree.js");
const {
  amountToPaise,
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

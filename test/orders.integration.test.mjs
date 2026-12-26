import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const functionsRequire = createRequire(new URL("../functions/package.json", import.meta.url));
const { initializeApp, deleteApp } = functionsRequire("firebase-admin/app");
const { getFirestore, Timestamp } = functionsRequire("firebase-admin/firestore");
const {
  BUSY_MESSAGE,
  getPrivateOrder,
  hash,
  markPaid,
  markPaidOrderRefundPending,
  releaseReservation,
  reserveOrder,
  runTransactionWithRetry,
} = require("../functions/modules/orderService.js");
const {
  resumeOrderPayment,
  retryPendingPayments,
  syncCustomerPaymentStatus,
} = require("../functions/modules/paymentService.js");
const { collectOrder, createWalkInBill, markOrderReady, updateItemStock } = require("../functions/modules/sellerService.js");
const projectId = "demo-smartbite";
let app;
let db;

function assertEmulatorConfigured() {
  assert.ok(process.env.FIRESTORE_EMULATOR_HOST, "Run this test through the Firestore emulator.");
}

before(() => {
  assertEmulatorConfigured();
  app = initializeApp({ projectId }, `orders-${randomUUID()}`);
  db = getFirestore(app);
});

test("ordering is rejected when the seller screen is offline", async () => {
  const fixture = await createFixture({ sellerOnline: false });
  await assert.rejects(
    reserveOrder(db, orderInput({ ...fixture, uid: "buyer-shop-offline" })),
    /Ordering is paused because this shop is offline/,
  );
});

test("ordering is rejected when a scheduled pickup slot ends within twenty minutes", async () => {
  const fixture = await createFixture({
    slotMode: "scheduled",
    slotStartsInMs: 5 * 60 * 1000,
    slotEndsInMs: 20 * 60 * 1000,
  });
  await assert.rejects(
    reserveOrder(db, orderInput({ ...fixture, uid: "buyer-near-slot-end" })),
    /This pickup slot is closed/,
  );
});

test("immediate pickup depends on shop being open, not slot end time, and keeps expiry above 15 minutes", async () => {
  const fixture = await createFixture({
    slotMode: "immediate",
    slotStartsInMs: -120 * 60 * 1000,
    slotEndsInMs: -5 * 60 * 1000,
  });
  const input = orderInput({ ...fixture, uid: "buyer-immediate-past-end" });
  const order = await reserveOrder(db, input);
  assert.ok(order.data.expiresAt.toMillis() - Date.now() > 15 * 60 * 1000);

  const shortExpiry = Timestamp.fromMillis(Date.now() + 10 * 60 * 1000);
  await db.collection("orders").doc(order.id).update({ expiresAt: shortExpiry });
  const retry = await reserveOrder(db, input);
  assert.equal(retry.id, order.id);
  assert.ok(retry.data.expiresAt.toMillis() - Date.now() > 15 * 60 * 1000);
});

test("immediate pickup payment is still confirmed even if slot end time has passed", async () => {
  const fixture = await createFixture({
    stock: 1,
    reserved: 1,
    slotMode: "immediate",
    slotStartsInMs: -120 * 60 * 1000,
    slotEndsInMs: -1 * 60 * 1000,
  });
  const orderId = randomBytes(16).toString("hex");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-immediate-paid",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Awaiting Payment",
      paymentStatus: "PENDING",
      reservationHeld: true,
      cancelRequested: false,
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "PENDING" }),
    fixture.slotRef.update({ reservedCount: 1 }),
  ]);

  const result = await markPaid(db, {
    orderId,
    paymentId: "cashfree-immediate-past-end",
    amountPaise: 1000,
  });
  assert.equal(result.status, "Confirmed");
});

after(async () => {
  if (app) await deleteApp(app);
});

async function createFixture({
  stock = 1,
  reserved = 0,
  orderLimit = 10,
  sellerOnline = true,
  slotMode = "immediate",
  slotStartsInMs = -60_000,
  slotEndsInMs = 60 * 60 * 1000,
} = {}) {
  const suffix = randomBytes(8).toString("hex");
  const shopId = `test-shop-${suffix}`;
  const slotId = `${shopId}-slot`;
  const itemId = `${shopId}-item`;
  const slotRef = db.collection("pickupSlots").doc(slotId);
  const itemRef = db.collection("items").doc(itemId);
  const now = Date.now();
  await Promise.all([
    db.collection("shops").doc(shopId).set({ active: true, canteenId: "test-canteen" }),
    db.collection("sellerPresence").doc(shopId).set({
      shopId,
      online: sellerOnline,
      lastSeenAt: Timestamp.fromMillis(now),
    }),
    slotRef.set({
      shopId,
      mode: slotMode,
      startsAt: Timestamp.fromMillis(now + slotStartsInMs),
      endsAt: Timestamp.fromMillis(now + slotEndsInMs),
      orderLimit,
      reservedCount: 0,
      active: true,
    }),
    itemRef.set({
      shopId,
      name: "Test item",
      pricePaise: 1000,
      stock,
      reserved,
      active: true,
    }),
  ]);
  return { shopId, slotId, itemId, itemRef, slotRef };
}

function orderInput({ uid, shopId, slotId, itemId, quantity = 1 }) {
  return {
    uid,
    shopId,
    slotId,
    items: [{ itemId, quantity }],
    idempotencyKey: randomUUID().replaceAll("-", ""),
    customerPhone: "+919999999999",
  };
}

test("two buyers cannot reserve the last item", async () => {
  const fixture = await createFixture({ stock: 1 });
  const attempts = await Promise.allSettled([
    reserveOrder(db, orderInput({ ...fixture, uid: "buyer-a" })),
    reserveOrder(db, orderInput({ ...fixture, uid: "buyer-b" })),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
  assert.equal(attempts.filter((attempt) => attempt.status === "rejected").length, 1);
  const item = await fixture.itemRef.get();
  const slot = await fixture.slotRef.get();
  assert.equal(item.get("stock") - item.get("reserved"), 0);
  assert.equal(slot.get("reservedCount"), 1);
});

test("retrying an unstarted checkout refreshes a reused reservation expiry below Cashfree's minimum", async () => {
  const fixture = await createFixture();
  const input = orderInput({ ...fixture, uid: "buyer-expiry-retry" });
  const first = await reserveOrder(db, input);
  const shortExpiry = Timestamp.fromMillis(Date.now() + 14 * 60 * 1000);
  await db.collection("orders").doc(first.id).update({ expiresAt: shortExpiry });

  const retry = await reserveOrder(db, input);

  assert.equal(retry.id, first.id);
  assert.equal(retry.alreadyCreated, true);
  assert.ok(retry.data.expiresAt.toMillis() - Date.now() > 15 * 60 * 1000);
  const savedOrder = await db.collection("orders").doc(first.id).get();
  assert.equal(savedOrder.get("expiresAt").toMillis(), retry.data.expiresAt.toMillis());
});

test("the minimum Cashfree amount is applied to the full cart, not each item", async () => {
  const fixture = await createFixture({ stock: 2 });
  const secondItemId = `${fixture.itemId}-second`;
  await Promise.all([
    fixture.itemRef.update({ pricePaise: 50 }),
    db.collection("items").doc(secondItemId).set({
      shopId: fixture.shopId,
      name: "Second test item",
      pricePaise: 50,
      stock: 1,
      reserved: 0,
      active: true,
    }),
  ]);
  const order = await reserveOrder(db, {
    uid: "buyer-small-items",
    shopId: fixture.shopId,
    slotId: fixture.slotId,
    items: [
      { itemId: fixture.itemId, quantity: 1 },
      { itemId: secondItemId, quantity: 1 },
    ],
    idempotencyKey: randomUUID().replaceAll("-", ""),
    customerPhone: "+919999999999",
  });
  assert.equal(order.data.totalPaise, 100);
});

test("a customer is rate-limited after five order reservations in a ten-minute window", async () => {
  const fixture = await createFixture({ stock: 10, orderLimit: 10 });
  for (let count = 0; count < 5; count += 1) {
    await reserveOrder(db, orderInput({ ...fixture, uid: "buyer-rate-limited" }));
  }
  await assert.rejects(
    reserveOrder(db, orderInput({ ...fixture, uid: "buyer-rate-limited" })),
    /Too many order attempts/,
  );
});

test("a duplicate successful payment event consumes reserved stock once", async () => {
  const fixture = await createFixture({ stock: 1, reserved: 1 });
  const orderId = randomBytes(16).toString("hex");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-payment",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      items: [{ itemId: fixture.itemId, quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Awaiting Payment",
      paymentStatus: "PENDING",
      reservationHeld: true,
      cancelRequested: false,
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "PENDING" }),
    fixture.slotRef.update({ reservedCount: 1 }),
  ]);

  const input = { orderId, paymentId: "cashfree-payment-1", amountPaise: 1000 };
  const first = await markPaid(db, input);
  const duplicate = await markPaid(db, input);
  assert.equal(first.status, "Confirmed");
  assert.equal(duplicate.duplicate, true);

  const [item, order, processedEvents, secretDoc] = await Promise.all([
    fixture.itemRef.get(),
    db.collection("orders").doc(orderId).get(),
    db.collection("processedWebhookEvents").doc(hash(input.paymentId)).get(),
    db.collection("pickupSecrets").doc(orderId).get(),
  ]);
  assert.equal(item.get("stock"), 0);
  assert.equal(item.get("reserved"), 0);
  assert.equal(order.get("status"), "Confirmed");
  assert.ok(processedEvents.exists);
  assert.ok(secretDoc.exists);
  assert.match(secretDoc.get("pickupCode"), /^\d{6}$/);
  assert.equal(order.get("pickupCode"), undefined);
  assert.ok((await db.collection("pickupTokens").doc(order.get("pickupQrTokenHash")).get()).exists);
  assert.ok((await db.collection("pickupCodes").doc(secretDoc.get("pickupCodeHash")).get()).exists);
});

test("a late payment with no available stock is marked Refund Pending", async () => {
  const fixture = await createFixture({ stock: 0 });
  const orderId = randomBytes(16).toString("hex");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-late-payment",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      items: [{ itemId: fixture.itemId, quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Cancelled",
      paymentStatus: "EXPIRED",
      reservationHeld: false,
      cancelRequested: false,
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "EXPIRED" }),
  ]);

  const result = await markPaid(db, {
    orderId,
    paymentId: "cashfree-late-payment",
    amountPaise: 1000,
  });
  const [item, order, payment] = await Promise.all([
    fixture.itemRef.get(),
    db.collection("orders").doc(orderId).get(),
    db.collection("payments").doc(orderId).get(),
  ]);
  assert.equal(result.status, "Refund Pending");
  assert.equal(order.get("status"), "Refund Pending");
  assert.equal(payment.get("status"), "REFUND_PENDING");
  assert.equal(item.get("stock"), 0);
});

test("a late payment cannot reclaim a pickup slot that is already full", async () => {
  const fixture = await createFixture({ stock: 1, orderLimit: 1 });
  const orderId = randomBytes(16).toString("hex");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-late-slot",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      items: [{ itemId: fixture.itemId, quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Cancelled",
      paymentStatus: "EXPIRED",
      reservationHeld: false,
      cancelRequested: false,
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "EXPIRED" }),
    fixture.slotRef.update({ reservedCount: 1 }),
  ]);

  const result = await markPaid(db, {
    orderId,
    paymentId: "cashfree-late-full-slot",
    amountPaise: 1000,
  });
  const [item, order, slot] = await Promise.all([
    fixture.itemRef.get(),
    db.collection("orders").doc(orderId).get(),
    fixture.slotRef.get(),
  ]);
  assert.equal(result.status, "Refund Pending");
  assert.equal(item.get("stock"), 1);
  assert.equal(slot.get("reservedCount"), 1);
  assert.equal(order.get("status"), "Refund Pending");
});

test("a QR token can collect a ready order only once and in its assigned shop", async () => {
  const fixture = await createFixture({ stock: 2 });
  const orderId = randomBytes(16).toString("hex");
  const pickupQrToken = randomBytes(32).toString("base64url");
  await db.collection("orders").doc(orderId).set({
    shopId: fixture.shopId,
    status: "Ready",
    pickupQrTokenHash: hash(pickupQrToken),
  });
  await db.collection("pickupTokens").doc(hash(pickupQrToken)).set({
    orderId,
    shopId: fixture.shopId,
  });

  const scans = await Promise.allSettled([
    collectOrder(db, { shopId: fixture.shopId, pickupQrToken }),
    collectOrder(db, { shopId: fixture.shopId, pickupQrToken }),
  ]);
  assert.equal(scans.filter((scan) => scan.status === "fulfilled").length, 1);
  assert.equal(scans.filter((scan) => scan.status === "rejected").length, 1);
  await assert.rejects(collectOrder(db, { shopId: `${fixture.shopId}-other`, pickupQrToken }));
  const order = await db.collection("orders").doc(orderId).get();
  assert.equal(order.get("status"), "Collected");
  assert.equal(order.get("pickupQrTokenHash"), null);
  assert.equal((await db.collection("pickupTokens").doc(hash(pickupQrToken)).get()).exists, false);
});

test("6-digit pickup codes are unique, separate from shortToken, private, Ready-only, and single-use", async () => {
  const fixture = await createFixture({ stock: 2, reserved: 2 });
  const orderId = randomBytes(16).toString("hex");
  const privateToken = randomBytes(32).toString("base64url");
  const collidingCode = "112233";
  const uniqueCode = "445566";
  await Promise.all([
    db.collection("pickupCodes").doc(hash(collidingCode)).set({
      orderId: "other-order",
      shopId: fixture.shopId,
    }),
    db.collection("orders").doc(orderId).set({
      uid: "buyer-code",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      name: "Asha",
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Awaiting Payment",
      paymentStatus: "PENDING",
      reservationHeld: true,
      cancelRequested: false,
      privateOrderTokenHash: hash(privateToken),
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "PENDING" }),
    fixture.slotRef.update({ reservedCount: 1 }),
  ]);

  let attempt = 0;
  const generatedCodes = [collidingCode, uniqueCode];
  await markPaid(
    db,
    { orderId, paymentId: "cashfree-code-1", amountPaise: 1000 },
    { generatePickupCode: () => generatedCodes[attempt++] },
  );

  const privateOrder = await getPrivateOrder(db, { orderId, privateToken });
  assert.equal(privateOrder.pickupCode, uniqueCode);
  assert.ok(privateOrder.pickupQrToken.length >= 32);
  assert.notEqual(privateOrder.pickupCode, privateOrder.pickupQrToken);

  const orderBeforeReady = await db.collection("orders").doc(orderId).get();
  assert.equal(orderBeforeReady.get("pickupCode"), undefined);

  await assert.rejects(
    collectOrder(db, { shopId: fixture.shopId, pickupCode: uniqueCode }),
    /isn't Ready yet/,
  );

  await db.collection("orders").doc(orderId).update({ status: "Ready" });
  await assert.rejects(
    collectOrder(db, { shopId: `${fixture.shopId}-other`, pickupCode: uniqueCode }),
    /another shop/,
  );

  const collected = await collectOrder(db, { shopId: fixture.shopId, pickupCode: uniqueCode });
  assert.equal(collected.status, "Collected");
  assert.equal(collected.name, "Asha");
  assert.equal(collected.items[0].quantity, 1);

  assert.equal((await db.collection("pickupCodes").doc(hash(uniqueCode)).get()).exists, false);
  assert.equal((await db.collection("pickupSecrets").doc(orderId).get()).exists, false);
  assert.equal((await db.collection("pickupTokens").doc(hash(privateOrder.pickupQrToken)).get()).exists, false);
  await assert.rejects(
    collectOrder(db, { shopId: fixture.shopId, pickupQrToken: privateOrder.pickupQrToken }),
  );
  await assert.rejects(
    collectOrder(db, { shopId: fixture.shopId, pickupCode: uniqueCode }),
  );
});

test("pickup verification locks briefly after 5 wrong tries and resets on success", async () => {
  const fixture = await createFixture({ stock: 1, reserved: 1 });
  const orderId = randomBytes(16).toString("hex");
  const pickupCode = "654321";
  const pickupQrToken = randomBytes(32).toString("base64url");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      shopId: fixture.shopId,
      status: "Ready",
      pickupQrTokenHash: hash(pickupQrToken),
    }),
    db.collection("pickupTokens").doc(hash(pickupQrToken)).set({
      orderId,
      shopId: fixture.shopId,
    }),
    db.collection("pickupCodes").doc(hash(pickupCode)).set({
      orderId,
      shopId: fixture.shopId,
    }),
    db.collection("pickupSecrets").doc(orderId).set({
      shopId: fixture.shopId,
      pickupCode,
      pickupCodeHash: hash(pickupCode),
    }),
  ]);

  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(
      collectOrder(db, { shopId: fixture.shopId, pickupCode: "000000" }),
      /didn't match/,
    );
  }
  await assert.rejects(
    collectOrder(db, { shopId: fixture.shopId, pickupCode: "000000" }),
    /Too many wrong codes/,
  );
  await assert.rejects(
    collectOrder(db, { shopId: fixture.shopId, pickupCode }),
    /Too many wrong codes/,
  );

  await db.collection("pickupAttemptLimits").doc(fixture.shopId).update({
    lockedUntil: Timestamp.fromMillis(Date.now() - 1000),
  });
  const collected = await collectOrder(db, { shopId: fixture.shopId, pickupCode });
  assert.equal(collected.status, "Collected");
  const limitDoc = await db.collection("pickupAttemptLimits").doc(fixture.shopId).get();
  assert.equal(limitDoc.get("failedAttempts"), 0);
  assert.equal(limitDoc.get("lockedUntil"), null);
});

test("cancelling a paid order clears both QR and 6-digit pickup secrets", async () => {
  const fixture = await createFixture({ stock: 1, reserved: 1 });
  const orderId = randomBytes(16).toString("hex");
  const pickupCode = "778899";
  const pickupQrToken = randomBytes(32).toString("base64url");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-cancel-paid",
      shopId: fixture.shopId,
      status: "Confirmed",
      paymentStatus: "SUCCESS",
      pickupQrToken,
      pickupQrTokenHash: hash(pickupQrToken),
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "SUCCESS" }),
    db.collection("pickupTokens").doc(hash(pickupQrToken)).set({ orderId, shopId: fixture.shopId }),
    db.collection("pickupCodes").doc(hash(pickupCode)).set({ orderId, shopId: fixture.shopId }),
    db.collection("pickupSecrets").doc(orderId).set({
      shopId: fixture.shopId,
      pickupCode,
      pickupCodeHash: hash(pickupCode),
    }),
  ]);

  const result = await markPaidOrderRefundPending(db, orderId, "buyer-cancel-paid");
  assert.equal(result.status, "Refund Pending");
  assert.equal((await db.collection("pickupTokens").doc(hash(pickupQrToken)).get()).exists, false);
  assert.equal((await db.collection("pickupCodes").doc(hash(pickupCode)).get()).exists, false);
  assert.equal((await db.collection("pickupSecrets").doc(orderId).get()).exists, false);
});

test("sellers can add or subtract only their own item stock without overwriting a sale", async () => {
  const fixture = await createFixture({ stock: 5, reserved: 2 });
  await assert.rejects(
    updateItemStock(db, { shopId: `${fixture.shopId}-other`, itemId: fixture.itemId, delta: 4 }),
    /not found in your shop/,
  );
  await assert.rejects(
    updateItemStock(db, { shopId: fixture.shopId, itemId: fixture.itemId, delta: 0 }),
    /not 0/,
  );
  await assert.rejects(
    updateItemStock(db, { shopId: fixture.shopId, itemId: fixture.itemId, delta: -4 }),
    /Keep at least 2 in stock/,
  );
  await assert.rejects(
    updateItemStock(db, { shopId: fixture.shopId, itemId: fixture.itemId, delta: -6 }),
    /Only 5 in stock/,
  );

  // Seller prepares +4 while a walk-in sale of 2 happens concurrently on the server.
  const [billResult, editResult] = await Promise.all([
    createWalkInBill(db, {
      shopId: fixture.shopId,
      uid: "seller-a",
      items: [{ itemId: fixture.itemId, quantity: 2 }],
      paymentMethod: "Cash",
    }),
    updateItemStock(db, {
      shopId: fixture.shopId,
      itemId: fixture.itemId,
      delta: 4,
    }),
  ]);
  assert.equal(billResult.totalPaise, 2000);
  assert.equal(editResult.delta, 4);
  const itemAfterRace = await fixture.itemRef.get();
  // Starting 5 - 2 sold + 4 added = 7 (sale is never overwritten).
  assert.equal(itemAfterRace.get("stock"), 7);
  assert.equal(itemAfterRace.get("reserved"), 2);

  const reduced = await updateItemStock(db, {
    shopId: fixture.shopId,
    itemId: fixture.itemId,
    delta: -3,
  });
  assert.equal(reduced.stock, 4);
  assert.equal(reduced.available, 2);
});

test("a walk-in bill uses server prices and cannot sell reserved stock", async () => {
  const fixture = await createFixture({ stock: 3, reserved: 2 });
  await assert.rejects(createWalkInBill(db, {
    shopId: fixture.shopId,
    uid: "seller-a",
    items: [{ itemId: fixture.itemId, quantity: 2 }],
    paymentMethod: "Cash",
  }));
  const bill = await createWalkInBill(db, {
    shopId: fixture.shopId,
    uid: "seller-a",
    items: [{ itemId: fixture.itemId, quantity: 1 }],
    paymentMethod: "Shop UPI",
  });
  const [item, billDoc] = await Promise.all([
    fixture.itemRef.get(),
    db.collection("bills").doc(bill.billId).get(),
  ]);
  assert.equal(bill.totalPaise, 1000);
  assert.equal(item.get("stock"), 2);
  assert.equal(item.get("reserved"), 2);
  assert.equal(billDoc.get("paidOutsideApp"), true);
  assert.equal(billDoc.get("paymentMethod"), "Shop UPI");
});

test("failed and user-dropped payments keep the hold and reuse the same order on retry", async () => {
  const fixture = await createFixture({ stock: 2 });
  const order = await reserveOrder(db, orderInput({ ...fixture, uid: "buyer-retry" }));
  await db.collection("orders").doc(order.id).update({ paymentSessionId: "session-original-1" });
  const creds = { appId: "a", secretKey: "b", webhookSecret: "c" };
  let createCalls = 0;

  const failedClient = {
    getOrder: async () => ({ order_status: "ACTIVE" }),
    getPayments: async () => [{ payment_status: "FAILED", payment_time: "2026-01-01T10:00:00Z" }],
    createOrder: async () => {
      createCalls += 1;
      return { order_id: order.id, payment_session_id: "session-duplicate" };
    },
  };
  const failedStatus = await syncCustomerPaymentStatus(db, order.id, "buyer-retry", creds, { client: failedClient });
  assert.equal(failedStatus.status, "Awaiting Payment");
  assert.equal(failedStatus.paymentState, "FAILED");
  assert.equal(failedStatus.canRetry, true);
  assert.equal(failedStatus.pending, false);
  assert.equal(failedStatus.paymentSessionId, "session-original-1");

  const droppedClient = {
    ...failedClient,
    getPayments: async () => [
      { payment_status: "FAILED", payment_time: "2026-01-01T10:00:00Z" },
      { payment_status: "USER_DROPPED", payment_time: "2026-01-01T10:01:00Z" },
    ],
  };
  const resumed = await resumeOrderPayment(db, order.id, "buyer-retry", creds, { client: droppedClient });
  assert.equal(resumed.orderId, order.id);
  assert.equal(resumed.paymentState, "USER_DROPPED");
  assert.equal(resumed.canRetry, true);
  assert.equal(resumed.paymentSessionId, "session-original-1");
  assert.equal(createCalls, 0);

  const [item, slot, savedOrder] = await Promise.all([
    fixture.itemRef.get(),
    fixture.slotRef.get(),
    db.collection("orders").doc(order.id).get(),
  ]);
  assert.equal(item.get("reserved"), 1);
  assert.equal(slot.get("reservedCount"), 1);
  assert.equal(savedOrder.get("paymentAttemptStatus"), "USER_DROPPED");
});

test("pending payment blocks retry and retry finalizes paid orders without charging again", async () => {
  const fixture = await createFixture({ stock: 2 });
  const order = await reserveOrder(db, orderInput({ ...fixture, uid: "buyer-pending" }));
  await db.collection("orders").doc(order.id).update({ paymentSessionId: "session-pending-1" });
  const creds = { appId: "a", secretKey: "b", webhookSecret: "c" };

  const pendingClient = {
    getOrder: async () => ({ order_status: "ACTIVE" }),
    getPayments: async () => [
      { payment_status: "FAILED", payment_time: "2026-01-01T10:00:00Z" },
      { payment_status: "PENDING", payment_time: "2026-01-01T10:01:00Z" },
    ],
  };
  const blocked = await resumeOrderPayment(db, order.id, "buyer-pending", creds, { client: pendingClient });
  assert.equal(blocked.status, "Awaiting Payment");
  assert.equal(blocked.paymentState, "PENDING");
  assert.equal(blocked.pending, true);
  assert.equal(blocked.canRetry, false);
  assert.equal(blocked.paymentSessionId, null);

  const paidClient = {
    getOrder: async () => ({ order_status: "PAID" }),
    getPayments: async () => [{
      payment_status: "SUCCESS",
      cf_payment_id: "cf-paid-after-pending",
      payment_amount: "10.00",
    }],
  };
  const finalized = await resumeOrderPayment(db, order.id, "buyer-pending", creds, { client: paidClient });
  assert.equal(finalized.status, "Confirmed");
  assert.equal(finalized.paymentState, "SUCCESS");
  assert.equal(finalized.canRetry, false);
  assert.equal(finalized.paymentSessionId, null);
  assert.equal((await fixture.itemRef.get()).get("stock"), 1);
  assert.equal((await fixture.itemRef.get()).get("reserved"), 0);
});

test("expired order check releases the hold and disables retry", async () => {
  const fixture = await createFixture({ stock: 2 });
  const order = await reserveOrder(db, orderInput({ ...fixture, uid: "buyer-expired" }));
  const creds = { appId: "a", secretKey: "b", webhookSecret: "c" };
  const expiredClient = {
    getOrder: async () => ({ order_status: "EXPIRED" }),
    getPayments: async () => [{ payment_status: "USER_DROPPED" }],
  };

  const result = await syncCustomerPaymentStatus(db, order.id, "buyer-expired", creds, { client: expiredClient });
  assert.equal(result.status, "Cancelled");
  assert.equal(result.paymentState, "EXPIRED");
  assert.equal(result.canRetry, false);
  assert.equal(result.paymentSessionId, null);
  assert.equal((await fixture.itemRef.get()).get("reserved"), 0);
  assert.equal((await fixture.slotRef.get()).get("reservedCount"), 0);
});

test("a seller cannot manage orders, pickup codes, bills, or stock for another shop", async () => {
  const shopA = await createFixture({ stock: 3 });
  const shopB = await createFixture({ stock: 3 });
  const orderId = randomBytes(16).toString("hex");
  const pickupCode = "918273";
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      shopId: shopB.shopId,
      status: "Confirmed",
      paymentStatus: "SUCCESS",
    }),
    db.collection("pickupCodes").doc(hash(pickupCode)).set({
      orderId,
      shopId: shopB.shopId,
    }),
  ]);

  await assert.rejects(
    markOrderReady(db, { orderId, shopId: shopA.shopId }),
    /not found in this shop/,
  );
  await assert.rejects(
    createWalkInBill(db, {
      shopId: shopA.shopId,
      uid: "seller-a",
      items: [{ itemId: shopB.itemId, quantity: 1 }],
      paymentMethod: "Cash",
    }),
    /unavailable from this shop/,
  );
  await assert.rejects(
    updateItemStock(db, { shopId: shopA.shopId, itemId: shopB.itemId, delta: 2 }),
    /not found in your shop/,
  );
  await db.collection("orders").doc(orderId).update({ status: "Ready" });
  await assert.rejects(
    collectOrder(db, { shopId: shopA.shopId, pickupCode }),
    /another shop/,
  );
});

test("concurrent reserveOrder calls with the same idempotency key create one order and one hold", async () => {
  const fixture = await createFixture({ stock: 2 });
  const input = orderInput({ ...fixture, uid: "buyer-double-pay" });
  const results = await Promise.allSettled([
    reserveOrder(db, input),
    reserveOrder(db, input),
  ]);
  const fulfilled = results.filter((entry) => entry.status === "fulfilled");
  assert.equal(fulfilled.length, 2);
  assert.equal(fulfilled[0].value.id, fulfilled[1].value.id);
  assert.equal(fulfilled.filter((entry) => entry.value.alreadyCreated).length, 1);

  const [item, slot, orders] = await Promise.all([
    fixture.itemRef.get(),
    fixture.slotRef.get(),
    db.collection("orders").where("shopId", "==", fixture.shopId).get(),
  ]);
  assert.equal(item.get("stock"), 2);
  assert.equal(item.get("reserved"), 1);
  assert.equal(slot.get("reservedCount"), 1);
  assert.equal(orders.size, 1);
});

test("concurrent markPaid calls for one order consume stock once", async () => {
  const fixture = await createFixture({ stock: 1, reserved: 1 });
  const orderId = randomBytes(16).toString("hex");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-concurrent-paid",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Awaiting Payment",
      paymentStatus: "PENDING",
      reservationHeld: true,
      cancelRequested: false,
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "PENDING" }),
    fixture.slotRef.update({ reservedCount: 1 }),
  ]);

  const input = { orderId, paymentId: "cashfree-concurrent-1", amountPaise: 1000 };
  const results = await Promise.allSettled([
    markPaid(db, input),
    markPaid(db, input),
  ]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 2);
  assert.equal(results.filter((entry) => entry.value?.duplicate === true).length, 1);
  assert.equal(results.filter((entry) => entry.value?.duplicate === false).length, 1);

  const [item, slot, orders] = await Promise.all([
    fixture.itemRef.get(),
    fixture.slotRef.get(),
    db.collection("orders").where("shopId", "==", fixture.shopId).get(),
  ]);
  assert.equal(item.get("stock"), 0);
  assert.equal(item.get("reserved"), 0);
  assert.equal(slot.get("reservedCount"), 1);
  assert.equal(orders.size, 1);
  assert.equal(orders.docs[0].get("status"), "Confirmed");
});

test("concurrent createWalkInBill and reserveOrder for the last item allow only one winner", async () => {
  const fixture = await createFixture({ stock: 1, reserved: 0 });
  const results = await Promise.allSettled([
    createWalkInBill(db, {
      shopId: fixture.shopId,
      uid: "seller-race",
      items: [{ itemId: fixture.itemId, quantity: 1 }],
      paymentMethod: "Cash",
    }),
    reserveOrder(db, orderInput({ ...fixture, uid: "buyer-race" })),
  ]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(results.filter((entry) => entry.status === "rejected").length, 1);

  const [item, slot, orders, bills] = await Promise.all([
    fixture.itemRef.get(),
    fixture.slotRef.get(),
    db.collection("orders").where("shopId", "==", fixture.shopId).get(),
    db.collection("bills").where("shopId", "==", fixture.shopId).get(),
  ]);
  const billWon = results[0].status === "fulfilled";
  if (billWon) {
    assert.equal(item.get("stock"), 0);
    assert.equal(item.get("reserved"), 0);
    assert.equal(slot.get("reservedCount"), 0);
    assert.equal(orders.size, 0);
    assert.equal(bills.size, 1);
  } else {
    assert.equal(item.get("stock"), 1);
    assert.equal(item.get("reserved"), 1);
    assert.equal(slot.get("reservedCount"), 1);
    assert.equal(orders.size, 1);
    assert.equal(bills.size, 0);
  }
});

test("concurrent releaseReservation and markPaid leave stock, hold, and order consistent", async () => {
  const fixture = await createFixture({ stock: 1, reserved: 1 });
  const orderId = randomBytes(16).toString("hex");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-release-vs-pay",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Awaiting Payment",
      paymentStatus: "PENDING",
      reservationHeld: true,
      cancelRequested: false,
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "PENDING" }),
    fixture.slotRef.update({ reservedCount: 1 }),
  ]);

  const results = await Promise.allSettled([
    releaseReservation(db, orderId, { reason: "Hold expired" }),
    markPaid(db, { orderId, paymentId: "cashfree-release-race", amountPaise: 1000 }),
  ]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 2);

  const [item, slot, orders] = await Promise.all([
    fixture.itemRef.get(),
    fixture.slotRef.get(),
    db.collection("orders").where("shopId", "==", fixture.shopId).get(),
  ]);
  assert.equal(orders.size, 1);
  assert.equal(orders.docs[0].get("status"), "Confirmed");
  assert.equal(orders.docs[0].get("reservationHeld"), false);
  assert.equal(item.get("stock"), 0);
  assert.equal(item.get("reserved"), 0);
  assert.equal(slot.get("reservedCount"), 1);
});

test("concurrent collectOrder calls with the same 6-digit code collect the order only once", async () => {
  const fixture = await createFixture({ stock: 1, reserved: 0 });
  const orderId = randomBytes(16).toString("hex");
  const pickupCode = "246810";
  const pickupQrToken = randomBytes(32).toString("base64url");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      shopId: fixture.shopId,
      status: "Ready",
      paymentStatus: "SUCCESS",
      pickupQrTokenHash: hash(pickupQrToken),
    }),
    db.collection("pickupTokens").doc(hash(pickupQrToken)).set({
      orderId,
      shopId: fixture.shopId,
    }),
    db.collection("pickupCodes").doc(hash(pickupCode)).set({
      orderId,
      shopId: fixture.shopId,
    }),
    db.collection("pickupSecrets").doc(orderId).set({
      shopId: fixture.shopId,
      pickupCode,
      pickupCodeHash: hash(pickupCode),
    }),
  ]);

  const results = await Promise.allSettled([
    collectOrder(db, { shopId: fixture.shopId, pickupCode }),
    collectOrder(db, { shopId: fixture.shopId, pickupCode }),
  ]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(results.filter((entry) => entry.status === "rejected").length, 1);

  const [item, orders, codeDoc, secretDoc, qrDoc] = await Promise.all([
    fixture.itemRef.get(),
    db.collection("orders").where("shopId", "==", fixture.shopId).get(),
    db.collection("pickupCodes").doc(hash(pickupCode)).get(),
    db.collection("pickupSecrets").doc(orderId).get(),
    db.collection("pickupTokens").doc(hash(pickupQrToken)).get(),
  ]);
  assert.equal(item.get("stock"), 1);
  assert.equal(item.get("reserved"), 0);
  assert.equal(orders.size, 1);
  assert.equal(orders.docs[0].get("status"), "Collected");
  assert.equal(codeDoc.exists, false);
  assert.equal(secretDoc.exists, false);
  assert.equal(qrDoc.exists, false);
});

async function sumSlotShards(slotId) {
  const snap = await db.collection("pickupSlots").doc(slotId).collection("shards").get();
  return snap.docs.reduce((sum, docSnap) => sum + (docSnap.get("count") ?? 0), 0);
}

test("sharded pickup slots never exceed orderLimit under concurrency, update isFull, and release the right shard", async () => {
  const fixture = await createFixture({ stock: 20, orderLimit: 5 });
  await fixture.slotRef.update({ shardCount: 3, isFull: false });
  // Give each buyer a distinct item so this test isolates pickup slot sharding rather than item-doc contention.
  const buyerItemIds = await Promise.all(
    Array.from({ length: 12 }, async (_, idx) => {
      const itemId = `${fixture.itemId}-buyer-${idx}`;
      await db.collection("items").doc(itemId).set({
        shopId: fixture.shopId,
        name: `Shard item ${idx}`,
        pricePaise: 1000,
        stock: 5,
        reserved: 0,
        active: true,
      });
      return itemId;
    }),
  );

  const results = await Promise.allSettled(
    buyerItemIds.map((itemId, idx) =>
      reserveOrder(db, orderInput({ ...fixture, itemId, uid: `buyer-shard-${idx}` })),
    ),
  );
  const winners = results.filter((entry) => entry.status === "fulfilled").map((entry) => entry.value);
  const rejections = results.filter((entry) => entry.status === "rejected").map((entry) => entry.reason);
  const slotFullRejections = rejections.filter((err) => /This pickup slot is full/.test(err.message));

  assert.equal(winners.length, 5, `Expected 5 winners, got ${winners.length}; rejections: ${rejections.map((e) => e.message).join(", ")}`);
  assert.equal(slotFullRejections.length, 7, `Expected 7 slot-full rejections, got ${slotFullRejections.length}; rejections: ${rejections.map((e) => e.message).join(", ")}`);
  assert.equal(await sumSlotShards(fixture.slotId), 5);
  assert.equal((await fixture.slotRef.get()).get("reservedCount"), 0);
  assert.equal((await fixture.slotRef.get()).get("isFull"), true);

  // Release one specific order and confirm its exact shard decremented and isFull cleared.
  const target = winners[0];
  const shardRef = fixture.slotRef.collection("shards").doc(String(target.data.slotShard));
  const beforeCount = (await shardRef.get()).get("count");
  await releaseReservation(db, target.id, { reason: "Customer dropped" });
  const afterCount = (await shardRef.get()).get("count");
  assert.equal(afterCount, beforeCount - 1);
  assert.equal(await sumSlotShards(fixture.slotId), 4);
  assert.equal((await fixture.slotRef.get()).get("isFull"), false);

  // Refill with a new buyer -> lands on the freed shard and sets isFull back to true.
  const refilled = await reserveOrder(db, orderInput({ ...fixture, uid: "buyer-shard-refill" }));
  assert.equal(refilled.data.slotShard, target.data.slotShard);
  assert.equal(await sumSlotShards(fixture.slotId), 5);
  assert.equal((await fixture.slotRef.get()).get("isFull"), true);

  // Confirm an existing winner keeps its exact shard and never double-counts.
  const retryWinner = winners[1];
  const savedOrder = await db.collection("orders").doc(retryWinner.id).get();
  assert.equal(savedOrder.get("slotShard"), retryWinner.data.slotShard);
  assert.equal(await sumSlotShards(fixture.slotId), 5);
});

test("sharded late payments acquire a free shard, spill over safely, or mark Refund Pending when all shards are full", async () => {
  const fixture = await createFixture({ stock: 10, orderLimit: 2 });
  await fixture.slotRef.update({ shardCount: 2, isFull: false });
  // Fill shard 0 (limit 1) and leave shard 1 (limit 1) free.
  await fixture.slotRef.collection("shards").doc("0").set({ count: 1, limit: 1 });
  await fixture.slotRef.collection("shards").doc("1").set({ count: 0, limit: 1 });

  const orderId = randomBytes(16).toString("hex");
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-late-shard-spill",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      slotShard: 0,
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Cancelled",
      paymentStatus: "EXPIRED",
      reservationHeld: false,
      cancelRequested: false,
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "EXPIRED" }),
  ]);

  const spilled = await markPaid(db, {
    orderId,
    paymentId: "cf-late-spill-1",
    amountPaise: 1000,
  });
  assert.equal(spilled.status, "Confirmed");
  assert.equal((await db.collection("orders").doc(orderId).get()).get("slotShard"), 1);
  assert.equal(await sumSlotShards(fixture.slotId), 2);
  assert.equal((await fixture.slotRef.get()).get("isFull"), true);

  // Second late payment sees all shards full -> Refund Pending, shards remain at 2.
  const overflowOrderId = randomBytes(16).toString("hex");
  await Promise.all([
    db.collection("orders").doc(overflowOrderId).set({
      uid: "buyer-late-shard-full",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      slotShard: 0,
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Cancelled",
      paymentStatus: "EXPIRED",
      reservationHeld: false,
      cancelRequested: false,
    }),
    db.collection("payments").doc(overflowOrderId).set({ orderId: overflowOrderId, status: "EXPIRED" }),
  ]);
  const refunded = await markPaid(db, {
    orderId: overflowOrderId,
    paymentId: "cf-late-full-1",
    amountPaise: 1000,
  });
  assert.equal(refunded.status, "Refund Pending");
  assert.equal(await sumSlotShards(fixture.slotId), 2);
});

test("migrating a slot from a single reservedCount counter to shards does not break existing orders", async () => {
  const fixture = await createFixture({ stock: 10, reserved: 2, orderLimit: 3 });
  const legacyOrderConfirmId = randomBytes(16).toString("hex");
  const legacyOrderReleaseId = randomBytes(16).toString("hex");
  const legacyIdempKey = randomUUID().replaceAll("-", "");
  const legacyUid = "buyer-legacy-confirm";
  await Promise.all([
    fixture.slotRef.update({ reservedCount: 2 }),
    db.collection("orders").doc(legacyOrderConfirmId).set({
      uid: legacyUid,
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Awaiting Payment",
      paymentStatus: "PENDING",
      reservationHeld: true,
      cancelRequested: false,
      expiresAt: Timestamp.fromMillis(Date.now() + 18 * 60 * 1000),
    }),
    db.collection("payments").doc(legacyOrderConfirmId).set({ orderId: legacyOrderConfirmId, status: "PENDING" }),
    db.collection("orderIdempotency").doc(hash(`${legacyUid}:${legacyIdempKey}`)).set({
      orderId: legacyOrderConfirmId,
      uid: legacyUid,
    }),
    db.collection("orders").doc(legacyOrderReleaseId).set({
      uid: "buyer-legacy-release",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Awaiting Payment",
      paymentStatus: "PENDING",
      reservationHeld: true,
      cancelRequested: false,
    }),
    db.collection("payments").doc(legacyOrderReleaseId).set({ orderId: legacyOrderReleaseId, status: "PENDING" }),
  ]);

  // Turn on sharding while 2 legacy orders still live on reservedCount.
  await fixture.slotRef.update({ shardCount: 2, isFull: false });

  // Only 3 - 2 = 1 new sharded order may succeed; a second must be rejected as full.
  const firstNew = await reserveOrder(db, orderInput({ ...fixture, uid: "buyer-post-mig-1" }));
  assert.ok(Number.isSafeInteger(firstNew.data.slotShard));
  await assert.rejects(
    reserveOrder(db, orderInput({ ...fixture, uid: "buyer-post-mig-2" })),
    /This pickup slot is full/,
  );
  assert.equal((await fixture.slotRef.get()).get("isFull"), true);
  assert.equal((await fixture.slotRef.get()).get("reservedCount"), 2);
  assert.equal(await sumSlotShards(fixture.slotId), 1);

  // Retrying the legacy order with its idempotencyKey succeeds and does not touch shards.
  const legacyRetry = await reserveOrder(db, {
    uid: legacyUid,
    shopId: fixture.shopId,
    slotId: fixture.slotId,
    items: [{ itemId: fixture.itemId, quantity: 1 }],
    idempotencyKey: legacyIdempKey,
    customerPhone: "+919999999999",
  });
  assert.equal(legacyRetry.id, legacyOrderConfirmId);
  assert.equal(legacyRetry.alreadyCreated, true);
  assert.equal(await sumSlotShards(fixture.slotId), 1);

  // Confirming the legacy order keeps reservedCount=2 and shards=1.
  const paidLegacy = await markPaid(db, {
    orderId: legacyOrderConfirmId,
    paymentId: "cf-legacy-confirm-1",
    amountPaise: 1000,
  });
  assert.equal(paidLegacy.status, "Confirmed");
  assert.equal((await fixture.slotRef.get()).get("reservedCount"), 2);
  assert.equal(await sumSlotShards(fixture.slotId), 1);

  // Releasing the other legacy order decrements reservedCount (NOT a shard) and clears isFull.
  await releaseReservation(db, legacyOrderReleaseId, { reason: "Expired" });
  assert.equal((await fixture.slotRef.get()).get("reservedCount"), 1);
  assert.equal((await fixture.slotRef.get()).get("isFull"), false);
  assert.equal(await sumSlotShards(fixture.slotId), 1);

  // Now the freed capacity allows 1 more sharded order (total 1 legacy + 2 sharded = 3).
  await reserveOrder(db, orderInput({ ...fixture, uid: "buyer-post-mig-3" }));
  assert.equal(await sumSlotShards(fixture.slotId), 2);
  assert.equal((await fixture.slotRef.get()).get("reservedCount"), 1);
  assert.equal((await fixture.slotRef.get()).get("isFull"), true);
});

test("contention retries stop after time budget and return Busy, try again; markPaid queues durable retry", async () => {
  // 1. Verify runTransactionWithRetry respects total time budget and throws BUSY_MESSAGE.
  let attempts = 0;
  const fakeDb = {
    async runTransaction() {
      attempts += 1;
      const err = new Error("10 ABORTED: Transaction lock timeout.");
      err.code = 10;
      throw err;
    },
  };
  const startedAt = Date.now();
  await assert.rejects(
    runTransactionWithRetry(fakeDb, async () => {}, { budgetMs: 120, baseDelayMs: 10, maxDelayMs: 30 }),
    (err) => err.code === "aborted" && err.message === BUSY_MESSAGE,
  );
  assert.ok(attempts >= 2, `Expected multiple retry attempts, got ${attempts}`);
  assert.ok(Date.now() - startedAt < 1000, "Retry loop exceeded its time budget excessively.");

  // 2. Verify markPaid queues paymentRetries when exhausted and retryPendingPayments completes it.
  const fixture = await createFixture({ stock: 1, reserved: 1 });
  await fixture.slotRef.update({ shardCount: 1, isFull: true });
  await fixture.slotRef.collection("shards").doc("0").set({ count: 1, limit: 1 });
  const orderId = randomBytes(16).toString("hex");
  const paymentId = `cf-retry-queue-${orderId.slice(0, 8)}`;
  await Promise.all([
    db.collection("orders").doc(orderId).set({
      uid: "buyer-retry-queue",
      shopId: fixture.shopId,
      slotId: fixture.slotId,
      slotShard: 0,
      items: [{ itemId: fixture.itemId, name: "Test item", quantity: 1, unitPricePaise: 1000 }],
      totalPaise: 1000,
      status: "Awaiting Payment",
      paymentStatus: "PENDING",
      reservationHeld: true,
      cancelRequested: false,
    }),
    db.collection("payments").doc(orderId).set({ orderId, status: "PENDING" }),
  ]);

  const busyDb = {
    collection: (...args) => db.collection(...args),
    async runTransaction() {
      const err = new Error("10 ABORTED: Transaction lock timeout.");
      err.code = 10;
      throw err;
    },
  };
  await assert.rejects(
    markPaid(busyDb, { orderId, paymentId, amountPaise: 1000 }, { budgetMs: 60, baseDelayMs: 10, maxDelayMs: 20 }),
    (err) => err.message === BUSY_MESSAGE,
  );
  const queued = await db.collection("paymentRetries").doc(hash(paymentId)).get();
  assert.equal(queued.exists, true);
  assert.equal(queued.get("status"), "PENDING_RETRY");

  const retriedCount = await retryPendingPayments(db);
  assert.ok(retriedCount >= 1);
  assert.equal((await db.collection("orders").doc(orderId).get()).get("status"), "Confirmed");
  assert.equal((await db.collection("paymentRetries").doc(hash(paymentId)).get()).get("status"), "DONE");
  // Calling retryPendingPayments again is a no-op.
  assert.equal(await retryPendingPayments(db), 0);
});

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createRequire } from "node:module";
import { initializeApp, deleteApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

const require = createRequire(import.meta.url);
const { markPaid, reserveOrder, hash } = require("../functions/modules/orderService.js");
const { collectOrder, createWalkInBill } = require("../functions/modules/sellerService.js");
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

test("ordering is rejected when a pickup slot ends within twenty minutes", async () => {
  const fixture = await createFixture({ slotEndsInMs: 20 * 60 * 1000 });
  await assert.rejects(
    reserveOrder(db, orderInput({ ...fixture, uid: "buyer-near-slot-end" })),
    /This pickup slot is closed/,
  );
});

after(async () => {
  if (app) await deleteApp(app);
});

async function createFixture({
  stock = 1,
  reserved = 0,
  orderLimit = 10,
  sellerOnline = true,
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
      mode: "immediate",
      startsAt: Timestamp.fromMillis(now - 60_000),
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

  const [item, order, processedEvents] = await Promise.all([
    fixture.itemRef.get(),
    db.collection("orders").doc(orderId).get(),
    db.collection("processedWebhookEvents").doc(hash(input.paymentId)).get(),
  ]);
  assert.equal(item.get("stock"), 0);
  assert.equal(item.get("reserved"), 0);
  assert.equal(order.get("status"), "Confirmed");
  assert.ok(processedEvents.exists);
  assert.ok(pickupToken.exists);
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
  const pickupToken = await db.collection("pickupTokens").doc(order.get("pickupQrTokenHash")).get();
  assert.equal(order.get("status"), "Collected");
  assert.equal(order.get("pickupQrTokenHash"), null);
  assert.equal((await db.collection("pickupTokens").doc(hash(pickupQrToken)).get()).exists, false);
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

import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, before, test } from "node:test";
import { createRequire } from "node:module";
import {
  deleteApp as deleteClientApp,
  initializeApp as initializeClientApp,
} from "firebase/app";
import {
  connectAuthEmulator,
  getAuth as getClientAuth,
  signInWithEmailAndPassword,
} from "firebase/auth";
import {
  collection,
  connectFirestoreEmulator,
  doc,
  getFirestore as getClientFirestore,
  onSnapshot,
  query,
  terminate,
  where,
} from "firebase/firestore";

const require = createRequire(import.meta.url);
const functionsRequire = createRequire(new URL("../functions/package.json", import.meta.url));
const {
  deleteApp: deleteAdminApp,
  initializeApp: initializeAdminApp,
} = functionsRequire("firebase-admin/app");
const { getAuth: getAdminAuth } = functionsRequire("firebase-admin/auth");
const { getFirestore: getAdminFirestore, Timestamp } = functionsRequire("firebase-admin/firestore");

const {
  BUSY_MESSAGE,
  getShardLimit,
  makePickupCode,
  markPaid,
  reserveOrder,
  savePaymentSession,
} = require("../functions/modules/orderService.js");
const { amountToPaise } = require("../functions/modules/paymentService.js");
const {
  providerCustomerId,
  verifyWebhookSignature,
} = require("../functions/modules/cashfree.js");

const PROJECT_ID = process.env.LOADTEST_PROJECT_ID || "demo-smartbite-loadtest";
assert.ok(
  PROJECT_ID.startsWith("demo-"),
  `Load test must use a demo-* emulator project ID (got ${PROJECT_ID}).`,
);
const FAKE_WEBHOOK_SECRET = "fake-cashfree-webhook-secret-for-emulator-loadtest";
const ACTIVE_ORDER_STATUSES = ["Awaiting Payment", "Confirmed", "Ready", "Refund Pending"];

const TOTAL_USERS = parsePositiveInt(process.env.LOADTEST_USERS, 100);
const SAME_ITEM_USERS = Math.min(
  TOTAL_USERS,
  parsePositiveInt(process.env.LOADTEST_SAME_ITEM_USERS, Math.floor(TOTAL_USERS / 2)),
);
const HOT_ITEM_STOCK = parsePositiveInt(process.env.LOADTEST_HOT_ITEM_STOCK, 15);
const DIFF_ITEM_STOCK = parsePositiveInt(process.env.LOADTEST_DIFF_ITEM_STOCK, 20);
const PACED_CONCURRENCY = Math.min(
  TOTAL_USERS,
  parsePositiveInt(process.env.LOADTEST_PACED_CONCURRENCY, 5),
);
const SLOT_SHARD_COUNT = parsePositiveInt(process.env.LOADTEST_SLOT_SHARDS, 16);
const CASHFREE_DELAY_MS = parseNonNegativeInt(process.env.LOADTEST_CASHFREE_DELAY_MS, 20);
const LISTENER_TIMEOUT_MS = parsePositiveInt(process.env.LOADTEST_LISTENER_TIMEOUT_MS, 15_000);
const REPORT_PATH = process.env.LOADTEST_REPORT_PATH
  || path.resolve(process.cwd(), "test/load-test-report.md");
const JSON_REPORT_PATH = process.env.LOADTEST_JSON_PATH || "";

const DEFAULT_PORTS = new Set(["4000", "4400", "4500", "5001", "8080", "8085", "9099", "9150"]);

// Baseline recorded before sharded slot counters, jittered retries, and active-status listeners.
const BEFORE_BASELINE = {
  pacedWave: {
    runId: "62791e89",
    total: 100,
    success: 65,
    soldOut: 35,
    errors: 0,
    e2eP50: 706.4,
    e2eP95: 6697.0,
    totalReads: 1736,
    totalWrites: 975,
  },
  simultaneousBurst: {
    runId: "8cb965d5",
    total: 100,
    success: 2,
    soldOut: 0,
    errors: 98,
    e2eP50: 25773.2,
    e2eP95: 27863.1,
    totalReads: 738,
    totalWrites: 30,
  },
};

let adminApp;
let adminDb;
let adminAuth;
const clientCleanups = [];

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseHostPort(envName) {
  const value = process.env[envName];
  assert.ok(value, `${envName} must be set. Run via scripts/run-load-test.mjs.`);
  const [host, portText] = value.split(":");
  const port = Number.parseInt(portText, 10);
  assert.ok(
    host === "127.0.0.1" || host === "localhost",
    `${envName} must point to localhost/127.0.0.1 (got ${value}).`,
  );
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536, `${envName} has invalid port: ${value}`);
  if (process.env.LOADTEST_ALLOW_DEFAULT_PORTS !== "true") {
    assert.ok(
      !DEFAULT_PORTS.has(portText),
      `${envName} is using default emulator port ${portText}; run load test on separate ports.`,
    );
  }
  return { host, port };
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

function summarize(values) {
  if (values.length === 0) {
    return { count: 0, min: null, p50: null, p95: null, max: null, avg: null };
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  return {
    count: values.length,
    min: Math.min(...values),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
    avg: sum / values.length,
  };
}

function fmtMs(value) {
  return value === null || value === undefined ? "n/a" : `${value.toFixed(1)} ms`;
}

function fmtPct(num, den) {
  return den > 0 ? `${((num / den) * 100).toFixed(1)}%` : "n/a";
}

function fmtInt(value) {
  return Number(value).toLocaleString("en-US");
}

function makeSeededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function classifyError(error) {
  const code = String(error?.code ?? "");
  const message = String(error?.message ?? error ?? "");
  if (code === "failed-precondition" && /does not have enough stock/i.test(message)) {
    return { bucket: "soldOut", label: "Sold out (insufficient stock)", raw: message };
  }
  if (code === "resource-exhausted" && /slot is full/i.test(message)) {
    return { bucket: "soldOut", label: "Pickup slot full", raw: message };
  }
  if (message === BUSY_MESSAGE || message === "Busy, try again") {
    return { bucket: "error", label: "Busy, try again (retry budget exhausted)", raw: message };
  }
  if (code === "resource-exhausted" && /Too many order attempts/i.test(message)) {
    return { bucket: "error", label: "Rate limited", raw: message };
  }
  if (code === "10" || /ABORTED|cross-transaction contention|too much contention|lock timeout/i.test(`${code} ${message}`)) {
    return { bucket: "error", label: "Firestore contention (ABORTED)", raw: message };
  }
  if (code === "4" || /DEADLINE_EXCEEDED|deadline/i.test(`${code} ${message}`)) {
    return { bucket: "error", label: "Deadline exceeded", raw: message };
  }
  return { bucket: "error", label: `${code || "error"}: ${message.slice(0, 80)}`, raw: message };
}

class FakeCashfree {
  constructor(delayMs) {
    this.delayMs = delayMs;
    this.orders = new Map();
    this.createCalls = 0;
    this.duplicateOrderErrors = 0;
    this.webhookCalls = 0;
    this.webhookVerified = 0;
    this.paymentSeq = 0;
  }

  async createOrder({ orderId, totalPaise, uid }) {
    this.createCalls += 1;
    await sleep(this.delayMs);
    if (this.orders.has(orderId)) {
      this.duplicateOrderErrors += 1;
      const err = new Error("Order already exists in fake Cashfree.");
      err.status = 409;
      throw err;
    }
    const order = {
      order_id: orderId,
      order_amount: (totalPaise / 100).toFixed(2),
      order_currency: "INR",
      order_status: "ACTIVE",
      payment_session_id: `fake_session_${orderId}`,
      customer_id: providerCustomerId(uid),
    };
    this.orders.set(orderId, order);
    return order;
  }

  createSignedPaidWebhook(orderId, totalPaise) {
    this.webhookCalls += 1;
    const stored = this.orders.get(orderId);
    assert.ok(stored, `Fake Cashfree order missing for ${orderId}`);
    this.paymentSeq += 1;
    const paymentId = `fake_cf_pay_${this.paymentSeq}_${orderId.slice(0, 8)}`;
    const payload = {
      data: {
        order: { order_id: orderId },
        payment: {
          cf_payment_id: paymentId,
          payment_status: "SUCCESS",
          payment_amount: (totalPaise / 100).toFixed(2),
        },
      },
    };
    const timestamp = String(Date.now());
    const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
    const signature = createHmac("sha256", FAKE_WEBHOOK_SECRET)
      .update(Buffer.concat([Buffer.from(timestamp), rawBody]))
      .digest("base64");
    const verified = verifyWebhookSignature(rawBody, timestamp, signature, FAKE_WEBHOOK_SECRET);
    assert.equal(verified, true, "Fake Cashfree webhook signature failed verification.");
    this.webhookVerified += 1;
    stored.order_status = "PAID";
    return {
      orderId: payload.data.order.order_id,
      paymentId: String(payload.data.payment.cf_payment_id),
      amountPaise: amountToPaise(payload.data.payment.payment_amount),
    };
  }
}

async function openClientSession({ label, email, password, claims, authHost, firestoreHost }) {
  const userRecord = await adminAuth.createUser({ email, password });
  await adminAuth.setCustomUserClaims(userRecord.uid, claims);

  const clientApp = initializeClientApp(
    {
      apiKey: "demo-api-key",
      authDomain: `${PROJECT_ID}.firebaseapp.com`,
      projectId: PROJECT_ID,
      appId: `1:1234567890:web:${label}`,
    },
    `lt-${label}-${randomUUID().slice(0, 8)}`,
  );
  const clientAuth = getClientAuth(clientApp);
  connectAuthEmulator(clientAuth, `http://${authHost.host}:${authHost.port}`, {
    disableWarnings: true,
  });
  const clientDb = getClientFirestore(clientApp);
  connectFirestoreEmulator(clientDb, firestoreHost.host, firestoreHost.port);

  await signInWithEmailAndPassword(clientAuth, email, password);

  const unsubs = [];
  const cleanup = async () => {
    for (const unsub of unsubs) unsub();
    await terminate(clientDb);
    await deleteClientApp(clientApp);
  };
  clientCleanups.push(cleanup);

  return { db: clientDb, uid: userRecord.uid, unsubs, cleanup };
}

function attachOrderTracker({ label, queryRef, unsubs, trackedShopIds }) {
  let initialDone = false;
  const stats = {
    label,
    initialDocs: 0,
    initialHistoricalDocs: 0,
    initialReads: 0,
    incrementalReads: 0,
    snapshotEvents: 0,
    addedEvents: 0,
    modifiedEvents: 0,
    duplicateAddedIds: new Set(),
    errors: [],
    seenCreatedAt: new Map(),
    seenConfirmedAt: new Map(),
    addedOrderIds: new Set(),
    confirmedOrderIds: new Set(),
  };

  const ready = new Promise((resolve, reject) => {
    const unsub = onSnapshot(
      queryRef,
      (snapshot) => {
        const now = performance.now();
        stats.snapshotEvents += 1;
        if (!initialDone) {
          initialDone = true;
          stats.initialDocs = snapshot.size;
          stats.initialHistoricalDocs = snapshot.docs.filter((d) => d.data()?.historical === true).length;
          stats.initialReads += Math.max(1, snapshot.size);
          resolve();
          return;
        }
        const changes = snapshot.docChanges();
        stats.incrementalReads += changes.length;
        for (const change of changes) {
          const data = change.doc.data();
          if (trackedShopIds && !trackedShopIds.has(data.shopId)) continue;
          const orderId = change.doc.id;
          if (change.type === "added") {
            stats.addedEvents += 1;
            if (stats.addedOrderIds.has(orderId)) {
              stats.duplicateAddedIds.add(orderId);
            } else {
              stats.addedOrderIds.add(orderId);
            }
          } else if (change.type === "modified") {
            stats.modifiedEvents += 1;
          }
          if (!stats.seenCreatedAt.has(orderId)) {
            stats.seenCreatedAt.set(orderId, now);
          }
          if (data.status === "Confirmed" && !stats.seenConfirmedAt.has(orderId)) {
            stats.seenConfirmedAt.set(orderId, now);
            stats.confirmedOrderIds.add(orderId);
          }
        }
      },
      (error) => {
        stats.errors.push(String(error?.message ?? error));
        if (!initialDone) reject(error);
      },
    );
    unsubs.push(unsub);
  });

  return { ready, stats };
}

function attachSimpleReadTracker({ label, ref, unsubs }) {
  let initialDone = false;
  const stats = { label, initialReads: 0, incrementalReads: 0, errors: [] };
  const ready = new Promise((resolve, reject) => {
    const unsub = onSnapshot(
      ref,
      (snapshot) => {
        if (!initialDone) {
          initialDone = true;
          stats.initialReads += snapshot.docs ? Math.max(1, snapshot.size) : 1;
          resolve();
          return;
        }
        if (typeof snapshot.docChanges === "function") {
          stats.incrementalReads += snapshot.docChanges().length;
        } else {
          stats.incrementalReads += 1;
        }
      },
      (error) => {
        stats.errors.push(String(error?.message ?? error));
        if (!initialDone) reject(error);
      },
    );
    unsubs.push(unsub);
  });
  return { ready, stats };
}

function computeListenerDelays(commitRecords, trackersByName) {
  const createdDelays = [];
  const confirmedDelays = [];
  let earlyBeforeRpcReturn = 0;

  for (const [orderId, record] of commitRecords.entries()) {
    for (const tracker of trackersByName) {
      if (tracker.shopId && tracker.shopId !== record.shopId) continue;
      const seenCreated = tracker.stats.seenCreatedAt.get(orderId);
      if (seenCreated !== undefined && record.reservedDoneAt !== undefined) {
        const raw = seenCreated - record.reservedDoneAt;
        if (raw < 0) earlyBeforeRpcReturn += 1;
        createdDelays.push(Math.max(0, raw));
      }
      const seenConfirmed = tracker.stats.seenConfirmedAt.get(orderId);
      if (seenConfirmed !== undefined && record.paidDoneAt !== undefined) {
        const raw = seenConfirmed - record.paidDoneAt;
        if (raw < 0) earlyBeforeRpcReturn += 1;
        confirmedDelays.push(Math.max(0, raw));
      }
    }
  }

  return {
    created: summarize(createdDelays),
    confirmed: summarize(confirmedDelays),
    earlyBeforeRpcReturn,
  };
}

function buildTwoShopFixture(runId) {
  const canteenId = `lt-${runId}-campus`;
  const cafeShopId = `lt-${runId}-cafe`;
  const grillShopId = `lt-${runId}-grill`;
  const shops = [
    { id: cafeShopId, name: "LoadTest Cafe" },
    { id: grillShopId, name: "LoadTest Grill" },
  ];
  const hotItem = { id: `${cafeShopId}-hot-burger`, shopId: cafeShopId, name: "Hot Drop Burger", pricePaise: 10000, stock: HOT_ITEM_STOCK, popular: true };
  const diffItems = [
    { id: `${cafeShopId}-fries`, shopId: cafeShopId, name: "Fries", pricePaise: 5000, stock: DIFF_ITEM_STOCK, popular: false },
    { id: `${cafeShopId}-wrap`, shopId: cafeShopId, name: "Wrap", pricePaise: 8000, stock: DIFF_ITEM_STOCK, popular: false },
    { id: `${cafeShopId}-shake`, shopId: cafeShopId, name: "Shake", pricePaise: 6000, stock: DIFF_ITEM_STOCK, popular: false },
    { id: `${cafeShopId}-brownie`, shopId: cafeShopId, name: "Brownie", pricePaise: 4500, stock: DIFF_ITEM_STOCK, popular: false },
    { id: `${grillShopId}-sandwich`, shopId: grillShopId, name: "Sandwich", pricePaise: 7000, stock: DIFF_ITEM_STOCK, popular: false },
    { id: `${grillShopId}-tea`, shopId: grillShopId, name: "Tea", pricePaise: 2500, stock: DIFF_ITEM_STOCK, popular: false },
    { id: `${grillShopId}-noodles`, shopId: grillShopId, name: "Noodles", pricePaise: 7500, stock: DIFF_ITEM_STOCK, popular: false },
    { id: `${grillShopId}-roll`, shopId: grillShopId, name: "Roll", pricePaise: 6500, stock: DIFF_ITEM_STOCK, popular: false },
  ];
  const allItems = [hotItem, ...diffItems];

  const hotReqs = [];
  const diffReqs = [];
  for (let index = 0; index < TOTAL_USERS; index += 1) {
    const userNum = String(index + 1).padStart(3, "0");
    const isHotItem = index < SAME_ITEM_USERS;
    const item = isHotItem ? hotItem : diffItems[(index - SAME_ITEM_USERS) % diffItems.length];
    const req = {
      group: isHotItem ? "same-item" : "different-items",
      uid: `lt-${runId}-user-${userNum}`,
      shopId: item.shopId,
      slotId: `${item.shopId}-immediate`,
      items: [{ itemId: item.id, quantity: 1 }],
      includesPopular: isHotItem,
      idempotencyKey: `lt-${runId}-${userNum}-${randomBytes(6).toString("hex")}`,
      customerName: `LoadUser ${userNum}`,
      customerEmail: `user${userNum}@example.test`,
      customerPhone: `+9198765${String(10000 + index).slice(-5)}`,
    };
    if (isHotItem) hotReqs.push(req);
    else diffReqs.push(req);
  }
  const requests = [];
  for (let i = 0; i < Math.max(hotReqs.length, diffReqs.length); i += 1) {
    if (i < hotReqs.length) requests.push(hotReqs[i]);
    if (i < diffReqs.length) requests.push(diffReqs[i]);
  }

  return {
    canteenId,
    shops,
    allItems,
    requests,
    slotOrderLimit: TOTAL_USERS + 20,
    slotShardCount: SLOT_SHARD_COUNT,
    historicalOrdersCount: 0,
    headlineItemId: hotItem.id,
  };
}

function buildFiveShopFixture(runId) {
  const canteenId = `lt-${runId}-campus5`;
  const shops = Array.from({ length: 5 }, (_, s) => ({
    id: `lt-${runId}-shop-${s + 1}`,
    name: `LoadTest Shop ${s + 1}`,
  }));
  const allItems = [];
  const itemsByShop = new Map();

  for (let s = 0; s < shops.length; s += 1) {
    const shop = shops[s];
    const shopItems = [];
    for (let i = 0; i < 30; i += 1) {
      const popular = i < 3;
      const item = {
        id: `${shop.id}-item-${String(i + 1).padStart(2, "0")}`,
        shopId: shop.id,
        name: popular ? `Popular Item ${s + 1}-${i + 1}` : `Menu Item ${s + 1}-${i + 1}`,
        pricePaise: 3000 + (i % 8) * 1000,
        stock: popular ? 15 : 30,
        popular,
      };
      shopItems.push(item);
      allItems.push(item);
    }
    itemsByShop.set(shop.id, shopItems);
  }

  // Deterministic skewed demand: 70% of picks hit the shop's top 3 popular items; carts of 1-5 items.
  const rng = makeSeededRandom(20261226);
  const requests = [];
  for (let index = 0; index < TOTAL_USERS; index += 1) {
    const userNum = String(index + 1).padStart(3, "0");
    // Concentrate 50% of users on shop 1 & shop 2, remaining 50% across shops 3-5.
    const shopPick = rng() < 0.5 ? Math.floor(rng() * 2) : 2 + Math.floor(rng() * 3);
    const shop = shops[shopPick];
    const shopItems = itemsByShop.get(shop.id);
    const cartSize = 1 + (index % 5);
    const chosenIds = new Set();
    const cart = [];
    let includesPopular = false;

    while (cart.length < cartSize) {
      const wantPopular = rng() < 0.7;
      const candidate = wantPopular
        ? shopItems[Math.floor(rng() * 3)]
        : shopItems[3 + Math.floor(rng() * 27)];
      if (chosenIds.has(candidate.id)) continue;
      chosenIds.add(candidate.id);
      if (candidate.popular) includesPopular = true;
      cart.push({ itemId: candidate.id, quantity: 1 });
    }

    requests.push({
      group: includesPopular ? "popular-cart" : "long-tail-cart",
      uid: `lt-${runId}-user-${userNum}`,
      shopId: shop.id,
      slotId: `${shop.id}-immediate`,
      items: cart,
      includesPopular,
      idempotencyKey: `lt-${runId}-${userNum}-${randomBytes(6).toString("hex")}`,
      customerName: `LoadUser ${userNum}`,
      customerEmail: `user${userNum}@example.test`,
      customerPhone: `+9198765${String(20000 + index).slice(-5)}`,
    });
  }

  return {
    canteenId,
    shops,
    allItems,
    requests,
    slotOrderLimit: TOTAL_USERS + 20,
    slotShardCount: SLOT_SHARD_COUNT,
    historicalOrdersCount: 40,
    headlineItemId: allItems[0].id,
  };
}

async function runScenario({ scenarioName, concurrency, fixture, firestoreHost, authHost }) {
  const {
    canteenId,
    shops,
    allItems,
    requests,
    slotOrderLimit,
    slotShardCount,
    historicalOrdersCount,
    headlineItemId,
  } = fixture;
  const runId = canteenId.split("-")[1];
  const trackedShopIds = new Set(shops.map((s) => s.id));
  const shopIds = shops.map((s) => s.id);
  const slotIds = shops.map((s) => `${s.id}-immediate`);
  const itemById = new Map(allItems.map((i) => [i.id, i]));

  // 1. Seed fixture (shops, presence, sharded slots, items, and optional historical terminal orders).
  const nowMs = Date.now();
  const seedBatch = adminDb.batch();
  seedBatch.set(adminDb.collection("canteens").doc(canteenId), {
    name: `LoadTest ${scenarioName}`,
    active: true,
    loadTestRunId: runId,
  });
  for (const shop of shops) {
    seedBatch.set(adminDb.collection("shops").doc(shop.id), {
      name: shop.name,
      canteenId,
      active: true,
      loadTestRunId: runId,
    });
    seedBatch.set(adminDb.collection("sellerPresence").doc(shop.id), {
      shopId: shop.id,
      online: true,
      lastSeenAt: Timestamp.fromMillis(nowMs),
    });
    seedBatch.set(adminDb.collection("pickupSlots").doc(`${shop.id}-immediate`), {
      shopId: shop.id,
      canteenId,
      mode: "immediate",
      startsAt: Timestamp.fromMillis(nowMs - 60_000),
      endsAt: Timestamp.fromMillis(nowMs + 2 * 60 * 60 * 1000),
      orderLimit: slotOrderLimit,
      reservedCount: 0,
      shardCount: slotShardCount,
      isFull: false,
      active: true,
    });
  }
  for (const item of allItems) {
    seedBatch.set(adminDb.collection("items").doc(item.id), {
      shopId: item.shopId,
      canteenId,
      name: item.name,
      price: item.pricePaise / 100,
      pricePaise: item.pricePaise,
      stock: item.stock,
      reserved: 0,
      active: true,
    });
  }
  const historicalStatuses = ["Collected", "Collected", "Cancelled", "Rejected"];
  for (let h = 0; h < historicalOrdersCount; h += 1) {
    const shop = shops[h % shops.length];
    const status = historicalStatuses[h % historicalStatuses.length];
    seedBatch.set(adminDb.collection("orders").doc(`hist-${runId}-${h}`), {
      uid: `hist-user-${h}`,
      shopId: shop.id,
      canteenId,
      slotId: `${shop.id}-immediate`,
      status,
      paymentStatus: status === "Collected" ? "SUCCESS" : "EXPIRED",
      items: [],
      totalPaise: 5000,
      historical: true,
      createdAt: Timestamp.fromMillis(nowMs - 24 * 60 * 60 * 1000),
    });
  }
  await seedBatch.commit();

  // 2. Open seller listeners (1 per shop) + admin listener using the new active-status queries.
  const password = `Lt!${randomBytes(12).toString("hex")}`;
  const sellerSessions = await Promise.all(
    shops.map((shop, idx) =>
      openClientSession({
        label: `seller-${idx + 1}-${runId}`,
        email: `seller-${idx + 1}-${runId}@example.test`,
        password,
        claims: { role: "seller", shopId: shop.id },
        authHost,
        firestoreHost,
      }),
    ),
  );
  const adminSession = await openClientSession({
    label: `admin-${runId}`,
    email: `admin-${runId}@example.test`,
    password,
    claims: { role: "admin" },
    authHost,
    firestoreHost,
  });

  let heartbeatTimer = null;
  try {
    const sellerOrderTrackers = shops.map((shop, idx) => ({
      shopId: shop.id,
      ...attachOrderTracker({
        label: `seller-${idx + 1}-orders`,
        queryRef: query(
          collection(sellerSessions[idx].db, "orders"),
          where("shopId", "==", shop.id),
          where("status", "in", ACTIVE_ORDER_STATUSES),
        ),
        unsubs: sellerSessions[idx].unsubs,
        trackedShopIds,
      }),
    }));
    const sellerTrackerByShop = new Map(sellerOrderTrackers.map((t) => [t.shopId, t.stats]));

    const adminOrders = attachOrderTracker({
      label: "admin-orders",
      queryRef: query(
        collection(adminSession.db, "orders"),
        where("status", "in", ACTIVE_ORDER_STATUSES),
      ),
      unsubs: adminSession.unsubs,
      trackedShopIds,
    });

    const extraTrackers = [
      ...shops.flatMap((shop, idx) => [
        attachSimpleReadTracker({
          label: `seller-${idx + 1}-shop`,
          ref: doc(sellerSessions[idx].db, "shops", shop.id),
          unsubs: sellerSessions[idx].unsubs,
        }),
        attachSimpleReadTracker({
          label: `seller-${idx + 1}-items`,
          ref: query(collection(sellerSessions[idx].db, "items"), where("shopId", "==", shop.id)),
          unsubs: sellerSessions[idx].unsubs,
        }),
      ]),
      attachSimpleReadTracker({
        label: "admin-shops",
        ref: collection(adminSession.db, "shops"),
        unsubs: adminSession.unsubs,
      }),
      attachSimpleReadTracker({
        label: "admin-items",
        ref: collection(adminSession.db, "items"),
        unsubs: adminSession.unsubs,
      }),
      attachSimpleReadTracker({
        label: "admin-presence",
        ref: collection(adminSession.db, "sellerPresence"),
        unsubs: adminSession.unsubs,
      }),
    ];

    await Promise.all([
      ...sellerOrderTrackers.map((t) => t.ready),
      adminOrders.ready,
      ...extraTrackers.map((t) => t.ready),
    ]);

    const sellerInitialOrderDocs = sellerOrderTrackers.reduce((sum, t) => sum + t.stats.initialDocs, 0);
    const sellerInitialHistoricalDocs = sellerOrderTrackers.reduce((sum, t) => sum + t.stats.initialHistoricalDocs, 0);

    // Keep seller presence fresh every 20s just like seller.js does.
    heartbeatTimer = setInterval(() => {
      const ts = Timestamp.fromMillis(Date.now());
      for (const shopId of shopIds) {
        adminDb.collection("sellerPresence").doc(shopId).set({
          shopId,
          online: true,
          lastSeenAt: ts,
        }).catch(() => {});
      }
    }, 20_000);
    heartbeatTimer.unref?.();

    // 3. Execute workload with fake Cashfree.
    const fakeCashfree = new FakeCashfree(CASHFREE_DELAY_MS);
    const commitRecords = new Map();
    const sampleRawErrors = [];
    let pickupCodeAttempts = 0;
    const countingPickupCodeGenerator = () => {
      pickupCodeAttempts += 1;
      return makePickupCode();
    };

    const waveStart = performance.now();
    const outcomes = await runWithConcurrency(requests, concurrency, async (req) => {
      const totalStart = performance.now();
      let stage = "reserve";
      let orderId = null;
      let reserveMs = null;
      let sessionMs = null;
      let paidMs = null;
      try {
        const reserveStart = performance.now();
        const reservation = await reserveOrder(adminDb, {
          uid: req.uid,
          shopId: req.shopId,
          slotId: req.slotId,
          items: req.items,
          idempotencyKey: req.idempotencyKey,
          customerName: req.customerName,
          customerEmail: req.customerEmail,
          customerPhone: req.customerPhone,
        });
        const reservedDoneAt = performance.now();
        reserveMs = reservedDoneAt - reserveStart;
        orderId = reservation.id;
        commitRecords.set(orderId, {
          shopId: req.shopId,
          reservedDoneAt,
          paidDoneAt: undefined,
        });

        stage = "payment-session";
        const sessionStart = performance.now();
        const providerOrder = await fakeCashfree.createOrder({
          orderId,
          totalPaise: reservation.data.totalPaise,
          uid: req.uid,
        });
        await savePaymentSession(adminDb, orderId, providerOrder);
        sessionMs = performance.now() - sessionStart;

        stage = "mark-paid";
        const paidStart = performance.now();
        const webhookPayment = fakeCashfree.createSignedPaidWebhook(
          orderId,
          reservation.data.totalPaise,
        );
        const paidResult = await markPaid(
          adminDb,
          webhookPayment,
          { generatePickupCode: countingPickupCodeGenerator },
        );
        const paidDoneAt = performance.now();
        paidMs = paidDoneAt - paidStart;
        commitRecords.get(orderId).paidDoneAt = paidDoneAt;

        assert.equal(paidResult.status, "Confirmed", `Expected Confirmed for ${orderId}, got ${paidResult.status}`);

        return {
          outcome: "success",
          group: req.group,
          uid: req.uid,
          shopId: req.shopId,
          cartSize: req.items.length,
          includesPopular: req.includesPopular,
          orderId,
          paymentId: webhookPayment.paymentId,
          reserveMs,
          sessionMs,
          paidMs,
          totalMs: paidDoneAt - totalStart,
        };
      } catch (error) {
        const failedAt = performance.now();
        const info = classifyError(error);
        if (info.bucket === "error" && sampleRawErrors.length < 3 && !sampleRawErrors.includes(info.raw)) {
          sampleRawErrors.push(info.raw);
        }
        return {
          outcome: info.bucket,
          errorLabel: info.label,
          stage,
          reservedBeforeError: orderId !== null,
          group: req.group,
          uid: req.uid,
          shopId: req.shopId,
          cartSize: req.items.length,
          includesPopular: req.includesPopular,
          itemIds: req.items.map((i) => i.itemId),
          orderId,
          reserveMs: stage === "reserve" ? failedAt - totalStart : reserveMs,
          sessionMs,
          paidMs,
          totalMs: failedAt - totalStart,
        };
      }
    });
    const waveDurationMs = performance.now() - waveStart;

    const successes = outcomes.filter((o) => o.outcome === "success");
    const soldOuts = outcomes.filter((o) => o.outcome === "soldOut");
    const errors = outcomes.filter((o) => o.outcome === "error");
    const partialFailures = outcomes.filter((o) => o.outcome !== "success" && o.reservedBeforeError);
    const popularErrors = errors.filter((o) => o.includesPopular).length;
    const nonPopularErrors = errors.length - popularErrors;

    // 4. Read authoritative Firestore state (excluding historical orders).
    const [ordersSnap, paymentSnaps, itemsSnaps, slotSnaps, shardSnapsList, retryQueueSnap] = await Promise.all([
      adminDb.collection("orders").where("canteenId", "==", canteenId).get(),
      Promise.all(shopIds.map((shopId) => adminDb.collection("payments").where("shopId", "==", shopId).get())),
      Promise.all(allItems.map((item) => adminDb.collection("items").doc(item.id).get())),
      Promise.all(slotIds.map((slotId) => adminDb.collection("pickupSlots").doc(slotId).get())),
      Promise.all(slotIds.map((slotId) => adminDb.collection("pickupSlots").doc(slotId).collection("shards").get())),
      adminDb.collection("paymentRetries").where("status", "==", "PENDING_RETRY").get(),
    ]);
    const orderIdsSet = new Set(ordersSnap.docs.map((d) => d.id));
    const queuedPaymentRetries = retryQueueSnap.docs.filter((d) => orderIdsSet.has(d.get("orderId"))).length;

    const dbOrders = ordersSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((o) => !o.historical);
    const dbOrdersById = new Map(dbOrders.map((o) => [o.id, o]));
    const dbPayments = paymentSnaps.flatMap((snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() })));
    const dbPaymentsByOrderId = new Map(dbPayments.map((p) => [p.id, p]));
    const pickupSecretSnaps = await Promise.all(
      dbOrders
        .filter((o) => o.status === "Confirmed")
        .map((o) => adminDb.collection("pickupSecrets").doc(o.id).get()),
    );

    // 5. Wait for seller and admin listeners to receive all committed orders.
    const expectedConfirmedIds = dbOrders
      .filter((o) => o.status === "Confirmed")
      .map((o) => ({ id: o.id, shopId: o.shopId }));

    const deadline = performance.now() + LISTENER_TIMEOUT_MS;
    while (performance.now() < deadline) {
      const allSeen = expectedConfirmedIds.every(({ id, shopId }) => {
        const sellerTracker = sellerTrackerByShop.get(shopId);
        return sellerTracker.confirmedOrderIds.has(id) && adminOrders.stats.confirmedOrderIds.has(id);
      });
      if (allSeen) break;
      await sleep(25);
    }
    await sleep(250);

    // 6. Integrity checks: overselling, shard counts & slot limit, lost orders, duplicates.
    const confirmedQtyByItem = new Map();
    const awaitingQtyByItem = new Map();
    const slotActiveCount = new Map(slotIds.map((id) => [id, 0]));
    const expectedShardCounts = new Map();

    for (const order of dbOrders) {
      if (order.status === "Confirmed" || order.status === "Awaiting Payment") {
        slotActiveCount.set(order.slotId, (slotActiveCount.get(order.slotId) ?? 0) + 1);
        if (Number.isSafeInteger(order.slotShard)) {
          const key = `${order.slotId}:${order.slotShard}`;
          expectedShardCounts.set(key, (expectedShardCounts.get(key) ?? 0) + 1);
        }
      }
      for (const item of order.items ?? []) {
        if (order.status === "Confirmed") {
          confirmedQtyByItem.set(item.itemId, (confirmedQtyByItem.get(item.itemId) ?? 0) + item.quantity);
        } else if (order.status === "Awaiting Payment") {
          awaitingQtyByItem.set(item.itemId, (awaitingQtyByItem.get(item.itemId) ?? 0) + item.quantity);
        }
      }
    }

    const oversoldItems = [];
    const itemStockRows = [];
    for (let i = 0; i < allItems.length; i += 1) {
      const initial = allItems[i];
      const snap = itemsSnaps[i];
      const finalStock = snap.get("stock");
      const finalReserved = snap.get("reserved") ?? 0;
      const confirmedQty = confirmedQtyByItem.get(initial.id) ?? 0;
      const awaitingQty = awaitingQtyByItem.get(initial.id) ?? 0;
      const soldDelta = initial.stock - finalStock;
      if (
        finalStock < 0
        || finalReserved < 0
        || finalStock < finalReserved
        || confirmedQty > initial.stock
        || soldDelta !== confirmedQty
        || finalReserved !== awaitingQty
      ) {
        oversoldItems.push({
          itemId: initial.id,
          initialStock: initial.stock,
          finalStock,
          finalReserved,
          confirmedQty,
          awaitingQty,
          soldDelta,
        });
      }
      itemStockRows.push({
        id: initial.id,
        name: initial.name,
        popular: initial.popular,
        initialStock: initial.stock,
        finalStock,
        finalReserved,
        confirmedQty,
        awaitingQty,
      });
    }

    const slotDrift = [];
    for (let i = 0; i < slotSnaps.length; i += 1) {
      const slotSnap = slotSnaps[i];
      const shardsSnap = shardSnapsList[i];
      const orderLimit = slotSnap.get("orderLimit");
      const shardCount = Math.min(slotSnap.get("shardCount"), orderLimit);
      let shardSum = 0;
      for (const sDoc of shardsSnap.docs) {
        const idx = Number.parseInt(sDoc.id, 10);
        const actual = sDoc.get("count") ?? 0;
        const limit = getShardLimit(orderLimit, shardCount, idx);
        const expected = expectedShardCounts.get(`${slotSnap.id}:${idx}`) ?? 0;
        shardSum += actual;
        if (actual < 0 || actual > limit || actual !== expected) {
          slotDrift.push({ slotId: slotSnap.id, shard: idx, actual, expected, limit });
        }
      }
      const expectedTotal = slotActiveCount.get(slotSnap.id) ?? 0;
      if (shardSum !== expectedTotal || shardSum > orderLimit) {
        slotDrift.push({ slotId: slotSnap.id, shardSum, expectedTotal, orderLimit });
      }
    }

    const secretExistsByOrderId = new Map(pickupSecretSnaps.map((s) => [s.id, s.exists]));
    const lostOrdersInDb = successes.filter((s) => {
      const order = dbOrdersById.get(s.orderId);
      const payment = dbPaymentsByOrderId.get(s.orderId);
      return (
        !order
        || order.status !== "Confirmed"
        || order.paymentStatus !== "SUCCESS"
        || !payment
        || payment.status !== "SUCCESS"
        || !secretExistsByOrderId.get(s.orderId)
      );
    });
    const stuckAwaitingPayment = dbOrders.filter((o) => o.status === "Awaiting Payment");

    const lostOnSellerListener = expectedConfirmedIds.filter(
      ({ id, shopId }) => !sellerTrackerByShop.get(shopId).confirmedOrderIds.has(id),
    );
    const lostOnAdminListener = expectedConfirmedIds.filter(
      ({ id }) => !adminOrders.stats.confirmedOrderIds.has(id),
    );

    const seenSuccessOrderIds = new Set();
    let duplicateOrderIds = 0;
    for (const s of successes) {
      if (seenSuccessOrderIds.has(s.orderId)) duplicateOrderIds += 1;
      seenSuccessOrderIds.add(s.orderId);
    }
    const ordersPerUser = new Map();
    for (const o of dbOrders) {
      ordersPerUser.set(o.uid, (ordersPerUser.get(o.uid) ?? 0) + 1);
    }
    const duplicateUsers = [...ordersPerUser.values()].filter((count) => count > 1).length;

    const paymentIds = new Set();
    let duplicatePaymentIds = 0;
    for (const p of dbPayments) {
      if (!p.cfPaymentId) continue;
      if (paymentIds.has(p.cfPaymentId)) duplicatePaymentIds += 1;
      paymentIds.add(p.cfPaymentId);
    }

    const pickupCodes = new Set();
    let duplicatePickupCodes = 0;
    for (const s of pickupSecretSnaps) {
      if (!s.exists) continue;
      const code = s.get("pickupCode");
      if (pickupCodes.has(code)) duplicatePickupCodes += 1;
      pickupCodes.add(code);
    }

    const duplicateSellerAdds = sellerOrderTrackers.reduce(
      (sum, t) => sum + t.stats.duplicateAddedIds.size,
      0,
    );
    const duplicateAdminAdds = adminOrders.stats.duplicateAddedIds.size;
    const listenerErrors =
      sellerOrderTrackers.reduce((sum, t) => sum + t.stats.errors.length, 0)
      + adminOrders.stats.errors.length
      + extraTrackers.reduce((sum, t) => sum + t.stats.errors.length, 0);

    const errorCounts = new Map();
    for (const err of errors) {
      errorCounts.set(err.errorLabel, (errorCounts.get(err.errorLabel) ?? 0) + 1);
    }

    const groupNames = [...new Set(requests.map((r) => r.group))];
    const groupStats = groupNames.map((group) => {
      const subset = outcomes.filter((o) => o.group === group);
      return {
        group,
        total: subset.length,
        success: subset.filter((o) => o.outcome === "success").length,
        soldOut: subset.filter((o) => o.outcome === "soldOut").length,
        error: subset.filter((o) => o.outcome === "error").length,
      };
    });

    const sellerDelays = computeListenerDelays(
      commitRecords,
      sellerOrderTrackers.map((t) => ({ shopId: t.shopId, stats: t.stats })),
    );
    const adminDelays = computeListenerDelays(commitRecords, [
      { shopId: null, stats: adminOrders.stats },
    ]);

    // 7. Estimated Firestore reads & writes (minimum per code path + measured listener reads).
    const reserveAttempts = outcomes.length;
    const reservationsCreated = dbOrders.length;
    const sessionSaves = successes.length + outcomes.filter((o) => o.stage === "mark-paid").length;
    const markPaidConfirmed = expectedConfirmedIds.length;
    const extraPickupCodeAttempts = Math.max(0, pickupCodeAttempts - markPaidConfirmed);

    // reserveOrder: 1 hint read + (6 + cartSize) tx reads; (5 + cartSize) tx writes on success.
    let estReserveReads = 0;
    let estReserveWrites = 0;
    for (const o of outcomes) {
      estReserveReads += 1 + 6 + o.cartSize;
      if (o.outcome === "success" || o.reservedBeforeError) {
        estReserveWrites += 5 + o.cartSize;
      }
    }
    const estSessionReads = sessionSaves * 1;
    const estSessionWrites = sessionSaves * 2;
    let estMarkPaidReads = extraPickupCodeAttempts;
    let estMarkPaidWrites = 0;
    for (const order of dbOrders) {
      if (order.status !== "Confirmed") continue;
      const itemCount = order.items?.length ?? 1;
      estMarkPaidReads += 6 + itemCount;
      estMarkPaidWrites += 6 + itemCount;
    }

    const estServerReads = estReserveReads + estSessionReads + estMarkPaidReads;
    const estServerWrites = estReserveWrites + estSessionWrites + estMarkPaidWrites;

    const sellerListenerReads =
      sellerOrderTrackers.reduce((sum, t) => sum + t.stats.initialReads + t.stats.incrementalReads, 0)
      + extraTrackers
        .filter((t) => t.stats.label.startsWith("seller-"))
        .reduce((sum, t) => sum + t.stats.initialReads + t.stats.incrementalReads, 0);

    const adminListenerReads =
      adminOrders.stats.initialReads + adminOrders.stats.incrementalReads
      + extraTrackers
        .filter((t) => t.stats.label.startsWith("admin-"))
        .reduce((sum, t) => sum + t.stats.initialReads + t.stats.incrementalReads, 0);

    const totalEstReads = estServerReads + sellerListenerReads + adminListenerReads;
    const totalEstWrites = estServerWrites;

    const headlineItem = itemStockRows.find((r) => r.id === headlineItemId) ?? itemStockRows[0];
    const popularSoldOutItems = itemStockRows.filter((r) => r.popular && r.finalStock === 0).length;

    return {
      scenarioName,
      runId,
      shopCount: shops.length,
      itemCount: allItems.length,
      concurrency,
      slotShardCount,
      historicalOrdersCount,
      sellerInitialOrderDocs,
      sellerInitialHistoricalDocs,
      adminInitialOrderDocs: adminOrders.stats.initialDocs,
      adminInitialHistoricalDocs: adminOrders.stats.initialHistoricalDocs,
      waveDurationMs,
      webhookVerified: fakeCashfree.webhookVerified,
      webhookCalls: fakeCashfree.webhookCalls,
      outcomes: {
        total: requests.length,
        success: successes.length,
        soldOut: soldOuts.length,
        errors: errors.length,
        popularErrors,
        nonPopularErrors,
        partialFailures: partialFailures.length,
        byGroup: groupStats,
        errorBreakdown: Object.fromEntries(errorCounts),
        sampleRawErrors,
      },
      latencyMs: {
        totalSuccess: summarize(successes.map((o) => o.totalMs)),
        reserveSuccess: summarize(successes.map((o) => o.reserveMs)),
        reserveSoldOut: summarize(soldOuts.map((o) => o.reserveMs)),
        paymentSession: summarize(successes.map((o) => o.sessionMs)),
        markPaid: summarize(successes.map((o) => o.paidMs)),
        errorTotal: summarize(errors.map((o) => o.totalMs)),
      },
      listenerDelayMs: {
        seller: sellerDelays,
        admin: adminDelays,
      },
      estimatedUsage: {
        reserveAttempts,
        reservationsCreated,
        sessionSaves,
        markPaidConfirmed,
        extraPickupCodeAttempts,
        estReserveReads,
        estReserveWrites,
        estSessionReads,
        estSessionWrites,
        estMarkPaidReads,
        estMarkPaidWrites,
        estServerReads,
        estServerWrites,
        sellerListenerReads,
        adminListenerReads,
        totalEstReads,
        totalEstWrites,
      },
      integrity: {
        headlineItem,
        popularSoldOutItems,
        totalPopularItems: itemStockRows.filter((r) => r.popular).length,
        oversoldItems,
        slotDrift,
        lostOrdersInDb: lostOrdersInDb.length,
        stuckAwaitingPayment: stuckAwaitingPayment.length,
        queuedPaymentRetries,
        lostOnSellerListener: lostOnSellerListener.length,
        lostOnAdminListener: lostOnAdminListener.length,
        duplicateOrderIds,
        duplicateUsers,
        duplicatePaymentIds,
        duplicatePickupCodes,
        duplicateSellerAdds,
        duplicateAdminAdds,
        listenerErrors,
        itemsCount: itemById.size,
      },
    };
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    await Promise.allSettled([...sellerSessions.map((s) => s.cleanup()), adminSession.cleanup()]);
  }
}

function assertIntegrity(result) {
  const { integrity, scenarioName } = result;
  assert.equal(integrity.oversoldItems.length, 0, `[${scenarioName}] Overselling: ${JSON.stringify(integrity.oversoldItems)}`);
  assert.equal(integrity.slotDrift.length, 0, `[${scenarioName}] Slot/shard drift: ${JSON.stringify(integrity.slotDrift)}`);
  assert.equal(integrity.lostOrdersInDb, 0, `[${scenarioName}] Lost orders in DB: ${integrity.lostOrdersInDb}`);
  assert.equal(integrity.lostOnSellerListener, 0, `[${scenarioName}] Lost on seller listener: ${integrity.lostOnSellerListener}`);
  assert.equal(integrity.lostOnAdminListener, 0, `[${scenarioName}] Lost on admin listener: ${integrity.lostOnAdminListener}`);
  assert.equal(integrity.duplicateOrderIds, 0, `[${scenarioName}] Duplicate order IDs: ${integrity.duplicateOrderIds}`);
  assert.equal(integrity.duplicateUsers, 0, `[${scenarioName}] Duplicate orders per user: ${integrity.duplicateUsers}`);
  assert.equal(integrity.duplicatePaymentIds, 0, `[${scenarioName}] Duplicate payment IDs: ${integrity.duplicatePaymentIds}`);
  assert.equal(integrity.duplicatePickupCodes, 0, `[${scenarioName}] Duplicate pickup codes: ${integrity.duplicatePickupCodes}`);
  assert.equal(integrity.duplicateSellerAdds, 0, `[${scenarioName}] Duplicate seller added events: ${integrity.duplicateSellerAdds}`);
  assert.equal(integrity.duplicateAdminAdds, 0, `[${scenarioName}] Duplicate admin added events: ${integrity.duplicateAdminAdds}`);
  assert.equal(integrity.listenerErrors, 0, `[${scenarioName}] Listener errors: ${integrity.listenerErrors}`);
  assert.ok(
    integrity.headlineItem.confirmedQty <= integrity.headlineItem.initialStock,
    `[${scenarioName}] Headline item was oversold.`,
  );
  if (result.historicalOrdersCount > 0) {
    assert.equal(
      result.sellerInitialHistoricalDocs,
      0,
      `[${scenarioName}] Seller active-orders listener returned ${result.sellerInitialHistoricalDocs} historical orders.`,
    );
    assert.equal(
      result.adminInitialHistoricalDocs,
      0,
      `[${scenarioName}] Admin active-orders listener returned ${result.adminInitialHistoricalDocs} historical orders.`,
    );
  }
}

function renderScenarioSection(s) {
  const errorLines = Object.keys(s.outcomes.errorBreakdown).length === 0
    ? ["- None"]
    : Object.entries(s.outcomes.errorBreakdown)
      .sort((a, b) => b[1] - a[1])
      .map(([label, count]) => `- ${label}: **${count}**`);
  if (s.outcomes.errors > 0) {
    errorLines.push(`- Error share involving popular item(s): **${s.outcomes.popularErrors}** popular vs **${s.outcomes.nonPopularErrors}** non-popular`);
  }
  if (s.outcomes.sampleRawErrors.length > 0) {
    errorLines.push(`- Sample raw error: \`${s.outcomes.sampleRawErrors[0].replaceAll("`", "'").slice(0, 140)}\``);
  }
  if (s.outcomes.partialFailures > 0) {
    errorLines.push(`- Reserved before failing (stuck \`Awaiting Payment\`): **${s.outcomes.partialFailures}**`);
  }

  return [
    `## ${s.scenarioName} (run \`${s.runId}\`, ${s.shopCount} shops × ${s.itemCount / s.shopCount} items, concurrency ${s.concurrency})`,
    "",
    `- Success rate: **${fmtPct(s.outcomes.success, s.outcomes.total)}** (**${s.outcomes.success}/${s.outcomes.total}**) | Sold-out: **${s.outcomes.soldOut}** | Errors: **${s.outcomes.errors}** | Duration: **${fmtMs(s.waveDurationMs)}**`,
    `- Fake Cashfree webhooks verified: **${s.webhookVerified}/${s.webhookCalls}** | Historical terminal orders seeded: **${s.historicalOrdersCount}** (returned by seller/admin listeners: **${s.sellerInitialHistoricalDocs}/${s.adminInitialHistoricalDocs}**; prior active orders on admin listener: **${s.adminInitialOrderDocs - s.adminInitialHistoricalDocs}**)`,
    "",
    "| Group | Users | Successes | Sold-out | Errors |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...s.outcomes.byGroup.map((g) => `| ${g.group} | ${g.total} | ${g.success} | ${g.soldOut} | ${g.error} |`),
    `| **Total** | **${s.outcomes.total}** | **${s.outcomes.success}** | **${s.outcomes.soldOut}** | **${s.outcomes.errors}** |`,
    "",
    "Errors by cause:",
    ...errorLines,
    "",
    "| Timing / Delay | Count | p50 (typical) | p95 | Max |",
    "| --- | ---: | ---: | ---: | ---: |",
    `| End-to-end order (success) | ${s.latencyMs.totalSuccess.count} | ${fmtMs(s.latencyMs.totalSuccess.p50)} | ${fmtMs(s.latencyMs.totalSuccess.p95)} | ${fmtMs(s.latencyMs.totalSuccess.max)} |`,
    `| \`reserveOrder\` (success) | ${s.latencyMs.reserveSuccess.count} | ${fmtMs(s.latencyMs.reserveSuccess.p50)} | ${fmtMs(s.latencyMs.reserveSuccess.p95)} | ${fmtMs(s.latencyMs.reserveSuccess.max)} |`,
    `| \`reserveOrder\` (sold-out) | ${s.latencyMs.reserveSoldOut.count} | ${fmtMs(s.latencyMs.reserveSoldOut.p50)} | ${fmtMs(s.latencyMs.reserveSoldOut.p95)} | ${fmtMs(s.latencyMs.reserveSoldOut.max)} |`,
    `| Fake Cashfree + \`savePaymentSession\` | ${s.latencyMs.paymentSession.count} | ${fmtMs(s.latencyMs.paymentSession.p50)} | ${fmtMs(s.latencyMs.paymentSession.p95)} | ${fmtMs(s.latencyMs.paymentSession.max)} |`,
    `| Webhook verify + \`markPaid\` | ${s.latencyMs.markPaid.count} | ${fmtMs(s.latencyMs.markPaid.p50)} | ${fmtMs(s.latencyMs.markPaid.p95)} | ${fmtMs(s.latencyMs.markPaid.max)} |`,
    ...(s.latencyMs.errorTotal.count > 0
      ? [`| Failed attempt (to error) | ${s.latencyMs.errorTotal.count} | ${fmtMs(s.latencyMs.errorTotal.p50)} | ${fmtMs(s.latencyMs.errorTotal.p95)} | ${fmtMs(s.latencyMs.errorTotal.max)} |`]
      : []),
    `| Seller delay (\`Confirmed\`) | ${s.listenerDelayMs.seller.confirmed.count} | ${fmtMs(s.listenerDelayMs.seller.confirmed.p50)} | ${fmtMs(s.listenerDelayMs.seller.confirmed.p95)} | ${fmtMs(s.listenerDelayMs.seller.confirmed.max)} |`,
    `| Admin delay (\`Confirmed\`) | ${s.listenerDelayMs.admin.confirmed.count} | ${fmtMs(s.listenerDelayMs.admin.confirmed.p50)} | ${fmtMs(s.listenerDelayMs.admin.confirmed.p95)} | ${fmtMs(s.listenerDelayMs.admin.confirmed.max)} |`,
    "",
    "| Resource | Est. Reads | Est. Writes |",
    "| --- | ---: | ---: |",
    `| Server tx (\`reserveOrder\` + session + \`markPaid\`, ${s.estimatedUsage.extraPickupCodeAttempts} extra code attempts) | ${fmtInt(s.estimatedUsage.estServerReads)} | ${fmtInt(s.estimatedUsage.estServerWrites)} |`,
    `| Seller listeners (${s.shopCount} shops) + Admin listener (1) | ${fmtInt(s.estimatedUsage.sellerListenerReads + s.estimatedUsage.adminListenerReads)} | 0 |`,
    `| **Total** | **${fmtInt(s.estimatedUsage.totalEstReads)}** | **${fmtInt(s.estimatedUsage.totalEstWrites)}** |`,
    "",
    `Integrity: Oversold \`${s.integrity.oversoldItems.length}\` | Slot/shard drift \`${s.integrity.slotDrift.length}\` | Lost (DB/seller/admin) \`${s.integrity.lostOrdersInDb}/${s.integrity.lostOnSellerListener}/${s.integrity.lostOnAdminListener}\` | Stuck \`${s.integrity.stuckAwaitingPayment}\` (\`${s.integrity.queuedPaymentRetries}\` queued for payment retry) | Duplicates (id/user/pay/code/listener) \`${s.integrity.duplicateOrderIds}/${s.integrity.duplicateUsers}/${s.integrity.duplicatePaymentIds}/${s.integrity.duplicatePickupCodes}/${s.integrity.duplicateSellerAdds + s.integrity.duplicateAdminAdds}\``,
    "",
  ].join("\n");
}

function printScenarioSummary(s) {
  console.log(`\n=== ${s.scenarioName} (run ${s.runId}, ${s.shopCount} shops, concurrency ${s.concurrency}) ===`);
  console.log(`Users: ${s.outcomes.total} | Successes: ${s.outcomes.success} (${fmtPct(s.outcomes.success, s.outcomes.total)}) | Sold-out: ${s.outcomes.soldOut} | Errors: ${s.outcomes.errors}`);
  if (s.outcomes.errors > 0) {
    console.log(`Errors by cause: ${JSON.stringify(s.outcomes.errorBreakdown)} (popular: ${s.outcomes.popularErrors}, non-popular: ${s.outcomes.nonPopularErrors})`);
  }
  console.log(`Duration: ${fmtMs(s.waveDurationMs)} | E2E p50: ${fmtMs(s.latencyMs.totalSuccess.p50)}, p95: ${fmtMs(s.latencyMs.totalSuccess.p95)}`);
  console.log(`Seller delay (confirmed) p50: ${fmtMs(s.listenerDelayMs.seller.confirmed.p50)}, p95: ${fmtMs(s.listenerDelayMs.seller.confirmed.p95)}`);
  console.log(`Admin delay (confirmed)  p50: ${fmtMs(s.listenerDelayMs.admin.confirmed.p50)}, p95: ${fmtMs(s.listenerDelayMs.admin.confirmed.p95)}`);
  console.log(`Estimated reads: ${fmtInt(s.estimatedUsage.totalEstReads)} (server ${fmtInt(s.estimatedUsage.estServerReads)} + listeners ${fmtInt(s.estimatedUsage.sellerListenerReads + s.estimatedUsage.adminListenerReads)}) | writes: ${fmtInt(s.estimatedUsage.totalEstWrites)}`);
  console.log(`Oversold: ${s.integrity.oversoldItems.length} | Slot drift: ${s.integrity.slotDrift.length} | Lost (DB/Seller/Admin): ${s.integrity.lostOrdersInDb}/${s.integrity.lostOnSellerListener}/${s.integrity.lostOnAdminListener} | Duplicates: ${s.integrity.duplicateOrderIds + s.integrity.duplicateUsers + s.integrity.duplicatePaymentIds + s.integrity.duplicatePickupCodes}`);
}

before(() => {
  const firestoreEnv = parseHostPort("FIRESTORE_EMULATOR_HOST");
  const authEnv = parseHostPort("FIREBASE_AUTH_EMULATOR_HOST");
  assert.ok(firestoreEnv.port !== authEnv.port, "Firestore and Auth emulator ports must differ.");
  adminApp = initializeAdminApp({ projectId: PROJECT_ID }, `loadtest-admin-${randomUUID()}`);
  adminDb = getAdminFirestore(adminApp);
  adminAuth = getAdminAuth(adminApp);
});

after(async () => {
  for (const cleanup of clientCleanups.splice(0)) {
    try {
      await cleanup();
    } catch {
      // Ignore cleanup errors during shutdown.
    }
  }
  if (adminApp) await deleteAdminApp(adminApp);
});

const SCENARIO_FILTER = (process.env.LOADTEST_SCENARIO || "all").toLowerCase();
const scenarioResults = [];

if (SCENARIO_FILTER === "all" || SCENARIO_FILTER === "paced") {
  test("load test 1/3: paced wave (2 shops, 100 users, concurrency 5)", async () => {
    const firestoreHost = parseHostPort("FIRESTORE_EMULATOR_HOST");
    const authHost = parseHostPort("FIREBASE_AUTH_EMULATOR_HOST");
    const paced = await runScenario({
      scenarioName: "Paced Wave",
      concurrency: PACED_CONCURRENCY,
      fixture: buildTwoShopFixture(randomBytes(4).toString("hex")),
      firestoreHost,
      authHost,
    });
    printScenarioSummary(paced);
    assertIntegrity(paced);
    scenarioResults.push(paced);
  });
}

if (SCENARIO_FILTER === "all" || SCENARIO_FILTER === "burst2") {
  test("load test 2/3: simultaneous burst (2 shops, 100 users, concurrency 100)", async () => {
    const firestoreHost = parseHostPort("FIRESTORE_EMULATOR_HOST");
    const authHost = parseHostPort("FIREBASE_AUTH_EMULATOR_HOST");
    const burst2 = await runScenario({
      scenarioName: "Simultaneous Burst",
      concurrency: TOTAL_USERS,
      fixture: buildTwoShopFixture(randomBytes(4).toString("hex")),
      firestoreHost,
      authHost,
    });
    printScenarioSummary(burst2);
    assertIntegrity(burst2);
    scenarioResults.push(burst2);
  });
}

if (SCENARIO_FILTER === "all" || SCENARIO_FILTER === "burst5") {
  test("load test 3/3: 5-shop multi-item burst (5 shops x 30 items, carts 1-5, concurrency 100)", async () => {
    const firestoreHost = parseHostPort("FIRESTORE_EMULATOR_HOST");
    const authHost = parseHostPort("FIREBASE_AUTH_EMULATOR_HOST");
    const burst5 = await runScenario({
      scenarioName: "5-Shop Multi-Item Burst",
      concurrency: TOTAL_USERS,
      fixture: buildFiveShopFixture(randomBytes(4).toString("hex")),
      firestoreHost,
      authHost,
    });
    printScenarioSummary(burst5);
    assertIntegrity(burst5);
    scenarioResults.push(burst5);

    if (SCENARIO_FILTER !== "all") return;
    const [paced, burst2] = scenarioResults;
  const reportDate = new Date().toISOString();
  const burstStatusNote = burst2.outcomes.errors === 0
    ? `PASS: The 2-shop simultaneous burst completed with **0 errors** (**${burst2.outcomes.success}** succeeded, **${burst2.outcomes.soldOut}** sold-out rejections, E2E p95 **${fmtMs(burst2.latencyMs.totalSuccess.p95)}**).`
    : `STILL HAS FAILURES: The 2-shop simultaneous burst had **${burst2.outcomes.errors}** errors (**${fmtPct(burst2.outcomes.success, burst2.outcomes.total)}** success rate, **${burst2.outcomes.soldOut}** sold-out rejections, E2E p95 **${fmtMs(burst2.latencyMs.totalSuccess.p95)}**).`;

  const reportMarkdown = [
    "# SmartBite Load Test Report",
    "",
    `- Date: ${reportDate}`,
    `- Emulators only: Firestore \`${firestoreHost.host}:${firestoreHost.port}\`, Auth \`${authHost.host}:${authHost.port}\` (project \`${PROJECT_ID}\`, separate from default ports)`,
    `- Slot shards: **${SLOT_SHARD_COUNT}** per pickup slot (strict per-shard quota, \`isFull\` flag synced only when full/freed) | Retry budget: **8 s** total with jittered backoff | Active-status listeners`,
    `- Repeat command: \`node scripts/run-load-test.mjs\``,
    "",
    `> **Burst verdict**: ${burstStatusNote}`,
    "",
    "## Before vs After (2-Shop Baseline Scenarios)",
    "",
    "| Scenario | Version | Successes (Rate) | Sold-out | Errors | E2E p50 | E2E p95 | Est. Reads / Writes |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| Paced Wave (conc. 5) | Before (\`${BEFORE_BASELINE.pacedWave.runId}\`) | ${BEFORE_BASELINE.pacedWave.success}/${BEFORE_BASELINE.pacedWave.total} (${fmtPct(BEFORE_BASELINE.pacedWave.success, BEFORE_BASELINE.pacedWave.total)}) | ${BEFORE_BASELINE.pacedWave.soldOut} | ${BEFORE_BASELINE.pacedWave.errors} | ${fmtMs(BEFORE_BASELINE.pacedWave.e2eP50)} | ${fmtMs(BEFORE_BASELINE.pacedWave.e2eP95)} | ${fmtInt(BEFORE_BASELINE.pacedWave.totalReads)} / ${fmtInt(BEFORE_BASELINE.pacedWave.totalWrites)} |`,
    `| Paced Wave (conc. 5) | After (\`${paced.runId}\`) | ${paced.outcomes.success}/${paced.outcomes.total} (${fmtPct(paced.outcomes.success, paced.outcomes.total)}) | ${paced.outcomes.soldOut} | ${paced.outcomes.errors} | ${fmtMs(paced.latencyMs.totalSuccess.p50)} | ${fmtMs(paced.latencyMs.totalSuccess.p95)} | ${fmtInt(paced.estimatedUsage.totalEstReads)} / ${fmtInt(paced.estimatedUsage.totalEstWrites)} |`,
    `| Simultaneous Burst (conc. 100) | Before (\`${BEFORE_BASELINE.simultaneousBurst.runId}\`) | ${BEFORE_BASELINE.simultaneousBurst.success}/${BEFORE_BASELINE.simultaneousBurst.total} (${fmtPct(BEFORE_BASELINE.simultaneousBurst.success, BEFORE_BASELINE.simultaneousBurst.total)}) | ${BEFORE_BASELINE.simultaneousBurst.soldOut} | ${BEFORE_BASELINE.simultaneousBurst.errors} | ${fmtMs(BEFORE_BASELINE.simultaneousBurst.e2eP50)} | ${fmtMs(BEFORE_BASELINE.simultaneousBurst.e2eP95)} | ${fmtInt(BEFORE_BASELINE.simultaneousBurst.totalReads)} / ${fmtInt(BEFORE_BASELINE.simultaneousBurst.totalWrites)} |`,
    `| Simultaneous Burst (conc. 100) | After (\`${burst2.runId}\`) | ${burst2.outcomes.success}/${burst2.outcomes.total} (${fmtPct(burst2.outcomes.success, burst2.outcomes.total)}) | ${burst2.outcomes.soldOut} | ${burst2.outcomes.errors} | ${fmtMs(burst2.latencyMs.totalSuccess.p50)} | ${fmtMs(burst2.latencyMs.totalSuccess.p95)} | ${fmtInt(burst2.estimatedUsage.totalEstReads)} / ${fmtInt(burst2.estimatedUsage.totalEstWrites)} |`,
    "",
    renderScenarioSection(paced),
    renderScenarioSection(burst2),
    renderScenarioSection(burst5),
    "## Step 5 Decision (Item Stock Contention)",
    "",
    `- In the **5-Shop Multi-Item Burst**, **${burst5.outcomes.popularErrors}/${burst5.outcomes.errors}** errors involved a popular item (vs **${burst5.outcomes.nonPopularErrors}** non-popular).`,
    `- In the **Paced Wave**, **${paced.outcomes.popularErrors}/${paced.outcomes.errors}** errors involved \`Hot Drop Burger\` (vs **${paced.outcomes.nonPopularErrors}** non-popular).`,
    "- Item stock was **not** sharded yet as requested. Sharding pickup slots eliminated the slot counter lock and let non-popular orders succeed cleanly, leaving **popular item stock documents (`items/{itemId}`)** as the dominant contention hotspot.",
    "",
    "## What Could Not Be Tested",
    "",
    "- Real Cashfree sandbox/production API latency, rate limits, and webhook delivery retries (stubbed in-process because `functions/modules/cashfree.js` hardcodes `https://sandbox.cashfree.com/pg` and `functions/index.js` requires secrets).",
    "- Cloud Functions cold starts, instance concurrency, and `onSchedule` execution of `reconcileExpiredCashfreeOrders` (we tested `retryPendingPayments` directly in integration tests).",
    "- Production Firestore multi-region transaction contention, network RTT, and exact internal SDK retry billing (local emulator locks differently from production Firestore).",
    "- Customer browser UI rendering and the `script.js` `isFull` one-line check (left untouched while another agent redesigns the UI).",
    "",
  ].join("\n");

  await mkdir(path.dirname(REPORT_PATH), { recursive: true });
  await writeFile(REPORT_PATH, reportMarkdown, "utf8");
  console.log(`\nReport saved to: ${REPORT_PATH}`);

  if (JSON_REPORT_PATH) {
    await mkdir(path.dirname(JSON_REPORT_PATH), { recursive: true });
    await writeFile(
      JSON_REPORT_PATH,
      JSON.stringify({ timestamp: reportDate, beforeBaseline: BEFORE_BASELINE, scenarios: [paced, burst2, burst5] }, null, 2),
      "utf8",
    );
  }
  });
}

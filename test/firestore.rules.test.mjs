import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc } from "firebase/firestore";

const projectId = "demo-smartbite";
let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId,
    firestore: {
      rules: await readFile(new URL("../firestore.rules", import.meta.url), "utf8"),
    },
  });
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, "shops", "shop-a"), { active: true });
    await setDoc(doc(db, "shops", "shop-b"), { active: true });
    await setDoc(doc(db, "sellerPresence", "shop-a"), { shopId: "shop-a", online: true });
    await setDoc(doc(db, "orders", "owned"), { uid: "customer-a", shopId: "shop-a", total: 10 });
    await setDoc(doc(db, "orders", "other-shop"), { uid: "customer-b", shopId: "shop-b", total: 10 });
    await setDoc(doc(db, "items", "menu-item"), { shopId: "shop-a", price: 10, stock: 1 });
    await setDoc(doc(db, "payments", "payment"), { shopId: "shop-a", orderId: "owned" });
    await setDoc(doc(db, "payments", "payment-b"), { shopId: "shop-b", orderId: "other-shop" });
    await setDoc(doc(db, "bills", "bill-a"), { shopId: "shop-a", totalPaise: 1000 });
    await setDoc(doc(db, "bills", "bill-b"), { shopId: "shop-b", totalPaise: 2000 });
  });
});

after(async () => {
  await testEnv?.cleanup();
});

test("customers can read only their own orders", async () => {
  const db = testEnv.authenticatedContext("customer-a").firestore();
  await assertSucceeds(getDoc(doc(db, "orders", "owned")));
  await assertFails(getDoc(doc(db, "orders", "other-shop")));
  await assertSucceeds(getDoc(doc(db, "sellerPresence", "shop-a")));
});

test("a seller can read orders, payments, and bills for assigned shop only", async () => {
  const db = testEnv.authenticatedContext("seller-a", {
    role: "seller",
    shopId: "shop-a",
  }).firestore();
  await assertSucceeds(getDoc(doc(db, "orders", "owned")));
  await assertFails(getDoc(doc(db, "orders", "other-shop")));
  await assertSucceeds(getDoc(doc(db, "payments", "payment")));
  await assertFails(getDoc(doc(db, "payments", "payment-b")));
  await assertSucceeds(getDoc(doc(db, "bills", "bill-a")));
  await assertFails(getDoc(doc(db, "bills", "bill-b")));
});

test("admins can read orders, payments, and bills across shops", async () => {
  const db = testEnv.authenticatedContext("admin-a", { role: "admin" }).firestore();
  await assertSucceeds(getDoc(doc(db, "orders", "other-shop")));
  await assertSucceeds(getDoc(doc(db, "payments", "payment-b")));
  await assertSucceeds(getDoc(doc(db, "bills", "bill-b")));
});

test("clients cannot change item prices, stock, orders, or payments", async () => {
  const db = testEnv.authenticatedContext("customer-a").firestore();
  await assertFails(updateDoc(doc(db, "items", "menu-item"), { price: 1, stock: 999 }));
  await assertFails(setDoc(doc(db, "orders", "forged"), {
    uid: "customer-a",
    shopId: "shop-a",
    total: 1,
  }));
  await assertFails(updateDoc(doc(db, "orders", "owned"), { total: 1 }));
  await assertFails(setDoc(doc(db, "payments", "forged"), { shopId: "shop-a" }));
});

test("unknown documents and pickup secrets are denied by default", async () => {
  const customerDb = testEnv.authenticatedContext("customer-a").firestore();
  const sellerDb = testEnv.authenticatedContext("seller-a", {
    role: "seller",
    shopId: "shop-a",
  }).firestore();
  await assertFails(getDoc(doc(customerDb, "privateData", "secret")));
  await assertFails(setDoc(doc(customerDb, "sellerPresence", "shop-a"), { online: true }));
  await assertFails(setDoc(doc(customerDb, "pickupTokens", "opaque-token-hash"), { orderId: "owned" }));
  await assertFails(getDoc(doc(sellerDb, "pickupSecrets", "owned")));
  await assertFails(getDoc(doc(sellerDb, "pickupCodes", "code-hash")));
  await assertFails(getDoc(doc(sellerDb, "pickupAttemptLimits", "shop-a")));
  await assertFails(getDoc(doc(customerDb, "pickupSecrets", "owned")));
  await assertFails(setDoc(doc(sellerDb, "pickupAttemptLimits", "shop-a"), { failedAttempts: 0 }));
});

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

test("a seller can read orders for assigned shops, not another shop", async () => {
  const db = testEnv.authenticatedContext("seller-a", {
    role: "seller",
    shopId: "shop-a",
  }).firestore();
  await assertSucceeds(getDoc(doc(db, "orders", "owned")));
  await assertFails(getDoc(doc(db, "orders", "other-shop")));
});

test("admins can read orders across shops", async () => {
  const db = testEnv.authenticatedContext("admin-a", { role: "admin" }).firestore();
  await assertSucceeds(getDoc(doc(db, "orders", "other-shop")));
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

test("unknown documents are denied by default", async () => {
  const db = testEnv.authenticatedContext("customer-a").firestore();
  await assertFails(getDoc(doc(db, "privateData", "secret")));
  await assertFails(setDoc(doc(db, "sellerPresence", "shop-a"), { online: true }));
  await assertFails(setDoc(doc(db, "pickupTokens", "opaque-token-hash"), { orderId: "owned" }));
});

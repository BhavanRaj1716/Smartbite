import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID;
if (projectId !== "demo-smartbite") {
  throw new Error("Seeding is restricted to the demo-smartbite emulator project.");
}
if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("Start the Firestore emulator before seeding.");
}

initializeApp({ projectId });
const db = getFirestore();

const canteen = {
  name: "Sample Campus Canteen",
  label: "Sample",
  sample: true,
  active: true,
};
const shops = [
  { id: "sample-cafe", name: "Sample Cafe", canteenId: "sample-campus", label: "Sample", sample: true, active: true },
  { id: "sample-grill", name: "Sample Grill", canteenId: "sample-campus", label: "Sample", sample: true, active: true },
];
const items = [
  { id: "sample-cafe-burger", shopId: "sample-cafe", name: "Sample Drop Burger", price: 100, pricePaise: 10000, stock: 8, reserved: 0, active: true },
  { id: "sample-cafe-fries", shopId: "sample-cafe", name: "Sample Fries", price: 50, pricePaise: 5000, stock: 12, reserved: 0, active: true },
  { id: "sample-grill-sandwich", shopId: "sample-grill", name: "Sample Grill Sandwich", price: 70, pricePaise: 7000, stock: 6, reserved: 0, active: true },
  { id: "sample-grill-tea", shopId: "sample-grill", name: "Sample Tea", price: 20, pricePaise: 2000, stock: 15, reserved: 0, active: true },
];

const batch = db.batch();
const now = Date.now();
batch.set(db.collection("canteens").doc("sample-campus"), canteen);
for (const shop of shops) {
  const { id, ...data } = shop;
  batch.set(db.collection("shops").doc(id), data);
}
for (const item of items) {
  const { id, ...data } = item;
  batch.set(db.collection("items").doc(id), {
    ...data,
    canteenId: "sample-campus",
    label: "Sample",
    sample: true,
    updatedAt: FieldValue.serverTimestamp(),
  });
}
for (const shop of shops) {
  for (const [mode, startsInMinutes, endsInMinutes] of [
    ["immediate", 0, 120],
    ["scheduled", 60, 75],
  ]) {
    const slotId = `${shop.id}-${mode}`;
    const orderLimit = 10;
    const shardCount = Math.min(16, orderLimit);
    batch.set(db.collection("pickupSlots").doc(slotId), {
      shopId: shop.id,
      canteenId: "sample-campus",
      mode,
      startsAt: Timestamp.fromMillis(now + startsInMinutes * 60 * 1000),
      endsAt: Timestamp.fromMillis(now + endsInMinutes * 60 * 1000),
      orderLimit,
      reservedCount: 0,
      shardCount,
      isFull: false,
      active: true,
      label: "Sample",
      sample: true,
    });
  }
}
await batch.commit();
console.log("Seeded 1 sample canteen, 2 sample shops, 4 sample items, and 4 sample pickup slots.");

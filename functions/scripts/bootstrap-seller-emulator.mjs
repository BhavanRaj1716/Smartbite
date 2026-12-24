import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

const projectId = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID;
if (projectId !== "demo-smartbite" || !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  throw new Error("Seller bootstrap is restricted to the demo-smartbite Auth emulator.");
}

const [uid, shopId] = process.argv.slice(2);
if (!uid || !shopId) {
  throw new Error("Usage: npm run bootstrap:seller:emulator -- <auth-user-uid> <sample-shop-id>");
}

initializeApp({ projectId });
const [user, shop] = await Promise.all([
  getAuth().getUser(uid),
  getFirestore().collection("shops").doc(shopId).get(),
]);
if (!shop.exists || shop.get("active") !== true) {
  throw new Error("Choose an active shop from the emulator seed.");
}
if (user.customClaims?.role && user.customClaims.role !== "seller") {
  throw new Error("This user already has a different role.");
}
await getAuth().setCustomUserClaims(uid, {
  ...(user.customClaims ?? {}),
  role: "seller",
  shopId,
});
console.log(`Granted seller access for ${shopId} to Auth Emulator user ${uid}. Sign out and back in to refresh the claim.`);

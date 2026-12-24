import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

const projectId = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID;
if (projectId !== "demo-smartbite" || !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  throw new Error("Admin bootstrap is restricted to the demo-smartbite Auth emulator.");
}

const uid = process.argv[2];
if (!uid) {
  throw new Error("Usage: npm run bootstrap:admin:emulator -- <auth-emulator-user-uid>");
}

initializeApp({ projectId });
const auth = getAuth();
const user = await auth.getUser(uid);
await auth.setCustomUserClaims(uid, {
  ...(user.customClaims ?? {}),
  role: "admin",
});
console.log(`Granted the admin role to emulator user ${uid}. Refresh the user's ID token to load the claim.`);

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import {
  connectFirestoreEmulator,
  getFirestore,
  initializeFirestore,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import {
  connectAuthEmulator,
  getAuth,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import {
  connectFunctionsEmulator,
  getFunctions,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-functions.js";

const isLocalhost = ["localhost", "127.0.0.1"].includes(window.location.hostname);
const isCodespaces = /^[a-z0-9-]+-\d+\.app\.github\.dev$/i.test(window.location.hostname);
if (!isLocalhost && !isCodespaces) {
  throw new Error("SmartBite is locked to the demo-smartbite Firebase emulators.");
}

export const projectId = "demo-smartbite";
const emulatorOrigin = isLocalhost
  ? "http://127.0.0.1:9099"
  : window.location.origin;

const app = initializeApp({
  apiKey: "demo-api-key",
  authDomain: `${projectId}.firebaseapp.com`,
  projectId,
  appId: "1:1234567890:web:demo-smartbite",
});

export const auth = getAuth(app);
export const db = isLocalhost
  ? getFirestore(app)
  : initializeFirestore(app, {
    host: window.location.host,
    ssl: window.location.protocol === "https:",
    experimentalForceLongPolling: true,
  });
export const functions = getFunctions(
  app,
  isLocalhost ? "us-central1" : `${window.location.origin}/${projectId}/us-central1`,
);

connectAuthEmulator(auth, emulatorOrigin, { disableWarnings: true });
if (isLocalhost) {
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
}

export async function assertEmulatorsReady() {
  const response = await fetch("/__emulator-health", { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Local Firebase emulators are unavailable (HTTP ${response.status}).`);
  }
  const health = await response.json();
  if (health.projectId !== projectId || health.auth !== "ready"
      || health.firestore !== "ready" || health.functions !== "ready") {
    throw new Error("The Auth, Firestore, and Functions emulators must all use demo-smartbite.");
  }
}

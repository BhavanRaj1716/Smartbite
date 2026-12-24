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
const isCodespaces = window.location.hostname.endsWith(".app.github.dev");
if (!isLocalhost && !isCodespaces) {
  throw new Error("SmartBite UI is locked to the local Firebase emulators in this phase.");
}
const codespacePrefix = isCodespaces
  ? window.location.hostname.replace(/-\d+\.app\.github\.dev$/, "")
  : "";
const codespaceEmulatorHost = (port) => `${codespacePrefix}-${port}.app.github.dev`;

const app = initializeApp({
  apiKey: "demo-api-key",
  authDomain: "demo-smartbite.firebaseapp.com",
  projectId: "demo-smartbite",
  appId: "1:1234567890:web:demo-smartbite",
});

export const auth = getAuth(app);
export const db = isCodespaces
  ? initializeFirestore(app, {
    host: `${codespaceEmulatorHost(8080)}:443`,
    ssl: true,
  })
  : getFirestore(app);
export const functions = getFunctions(app, "us-central1");

connectAuthEmulator(
  auth,
  isCodespaces
    ? `https://${codespaceEmulatorHost(9099)}`
    : "http://127.0.0.1:9099",
  { disableWarnings: true },
);
if (isLocalhost) {
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
} else {
  functions.emulatorOrigin = `https://${codespaceEmulatorHost(5001)}`;
}

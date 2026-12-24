import { assertEmulatorsReady, auth, db, functions } from "./firebase-client.js";
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import {
  collection,
  doc,
  onSnapshot,
  query,
  where,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-functions.js";

try {
  await assertEmulatorsReady();
  document.getElementById("emulatorGate").hidden = true;
} catch (error) {
  console.error("SmartBite seller screen is blocked because its local Firebase emulators are unavailable.", error);
  document.getElementById("emulatorGate").textContent =
    "SmartBite is blocked. Start Auth, Firestore, and Functions with project demo-smartbite, then reload.";
  throw error;
}

const markOrderReady = httpsCallable(functions, "markOrderReady");
const collectOrder = httpsCallable(functions, "collectOrder");
const createWalkInBill = httpsCallable(functions, "createWalkInBill");
const setSellerPresence = httpsCallable(functions, "setSellerPresence");

let shopId = "";
let shopItems = [];
let ordersUnsubscribe = null;
let itemsUnsubscribe = null;
let heartbeatTimer = null;
let scanStream = null;
let scanTimer = null;
let firstSnapshot = true;

const loginScreen = document.getElementById("adminLoginScreen");
const dashboard = document.getElementById("adminDashboard");
const errorOutput = document.getElementById("adminLoginError");
const orderContainer = document.getElementById("adminOrders");

function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.style.display = "block";
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { toast.style.display = "none"; }, 4000);
}

function setConnectionStatus(online, message) {
  document.getElementById("sellerConnectionStatus").textContent = message;
  document.getElementById("sellerOnlineDot").classList.toggle("sellerOffline", !online);
  document.querySelectorAll(".sellerAction").forEach((button) => {
    if (button.id !== "scanOpenBtn" && button.id !== "billOpenBtn") button.disabled = !online;
  });
}

async function updatePresence(online) {
  if (!auth.currentUser || !navigator.onLine) {
    setConnectionStatus(false, "Offline — ordering is paused");
    return;
  }
  try {
    await setSellerPresence({ online });
    setConnectionStatus(online, online ? "Shop open · accepting orders" : "Shop offline · ordering paused");
  } catch (error) {
    console.error("Could not update shop status.", error);
    setConnectionStatus(false, "Could not update status — ordering stays paused");
  }
}

function startSellerSession(user, claims) {
  shopId = claims.shopId;
  document.getElementById("adminUserEmail").textContent = user.email || "Seller";
  loginScreen.style.display = "none";
  dashboard.style.display = "block";
  setConnectionStatus(false, "Connecting to local emulators…");
  onSnapshot(doc(db, "shops", shopId), (snapshot) => {
    document.getElementById("sellerShopName").textContent = snapshot.data()?.name || shopId;
  }, (error) => console.error("Shop details failed.", error));
  startOrdersListener();
  startItemsListener();
  updatePresence(true);
  heartbeatTimer = setInterval(() => updatePresence(true), 20_000);
}

function stopSellerSession() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  if (ordersUnsubscribe) ordersUnsubscribe();
  if (itemsUnsubscribe) itemsUnsubscribe();
  ordersUnsubscribe = null;
  itemsUnsubscribe = null;
  shopId = "";
  firstSnapshot = true;
  stopCamera();
}

async function notifyNewOrder(order) {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    const context = new AudioContextClass();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = 880;
    gain.gain.value = 0.35;
    oscillator.connect(gain);
    gain.connect(context.destination);
    if (context.state === "suspended") await context.resume();
    oscillator.start();
    oscillator.stop(context.currentTime + 0.65);
    oscillator.onended = () => context.close();
  } catch (error) {
    console.warn("Order alert could not play.", error);
  }
  showToast(`New order from ${order.name || "customer"}.`);
}

function startOrdersListener() {
  if (ordersUnsubscribe) ordersUnsubscribe();
  const ownShopOrders = query(collection(db, "orders"), where("shopId", "==", shopId));
  ordersUnsubscribe = onSnapshot(ownShopOrders, (snapshot) => {
    const orders = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    snapshot.docChanges().forEach((change) => {
      if (!firstSnapshot && change.type === "added" && change.doc.data().status === "Awaiting Payment") {
        notifyNewOrder(change.doc.data());
      }
    });
    firstSnapshot = false;
    renderOrders(orders);
  }, (error) => {
    console.error("Seller order query failed.", error);
    orderContainer.textContent = "Orders unavailable. Check your seller claim and Firestore emulator.";
  });
}

function renderOrders(orders) {
  orderContainer.replaceChildren();
  const active = orders
    .filter((order) => !["Collected", "Cancelled", "Rejected"].includes(order.status))
    .sort((a, b) => (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0));
  if (!active.length) {
    orderContainer.innerHTML = '<p class="emptyMsg">No active orders for this shop.</p>';
    return;
  }
  active.forEach((order) => {
    const card = document.createElement("article");
    card.className = "orderCard";
    const info = document.createElement("div");
    info.className = "orderInfo";
    const heading = document.createElement("div");
    heading.className = "orderTokenRow";
    const number = document.createElement("b");
    number.textContent = `#${order.shortToken || order.id.slice(0, 6)}`;
    const name = document.createElement("span");
    name.className = "orderName";
    name.textContent = order.name || "Customer";
    heading.append(number, name);
    const items = document.createElement("div");
    items.className = "orderItems";
    items.textContent = (order.items || []).map((item) => `${item.quantity}× ${item.name}`).join(", ");
    const meta = document.createElement("div");
    meta.className = "orderMetaRow";
    const total = document.createElement("strong");
    total.textContent = `₹${(order.totalPaise / 100).toFixed(2)}`;
    const status = document.createElement("span");
    status.className = `status${order.status.replace(/\s+/g, "")}`;
    status.textContent = order.status;
    meta.append(total, status);
    info.append(heading, items, meta);
    card.append(info);
    if (order.status === "Confirmed" && order.paymentStatus === "SUCCESS") {
      const ready = document.createElement("button");
      ready.className = "btnReady sellerReadyBtn";
      ready.textContent = "READY";
      ready.addEventListener("click", async () => {
        ready.disabled = true;
        try {
          await markOrderReady({ orderId: order.id });
          showToast(`Order #${order.shortToken || order.id.slice(0, 6)} marked Ready.`);
        } catch (error) {
          console.error("Could not mark order ready.", error);
          showToast(error.message || "Could not mark this order Ready.");
          ready.disabled = false;
        }
      });
      card.append(ready);
    } else if (order.status === "Ready") {
      const ready = document.createElement("span");
      ready.className = "statusReady";
      ready.textContent = "Ready — scan code to collect";
      card.append(ready);
    }
    orderContainer.append(card);
  });
}

function startItemsListener() {
  const shopMenu = query(collection(db, "items"), where("shopId", "==", shopId));
  itemsUnsubscribe = onSnapshot(shopMenu, (snapshot) => {
    shopItems = snapshot.docs
      .map((entry) => ({ id: entry.id, ...entry.data() }))
      .filter((item) => item.active !== false);
    renderBillItems();
  }, (error) => {
    console.error("Shop menu failed.", error);
    document.getElementById("billItems").textContent = "Could not load this shop's menu.";
  });
}

function renderBillItems() {
  const list = document.getElementById("billItems");
  list.replaceChildren();
  shopItems.forEach((item) => {
    const row = document.createElement("label");
    row.className = "billItem";
    const name = document.createElement("span");
    name.textContent = `${item.name} · ₹${(item.pricePaise / 100).toFixed(2)} · ${Math.max(0, item.stock - (item.reserved || 0))} available`;
    const input = document.createElement("input");
    input.type = "number";
    input.min = "0";
    input.max = String(Math.max(0, item.stock - (item.reserved || 0)));
    input.value = "0";
    input.dataset.itemId = item.id;
    input.setAttribute("aria-label", `${item.name} bill quantity`);
    input.addEventListener("input", updateBillTotal);
    row.append(name, input);
    list.append(row);
  });
}

function updateBillTotal() {
  const quantities = new Map(
    [...document.querySelectorAll("#billItems input")].map((input) => [input.dataset.itemId, Number(input.value) || 0]),
  );
  const totalPaise = shopItems.reduce(
    (total, item) => total + item.pricePaise * (quantities.get(item.id) || 0),
    0,
  );
  document.getElementById("billTotal").textContent = `Total: ₹${(totalPaise / 100).toFixed(2)}`;
}

async function submitBill() {
  const items = [...document.querySelectorAll("#billItems input")]
    .map((input) => ({ itemId: input.dataset.itemId, quantity: Number(input.value) || 0 }))
    .filter((item) => item.quantity > 0);
  if (!items.length) return showToast("Choose at least one item for this bill.");
  const button = document.getElementById("submitBillBtn");
  button.disabled = true;
  try {
    const result = await createWalkInBill({
      items,
      paymentMethod: document.getElementById("billPaymentMethod").value,
    });
    showToast(`Bill saved · ₹${(result.data.totalPaise / 100).toFixed(2)} · stock updated.`);
    document.querySelectorAll("#billItems input").forEach((input) => { input.value = "0"; });
    updateBillTotal();
  } catch (error) {
    console.error("Walk-in bill failed.", error);
    showToast(error.message || "Could not create walk-in bill.");
  } finally {
    button.disabled = !navigator.onLine;
  }
}

async function submitPickupCode(value) {
  const pickupQrToken = value.trim();
  if (!pickupQrToken) return showToast("Scan or enter the pickup code.");
  const button = document.getElementById("submitPickupCode");
  button.disabled = true;
  try {
    await collectOrder({ pickupQrToken });
    document.getElementById("pickupCode").value = "";
    showToast("Order collected. This code cannot be used again.");
  } catch (error) {
    console.error("Pickup scan rejected.", error);
    showToast(error.message || "Pickup code was rejected.");
  } finally {
    button.disabled = !navigator.onLine;
  }
}

async function startCamera() {
  if (!("BarcodeDetector" in window)) {
    showToast("Camera QR scanning is not supported here. Type the pickup code instead.");
    return;
  }
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
    const video = document.getElementById("scanVideo");
    video.srcObject = scanStream;
    video.hidden = false;
    await video.play();
    const detector = new BarcodeDetector({ formats: ["qr_code"] });
    const scanFrame = async () => {
      if (!scanStream || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      try {
        const codes = await detector.detect(video);
        if (codes[0]?.rawValue) {
          stopCamera();
          await submitPickupCode(codes[0].rawValue);
          return;
        }
      } catch (error) {
        console.error("Camera frame scan failed.", error);
        stopCamera();
        showToast("Could not read the camera. Enter the pickup code instead.");
        return;
      }
      scanTimer = window.setTimeout(scanFrame, 250);
    };
    scanFrame();
  } catch (error) {
    console.error("Camera permission or startup failed.", error);
    showToast("Camera unavailable. Allow camera access or type the pickup code.");
  }
}

function stopCamera() {
  if (scanTimer) clearTimeout(scanTimer);
  scanTimer = null;
  if (scanStream) scanStream.getTracks().forEach((track) => track.stop());
  scanStream = null;
  const video = document.getElementById("scanVideo");
  if (video) {
    video.pause();
    video.srcObject = null;
    video.hidden = true;
  }
}

document.getElementById("sellerLoginBtn").addEventListener("click", async () => {
  errorOutput.textContent = "";
  const email = document.getElementById("sellerEmail").value.trim();
  const password = document.getElementById("sellerPassword").value;
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    console.error("Seller login failed.", error);
    errorOutput.textContent = error.message;
  }
});
document.getElementById("adminLogoutBtn").addEventListener("click", async () => {
  await updatePresence(false);
  stopSellerSession();
  await signOut(auth);
});
document.getElementById("scanOpenBtn").addEventListener("click", () => {
  document.getElementById("scanPanel").hidden = false;
  document.getElementById("billPanel").hidden = true;
});
document.getElementById("billOpenBtn").addEventListener("click", () => {
  document.getElementById("billPanel").hidden = false;
  document.getElementById("scanPanel").hidden = true;
});
document.getElementById("scanCloseBtn").addEventListener("click", () => {
  document.getElementById("scanPanel").hidden = true;
  stopCamera();
});
document.getElementById("billCloseBtn").addEventListener("click", () => {
  document.getElementById("billPanel").hidden = true;
});
document.getElementById("cameraStartBtn").addEventListener("click", startCamera);
document.getElementById("submitPickupCode").addEventListener("click", () => {
  submitPickupCode(document.getElementById("pickupCode").value);
});
document.getElementById("pickupCode").addEventListener("keydown", (event) => {
  if (event.key === "Enter") submitPickupCode(event.currentTarget.value);
});
document.getElementById("submitBillBtn").addEventListener("click", submitBill);

window.addEventListener("offline", () => {
  setConnectionStatus(false, "Offline — ordering is paused");
  document.getElementById("sellerOnlineDot").classList.add("sellerOffline");
});
window.addEventListener("online", () => updatePresence(true));
window.addEventListener("beforeunload", () => {
  if (auth.currentUser && navigator.onLine) setSellerPresence({ online: false });
  stopCamera();
});
document.addEventListener("visibilitychange", () => {
  if (!auth.currentUser) return;
  updatePresence(document.visibilityState === "visible" && navigator.onLine);
});

onAuthStateChanged(auth, async (user) => {
  stopSellerSession();
  if (!user) {
    loginScreen.style.display = "flex";
    dashboard.style.display = "none";
    return;
  }
  try {
    const token = await user.getIdTokenResult(true);
    if (token.claims.role !== "seller" || typeof token.claims.shopId !== "string") {
      await signOut(auth);
      errorOutput.textContent = "Access denied. This screen requires a seller role and shop assignment.";
      loginScreen.style.display = "flex";
      dashboard.style.display = "none";
      return;
    }
    startSellerSession(user, token.claims);
  } catch (error) {
    console.error("Seller authorization check failed.", error);
    await signOut(auth);
    errorOutput.textContent = "Could not verify seller access. Refresh your ID token and try again.";
  }
});

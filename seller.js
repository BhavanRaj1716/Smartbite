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
    "SmartBite can't connect right now. Reload this page or ask for help starting the shop app.";
  throw error;
}

const markOrderReady = httpsCallable(functions, "markOrderReady");
const collectOrder = httpsCallable(functions, "collectOrder");
const createWalkInBill = httpsCallable(functions, "createWalkInBill");
const setSellerPresence = httpsCallable(functions, "setSellerPresence");
const updateItemStock = httpsCallable(functions, "updateItemStock");

let shopId = "";
let shopItems = [];
let ordersUnsubscribe = null;
let itemsUnsubscribe = null;
let shopUnsubscribe = null;
let heartbeatTimer = null;
let scanStream = null;
let scanTimer = null;
let isCollecting = false;
let isSellerOnline = false;
let firstSnapshot = true;
const stockDrafts = new Map();
const billDrafts = new Map();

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

function friendlyAuthError(error) {
  const code = error?.code || "";
  if (["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found"].includes(code)) {
    return "Wrong email or password. Check both and try again.";
  }
  if (code === "auth/invalid-email") {
    return "Enter a valid email address and try again.";
  }
  if (code === "auth/too-many-requests") {
    return "Too many sign-in tries. Wait a few minutes and try again.";
  }
  if (code === "auth/network-request-failed") {
    return "No connection right now. Check your internet and try again.";
  }
  return "Could not sign in. Check your email and password, then try again.";
}

function friendlyActionError(error, fallback) {
  const code = error?.code || "";
  if (code === "functions/unavailable" || code === "functions/deadline-exceeded") {
    return "No connection right now. Wait a moment and try again.";
  }
  if (code === "functions/unauthenticated") {
    return "You were signed out. Sign in again to continue.";
  }
  if (code === "functions/permission-denied") {
    return "This account can't do that for this shop. Sign in with the right seller account.";
  }
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  if (message && !/firebase|firestore|emulator|internal|stack|functions\//i.test(message)) {
    return message;
  }
  return fallback;
}

function setConnectionStatus(online, message) {
  isSellerOnline = online;
  document.getElementById("sellerConnectionStatus").textContent = message;
  document.getElementById("sellerOnlineDot").classList.toggle("sellerOffline", !online);
  document.querySelectorAll(".sellerAction, .stockSaveBtn").forEach((button) => {
    if (button.classList.contains("stockSaveBtn")) {
      button.disabled = !online || button.dataset.hasDraft !== "true";
    } else if (button.id !== "scanOpenBtn" && button.id !== "billOpenBtn" && button.id !== "scanNextBtn") {
      button.disabled = !online;
    }
  });
}

async function updatePresence(online) {
  if (!auth.currentUser || !navigator.onLine) {
    setConnectionStatus(false, "Offline · ordering paused");
    return;
  }
  try {
    await setSellerPresence({ online });
    setConnectionStatus(online, online ? "Open · taking orders" : "Closed · ordering paused");
  } catch (error) {
    console.error("Could not update shop status.", error);
    setConnectionStatus(false, "Couldn't go online · check connection and try again");
  }
}

function startSellerSession(user, claims) {
  shopId = claims.shopId;
  document.getElementById("adminUserEmail").textContent = user.email || "Seller";
  loginScreen.style.display = "none";
  dashboard.style.display = "block";
  setConnectionStatus(false, "Connecting…");
  if (shopUnsubscribe) shopUnsubscribe();
  shopUnsubscribe = onSnapshot(doc(db, "shops", shopId), (snapshot) => {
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
  if (shopUnsubscribe) shopUnsubscribe();
  ordersUnsubscribe = null;
  itemsUnsubscribe = null;
  shopUnsubscribe = null;
  shopId = "";
  shopItems = [];
  stockDrafts.clear();
  billDrafts.clear();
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

const ACTIVE_ORDER_STATUSES = ["Awaiting Payment", "Confirmed", "Ready", "Refund Pending"];

function startOrdersListener() {
  if (ordersUnsubscribe) ordersUnsubscribe();
  const ownShopOrders = query(
    collection(db, "orders"),
    where("shopId", "==", shopId),
    where("status", "in", ACTIVE_ORDER_STATUSES),
  );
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
    orderContainer.textContent = "Couldn't load orders. Check your connection and reload the page.";
  });
}

function renderOrders(orders) {
  orderContainer.replaceChildren();
  const active = orders
    .filter((order) => !["Collected", "Cancelled", "Rejected"].includes(order.status))
    .sort((a, b) => (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0));
  if (!active.length) {
    orderContainer.innerHTML = '<p class="emptyMsg">No orders waiting right now.</p>';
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
    status.textContent = order.status === "Awaiting Payment" ? "Waiting for payment" : order.status;
    meta.append(total, status);
    info.append(heading, items, meta);
    card.append(info);
    if (order.status === "Confirmed" && order.paymentStatus === "SUCCESS") {
      const ready = document.createElement("button");
      ready.type = "button";
      ready.className = "btnReady sellerReadyBtn";
      ready.textContent = "Mark Ready";
      ready.addEventListener("click", async () => {
        ready.disabled = true;
        try {
          await markOrderReady({ orderId: order.id });
          showToast(`Order #${order.shortToken || order.id.slice(0, 6)} is Ready for pickup.`);
        } catch (error) {
          console.error("Could not mark order ready.", error);
          showToast(friendlyActionError(error, "Couldn't mark this order Ready. Try again."));
          ready.disabled = false;
        }
      });
      card.append(ready);
    } else if (order.status === "Ready") {
      const ready = document.createElement("span");
      ready.className = "statusReady";
      ready.textContent = "Ready · tap Scan to collect";
      card.append(ready);
    }
    orderContainer.append(card);
  });
}

function startItemsListener() {
  if (itemsUnsubscribe) itemsUnsubscribe();
  const shopMenu = query(collection(db, "items"), where("shopId", "==", shopId));
  itemsUnsubscribe = onSnapshot(shopMenu, (snapshot) => {
    shopItems = snapshot.docs
      .map((entry) => ({ id: entry.id, ...entry.data() }))
      .filter((item) => item.active !== false)
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    renderStockList();
    renderBillItems();
  }, (error) => {
    console.error("Shop menu failed.", error);
    document.getElementById("stockList").textContent = "Couldn't load stock. Check your connection and reload.";
    document.getElementById("billItems").textContent = "Couldn't load your menu. Check your connection and reload.";
  });
}

function renderStockList() {
  const list = document.getElementById("stockList");
  list.replaceChildren();
  if (!shopItems.length) {
    list.innerHTML = '<p class="emptyMsg">No items listed for this shop.</p>';
    return;
  }
  shopItems.forEach((item) => {
    const stock = Number.isSafeInteger(item.stock) ? item.stock : 0;
    const reserved = Number.isSafeInteger(item.reserved) ? item.reserved : 0;
    const available = Math.max(0, stock - reserved);
    const card = document.createElement("article");
    card.className = "stockCard";

    const top = document.createElement("div");
    top.className = "stockTop";
    const name = document.createElement("strong");
    name.textContent = item.name;
    const badge = document.createElement("span");
    badge.className = `inventoryStatus ${available === 0 ? "red" : available <= 3 ? "amber" : "green"}`;
    badge.textContent = available === 0 ? "Sold out" : `${available} ready to sell`;
    top.append(name, badge);

    const meta = document.createElement("p");
    meta.className = "stockMeta";
    meta.textContent = reserved > 0
      ? `Total: ${stock} · Held in checkout: ${reserved}`
      : `Total in stock: ${stock}`;

    const controls = document.createElement("div");
    controls.className = "stockControls";

    const currentDraft = stockDrafts.has(item.id) ? stockDrafts.get(item.id) : "0";
    const parsedDraft = (text) => {
      const trimmed = String(text ?? "").trim();
      if (!/^-?\d+$/.test(trimmed)) return null;
      const value = Number(trimmed);
      return Number.isSafeInteger(value) ? value : null;
    };

    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "stockStepBtn";
    minus.textContent = "−";
    minus.setAttribute("aria-label", `Remove 1 from ${item.name}`);

    const input = document.createElement("input");
    input.type = "number";
    input.step = "1";
    input.min = String(Math.min(0, reserved - stock));
    input.max = "10000";
    input.value = currentDraft;
    input.className = "stockQtyInput";
    input.setAttribute("aria-label", `Add or remove ${item.name} stock`);

    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "stockStepBtn";
    plus.textContent = "+";
    plus.setAttribute("aria-label", `Add 1 to ${item.name}`);

    const save = document.createElement("button");
    save.type = "button";
    save.className = "stockSaveBtn";
    save.textContent = "Save";

    const draftNote = document.createElement("p");
    draftNote.className = "stockDraftNote";

    const updateDraftPreview = (text) => {
      const delta = parsedDraft(text);
      if (delta === null || delta === 0) {
        draftNote.textContent = "";
        draftNote.hidden = true;
        save.dataset.hasDraft = "false";
        save.disabled = true;
        return;
      }
      const nextStock = stock + delta;
      draftNote.hidden = false;
      save.dataset.hasDraft = "true";
      if (nextStock < 0) {
        draftNote.textContent = `Only ${stock} in stock right now. Enter a smaller number to remove.`;
      } else if (nextStock < reserved) {
        draftNote.textContent = `${reserved} ${reserved === 1 ? "is" : "are"} held right now. Keep at least ${reserved} in stock.`;
      } else {
        const action = delta > 0 ? `Add ${delta}` : `Remove ${Math.abs(delta)}`;
        draftNote.textContent = `${action} → new total ${nextStock}`;
      }
      save.disabled = !isSellerOnline;
    };

    const syncDraft = (nextText, updateInput = true) => {
      if (nextText === "0" || nextText === "") stockDrafts.delete(item.id);
      else stockDrafts.set(item.id, nextText);
      if (updateInput) input.value = nextText;
      updateDraftPreview(nextText);
    };

    updateDraftPreview(currentDraft);

    minus.addEventListener("click", () => {
      const current = parsedDraft(input.value) ?? 0;
      const next = Math.max(Math.min(0, reserved - stock), current - 1);
      syncDraft(String(next));
    });
    plus.addEventListener("click", () => {
      const current = parsedDraft(input.value) ?? 0;
      const next = Math.min(10000 - stock, current + 1);
      syncDraft(String(next));
    });
    input.addEventListener("input", () => {
      syncDraft(input.value, false);
    });
    save.addEventListener("click", async () => {
      const delta = parsedDraft(input.value);
      if (delta === null || delta === 0 || Math.abs(delta) > 10000) {
        showToast("Tap + or − (or enter a whole number, not 0) and tap Save.");
        input.focus();
        return;
      }
      if (stock + delta < 0) {
        showToast(`Only ${stock} in stock right now. Enter a smaller number to remove.`);
        input.focus();
        return;
      }
      if (stock + delta < reserved) {
        showToast(`${reserved} ${reserved === 1 ? "is" : "are"} held by customers paying right now. Keep at least ${reserved} in stock.`);
        input.focus();
        return;
      }
      save.disabled = true;
      save.textContent = "Saving…";
      try {
        const result = await updateItemStock({ itemId: item.id, delta });
        stockDrafts.delete(item.id);
        const verb = delta > 0 ? `Added ${delta} to` : `Removed ${Math.abs(delta)} from`;
        showToast(`${verb} ${item.name}. Now ${result.data.stock} total.`);
      } catch (error) {
        console.error("Stock update failed.", error);
        showToast(friendlyActionError(error, "Couldn't update stock. Check your connection and try again."));
      } finally {
        save.textContent = "Save";
        updateDraftPreview(input.value);
      }
    });

    controls.append(minus, input, plus, save);
    card.append(top, meta, controls, draftNote);
    list.append(card);
  });
}

function renderBillItems() {
  const list = document.getElementById("billItems");
  list.replaceChildren();
  shopItems.forEach((item) => {
    const available = Math.max(0, (item.stock || 0) - (item.reserved || 0));
    const savedQty = billDrafts.get(item.id) || 0;
    const clampedQty = Math.min(savedQty, available);
    if (clampedQty > 0) billDrafts.set(item.id, clampedQty);
    else billDrafts.delete(item.id);

    const row = document.createElement("label");
    row.className = "billItem";
    const name = document.createElement("span");
    name.textContent = `${item.name} · ₹${(item.pricePaise / 100).toFixed(2)} · ${available} left`;
    const input = document.createElement("input");
    input.type = "number";
    input.min = "0";
    input.max = String(available);
    input.value = String(clampedQty);
    input.disabled = available === 0;
    input.dataset.itemId = item.id;
    input.setAttribute("aria-label", `${item.name} bill quantity`);
    input.addEventListener("input", () => {
      const qty = Math.max(0, Math.min(available, Math.floor(Number(input.value) || 0)));
      if (qty > 0) billDrafts.set(item.id, qty);
      else billDrafts.delete(item.id);
      updateBillTotal();
    });
    row.append(name, input);
    list.append(row);
  });
  updateBillTotal();
}

function updateBillTotal() {
  const totalPaise = shopItems.reduce(
    (total, item) => total + item.pricePaise * (billDrafts.get(item.id) || 0),
    0,
  );
  document.getElementById("billTotal").textContent = `Total: ₹${(totalPaise / 100).toFixed(2)}`;
}

async function submitBill() {
  const items = shopItems
    .map((item) => ({ itemId: item.id, quantity: billDrafts.get(item.id) || 0 }))
    .filter((item) => item.quantity > 0);
  if (!items.length) return showToast("Add at least one item before saving the bill.");
  const button = document.getElementById("submitBillBtn");
  button.disabled = true;
  try {
    const result = await createWalkInBill({
      items,
      paymentMethod: document.getElementById("billPaymentMethod").value,
    });
    showToast(`Bill saved · ₹${(result.data.totalPaise / 100).toFixed(2)}. Stock updated.`);
    billDrafts.clear();
    renderBillItems();
  } catch (error) {
    console.error("Walk-in bill failed.", error);
    showToast(friendlyActionError(error, "Couldn't save this bill. Check stock and try again."));
  } finally {
    button.disabled = !isSellerOnline;
  }
}

function setScanHint(message) {
  const hint = document.getElementById("scanCameraHint");
  hint.textContent = message;
  hint.hidden = !message;
}

function clearScanResult() {
  const result = document.getElementById("scanResult");
  result.hidden = true;
  result.classList.remove("scanResultOk", "scanResultError");
  document.getElementById("scanResultTitle").textContent = "";
  document.getElementById("scanResultDetail").textContent = "";
}

function showScanResult(ok, title, detail) {
  const result = document.getElementById("scanResult");
  result.hidden = false;
  result.classList.toggle("scanResultOk", ok);
  result.classList.toggle("scanResultError", !ok);
  document.getElementById("scanResultTitle").textContent = title;
  document.getElementById("scanResultDetail").textContent = detail;
}

async function submitPickup({ pickupQrToken, pickupCode }) {
  if (isCollecting) return;
  if (!pickupQrToken && !pickupCode) {
    showScanResult(false, "Enter a code", "Scan the QR code or enter the 6 digits under it.");
    return;
  }
  if (!pickupQrToken && !/^\d{6}$/.test(pickupCode)) {
    showScanResult(false, "Check the code", "Enter all 6 digits shown under the customer's QR code.");
    document.getElementById("pickupCode").focus();
    return;
  }
  isCollecting = true;
  const button = document.getElementById("submitPickupCode");
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    const response = await collectOrder(
      pickupQrToken ? { pickupQrToken } : { pickupCode },
    );
    const data = response.data || {};
    const label = data.shortToken ? `Order #${data.shortToken}` : "Order";
    const itemsText = Array.isArray(data.items) && data.items.length
      ? data.items.map((item) => `${item.quantity}× ${item.name}`).join(", ")
      : "";
    const detailParts = [data.name || "Customer", itemsText].filter(Boolean);
    document.getElementById("pickupCode").value = "";
    stopCamera();
    setScanHint("");
    showScanResult(true, `${label} collected`, detailParts.join(" · ") || "Hand the order to the customer.");
    showToast(`${label} collected.`);
  } catch (error) {
    console.error("Pickup rejected.", error);
    stopCamera();
    showScanResult(
      false,
      "Order not collected",
      friendlyActionError(error, "Couldn't check this code. Try again or ask the customer to refresh."),
    );
  } finally {
    isCollecting = false;
    button.disabled = !isSellerOnline;
    button.textContent = "Collect order";
  }
}

async function createQrDetector() {
  if ("BarcodeDetector" in window) {
    try {
      const supported = typeof window.BarcodeDetector.getSupportedFormats === "function"
        ? await window.BarcodeDetector.getSupportedFormats()
        : ["qr_code"];
      if (supported.includes("qr_code")) {
        const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
        return async (video) => {
          const codes = await detector.detect(video);
          return codes[0]?.rawValue || "";
        };
      }
    } catch (error) {
      console.warn("Falling back to jsQR scanner.", error);
    }
  }
  if (typeof window.jsQR === "function") {
    const canvas = document.getElementById("scanCanvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    return async (video) => {
      const width = video.videoWidth;
      const height = video.videoHeight;
      if (!width || !height || !context) return "";
      const scale = Math.min(1, 640 / width);
      canvas.width = Math.max(1, Math.floor(width * scale));
      canvas.height = Math.max(1, Math.floor(height * scale));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const frame = context.getImageData(0, 0, canvas.width, canvas.height);
      const result = window.jsQR(frame.data, frame.width, frame.height, { inversionAttempts: "dontInvert" });
      return result?.data || "";
    };
  }
  return null;
}

async function startCamera() {
  stopCamera();
  clearScanResult();
  if (!navigator.mediaDevices?.getUserMedia) {
    setScanHint("Camera isn't available here. Enter the 6-digit code below instead.");
    document.getElementById("pickupCode").focus();
    return;
  }
  const detectQr = await createQrDetector();
  if (!detectQr) {
    setScanHint("Camera scanning isn't ready. Enter the 6-digit code below instead.");
    document.getElementById("pickupCode").focus();
    return;
  }
  setScanHint("Starting camera…");
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
    });
    const video = document.getElementById("scanVideo");
    video.srcObject = scanStream;
    video.hidden = false;
    await video.play();
    setScanHint("Point the camera at the customer's QR code.");
    const scanFrame = async () => {
      if (!scanStream || isCollecting) return;
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        try {
          const rawValue = await detectQr(video);
          if (rawValue) {
            stopCamera();
            await submitPickup({ pickupQrToken: rawValue });
            return;
          }
        } catch (error) {
          console.error("Camera frame scan failed.", error);
          stopCamera();
          setScanHint("Couldn't read the camera. Enter the 6-digit code below instead.");
          return;
        }
      }
      scanTimer = window.setTimeout(scanFrame, 250);
    };
    scanFrame();
  } catch (error) {
    console.error("Camera permission or startup failed.", error);
    stopCamera();
    if (error?.name === "NotAllowedError") {
      setScanHint("Camera is blocked. Allow camera access in browser settings, or enter the 6-digit code below.");
    } else if (error?.name === "NotFoundError") {
      setScanHint("No camera found. Enter the 6-digit code below instead.");
    } else {
      setScanHint("Camera couldn't start. Try again or enter the 6-digit code below.");
    }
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
  if (!email || !password) {
    errorOutput.textContent = "Enter your email and password to sign in.";
    return;
  }
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    console.error("Seller login failed.", error);
    errorOutput.textContent = friendlyAuthError(error);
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
  startCamera();
});
document.getElementById("billOpenBtn").addEventListener("click", () => {
  document.getElementById("billPanel").hidden = false;
  document.getElementById("scanPanel").hidden = true;
  stopCamera();
});
document.getElementById("scanNextBtn").addEventListener("click", () => {
  startCamera();
});
document.getElementById("scanDoneBtn").addEventListener("click", () => {
  document.getElementById("scanPanel").hidden = true;
  clearScanResult();
  setScanHint("");
  stopCamera();
});
document.getElementById("scanCloseBtn").addEventListener("click", () => {
  document.getElementById("scanPanel").hidden = true;
  clearScanResult();
  setScanHint("");
  stopCamera();
});
document.getElementById("billCloseBtn").addEventListener("click", () => {
  document.getElementById("billPanel").hidden = true;
});
document.getElementById("pickupCode").addEventListener("input", (event) => {
  event.currentTarget.value = event.currentTarget.value.replace(/\D/g, "").slice(0, 6);
});
document.getElementById("submitPickupCode").addEventListener("click", () => {
  submitPickup({ pickupCode: document.getElementById("pickupCode").value.trim() });
});
document.getElementById("pickupCode").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    submitPickup({ pickupCode: event.currentTarget.value.trim() });
  }
});
document.getElementById("submitBillBtn").addEventListener("click", submitBill);

window.addEventListener("offline", () => {
  setConnectionStatus(false, "Offline · ordering paused");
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
      errorOutput.textContent = token.claims.role === "admin"
        ? "This page is for shop staff. Open the Admin page instead."
        : "This account is not set up as a seller. Sign in with a seller account.";
      loginScreen.style.display = "flex";
      dashboard.style.display = "none";
      return;
    }
    startSellerSession(user, token.claims);
  } catch (error) {
    console.error("Seller authorization check failed.", error);
    await signOut(auth);
    errorOutput.textContent = "Couldn't sign you in right now. Reload the page and try again.";
  }
});

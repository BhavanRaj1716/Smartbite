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
let isCollecting = false;
let lastScanValue = "";
let lastScanAt = 0;
const DOUBLE_SCAN_MS = 2500;
let isSellerOnline = false;
let firstSnapshot = true;
const stockDrafts = new Map();
const billDrafts = new Map();

const VALID_SELLER_TABS = new Set(["orders", "scan", "bill", "stock"]);
let currentSellerTab = "orders";

const loginScreen = document.getElementById("adminLoginScreen");
const dashboard = document.getElementById("adminDashboard");
const errorOutput = document.getElementById("adminLoginError");
const orderContainer = document.getElementById("adminOrders");

function focusPickupInput() {
  if (currentSellerTab !== "scan") return;
  const input = document.getElementById("pickupCode");
  if (input && dashboard.style.display !== "none") {
    requestAnimationFrame(() => input.focus({ preventScroll: true }));
  }
}

function setSellerTab(tab, { push = true, replace = false } = {}) {
  const next = VALID_SELLER_TABS.has(tab) ? tab : "orders";
  const changed = next !== currentSellerTab;
  currentSellerTab = next;

  document.querySelectorAll("[data-seller-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.sellerPanel !== next;
  });
  document.querySelectorAll("[data-seller-tab]").forEach((button) => {
    const isActive = button.dataset.sellerTab === next;
    button.classList.toggle("is-active", isActive);
    if (isActive) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });

  if (next === "scan") {
    focusPickupInput();
  }

  if (push || replace) {
    const url = new URL(window.location.href);
    url.searchParams.set("view", next);
    if (replace) {
      window.history.replaceState({ tab: next }, "", url);
    } else if (changed || window.history.state?.tab !== next) {
      window.history.pushState({ tab: next }, "", url);
    }
  }
  if (changed) window.scrollTo({ top: 0, behavior: "auto" });
}

function resolveInitialSellerTab() {
  const requested = new URLSearchParams(window.location.search).get("view");
  return requested && VALID_SELLER_TABS.has(requested) ? requested : "orders";
}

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
  const statusRow = document.getElementById("sellerStatusRow");
  if (statusRow) statusRow.dataset.online = String(Boolean(online));
  document.querySelectorAll(".sellerAction, .stockSaveBtn").forEach((button) => {
    if (button.classList.contains("stockSaveBtn")) {
      button.disabled = !online || button.dataset.hasDraft !== "true";
    } else if (button.id !== "scanOpenBtn" && button.id !== "billOpenBtn" && button.id !== "scanNextBtn") {
      button.disabled = !online;
    }
  });
  updateBillTotal();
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
  setSellerTab(resolveInitialSellerTab(), { push: false, replace: true });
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
  currentSellerTab = "orders";
  const badge = document.getElementById("newOrdersBadge");
  if (badge) { badge.textContent = "0"; badge.hidden = true; }
  const alertBanner = document.getElementById("ordersAlertBanner");
  if (alertBanner) alertBanner.hidden = true;
  lastScanValue = "";
  lastScanAt = 0;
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
  const alertBanner = document.getElementById("ordersAlertBanner");
  if (alertBanner) {
    alertBanner.textContent = `New order from ${order.name || "customer"}.`;
    alertBanner.hidden = false;
    clearTimeout(alertBanner._timer);
    alertBanner._timer = setTimeout(() => { alertBanner.hidden = true; }, 8000);
  }
  showToast(`New order from ${order.name || "customer"}.`);
}

function startOrdersListener() {
  if (ordersUnsubscribe) ordersUnsubscribe();
  const ordersError = document.getElementById("ordersError");
  if (ordersError) ordersError.hidden = true;
  const ownShopOrders = query(collection(db, "orders"), where("shopId", "==", shopId), where("status", "in", ["Awaiting Payment", "Confirmed", "Ready", "Refund Pending"]));
  ordersUnsubscribe = onSnapshot(ownShopOrders, (snapshot) => {
    if (ordersError) ordersError.hidden = true;
    const orders = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    snapshot.docChanges().forEach((change) => {
      const data = change.doc.data();
      if (!firstSnapshot && change.type === "added" && ["Awaiting Payment", "Confirmed"].includes(data.status)) {
        notifyNewOrder(data);
      }
    });
    firstSnapshot = false;
    renderOrders(orders);
  }, (error) => {
    console.error("Seller order query failed.", error);
    if (ordersError) {
      ordersError.textContent = "Couldn't load orders. Check your connection and reload the page.";
      ordersError.hidden = false;
    }
  });
}

function buildOrderCard(order) {
  const card = document.createElement("article");
  card.className = `orderCard ${order.status === "Confirmed" ? "is-confirmed" : order.status === "Ready" ? "is-ready" : ""}`;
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
  status.className = `orderStatusTag status${order.status.replace(/\s+/g, "")}`;
  status.textContent = order.status === "Awaiting Payment" ? "Waiting for payment" : order.status;
  meta.append(total, status);
  info.append(heading, items, meta);
  card.append(info);

  if (order.status === "Confirmed" && order.paymentStatus === "SUCCESS") {
    const ready = document.createElement("button");
    ready.type = "button";
    ready.className = "btnReady sellerReadyBtn";
    ready.textContent = "Mark Ready";
    ready.disabled = !isSellerOnline;
    ready.addEventListener("click", async () => {
      ready.disabled = true;
      ready.textContent = "Updating…";
      try {
        await markOrderReady({ orderId: order.id });
        showToast(`Order #${order.shortToken || order.id.slice(0, 6)} is ready for pickup.`);
      } catch (error) {
        console.error("Could not mark order ready.", error);
        showToast(friendlyActionError(error, "Couldn't mark this order ready. Try again."));
        ready.disabled = false;
        ready.textContent = "Mark Ready";
      }
    });
    card.append(ready);
  } else if (order.status === "Ready") {
    const hint = document.createElement("span");
    hint.className = "readyHint";
    hint.textContent = "Ready · scan to hand over";
    card.append(hint);
  }
  return card;
}

function renderOrders(orders) {
  const newList = document.getElementById("ordersNewList");
  const readyList = document.getElementById("ordersReadyList");
  const active = orders
    .filter((order) => !["Collected", "Cancelled", "Rejected"].includes(order.status))
    .sort((a, b) => (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0));

  const newOrders = active.filter((order) => order.status !== "Ready");
  const readyOrders = active.filter((order) => order.status === "Ready");

  const newCountEl = document.getElementById("ordersNewCount");
  const readyCountEl = document.getElementById("ordersReadyCount");
  const badge = document.getElementById("newOrdersBadge");
  if (newCountEl) newCountEl.textContent = String(newOrders.length);
  if (readyCountEl) readyCountEl.textContent = String(readyOrders.length);
  if (badge) {
    badge.textContent = String(newOrders.length);
    badge.hidden = newOrders.length === 0;
  }

  newList.replaceChildren();
  readyList.replaceChildren();

  if (!newOrders.length) {
    newList.innerHTML = '<p class="emptyMsg">No new orders waiting right now.</p>';
  } else {
    newOrders.forEach((order) => newList.append(buildOrderCard(order)));
  }

  if (!readyOrders.length) {
    readyList.innerHTML = '<p class="emptyMsg">No orders ready for pickup yet.</p>';
  } else {
    readyOrders.forEach((order) => readyList.append(buildOrderCard(order)));
  }
}

function startItemsListener() {
  if (itemsUnsubscribe) itemsUnsubscribe();
  const stockError = document.getElementById("stockError");
  if (stockError) stockError.hidden = true;
  const shopMenu = query(collection(db, "items"), where("shopId", "==", shopId));
  itemsUnsubscribe = onSnapshot(shopMenu, (snapshot) => {
    if (stockError) stockError.hidden = true;
    shopItems = snapshot.docs
      .map((entry) => ({ id: entry.id, ...entry.data() }))
      .filter((item) => item.active !== false)
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    renderStockList();
    renderBillItems();
  }, (error) => {
    console.error("Shop menu failed.", error);
    if (stockError) {
      stockError.textContent = "Couldn't load stock. Check your connection and reload.";
      stockError.hidden = false;
    }
    document.getElementById("billItems").innerHTML = '<p class="emptyMsg">Couldn\'t load your menu. Check your connection and reload.</p>';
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

    const infoCol = document.createElement("div");
    infoCol.className = "stockInfoCol";

    const top = document.createElement("div");
    top.className = "stockTop";
    const name = document.createElement("strong");
    name.textContent = item.name;
    const badge = document.createElement("span");
    badge.className = `inventoryStatus ${available === 0 ? "red" : available <= 5 ? "amber" : "green"}`;
    badge.textContent = available === 0 ? "Out of stock" : available <= 5 ? `Only ${available} left` : `${available} available`;
    top.append(name, badge);

    const meta = document.createElement("p");
    meta.className = "stockMeta";
    meta.textContent = reserved > 0
      ? `Total: ${stock} · Held in checkout: ${reserved}`
      : `Total in stock: ${stock}`;
    infoCol.append(top, meta);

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
    card.append(infoCol, controls, draftNote);
    list.append(card);
  });
}

function renderBillItems() {
  const list = document.getElementById("billItems");
  list.replaceChildren();
  if (!shopItems.length) {
    list.innerHTML = '<p class="emptyMsg">No items listed for this shop.</p>';
    updateBillTotal();
    return;
  }
  shopItems.forEach((item) => {
    const available = Math.max(0, (item.stock || 0) - (item.reserved || 0));
    const savedQty = billDrafts.get(item.id) || 0;
    const clampedQty = Math.min(savedQty, available);
    if (clampedQty > 0) billDrafts.set(item.id, clampedQty);
    else billDrafts.delete(item.id);

    const tile = document.createElement("div");
    tile.className = `billTile ${clampedQty > 0 ? "has-qty" : ""} ${available === 0 ? "is-out" : ""}`;

    const tapArea = document.createElement("button");
    tapArea.type = "button";
    tapArea.className = "billTileTap";
    tapArea.disabled = available === 0;
    tapArea.setAttribute("aria-label", available ? `Add one ${item.name}` : `${item.name} is out of stock`);
    const name = document.createElement("span");
    name.className = "billTileName";
    name.textContent = item.name;
    const price = document.createElement("span");
    price.className = "billTilePrice";
    price.textContent = `₹${(item.pricePaise / 100).toFixed(item.pricePaise % 100 ? 2 : 0)}`;
    const stockNote = document.createElement("span");
    stockNote.className = "billTileStock";
    stockNote.textContent = available === 0 ? "Out of stock" : available <= 5 ? `Only ${available} left` : `${available} available`;
    tapArea.append(name, price, stockNote);
    tapArea.addEventListener("click", () => {
      const current = billDrafts.get(item.id) || 0;
      if (current < available) {
        billDrafts.set(item.id, current + 1);
        renderBillItems();
      } else {
        showToast("Not enough left to add another.");
      }
    });

    const controls = document.createElement("div");
    controls.className = "billTileControls";
    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "billStepBtn";
    minus.textContent = "−";
    minus.disabled = clampedQty <= 0;
    minus.setAttribute("aria-label", `Remove one ${item.name}`);
    minus.addEventListener("click", () => {
      const next = Math.max(0, (billDrafts.get(item.id) || 0) - 1);
      if (next > 0) billDrafts.set(item.id, next);
      else billDrafts.delete(item.id);
      renderBillItems();
    });
    const qty = document.createElement("span");
    qty.className = "billQtyReadout";
    qty.textContent = String(clampedQty);
    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "billStepBtn";
    plus.textContent = "+";
    plus.disabled = available === 0 || clampedQty >= available;
    plus.setAttribute("aria-label", `Add one more ${item.name}`);
    plus.addEventListener("click", () => {
      const next = Math.min(available, (billDrafts.get(item.id) || 0) + 1);
      if (next > 0) billDrafts.set(item.id, next);
      renderBillItems();
    });
    controls.append(minus, qty, plus);
    tile.append(tapArea, controls);
    list.append(tile);
  });
  updateBillTotal();
}

function updateBillTotal() {
  const selected = shopItems.filter((item) => (billDrafts.get(item.id) || 0) > 0);
  const totalPaise = selected.reduce(
    (total, item) => total + item.pricePaise * (billDrafts.get(item.id) || 0),
    0,
  );
  document.getElementById("billTotal").textContent = `Total: ₹${(totalPaise / 100).toFixed(2)}`;
  const selectedList = document.getElementById("billSelectedList");
  if (selectedList) {
    selectedList.replaceChildren();
    if (!selected.length) {
      selectedList.innerHTML = '<p class="billEmptyLine">Tap an item to add it to this bill.</p>';
    } else {
      selected.forEach((item) => {
        const qty = billDrafts.get(item.id) || 0;
        const row = document.createElement("div");
        row.className = "billSelectedRow";
        const left = document.createElement("span");
        left.textContent = `${qty}× ${item.name}`;
        const right = document.createElement("strong");
        right.textContent = `₹${((item.pricePaise * qty) / 100).toFixed(2)}`;
        row.append(left, right);
        selectedList.append(row);
      });
    }
  }
  const billBtn = document.getElementById("submitBillBtn");
  if (billBtn) {
    billBtn.textContent = totalPaise > 0 ? `Bill ₹${(totalPaise / 100).toFixed(2)}` : "Bill";
    billBtn.disabled = !isSellerOnline || !selected.length;
  }
  const clearBtn = document.getElementById("clearBillBtn");
  if (clearBtn) clearBtn.hidden = !selected.length;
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
    updateBillTotal();
  }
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

function parseScannerValue(raw) {
  const cleaned = String(raw ?? "").replace(/[\r\n]+/g, "").trim();
  if (!cleaned) return null;
  if (/^\d{6}$/.test(cleaned)) return { key: cleaned, payload: { pickupCode: cleaned } };
  return { key: cleaned, payload: { pickupQrToken: cleaned } };
}

async function submitScannerInput(rawValue) {
  const input = document.getElementById("pickupCode");
  const parsed = parseScannerValue(rawValue);
  if (!parsed) {
    showScanResult(false, "Nothing scanned", "Scan a QR code or type a 6-digit pickup code, then press Enter.");
    if (input) input.value = "";
    focusPickupInput();
    return;
  }

  const now = Date.now();
  if (isCollecting || (parsed.key === lastScanValue && now - lastScanAt < DOUBLE_SCAN_MS)) {
    if (input) input.value = "";
    focusPickupInput();
    return;
  }

  if (!isSellerOnline) {
    showScanResult(false, "Shop is offline", "Reconnect to the internet and try scanning again.");
    if (input) input.value = "";
    focusPickupInput();
    return;
  }

  isCollecting = true;
  lastScanValue = parsed.key;
  lastScanAt = now;
  const button = document.getElementById("submitPickupCode");
  button.disabled = true;
  button.textContent = "Checking…";
  if (input) input.value = "";

  try {
    const response = await collectOrder(parsed.payload);
    const data = response.data || {};
    const label = data.shortToken ? `Order #${data.shortToken}` : "Order";
    const itemsText = Array.isArray(data.items) && data.items.length
      ? data.items.map((item) => `${item.quantity}× ${item.name}`).join(", ")
      : "";
    const detailParts = [data.name || "Customer", itemsText].filter(Boolean);
    showScanResult(true, `${label} handed over`, detailParts.join(" · ") || "Hand the order to the customer.");
    showToast(`${label} collected.`);
  } catch (error) {
    console.error("Pickup rejected.", error);
    showScanResult(
      false,
      "Order not found or not ready",
      friendlyActionError(error, "Couldn't verify this code. Check the code or ask the customer to refresh."),
    );
  } finally {
    isCollecting = false;
    button.disabled = !isSellerOnline;
    button.textContent = "Hand over order";
    if (input) input.value = "";
    focusPickupInput();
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
document.getElementById("ordersTabBtn").addEventListener("click", () => {
  setSellerTab("orders", { push: true });
});
document.getElementById("scanOpenBtn").addEventListener("click", () => {
  setSellerTab("scan", { push: true });
});
document.getElementById("billOpenBtn").addEventListener("click", () => {
  setSellerTab("bill", { push: true });
});
document.getElementById("stockTabBtn").addEventListener("click", () => {
  setSellerTab("stock", { push: true });
});
document.querySelectorAll("[data-jump-tab]").forEach((button) => {
  button.addEventListener("click", () => {
    setSellerTab(button.dataset.jumpTab, { push: true });
  });
});
document.getElementById("scanNextBtn").addEventListener("click", () => {
  clearScanResult();
  lastScanValue = "";
  lastScanAt = 0;
  focusPickupInput();
});
document.getElementById("scanDoneBtn").addEventListener("click", () => {
  clearScanResult();
  setSellerTab("orders", { push: true });
});
document.getElementById("scanCloseBtn").addEventListener("click", () => {
  clearScanResult();
  setSellerTab("orders", { push: true });
});
document.getElementById("billCloseBtn").addEventListener("click", () => {
  setSellerTab("orders", { push: true });
});
document.getElementById("clearBillBtn")?.addEventListener("click", () => {
  billDrafts.clear();
  renderBillItems();
});
window.addEventListener("popstate", (event) => {
  const fromState = event.state?.tab;
  const fromUrl = new URLSearchParams(window.location.search).get("view");
  const next = VALID_SELLER_TABS.has(fromState) ? fromState : (VALID_SELLER_TABS.has(fromUrl) ? fromUrl : "orders");
  setSellerTab(next, { push: false });
});
document.getElementById("submitPickupCode").addEventListener("click", () => {
  submitScannerInput(document.getElementById("pickupCode").value);
});
document.getElementById("pickupCode").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    submitScannerInput(event.currentTarget.value);
  }
});
document.getElementById("scanCard")?.addEventListener("click", (event) => {
  if (event.target.closest("button, a, select, input")) return;
  focusPickupInput();
});
document.getElementById("pickupCode").addEventListener("blur", () => {
  if (currentSellerTab !== "scan") return;
  window.setTimeout(() => {
    const active = document.activeElement;
    if (currentSellerTab === "scan" && document.visibilityState === "visible"
      && (!active || active === document.body)) {
      focusPickupInput();
    }
  }, 120);
});
document.getElementById("submitBillBtn").addEventListener("click", submitBill);

window.addEventListener("offline", () => {
  setConnectionStatus(false, "Offline · ordering paused");
  document.getElementById("sellerOnlineDot").classList.add("sellerOffline");
});
window.addEventListener("online", () => updatePresence(true));
window.addEventListener("focus", () => {
  if (currentSellerTab === "scan") focusPickupInput();
});
window.addEventListener("beforeunload", () => {
  if (auth.currentUser && navigator.onLine) setSellerPresence({ online: false });
});
document.addEventListener("visibilitychange", () => {
  if (!auth.currentUser) return;
  updatePresence(document.visibilityState === "visible" && navigator.onLine);
  if (document.visibilityState === "visible" && currentSellerTab === "scan") {
    focusPickupInput();
  }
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

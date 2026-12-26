import { assertEmulatorsReady, auth, db, functions } from "./firebase-client.js";
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInAnonymously,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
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
  console.error("SmartBite is blocked because its local Firebase emulators are unavailable.", error);
  document.getElementById("emulatorGate").textContent =
    "SmartBite is blocked. Start Auth, Firestore, and Functions with project demo-smartbite, then reload.";
  throw error;
}

const createCashfreeOrder = httpsCallable(functions, "createCashfreeOrder");
const getPrivateOrder = httpsCallable(functions, "getPrivateOrder");
const verifyCashfreePayment = httpsCallable(functions, "verifyCashfreePayment");
const resumeOrderPayment = httpsCallable(functions, "resumeOrderPayment");
const cancelCustomerOrder = httpsCallable(functions, "cancelCustomerOrder");
const imageByItem = {
  "Sample Drop Burger": "https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=800&q=80",
  "Sample Fries": "https://images.unsplash.com/photo-1573080496219-bb080dd4f877?w=800&q=80",
  "Sample Grill Sandwich": "https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=800&q=80",
  "Sample Tea": "https://images.unsplash.com/photo-1544787219-7f47ccb76574?w=800&q=80",
};

let cart = [];
let menuItems = [];
let pickupSlots = [];
let ordersUnsubscribe = null;
let shopUnsubscribers = [];
let presenceUnsubscribe = null;
let sellerOnline = false;
let selectedShopId = "";
let checkoutKey = "";
let receiptShownFor = new Set();
let pickupSlotsTimer = null;
let pendingPollTimer = null;
let customerOrders = [];
let initialOrdersSynced = false;
const checkingOrderIds = new Set();
const privateTokens = new Map();
const orderDetails = new Map();
const SLOT_REFRESH_MS = 30 * 1000;
const RESERVATION_WINDOW_MS = 20 * 60 * 1000;
const PENDING_POLL_MS = 8 * 1000;
const localOrdersKey = (uid) => `smartbite-private-orders:${uid}`;

function showToast(message, duration = 3500) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.style.display = "block";
  toast.style.opacity = "1";
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.style.opacity = "0";
    setTimeout(() => { toast.style.display = "none"; }, 400);
  }, duration);
}

function showAuthError(message) {
  const error = document.getElementById("authError");
  error.textContent = message;
  error.style.display = "block";
}

function showScreen(id) {
  ["splashScreen", "authScreen", "mainApp"].forEach((screenId) => {
    const element = document.getElementById(screenId);
    if (element) element.style.display = screenId === id ? (id === "authScreen" ? "flex" : "block") : "none";
  });
}

function setPrivateOrder(orderId, privateOrderToken) {
  privateTokens.set(orderId, privateOrderToken);
  const stored = JSON.parse(localStorage.getItem(localOrdersKey(auth.currentUser.uid)) || "{}");
  stored[orderId] = privateOrderToken;
  localStorage.setItem(localOrdersKey(auth.currentUser.uid), JSON.stringify(stored));
}

function loadPrivateOrders(uid) {
  try {
    const stored = JSON.parse(localStorage.getItem(localOrdersKey(uid)) || "{}");
    Object.entries(stored).forEach(([id, token]) => {
      if (typeof token === "string") privateTokens.set(id, token);
    });
  } catch (error) {
    console.error("Could not read saved private order links.", error);
    showToast("Saved private order links could not be loaded.");
  }
  const params = new URLSearchParams(window.location.search);
  const orderId = params.get("order");
  const token = params.get("token");
  if (orderId && token) setPrivateOrder(orderId, token);
}

function formatPrice(pricePaise) {
  return `₹${(pricePaise / 100).toFixed(pricePaise % 100 ? 2 : 0)}`;
}

function slugify(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function itemCategory(item) {
  const name = item.name.toLowerCase();
  if (name.includes("tea")) return "drinks";
  if (name.includes("fries")) return "snacks";
  return "main";
}

function renderMenu() {
  const grid = document.getElementById("menuGrid");
  const shop = document.getElementById("shopPicker");
  const selectedShop = shop.value;
  selectedShopId = selectedShop || menuItems[0]?.shopId || "";
  const visibleItems = menuItems.filter((item) => item.shopId === selectedShopId);
  grid.replaceChildren();

  if (!menuItems.length) {
    grid.innerHTML = '<p class="menuLoadState">Loading sample menu…</p>';
    return;
  }
  if (!visibleItems.length) {
    grid.innerHTML = '<p class="menuLoadState">No menu items are listed for this shop.</p>';
    return;
  }

  visibleItems.forEach((item, index) => {
    const card = document.createElement("article");
    const slug = slugify(item.id);
    const available = Math.max(0, item.stock - (item.reserved || 0));
    const imageWrap = document.createElement("div");
    imageWrap.className = "cardImgWrap";
    const image = document.createElement("img");
    image.src = item.imageUrl || imageByItem[item.name] || imageByItem["Sample Fries"];
    image.alt = item.name;
    image.loading = "lazy";
    imageWrap.append(image);

    const price = document.createElement("div");
    price.className = "cardPrice";
    price.textContent = formatPrice(item.pricePaise);

    const body = document.createElement("div");
    body.className = "cardBody";
    const title = document.createElement("h4");
    title.textContent = item.name;
    const description = document.createElement("p");
    description.className = "cardDesc";
    description.textContent = item.description || "Made fresh for this sample menu.";
    const footer = document.createElement("div");
    footer.className = "cardFooter";
    const availability = document.createElement("span");
    availability.className = `stockBadgeWrap ${available ? "" : "outOfStockPill"}`;
    availability.textContent = available ? `${available} available` : "Sold out";
    const add = document.createElement("button");
    add.type = "button";
    add.className = "addBtn btn";
    add.textContent = available ? "+ ADD" : "SOLD OUT";
    add.disabled = available < 1;
    add.addEventListener("click", () => addToCart(item.id));
    footer.append(availability, add);
    body.append(title, description, footer);
    card.className = `card ${index === 0 ? "featured" : ""} ${available ? "" : "outOfStock"}`;
    card.dataset.category = itemCategory(item);
    card.append(imageWrap, price, body);
    grid.append(card);
  });
  applyCategoryFilter("all");
}

function watchSelectedShopPresence() {
  if (presenceUnsubscribe) presenceUnsubscribe();
  sellerOnline = false;
  const status = document.getElementById("shopOrderStatus");
  if (!selectedShopId) {
    status.textContent = "Choose a shop to see if ordering is open.";
    renderCart();
    return;
  }
  presenceUnsubscribe = onSnapshot(doc(db, "sellerPresence", selectedShopId), (snapshot) => {
    const data = snapshot.data();
    const lastSeenAt = data?.lastSeenAt?.toMillis?.() || 0;
    sellerOnline = data?.online === true && Date.now() - lastSeenAt <= 90_000;
    status.textContent = sellerOnline ? "Open · ready for orders" : "Closed right now · try again later";
    renderPickupSlots();
    renderCart();
  }, (error) => {
    sellerOnline = false;
    status.textContent = "Couldn't check shop status · try again shortly";
    console.error("Could not read shop online status.", error);
    renderPickupSlots();
    renderCart();
  });
}

function startShopListeners() {
  const shopPicker = document.getElementById("shopPicker");
  shopUnsubscribers.push(onSnapshot(query(collection(db, "shops"), where("active", "==", true)), (snapshot) => {
    const current = shopPicker.value || selectedShopId;
    const shops = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    shopPicker.replaceChildren();
    shops.forEach((shop) => {
      const option = document.createElement("option");
      option.value = shop.id;
      option.textContent = `${shop.name}${shop.sample ? " (Sample)" : ""}`;
      shopPicker.append(option);
    });
    if (shops.some((shop) => shop.id === current)) shopPicker.value = current;
    selectedShopId = shopPicker.value;
    renderMenu();
    renderPickupSlots();
    watchSelectedShopPresence();
  }, (error) => {
    console.error("Shop list failed.", error);
    showToast("Could not load shops. Check the Firestore emulator and try again.");
  }));

  shopUnsubscribers.push(onSnapshot(query(collection(db, "items"), where("active", "==", true)), (snapshot) => {
    menuItems = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    renderMenu();
  }, (error) => {
    console.error("Menu load failed.", error);
    document.getElementById("menuGrid").innerHTML =
      '<p class="menuLoadState">The menu could not load. Check the Firestore emulator.</p>';
  }));

  shopUnsubscribers.push(onSnapshot(query(collection(db, "pickupSlots"), where("active", "==", true)), (snapshot) => {
    pickupSlots = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    renderPickupSlots();
  }, (error) => {
    console.error("Pickup slots failed.", error);
    showToast("Pickup times could not load.");
  }));
  if (pickupSlotsTimer) clearInterval(pickupSlotsTimer);
  pickupSlotsTimer = setInterval(renderPickupSlots, SLOT_REFRESH_MS);
}

function isPickupSlotOpen(slot, now) {
  if (!sellerOnline || slot.shopId !== selectedShopId || slot.active === false) return false;
  if (!Number.isSafeInteger(slot.reservedCount) || !Number.isSafeInteger(slot.orderLimit)) return false;
  if (slot.reservedCount >= slot.orderLimit) return false;
  if (slot.mode === "immediate") return true;
  if (slot.mode === "scheduled") {
    const startsAt = slot.startsAt?.toMillis?.();
    const endsAt = slot.endsAt?.toMillis?.();
    return Number.isFinite(startsAt)
      && Number.isFinite(endsAt)
      && endsAt > startsAt
      && startsAt > now
      && endsAt > now + RESERVATION_WINDOW_MS;
  }
  return false;
}

function renderPickupSlots() {
  const picker = document.getElementById("pickupSlotPicker");
  const now = Date.now();
  const current = picker.value;
  const slots = pickupSlots
    .filter((slot) => isPickupSlotOpen(slot, now))
    .sort((a, b) => {
      if (a.mode !== b.mode) return a.mode === "immediate" ? -1 : 1;
      return (a.startsAt?.toMillis?.() || 0) - (b.startsAt?.toMillis?.() || 0);
    });
  picker.replaceChildren();
  slots.forEach((slot) => {
    const option = document.createElement("option");
    option.value = slot.id;
    if (slot.mode === "immediate") {
      option.textContent = "Pick up now";
    } else {
      const time = slot.startsAt.toDate().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
      option.textContent = `Scheduled · ${time}`;
    }
    picker.append(option);
  });
  if (slots.some((slot) => slot.id === current)) picker.value = current;
  if (!slots.length) {
    const option = document.createElement("option");
    option.textContent = sellerOnline ? "No pickup times open" : "Shop is closed";
    option.value = "";
    picker.append(option);
  }
  renderCart();
}

function addToCart(itemId) {
  const item = menuItems.find((entry) => entry.id === itemId);
  if (!item || item.shopId !== selectedShopId) return;
  const available = item.stock - (item.reserved || 0);
  const cartItem = cart.find((entry) => entry.itemId === item.id);
  if ((cartItem?.quantity || 0) >= available) {
    showToast("There is not enough stock for that quantity.");
    return;
  }
  if (cartItem) cartItem.quantity += 1;
  else cart.push({ itemId: item.id, name: item.name, pricePaise: item.pricePaise, quantity: 1 });
  renderCart();
  showToast(`${item.name} added.`);
}

function changeCartQuantity(itemId, delta) {
  const entry = cart.find((item) => item.itemId === itemId);
  if (!entry) return;
  if (delta > 0) {
    const menuItem = menuItems.find((item) => item.id === itemId);
    if (!menuItem || entry.quantity >= menuItem.stock - (menuItem.reserved || 0)) {
      showToast("There is not enough stock for that quantity.");
      return;
    }
  }
  entry.quantity += delta;
  if (entry.quantity <= 0) cart = cart.filter((item) => item.itemId !== itemId);
  renderCart();
}

function activeAwaitingOrder() {
  return [...customerOrders]
    .filter((order) => order.status === "Awaiting Payment" && order.reservationHeld === true)
    .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0))[0] || null;
}

function isHoldValid(order) {
  const expiresAt = order?.expiresAt?.toMillis?.() || 0;
  return expiresAt > Date.now();
}

function paymentStatusMessage(attemptStatus) {
  if (attemptStatus === "PENDING") {
    return "Checking your payment with Cashfree. Don't pay again yet.";
  }
  if (attemptStatus === "USER_DROPPED") {
    return "Payment wasn't finished. Tap Try again while your items are held.";
  }
  if (attemptStatus === "FAILED") {
    return "Payment failed. Tap Try again to finish this order.";
  }
  if (attemptStatus === "CANCELLED") {
    return "Payment was cancelled. Tap Try again to finish this order.";
  }
  return "Waiting for payment. Tap Try again to pay for this order.";
}

function syncCartButtonState() {
  const checkout = document.getElementById("checkoutBtn");
  const awaiting = activeAwaitingOrder();
  if (awaiting && awaiting.paymentAttemptStatus === "PENDING") {
    checkout.textContent = "PAYMENT PENDING…";
    checkout.disabled = true;
    return;
  }
  if (awaiting && isHoldValid(awaiting)) {
    checkout.textContent = "TRY AGAIN";
    checkout.disabled = !navigator.onLine;
    return;
  }
  checkout.textContent = "PAY SECURELY WITH CASHFREE";
  checkout.disabled = !cart.length || !navigator.onLine || !sellerOnline
    || !document.getElementById("pickupSlotPicker").value;
}

function renderCart() {
  const list = document.getElementById("cartList");
  list.replaceChildren();
  let totalPaise = 0;
  cart.forEach((item) => {
    totalPaise += item.pricePaise * item.quantity;
    const row = document.createElement("li");
    row.className = "cartItem";
    row.innerHTML = `<span class="cartItemName"></span><span class="cartItemPrice"></span><div class="cartQty"></div>`;
    row.querySelector(".cartItemName").textContent = item.name;
    row.querySelector(".cartItemPrice").textContent = formatPrice(item.pricePaise);
    const qty = row.querySelector(".cartQty");
    const decrement = document.createElement("button");
    decrement.textContent = "−";
    decrement.addEventListener("click", () => changeCartQuantity(item.itemId, -1));
    const quantity = document.createElement("span");
    quantity.textContent = String(item.quantity);
    const increment = document.createElement("button");
    increment.textContent = "+";
    increment.addEventListener("click", () => changeCartQuantity(item.itemId, 1));
    qty.append(decrement, quantity, increment);
    list.append(row);
  });
  document.getElementById("totalPrice").textContent = formatPrice(totalPaise);
  document.getElementById("emptyCartMsg").style.display = cart.length ? "none" : "block";
  const count = cart.reduce((sum, item) => sum + item.quantity, 0);
  document.getElementById("navCartBadge").textContent = count || "";
  document.getElementById("fabBadge").textContent = count || "";
  syncCartButtonState();
}

async function openCashfreeCheckout(order) {
  if (typeof window.Cashfree !== "function") {
    throw new Error("Payment window could not load. Check your connection and tap Try again.");
  }
  const cashfree = await window.Cashfree({ mode: "sandbox" });
  let checkoutError = null;
  try {
    const result = await cashfree.checkout({
      paymentSessionId: order.paymentSessionId,
      redirectTarget: "_modal",
    });
    if (result?.error) {
      checkoutError = result.error;
    }
  } finally {
    await checkPayment(order.orderId, { silent: false });
  }
  if (checkoutError) {
    showToast("Payment wasn't finished. Tap Try again when you're ready.");
  }
}

async function retryPayment(orderId) {
  if (!navigator.onLine) {
    showToast("You are offline. Reconnect and tap Try again.");
    return;
  }
  const buttons = [
    document.getElementById("checkoutBtn"),
    document.querySelector(`[data-retry-payment="${CSS.escape(orderId)}"]`),
  ].filter(Boolean);
  buttons.forEach((button) => {
    button.disabled = true;
    button.textContent = "Checking…";
  });
  try {
    const response = await resumeOrderPayment({ orderId });
    const result = response.data || {};
    if (result.pending) {
      showToast("Your payment is still being checked. Don't pay again yet.");
      return;
    }
    if (result.status !== "Awaiting Payment") {
      showToast(result.status === "Confirmed"
        ? "Payment confirmed! Your order is now with the shop."
        : result.status === "Cancelled"
          ? "That order hold expired. You can place a new order now."
          : `Order status: ${result.status}`);
      return;
    }
    if (!result.paymentSessionId) {
      showToast("Couldn't reopen payment right now. Wait a moment and tap Try again.");
      return;
    }
    await openCashfreeCheckout({ orderId, paymentSessionId: result.paymentSessionId });
  } catch (error) {
    console.error("Payment retry failed.", error);
    showToast(error.message || "Couldn't reopen payment. Wait a moment and tap Try again.", 5000);
  } finally {
    renderCustomerOrders(customerOrders);
    syncCartButtonState();
  }
}

window.checkout = async function checkout() {
  const awaiting = activeAwaitingOrder();
  if (awaiting) {
    if (awaiting.paymentAttemptStatus === "PENDING") {
      showToast("Your payment is still being checked. Don't pay again yet.");
      return;
    }
    if (isHoldValid(awaiting)) {
      await retryPayment(awaiting.id);
      return;
    }
  }

  const btn = document.getElementById("checkoutBtn");
  const phone = document.getElementById("customerPhone").value.trim();
  const slotId = document.getElementById("pickupSlotPicker").value;
  const user = auth.currentUser;
  if (!user || !cart.length || !slotId) return;
  if (!/^\+?[1-9]\d{9,14}$/.test(phone)) {
    showToast("Enter a phone number with country code to pay.");
    document.getElementById("customerPhone").focus();
    return;
  }
  if (!navigator.onLine) {
    showToast("Ordering is paused while this device is offline.");
    return;
  }
  btn.disabled = true;
  btn.textContent = "Starting payment…";
  try {
    checkoutKey ||= crypto.randomUUID().replaceAll("-", "");
    const response = await createCashfreeOrder({
      shopId: selectedShopId,
      slotId,
      items: cart.map(({ itemId, quantity }) => ({ itemId, quantity })),
      customerPhone: phone,
      idempotencyKey: checkoutKey,
    });
    const order = response.data;
    setPrivateOrder(order.orderId, order.privateOrderToken);
    updatePrivateOrderLink(order.orderId, order.privateOrderToken);
    cart = [];
    checkoutKey = "";
    renderCart();
    if (order.pending) {
      showToast("Your payment is still being checked. Don't pay again yet.");
      return;
    }
    if (!order.paymentSessionId) {
      showToast(`Order is ${order.status}. Check your orders below.`);
      return;
    }
    await openCashfreeCheckout(order);
  } catch (error) {
    console.error("Secure checkout failed.", error);
    showToast(error.message || "Couldn't start payment. Tap Try again in a moment.", 6000);
  } finally {
    syncCartButtonState();
  }
};

function updatePrivateOrderLink(orderId, token) {
  const url = new URL(window.location.href);
  url.searchParams.set("order", orderId);
  url.searchParams.set("token", token);
  window.history.replaceState({}, "", url);
}

async function checkPayment(orderId, { silent = false } = {}) {
  if (checkingOrderIds.has(orderId) || !navigator.onLine) return null;
  checkingOrderIds.add(orderId);
  const button = document.querySelector(`[data-check-payment="${CSS.escape(orderId)}"]`);
  if (button && !silent) {
    button.disabled = true;
    button.textContent = "Checking…";
  }
  try {
    const result = await verifyCashfreePayment({ orderId });
    const data = result.data || {};
    if (!silent) {
      if (data.status === "Confirmed") {
        showToast("Payment confirmed! Your order is in the shop queue.");
      } else if (data.pending) {
        showToast("Payment is still pending. Don't pay again yet.");
      } else if (data.canRetry) {
        showToast(paymentStatusMessage(data.paymentState));
      } else if (data.status === "Cancelled") {
        showToast("Payment expired and your hold was released.");
      } else {
        showToast(`Order status: ${data.status}`);
      }
    }
    return data;
  } catch (error) {
    console.error("Payment status check failed.", error);
    if (!silent) showToast(error.message || "Could not check payment status.");
    return null;
  } finally {
    checkingOrderIds.delete(orderId);
    if (button?.isConnected) {
      button.disabled = false;
      button.textContent = "Check payment";
    }
  }
}

function syncPendingPoller() {
  const pendingOrders = customerOrders.filter(
    (order) => order.status === "Awaiting Payment" && order.paymentAttemptStatus === "PENDING",
  );
  if (!pendingOrders.length) {
    if (pendingPollTimer) clearInterval(pendingPollTimer);
    pendingPollTimer = null;
    return;
  }
  if (pendingPollTimer) return;
  pendingPollTimer = setInterval(() => {
    if (document.visibilityState !== "visible" || !navigator.onLine) return;
    customerOrders
      .filter((order) => order.status === "Awaiting Payment" && order.paymentAttemptStatus === "PENDING")
      .forEach((order) => {
        void checkPayment(order.id, { silent: true });
      });
  }, PENDING_POLL_MS);
}

async function cancelOrder(orderId) {
  if (!window.confirm("Cancel this order? If payment succeeded, it will be marked Refund Pending.")) return;
  try {
    const result = await cancelCustomerOrder({ orderId });
    showToast(result.data.status === "Refund Pending"
      ? "Cancellation recorded. Refund is pending."
      : "Cancellation request recorded.");
  } catch (error) {
    console.error("Order cancellation failed.", error);
    showToast(error.message || "Could not cancel this order.");
  }
}

function renderTracker(status) {
  const steps = ["Payment", "Confirmed", "Ready", "Collected"];
  const states = {
    "Awaiting Payment": 0,
    Confirmed: 1,
    Ready: 2,
    Collected: 3,
  };
  const current = states[status] ?? -1;
  return `<div class="order-tracker status-${slugify(status)}">${steps.map((step, index) => `
    <div class="tracker-step ${index < current ? "done" : ""} ${index === current ? "active" : ""}">
      <div class="step-icon">${index + 1}</div><div class="step-label">${step}</div>
    </div>`).join("")}</div>`;
}

function renderCustomerOrders(entries) {
  const list = document.getElementById("ordersList");
  list.replaceChildren();
  if (!entries.length) {
    list.innerHTML = '<li class="noOrders">No orders yet. Start with a Sample menu item.</li>';
    return;
  }
  const ordered = [...entries].sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
  ordered.forEach((order) => {
    const row = document.createElement("li");
    row.className = "liveOrderItem";
    const total = formatPrice(order.totalPaise || 0);
    const itemText = (order.items || []).map((item) => `${item.quantity}× ${item.name}`).join(", ");
    const canCheck = order.status === "Awaiting Payment";
    row.innerHTML = `<div class="loHeader"><div><div class="loToken">#${order.shortToken || order.id.slice(0, 6)}</div><div class="loItems"></div></div><div><div class="loTotal"></div></div></div>`;
    row.querySelector(".loItems").textContent = itemText;
    row.querySelector(".loTotal").textContent = total;
    const actions = document.createElement("div");
    actions.className = "orderActions";
    if (canCheck) {
      const attempt = order.paymentAttemptStatus || "NOT_ATTEMPTED";
      const pending = attempt === "PENDING";
      const holdOpen = isHoldValid(order);
      const hint = document.createElement("p");
      hint.className = `pendingHint ${pending ? "paymentPendingHint" : "paymentRetryHint"}`;
      hint.textContent = holdOpen
        ? paymentStatusMessage(attempt)
        : "Your hold expired. Tap Check payment to update this order.";
      actions.append(hint);
      if (holdOpen && !pending) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "retryPaymentBtn btn";
        retry.dataset.retryPayment = order.id;
        retry.textContent = "Try again";
        retry.addEventListener("click", () => retryPayment(order.id));
        actions.append(retry);
      }
      const check = document.createElement("button");
      check.type = "button";
      check.className = "btn";
      check.dataset.checkPayment = order.id;
      check.textContent = "Check payment";
      check.addEventListener("click", () => checkPayment(order.id));
      actions.append(check);
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "cancelOrderBtn";
      cancel.textContent = "Cancel";
      cancel.addEventListener("click", () => cancelOrder(order.id));
      actions.append(cancel);
    }
    if (order.status === "Refund Pending") {
      const refund = document.createElement("p");
      refund.className = "pendingHint";
      refund.textContent = "Refund pending. Contact the shop if you need help.";
      actions.append(refund);
    }
    row.insertAdjacentHTML("beforeend", renderTracker(order.status));
    row.append(actions);
    list.append(row);

    const token = privateTokens.get(order.id);
    if (token) {
      const link = document.createElement("button");
      link.className = "privateOrderLink btn";
      link.textContent = "Copy private order link";
      link.addEventListener("click", async () => {
        const url = new URL(window.location.href);
        url.searchParams.set("order", order.id);
        url.searchParams.set("token", token);
        await navigator.clipboard.writeText(url.toString());
        showToast("Private order link copied.");
      });
      row.append(link);
      if (["Confirmed", "Ready"].includes(order.status)) renderPickupQr(row, order.id, token, order.status);
    }
  });
  const active = ordered.find((order) => ["Awaiting Payment", "Confirmed", "Ready"].includes(order.status));
  if (active) {
    document.getElementById("pmLabel").textContent = "YOUR ACTIVE ORDER";
    document.getElementById("pmItems").textContent = (active.items || []).map((item) => `${item.quantity}× ${item.name}`).join(" + ");
    document.getElementById("pmTotal").textContent = formatPrice(active.totalPaise || 0);
    document.getElementById("pmToken").textContent = `#${active.shortToken || "…"}`;
    document.getElementById("pmEta").textContent = active.status;
  }
}

async function renderPickupQr(row, orderId, privateOrderToken, status) {
  const cached = orderDetails.get(orderId);
  if (cached?.pickupQrToken && cached?.pickupCode) {
    drawQr(row, cached.pickupQrToken, cached.pickupCode, status);
    return;
  }
  try {
    const result = await getPrivateOrder({ orderId, privateToken: privateOrderToken });
    orderDetails.set(orderId, result.data);
    if (result.data.pickupQrToken && row.isConnected) {
      drawQr(row, result.data.pickupQrToken, result.data.pickupCode, status);
    }
  } catch (error) {
    console.error("Private order details failed.", error);
  }
}

function drawQr(row, pickupQrToken, pickupCode, status) {
  if (!pickupQrToken || typeof window.QRCode !== "function" || row.querySelector(".pickupQr")) return;
  const container = document.createElement("div");
  container.className = "pickupQr";
  const label = document.createElement("p");
  label.textContent = status === "Ready"
    ? "Show this QR at the counter"
    : "Your order is confirmed. Show this once it's Ready.";
  const qr = document.createElement("div");
  new window.QRCode(qr, { text: pickupQrToken, width: 156, height: 156, correctLevel: window.QRCode.CorrectLevel.M });
  container.append(label, qr);
  if (typeof pickupCode === "string" && /^\d{6}$/.test(pickupCode)) {
    const codeLabel = document.createElement("p");
    codeLabel.className = "pickupCodeLabel";
    codeLabel.textContent = "Or tell the staff this code:";
    const codeValue = document.createElement("div");
    codeValue.className = "pickupCodeText";
    codeValue.textContent = `${pickupCode.slice(0, 3)} ${pickupCode.slice(3)}`;
    codeValue.setAttribute("aria-label", `6-digit pickup code ${pickupCode.split("").join(" ")}`);
    container.append(codeLabel, codeValue);
  }
  row.append(container);
}

function startOrdersListener(user) {
  if (ordersUnsubscribe) ordersUnsubscribe();
  initialOrdersSynced = false;
  const ownOrders = query(collection(db, "orders"), where("uid", "==", user.uid));
  ordersUnsubscribe = onSnapshot(ownOrders, (snapshot) => {
    customerOrders = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    renderCustomerOrders(customerOrders);
    syncCartButtonState();
    syncPendingPoller();
    if (!initialOrdersSynced) {
      initialOrdersSynced = true;
      customerOrders
        .filter((order) => order.status === "Awaiting Payment")
        .forEach((order) => {
          void checkPayment(order.id, { silent: true });
        });
    }
  }, (error) => {
    console.error("Your orders could not be loaded.", error);
    document.getElementById("ordersList").innerHTML =
      '<li class="noOrders">Your order tracker could not connect. Check the emulator connection.</li>';
  });
}

function applyCategoryFilter(category) {
  document.querySelectorAll(".catTab").forEach((button) => {
    button.classList.toggle("active", button.dataset.categoryFilter === category);
  });
  document.querySelectorAll("#menuGrid .card").forEach((card) => {
    card.style.display = category === "all" || card.dataset.category === category ? "flex" : "none";
  });
}

window.filterCategory = applyCategoryFilter;
window.changeQty = changeCartQuantity;
window.switchTab = (tab) => {
  document.getElementById("loginForm").style.display = tab === "login" ? "block" : "none";
  document.getElementById("signupForm").style.display = tab === "signup" ? "block" : "none";
  document.getElementById("tabLogin").classList.toggle("active", tab === "login");
  document.getElementById("tabSignup").classList.toggle("active", tab === "signup");
  document.getElementById("authError").style.display = "none";
};
window.logout = () => signOut(auth);

document.querySelectorAll(".catTab").forEach((button, index) => {
  const categories = ["all", "main", "snacks", "drinks", "desserts"];
  button.dataset.categoryFilter = categories[index] || "all";
  button.addEventListener("click", () => applyCategoryFilter(button.dataset.categoryFilter));
});
document.getElementById("shopPicker").addEventListener("change", () => {
  selectedShopId = document.getElementById("shopPicker").value;
  cart = [];
  renderCart();
  renderMenu();
  renderPickupSlots();
  watchSelectedShopPresence();
});
document.getElementById("pickupSlotPicker").addEventListener("change", renderCart);
window.addEventListener("offline", () => {
  sellerOnline = false;
  document.getElementById("shopOrderStatus").textContent = "Offline · ordering paused";
  document.getElementById("checkoutBtn").disabled = true;
  showToast("You are offline. Ordering is paused.");
});
window.addEventListener("online", () => {
  if (selectedShopId) watchSelectedShopPresence();
  renderCart();
  customerOrders
    .filter((order) => order.status === "Awaiting Payment")
    .forEach((order) => {
      void checkPayment(order.id, { silent: true });
    });
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !auth.currentUser || !navigator.onLine) return;
  customerOrders
    .filter((order) => order.status === "Awaiting Payment")
    .forEach((order) => {
      void checkPayment(order.id, { silent: true });
    });
});

document.getElementById("loginBtn").addEventListener("click", async () => {
  const email = document.getElementById("loginEmail").value.trim();
  const password = document.getElementById("loginPassword").value;
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    showAuthError(error.message);
  }
});
document.getElementById("signupBtn").addEventListener("click", async () => {
  const name = document.getElementById("signupName").value.trim();
  const email = document.getElementById("signupEmail").value.trim();
  const password = document.getElementById("signupPassword").value;
  try {
    const { user } = await createUserWithEmailAndPassword(auth, email, password);
    await updateProfile(user, { displayName: name });
    await sendEmailVerification(user);
    await signOut(auth);
    window.switchTab("login");
    showToast("Account created. Sign in to continue.");
  } catch (error) {
    showAuthError(error.message);
  }
});
document.getElementById("guestBtn").addEventListener("click", async () => {
  try {
    await signInAnonymously(auth);
  } catch (error) {
    showAuthError(error.message);
  }
});
document.getElementById("forgotPassword").addEventListener("click", async (event) => {
  event.preventDefault();
  const email = document.getElementById("loginEmail").value.trim();
  if (!email) return showAuthError("Enter your email address first.");
  try {
    await sendPasswordResetEmail(auth, email);
    showAuthError("Password reset email sent.");
  } catch (error) {
    showAuthError(error.message);
  }
});
document.getElementById("checkoutBtn").addEventListener("click", window.checkout);

onAuthStateChanged(auth, (user) => {
  if (!user) {
    if (ordersUnsubscribe) ordersUnsubscribe();
    ordersUnsubscribe = null;
    shopUnsubscribers.forEach((unsubscribe) => unsubscribe());
    shopUnsubscribers = [];
    if (presenceUnsubscribe) presenceUnsubscribe();
    presenceUnsubscribe = null;
    if (pickupSlotsTimer) clearInterval(pickupSlotsTimer);
    pickupSlotsTimer = null;
    if (pendingPollTimer) clearInterval(pendingPollTimer);
    pendingPollTimer = null;
    customerOrders = [];
    initialOrdersSynced = false;
    checkingOrderIds.clear();
    sellerOnline = false;
    privateTokens.clear();
    orderDetails.clear();
    cart = [];
    renderCart();
    showScreen("authScreen");
    return;
  }
  document.getElementById("navUserName").textContent = user.displayName || "Guest customer";
  document.getElementById("navUserEmail").textContent = user.email || "Anonymous account";
  loadPrivateOrders(user.uid);
  startShopListeners();
  startOrdersListener(user);
  showScreen("mainApp");
});

setTimeout(() => {
  const splash = document.getElementById("splashScreen");
  if (splash && splash.style.display !== "none") splash.style.display = "none";
}, 1200);

renderCart();

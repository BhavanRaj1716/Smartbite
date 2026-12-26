import { assertEmulatorsReady, auth, db } from "./firebase-client.js";
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import {
  collection,
  onSnapshot,
  query,
  where,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

const ACTIVE_ORDER_STATUSES = ["Awaiting Payment", "Confirmed", "Ready", "Refund Pending"];

try {
  await assertEmulatorsReady();
  document.getElementById("emulatorGate").hidden = true;
} catch (error) {
  console.error("SmartBite admin page is blocked because its local Firebase emulators are unavailable.", error);
  document.getElementById("emulatorGate").textContent =
    "SmartBite can't connect right now. Reload this page or ask for help starting the app.";
  throw error;
}

const loginScreen = document.getElementById("adminLoginScreen");
const dashboard = document.getElementById("adminDashboard");
const errorOutput = document.getElementById("adminLoginError");
const overviewError = document.getElementById("adminOverviewError");
const shopsGrid = document.getElementById("allShopsGrid");

let shops = [];
let items = [];
let presenceByShop = new Map();
let activeOrdersByShop = new Map();
let unsubscribers = [];
let presenceTimer = null;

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

function isShopOnline(shopId) {
  const presence = presenceByShop.get(shopId);
  const lastSeenAt = presence?.lastSeenAt?.toMillis?.() || 0;
  return presence?.online === true && Date.now() - lastSeenAt <= 90_000;
}

function showOverviewError(message) {
  overviewError.textContent = message;
  overviewError.hidden = !message;
}

function renderOverview() {
  const sortedShops = [...shops].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
  const itemsByShop = new Map();
  let lowCount = 0;
  let soldOutCount = 0;

  items.forEach((item) => {
    if (item.active === false) return;
    const stock = Number.isSafeInteger(item.stock) ? item.stock : 0;
    const reserved = Number.isSafeInteger(item.reserved) ? item.reserved : 0;
    const available = Math.max(0, stock - reserved);
    if (available === 0) soldOutCount += 1;
    else if (available <= 3) lowCount += 1;
    if (!itemsByShop.has(item.shopId)) itemsByShop.set(item.shopId, []);
    itemsByShop.get(item.shopId).push({ ...item, stock, reserved, available });
  });

  const openCount = sortedShops.filter((shop) => shop.active !== false && isShopOnline(shop.id)).length;
  let totalActiveOrders = 0;
  activeOrdersByShop.forEach((count) => { totalActiveOrders += count; });

  document.getElementById("summaryShops").textContent = String(sortedShops.length);
  document.getElementById("summaryOpen").textContent = String(openCount);
  document.getElementById("summaryLow").textContent = String(lowCount);
  document.getElementById("summarySoldOut").textContent = String(soldOutCount);
  document.getElementById("summaryOrders").textContent = String(totalActiveOrders);

  shopsGrid.replaceChildren();
  if (!sortedShops.length) {
    shopsGrid.innerHTML = '<p class="emptyMsg">No shops found yet.</p>';
    return;
  }

  sortedShops.forEach((shop) => {
    const online = shop.active !== false && isShopOnline(shop.id);
    const activeOrders = activeOrdersByShop.get(shop.id) || 0;
    const shopItems = (itemsByShop.get(shop.id) || [])
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));

    const card = document.createElement("article");
    card.className = "shopOverviewCard";

    const header = document.createElement("div");
    header.className = "shopOverviewHeader";

    const titleWrap = document.createElement("div");
    const title = document.createElement("h2");
    title.textContent = shop.name || shop.id;
    const ordersMeta = document.createElement("p");
    ordersMeta.className = "shopOverviewMeta";
    ordersMeta.textContent = `${activeOrders} active ${activeOrders === 1 ? "order" : "orders"}`;
    titleWrap.append(title, ordersMeta);

    const statusBadge = document.createElement("span");
    statusBadge.className = `inventoryStatus ${online ? "green" : "red"}`;
    statusBadge.textContent = shop.active === false ? "Disabled" : online ? "Open" : "Closed";
    header.append(titleWrap, statusBadge);
    card.append(header);

    if (!shopItems.length) {
      const empty = document.createElement("p");
      empty.className = "shopOverviewMeta";
      empty.textContent = "No active items listed.";
      card.append(empty);
    } else {
      const list = document.createElement("div");
      list.className = "shopStockRows";
      shopItems.forEach((item) => {
        const row = document.createElement("div");
        row.className = "shopStockRow";

        const nameCol = document.createElement("div");
        const name = document.createElement("strong");
        name.textContent = item.name;
        const counts = document.createElement("span");
        counts.className = "shopStockCounts";
        counts.textContent = item.reserved > 0
          ? `Total ${item.stock} · Held ${item.reserved}`
          : `Total ${item.stock}`;
        nameCol.append(name, counts);

        const avail = document.createElement("span");
        avail.className = `inventoryStatus ${item.available === 0 ? "red" : item.available <= 3 ? "amber" : "green"}`;
        avail.textContent = item.available === 0 ? "Sold out" : `${item.available} ready`;

        row.append(nameCol, avail);
        list.append(row);
      });
      card.append(list);
    }

    shopsGrid.append(card);
  });
}

function stopAdminSession() {
  unsubscribers.forEach((unsubscribe) => unsubscribe());
  unsubscribers = [];
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
  shops = [];
  items = [];
  presenceByShop = new Map();
  activeOrdersByShop = new Map();
  showOverviewError("");
}

function startAdminSession(user) {
  stopAdminSession();
  document.getElementById("adminUserEmail").textContent = user.email || "Admin";
  loginScreen.style.display = "none";
  dashboard.style.display = "block";

  unsubscribers.push(onSnapshot(collection(db, "shops"), (snapshot) => {
    shops = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    renderOverview();
  }, (error) => {
    console.error("Admin shops query failed.", error);
    showOverviewError("Couldn't load shops. Check your connection and reload.");
  }));

  unsubscribers.push(onSnapshot(collection(db, "items"), (snapshot) => {
    items = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    renderOverview();
  }, (error) => {
    console.error("Admin items query failed.", error);
    showOverviewError("Couldn't load live stock. Check your connection and reload.");
  }));

  unsubscribers.push(onSnapshot(collection(db, "sellerPresence"), (snapshot) => {
    const next = new Map();
    snapshot.docs.forEach((entry) => next.set(entry.id, entry.data()));
    presenceByShop = next;
    renderOverview();
  }, (error) => {
    console.error("Admin presence query failed.", error);
  }));

  unsubscribers.push(onSnapshot(
    query(collection(db, "orders"), where("status", "in", ACTIVE_ORDER_STATUSES)),
    (snapshot) => {
    const next = new Map();
    snapshot.docs.forEach((entry) => {
      const order = entry.data();
      if (["Collected", "Cancelled", "Rejected"].includes(order.status)) return;
      next.set(order.shopId, (next.get(order.shopId) || 0) + 1);
    });
    activeOrdersByShop = next;
    renderOverview();
  }, (error) => {
    console.error("Admin orders query failed.", error);
    showOverviewError("Couldn't load order counts. Check your admin access and reload.");
  }));

  presenceTimer = setInterval(renderOverview, 20_000);
}

document.getElementById("adminLoginBtn").addEventListener("click", async () => {
  errorOutput.textContent = "";
  const email = document.getElementById("adminEmail").value.trim();
  const password = document.getElementById("adminPassword").value;
  if (!email || !password) {
    errorOutput.textContent = "Enter your email and password to sign in.";
    return;
  }
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    console.error("Admin login failed.", error);
    errorOutput.textContent = friendlyAuthError(error);
  }
});

document.getElementById("adminLogoutBtn").addEventListener("click", async () => {
  stopAdminSession();
  await signOut(auth);
});

onAuthStateChanged(auth, async (user) => {
  stopAdminSession();
  if (!user) {
    loginScreen.style.display = "flex";
    dashboard.style.display = "none";
    return;
  }
  try {
    const token = await user.getIdTokenResult(true);
    if (token.claims.role !== "admin") {
      await signOut(auth);
      errorOutput.textContent = token.claims.role === "seller"
        ? "This page is for admins only. Open the Seller page for your shop."
        : "This account does not have admin access. Sign in with an admin account.";
      loginScreen.style.display = "flex";
      dashboard.style.display = "none";
      return;
    }
    startAdminSession(user);
  } catch (error) {
    console.error("Admin access check failed.", error);
    await signOut(auth);
    errorOutput.textContent = "Couldn't sign you in right now. Reload the page and try again.";
  }
});

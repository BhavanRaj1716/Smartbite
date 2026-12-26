import { assertEmulatorsReady, auth, db } from "./firebase-client.js";
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import {
  collection,
  onSnapshot,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

try {
  await assertEmulatorsReady();
  document.getElementById("emulatorGate").hidden = true;
} catch (error) {
  console.error("SmartBite admin page is blocked because its local Firebase emulators are unavailable.", error);
  document.getElementById("emulatorGate").textContent =
    "SmartBite can't connect right now. Reload this page or ask for help starting the app.";
  throw error;
}

const VALID_ADMIN_TABS = new Set(["overview", "shops"]);
let currentAdminTab = "overview";

const loginScreen = document.getElementById("adminLoginScreen");
const dashboard = document.getElementById("adminDashboard");
const errorOutput = document.getElementById("adminLoginError");
const overviewError = document.getElementById("adminOverviewError");
const shopsGrid = document.getElementById("allShopsGrid");

let shops = [];
let items = [];
let orders = [];
let bills = [];
let billsLoaded = false;
let presenceByShop = new Map();
let unsubscribers = [];
let presenceTimer = null;

function setAdminTab(tab, { push = true, replace = false } = {}) {
  const next = VALID_ADMIN_TABS.has(tab) ? tab : "overview";
  const changed = next !== currentAdminTab;
  currentAdminTab = next;

  document.querySelectorAll("[data-admin-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.adminPanel !== next;
  });
  document.querySelectorAll("[data-admin-tab]").forEach((button) => {
    const isActive = button.dataset.adminTab === next;
    button.classList.toggle("is-active", isActive);
    if (isActive) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });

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

function resolveInitialAdminTab() {
  const requested = new URLSearchParams(window.location.search).get("view");
  return requested && VALID_ADMIN_TABS.has(requested) ? requested : "overview";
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

function formatMoney(paise) {
  const amount = Number.isFinite(paise) ? paise : 0;
  return `₹${(amount / 100).toLocaleString("en-IN", {
    minimumFractionDigits: amount % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  })}`;
}

function isSameLocalDay(timestamp) {
  const ms = timestamp?.toMillis?.();
  if (!Number.isFinite(ms)) return false;
  const date = new Date(ms);
  const now = new Date();
  return date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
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
  const dateLabel = document.getElementById("overviewDateLabel");
  if (dateLabel) {
    dateLabel.textContent = new Date().toLocaleDateString("en-IN", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  }

  const sortedShops = [...shops].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
  const shopNameById = new Map(sortedShops.map((shop) => [shop.id, shop.name || shop.id]));
  const itemsByShop = new Map();
  const lowAndOutItems = [];
  let lowCount = 0;
  let soldOutCount = 0;

  items.forEach((item) => {
    if (item.active === false) return;
    const stock = Number.isSafeInteger(item.stock) ? item.stock : 0;
    const reserved = Number.isSafeInteger(item.reserved) ? item.reserved : 0;
    const available = Math.max(0, stock - reserved);
    const enriched = {
      ...item,
      stock,
      reserved,
      available,
      shopName: shopNameById.get(item.shopId) || item.shopId,
    };
    if (available === 0) {
      soldOutCount += 1;
      lowAndOutItems.push(enriched);
    } else if (available <= 5) {
      lowCount += 1;
      lowAndOutItems.push(enriched);
    }
    if (!itemsByShop.has(item.shopId)) itemsByShop.set(item.shopId, []);
    itemsByShop.get(item.shopId).push(enriched);
  });

  // Compute active orders and today's real orders/sales from Firestore docs only
  const activeOrdersByShop = new Map();
  let totalActiveOrders = 0;
  let todayAppOrdersCount = 0;
  let todayAppSalesPaise = 0;

  orders.forEach((order) => {
    if (!["Collected", "Cancelled", "Rejected"].includes(order.status)) {
      totalActiveOrders += 1;
      activeOrdersByShop.set(order.shopId, (activeOrdersByShop.get(order.shopId) || 0) + 1);
    }
    if (isSameLocalDay(order.createdAt) && !["Cancelled", "Rejected"].includes(order.status)) {
      todayAppOrdersCount += 1;
      if (order.paymentStatus === "SUCCESS" && order.status !== "Refund Pending") {
        todayAppSalesPaise += Number.isFinite(order.totalPaise) ? order.totalPaise : 0;
      }
    }
  });

  let todayBillsCount = 0;
  let todayBillsSalesPaise = 0;
  bills.forEach((bill) => {
    if (isSameLocalDay(bill.createdAt)) {
      todayBillsCount += 1;
      todayBillsSalesPaise += Number.isFinite(bill.totalPaise) ? bill.totalPaise : 0;
    }
  });

  const todayTotalOrders = todayAppOrdersCount + todayBillsCount;
  const todayTotalSalesPaise = todayAppSalesPaise + todayBillsSalesPaise;
  const openCount = sortedShops.filter((shop) => shop.active !== false && isShopOnline(shop.id)).length;

  document.getElementById("summaryTodaySales").textContent = formatMoney(todayTotalSalesPaise);
  document.getElementById("summarySalesBreakdown").textContent = billsLoaded
    ? `App orders ${formatMoney(todayAppSalesPaise)} · Walk-in bills ${formatMoney(todayBillsSalesPaise)}`
    : `App orders ${formatMoney(todayAppSalesPaise)}`;
  document.getElementById("summaryTodayOrders").textContent = String(todayTotalOrders);
  document.getElementById("summaryOrdersBreakdown").textContent = billsLoaded
    ? `${todayAppOrdersCount} app · ${todayBillsCount} walk-in`
    : `${todayAppOrdersCount} app orders`;

  document.getElementById("summaryShops").textContent = String(sortedShops.length);
  document.getElementById("summaryOpen").textContent = String(openCount);
  document.getElementById("summaryLow").textContent = String(lowCount);
  document.getElementById("summarySoldOut").textContent = String(soldOutCount);
  document.getElementById("summaryOrders").textContent = String(totalActiveOrders);

  const sidebarLowBadge = document.getElementById("sidebarLowBadge");
  const alertTotal = lowCount + soldOutCount;
  if (sidebarLowBadge) {
    sidebarLowBadge.textContent = String(alertTotal);
    sidebarLowBadge.hidden = alertTotal === 0;
  }

  // Low-stock & out-of-stock table
  const lowBody = document.getElementById("lowStockTableBody");
  lowBody.replaceChildren();
  lowAndOutItems.sort((a, b) => a.available - b.available || (a.name || "").localeCompare(b.name || ""));

  if (!lowAndOutItems.length) {
    lowBody.innerHTML = '<tr><td colspan="6" class="tableEmpty">No low-stock or out-of-stock items right now.</td></tr>';
  } else {
    lowAndOutItems.forEach((item) => {
      const tr = document.createElement("tr");
      const nameTd = document.createElement("td");
      nameTd.className = "itemNameCell";
      nameTd.textContent = item.name;

      const shopTd = document.createElement("td");
      shopTd.textContent = item.shopName;

      const statusTd = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = `inventoryStatus ${item.available === 0 ? "red" : "amber"}`;
      badge.textContent = item.available === 0 ? "Out of stock" : `Only ${item.available} left`;
      statusTd.append(badge);

      const availTd = document.createElement("td");
      availTd.className = "num";
      availTd.textContent = String(item.available);

      const heldTd = document.createElement("td");
      heldTd.className = "num";
      heldTd.textContent = String(item.reserved);

      const totalTd = document.createElement("td");
      totalTd.className = "num";
      totalTd.textContent = String(item.stock);

      tr.append(nameTd, shopTd, statusTd, availTd, heldTd, totalTd);
      lowBody.append(tr);
    });
  }

  // Shops tab: every shop with live stock in a clear table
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
    ordersMeta.textContent = `${shopItems.length} ${shopItems.length === 1 ? "item" : "items"} listed`;
    titleWrap.append(title, ordersMeta);

    const rightWrap = document.createElement("div");
    rightWrap.className = "shopHeaderRight";
    const ordersCount = document.createElement("span");
    ordersCount.className = "shopOrdersPill";
    ordersCount.textContent = `${activeOrders} active ${activeOrders === 1 ? "order" : "orders"}`;
    const statusBadge = document.createElement("span");
    statusBadge.className = `inventoryStatus ${online ? "green" : "red"}`;
    statusBadge.textContent = shop.active === false ? "Disabled" : online ? "Open" : "Closed";
    rightWrap.append(ordersCount, statusBadge);

    header.append(titleWrap, rightWrap);
    card.append(header);

    const tableWrap = document.createElement("div");
    tableWrap.className = "tableWrap";
    const table = document.createElement("table");
    table.className = "dataTable";
    table.innerHTML = `
      <thead>
        <tr>
          <th scope="col">Item</th>
          <th scope="col">Status</th>
          <th scope="col" class="num">Price</th>
          <th scope="col" class="num">Available</th>
          <th scope="col" class="num">Held</th>
          <th scope="col" class="num">Total</th>
        </tr>
      </thead>`;
    const tbody = document.createElement("tbody");

    if (!shopItems.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="tableEmpty">No active items listed for this shop.</td></tr>';
    } else {
      shopItems.forEach((item) => {
        const tr = document.createElement("tr");
        const nameTd = document.createElement("td");
        nameTd.className = "itemNameCell";
        nameTd.textContent = item.name;

        const statusTd = document.createElement("td");
        const avail = document.createElement("span");
        avail.className = `inventoryStatus ${item.available === 0 ? "red" : item.available <= 5 ? "amber" : "green"}`;
        avail.textContent = item.available === 0 ? "Out of stock" : item.available <= 5 ? `Only ${item.available} left` : "Available";
        statusTd.append(avail);

        const priceTd = document.createElement("td");
        priceTd.className = "num";
        priceTd.textContent = formatMoney(item.pricePaise || 0);

        const availTd = document.createElement("td");
        availTd.className = "num";
        availTd.textContent = String(item.available);

        const heldTd = document.createElement("td");
        heldTd.className = "num";
        heldTd.textContent = String(item.reserved);

        const totalTd = document.createElement("td");
        totalTd.className = "num";
        totalTd.textContent = String(item.stock);

        tr.append(nameTd, statusTd, priceTd, availTd, heldTd, totalTd);
        tbody.append(tr);
      });
    }

    table.append(tbody);
    tableWrap.append(table);
    card.append(tableWrap);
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
  orders = [];
  bills = [];
  billsLoaded = false;
  presenceByShop = new Map();
  currentAdminTab = "overview";
  showOverviewError("");
}

function startAdminSession(user) {
  stopAdminSession();
  document.getElementById("adminUserEmail").textContent = user.email || "Admin";
  loginScreen.style.display = "none";
  dashboard.style.display = "block";
  setAdminTab(resolveInitialAdminTab(), { push: false, replace: true });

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

  unsubscribers.push(onSnapshot(collection(db, "orders"), (snapshot) => {
    orders = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    renderOverview();
  }, (error) => {
    console.error("Admin orders query failed.", error);
    showOverviewError("Couldn't load orders. Check your admin access and reload.");
  }));

  unsubscribers.push(onSnapshot(collection(db, "bills"), (snapshot) => {
    billsLoaded = true;
    bills = snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
    renderOverview();
  }, (error) => {
    console.warn("Admin bills query failed; showing app orders only.", error);
    billsLoaded = false;
    bills = [];
    renderOverview();
  }));

  presenceTimer = setInterval(renderOverview, 20_000);
}

document.getElementById("overviewTabBtn").addEventListener("click", () => {
  setAdminTab("overview", { push: true });
});
document.getElementById("shopsTabBtn").addEventListener("click", () => {
  setAdminTab("shops", { push: true });
});
document.getElementById("goToShopsBtn").addEventListener("click", () => {
  setAdminTab("shops", { push: true });
});
window.addEventListener("popstate", (event) => {
  const fromState = event.state?.tab;
  const fromUrl = new URLSearchParams(window.location.search).get("view");
  const next = VALID_ADMIN_TABS.has(fromState) ? fromState : (VALID_ADMIN_TABS.has(fromUrl) ? fromUrl : "overview");
  setAdminTab(next, { push: false });
});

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

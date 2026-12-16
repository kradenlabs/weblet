/* ---------------------------------------------------------------------------
   Weblet — browser chrome
   Tabs, address bar, new tab page, and the quiet bits in between.
--------------------------------------------------------------------------- */

import { initSettings, settingsModal } from "./settings.js";

const TAURI = window.__TAURI__;
const invoke = TAURI?.core?.invoke ?? (async () => undefined);
const appWindow = TAURI?.window?.getCurrentWindow?.() ?? null;
const SVG_NS = "http://www.w3.org/2000/svg";

const SESSION_KEY = "weblet.session.v1";
const SHORTCUTS_KEY = "weblet.shortcuts.v1";
const THEME_KEY = "weblet.theme";
const MAX_SHORTCUTS = 12;
const MAX_POPUPS = 5;

const DEFAULT_SHORTCUTS = [
  { name: "Are.na", url: "https://www.are.na" },
  { name: "Wikipedia", url: "https://wikipedia.org" },
  { name: "Radio Garden", url: "https://radio.garden" },
  { name: "GitHub", url: "https://github.com" },
  { name: "Hacker News", url: "https://news.ycombinator.com" },
  { name: "Internet Archive", url: "https://archive.org" },
];

/* --------------------------------- dom ---------------------------------- */

const tabsEl = document.getElementById("tabs");
const newTabBtn = document.getElementById("new-tab");
const homeBtn = document.getElementById("home");
const addressForm = document.getElementById("address-form");
const addressInput = document.getElementById("address");
const addressIcon = document.getElementById("address-icon");
const addressIconUse = addressIcon.querySelector("use");
const loadingEl = document.getElementById("loading");
const backBtn = document.getElementById("back");
const forwardBtn = document.getElementById("forward");
const reloadBtn = document.getElementById("reload");
const themeBtn = document.getElementById("theme-toggle");
const themeUse = themeBtn.querySelector("use");
const menuBtn = document.getElementById("menu-btn");
const menu = document.getElementById("menu");
const viewport = document.getElementById("viewport");
const newtabEl = document.getElementById("newtab");
const clockTime = document.getElementById("clock-time");
const clockDate = document.getElementById("clock-date");
const greeting = document.getElementById("greeting");
const searchForm = document.getElementById("search-form");
const searchInput = document.getElementById("search-input");
const shortcutsEl = document.getElementById("shortcuts");
const toastEl = document.getElementById("toast");
const winMin = document.getElementById("win-min");
const winMax = document.getElementById("win-max");
const winClose = document.getElementById("win-close");
const winMaxUse = winMax.querySelector("use");
const modalBackdrop = document.getElementById("modal-backdrop");
const shortcutModal = document.getElementById("shortcut-modal");
const shortcutForm = document.getElementById("shortcut-form");
const shortcutName = document.getElementById("shortcut-name");
const shortcutUrl = document.getElementById("shortcut-url");
const shortcutCancel = document.getElementById("shortcut-cancel");
const aboutModal = document.getElementById("about-modal");
const aboutClose = document.getElementById("about-close");
const driftCredit = document.getElementById("drift-credit");

/* -------------------------------- state --------------------------------- */

const state = {
  tabs: [],
  activeId: null,
  shortcuts: loadShortcuts(),
  theme: loadTheme(),
};

let pageQueue = Promise.resolve();
let saveTimer = 0;
let toastTimer = 0;
let lastWindowTitle = "";
let popupTimes = [];
let boundsFrame = 0;

/* ------------------------------- helpers -------------------------------- */

const media = window.matchMedia("(prefers-color-scheme: dark)");

function makeId() {
  const random = Math.random().toString(36).slice(2, 10);
  return `${random}${Date.now().toString(36).slice(-4)}`;
}

function makeTab(url = "", title = "") {
  return {
    id: makeId(),
    url,
    title,
    loading: false,
    canBack: false,
    canForward: false,
  };
}

function findTab(id) {
  return state.tabs.find((tab) => tab.id === id) ?? null;
}

function activeTab() {
  return findTab(state.activeId);
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function letterFor(text) {
  const match = String(text).match(/[a-z0-9]/i);
  return match ? match[0].toUpperCase() : "·";
}

function hueFor(text) {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0;
  }
  return 150 + (Math.abs(hash) % 140);
}

function tabTitle(tab) {
  if (tab.title) return tab.title;
  if (tab.url) return hostOf(tab.url).replace(/^www\./, "") || tab.url;
  return "New tab";
}

/// Typed text to a destination. Bare hosts become https; everything else
/// becomes a DuckDuckGo search. Non-web schemes are refused.
function toUrl(input) {
  const text = String(input ?? "").trim();
  if (!text) return null;

  if (/^https?:\/\//i.test(text)) return text;

  const scheme = text.match(/^([a-z][a-z0-9+.-]*):/i);
  if (scheme && !/^https?$/i.test(scheme[1])) {
    const hostPort =
      /^([a-z0-9-]+\.)+[a-z]{2,}:\d+(\/|$)/i.test(text) ||
      /^localhost:\d+(\/|$)/i.test(text);
    if (!hostPort) return null;
  }

  if (
    !/\s/.test(text) &&
    (text.includes(".") || text === "localhost" || text.startsWith("localhost:"))
  ) {
    return `https://${text}`;
  }

  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

function handleError(error) {
  const message = typeof error === "string" ? error : error?.message;
  console.error("[weblet]", error);
  if (message) toast(message);
}

async function tryInvoke(command, args) {
  try {
    const value = await invoke(command, args);
    return { ok: true, value };
  } catch (error) {
    handleError(error);
    return { ok: false, error };
  }
}

/// Website webviews are created and shown one at a time. Serializing keeps
/// fast tab switching from racing the native window.
function enqueue(task) {
  const run = pageQueue.then(task);
  pageQueue = run.catch(() => {});
  return run;
}

function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("show");
  // Let the slide-in finish before measuring the hole it needs over a page.
  setTimeout(syncOverlayClip, 200);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove("show");
    syncOverlayClip();
  }, 2800);
}

function currentBounds() {
  const rect = viewport.getBoundingClientRect();
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

/// The chrome piece currently floating over the page, if any. The native page
/// webview is cut around it so the menu, dialog, or toast stays visible.
function overlayClip() {
  const page = currentBounds();

  // A dialog owns the whole content area: cutting out the entire page lets the
  // backdrop dim the window and makes clicks outside the panel predictable.
  if (!modalBackdrop.hidden) {
    return { x: 0, y: 0, width: page.width, height: page.height, radius: 0 };
  }

  const target = !menu.hidden
    ? menu
    : toastEl.classList.contains("show")
      ? toastEl
      : null;
  if (!target) return null;

  const rect = target.getBoundingClientRect();
  const left = Math.max(rect.left, page.x);
  const top = Math.max(rect.top, page.y);
  const right = Math.min(rect.right, page.x + page.width);
  const bottom = Math.min(rect.bottom, page.y + page.height);
  if (right - left < 1 || bottom - top < 1) return null;

  return {
    x: left - page.x,
    y: top - page.y,
    width: right - left,
    height: bottom - top,
    radius: parseFloat(getComputedStyle(target).borderRadius) || 0,
  };
}

/// Keeps the page's native window shape in step with whatever the chrome has
/// open. Silent on failure: an unusable overlay must never block navigation.
function syncOverlayClip() {
  const tab = activeTab();
  if (!tab?.url) return;
  const bounds = currentBounds();
  const clip = overlayClip();
  enqueue(() =>
    Promise.resolve(invoke("set_bounds", { ...bounds, clip })).catch(() => {})
  );
}

function setWindowTitle(title) {
  if (title === lastWindowTitle) return;
  lastWindowTitle = title;
  try {
    appWindow?.setTitle(title).catch(() => {});
  } catch {
    /* preview mode */
  }
}

/* ------------------------------ persistence ------------------------------ */

function loadTheme() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    /* ignore */
  }
  return "auto";
}

function loadShortcuts() {
  try {
    const raw = JSON.parse(localStorage.getItem(SHORTCUTS_KEY) ?? "null");
    if (Array.isArray(raw)) {
      return raw
        .filter(
          (item) =>
            item &&
            typeof item.name === "string" &&
            typeof item.url === "string"
        )
        .slice(0, MAX_SHORTCUTS)
        .map((item) => ({ name: item.name.slice(0, 40), url: item.url }));
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_SHORTCUTS.map((item) => ({ ...item }));
}

function saveShortcuts() {
  try {
    localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(state.shortcuts));
  } catch {
    /* ignore */
  }
}

function loadSession() {
  try {
    const raw = JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null");
    if (raw && Array.isArray(raw.tabs)) {
      const tabs = raw.tabs
        .filter(
          (tab) =>
            tab &&
            typeof tab.id === "string" &&
            /^[a-zA-Z0-9_-]{1,64}$/.test(tab.id)
        )
        .map((tab) => ({
          id: tab.id,
          url: typeof tab.url === "string" ? tab.url : "",
          title: typeof tab.title === "string" ? tab.title : "",
          loading: false,
          canBack: false,
          canForward: false,
        }));
      if (tabs.length) {
        state.tabs = tabs.slice(0, 24);
        state.activeId = state.tabs.some((tab) => tab.id === raw.activeId)
          ? raw.activeId
          : state.tabs[0].id;
        return;
      }
    }
  } catch {
    /* ignore */
  }

  const tab = makeTab();
  state.tabs = [tab];
  state.activeId = tab.id;
}

function writeSession() {
  try {
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        tabs: state.tabs.slice(0, 24).map((tab) => ({
          id: tab.id,
          url: tab.url,
          title: tab.title,
        })),
        activeId: state.activeId,
      })
    );
  } catch {
    /* ignore */
  }
}

function saveSession() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeSession, 180);
}

/* -------------------------------- theme --------------------------------- */

function resolvedTheme() {
  if (state.theme === "auto") {
    return media.matches ? "dark" : "light";
  }
  return state.theme;
}

function applyTheme() {
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  themeUse.setAttribute("href", theme === "dark" ? "#i-sun" : "#i-moon");
  themeBtn.title = theme === "dark" ? "Switch to light" : "Switch to dark";
  themeBtn.setAttribute(
    "aria-label",
    theme === "dark" ? "Switch to light" : "Switch to dark"
  );
}

function toggleTheme() {
  setTheme(resolvedTheme() === "dark" ? "light" : "dark");
}

function setTheme(theme) {
  state.theme = theme;
  try {
    localStorage.setItem(THEME_KEY, state.theme);
  } catch {
    /* ignore */
  }
  applyTheme();
}

/* -------------------------------- clock --------------------------------- */

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const dateFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  day: "numeric",
  month: "long",
});

function updateClock() {
  const now = new Date();
  clockTime.textContent = timeFormat.format(now);
  clockDate.textContent = dateFormat.format(now);

  const hour = now.getHours();
  greeting.textContent =
    hour < 5
      ? "Still up?"
      : hour < 12
        ? "Good morning"
        : hour < 18
          ? "Good afternoon"
          : hour < 22
            ? "Good evening"
            : "Winding down";
}

/* -------------------------------- tabs ---------------------------------- */

function renderTabIcon(container, tab) {
  const key = tab.url ? hostOf(tab.url) : "new";
  container.dataset.key = key;
  container.replaceChildren();

  if (!tab.url) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "tab-mark");
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", "#i-mark");
    svg.append(use);
    container.append(svg);
    return;
  }

  const host = hostOf(tab.url);
  if (!host) {
    container.append(letterIcon(host || tab.url));
    return;
  }

  const img = document.createElement("img");
  img.alt = "";
  img.referrerPolicy = "no-referrer";
  img.src = `https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`;
  img.addEventListener(
    "error",
    () => {
      img.remove();
      container.append(letterIcon(host));
    },
    { once: true }
  );
  container.append(img);
}

function letterIcon(text) {
  const span = document.createElement("span");
  span.className = "tab-letter";
  span.textContent = letterFor(text);
  span.style.setProperty("--hue", String(hueFor(text)));
  return span;
}

function renderTabs() {
  tabsEl.replaceChildren();

  for (const tab of state.tabs) {
    const button = document.createElement("div");
    button.className = `tab${tab.id === state.activeId ? " active" : ""}`;
    button.dataset.id = tab.id;
    button.setAttribute("role", "tab");
    button.setAttribute(
      "aria-selected",
      tab.id === state.activeId ? "true" : "false"
    );
    button.title = tab.title || tab.url || "New tab";

    const icon = document.createElement("span");
    icon.className = "tab-icon";
    renderTabIcon(icon, tab);

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = tabTitle(tab);

    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.title = "Close tab";
    close.setAttribute("aria-label", `Close ${tabTitle(tab)}`);
    close.innerHTML = '<svg><use href="#i-close"></use></svg>';
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      closeTab(tab.id);
    });

    button.append(icon, title, close);
    button.addEventListener("click", () => activateTab(tab.id));
    button.addEventListener("auxclick", (event) => {
      if (event.button === 1) {
        event.preventDefault();
        closeTab(tab.id);
      }
    });
    tabsEl.append(button);
  }

  requestAnimationFrame(() => {
    tabsEl.querySelector(".tab.active")?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  });

  updateChrome(true);
}

function refreshTab(id) {
  const tab = findTab(id);
  if (!tab) return;
  const node = tabsEl.querySelector(`.tab[data-id="${id}"]`);
  if (!node) return;

  const title = node.querySelector(".tab-title");
  if (title) title.textContent = tabTitle(tab);
  node.title = tab.title || tab.url || "New tab";

  const close = node.querySelector(".tab-close");
  if (close) close.setAttribute("aria-label", `Close ${tabTitle(tab)}`);

  const icon = node.querySelector(".tab-icon");
  const key = tab.url ? hostOf(tab.url) : "new";
  if (icon && icon.dataset.key !== key) {
    renderTabIcon(icon, tab);
  }
}

/* ------------------------------- chrome --------------------------------- */

function updateChrome(forceAddress = false) {
  const tab = activeTab();
  const hasPage = Boolean(tab && tab.url);
  document.body.classList.toggle("has-page", hasPage);
  newtabEl.setAttribute("aria-hidden", hasPage ? "true" : "false");

  if (!tab) {
    if (forceAddress || document.activeElement !== addressInput) {
      addressInput.value = "";
    }
    loadingEl.hidden = true;
    backBtn.disabled = true;
    forwardBtn.disabled = true;
    reloadBtn.classList.remove("spinning");
    setWindowTitle("Weblet");
    return;
  }

  if (forceAddress || document.activeElement !== addressInput) {
    addressInput.value = tab.url;
  }

  const secure = tab.url.startsWith("https://");
  addressIconUse.setAttribute("href", secure ? "#i-lock" : "#i-globe");
  addressIcon.classList.toggle("secure", secure);
  loadingEl.hidden = !tab.loading;
  backBtn.disabled = !tab.canBack;
  forwardBtn.disabled = !tab.canForward;
  reloadBtn.classList.toggle("spinning", Boolean(tab.loading));
  setWindowTitle(tab.title ? `${tab.title} — Weblet` : "Weblet");
}

/* ------------------------------ navigation ------------------------------- */

function showPageFor(tab, navigate) {
  const bounds = currentBounds();
  return enqueue(() =>
    tryInvoke("show_page", {
      tabId: tab.id,
      address: tab.url,
      navigate,
      ...bounds,
      clip: overlayClip(),
    })
  );
}

async function syncPage() {
  const tab = activeTab();
  updateChrome(true);

  if (!tab || !tab.url) {
    return enqueue(() => tryInvoke("hide_page"));
  }

  return showPageFor(tab, false);
}

/// Returns the current tab to the new-tab page, the way Drift's wordmark does.
async function goHome() {
  closeMenu();
  closeModal();

  const tab = activeTab();
  if (!tab) {
    await createTab();
    return;
  }
  if (!tab.url) {
    focusSearch();
    return;
  }

  tab.url = "";
  tab.title = "";
  tab.loading = false;
  tab.canBack = false;
  tab.canForward = false;
  refreshTab(tab.id);
  updateChrome(true);
  await enqueue(() => tryInvoke("hide_page"));
  saveSession();
  focusSearch();
}

async function navigate(input) {
  const tab = activeTab();
  if (!tab) return;

  const url = toUrl(input);
  if (!url) {
    toast("Weblet opens http and https addresses.");
    return;
  }

  const previous = {
    url: tab.url,
    title: tab.title,
    canBack: tab.canBack,
    canForward: tab.canForward,
  };

  tab.url = url;
  tab.title = "";
  tab.loading = true;
  tab.canBack = false;
  tab.canForward = false;
  addressInput.blur();
  refreshTab(tab.id);
  updateChrome(true);

  const result = await showPageFor(tab, true);
  if (!result?.ok) {
    tab.url = previous.url;
    tab.title = previous.title;
    tab.canBack = previous.canBack;
    tab.canForward = previous.canForward;
    tab.loading = false;
    refreshTab(tab.id);
    updateChrome(true);
    if (!previous.url) {
      await enqueue(() => tryInvoke("hide_page"));
    }
    return;
  }

  saveSession();
}

async function reload() {
  const tab = activeTab();
  if (!tab?.url) return;
  tab.loading = true;
  updateChrome();
  await showPageFor(tab, true);
}

async function goBack() {
  const tab = activeTab();
  if (!tab?.canBack) return;
  tab.loading = true;
  updateChrome();
  await enqueue(() => tryInvoke("page_back"));
}

async function goForward() {
  const tab = activeTab();
  if (!tab?.canForward) return;
  tab.loading = true;
  updateChrome();
  await enqueue(() => tryInvoke("page_forward"));
}

async function createTab(url = "", { activate = true } = {}) {
  closeMenu();
  closeModal();

  const tab = makeTab(url);
  state.tabs.push(tab);

  if (activate) {
    state.activeId = tab.id;
    renderTabs();
    if (tab.url) {
      await syncPage();
    } else {
      await enqueue(() => tryInvoke("hide_page"));
      focusAddressBar();
    }
  } else {
    renderTabs();
  }

  saveSession();
  return tab;
}

async function closeTab(id) {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;

  const [tab] = state.tabs.splice(index, 1);
  await enqueue(() => tryInvoke("close_page", { tabId: tab.id }));

  if (state.activeId === id) {
    if (!state.tabs.length) state.tabs.push(makeTab());
    const next = state.tabs[Math.min(index, state.tabs.length - 1)];
    state.activeId = next.id;
    renderTabs();
    await syncPage();
    if (!next.url) focusAddressBar();
  } else {
    renderTabs();
  }

  saveSession();
}

async function activateTab(id, { focusAddress = false } = {}) {
  if (!findTab(id)) return;
  closeMenu();
  closeModal();
  if (id === state.activeId) {
    if (focusAddress) focusAddressBar();
    return;
  }

  state.activeId = id;
  renderTabs();
  await syncPage();
  if (focusAddress) focusAddressBar();
  saveSession();
}

function cycleTab(delta) {
  if (!state.tabs.length) return;
  const index = state.tabs.findIndex((tab) => tab.id === state.activeId);
  const next = (index + delta + state.tabs.length) % state.tabs.length;
  activateTab(state.tabs[next].id);
}

function selectTabByIndex(index) {
  const tab = state.tabs[index];
  if (tab) activateTab(tab.id);
}

function focusAddressBar() {
  addressInput.focus();
  addressInput.select();
}

function focusSearch() {
  if (!activeTab()?.url) {
    searchInput.focus();
    searchInput.select();
  } else {
    focusAddressBar();
  }
}

/* ------------------------------- shortcuts ------------------------------- */

function renderShortcuts() {
  shortcutsEl.replaceChildren();

  state.shortcuts.forEach((shortcut, index) => {
    const tile = document.createElement("div");
    tile.className = "shortcut";
    tile.tabIndex = 0;
    tile.setAttribute("role", "button");
    tile.setAttribute("aria-label", `Open ${shortcut.name}`);
    tile.title = shortcut.url;

    const icon = document.createElement("span");
    icon.className = "shortcut-icon letter";
    icon.style.setProperty("--hue", String(hueFor(shortcut.name + shortcut.url)));

    const letter = document.createElement("span");
    letter.className = "shortcut-letter";
    letter.textContent = letterFor(shortcut.name);
    icon.append(letter);

    const host = hostOf(shortcut.url);
    if (host) {
      const img = document.createElement("img");
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      img.src = `https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`;
      img.addEventListener(
        "load",
        () => {
          letter.remove();
          icon.classList.remove("letter");
        },
        { once: true }
      );
      img.addEventListener("error", () => img.remove(), { once: true });
      icon.append(img);
    }

    const name = document.createElement("span");
    name.className = "shortcut-name";
    name.textContent = shortcut.name;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "shortcut-remove";
    remove.title = "Remove shortcut";
    remove.setAttribute("aria-label", `Remove ${shortcut.name}`);
    remove.innerHTML = '<svg><use href="#i-trash"></use></svg>';
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      removeShortcut(index);
    });

    const open = () => navigate(shortcut.url);
    tile.addEventListener("click", open);
    tile.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });

    tile.append(icon, name, remove);
    shortcutsEl.append(tile);
  });

  if (state.shortcuts.length < MAX_SHORTCUTS) {
    const add = document.createElement("div");
    add.className = "shortcut add";
    add.tabIndex = 0;
    add.setAttribute("role", "button");
    add.setAttribute("aria-label", "Add a site");
    add.title = "Add a site";
    add.innerHTML =
      '<span class="shortcut-icon"><svg><use href="#i-plus"></use></svg></span>';

    const open = () => openShortcutModal();
    add.addEventListener("click", open);
    add.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open();
      }
    });

    shortcutsEl.append(add);
  }
}

function removeShortcut(index) {
  state.shortcuts.splice(index, 1);
  saveShortcuts();
  renderShortcuts();
}

function openShortcutModal() {
  shortcutForm.reset();
  showModal(shortcutModal);
  setTimeout(() => shortcutUrl.focus(), 40);
}

function addShortcut(event) {
  event.preventDefault();
  const url = toUrl(shortcutUrl.value);
  if (!url) {
    toast("Enter an address like example.com.");
    return;
  }
  if (state.shortcuts.length >= MAX_SHORTCUTS) {
    toast("Shortcuts are full.");
    return;
  }

  const fallback = hostOf(url).replace(/^www\./, "") || "Shortcut";
  const name = (shortcutName.value.trim() || fallback).slice(0, 40);
  state.shortcuts.push({ name, url });
  saveShortcuts();
  renderShortcuts();
  closeModal();
}

/* -------------------------------- modals -------------------------------- */

function showModal(panel) {
  modalBackdrop.hidden = false;
  for (const modal of modalBackdrop.querySelectorAll(".modal")) {
    modal.hidden = modal !== panel;
  }
  syncOverlayClip();
  // The rise animation scales the panel for a moment; settle the hole after.
  setTimeout(syncOverlayClip, 200);
  requestAnimationFrame(() => {
    if (!panel.hidden) panel.querySelector("input, button.primary, button")?.focus();
  });
}

const settingsUnderlay = document.querySelectorAll('#chrome, #tabs-panel, #content');

function openSettings() {
  if (!settingsModal.hidden) return;
  closeMenu();
  for (const element of settingsUnderlay) element.inert = true;
  settings.open();
  showModal(settingsModal);
}

function closeModal() {
  if (modalBackdrop.hidden) return;
  const closingSettings = !settingsModal.hidden;
  modalBackdrop.hidden = true;
  for (const modal of modalBackdrop.querySelectorAll(".modal")) {
    modal.hidden = true;
  }
  if (closingSettings) {
    for (const element of settingsUnderlay) element.inert = false;
    settings.close();
    menuBtn.focus();
  }
  syncOverlayClip();
}

/* --------------------------------- menu --------------------------------- */

function openMenu() {
  menu.hidden = false;
  menuBtn.setAttribute("aria-expanded", "true");
  syncOverlayClip();
}

function closeMenu() {
  if (menu.hidden) return;
  menu.hidden = true;
  menuBtn.setAttribute("aria-expanded", "false");
  syncOverlayClip();
}

function toggleMenu() {
  if (menu.hidden) openMenu();
  else closeMenu();
}

/* ------------------------------- window --------------------------------- */

async function syncMaxIcon() {
  try {
    const maximized = await appWindow?.isMaximized?.();
    winMaxUse.setAttribute("href", maximized ? "#i-restore" : "#i-maximize");
    winMax.title = maximized ? "Restore" : "Maximize";
    winMax.setAttribute("aria-label", maximized ? "Restore" : "Maximize");
  } catch {
    /* preview mode */
  }
}

/* ------------------------------- events --------------------------------- */

window.addEventListener("weblet:url", (event) => {
  const { tabId, url } = event.detail ?? {};
  const tab = findTab(tabId);
  if (!tab || !url) return;
  if (tab.url !== url) {
    tab.url = url;
    refreshTab(tab.id);
  }
  tab.loading = true;
  if (tab.id === state.activeId) updateChrome();
  saveSession();
});

window.addEventListener("weblet:page", (event) => {
  const { tabId, loading, url } = event.detail ?? {};
  const tab = findTab(tabId);
  if (!tab) return;
  if (url && tab.url !== url) {
    tab.url = url;
    refreshTab(tab.id);
  }
  tab.loading = Boolean(loading);
  if (tab.id === state.activeId) updateChrome();
  saveSession();
});

window.addEventListener("weblet:title", (event) => {
  const { tabId, title } = event.detail ?? {};
  const tab = findTab(tabId);
  if (!tab) return;
  tab.title = typeof title === "string" ? title : "";
  refreshTab(tab.id);
  if (tab.id === state.activeId) updateChrome();
  saveSession();
});

window.addEventListener("weblet:history", (event) => {
  const { tabId, canBack, canForward } = event.detail ?? {};
  const tab = findTab(tabId);
  if (!tab) return;
  tab.canBack = Boolean(canBack);
  tab.canForward = Boolean(canForward);
  if (tab.id === state.activeId) updateChrome();
});

window.addEventListener("weblet:open-url", (event) => {
  const url = event.detail?.url;
  if (!url) return;

  const now = Date.now();
  popupTimes = popupTimes.filter((time) => now - time < 2000);
  if (popupTimes.length >= MAX_POPUPS) return;
  popupTimes.push(now);

  createTab(url, { activate: true });
});

window.addEventListener("weblet:page-focus", () => {
  if (document.activeElement === addressInput) addressInput.blur();
  if (document.activeElement === searchInput) searchInput.blur();
  closeMenu();
  if (settingsModal.hidden) closeModal();
  updateChrome(true);
});

window.addEventListener("weblet:shortcut", (event) => {
  const action = event.detail?.action;
  switch (action) {
    case "settings":
      openSettings();
      break;
    case "address":
      focusAddressBar();
      break;
    case "new-tab":
      createTab();
      break;
    case "close-tab":
      closeTab(state.activeId);
      break;
    case "reload":
      reload();
      break;
    case "back":
      goBack();
      break;
    case "forward":
      goForward();
      break;
    case "next-tab":
      cycleTab(1);
      break;
    case "prev-tab":
      cycleTab(-1);
      break;
    default:
      if (typeof action === "string" && action.startsWith("tab-")) {
        selectTabByIndex(Number(action.slice(4)) - 1);
      }
  }
});

newTabBtn.addEventListener("click", () => createTab());
homeBtn.addEventListener("click", goHome);

backBtn.addEventListener("click", goBack);
forwardBtn.addEventListener("click", goForward);
reloadBtn.addEventListener("click", reload);

addressForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = addressInput.value.trim();
  if (value) navigate(value);
});

searchForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = searchInput.value.trim();
  if (!value) return;
  searchInput.value = "";
  navigate(value);
});

themeBtn.addEventListener("click", toggleTheme);
menuBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  toggleMenu();
});

menu.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  closeMenu();
  switch (button.dataset.action) {
    case "new-tab":
      createTab();
      break;
    case "reload":
      reload();
      break;
    case "settings":
      openSettings();
      break;
    case "about":
      showModal(aboutModal);
      break;
    case "close-tab":
      closeTab(state.activeId);
      break;
  }
});

document.addEventListener(
  "pointerdown",
  (event) => {
    if (
      !menu.hidden &&
      !menu.contains(event.target) &&
      !menuBtn.contains(event.target)
    ) {
      closeMenu();
    }
  },
  true
);

modalBackdrop.addEventListener("pointerdown", (event) => {
  if (event.target === modalBackdrop) closeModal();
});
shortcutCancel.addEventListener("click", closeModal);
shortcutForm.addEventListener("submit", addShortcut);
aboutClose.addEventListener("click", closeModal);

driftCredit?.addEventListener("click", () => {
  closeModal();
  createTab("https://github.com/mipsofc/drift");
});

winMin.addEventListener("click", () => {
  try {
    appWindow?.minimize();
  } catch {
    /* preview mode */
  }
});
winMax.addEventListener("click", async () => {
  try {
    await appWindow?.toggleMaximize();
    syncMaxIcon();
  } catch {
    /* preview mode */
  }
});
winClose.addEventListener("click", () => {
  try {
    appWindow?.close();
  } catch {
    /* preview mode */
  }
});

document.addEventListener("keydown", (event) => {
  if (event.ctrlKey && !event.altKey && event.code === "Comma") {
    event.preventDefault();
    if (settingsModal.hidden) openSettings();
    return;
  }
  if (!modalBackdrop.hidden) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeModal();
    }
    return;
  }

  if (!menu.hidden && event.key === "Escape") {
    event.preventDefault();
    closeMenu();
    return;
  }

  const mod = event.ctrlKey || event.metaKey;

  if (mod && !event.altKey) {
    switch (event.key.toLowerCase()) {
      case "t":
        event.preventDefault();
        createTab();
        return;
      case "w":
        event.preventDefault();
        closeTab(state.activeId);
        return;
      case "l":
        event.preventDefault();
        focusAddressBar();
        return;
      case "r":
        event.preventDefault();
        reload();
        return;
      case "k":
        event.preventDefault();
        focusSearch();
        return;
      case "tab":
        event.preventDefault();
        cycleTab(event.shiftKey ? -1 : 1);
        return;
      default:
        if (/^[1-9]$/.test(event.key)) {
          event.preventDefault();
          selectTabByIndex(Number(event.key) - 1);
        }
        return;
    }
  }

  if (event.altKey && !event.ctrlKey) {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      goBack();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      goForward();
    }
    return;
  }

  if (event.key === "F5") {
    event.preventDefault();
    reload();
    return;
  }

  if (event.key === "Escape") {
    if (document.activeElement === addressInput) {
      addressInput.blur();
      updateChrome(true);
    } else if (document.activeElement === searchInput) {
      searchInput.blur();
    }
  }
});

window.addEventListener("beforeunload", writeSession);

/* --------------------------------- init --------------------------------- */

function queueBounds() {
  cancelAnimationFrame(boundsFrame);
  boundsFrame = requestAnimationFrame(() => {
    if (!activeTab()?.url) return;
    const bounds = currentBounds();
    enqueue(() => tryInvoke("set_bounds", { ...bounds, clip: overlayClip() }));
  });
}

function init() {
  applyTheme();
  loadSession();
  renderShortcuts();
  renderTabs();
  updateClock();
  setInterval(updateClock, 20_000);

  media.addEventListener("change", () => {
    if (state.theme === "auto") applyTheme();
  });

  syncMaxIcon();
  appWindow?.onResized?.(() => syncMaxIcon())?.catch?.(() => {});

  requestAnimationFrame(() => {
    setTimeout(() => {
      syncPage();
      if (!activeTab()?.url && modalBackdrop.hidden) focusAddressBar();
    }, 50);
  });

  new ResizeObserver(queueBounds).observe(viewport);
  window.addEventListener("resize", queueBounds);
}

const settings = initSettings({
  getTheme: () => state.theme,
  setTheme,
  invoke: TAURI?.core?.invoke,
  close: closeModal,
});

init();

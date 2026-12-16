const SETTINGS_KEY = "weblet.appearance.v1";
const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
const BACKGROUNDS = ["default", "dusk", "tide", "ember", "image"];
const IMAGE_TYPE = /^image\/(?:jpeg|png|webp|gif|avif)$/i;
const IMAGE_DATA = /^data:image\/(?:jpeg|png|webp|gif|avif);base64,[a-z0-9+/]+={0,2}$/i;

const element = (id) => document.getElementById(id);
export const settingsModal = element("settings-modal");

export function initSettings({ getTheme, setTheme, invoke, close }) {
  const newtab = element("newtab");
  const cssEditor = element("custom-css");
  const cssStatus = element("css-status");
  const backgroundUrl = element("background-url");
  const backgroundFile = element("background-file");
  const backgroundStatus = element("background-status");
  const extensionForm = element("extension-form");
  const extensionFolder = element("extension-folder");
  const extensionList = element("extension-list");
  const extensionStatus = element("extension-status");
  const sections = [...settingsModal.querySelectorAll("[data-settings-panel]")];
  const style = document.createElement("style");
  style.id = "weblet-custom-css";
  document.head.append(style);

  let appearance = loadAppearance();
  let backgroundRequest = 0;
  let extensionBusy = false;

  function saveAppearance(next, status) {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
      appearance = next;
      return true;
    } catch {
      status.textContent = "Could not save this setting. Local storage may be full.";
      return false;
    }
  }

  function applyBackground() {
    const { background, image } = appearance;
    newtab.dataset.background = background;
    if (background === "image") {
      newtab.style.setProperty("--background-image", "url(" + JSON.stringify(image) + ")");
    } else {
      newtab.style.removeProperty("--background-image");
    }

    for (const option of settingsModal.querySelectorAll('input[name="background"]')) {
      option.checked = option.value === background;
    }
    backgroundUrl.value = image.startsWith("https:") ? image : "";
  }

  function saveBackground(background, image, message) {
    if (saveAppearance({ ...appearance, background, image }, backgroundStatus)) {
      backgroundStatus.textContent = message;
    }
    applyBackground();
  }

  async function useImage(read, message) {
    const request = ++backgroundRequest;
    backgroundStatus.textContent = "Loading image…";
    try {
      const source = await read();
      const image = new Image();
      image.src = source;
      await image.decode();
      if (request === backgroundRequest) saveBackground("image", source, message);
    } catch (error) {
      if (request === backgroundRequest) {
        backgroundStatus.textContent = error instanceof TypeError
          ? "Enter a valid HTTPS image URL."
          : "Could not load that image.";
      }
    }
  }

  function renderExtensions(items) {
    extensionList.replaceChildren();
    for (const item of items) {
      const row = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = item.name;
      row.append(name);
      for (const [label, request] of [
        [item.enabled ? "Disable" : "Enable", { action: "setEnabled", id: item.id, enabled: !item.enabled }],
        ["Remove", { action: "remove", id: item.id }],
      ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn";
        button.textContent = label;
        button.setAttribute("aria-label", label + " " + item.name);
        button.addEventListener("click", () => updateExtensions(request));
        row.append(button);
      }
      extensionList.append(row);
    }
  }

  async function updateExtensions(request = { action: "list" }) {
    if (extensionBusy) return;
    const restoreFocus = extensionList.contains(document.activeElement);
    const controls = [...extensionForm.elements, ...extensionList.querySelectorAll("button")];
    extensionBusy = true;
    controls.forEach((control) => { control.disabled = true; });
    extensionStatus.textContent = request.action === "list" ? "Loading extensions…" : "Updating extensions…";
    try {
      if (!invoke) throw new Error("Open the Weblet desktop app to manage extensions.");
      if (request.action !== "list") {
        await invoke("manage_extensions", { request });
        if (request.action === "install") extensionForm.reset();
      }
      const items = await invoke("manage_extensions", { request: { action: "list" } });
      renderExtensions(items);
      extensionStatus.textContent = items.length === 0 ? "No extensions installed." : "";
    } catch (error) {
      extensionStatus.textContent = typeof error === "string" ? error : error.message;
    } finally {
      extensionBusy = false;
      controls.forEach((control) => { control.disabled = false; });
      if (restoreFocus && document.activeElement === document.body &&
          !settingsModal.hidden && !element("settings-extensions").hidden) {
        extensionFolder.focus();
      }
    }
  }

  function showSection(selected) {
    for (const button of sections) {
      const active = button === selected;
      button.setAttribute("aria-pressed", String(active));
      element(button.getAttribute("aria-controls")).hidden = !active;
    }
    if (selected.dataset.settingsPanel === "extensions") updateExtensions();
  }

  function saveCss(css) {
    if (saveAppearance({ ...appearance, css }, cssStatus)) {
      cssEditor.value = css;
      style.textContent = css;
      cssStatus.textContent = css ? "CSS saved." : "Custom CSS cleared.";
    }
  }

  for (const button of sections) {
    button.addEventListener("click", () => showSection(button));
  }
  for (const option of settingsModal.querySelectorAll('input[name="browser-theme"]')) {
    option.addEventListener("change", () => setTheme(option.value));
  }
  for (const option of settingsModal.querySelectorAll('input[name="background"]')) {
    option.addEventListener("change", () => {
      backgroundRequest++;
      saveBackground(option.value, "", "Background saved.");
    });
  }
  element("background-form").addEventListener("submit", (event) => {
    event.preventDefault();
    useImage(() => httpsImage(backgroundUrl.value), "Image background saved.");
  });
  backgroundFile.addEventListener("change", () => {
    const [file] = backgroundFile.files;
    if (!file) return;
    backgroundFile.value = "";
    if (file.size > MAX_IMAGE_SIZE || !IMAGE_TYPE.test(file.type)) {
      backgroundRequest++;
      backgroundStatus.textContent = "Choose a supported image up to 2 MB.";
      return;
    }
    useImage(() => readImage(file), "Image background saved.");
  });
  extensionForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const folder = extensionFolder.value.trim().replace(/^"(.*)"$/, "$1");
    if (folder) updateExtensions({ action: "install", folder });
  });
  element("css-save").addEventListener("click", () => saveCss(cssEditor.value));
  element("css-reset").addEventListener("click", () => saveCss(""));
  element("settings-close").addEventListener("click", close);

  settingsModal.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const controls = [...settingsModal.querySelectorAll("button, input, textarea")]
      .filter((control) => !control.disabled && !control.closest("[hidden]") &&
        (control.type !== "radio" || control.checked ||
          !settingsModal.querySelector('input[name="' + control.name + '"]:checked')));
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  applyBackground();
  style.textContent = appearance.css;

  return {
    open() {
      style.media = "not all";
      settingsModal.querySelector('input[name="browser-theme"][value="' + getTheme() + '"]').checked = true;
      cssEditor.value = appearance.css;
      cssStatus.textContent = "";
      showSection(sections[0]);
    },
    close() {
      style.media = "";
    },
  };
}

function httpsImage(value) {
  const url = new URL(value.trim());
  if (url.protocol !== "https:" || url.username || url.password) throw new TypeError();
  return url.href;
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result), { once: true });
    reader.addEventListener("error", () => reject(reader.error), { once: true });
    reader.readAsDataURL(file);
  });
}

function loadAppearance() {
  const defaults = { background: "default", image: "", css: "" };
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    if (!saved || !BACKGROUNDS.includes(saved.background)) return defaults;
    const css = typeof saved.css === "string" ? saved.css.slice(0, 65536) : "";
    if (saved.background !== "image") return { ...defaults, background: saved.background, css };
    if (typeof saved.image === "string") {
      if (saved.image.length <= MAX_IMAGE_SIZE * 1.4 && IMAGE_DATA.test(saved.image)) {
        return { background: "image", image: saved.image, css };
      }
      try {
        return { background: "image", image: httpsImage(saved.image), css };
      } catch {
        // An invalid image URL should not discard the stylesheet.
      }
    }
    return { ...defaults, css };
  } catch {
    return defaults;
  }
}

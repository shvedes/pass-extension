/* Helpers shared by the manager and the toolbar popup. */
"use strict";

const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");

function applySystemTheme() {
  document.documentElement.dataset.theme = systemTheme.matches ? "dark" : "light";
}

const UI = {
  applyTheme(theme) {
    systemTheme.removeEventListener("change", applySystemTheme);
    if (theme === "system") {
      systemTheme.addEventListener("change", applySystemTheme);
      applySystemTheme();
    } else {
      document.documentElement.dataset.theme = theme;
    }
  },

  toast(message, isError = false) {
    setTimeout(UI.addToast(message, isError ? "error" : ""), 4500);
  },

  addToast(message, kind) {
    const container = document.querySelector(".toasts");
    const notice = document.createElement("div");
    notice.className = "toast";
    if (kind) notice.classList.add(kind);
    if (kind === "progress") {
      const spinner = document.createElement("span");
      spinner.className = "icon spinner";
      spinner.setAttribute("aria-hidden", "true");
      notice.append(spinner);
    }
    notice.append(message);
    container.append(notice);
    // Put the notification above the current dialog, if one is open.
    if (container.matches(":popover-open")) container.hidePopover();
    container.showPopover();
    return () => {
      notice.remove();
      if (!container.childElementCount) container.hidePopover();
    };
  },

  async withProgress(message, work) {
    const dismiss = UI.addToast(message, "progress");
    try {
      return await work();
    } finally {
      dismiss();
    }
  },

  initTooltips() {
    const tip = document.createElement("div");
    tip.className = "ui-tooltip";
    tip.popover = "manual";
    tip.setAttribute("role", "tooltip");
    document.body.append(tip);
    let anchor;

    function hide() {
      if (anchor) tip.hidePopover();
      anchor = null;
    }

    function show(target) {
      const next = target.closest?.("[data-tip]");
      if (!next?.dataset.tip || anchor === next) return;
      hide();
      anchor = next;
      tip.textContent = anchor.dataset.tip;
      tip.showPopover();
      const rect = anchor.getBoundingClientRect();
      const { width, height } = tip.getBoundingClientRect();
      const left = Math.max(6, Math.min(rect.left + (rect.width - width) / 2, innerWidth - width - 6));
      const top = rect.bottom + height + 12 <= innerHeight
        ? rect.bottom + 6
        : Math.max(6, rect.top - height - 6);
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    }

    function leave(event) {
      if (anchor?.contains(event.target) && !anchor.contains(event.relatedTarget)) hide();
    }

    document.addEventListener("pointerover", (event) => {
      if (event.pointerType !== "touch") show(event.target);
    });
    document.addEventListener("pointerout", leave);
    document.addEventListener("focusin", (event) => {
      if (event.target.matches(":focus-visible")) show(event.target);
    });
    document.addEventListener("focusout", leave);
    document.addEventListener("pointerdown", hide);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") hide();
    });
    document.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
  },

  markRequired(field) {
    for (const label of field.labels || []) {
      label.classList.toggle("required-empty", field.required && !field.value.trim());
    }
  },

  showModal(dialog) {
    dialog.querySelectorAll("input, textarea, select").forEach(UI.markRequired);
    dialog.showModal();
  },

  shortPath(path, homeDir) {
    const home = (homeDir || "").replace(/\/+$/, "");
    if (!path || !home) return path || "";
    if (path === home) return "~";
    if (path.startsWith(home + "/")) return "~/" + path.slice(home.length + 1);
    return path;
  },

  async openManager(entry) {
    const url = API.runtime.getURL("app/app.html");
    if (!entry) return API.tabs.create({ url });

    // Keep the vault path and entry name out of the address bar and history.
    const token = crypto.randomUUID();
    const key = "manager-entry:" + token;
    await API.storage.session.set({ [key]: entry });
    try {
      return await API.tabs.create({ url: url + "#entry=" + token });
    } catch (err) {
      await API.storage.session.remove(key).catch(() => {});
      throw err;
    }
  },

  async takeManagerEntry() {
    const match = /^#entry=([0-9a-f-]{36})$/i.exec(location.hash);
    if (!match) return null;
    history.replaceState(null, "", location.pathname + location.search);
    const key = "manager-entry:" + match[1];
    const data = await API.storage.session.get(key);
    await API.storage.session.remove(key);
    return data[key];
  },

  async copy(text) {
    if (!text) throw new Error("Nothing to copy");
    await navigator.clipboard.writeText(text);
    return "Copied to clipboard";
  },
};

UI.initTooltips();

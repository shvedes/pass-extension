/* Persistent extension settings, stored in browser.storage.local. */
"use strict";

const Settings = {
  DEFAULTS: {
    autoPush: false,
    autoPull: false,
    sidebarWidth: 310,
    theme: "dark"
  },

  async get() {
    let data = {};
    try {
      data = await API.storage.local.get("passSettings") || {};
    } catch (err) {
      console.error("Could not read settings:", err);
    }
    const settings = Object.assign({}, this.DEFAULTS, data.passSettings || {});
    if (settings.theme !== "light" && settings.theme !== "dark") {
      settings.theme = this.DEFAULTS.theme;
    }
    return settings;
  },

  async update(values) {
    const next = Object.assign({}, await this.get(), values);
    try {
      await API.storage.local.set({ passSettings: next });
    } catch (err) {
      console.error("Could not save settings:", err);
      throw err;
    }
    return next;
  }
};

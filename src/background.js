/*
 * Background page: owns the single native messaging port and multiplexes
 * requests from the popup, options page and any other extension page.
 *
 * Protocol between extension <-> native host:
 *   { id: <number>, action: <string>, ...params }
 *   { id: <number>, ok: true, data: <any> }
 *   { id: <number>, ok: false, error: <string> }
 */

"use strict";

// Chrome MV3 loads the background as a service worker, which cannot list
// multiple scripts in the manifest. Firefox MV2 uses a background page and
// already loads these scripts from the manifest.
if (typeof importScripts === "function") {
  importScripts("common/api.js", "common/settings.js");
}

const NATIVE_HOST = "org.passwordstore.passfirefox";
const REQUEST_TIMEOUT_MS = 210000; // Leave time for the native timeout to reach the browser.

let port = null;
let nextId = 1;
const pending = new Map();

function broadcastError(error) {
  try {
    const result = API.runtime.sendMessage({ type: "pass:connection-error", error });
    // Firefox returns a promise; Chrome uses a callback (and shim returns one
    // too). Neither should produce an unhandled rejection when nobody listens.
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch (_) {
    /* no listeners – ignore */
  }
}

function ensurePort() {
  if (port) return port;

  port = API.runtime.connectNative(NATIVE_HOST);

  port.onMessage.addListener((message) => {
    if (!message || typeof message.id !== "number") return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) entry.resolve(message.data);
    else entry.reject(new Error(message.error || "Native host reported an error"));
  });

  port.onDisconnect.addListener(() => {
    port = null;
    let error = "Native host disconnected";
    if (API.runtime.lastError && API.runtime.lastError.message) {
      error = API.runtime.lastError.message;
    }
    const hadPendingRequests = pending.size > 0;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(error));
    }
    pending.clear();
    if (!hadPendingRequests) broadcastError(error);
  });

  return port;
}

function nativeCall(payload) {
  return new Promise((resolve, reject) => {
    let activePort;
    try {
      activePort = ensurePort();
    } catch (err) {
      reject(new Error(
        err.message + " — is the native host installed? See README.md (install.sh)."
      ));
      return;
    }

    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("The password store did not respond in time."));
    }, payload.action === "append" ? 390000 : REQUEST_TIMEOUT_MS);

    pending.set(id, { resolve, reject, timer });

    try {
      activePort.postMessage({ ...payload, id });
    } catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

// `sendResponse` + `return true` is the asynchronous response pattern supported
// by both Chrome (callback API) and Firefox (promise API).
API.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== API.runtime.id || message?.type !== "pass") return undefined;
  nativeCall(message).then(
    (data) => sendResponse({ ok: true, data }),
    (err) => sendResponse({ ok: false, error: err.message || String(err) })
  );
  return true;
});

function openManager() {
  API.tabs.create({ url: API.runtime.getURL("app/app.html") });
}

if (API.commands && API.commands.onCommand) {
  API.commands.onCommand.addListener((command) => {
    if (command === "open-manager") openManager();
  });
}

API.runtime.onInstalled.addListener(() => {
  // Nothing to migrate yet; keep a hook for future versions.
});

API.runtime.onStartup?.addListener(async () => {
  try {
    const settings = await Settings.get();
    if (!settings.autoPull) return;
    const info = await nativeCall({ action: "git", args: ["pull"], optional: true });
    if (!info.skipped) broadcastVaultChange();
  } catch (err) {
    broadcastError("Auto-pull failed: " + (err.message || err));
  }
});

function broadcastVaultChange() {
  API.runtime.sendMessage({ type: "pass:vault-changed" }).catch(() => {});
}

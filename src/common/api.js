/*
 * Cross-browser API shim.
 *
 * Firefox exposes the promise-based `browser.*` namespace. Chrome exposes the
 * callback-based `chrome.*` namespace. Everything else in this extension
 * talks only to `API`, so the same UI/background code runs unchanged in both.
 */
"use strict";

const API = (function () {
  if (typeof browser !== "undefined" && browser && browser.runtime &&
      typeof browser.runtime.sendMessage === "function") {
    return browser;
  }

  if (typeof chrome === "undefined" || !chrome.runtime) {
    throw new Error("No WebExtension API is available in this context");
  }

  function promisify(fn) {
    return function (...args) {
      return new Promise((resolve, reject) => {
        fn(...args, (result) => {
          const lastError = chrome.runtime.lastError;
          if (lastError) reject(new Error(lastError.message));
          else resolve(result);
        });
      });
    };
  }

  return {
    runtime: {
      id: chrome.runtime.id,
      connectNative: (name) => chrome.runtime.connectNative(name),
      sendMessage: promisify(chrome.runtime.sendMessage.bind(chrome.runtime)),
      onMessage: chrome.runtime.onMessage,
      onInstalled: chrome.runtime.onInstalled,
      onStartup: chrome.runtime.onStartup,
      getURL: (path) => chrome.runtime.getURL(path),
      get lastError() { return chrome.runtime.lastError; }
    },
    tabs: {
      create: promisify(chrome.tabs.create.bind(chrome.tabs))
    },
    commands: chrome.commands && {
      getAll: promisify(chrome.commands.getAll.bind(chrome.commands)),
      onCommand: chrome.commands.onCommand
    },
    storage: {
      local: {
        get: promisify(chrome.storage.local.get.bind(chrome.storage.local)),
        set: promisify(chrome.storage.local.set.bind(chrome.storage.local))
      },
      session: chrome.storage.session && {
        get: promisify(chrome.storage.session.get.bind(chrome.storage.session)),
        set: promisify(chrome.storage.session.set.bind(chrome.storage.session)),
        remove: promisify(chrome.storage.session.remove.bind(chrome.storage.session))
      },
    }
  };
})();

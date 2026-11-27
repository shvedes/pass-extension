/* Toolbar popup: fast search, reveal and copy.  Full management lives in app/. */
"use strict";

const $ = (sel) => document.querySelector(sel);

const state = {
  entries: [],
  storeDir: null,
  filter: "",
  selected: null,
  selectedStoreDir: null,
  secret: null,
  revealed: false,
};
let entryRequest = 0;

function showError(message) {
  const notice = $("#notice");
  notice.hidden = false;
  notice.textContent = message;
}

function setStatus(text) {
  const status = $("#status");
  status.textContent = text;
  status.dataset.tip = text;
}

async function copyText(text) {
  try {
    UI.toast(await UI.copy(text));
  } catch (err) {
    UI.toast(err.message, true);
  }
}

async function load() {
  const refresh = $("#refresh");
  refresh.disabled = true;
  const settings = await Settings.get();
  UI.applyTheme(settings.theme);
  setStatus("Loading vault…");
  try {
    const result = await UI.withProgress("Loading vault…", () => PassClient.list());
    if (state.storeDir !== result.storeDir) backToList();
    state.storeDir = result.storeDir;
    state.entries = result.entries || [];
    const dir = UI.shortPath(result.storeDir, result.homeDir);
    setStatus(
      dir + " · " + state.entries.length +
        (state.entries.length === 1 ? " entry" : " entries")
    );
    $("#notice").hidden = true;
    renderList();
    if (!$("#detail-view").hidden) {
      if (state.entries.some((entry) => entry.path === state.selected)) await openEntry(state.selected);
      else backToList();
    }
  } catch (err) {
    setStatus("Unavailable");
    $("#list").innerHTML = "";
    showError(
      err.message +
      " — install the native host with ./install.sh, then restart the browser."
    );
  } finally {
    refresh.disabled = false;
  }
}

function renderList() {
  const list = $("#list");
  list.innerHTML = "";
  const filter = state.filter.trim().toLowerCase();
  const entries = filter
    ? state.entries.filter((e) => e.path.toLowerCase().includes(filter))
    : state.entries;

  if (!entries.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = filter ? "No matching entries" : "Vault is empty";
    list.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const btn = document.createElement("button");
    btn.className = "entry";
    const name = document.createElement("strong");
    name.textContent = entry.path.split("/").pop();
    const path = document.createElement("span");
    path.className = "path";
    path.textContent = entry.path;
    btn.append(name, path);
    btn.addEventListener("click", () => openEntry(entry.path));
    list.appendChild(btn);
  }
}

async function openEntry(path) {
  const request = ++entryRequest;
  const storeDir = state.storeDir;
  try {
    const secret = await UI.withProgress("Opening " + path + "…", () => PassClient.show(path, storeDir));
    if (request !== entryRequest) return;
    state.selected = path;
    state.selectedStoreDir = storeDir;
    state.secret = secret;
    state.revealed = false;
    $("#list-view").hidden = true;
    $("#detail-view").hidden = false;
    $("#detail-path").textContent = path.split("/").slice(0, -1).join(" / ") || "root";
    $("#detail-name").textContent = path.split("/").pop();
    $("#password").value = secret.password || "";
    $("#password").type = "password";
    $("#extra").value = secret.extra || "";
    $("#reveal").textContent = "◉";
    $("#reveal").dataset.tip = "Show password";
    $("#reveal").setAttribute("aria-label", "Show password");
  } catch (err) {
    if (request === entryRequest) showError(err.message);
  }
}

function backToList() {
  entryRequest += 1;
  state.selected = state.selectedStoreDir = state.secret = null;
  $("#password").value = $("#extra").value = "";
  $("#detail-view").hidden = true;
  $("#list-view").hidden = false;
}

async function openManager(entry) {
  try {
    await UI.openManager(entry);
    window.close();
  } catch (err) {
    UI.toast(err.message, true);
  }
}

$("#open-manager").addEventListener("click", () => openManager());
$("#open-in-manager").addEventListener("click", () => {
  if (state.selected) openManager({ path: state.selected, storeDir: state.selectedStoreDir });
});
$("#refresh").addEventListener("click", load);
$("#back").addEventListener("click", backToList);

$("#search").addEventListener("input", (event) => {
  state.filter = event.target.value;
  renderList();
});

$("#reveal").addEventListener("click", () => {
  state.revealed = !state.revealed;
  $("#password").type = state.revealed ? "text" : "password";
  $("#reveal").textContent = state.revealed ? "⊙" : "◉";
  $("#reveal").dataset.tip = state.revealed ? "Hide password" : "Show password";
  $("#reveal").setAttribute("aria-label", $("#reveal").dataset.tip);
});

$("#copy-password").addEventListener("click", () => copyText(state.secret && state.secret.password));
$("#copy-extra").addEventListener("click", () => copyText($("#extra").value));

API.runtime.onMessage.addListener((message) => {
  if (message && message.type === "pass:connection-error") {
    showError("Bridge error: " + message.error);
  }
});

load();

/* Pass vault manager — full UI over the native `pass` bridge. */
"use strict";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  entries: [],
  folders: [],
  info: null,
  selected: null,
  secret: null,
  revealed: false,
  editing: false,
  filter: "",
  openFolders: new Set(),
};

/* ------------------------------------------------------------------ utils */

const { toast, withProgress } = UI;

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

async function guard(fn) {
  try {
    return await fn();
  } catch (err) {
    toast(errorMessage(err), true);
    return undefined;
  }
}

function shortPath(path) {
  return UI.shortPath(path, state.info?.homeDir);
}

async function copyText(text) {
  try {
    toast(await UI.copy(text));
  } catch (err) {
    toast(errorMessage(err), true);
  }
}

function entryExists(path) {
  return state.entries.some((entry) => entry.path === path);
}

/* ------------------------------------------------------------------- load */

async function loadInfo() {
  state.info = await guard(() => PassClient.info());
  if (!state.info) return;
  $("#store-label").textContent = shortPath(state.info.storeDir || "unknown store");
  $("#otp-card").hidden = !state.info.extensions.otp;
  $$("[data-git]").forEach((button) => {
    button.disabled = !state.info.isGitRepo;
    button.dataset.tip = state.info.isGitRepo
      ? "Git " + button.textContent
      : "This vault is not configured as a Git repository";
  });
  renderSetupGuide(state.info.setup);
  return true;
}

function renderSetupGuide(setup) {
  const canSetUp = setup?.state === "new-vault";
  $("#btn-setup").hidden = !canSetUp;
  $('[data-action="init"]').hidden = !canSetUp;
  const messages = {
    "missing-pass": ["Pass is not installed or isn’t on the browser’s PATH.",
      "Install the pass package, then restart the browser or choose Refresh vault from the vault’s context menu."],
    "missing-gpg": ["GnuPG is not installed or isn’t on the browser’s PATH.",
      "Install GnuPG, then restart the browser or choose Refresh vault from the vault’s context menu."],
    "missing-keypair": ["GnuPG has no usable encryption keypair for a new vault.",
      "For a new vault, run gpg --full-generate-key and choose a key type that supports encryption. For an existing vault, restore its original keypair instead. Refresh the vault afterward."],
    "missing-public": ["GnuPG can’t encrypt to these vault recipients: " + (setup?.recipients || []).join(", "),
      "Import their public keys, or ask the vault owner about expired or revoked keys, then refresh the vault."],
    "missing-private": ["GnuPG can’t find a private encryption key for the vault’s root recipients.",
      "Import the original private key or connect its security token, then refresh the vault. A new key won’t unlock existing entries."],
    "missing-recipients": ["The vault root has no usable recipient configuration.",
      "If this is an existing vault, restore its original .gpg-id or choose the correct folder in Settings. Entries in separately configured subfolders may still work."],
    "check-failed": ["Pass couldn’t check the local GPG setup.",
      "Run gpg --list-secret-keys in a terminal to check the keyring, then refresh the vault."],
    "new-vault": ["This folder hasn’t been set up as a password vault yet.",
      "Choose a GPG key to use here, or open Settings to select an existing vault."],
  };
  const message = messages[setup?.state];
  $("#setup-guide").hidden = !message;
  if (message) {
    $("#setup-message").textContent = message[0];
    $("#setup-steps").textContent = message[1];
  }
}

async function maybeAutoPush() {
  if (!state.info?.isGitRepo || !(await Settings.get()).autoPush) return;
  try {
    const result = await withProgress("Pushing changes to Git…", () => PassClient.git("push", true));
    if (!result.skipped) toast("Pushed changes to Git");
  } catch (err) {
    toast("Auto-push failed: " + errorMessage(err), true);
  }
}

async function updateGpgStatus() {
  const el = $("#brand-lock");
  try {
    const status = await PassClient.gpgStatus();
    el.dataset.state = status.state || "unknown";
    el.dataset.tip = status.keyId ? "GPG key: " + status.keyId : "GPG status";
  } catch (_) {
    el.dataset.state = "unknown";
    el.dataset.tip = "GPG status unknown";
  }
}

async function loadEntries({ refreshSelection = true } = {}) {
  const result = await guard(() => PassClient.list());
  if (!result) return;
  state.entries = result.entries || [];
  state.folders = result.folders || [];
  if (result.homeDir && !state.info) state.info = { extensions: {} };
  if (result.homeDir && !state.info.homeDir) state.info.homeDir = result.homeDir;
  $("#entry-count").textContent =
    state.entries.length + (state.entries.length === 1 ? " entry" : " entries");
  captureOpenFolders();
  renderTree();
  if (state.selected && entryExists(state.selected)) {
    if (!refreshSelection) return;
    try {
      await selectEntry(state.selected, true);
    } catch (err) {
      toast(errorMessage(err), true);
      clearDetail();
    }
  } else if (state.selected) {
    clearDetail();
  }
}

function captureOpenFolders() {
  if (state.filter.trim()) return;
  $$("#tree details").forEach((el) => {
    if (el.open) state.openFolders.add(el.dataset.path);
    else state.openFolders.delete(el.dataset.path);
  });
}

/* ------------------------------------------------------------------- tree */

function buildTree(entries, folders) {
  const root = { children: new Map(), files: [] };
  function folderNode(parts) {
    let node = root;
    for (const part of parts) {
      if (!node.children.has(part)) {
        node.children.set(part, { children: new Map(), files: [] });
      }
      node = node.children.get(part);
    }
    return node;
  }
  for (const folder of folders) folderNode(folder.split("/"));
  for (const entry of entries) {
    const parts = entry.path.split("/");
    const name = parts.pop();
    const node = folderNode(parts);
    node.files.push({
      name,
      path: entry.path,
      mtime: entry.mtime,
    });
  }
  return root;
}

function renderTree() {
  const tree = $("#tree");
  tree.innerHTML = "";
  const filter = state.filter.trim().toLowerCase();
  const entries = filter
    ? state.entries.filter((entry) => entry.path.toLowerCase().includes(filter))
    : state.entries;
  const folders = filter
    ? state.folders.filter((path) => path.toLowerCase().includes(filter))
    : state.folders;

  if (entries.length === 0 && folders.length === 0) {
    const hint = document.createElement("div");
    hint.className = "empty-hint";
    hint.textContent = filter ? "No matching entries" : "The vault is empty";
    tree.appendChild(hint);
    return;
  }

  tree.appendChild(renderNode(buildTree(entries, folders), "", filter !== ""));
}

function treeIcon(kind) {
  const icon = document.createElement("span");
  icon.className = "tree-icon " + kind;
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

function renderNode(node, prefix, forceOpen, depth = 0) {
  const ul = document.createElement("ul");

  const folders = Array.from(node.children.entries()).sort((a, b) =>
    a[0].localeCompare(b[0])
  );
  for (const [name, child] of folders) {
    const path = prefix ? prefix + "/" + name : name;
    const li = document.createElement("li");
    const details = document.createElement("details");
    details.dataset.path = path;
    details.open = forceOpen || state.openFolders.has(path);

    const summary = document.createElement("summary");
    const caret = document.createElement("span");
    caret.className = "caret";
    const folderIcon = treeIcon("folder");
    const label = document.createElement("span");
    label.className = "folder-name";
    label.textContent = name;
    summary.append(caret, folderIcon, label);
    details.appendChild(summary);
    details.appendChild(renderNode(child, path, forceOpen, depth + 1));
    details.addEventListener("toggle", () => {
      if (forceOpen || !details.isConnected) return;
      if (details.open) state.openFolders.add(path);
      else state.openFolders.delete(path);
    });
    li.appendChild(details);
    ul.appendChild(li);
  }

  const files = node.files.slice().sort((a, b) => a.name.localeCompare(b.name));
  for (const file of files) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.className = "entry" + (state.selected === file.path ? " selected" : "");
    btn.dataset.path = file.path;
    btn.draggable = true;
    const icon = treeIcon("file");
    const name = document.createElement("span");
    name.className = "leaf-name";
    name.textContent = file.name;
    btn.append(icon, name);
    btn.addEventListener("click", () => guard(() => selectEntry(file.path)));
    li.appendChild(btn);
    ul.appendChild(li);
  }

  return ul;
}

function animateFolder(details) {
  const content = details.lastElementChild;
  if (!content || content.tagName !== "UL" || details.dataset.animating === "1") {
    details.open = !details.open;
    return;
  }
  const opening = !details.open;
  details.dataset.animating = "1";

  if (opening) {
    details.open = true;
    content.style.overflow = "hidden";
    content.style.height = "0px";
    content.style.opacity = "0";
    void content.offsetHeight;
    content.style.height = content.scrollHeight + "px";
    content.style.opacity = "1";
  } else {
    content.style.height = content.scrollHeight + "px";
    content.style.overflow = "hidden";
    void content.offsetHeight;
    content.style.height = "0px";
    content.style.opacity = "0";
  }

  const done = (event) => {
    if (event && event.propertyName !== "height") return;
    content.removeEventListener("transitionend", done);
    details.dataset.animating = "";
    if (!opening) details.open = false;
    content.style.height = "";
    content.style.overflow = "";
    content.style.opacity = "";
  };
  content.addEventListener("transitionend", done);
  setTimeout(() => {
    if (details.dataset.animating === "1") done({ propertyName: "height" });
  }, 350);
}

$("#tree").addEventListener("click", (event) => {
  const summary = event.target.closest("summary");
  if (!summary) return;
  const details = summary.parentElement;
  if (!details || details.tagName !== "DETAILS") return;
  event.preventDefault();
  animateFolder(details);
});

/* Drag an entry onto a folder (or the vault root) to move it. */
let draggingPath = null;

function clearDropTargets() {
  $$("#tree details.drop-target").forEach((el) => {
    el.classList.remove("drop-target");
    clearTimeout(Number(el.dataset.dropTimer));
    el.dataset.dropTimer = "";
  });
}

$("#tree").addEventListener("dragstart", (event) => {
  const btn = event.target.closest("button.entry");
  if (!btn) return;
  draggingPath = btn.dataset.path;
  event.dataTransfer.setData("text/plain", draggingPath);
  event.dataTransfer.effectAllowed = "move";
  btn.classList.add("dragging");
});

$("#tree").addEventListener("dragend", (event) => {
  const btn = event.target.closest("button.entry");
  if (btn) btn.classList.remove("dragging");
  clearDropTargets();
  draggingPath = null;
});

$("#tree").addEventListener("dragover", (event) => {
  const details = event.target.closest("details[data-path]");
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  if (!details) return;
  details.classList.add("drop-target");
  if (!details.open && !details.dataset.dropTimer) {
    const timer = setTimeout(() => {
      details.dataset.dropTimer = "";
      if (!details.open) animateFolder(details);
    }, 300);
    details.dataset.dropTimer = String(timer);
  }
});

$("#tree").addEventListener("dragleave", (event) => {
  const details = event.target.closest("details[data-path]");
  if (!details || details.contains(event.relatedTarget)) return;
  details.classList.remove("drop-target");
  clearTimeout(Number(details.dataset.dropTimer));
  details.dataset.dropTimer = "";
});

$("#tree").addEventListener("drop", (event) => {
  event.preventDefault();
  const src = draggingPath || event.dataTransfer.getData("text/plain");
  const details = event.target.closest("details[data-path]");
  clearDropTargets();
  if (!src) return;
  const name = src.split("/").pop();
  const dest = details ? details.dataset.path + "/" + name : name;
  if (dest === src) return; // already in that folder — nothing to move
  guard(async () => {
      await PassClient.rename(src, dest, false);
    toast("Moved to " + dest);
    if (state.selected === src) state.selected = dest;
    await loadEntries();
    await maybeAutoPush();
  });
});

/* ----------------------------------------------------------------- detail */

let selectionRequest = 0;
const savingEntries = new Set();

function clearDetail() {
  selectionRequest += 1;
  state.selected = null;
  state.secret = null;
  state.original = null;
  state.dirty = null;
  $("#field-password").value = "";
  $("#field-extra").value = "";
  $("#empty-state").hidden = false;
  $("#detail-loading").hidden = true;
  $("#detail").hidden = true;
  $$("#tree .entry.selected").forEach((el) => el.classList.remove("selected"));
}

async function selectEntry(path, keepPassword = false) {
  const request = ++selectionRequest;
  if (path !== state.selected || !keepPassword) {
    $("#detail").hidden = true;
    $("#field-password").value = "";
    $("#field-extra").value = "";
    $("#otp-value").textContent = "——";
  }
  if ($("#detail").hidden) {
    $("#empty-state").hidden = true;
    $("#detail-loading").hidden = false;
  }
  state.selected = path;
  state.secret = null;
  state.editing = false;
  state.revealed = keepPassword ? state.revealed : false;
  $$("#tree .entry").forEach((el) => {
    const selected = el.dataset.path === path;
    el.classList.toggle("selected", selected);
    if (selected && !keepPassword) {
      let folder = el.closest("details");
      while (folder) {
        folder.open = true;
        folder = folder.parentElement.closest("details");
      }
    }
  });
  try {
    const show = () => PassClient.show(path, state.info?.storeDir);
    const secret = keepPassword
      ? await show()
      : await withProgress("Opening " + path + "…", show);
    if (request !== selectionRequest) return;
    state.secret = secret;
  } catch (err) {
    if (request !== selectionRequest) return;
    clearDetail();
    throw err;
  }
  renderDetail();
  $("#brand-lock").dataset.state = "unlocked";
}

function renderDetail() {
  if (!state.selected || !state.secret) return;
  $("#empty-state").hidden = true;
  $("#detail-loading").hidden = true;
  $("#detail").hidden = false;

  const parts = state.selected.split("/");
  $("#detail-title").textContent = parts[parts.length - 1];

  state.original = {
    password: state.secret.password || "",
    extra: state.secret.extra || ""
  };
  state.dirty = { password: false, extra: false };

  const passwordInput = $("#field-password");
  passwordInput.value = state.original.password;
  setPasswordRevealed(state.revealed);
  const extra = $("#field-extra");
  extra.value = state.original.extra;
  extra.placeholder = "(no notes)";

  updateFieldButtons();
}

function setPasswordRevealed(revealed) {
  state.revealed = revealed;
  $("#field-password").type = revealed ? "text" : "password";
  const button = $('[data-quick="reveal"]');
  button.querySelector(".ctx-icon").className = "ctx-icon " + (revealed ? "eye-off" : "eye");
  button.dataset.tip = revealed ? "Hide password" : "Show password";
  button.setAttribute("aria-label", button.dataset.tip);
}

function updateFieldButtons() {
  const pwdDirty = !!state.dirty && state.dirty.password;
  const extraDirty = !!state.dirty && state.dirty.extra;
  const saving = savingEntries.has(state.selected);
  $$('[data-save="password"], [data-clear="password"]').forEach((btn) => {
    btn.disabled = saving || !pwdDirty;
  });
  $$('[data-save="extra"], [data-clear="extra"]').forEach((btn) => {
    btn.disabled = saving || !extraDirty;
  });
}

/* -------------------------------------------------------------- dialogs */

function setupFormDialog(selector, handler) {
  const dialog = $(selector);
  let submitting = false;
  dialog.addEventListener("cancel", (event) => {
    if (submitting) event.preventDefault();
  });
  dialog.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) return;
    const value = event.submitter ? event.submitter.value : "ok";
    if (value !== "ok") {
      dialog.close(value);
      return;
    }
    submitting = true;
    let afterClose;
    try {
      afterClose = await handler(dialog);
      dialog.close("ok");
    } catch (err) {
      toast(errorMessage(err), true);
      return;
    } finally {
      submitting = false;
    }
    if (afterClose) await guard(afterClose);
  });
  return dialog;
}

const addDialog = $("#dlg-add");
const overwriteDialog = $("#dlg-overwrite");
let collisionTimer;
let collisionCheck = 0;

function validEntryName(name) {
  return name && name !== "." && name !== ".." && !/[/\\]/.test(name);
}

function addEntryPath() {
  const name = $("#add-name").value.trim();
  if (!validEntryName(name)) return null;
  const folder = addDialog.dataset.folder;
  return folder ? folder + "/" + name : name;
}

function setCollisionWarning(exists) {
  const marker = $("#add-collision");
  marker.hidden = !exists;
  marker.dataset.tip = $("#add-collision-description").textContent;
  if (exists) $("#add-name").setAttribute("aria-describedby", "add-collision-description");
  else $("#add-name").removeAttribute("aria-describedby");
}

function checkAddCollision() {
  clearTimeout(collisionTimer);
  const check = ++collisionCheck;
  setCollisionWarning(false);
  const path = addEntryPath();
  if (!addDialog.open || !path) return;
  const storeDir = addDialog.dataset.storeDir || undefined;
  collisionTimer = setTimeout(async () => {
    try {
      const { exists } = await PassClient.entryExists(path, storeDir);
      if (check === collisionCheck && addDialog.open) setCollisionWarning(exists);
    } catch (_) {
      // The save request still checks for collisions and reports errors.
    }
  }, 140);
}

function openAdd(folder = "") {
  const storeDir = state.info?.storeDir || "";
  addDialog.dataset.folder = folder;
  addDialog.dataset.storeDir = storeDir;
  const root = shortPath(storeDir);
  $("#add-folder").textContent = folder && root
    ? root.replace(/\/$/, "") + "/" + folder
    : root || folder || "Vault root";
  $("#add-name").value = "";
  $("#add-value").value = "";
  $("#add-error").hidden = true;
  checkAddCollision();
  UI.showModal(addDialog);
  $("#add-name").focus();
}

function openCreateFolder(parent = "") {
  const dialog = $("#dlg-create-folder");
  dialog.dataset.parent = parent;
  dialog.dataset.storeDir = state.info?.storeDir || "";
  $("#create-folder-parent").textContent = parent || "Vault root";
  $("#create-folder-name").value = "";
  UI.showModal(dialog);
  $("#create-folder-name").focus();
}

$("#create-folder-name").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  event.currentTarget.form.requestSubmit();
});

setupFormDialog("#dlg-create-folder", async (dialog) => {
  const name = $("#create-folder-name").value.trim();
  if (!validEntryName(name) || name.startsWith(".")) {
    throw new Error("Enter a folder name without slashes or a leading dot.");
  }
  const { parent, storeDir } = dialog.dataset;
  const result = await withProgress("Creating folder " + name + "…", () =>
    PassClient.createFolder(parent, name, storeDir || undefined)
  );
  return async () => {
    const parentFolder = $$("#tree details").find((folder) => folder.dataset.path === parent);
    if (parentFolder) parentFolder.open = true;
    await loadEntries({ refreshSelection: false });
    toast("Created " + result.path);
  };
});

$("#add-cancel").addEventListener("click", () => addDialog.close("cancel"));
$("#add-name").addEventListener("input", checkAddCollision);
$("#add-generate").addEventListener("click", () => {
  const field = $("#add-value");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let password;
  do {
    // 64 equally likely characters; all four classes improve site compatibility.
    password = Array.from(crypto.getRandomValues(new Uint8Array(25)), (byte) =>
      alphabet[byte % alphabet.length]
    ).join("");
  } while (!/[A-Z]/.test(password) || !/[a-z]/.test(password) ||
           !/[0-9]/.test(password) || !/[-_]/.test(password));
  const notesStart = field.value.indexOf("\n");
  field.value = password + "\n" + (notesStart < 0 ? "" : field.value.slice(notesStart + 1));
  UI.markRequired(field);
  field.focus();
  field.setSelectionRange(password.length + 1, password.length + 1);
});
addDialog.addEventListener("cancel", (event) => {
  if ($("#add-submit").disabled) event.preventDefault();
});
addDialog.addEventListener("submit", async (event) => {
  event.preventDefault();
  const nameInput = $("#add-name");
  const valueInput = $("#add-value");
  const save = $("#add-submit");
  const cancel = $("#add-cancel");
  const generate = $("#add-generate");
  const error = $("#add-error");
  if (save.disabled) return;
  error.hidden = true;
  const path = addEntryPath();
  if (!path) {
    error.textContent = "Enter a name without any folders or slashes.";
    error.hidden = false;
    nameInput.focus();
    return;
  }
  const value = valueInput.value;
  nameInput.readOnly = valueInput.readOnly = save.disabled = cancel.disabled = generate.disabled = true;
  try {
    const storeDir = addDialog.dataset.storeDir || undefined;
    const result = await withProgress("Saving " + path + "…", () =>
      PassClient.insert(path, value, false, storeDir)
    );
    if (result.exists) {
      clearTimeout(collisionTimer);
      collisionCheck += 1;
      setCollisionWarning(true);
      $("#overwrite-name").textContent = path;
      overwriteDialog.returnValue = "";
      const confirmed = new Promise((resolve) => {
        overwriteDialog.addEventListener("close", () => {
          resolve(overwriteDialog.returnValue === "overwrite");
        }, { once: true });
      });
      overwriteDialog.showModal();
      if (!await confirmed) return;
      await withProgress("Overwriting " + path + "…", () =>
        PassClient.insert(path, value, true, result.storeDir)
      );
    }
    addDialog.close("ok");
  } catch (err) {
    error.textContent = errorMessage(err);
    error.hidden = false;
    return;
  } finally {
    nameInput.readOnly = valueInput.readOnly = save.disabled = cancel.disabled = generate.disabled = false;
    if (addDialog.open) nameInput.focus();
  }
  toast("Saved " + path);
  await loadEntries();
  await guard(() => selectEntry(path));
  await maybeAutoPush();
});

function openDelete(name, recursive = false) {
  $("#delete-name").textContent = name;
  $("#delete-heading").textContent = recursive ? "Delete Folder?" : "Delete File?";
  $("#delete-contents").hidden = !recursive;
  $("#dlg-delete").dataset.recursive = recursive ? "true" : "false";
  $("#dlg-delete").showModal();
}

setupFormDialog("#dlg-delete", async () => {
  const name = $("#delete-name").textContent;
  const recursive = $("#dlg-delete").dataset.recursive === "true";
  await withProgress("Deleting " + name + "…", () =>
    PassClient.remove(recursive ? name + "/" : name, recursive, true)
  );
  return async () => {
    toast("Deleted " + name);
    if (state.selected === name || (recursive && state.selected?.startsWith(name + "/"))) {
      clearDetail();
    }
    state.openFolders.delete(name);
    await loadEntries();
    await maybeAutoPush();
  };
});

function openRename(path, isFolder = false) {
  const dialog = $("#dlg-rename");
  dialog.dataset.folder = String(isFolder);
  $("#rename-title").textContent = isFolder ? "Rename Folder" : "Rename File";
  $("#rename-src").textContent = path;
  const input = $("#rename-name");
  input.value = path.slice(path.lastIndexOf("/") + 1);
  UI.showModal(dialog);
  input.focus();
  input.select();
}

$("#rename-cancel").addEventListener("click", () => $("#dlg-rename").close("cancel"));
$("#rename-name").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  event.currentTarget.form.requestSubmit();
});

setupFormDialog("#dlg-rename", async (dialog) => {
  const src = $("#rename-src").textContent;
  const isFolder = dialog.dataset.folder === "true";
  const name = $("#rename-name").value.trim();
  if (!validEntryName(name)) throw new Error("Enter a name without any folders or slashes.");
  const dest = src.slice(0, src.lastIndexOf("/") + 1) + name;
  if (src === dest) return;
  const sourcePath = isFolder ? src + "/" : src;
  const cancel = $("#rename-cancel");
  cancel.disabled = true;
  try {
    await withProgress("Renaming " + src + "…", () => PassClient.rename(sourcePath, dest, false));
  } finally {
    cancel.disabled = false;
  }
  return async () => {
    captureOpenFolders();
    const renamed = isFolder
      ? [...state.openFolders].filter((path) => path === src || path.startsWith(src + "/"))
      : [];
    for (const path of renamed) state.openFolders.add(dest + path.slice(src.length));
    if (state.selected === src && !isFolder) state.selected = dest;
    else if (isFolder && state.selected?.startsWith(src + "/")) {
      state.selected = dest + state.selected.slice(src.length);
    }
    await loadEntries();
    for (const path of renamed) state.openFolders.delete(path);
    toast("Renamed to " + name);
    await maybeAutoPush();
  };
});

const initKeyPicker = $("#init-key-picker");
const initKeys = $("#init-keys");

function showSelectedInitKey() {
  const selected = initKeys.querySelector("input:checked");
  $("#init-key-selection").textContent = selected?.labels[0].textContent || "";
}

initKeys.addEventListener("change", showSelectedInitKey);
initKeys.addEventListener("click", (event) => {
  if (!event.target.matches("input")) return;
  initKeyPicker.open = false;
  initKeyPicker.querySelector("summary").focus();
});
initKeyPicker.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !initKeyPicker.open) return;
  event.preventDefault();
  initKeyPicker.open = false;
  initKeyPicker.querySelector("summary").focus();
});

function openSetup() {
  const setup = state.info?.setup;
  if (setup?.state !== "new-vault") return;
  const dialog = $("#dlg-init");
  dialog.dataset.storeDir = state.info.storeDir;
  $("#init-store").textContent = shortPath(state.info.storeDir);
  initKeyPicker.open = false;
  initKeys.replaceChildren(...setup.keys.map(({ fingerprint, label }, index) => {
    const option = document.createElement("label");
    option.className = "key-picker-option";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "init-key";
    radio.value = fingerprint;
    radio.checked = index === 0;
    radio.required = true;
    const description = document.createElement("span");
    if (label) description.append(label, " ");
    const id = document.createElement("code");
    id.textContent = fingerprint;
    description.append(id);
    option.append(radio, description);
    return option;
  }));
  showSelectedInitKey();
  UI.showModal(dialog);
}

setupFormDialog("#dlg-init", async () => {
  await withProgress("Setting up the vault…", () =>
    PassClient.init(initKeys.querySelector("input:checked").value, $("#dlg-init").dataset.storeDir)
  );
  await refreshStore();
  await maybeAutoPush();
  toast("Vault set up");
});

async function openSettings() {
  const settings = await Settings.get();
  const remote = $("#setting-git-remote");
  const git = state.info ? await guard(() => PassClient.gitRemote()) : null;
  remote.defaultValue = remote.value = git?.url || "";
  remote.disabled = !git?.available;
  $("#setting-git-remote-help").textContent = git?.available
    ? "Saving a remote URL initializes Git if needed."
    : git ? "Git is unavailable on the browser’s PATH." : "Couldn’t load Git settings.";
  const path = $("#settings-store-path");
  path.value = state.info?.storeDir || "";
  path.required = !!path.value;
  $("#setting-autopush").checked = settings.autoPush;
  $("#setting-autopull").checked = settings.autoPull;
  UI.showModal($("#dlg-settings"));
}

setupFormDialog("#dlg-settings", async () => {
  const path = $("#settings-store-path").value;
  const storeChanged = path !== (state.info?.storeDir || "");
  const remote = $("#setting-git-remote");
  const remoteUrl = remote.value.trim();
  const remoteChanged = !remote.disabled && remoteUrl !== remote.defaultValue;
  if (remoteChanged && !remoteUrl) throw new Error("Enter a Git remote URL.");
  const autoPush = $("#setting-autopush").checked;
  const wasAutoPush = (await Settings.get()).autoPush;
  if (remoteChanged) {
    await withProgress("Saving Git remote…", () =>
      PassClient.setGitRemote(remoteUrl, state.info?.storeDir, storeChanged ? path : undefined));
    remote.defaultValue = remote.value = remoteUrl;
  } else if (storeChanged) {
    await PassClient.setStore(path);
  }
  await Settings.update({
    autoPush,
    autoPull: $("#setting-autopull").checked,
  });
  return async () => {
    toast("Settings saved");
    if (storeChanged || remoteChanged) {
      if (storeChanged) clearDetail();
      await refreshStore();
    }
    if (autoPush && !wasAutoPush) await maybeAutoPush();
  };
});

/* Search / grep dialog stays open so results can be inspected. */
$("#dlg-find").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (event.submitter && event.submitter.value !== "ok") {
    $("#dlg-find").close();
    return;
  }
  const query = $("#find-query").value.trim();
  const output = $("#find-output");
  if (!query) {
    output.hidden = false;
    output.textContent = "Enter a search query.";
    return;
  }
  output.hidden = false;
  output.textContent = "Searching…";
  try {
    if ($("#find-grep").checked) {
      const options = $("#find-ignorecase").checked ? ["-i"] : [];
      const result = await PassClient.grep(query, { options });
      output.textContent = result.output.trim() || "No matches";
    } else {
      const result = await PassClient.find(query);
      output.textContent = result.matches.length
        ? result.matches.join("\n")
        : "No matches";
    }
  } catch (err) {
    output.textContent = errorMessage(err);
  }
});

function showOutput(title, text) {
  $("#output-title").textContent = title;
  $("#output-body").textContent = text || "(no output)";
  $("#dlg-output").showModal();
}
$("#output-close").addEventListener("click", () => $("#dlg-output").close());
$("#output-copy").addEventListener("click", () => copyText($("#output-body").textContent));

/* ---------------------------------------------------------------- events */

$(".brand").addEventListener("click", () => {
  clearDetail();
  $("#search").value = "";
  state.filter = "";
  $("#btn-clear-search").hidden = true;
  renderTree();
});

$("#btn-setup").addEventListener("click", openSetup);
$("#btn-setup-settings").addEventListener("click", () => guard(openSettings));

$$("[data-git]").forEach((button) => {
  button.addEventListener("click", () => guard(async () => {
    const action = button.dataset.git;
    button.disabled = true;
    try {
      const progress = { pull: "Pulling from Git…", push: "Pushing to Git…", status: "Checking Git status…" };
      const result = await withProgress(progress[action], () => PassClient.git(action));
      if (action === "pull") await refreshStore("Refreshing vault…");
      const output = result.output.trim();
      if (action === "status") showOutput("Git Status", output || "No changes");
      else toast("Git " + action + ": " + (output.split("\n")[0] || "Done"));
    } finally {
      button.disabled = !state.info?.isGitRepo;
    }
  }));
});

function refreshStore(message = "Loading vault…") {
  return withProgress(message, async () => {
    const hasInfo = await loadInfo();
    await loadEntries();
    if (hasInfo) await updateGpgStatus();
  });
}

$("#btn-choose-store").addEventListener("click", (event) => guard(async () => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await withProgress("Waiting for a password store folder…", () => PassClient.chooseStore());
    if (!result.cancelled && $("#dlg-settings").open) {
      const path = $("#settings-store-path");
      path.value = result.storeDir;
      UI.markRequired(path);
    }
  } finally {
    button.disabled = false;
  }
}));

$$("[data-quick]").forEach((btn) => {
  btn.addEventListener("click", () => guard(async () => {
    if (!state.selected || !state.secret) return;
    if (btn.dataset.quick === "reveal") {
      setPasswordRevealed(!state.revealed);
      return;
    }
    await runContextCommand(btn.dataset.quick, state.selected, state.secret);
  }));
});

$("#field-password").addEventListener("focus", () => {
  if (!state.revealed && state.secret) {
    setPasswordRevealed(true);
  }
});

$("#field-password").addEventListener("blur", (event) => {
  const toReveal = event.relatedTarget && event.relatedTarget.closest &&
    event.relatedTarget.closest('[data-quick="reveal"]');
  if (!toReveal && state.revealed && state.secret) {
    setPasswordRevealed(false);
  }
});

$("#field-password").addEventListener("input", () => {
  state.dirty.password = $("#field-password").value !== state.original.password;
  updateFieldButtons();
});

$("#field-extra").addEventListener("input", () => {
  state.dirty.extra = $("#field-extra").value !== state.original.extra;
  updateFieldButtons();
});

$$("[data-save]").forEach((btn) => {
  btn.addEventListener("click", () => guard(async () => {
    const path = state.selected;
    if (!path || !state.secret || savingEntries.has(path)) return;
    const request = selectionRequest;
    const storeDir = state.info?.storeDir;
    const which = btn.dataset.save;
    const password = which === "password"
      ? $("#field-password").value : state.original.password;
    const extra = which === "extra"
      ? $("#field-extra").value : state.original.extra;
    const value = extra ? password + "\n" + extra : password;
    savingEntries.add(path);
    updateFieldButtons();
    try {
      await withProgress("Saving " + path + "…", () => PassClient.insert(path, value, true, storeDir));
      if (request === selectionRequest) {
        state.secret = { password, extra, raw: value };
        state.original = { password, extra };
        const input = which === "password" ? $("#field-password") : $("#field-extra");
        state.dirty[which] = input.value !== state.original[which];
      }
    } finally {
      savingEntries.delete(path);
      updateFieldButtons();
    }
    toast("Saved " + path);
    await maybeAutoPush();
  }));
});

$$("[data-clear]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const which = btn.dataset.clear;
    if (which === "password") {
      $("#field-password").value = state.original.password;
      state.dirty.password = false;
    } else {
      $("#field-extra").value = state.original.extra;
      state.dirty.extra = false;
    }
    updateFieldButtons();
  });
});

$("#btn-menu").addEventListener("click", () => {
  const menu = $("#main-menu");
  menu.hidden = !menu.hidden;
});

const nextTheme = { dark: "light", light: "system", system: "dark" };

function applyTheme(theme) {
  UI.applyTheme(theme);
  $('[data-action="theme"]').dataset.theme = theme;
  $("#theme-label").textContent = theme[0].toUpperCase() + theme.slice(1);
}
document.addEventListener("click", (event) => {
  const menu = $("#main-menu");
  if (!menu.hidden && !event.target.closest(".topbar-actions")) menu.hidden = true;
});
$("#main-menu").addEventListener("click", (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  if (action !== "theme") $("#main-menu").hidden = true;
  if (action === "theme") guard(async () => {
    const settings = await Settings.get();
    const theme = nextTheme[settings.theme];
    await Settings.update({ theme });
    applyTheme(theme);
  });
  if (action === "find") UI.showModal($("#dlg-find"));
  if (action === "init") openSetup();
  if (action === "settings") guard(openSettings);
  if (action === "info") {
    const info = Object.assign({}, state.info || {});
    if (info.storeDir) info.storeDir = shortPath(info.storeDir);
    if (info.homeDir) info.homeDir = shortPath(info.homeDir);
    showOutput("Store info", JSON.stringify(info, null, 2));
  }
});

$("#search").addEventListener("input", (event) => {
  captureOpenFolders();
  state.filter = event.target.value;
  $("#btn-clear-search").hidden = !state.filter;
  renderTree();
});
function clearFilter() {
  $("#search").value = "";
  state.filter = "";
  $("#btn-clear-search").hidden = true;
  renderTree();
  $("#search").focus();
}

$("#btn-clear-search").addEventListener("click", clearFilter);
$("#search").addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.filter) {
    event.preventDefault();
    clearFilter();
  }
});

/* ------------------------------------------------- sidebar resizing */

function minSidebarWidth() {
  return 200;
}

async function applySidebarWidth() {
  const settings = await Settings.get();
  const width = Math.max(minSidebarWidth(), Math.min(560, Number(settings.sidebarWidth) || 310));
  document.documentElement.style.setProperty("--sidebar-width", width + "px");
}

(function setupSidebarResizer() {
  const handle = $("#sidebar-resizer");
  let dragging = false;
  let dragMin = 0;

  handle.addEventListener("mousedown", (event) => {
    dragging = true;
    dragMin = minSidebarWidth();
    handle.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    event.preventDefault();
  });

  document.addEventListener("mousemove", (event) => {
    if (!dragging) return;
    const width = Math.max(dragMin, Math.min(560, event.clientX));
    document.documentElement.style.setProperty("--sidebar-width", width + "px");
  });

  document.addEventListener("mouseup", async () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    const width = parseInt(
      getComputedStyle(document.documentElement).getPropertyValue("--sidebar-width"), 10
    ) || 310;
    try { await Settings.update({ sidebarWidth: width }); } catch (_) { /* keep session width */ }
  });

  applySidebarWidth();
})();

/* ------------------------------------------------------- context menu */

const contextMenu = $("#context-menu");
let menuPath = null;
let menuKind = "general"; // "general" | "entry" | "folder"

function updateContextMenu() {
  contextMenu.dataset.kind = menuKind;
  const isEntry = menuKind === "entry" && !!menuPath;
  const sameDetail = isEntry && state.selected === menuPath;
  const isFolder = menuKind === "folder" && !!menuPath;
  const isGeneral = menuKind === "general";
  const otpAvailable = !!(state.info && state.info.extensions && state.info.extensions.otp);
  const editing = state.editing;
  const enabled = {
    new: isGeneral,
    refresh: isGeneral,
    settings: isGeneral,
    "folder-add": isFolder,
    "create-folder": isGeneral || isFolder,
    "folder-rename": isFolder,
    "folder-delete": isFolder,
    "copy-password": isEntry,
    "copy-extra": isEntry,
    otp: isEntry && otpAvailable,
    "otp-clip": isEntry && otpAvailable,
    edit: isEntry && !editing,
    save: sameDetail && editing,
    cancel: sameDetail && editing,
    append: isEntry && !editing,
    rename: isEntry && !editing,
    delete: isEntry && !editing
  };
  $$("#context-menu button[data-cmd]").forEach((btn) => {
    btn.hidden = !enabled[btn.dataset.cmd];
  });
}

function openContextMenu(x, y, path, kind = "general") {
  menuPath = path || null;
  menuKind = kind;
  updateContextMenu();
  contextMenu.hidden = false;
  const rect = contextMenu.getBoundingClientRect();
  contextMenu.style.left = Math.max(6, Math.min(x, window.innerWidth - rect.width - 6)) + "px";
  contextMenu.style.top = Math.max(6, Math.min(y, window.innerHeight - rect.height - 6)) + "px";
}

function closeContextMenu() {
  contextMenu.hidden = true;
  menuPath = null;
}

async function runContextCommand(cmd, path, secret) {
  switch (cmd) {
    case "new": openAdd(); break;
    case "create-folder":
      openCreateFolder(path || "");
      break;
    case "refresh":
      await refreshStore("Refreshing vault…");
      toast("Vault refreshed");
      break;
    case "settings":
      await openSettings();
      break;
    case "folder-add":
      if (path) openAdd(path);
      break;
    case "folder-rename":
      if (path) openRename(path, true);
      break;
    case "folder-delete":
      if (path) openDelete(path, true);
      break;
    case "copy-password":
      await copyText((secret || await PassClient.show(path, state.info?.storeDir)).password);
      break;
    case "copy-extra": {
      const { extra } = secret || await PassClient.show(path, state.info?.storeDir);
      if (extra) await copyText(extra);
      else toast("No extra information", true);
      break;
    }
    case "otp": {
      if (state.selected !== path || !state.secret) await selectEntry(path);
      const result = await PassClient.otp(path);
      if (state.selected !== path) return;
      $("#otp-value").textContent = result.otp || "—";
      break;
    }
    case "otp-clip": {
      const { otp } = await PassClient.otp(path);
      await copyText(otp);
      break;
    }
    case "edit":
      state.selected = path;
      state.secret = secret;
      state.editing = true;
      state.revealed = true;
      renderDetail();
      $("#field-password").focus();
      break;
    case "cancel":
      state.editing = false;
      renderDetail();
      break;
    case "save": {
      const password = $("#field-password").value;
      const extra = $("#field-extra").value;
      const value = extra ? password + "\n" + extra : password;
      await PassClient.insert(path, value, true);
      state.editing = false;
      state.secret = { password, extra, raw: value };
      await loadEntries();
      toast("Saved " + path);
      await maybeAutoPush();
      break;
    }
    case "append": {
      const line = window.prompt("Line to append to " + path);
      if (line !== null && line.trim()) {
        await PassClient.append(path, line);
        if (state.selected === path) await selectEntry(path, true);
        else await loadEntries();
        toast("Line appended");
        await maybeAutoPush();
      }
      break;
    }
    case "rename":
      if (path) openRename(path);
      break;
    case "delete":
      if (path) openDelete(path, false);
      break;
  }
}

contextMenu.addEventListener("click", (event) => {
  const btn = event.target.closest("button[data-cmd]");
  if (!btn) return;
  const cmd = btn.dataset.cmd;
  const path = menuPath;
  const secret = state.selected === path ? state.secret : null;
  closeContextMenu();
  guard(() => runContextCommand(cmd, path, secret));
});

$("#tree").addEventListener("contextmenu", (event) => {
  event.preventDefault(); // always suppress the browser's native menu here
  const entry = event.target.closest("button.entry");
  if (entry) {
    openContextMenu(event.clientX, event.clientY, entry.dataset.path, "entry");
    return;
  }
  const folder = event.target.closest("details[data-path]");
  if (folder) {
    openContextMenu(event.clientX, event.clientY, folder.dataset.path, "folder");
    return;
  }
  openContextMenu(event.clientX, event.clientY, null, "general");
});
document.addEventListener("click", (event) => {
  if (!contextMenu.hidden && !event.target.closest("#context-menu")) closeContextMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeContextMenu();
});
window.addEventListener("blur", closeContextMenu);

API.runtime.onMessage.addListener((message) => {
  if (message?.type === "pass:connection-error") {
    toast(message.error, true);
  } else if (message?.type === "pass:vault-changed" && !state.dirty?.password && !state.dirty?.extra) {
    guard(refreshStore);
  }
});

/* ------------------------------------------------------------------ init */

document.addEventListener("input", (event) => UI.markRequired(event.target));
document.addEventListener("change", (event) => UI.markRequired(event.target));

async function showShortcutTip() {
  try {
    const commands = await API.commands?.getAll?.();
    const shortcut = commands?.find((command) => command.name === "open-manager")?.shortcut;
    if (!shortcut) return;
    const keys = shortcut.split("+").map((key) => {
      const kbd = document.createElement("kbd");
      kbd.textContent = key.trim();
      return kbd;
    });
    const container = $("#shortcut-keys");
    for (const key of keys) {
      if (container.childNodes.length) container.append("+");
      container.append(key);
    }
    $("#shortcut-tip").hidden = false;
  } catch (_) {
    // Leave the tip hidden if the browser cannot report the active shortcut.
  }
}

showShortcutTip();
guard(async () => {
  const settings = await Settings.get();
  applyTheme(settings.theme);
  const entry = await guard(() => UI.takeManagerEntry());
  await refreshStore();
  if (!entry) return;
  if (entry.storeDir !== state.info?.storeDir || !entryExists(entry.path)) {
    toast("That entry is no longer available in the current vault.", true);
    return;
  }
  await selectEntry(entry.path);
  $("#tree .entry.selected")?.scrollIntoView({ block: "nearest" });
});

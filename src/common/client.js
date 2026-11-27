/* Shared wrapper around the background page's native host bridge. */
"use strict";

const PassClient = {
  async call(action, params = {}) {
    let response;
    try {
      response = await API.runtime.sendMessage(
        Object.assign({ type: "pass", action }, params)
      );
    } catch (err) {
      throw new Error("Cannot reach the extension background page: " + err.message);
    }
    if (!response) throw new Error("No response from the password store bridge.");
    if (!response.ok) throw new Error(response.error || "Unknown password store error");
    return response.data;
  },

  list() { return this.call("list"); },
  createFolder(parent, name, storeDir) { return this.call("createFolder", { parent, name, storeDir }); },
  info() { return this.call("info"); },
  show(name, storeDir) { return this.call("show", { name, storeDir }); },
  otp(name) { return this.call("otp", { name }); },
  entryExists(name, storeDir) { return this.call("entryExists", { name, storeDir }); },
  insert(name, value, force = false, storeDir) {
    return this.call("insert", { name, value, force, storeDir });
  },
  append(name, value) { return this.call("append", { name, value }); },
  remove(name, recursive = false, force = true) {
    return this.call("remove", { name, recursive, force });
  },
  rename(src, dest, force = true) { return this.call("rename", { src, dest, force }); },
  copyEntry(src, dest, force = true) { return this.call("copyEntry", { src, dest, force }); },
  find(query) { return this.call("find", { query }); },
  grep(query, options = {}) { return this.call("grep", { query, ...options }); },
  init(fingerprint, storeDir) { return this.call("init", { fingerprint, storeDir }); },
  git(command, optional = false) { return this.call("git", { args: [command], optional }); },
  gitRemote() { return this.call("gitRemote"); },
  setGitRemote(url, storeDir, newStoreDir) {
    return this.call("setGitRemote", { url, storeDir, newStoreDir });
  },
  chooseStore() { return this.call("chooseStore", { pickOnly: true }); },
  setStore(path) { return this.call("setStore", { path }); },
  gpgStatus() { return this.call("gpgStatus"); }
};

if (typeof module !== "undefined") module.exports = PassClient;

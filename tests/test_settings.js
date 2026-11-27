/* Unit test for common/settings.js with a mocked storage API. */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const store = {};
const sandbox = {
  console,
  API: {
    storage: {
      local: {
        async get(keys) {
          const result = {};
          for (const key of [].concat(keys)) {
            if (key in store) result[key] = store[key];
          }
          return result;
        },
        async set(values) {
          Object.assign(store, values);
        }
      }
    }
  }
};

const file = path.join(__dirname, "..", "src", "common", "settings.js");
const Settings = vm.runInNewContext(fs.readFileSync(file, "utf8") + "\nSettings;", sandbox);

(async () => {
  const initial = JSON.parse(JSON.stringify(await Settings.get()));
  assert.deepStrictEqual(initial, { autoPush: false, autoPull: false, sidebarWidth: 310, theme: "system" });
  store.passSettings = { sidebarWidth: 360, theme: "system" };
  assert.strictEqual((await Settings.get()).theme, "system");
  store.passSettings.theme = "invalid";
  assert.strictEqual((await Settings.get()).theme, "system");
  store.passSettings.theme = "dark";
  assert.strictEqual((await Settings.get()).theme, "dark");
  const updated = await Settings.update({ theme: "light", autoPush: true, autoPull: true });
  assert.strictEqual(updated.theme, "light");
  const reread = await Settings.get();
  assert.strictEqual(reread.sidebarWidth, 360);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(store.passSettings)), {
    autoPush: true, autoPull: true, sidebarWidth: 360, theme: "light",
  });
  console.log("Settings tests passed.");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

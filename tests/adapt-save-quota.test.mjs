import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openBrowser } from "../.agents/skills/easygame/scripts/adapt/validate.mjs";

const browser = await openBrowser();
test.after(() => browser?.close());
const origin = "https://quota.easygame.invalid";
const modules = new Map(["save-store.mjs", "idb-save-store.mjs"].map(name => [
  `/${name}`, readFileSync(new URL(`../.agents/skills/easygame/scripts/adapt/${name}`, import.meta.url))
]));

function browserTest(name, run) {
  test(name, { timeout: 20000 }, async t => {
    if (!browser) {
      assert.notEqual(process.env.EASYGAME_REQUIRE_BROWSER, "1", "Install playwright-core and Chromium");
      return t.skip("Optional playwright-core or Chromium missing");
    }
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    await page.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
      if (!modules.has(path)) return route.abort();
      return route.fulfill({ contentType: "text/javascript", body: modules.get(path) });
    });
    await page.goto(origin);
    await run(page);
  });
}

const old = ' \n{ "version":1, "data":{"coins":7} }\t';
const current = '{"version":2,"data":{"balance":7}}';
const damaged = "{broken\n";
const cases = [
  { state: "migrated", seed: { p: old, "p.bak": current, "p.corrupt": "prior" }, archive: "p.bak" },
  { state: "recovered", seed: { p: damaged, "p.bak": old, "p.corrupt": "prior" }, archive: "p.corrupt" }
];

for (const scenario of cases) {
  browserTest(`localStorage ${scenario.state}: real quota failure on archive and primary, then retry`, async page => {
    const result = await page.evaluate(async ({ seed, archive }) => {
      const { createSaveStore } = await import("/save-store.mjs");
      const chunk = " ".repeat(128 * 1024);
      seed.p += chunk + chunk.slice(0, chunk.length / 2);
      for (const [key, raw] of Object.entries(seed)) localStorage.setItem(key, raw);
      const data = { balance: 7, inventory: chunk.repeat(6) };
      const writes = [];
      // Trace successful native writes only; all limits and errors come from Chromium.
      const storage = {
        getItem: key => localStorage.getItem(key),
        setItem(key, raw) {
          localStorage.setItem(key, raw);
          writes.push(key);
        },
        removeItem: key => localStorage.removeItem(key)
      };
      const preview = createSaveStore({
        storage, key: "p", version: 2,
        migrations: { 1: ({ coins }) => ({ balance: coins, inventory: data.inventory }) },
        validate: value => value.balance === 7
      }).load();
      const fillers = [];
      try {
        while (fillers.length < 128) {
          const key = `fill:${fillers.length}`;
          localStorage.setItem(key, chunk);
          fillers.push(key);
        }
        throw new Error("Did not reach localStorage quota");
      } catch (error) {
        if (error.name !== "QuotaExceededError") throw error;
      }
      function attempt() {
        try { preview.commit(); }
        catch (error) {
          const intact = Object.entries(seed).every(([k, raw]) => localStorage.getItem(k) === raw);
          return { error: error.name, writes: writes.splice(0), intact };
        }
        throw new Error("Unexpected commit under quota pressure");
      }
      // Less than one chunk free: even the 1.5-chunk archive cannot fit.
      const full = attempt();
      localStorage.removeItem(fillers.pop());
      localStorage.removeItem(fillers.pop());
      // The archive now fits, but the six-chunk primary requires rollback.
      const partial = attempt();
      for (const key of fillers) localStorage.removeItem(key);
      const saved = preview.commit();
      const expected = { ...seed, [archive]: seed.p, p: JSON.stringify({ version: 2, data }) };
      const correct = Object.entries(expected).every(([k, raw]) => localStorage.getItem(k) === raw);
      return { state: preview.state, full, partial, saved, correct };
    }, scenario);
    assert.deepEqual(result, {
      state: scenario.state,
      full: { error: "QuotaExceededError", writes: [], intact: true },
      partial: { error: "QuotaExceededError", writes: [scenario.archive, scenario.archive], intact: true },
      saved: true, correct: true
    });
  });
}

async function prepareOrdered({ state, seed }) {
  const { createIndexedSaveStore, createIndexedSaveSlot, saveSlotKey } = await import("/idb-save-store.mjs");
  const open = () => new Promise((resolve, reject) => {
    const req = indexedDB.open("game", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("slots");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const db = await open(), observer = await open();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("slots", "readwrite");
    const slots = tx.objectStore("slots");
    for (const [key, raw] of Object.entries(seed)) slots.put(raw, key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  const read = () => new Promise((resolve, reject) => {
    const tx = observer.transaction("slots");
    const slots = tx.objectStore("slots");
    const keys = slots.getAllKeys(), values = slots.getAll();
    tx.oncomplete = () => resolve(Object.fromEntries(keys.result.map((k, i) => [k, values.result[i]])));
    tx.onabort = () => reject(tx.error);
  });
  // Repeated padding compresses below the quota in Chromium's IndexedDB.
  const inventory = Array.from({ length: 24 }, () =>
    btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32768))))).join("");
  const data = { balance: state === "ok" ? 99 : 7, inventory };
  const options = {
    db, store: "slots", key: "p", version: 2, ordered: true,
    migrations: { 1: ({ coins }) => ({ balance: coins, inventory }) },
    validate: value => Number.isInteger(value.balance)
  };
  const target = state === "ready" && createIndexedSaveSlot({ ...options, namespace: "game", slot: "one" });
  const preview = target ? await target.previewImport({ key: "p" }) : await createIndexedSaveStore(options).load();
  const ticket = state === "ok" ? await preview.beginSave() : null;
  const commit = ticket ? () => ticket.commit(data) : preview.commit;
  // A ticket reservation is a separate, already committed revision.
  const before = await read();
  const error = await commit().catch(e => e.name);
  const after = await read();
  window.retry = async () => {
    const saved = await commit();
    if (target) {
      const key = saveSlotKey("game", "one");
      const { [key]: primary, ...metadata } = await read();
      const loaded = await target.load();
      return { saved, correct: loaded.state === "ok" && loaded.data.inventory === inventory &&
        loaded.data.balance === 7 && JSON.parse(primary).version === 2, metadata, key };
    }
    const { p, ...metadata } = await read();
    return { saved, correct: p === JSON.stringify({ version: 2, data }), metadata };
  };
  return { state: preview.state, before, error, after };
}

for (const scenario of [
  ...cases,
  { state: "ready", seed: { p: old, "p.bak": current, "p.corrupt": damaged } },
  { state: "ok", seed: { p: current, "p.bak": old, "p.corrupt": damaged }, archive: "p.bak" }
]) {
  browserTest(`ordered IndexedDB ${scenario.state}: Chromium rejects over-quota transaction, then retry`, async page => {
    const session = await page.context().newCDPSession(page);
    const seed = { ...scenario.seed, "p.rev": "4" };
    // Set the limit before opening the database so initial writes cannot
    // cache a larger quota. CDP changes the limit, not the request results.
    await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 256 * 1024 });
    try {
      const result = await page.evaluate(prepareOrdered, { state: scenario.state, seed });
      assert.equal(result.state, scenario.state);
      assert.equal(result.error, "QuotaExceededError");
      assert.equal(result.before["p.rev"], scenario.state === "ok" ? "5" : "4");
      for (const [key, raw] of Object.entries(scenario.seed)) assert.equal(result.before[key], raw);
      assert.deepEqual(result.after, result.before);
    } finally {
      await session.send("Storage.overrideQuotaForOrigin", { origin });
    }
    const { saved, correct, metadata, key } = await page.evaluate(() => window.retry());
    assert.equal(saved, true);
    assert.equal(correct, true);
    if (scenario.state === "ready") {
      assert.deepEqual(metadata, { ...seed, [`${key}.rev`]: "1", [`${key}.schema`]: "2" });
      return;
    }
    assert.equal(metadata["p.rev"], scenario.state === "ok" ? "6" : "5");
    const expected = { ...seed, [scenario.archive]: seed.p };
    assert.equal(metadata["p.bak"], expected["p.bak"]);
    assert.equal(metadata["p.corrupt"], expected["p.corrupt"]);
    if (Object.hasOwn(metadata, "p.schema")) assert.equal(metadata["p.schema"], "2");
  });
}

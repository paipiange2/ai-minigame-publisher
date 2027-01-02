import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openBrowser } from "../.agents/skills/easygame/scripts/adapt/validate.mjs";

const browser = await openBrowser();
test.after(() => browser?.close());
const modules = new Map(["save-store.mjs", "idb-save-store.mjs"].map(name => [
  `/${name}`, readFileSync(new URL(`../.agents/skills/easygame/scripts/adapt/${name}`, import.meta.url))
]));
const old = ' \n{ "version":1, "data": {"coins":7} }\t';
const latest = '{"version":2,"data":{"balance":7}}';
const newer = '{"version":2,"data":{"balance":99}}';
const broken = "{bad\n";

function browserTest(name, run) {
  test(name, { timeout: 20000 }, async t => {
    if (!browser) {
      assert.notEqual(process.env.EASYGAME_REQUIRE_BROWSER, "1", "Install playwright-core and Chromium");
      return t.skip("Optional playwright-core or Chromium missing");
    }
    const context = await browser.newContext();
    t.after(() => context.close());
    await context.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
      if (!modules.has(path)) return route.abort();
      return route.fulfill({ contentType: "text/javascript", body: modules.get(path) });
    });
    async function openPage() {
      const page = await context.newPage();
      await page.goto("https://saves.easygame.invalid/");
      await page.evaluate(setup, { old, latest, newer, broken });
      return page;
    }
    await run(await openPage(), openPage);
  });
}

async function setup(fixtures) {
  const { createIndexedSaveStore, createIndexedSaveSlot, saveSlotKey } = await import("/idb-save-store.mjs");
  const open = () => new Promise((resolve, reject) => {
    const req = indexedDB.open("game", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("slots");
      req.result.createObjectStore("inline", { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const db = await open(), other = await open();
  const load = (options = {}) => createIndexedSaveStore({
    db, store: "slots", key: "p", version: 2,
    migrations: { 1: ({ coins }) => ({ balance: coins }) },
    validate: data => Number.isInteger(data?.balance), ...options
  }).load();
  const loadV1 = () => load({ ordered: true, version: 1, validate: data => Number.isInteger(data?.coins) });
  const access = view => ({ state: view.state, beginSave: "beginSave" in view, clear: "clear" in view });
  // The second connection observes only committed data.
  const write = (entries, reset = true) => new Promise((resolve, reject) => {
    const tx = other.transaction("slots", "readwrite");
    const slots = tx.objectStore("slots");
    if (reset) slots.clear();
    for (const [key, value] of Object.entries(entries)) slots.put(value, key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  const read = () => new Promise((resolve, reject) => {
    const tx = other.transaction("slots");
    const slots = tx.objectStore("slots");
    const keys = slots.getAllKeys(), values = slots.getAll();
    tx.oncomplete = () => resolve(Object.fromEntries(keys.result.map((k, i) => [k, values.result[i]])));
    tx.onabort = () => reject(tx.error);
  });
  function observePuts(onSuccess, onAbort) {
    const transaction = db.transaction.bind(db);
    db.transaction = (...args) => {
      const tx = transaction(...args);
      if (tx.mode !== "readwrite") return tx;
      const slots = tx.objectStore("slots");
      const put = slots.put.bind(slots);
      slots.put = (value, key) => {
        const req = put(value, key);
        req.addEventListener("success", () => onSuccess(key, slots));
        return req;
      };
      if (onAbort) tx.addEventListener("abort", onAbort);
      return tx;
    };
  }
  async function abortAndRetry(action) {
    let staged, error;
    observePuts((key, slots) => {
      if (key !== "p.schema") return;
      // Inspect all queued writes in this transaction before forcing rollback.
      const keys = slots.getAllKeys(), values = slots.getAll();
      values.onsuccess = () => {
        staged = Object.fromEntries(keys.result.map((k, i) => [k, values.result[i]]));
        slots.transaction.abort();
      };
    });
    try { await action(); } catch (e) { error = e.name; }
    finally { delete db.transaction; }
    return { staged, error, rolledBack: await read(), retry: await action(), after: await read() };
  }
  function holdCommit(preview, count) {
    const succeeded = [];
    return new Promise((resolve, reject) => {
      observePuts((key, slots) => {
        succeeded.push(key);
        if (succeeded.length !== count) return;
        const keys = slots.getAllKeys(), values = slots.getAll();
        values.onsuccess = () => {
          // Keep one native request pending until Playwright closes this tab.
          // No explicit abort: destroying the page must roll back the writes.
          function holdOpen() {
            slots.get("p").onsuccess = holdOpen;
          }
          holdOpen();
          const records = Object.fromEntries(keys.result.map((k, i) => [k, values.result[i]]));
          resolve({ state: preview.state, succeeded, records });
        };
      });
      preview.commit().then(() => reject(new Error("Commit finished before tab close")), reject);
    });
  }
  function slot(name, version = 2, namespace = "玩家:/%🎮") {
    const key = saveSlotKey(namespace, name);
    const { load, previewImport } = createIndexedSaveSlot({
      db, store: "slots", namespace, slot: name, version,
      validate: data => Number.isInteger(version === 1 ? data?.coins : data?.balance),
      migrations: { 1: ({ coins }) => ({ balance: coins }) }
    });
    async function save(amount) {
      const ticket = await (await load()).beginSave();
      const saved = await ticket.commit(version === 1 ? { coins: amount } : { balance: amount });
      if (!saved) throw new Error(`Failed to seed slot ${name}`);
      return (await read())[key];
    }
    return { key, load, save, previewImport };
  }
  window.game = { ...fixtures, db, other, load, loadV1, access, write, read, observePuts, abortAndRetry,
    holdCommit, slot, saveSlotKey };
}

function checkedSave(raw, version, data) {
  const envelope = JSON.parse(raw);
  assert.match(envelope.checksum, /^sha256:[0-9a-f]{64}$/i);
  assert.deepEqual(envelope, { version, data, checksum: envelope.checksum });
  return envelope.checksum;
}

function assertImported(records, seed, key, balance = 7) {
  checkedSave(records[key], 2, { balance });
  assert.deepEqual(records, { ...seed, [key]: records[key], [`${key}.rev`]: "1", [`${key}.schema`]: "2" });
}

function reviewImport(page, key = "p", external = false) {
  return page.evaluate(async ({ key, external }) => {
    const target = game.slot("a");
    game.review = await target.previewImport(external ? { key, storage: localStorage } : { key });
    return { target: target.key, state: game.review.state, data: game.review.data };
  }, { key, external });
}

browserTest("import: preview current, migrated and recovered data without rotating the source; commit once", async page => {
  for (const [state, seed] of [
    ["ready", { p: latest, "p.rev": "8", "p.schema": "2" }],
    ["ready", { p: old, "p.bak": newer, "p.corrupt": broken, "p.rev": "6", "p.schema": "1" }],
    ["recovered", { p: broken, "p.bak": old, "p.corrupt": "prior" }],
    ["recovered", { "p.bak": latest }]
  ]) {
    await page.evaluate(seed => game.write(seed), seed);
    const preview = await reviewImport(page);
    assert.equal(preview.state, state);
    assert.deepEqual(preview.data, { balance: 7 });
    assert.deepEqual(await page.evaluate(() => game.read()), seed);
    const result = await page.evaluate(async () => {
      game.review.data.balance = 99;
      const commits = await Promise.all([game.review.commit(), game.review.commit()]);
      commits.push(await game.review.commit());
      const { state, data } = await game.slot("a").load();
      return { commits, state, data };
    });
    assert.deepEqual(result, { commits: [true, false, false], state: "ok", data: { balance: 7 } });
    assertImported(await page.evaluate(() => game.read()), seed, preview.target);
  }
});

browserTest("import: empty is a no-op; invalid, future, checksummed and reserved sources are blocked", async page => {
  const checked = await page.evaluate(() => game.slot("other").save(7));
  const future = '{"version":3,"data":{"balance":42}}';
  for (const [seed, state, key] of [
    [{}, "empty"], [{ p: broken, "p.bak": "?" }, "blocked"],
    [{ p: '{"version":2,"data":{"balance":"7"}}' }, "blocked"],
    [{ p: { version: 2, data: { balance: 7 } } }, "blocked"],
    [{ p: future, "p.bak": latest }, "blocked"], [{ p: latest, "p.bak": future }, "blocked"],
    [{ p: latest, "p.schema": "3" }, "blocked"],
    [{ p: checked }, "blocked"], [{ p: broken, "p.bak": checked }, "blocked"],
    [{ "easygame:slot:legacy": latest }, "blocked", "easygame:slot:legacy"]
  ]) {
    await page.evaluate(seed => game.write(seed), seed);
    const preview = await reviewImport(page, key);
    assert.equal(preview.state, state);
    assert.equal(preview.data, null);
    const commit = page.evaluate(() => game.review.commit());
    if (state === "empty") assert.equal(await commit, false);
    else await assert.rejects(commit);
    assert.deepEqual(await page.evaluate(() => game.read()), seed);
  }
});

browserTest("import: each destination key invalidates an open preview and prevents a fresh import, even after clear", async (page, openPage) => {
  const peer = await openPage();
  const seed = { p: latest };
  for (const [suffix, raw] of [["", newer], [".bak", old], [".corrupt", ""], [".rev", "1"], [".schema", "2"]]) {
    await page.evaluate(seed => game.write(seed), seed);
    const { state, target } = await reviewImport(page);
    assert.equal(state, "ready");
    const change = { [target + suffix]: raw };
    await peer.evaluate(change => game.write(change, false), change);
    await assert.rejects(page.evaluate(() => game.review.commit()));
    assert.deepEqual(await reviewImport(page), { target, state: "occupied", data: null });
    await assert.rejects(page.evaluate(() => game.review.commit()));
    assert.deepEqual(await peer.evaluate(() => game.read()), { ...seed, ...change });
  }
  const cleared = await peer.evaluate(async seed => {
    await game.write(seed);
    const slot = game.slot("a");
    await slot.save(12);
    await (await slot.load()).clear();
    return game.read();
  }, seed);
  const preview = await reviewImport(page);
  assert.equal(preview.state, "occupied");
  assert.equal(preview.data, null);
  await assert.rejects(page.evaluate(() => game.review.commit()));
  assert.deepEqual(await peer.evaluate(() => game.read()), cleared);
});

browserTest("import: two tabs preview different sources for the same empty slot; only one can commit", async (page, openPage) => {
  const peer = await openPage();
  const seed = { p: old, q: newer };
  await page.evaluate(seed => game.write(seed), seed);
  const [a, b] = await Promise.all([reviewImport(page), reviewImport(peer, "q")]);
  assert.deepEqual([a.state, b.state], ["ready", "ready"]);
  const results = await Promise.allSettled([page, peer].map(tab => tab.evaluate(() => game.review.commit())));
  const winner = results.findIndex(r => r.status === "fulfilled" && r.value === true);
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].status, "rejected");
  assertImported(await page.evaluate(() => game.read()), seed, a.target, winner === 0 ? 7 : 99);
});

const legacyChanges = { p: newer, "p.bak": newer, "p.corrupt": "changed", "p.rev": "2", "p.schema": "2" };

browserTest("import: another tab changing any of the five IndexedDB source keys invalidates the review", async (page, openPage) => {
  const peer = await openPage();
  const seed = { p: old, "p.bak": latest, "p.corrupt": broken, "p.rev": "1", "p.schema": "1" };
  for (const [key, value] of Object.entries(legacyChanges)) {
    await page.evaluate(seed => game.write(seed), seed);
    assert.equal((await reviewImport(page)).state, "ready");
    await peer.evaluate(change => game.write(change, false), { [key]: value });
    await assert.rejects(page.evaluate(() => game.review.commit()), /changed/);
    assert.deepEqual(await peer.evaluate(() => game.read()), { ...seed, [key]: value });
  }
});

browserTest("import: localStorage is checked after waiting for the destination lock; recovery leaves both sources intact", async page => {
  const seed = { p: broken, "p.bak": old, "p.corrupt": "prior", "p.rev": "1", "p.schema": "1" };
  const decoy = { p: newer };
  await page.evaluate(seed => game.write(seed), decoy);
  for (const [key, value] of Object.entries(legacyChanges)) {
    await page.evaluate(seed => {
      for (const [key, value] of Object.entries(seed)) localStorage.setItem(key, value);
    }, seed);
    const preview = await reviewImport(page, "p", true);
    assert.equal(preview.state, "recovered");
    assert.deepEqual(preview.data, { balance: 7 });
    const result = await page.evaluate(async ([key, value]) => {
      // This earlier transaction owns the store until its request callback
      // returns, so the external change lands after commit() but before any put.
      const lock = game.other.transaction("slots", "readwrite");
      lock.objectStore("slots").get("p").onsuccess = () => localStorage.setItem(key, value);
      const error = await game.review.commit().catch(e => e.message);
      return { error, external: { ...localStorage }, db: await game.read() };
    }, [key, value]);
    assert.match(result.error, /changed/);
    assert.deepEqual(result.external, { ...seed, [key]: value });
    assert.deepEqual(result.db, decoy);
  }
  await page.evaluate(seed => {
    for (const [key, value] of Object.entries(seed)) localStorage.setItem(key, value);
  }, seed);
  const { target } = await reviewImport(page, "p", true);
  assert.equal(await page.evaluate(() => game.review.commit()), true);
  assert.deepEqual(await page.evaluate(() => ({ ...localStorage })), seed);
  assertImported(await page.evaluate(() => game.read()), decoy, target);
});

browserTest("import: closing the writer after all three puts rolls back; reopening can import again", async (writer, openPage) => {
  const observer = await openPage();
  const seed = { p: broken, "p.bak": old, "p.rev": "8", "p.schema": "1" };
  await observer.evaluate(seed => game.write(seed), seed);
  const { target } = await reviewImport(writer);
  const staged = await writer.evaluate(() => game.holdCommit(game.review, 3));
  await writer.close();
  assert.ok(writer.isClosed());
  assert.equal(staged.state, "recovered");
  assert.deepEqual(staged.succeeded.sort(), [target, `${target}.rev`, `${target}.schema`].sort());
  assertImported(staged.records, seed, target);
  assert.deepEqual(await observer.evaluate(() => game.read()), seed);

  const reopened = await openPage();
  assert.equal((await reviewImport(reopened)).state, "recovered");
  assert.equal(await reopened.evaluate(() => game.review.commit()), true);
  assert.deepEqual(await observer.evaluate(() => game.read()), staged.records);
});

browserTest("slots: names and namespaces cannot alias another slot or any reserved suffix", async page => {
  const pairs = [
    ...["a", "A", "a.bak", "a.corrupt", "a.schema", "a.rev", "__proto__", "x/y", "x%2Fy", "存档 :🎮"]
      .map(name => ["game", name]),
    ["Game", "a"], ["game:x", "y"], ["game", "x:y"], ["game/x", "y"]
  ];
  const keys = await page.evaluate(pairs => pairs.map(pair => game.saveSlotKey(...pair)), pairs);
  for (const key of keys) {
    assert.equal(typeof key, "string");
    assert.ok(key.length);
  }
  const reserved = keys.flatMap(key => ["", ".bak", ".corrupt", ".schema", ".rev"].map(suffix => key + suffix));
  assert.equal(new Set(reserved).size, reserved.length);
  for (const pair of [["", "a"], ["game", ""], [1, "a"], ["game", null]]) {
    await assert.rejects(page.evaluate(pair => game.saveSlotKey(...pair), pair));
  }
});

browserTest("slots: two tabs independently rotate a and a.bak, and clearing a preserves its sibling", async (page, openPage) => {
  const peer = await openPage();
  const start = async (tab, name) => tab.evaluate(async name => {
    const slot = game.slot(name);
    return { key: slot.key, raw: await slot.save(7) };
  }, name);
  const [a, b] = await Promise.all([start(page, "a"), start(peer, "a.bak")]);
  assert.notEqual(checkedSave(a.raw, 2, { balance: 7 }), checkedSave(b.raw, 2, { balance: 7 }));
  const [nextA, nextB] = await Promise.all([
    page.evaluate(() => game.slot("a").save(8)),
    peer.evaluate(() => game.slot("a.bak").save(9))
  ]);
  checkedSave(nextA, 2, { balance: 8 });
  checkedSave(nextB, 2, { balance: 9 });
  const records = await peer.evaluate(() => game.read());
  for (const [slot, raw] of [[a, nextA], [b, nextB]]) {
    assert.equal(records[slot.key], raw);
    assert.equal(records[`${slot.key}.bak`], slot.raw);
    assert.equal(records[`${slot.key}.schema`], "2");
    assert.equal(records[`${slot.key}.rev`], "4");
  }
  assert.equal(await page.evaluate(async () => (await game.slot("a").load()).clear()), true);
  delete records[a.key];
  delete records[`${a.key}.bak`];
  records[`${a.key}.rev`] = "5";
  assert.deepEqual(await peer.evaluate(() => game.read()), records);
});

browserTest("slots: swapped valid envelopes recover only from their own backups and archive the exact swap", async (page, openPage) => {
  const peer = await openPage();
  const { a, b, swapped } = await page.evaluate(async () => {
    const a = game.slot("a"), b = game.slot("a.bak");
    await a.save(1);
    await b.save(2);
    const primaryA = await a.save(11), primaryB = await b.save(22);
    await game.write({ [a.key]: primaryB, [b.key]: primaryA }, false);
    return { a: a.key, b: b.key, swapped: await game.read() };
  });
  const review = (tab, name) => tab.evaluate(async name => {
    game.review = await game.slot(name).load();
    return { ...game.access(game.review), data: game.review.data };
  }, name);
  const recovery = balance => ({ state: "recovered", beginSave: false, clear: false, data: { balance } });
  assert.deepEqual(await review(page, "a"), recovery(1));
  assert.deepEqual(await review(peer, "a.bak"), recovery(2));
  assert.deepEqual(await page.evaluate(() => game.read()), swapped);
  assert.deepEqual(await Promise.all([
    page.evaluate(() => game.review.commit()), peer.evaluate(() => game.review.commit())
  ]), [true, true]);
  const expected = { ...swapped };
  for (const key of [a, b]) {
    expected[key] = swapped[`${key}.bak`];
    expected[`${key}.corrupt`] = swapped[key];
    expected[`${key}.rev`] = "5";
  }
  assert.deepEqual(await peer.evaluate(() => game.read()), expected);
});

browserTest("slots: missing checksums, two damaged copies and a foreign backup block all writes", async page => {
  const { key, raw, foreign } = await page.evaluate(async () => {
    const { key, save } = game.slot("a");
    return { key, raw: await save(7), foreign: await game.slot("b").save(8) };
  });
  const tampered = balance => JSON.stringify({ ...JSON.parse(raw), data: { balance } });
  for (const [primary, backup] of [[latest], [tampered(8), tampered(9)], [tampered(8), latest], [latest, foreign]]) {
    const seed = { [key]: primary, [`${key}.schema`]: "2", [`${key}.rev`]: "4" };
    if (backup !== undefined) seed[`${key}.bak`] = backup;
    const result = await page.evaluate(async seed => {
      await game.write(seed);
      const view = await game.slot("a").load();
      const rejected = await view.commit().then(() => false, () => true);
      return { ...game.access(view), data: view.data, rejected, after: await game.read() };
    }, seed);
    assert.deepEqual(result, {
      state: "blocked", data: null, beginSave: false, clear: false, rejected: true, after: seed
    });
  }
});

browserTest("slots: a valid numeric edit triggers recovery; a stale review cannot replace newer progress", async (page, openPage) => {
  const peer = await openPage();
  const { key, backup, damaged, state, data } = await page.evaluate(async () => {
    const { key, save, load } = game.slot("存档 :🎮");
    const backup = await save(7);
    const envelope = JSON.parse(await save(8));
    envelope.data.balance = 999;
    const damaged = JSON.stringify(envelope);
    await game.write({ [key]: damaged }, false);
    game.review = await load();
    return { key, backup, damaged, state: game.review.state, data: game.review.data };
  });
  assert.deepEqual({ state, data }, { state: "recovered", data: { balance: 7 } });
  assert.equal(await peer.evaluate(async () => (await game.slot("存档 :🎮").load()).commit()), true);
  const restored = await page.evaluate(() => game.read());
  assert.equal(restored[key], backup);
  assert.equal(restored[`${key}.bak`], backup);
  assert.equal(restored[`${key}.corrupt`], damaged);
  const updated = await peer.evaluate(async () => {
    await game.slot("存档 :🎮").save(42);
    await game.slot("存档 :🎮.bak").save(99);
    return game.read();
  });
  checkedSave(updated[key], 2, { balance: 42 });
  await assert.rejects(page.evaluate(() => game.review.commit()), /changed/);
  assert.deepEqual(await page.evaluate(() => game.read()), updated);
});

browserTest("slots: migration rejects a newer v1 save, then upgrades the winner and preserves its signed backup", async (v1, openPage) => {
  const v2 = await openPage();
  const key = await v1.evaluate(async () => {
    const slot = game.slot("a", 1);
    await slot.save(7);
    return slot.key;
  });
  const preview = () => v2.evaluate(async () => {
    game.review = await game.slot("a").load();
    return { state: game.review.state, data: game.review.data };
  });
  assert.deepEqual(await preview(), { state: "migrated", data: { balance: 7 } });
  const winner = await v1.evaluate(() => game.slot("a", 1).save(99));
  checkedSave(winner, 1, { coins: 99 });
  const before = await v1.evaluate(() => game.read());
  await assert.rejects(v2.evaluate(() => game.review.commit()), /changed/);
  assert.deepEqual(await v2.evaluate(() => game.read()), before);

  assert.deepEqual(await preview(), { state: "migrated", data: { balance: 99 } });
  const sibling = await v1.evaluate(async () => {
    await game.slot("a.bak").save(12);
    return game.read();
  });
  assert.equal(await v2.evaluate(() => game.review.commit()), true);
  const after = await v1.evaluate(() => game.read());
  checkedSave(after[key], 2, { balance: 99 });
  assert.deepEqual(after, {
    ...sibling, [key]: after[key], [`${key}.bak`]: winner, [`${key}.schema`]: "2", [`${key}.rev`]: "5"
  });
  assert.equal(await v1.evaluate(async () => (await game.slot("a", 1).load()).state), "blocked");
  assert.equal(await v2.evaluate(async () => (await game.slot("a").load()).state), "ok");
});

browserTest("ordered: another tab writing identical bytes invalidates an old ticket and its preview", async (page, openPage) => {
  const peer = await openPage();
  const seed = { p: latest, "p.bak": latest, "p.corrupt": broken };
  await page.evaluate(async seed => {
    await game.write(seed);
    game.preview = await game.load({ ordered: true });
    game.ticket = await game.preview.beginSave();
  }, seed);
  assert.equal(await peer.evaluate(async () => {
    const current = await game.load({ ordered: true });
    const ticket = await current.beginSave();
    return ticket.commit(current.data);
  }), true);
  const result = await page.evaluate(async () => {
    const oldResult = await game.ticket.commit({ balance: 1 }).catch(e => e.message);
    const retry = await game.preview.beginSave().catch(e => e.message);
    return { oldResult, retry, after: await game.read() };
  });
  assert.match(result.oldResult, /changed/);
  assert.match(result.retry, /changed/);
  assert.deepEqual(result.after, { ...seed, "p.rev": "3", "p.schema": "2" });
});

browserTest("ordered: reject stale and invalid results; snapshot before awaiting and commit once", async page => {
  const result = await page.evaluate(async () => {
    const preview = await game.load({ ordered: true });
    const [first, last] = await Promise.all([preview.beginSave(), preview.beginSave()]);
    const errors = [];
    for (const [ticket, data] of [[first, { balance: 1 }], [last, { balance: "wrong" }],
      [last, { balance: 1, dropped: undefined }]]) {
      errors.push(await ticket.commit(data).catch(e => e.message));
    }
    const before = await game.read();
    const value = { balance: 7 };
    const saved = Promise.all([last.commit(value), last.commit({ balance: 2 })]);
    value.balance = 42;
    return { errors, before, saved: await saved, after: await game.read() };
  });
  assert.deepEqual(result, {
    errors: ["Save superseded", "Invalid save data", "Lossy JSON save"],
    before: { "p.rev": "2" }, saved: [true, false], after: { p: latest, "p.rev": "3", "p.schema": "2" }
  });
});

browserTest("ordered: abort after revision put rolls back primary, backup and counter; retry same ticket", async page => {
  const result = await page.evaluate(async () => {
    await game.write({ p: game.latest, "p.bak": game.old });
    const ticket = await (await game.load({ ordered: true })).beginSave();
    game.observePuts((key, slots) => { if (key === "p.rev") slots.transaction.abort(); });
    const error = await ticket.commit({ balance: 99 }).catch(e => e.name);
    const before = await game.read();
    delete game.db.transaction;
    return { error, before, saved: await ticket.commit({ balance: 99 }), after: await game.read() };
  });
  assert.deepEqual(result, {
    error: "AbortError", before: { p: latest, "p.bak": old, "p.rev": "1" },
    saved: true, after: { p: newer, "p.bak": latest, "p.rev": "2", "p.schema": "2" }
  });
});

browserTest("ordered: future or malformed metadata and newer backups never grant save or clear", async page => {
  for (const [seed, state = "blocked"] of [
    [{ p: latest, "p.rev": "01" }], [{ p: latest, "p.bak": '{"version":3}' }, "ok"],
    [{ p: broken }], [{ p: latest, "p.schema": "3" }], [{ "p.schema": "3" }],
    ...["", "0", "01", "1.0", "-1", "bad", 2, null, undefined].map(value => [{ "p.schema": value }])
  ]) {
    const result = await page.evaluate(async seed => {
      await game.write(seed);
      const view = await game.load({ ordered: true });
      return { ...game.access(view), after: await game.read() };
    }, seed);
    assert.deepEqual(result, { state, beginSave: false, clear: false, after: seed });
  }
  const exhausted = { p: latest, "p.rev": "9007199254740990" };
  await page.evaluate(seed => game.write(seed), exhausted);
  await assert.rejects(page.evaluate(async () => (await game.load({ ordered: true })).beginSave()), /exhausted/);
  assert.deepEqual(await page.evaluate(() => game.read()), exhausted);
});

browserTest("ordered: migration and recovery publish schema only with the reviewed transaction", async page => {
  for (const [state, records, archive] of [
    ["migrated", { p: old }, { "p.bak": old }],
    ["recovered", { p: broken, "p.bak": old }, { "p.bak": old, "p.corrupt": broken }]
  ]) {
    const seed = { ...records, "p.rev": "4", "p.schema": "1" };
    const result = await page.evaluate(async seed => {
      await game.write(seed);
      const view = await game.load({ ordered: true });
      return { ...game.access(view), before: await game.read(), ...await game.abortAndRetry(view.commit) };
    }, seed);
    const expected = { p: latest, ...archive, "p.rev": "5", "p.schema": "2" };
    assert.deepEqual(result, {
      state, beginSave: false, clear: false, before: seed,
      staged: expected, error: "AbortError", rolledBack: seed, retry: true, after: expected
    });
  }
});

browserTest("ordered: clear rolls back all deletions on abort, retries once and retires the session", async page => {
  const seed = { p: latest, "p.bak": old, "p.corrupt": broken, unrelated: 42, "p.rev": "4" };
  const result = await page.evaluate(async seed => {
    await game.write(seed);
    const view = await game.load({ ordered: true });
    const ticket = await view.beginSave();
    const attempt = await game.abortAndRetry(view.clear);
    const stale = await Promise.allSettled([view.beginSave(), ticket.commit({ balance: 99 })]);
    return { ...attempt, again: await view.clear(), stale: stale.map(r => r.status), final: await game.read() };
  }, seed);
  const cleared = { unrelated: 42, "p.rev": "6", "p.schema": "2" };
  assert.deepEqual(result, {
    staged: cleared, error: "AbortError", rolledBack: { ...seed, "p.rev": "5" },
    retry: true, after: cleared, again: false, stale: ["rejected", "rejected"], final: cleared
  });
});

browserTest("ordered: clearing an empty slot in v2 fences a pending v1 ticket even while still empty", async (v1, openPage) => {
  const v2 = await openPage();
  await v1.evaluate(async () => {
    game.view = await game.loadV1();
    game.ticket = await game.view.beginSave();
  });
  const reset = await v2.evaluate(async () => {
    const view = await game.load({ ordered: true });
    const before = await game.read();
    const results = await Promise.all([view.clear(), view.clear()]);
    return { state: view.state, before, results, after: await game.read() };
  });
  const cleared = { "p.rev": "2", "p.schema": "2" };
  assert.deepEqual(reset, { state: "empty", before: { "p.rev": "1" }, results: [true, false], after: cleared });
  const stale = await v1.evaluate(async () => {
    const results = await Promise.allSettled([game.ticket.commit({ coins: 99 }), game.view.beginSave(), game.view.clear()]);
    return { rejected: results.map(r => r.status), ...game.access(await game.loadV1()), after: await game.read() };
  });
  assert.deepEqual(stale, {
    rejected: ["rejected", "rejected", "rejected"], state: "blocked", beginSave: false, clear: false, after: cleared
  });
  const restart = await v2.evaluate(async () => {
    const fresh = await game.load({ ordered: true });
    const ticket = await fresh.beginSave();
    return { state: fresh.state, saved: await ticket.commit({ balance: 7 }), after: await game.read() };
  });
  assert.deepEqual(restart, { state: "empty", saved: true, after: { p: latest, "p.rev": "4", "p.schema": "2" } });
});

browserTest("ordered: reserving a v2 save leaves a cleared v1 slot readable until commit", async (v1, openPage) => {
  const v2 = await openPage();
  assert.equal(await v1.evaluate(async () => (await game.loadV1()).clear()), true);
  const reserved = await v2.evaluate(async () => {
    const view = await game.load({ ordered: true });
    const puts = [];
    game.observePuts(key => puts.push(key));
    game.ticket = await view.beginSave();
    delete game.db.transaction;
    return { puts, after: await game.read() };
  });
  const before = { "p.rev": "2", "p.schema": "1" };
  assert.deepEqual(reserved, { puts: ["p.rev"], after: before });
  assert.equal(await v1.evaluate(async () => {
    game.view = await game.loadV1();
    return game.view.state;
  }), "empty");
  const result = await v2.evaluate(() => game.abortAndRetry(() => game.ticket.commit({ balance: 7 })));
  const expected = { p: latest, "p.rev": "3", "p.schema": "2" };
  assert.deepEqual(result, { staged: expected, error: "AbortError", rolledBack: before, retry: true, after: expected });
  await assert.rejects(v1.evaluate(() => game.view.clear()), /changed/);
  assert.deepEqual(await v1.evaluate(async () => game.access(await game.loadV1())), {
    state: "blocked", beginSave: false, clear: false
  });
});

browserTest("ordered: v1 can beat a pending upgrade, then a reviewed v2 migration fences v1", async (v1, openPage) => {
  const v2 = await openPage();
  await v1.evaluate(async () => {
    await game.write({ p: game.old, "p.schema": "1" });
    game.view = await game.loadV1();
    game.ticket = await game.view.beginSave();
  });
  assert.equal(await v2.evaluate(async () => {
    game.review = await game.load({ ordered: true });
    return game.review.state;
  }), "migrated");
  assert.equal(await v1.evaluate(() => game.ticket.commit({ coins: 99 })), true);
  await assert.rejects(v2.evaluate(() => game.review.commit()), /changed/);
  const current = '{"version":1,"data":{"coins":99}}';
  assert.deepEqual(await v2.evaluate(() => game.read()), { p: current, "p.bak": old, "p.rev": "2", "p.schema": "1" });
  await v1.evaluate(async () => { game.ticket = await game.view.beginSave(); });
  assert.equal(await v2.evaluate(async () => (await game.load({ ordered: true })).commit()), true);
  await assert.rejects(v1.evaluate(() => game.ticket.commit({ coins: 1 })), /changed/);
  await assert.rejects(v1.evaluate(() => game.view.clear()), /changed/);
  assert.deepEqual(await v1.evaluate(() => game.read()), { p: newer, "p.bak": current, "p.rev": "4", "p.schema": "2" });
});

browserTest("ordered: clear checks every reviewed key against the other tab, even without a revision bump", async (page, openPage) => {
  const peer = await openPage();
  const seed = { p: latest, "p.bak": old, "p.corrupt": broken, "p.rev": "4", "p.schema": "2" };
  for (const [key, value] of [["p", newer], ["p.bak", newer], ["p.corrupt", "other"], ["p.rev", "5"], ["p.schema", "3"]]) {
    await page.evaluate(async seed => {
      await game.write(seed);
      game.view = await game.load({ ordered: true });
    }, seed);
    await peer.evaluate(change => game.write(change, false), { [key]: value });
    await assert.rejects(page.evaluate(() => game.view.clear()), /changed/);
    assert.deepEqual(await peer.evaluate(() => game.read()), { ...seed, [key]: value });
  }
});

browserTest("migration previews without writing and commits the reviewed snapshot exactly once", async page => {
  const result = await page.evaluate(async () => {
    const { db, load, write, read, old } = game;
    await write({ p: old, unrelated: 42 });
    const events = [];
    const transaction = db.transaction.bind(db);
    db.transaction = (...args) => {
      const tx = transaction(...args);
      tx.addEventListener("complete", () => events.push(tx.mode));
      return tx;
    };
    const preview = await load();
    events.push("preview");
    const before = await read();
    const balance = preview.data.balance;
    preview.data.balance = 100;
    const commits = await Promise.all([preview.commit(), preview.commit()]);
    events.push("committed");
    commits.push(await preview.commit());
    return { state: preview.state, balance, before, commits, events, after: await read() };
  });
  assert.deepEqual(result, {
    state: "migrated", balance: 7, before: { p: old, unrelated: 42 },
    commits: [true, false, false], events: ["readonly", "preview", "readwrite", "committed"],
    after: { p: latest, "p.bak": old, unrelated: 42 }
  });
});

browserTest("recovery preserves the backup and archives only an existing damaged primary", async page => {
  for (const seed of [{ p: broken, "p.bak": old }, { "p.bak": latest, "p.corrupt": "prior" }]) {
    const result = await page.evaluate(async seed => {
      const { write, read, load } = game;
      await write(seed);
      const { state, data, commit } = await load();
      return { state, data, before: await read(), saved: await commit(), after: await read() };
    }, seed);
    assert.deepEqual(result, {
      state: "recovered", data: { balance: 7 }, before: seed, saved: true,
      after: { ...seed, p: latest, "p.corrupt": seed.p ?? "prior" }
    });
  }
});

browserTest("empty/current are no-ops; incompatible saves, non-strings and inline stores block", async page => {
  for (const [seed, state, options] of [
    [{}, "empty"], [{ p: latest }, "ok"], [{ p: old, "p.bak": latest }, "blocked", { migrations: {} }],
    [{ p: '{"version":3}', "p.bak": latest }, "blocked"], [{ p: broken, "p.bak": "?" }, "blocked"],
    [{ p: { version: 1 }, "p.bak": latest }, "blocked"], [{ p: old, "p.bak": null }, "blocked"],
    [{ p: broken, "p.bak": latest, "p.corrupt": undefined }, "blocked"],
    [{}, "blocked", { store: "inline" }], [{}, "blocked", { store: "missing" }]
  ]) {
    const result = await page.evaluate(async ([seed, options]) => {
      const { write, read, load } = game;
      await write(seed);
      const { state, commit } = await load(options);
      return { state, saved: await commit().catch(e => e.message), after: await read() };
    }, [seed, options]);
    assert.deepEqual(result, { state, saved: state === "blocked" ? "Save is blocked" : false, after: seed });
  }
});

browserTest("a competing write queued before commit wins for each of the three keys", async page => {
  for (const key of ["p", "p.bak", "p.corrupt"]) {
    const result = await page.evaluate(async key => {
      const { write, read, load, old, newer } = game;
      await write({ p: old });
      const preview = await load();
      const competing = write({ [key]: newer }, false);
      const error = await preview.commit().catch(e => e.message);
      await competing;
      return { error, after: await read() };
    }, key);
    assert.match(result.error, /changed/);
    assert.deepEqual(result.after, { p: old, [key]: newer });
  }
});

browserTest("two connections committing the same recovery cannot both win", async page => {
  const result = await page.evaluate(async () => {
    const { write, read, load, other, broken, latest } = game;
    await write({ p: broken, "p.bak": latest });
    const previews = await Promise.all([load(), load({ db: other })]);
    const results = await Promise.all(previews.map(p => p.commit().catch(e => e.message)));
    return { results, after: await read() };
  });
  assert.equal(result.results.filter(v => v === true).length, 1);
  assert.match(result.results.find(v => v !== true), /changed/);
  assert.deepEqual(result.after, { p: latest, "p.bak": latest, "p.corrupt": broken });
});

browserTest("abort after both put successes rolls back the archive and permits retry", async page => {
  const result = await page.evaluate(async () => {
    const { db, write, read, load, old } = game;
    await write({ p: old, "p.bak": "prior" });
    const preview = await load();
    const events = [];
    game.observePuts((key, slots) => {
      events.push(key);
      if (key === "p") slots.transaction.abort();
    }, () => events.push("abort"));
    const outcome = await preview.commit().catch(e => e.name);
    events.push(outcome);
    delete db.transaction;
    return { events, rolledBack: await read(), retry: await preview.commit(), after: await read() };
  });
  assert.deepEqual(result, {
    events: ["p.bak", "p", "abort", "AbortError"],
    rolledBack: { p: old, "p.bak": "prior" }, retry: true, after: { p: latest, "p.bak": old }
  });
});

for (const { state, archive, seed, expected } of [
  {
    state: "migrated", archive: "p.bak",
    seed: { p: old, "p.bak": "previous backup", "p.corrupt": "prior damage" },
    expected: { p: latest, "p.bak": old, "p.corrupt": "prior damage" }
  },
  {
    state: "recovered", archive: "p.corrupt",
    seed: { p: broken, "p.bak": old, "p.corrupt": "prior damage" },
    expected: { p: latest, "p.bak": old, "p.corrupt": broken }
  }
]) {
  browserTest(`${state}: closing the writer tab rolls back both puts; a fresh tab can retry`, async (writer, openPage) => {
    const observer = await openPage();
    await observer.evaluate(seed => game.write(seed), seed);
    const staged = await writer.evaluate(async () => game.holdCommit(await game.load(), 2));
    await writer.close();
    assert.ok(writer.isClosed());
    assert.deepEqual(staged, { state, succeeded: [archive, "p"], records: expected });
    assert.deepEqual(await observer.evaluate(() => game.read()), seed);

    const reopened = await openPage();
    const retry = await reopened.evaluate(async () => {
      const { state, data, commit } = await game.load();
      return { state, data, saved: await commit() };
    });
    assert.deepEqual(retry, { state, data: { balance: 7 }, saved: true });
    assert.deepEqual(await observer.evaluate(() => game.read()), expected);
  });
}

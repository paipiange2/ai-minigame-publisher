import test from "node:test";
import assert from "node:assert/strict";
import { createSaveStore } from "../.agents/skills/easygame/scripts/adapt/save-store.mjs";

const key = "player";
const bak = `${key}.bak`;
const corrupt = `${key}.corrupt`;
const old = ' \n{ "data": {"coins":17,"name":"小舟"}, "version":1 }\t';
const progress = { wallet: { balance: 17 }, name: "小舟" };
const latest = JSON.stringify({ version: 3, data: progress });
const migrations = {
  1: ({ coins, name }) => ({ balance: coins, name }),
  2: ({ balance, name }) => ({ wallet: { balance }, name })
};

function fixture(seed = {}, overrides = {}) {
  const values = new Map(Object.entries(seed));
  const writes = [];
  const storage = {
    getItem: k => values.get(k) ?? null,
    setItem(k, value) {
      writes.push(k);
      values.set(k, String(value));
    },
    removeItem(k) {
      writes.push(k);
      values.delete(k);
    }
  };
  const store = createSaveStore({
    storage, key, version: 3, migrations,
    validate: data => Number.isInteger(data?.wallet?.balance),
    ...overrides
  });
  return { storage, values, writes, load: store.load };
}

function expectBlocked(seed, overrides) {
  const { load, writes, values } = fixture(seed, overrides);
  const result = load();
  assert.equal(result.state, "blocked");
  assert.equal(result.data, null);
  assert.throws(result.commit, /blocked/);
  assert.deepEqual(writes, []);
  assert.deepEqual(Object.fromEntries(values), seed);
}

test("empty and current saves need no writes; current wins over a bad backup", () => {
  for (const [seed, state, data] of [[{}, "empty", null], [{ [key]: latest, [bak]: "?" }, "ok", progress]]) {
    const { load, writes } = fixture(seed);
    const result = load();
    assert.equal(result.state, state);
    assert.deepEqual(result.data, data);
    assert.equal(result.commit(), false);
    assert.deepEqual(writes, []);
  }
});

test("v1 → v2 → v3 only validates the final shape and commits an isolated snapshot once", () => {
  const { load, values, writes } = fixture({ [key]: old });
  const result = load();
  assert.equal(result.state, "migrated");
  assert.deepEqual(result.data, progress);
  assert.deepEqual(writes, []);
  result.data.wallet.balance = 0;
  result.data.loop = result.data;
  assert.equal(result.commit(), true);
  assert.equal(result.commit(), false);
  assert.deepEqual(writes, [bak, key]);
  assert.equal(values.get(bak), old);
  assert.deepEqual(JSON.parse(values.get(key)), JSON.parse(latest));
  assert.equal(load().state, "ok");
  assert.deepEqual(load().data, progress);
});

test("recovery preserves exact damaged bytes and backup, including when the backup needs upgrading", () => {
  for (const damaged of ["", "{broken\n", "null", '{"version":3,"data":{}}', undefined]) {
    for (const backup of [old, latest]) {
      const seed = { [bak]: backup };
      if (damaged !== undefined) seed[key] = damaged;
      const { load, writes, values } = fixture(seed);
      const result = load();
      assert.equal(result.state, "recovered");
      assert.deepEqual(result.data, progress);
      assert.deepEqual(writes, []);
      result.data.wallet.balance = 99;
      assert.equal(result.commit(), true);
      assert.equal(values.get(corrupt), damaged);
      assert.equal(values.get(bak), backup);
      assert.deepEqual(writes, damaged === undefined ? [key] : [corrupt, key]);
      assert.deepEqual(load().data, progress);
    }
  }
});

test("incompatible versions and unusable saves never get overwritten", () => {
  const future = '{"version":4,"data":{"unknown":1}}';
  for (const [primary, backup] of [[future, latest], [old, future], ["?", future], ["?", "!"],
    ["", ""], ["[]", "null"], ['{"version":1.5,"data":0}', "bad"]]) {
    expectBlocked({ [key]: primary, [bak]: backup });
  }
  expectBlocked({ [key]: "{" });
  expectBlocked({ [bak]: "broken" });
});

test("migration failure never falls back to valid but potentially older progress", () => {
  const seed = { [key]: old, [bak]: latest };
  for (const steps of [{}, { 1: migrations[1] }, { ...migrations, 2() { throw Error(); } },
    { ...migrations, 2: () => ({}) }, Object.create(migrations)]) {
    expectBlocked(seed, { migrations: steps });
  }
  expectBlocked(seed, { validate() { throw Error(); } });
  expectBlocked({ [key]: "?", [bak]: old }, { migrations: {} });
});

test("reject lossy intermediate and final JSON even if the shape validator would accept it", () => {
  const cycle = {};
  cycle.self = cycle;
  for (const value of [undefined, Infinity, NaN, -0, 1n, () => {}, Symbol(), cycle, new Date(),
    new Map(), Array(1), [undefined], { [Symbol()]: 5 }, { toJSON: () => 3 }]) {
    for (const from of [1, 2]) {
      expectBlocked({ [key]: old, [bak]: latest }, {
        migrations: { 1: migrations[1], 2: () => progress, [from]: () => ({ ...progress, value }) },
        validate: () => true
      });
    }
  }
});

test("stale primary, backup or recovery destination prevents all writes", () => {
  for (const seed of [{ [key]: old }, { [key]: "?", [bak]: latest }, { [bak]: latest }]) {
    for (const changed of seed[key] === "?" ? [key, bak, corrupt] : [key, bak]) {
      const { load, values, writes } = fixture(seed);
      const result = load();
      values.set(changed, "other tab");
      assert.throws(result.commit, /changed/);
      assert.deepEqual(writes, []);
      assert.equal(values.get(changed), "other tab");
    }
  }
});

test("a primary change while archiving aborts the replacement", () => {
  const { storage, values, load } = fixture({ [key]: old });
  const set = storage.setItem;
  storage.setItem = (k, value) => {
    set(k, value);
    if (k === bak) values.set(key, latest);
  };
  assert.throws(load().commit, /changed/);
  assert.equal(values.get(key), latest);
  assert.equal(values.get(bak), old);
});

test("quota errors on either write propagate and preserve the original slots", () => {
  for (const seed of [{ [key]: old }, { [key]: old, [bak]: "earlier" },
    { [key]: "?", [bak]: latest, [corrupt]: "earlier" }]) {
    for (const failure of [key, seed[key] === old ? bak : corrupt]) {
      const { storage, load, values } = fixture(seed);
      const quota = new DOMException("full", "QuotaExceededError");
      const set = storage.setItem;
      storage.setItem = (k, value) => {
        if (k === failure) throw quota;
        set(k, value);
      };
      const result = load();
      assert.throws(result.commit, error => error === quota);
      assert.deepEqual(Object.fromEntries(values), seed);
      storage.setItem = set;
      assert.equal(result.commit(), true);
      assert.equal(load().state, "ok");
    }
  }
});

test("storage read errors cannot masquerade as an empty save", () => {
  const { storage, load, writes } = fixture();
  storage.getItem = () => { throw new Error("denied"); };
  const result = load();
  assert.equal(result.state, "blocked");
  assert.throws(result.commit);
  assert.deepEqual(writes, []);
});

test("silent write failures cannot pass as a successful migration", () => {
  for (const ignored of [bak, key]) {
    const seed = { [key]: old, [bak]: "previous" };
    const { storage, load, values } = fixture(seed);
    const set = storage.setItem;
    storage.setItem = (k, value) => {
      if (k !== ignored) set(k, value);
    };
    assert.throws(load().commit, /changed|verification failed/);
    assert.deepEqual(Object.fromEntries(values), seed);
  }
});

test("callbacks retaining data cannot mutate the reviewed snapshot, including special JSON keys", () => {
  const raw = '{"version":2,"data":{"__proto__":{"coins":7},"items":[null,false,0,""]}}';
  const retained = [];
  const { load, values } = fixture({ [key]: raw }, {
    migrations: { 2(data) { retained.push(data); return data; } },
    validate(data) { retained.push(data); return Object.hasOwn(data, "__proto__"); }
  });
  const result = load();
  assert.equal(result.state, "migrated");
  for (const ref of retained) ref.items.pop();
  const expected = JSON.parse(raw).data;
  assert.deepEqual(result.data, expected);
  result.commit();
  assert.deepEqual(JSON.parse(values.get(key)), { version: 3, data: expected });
});

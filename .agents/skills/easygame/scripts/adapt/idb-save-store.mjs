import { createSaveStore, snapshot } from "./save-store.mjs";

// A complete key ends with ']', so no slot name can equal another slot's
// archive or metadata key. Reserve the prefix in the game's object store.
export function saveSlotKey(namespace, slot) {
  const parts = [namespace, slot];
  if (parts.some(s => typeof s !== "string" || !s.length || s.length > 128))
    throw new TypeError("Expected a namespace and slot of 1–128 characters");
  const key = `easygame:slot:${JSON.stringify(parts)}`;
  if (key.length > 500) throw new TypeError("Encoded save slot key too long");
  return key;
}

async function seal(key, raw) {
  const bytes = new TextEncoder().encode(JSON.stringify([key, raw]));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const checksum = "sha256:" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  return JSON.stringify({ ...JSON.parse(raw), checksum });
}

async function intact(key, raw) {
  if (raw === null) return false;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return false; }
  if (typeof parsed?.checksum !== "string" || !Object.hasOwn(parsed, "data")) return false;
  const envelope = JSON.stringify({ version: parsed.version, data: parsed.data });
  return raw === await seal(key, envelope);
}

export function createIndexedSaveSlot({ namespace, slot, ...options }) {
  return indexedStore({ ...options, key: saveSlotKey(namespace, slot), ordered: true }, true);
}

function counter(raw, label = "revision") {
  if (raw === null) return 0;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || String(n) !== raw) throw new Error(`Invalid save ${label}`);
  return n;
}

// Queue the writes from the final read callback, while the same transaction
// is active. Request success alone cannot tell us whether the writes stuck.
function transact(db, store, keys, expected, writes, beforeWrite) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, expected ? "readwrite" : "readonly");
    const values = new Map();
    let failure;
    function abort(error) {
      failure ??= error;
      try { tx.abort(); } catch { /* Already aborting. */ }
    }
    tx.onabort = () => reject(failure ?? tx.error ?? new DOMException("Save aborted", "AbortError"));
    tx.onerror = event => abort(event.target.error);
    tx.oncomplete = () => resolve(values);

    try {
      const slots = tx.objectStore(store);
      if (slots.keyPath !== null) throw new TypeError("Expected out-of-line save keys");
      for (const key of keys) {
        // get() alone cannot distinguish a missing key from stored undefined.
        const request = slots.getAll(key, 1);
        request.onsuccess = () => {
          try {
            const rows = request.result;
            if (rows.length && typeof rows[0] !== "string") {
              throw new TypeError(`Expected a string save at ${key}`);
            }
            values.set(key, rows.length ? rows[0] : null);
            if (!expected || values.size !== keys.length) return;
            if (keys.some(k => values.get(k) !== expected.get(k))) {
              throw new Error("Save changed; reload before committing");
            }
            beforeWrite?.();
            // null is the internal missing-key marker. No stored value is null.
            for (const [k, value] of writes) {
              if (value === null) slots.delete(k);
              else slots.put(value, k);
            }
          } catch (error) {
            abort(error);
          }
        };
      }
    } catch (error) {
      abort(error);
    }
  });
}

// Share an in-flight write; a failed transaction leaves its preview retryable.
function onceCommit(write) {
  let pending;
  return async function commit() {
    if (pending) {
      await pending;
      return false;
    }
    pending = write();
    try {
      await pending;
      return true;
    } catch (error) {
      pending = null;
      throw error;
    }
  };
}

function unavailable(state, cause) {
  return {
    state, data: null,
    async commit() {
      if (state === "empty") return false;
      throw new Error(`Save is ${state}`, { cause });
    }
  };
}

function legacySnapshot(storage, keys) {
  return new Map(keys.map(k => {
    const value = storage.getItem(k);
    if (value !== null && typeof value !== "string") throw new TypeError("Invalid legacy save");
    return [k, value];
  }));
}

/** The game owns the open database and existing out-of-line object store.
 * Reserve key, key.bak and key.corrupt for raw JSON envelope strings.
 * Ordered saves also reserve key.rev for a monotone sequence number and
 * key.schema for the last committed format, even after an explicit reset.
 */
export function createIndexedSaveStore(options) {
  return indexedStore(options, false);
}

function indexedStore({ db, store, key, version, validate, migrations, ordered = false }, checked) {
  if (typeof db?.transaction !== "function" || typeof store !== "string" ||
      typeof key !== "string" || !key || typeof ordered !== "boolean") {
    throw new TypeError("Invalid IndexedDB save store configuration");
  }
  const keys = [key, `${key}.bak`, `${key}.corrupt`];
  const rev = `${key}.rev`;
  const schema = `${key}.schema`;
  if (ordered) keys.push(rev, schema);

  // Import only unsealed legacy envelopes into a pristine slot. The source
  // is read-only, including when the selected candidate came from .bak.
  async function previewImport(source) {
    try {
      const { key: from, storage } = source;
      if (typeof from !== "string" || !from || from.startsWith("easygame:slot:") ||
          !globalThis.crypto?.subtle) return unavailable("blocked");
      const legacy = [from, `${from}.bak`, `${from}.corrupt`, `${from}.rev`, `${from}.schema`];
      const external = storage !== undefined;
      const readKeys = external ? keys : [...keys, ...legacy];
      const original = await transact(db, store, readKeys);
      // A revision alone may be a reservation or the tombstone of a cleared slot.
      if (keys.some(k => original.get(k) !== null)) return unavailable("occupied");
      const input = external ? legacySnapshot(storage, legacy) : original;
      counter(input.get(`${from}.rev`));
      if (counter(input.get(`${from}.schema`), "schema") > version) return unavailable("blocked");
      for (const k of [from, `${from}.bak`]) {
        let envelope;
        try { envelope = JSON.parse(input.get(k)); } catch { continue; }
        if (envelope?.version > version || (envelope && Object.hasOwn(envelope, "checksum"))) {
          return unavailable("blocked");
        }
      }
      const reader = createSaveStore({
        key: from, version, validate, migrations,
        storage: { getItem: k => input.get(k), setItem() { throw new Error("Read-only legacy save"); } }
      });
      const { state, data } = reader.load();
      if (state === "blocked" || state === "empty") return unavailable(state);
      const sealed = await seal(key, JSON.stringify({ version, data }));
      const writes = new Map([[key, sealed], [rev, "1"], [schema, String(version)]]);
      // Storage cannot join an IDB transaction. Recheck it synchronously
      // after waiting for the destination lock, immediately before the puts.
      function checkSource() {
        const current = legacySnapshot(storage, legacy);
        if (legacy.some(k => input.get(k) !== current.get(k))) {
          throw new Error("Save changed; reload before committing");
        }
      }
      return {
        state: state === "recovered" ? state : "ready", data,
        commit: onceCommit(() => transact(db, store, readKeys, original, writes, external ? checkSource : undefined))
      };
    } catch (cause) {
      return unavailable("blocked", cause);
    }
  }

  async function load() {
    // Let the synchronous reader plan the exact writes against a private
    // snapshot. Neither migrations nor user confirmation hold an IDB lock.
    let original;
    const writes = new Map();
    const storage = {
      getItem: k => writes.get(k) ?? original.get(k),
      setItem: (k, value) => writes.set(k, value),
      removeItem: k => writes.delete(k)
    };
    const verified = new Set();
    const reader = createSaveStore({ storage, key, version, validate, migrations,
      isIntact: raw => !checked || verified.has(raw) });
    try {
      original = await transact(db, store, keys);
      if (ordered) {
        counter(original.get(rev));
        if (counter(original.get(schema), "schema") > version) throw new Error("Future save version");
      }
      // Digest outside the transaction. Preserve the original bytes, even
      // for a damaged primary, so recovery can archive them unchanged.
      if (checked) {
        if (!globalThis.crypto?.subtle) throw new Error("Web Crypto unavailable");
        for (const k of [key, `${key}.bak`]) {
          const raw = original.get(k);
          if (await intact(key, raw)) verified.add(raw);
        }
      }
    } catch (cause) {
      return unavailable("blocked", cause);
    }
    // Serialize short transactions from this preview, never the game's
    // asynchronous work. Other tabs use the same compare-and-write check.
    let tail = Promise.resolve(), cleared = false;
    function enqueue(action) {
      const next = tail.then(action);
      tail = next.catch(() => {});
      return next;
    }
    async function advance(changes) {
      const next = counter(original.get(rev)) + 1;
      if (!Number.isSafeInteger(next)) throw new Error("Save revision exhausted");
      const pending = new Map(changes);
      if (pending.has(key)) {
        pending.set(schema, String(version));
        if (checked && pending.get(key) !== null) pending.set(key, await seal(key, pending.get(key)));
      }
      pending.set(rev, String(next));
      await transact(db, store, keys, original, pending);
      for (const [k, value] of pending) original.set(k, value);
      return next;
    }
    function clear() {
      return enqueue(async () => {
        if (cleared) return false;
        // Keep the guard keys, otherwise a pending save for a previously
        // empty slot could match it again after a reset in another tab.
        await advance(new Map([[key, null], [`${key}.bak`, null], [`${key}.corrupt`, null]]));
        cleared = true;
        return true;
      });
    }
    function beginSave() {
      return enqueue(async () => {
        if (cleared) throw new Error("Save cleared; reload before saving");
        if (counter(original.get(rev)) >= Number.MAX_SAFE_INTEGER - 1)
          throw new Error("Save revision exhausted");
        const ticket = await advance(new Map());
        let done = false;
        return {
          async commit(value) {
            if (done) return false;
            const raw = snapshot(value);
            if (validate(JSON.parse(raw)) !== true) throw new TypeError("Invalid save data");
            return enqueue(async () => {
              if (done) return false;
              if (counter(original.get(rev)) !== ticket) throw new Error("Save superseded");
              const changes = new Map();
              const primary = original.get(key);
              if (primary !== null) changes.set(`${key}.bak`, primary);
              changes.set(key, `{"version":${version},"data":${raw}}`);
              await advance(changes);
              done = true;
              return true;
            });
          }
        };
      });
    }

    const { state, data, commit: stage } = reader.load();
    if (ordered && (state === "ok" || state === "empty")) {
      // A newer writer's backup must not be rotated away by this client.
      const backup = original.get(`${key}.bak`);
      if (backup !== null) {
        let saved;
        try { saved = JSON.parse(backup); } catch { /* damaged backup */ }
        if (saved?.version > version) return { state, data, commit: async () => stage() };
      }
      return { state, data, commit: async () => stage(), beginSave, clear };
    }
    if (state !== "migrated" && state !== "recovered") {
      return { state, data, commit: async () => stage() };
    }
    stage();

    const commit = onceCommit(() => ordered ? advance(writes) : transact(db, store, keys, original, writes));
    return { state, data, commit };
  }

  return checked ? { load, previewImport } : { load };
}

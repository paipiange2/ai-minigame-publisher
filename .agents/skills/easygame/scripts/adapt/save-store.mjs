function isVersion(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function parse(raw) {
  try { return JSON.parse(raw); }
  catch { return null; }
}

// JSON.stringify silently drops properties and converts some values to null.
// Compare with the actual wire representation, including array holes and -0.
function sameJSON(value, decoded) {
  if (Object.is(value, decoded)) return true;
  if (!value || !decoded || typeof value !== "object" || typeof decoded !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.getPrototypeOf(decoded) && !(proto === null && !Array.isArray(decoded))) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== Reflect.ownKeys(decoded).length) return false;
  return keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return Object.hasOwn(decoded, key) && Object.hasOwn(field, "value") && sameJSON(field.value, decoded[key]);
  });
}

export function snapshot(data) {
  const raw = JSON.stringify(data);
  if (!sameJSON(data, JSON.parse(raw))) throw new TypeError("Lossy JSON save");
  return raw;
}

function result(state, data = null) {
  return {
    state, data,
    commit() {
      if (state === "blocked") throw new Error("Save is blocked");
      return false;
    }
  };
}

/** Synchronous localStorage reader. Only migrated/recovered results can write.
 * Migrations return the next version's JSON data; validate must return true.
 */
export function createSaveStore({ storage, key, version, validate, migrations = {}, isIntact = () => true }) {
  if (typeof storage?.getItem !== "function" || typeof storage.setItem !== "function" ||
      typeof key !== "string" || !key || !isVersion(version) || typeof validate !== "function") {
    throw new TypeError("Invalid save store configuration");
  }
  const backupKey = `${key}.bak`;
  const corruptKey = `${key}.corrupt`;

  // null means damaged/missing. Incompatible versions and failed upgrades
  // must never be mistaken for corruption and replaced by older progress.
  function inspect(raw) {
    if (raw === null) return null;
    const save = parse(raw);
    if (save?.version > version) throw new Error("Future save version");
    if (isIntact(raw) !== true) return null;
    if (!isVersion(save?.version) || !Object.hasOwn(save, "data")) return null;
    let data = snapshot(save.data);
    for (let from = save.version; from < version; from++) {
      if (!Object.hasOwn(migrations, from)) throw new Error("Missing save migration");
      const migrate = migrations[from];
      data = snapshot(migrate(JSON.parse(data)));
    }
    const migrated = save.version !== version;
    if (validate(JSON.parse(data)) !== true) {
      if (migrated) throw new Error("Invalid migrated save");
      return null;
    }
    return { migrated, data: JSON.parse(data) };
  }

  function load() {
    try {
      const primary = storage.getItem(key);
      const backup = storage.getItem(backupKey);
      if (primary === null && backup === null) return result("empty");
      const current = inspect(primary);
      if (current && !current.migrated) return result("ok", current.data);
      if (current && parse(backup)?.version > version) return result("blocked");

      const candidate = current ?? inspect(backup);
      if (!candidate) return result("blocked");
      const state = current ? "migrated" : "recovered";
      const pending = JSON.stringify({ version, data: candidate.data });
      const archiveKey = current ? backupKey : corruptKey;
      const previous = current ? backup : storage.getItem(corruptKey);
      let committed = false;

      function check(expectedArchive) {
        if ((!current && storage.getItem(backupKey) !== backup) ||
            (primary !== null && storage.getItem(archiveKey) !== expectedArchive) ||
            storage.getItem(key) !== primary) {
          throw new Error("Save changed; reload before committing");
        }
      }

      function commit() {
        if (committed) return false;
        check(previous);
        const needsArchive = primary !== null && primary !== previous;
        if (needsArchive) storage.setItem(archiveKey, primary);
        // localStorage has no multi-key transaction. Check again after
        // archiving, and make the primary replacement the last write.
        if (needsArchive) check(primary);
        try {
          storage.setItem(key, pending);
          if (storage.getItem(key) !== pending) throw new Error("Save write verification failed");
        } catch (error) {
          if (!needsArchive) throw error;
          // Restore the prior archive only if we still own the staged copy.
          try {
            check(primary);
            if (previous === null) storage.removeItem(archiveKey);
            else storage.setItem(archiveKey, previous);
          } catch { /* Preserve the original write error. */ }
          throw error;
        }
        committed = true;
        return true;
      }

      return { state, data: candidate.data, commit };
    } catch {
      return result("blocked");
    }
  }

  return { load };
}

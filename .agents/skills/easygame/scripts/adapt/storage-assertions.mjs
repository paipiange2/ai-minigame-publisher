// Explicit, partial assertions. Unrelated saves are not part of the contract.
const name = s => typeof s === "string" && s.length > 0 && s.length <= 512;
const own = (obj,key) => Object.hasOwn(obj,key);

export function validateStorageChecks(checks,invalid) {
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > 64)
    invalid("expectStorage 需要 1–64 个断言");
  if (Buffer.byteLength(JSON.stringify(checks)) > 262144) invalid("expectStorage 超过 256 KiB");
  const targets = new Set();
  for (const [i,check] of checks.entries()) {
    const reject = reason => invalid(`expectStorage[${i}]：${reason}`);
    if (!check || typeof check !== "object" || Array.isArray(check)) reject("需要对象");
    const {localStorage,database,store,key,version}=check;
    let target;
    if (own(check,"version")) {
      if (!name(database) || Object.keys(check).length!==2 || !Number.isSafeInteger(version) || version<1)
        reject("库版本断言需要 database 和正整数 version");
      target=["version",database];
    } else {
      const missing=own(check,"absent");
      if (missing===own(check,"value") || (missing && check.absent!==true))
        reject("须指定 value 或 absent:true，两者互斥");
      if (own(check,"localStorage")) {
        if (!name(localStorage) || Object.keys(check).length!==2 || (!missing && typeof check.value!=="string"))
          reject("localStorage 需要非空键与字符串值或 absent:true");
        target=["localStorage",localStorage];
      } else {
        if (!name(database) || !name(store) || !(name(key) || Number.isFinite(key)) || Object.keys(check).length!==4)
          reject("IndexedDB 需要 database、store 和字符串或数字 key");
        target=["indexedDB",database,store,key];
      }
    }
    const label=JSON.stringify(target);
    if (targets.has(label)) reject("同一步重复断言同一位置");
    targets.add(label);
  }
}

export function observeStorage(checks,storage) {
  return checks.map(({localStorage,database,store,key,version})=>{
    if (localStorage!==undefined) return own(storage.localStorage,localStorage)
      ? {localStorage,value:storage.localStorage[localStorage]} : {localStorage,absent:true};
    if (!own(storage.indexedDB,database)) return {database,missingDatabase:true};
    if (version!==undefined) return {database,version:storage.indexedDBVersions[database]};
    const stores=storage.indexedDB[database];
    // A missing store is not proof that the game intentionally removed a slot.
    if (!own(stores,store)) return {database,store,missingStore:true};
    const row=stores[store].find(item=>item.key===key);
    return row ? {database,store,key,value:row.value} : {database,store,key,absent:true};
  });
}

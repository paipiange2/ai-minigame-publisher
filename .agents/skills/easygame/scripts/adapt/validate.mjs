import fs from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { observeStorage, validateStorageChecks } from "./storage-assertions.mjs";
import { loadIdentityError } from "./load-identity.mjs";
import { fail, inside, inventory } from "./snapshot.mjs";
import { executableScript, htmlScripts, maskInertHtml, scriptSrc } from "./html-scripts.mjs";
import { crazyMock, crazySdk, checkCrazy } from "./crazygames.mjs";
import { XHS_STRICT_CSP } from "./xiaohongshu.mjs";

const quotaMessage="浏览器配额不足，请检查可用存储空间后重试";

function diagnostic(code, message, location) {
  const { file, line, step } = location;
  const at = [file, line].filter(Boolean).join(":") + (step ? ` 第 ${step} 步` : "");
  return Object.assign(new Error(`${at}：${message}`), { code, location });
}

// Only accepts the PKZIP subset written by createZipFromDir, never arbitrary uploads.
export function unpackCandidate(zip, dest, expected, prefix = "") {
  const buf = fs.readFileSync(zip);
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8), length = buf.readUInt32LE(i + 18);
    const end = i + 30 + buf.readUInt16LE(i + 26);
    const member = buf.toString("utf8", i + 30, end);
    if (!member.startsWith(prefix)) fail("INVALID_ZIP", "缺少平台要求的独立游戏目录");
    const name = member.slice(prefix.length);
    if (![0, 8].includes(method) || buf.readUInt16LE(i + 28) || name.split("/").includes("..")) fail("INVALID_ZIP", name);
    const file = inside(dest, name), data = buf.subarray(end, end + length);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, method ? inflateRawSync(data) : data, { flag: "wx" });
    i = end + length;
  }
  if (buf.readUInt32LE(i) !== 0x02014b50 || inventory(dest).sha !== expected) fail("ZIP_MISMATCH", "解压后文件清单不匹配");
}

export function checkAssets(root) {
  const { files } = inventory(root);
  const names = new Set(files.map(([key]) => key));
  const external = new Set();
  for (const [name] of files) {
    if (!/\.(?:html?|css|m?js)$/i.test(name)) continue;
    const text = fs.readFileSync(path.join(root, name), "utf8");
    // Preserve source offsets for diagnostics, including inline scripts.
    const markup = maskInertHtml(text);
    const css = (name.endsWith(".css") ? text : markup)
      .replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\r\n]/g, " "));
    const matches = [];
    if (/\.html?$/i.test(name))
      matches.push(...markup.matchAll(/<(?:script|img|link|source|audio|video)\b[^>]*?\s(?:src|href|poster)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi));
    if (!/\.m?js$/i.test(name))
      matches.push(...css.matchAll(/(?:url\(\s*|@import\s+)["']?([^'")\s]+)["']?/gi));
    if (!/\.css$/i.test(name)) {
      const jsImport=/\b(?:from\s+|import\s*\(?\s*|new URL\(\s*)['"](\.{1,2}\/[^'"]+)['"](?!\s*\+)/g;
      if (/\.html?$/i.test(name))
        for (const { attrs, code, tagEnd } of htmlScripts(text)) {
          if (scriptSrc(attrs) !== undefined || !executableScript(attrs)) continue;
          for (const match of code.matchAll(jsImport))
            matches.push({ index: tagEnd + 1 + match.index, 0: match[0], 1: match[1] });
        }
      else matches.push(...text.matchAll(jsImport));
    }
    for (const match of matches) {
      const ref = match[1] ?? match[2] ?? match[3];
      if (/^(?:data:|blob:|#)/i.test(ref)) continue;
      if (/^(?:https?:)?\/\//i.test(ref)) { external.add(ref); continue; }
      let decoded;
      try { decoded = decodeURIComponent(ref.split(/[?#]/)[0]); } catch { decoded = ""; }
      if (!decoded || decoded.startsWith("/") || !names.has(path.posix.join(path.posix.dirname(name), decoded))) {
        const line = text.slice(0, match.index + match[0].indexOf(ref)).split("\n").length;
        throw diagnostic("MISSING_RESOURCE", `${ref}：请检查相对路径与大小写或编码`, { file:name, line, ref });
      }
    }
  }
  return [...external];
}

export async function openBrowser() {
  try {
    const { chromium } = await import("playwright-core");
    return await chromium.launch({ chromiumSandbox: true, timeout: 15000 });
  } catch (err) {
    if (err.code === "ERR_MODULE_NOT_FOUND" || /Executable doesn't exist/.test(err.message)) return null;
    throw err;
  }
}

const types = {
  html: "text/html; charset=utf-8", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", webp: "image/webp", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg",
  ogg: "audio/ogg", mp3: "audio/mpeg", woff2: "font/woff2", wasm: "application/wasm"
};
const origin = "https://play.easygame.invalid";
const embed = "https://embed.easygame.invalid/host";
const youtubeSdk = "https://www.youtube.com/game_api/v1";
const telegramSdk = "https://telegram.org/js/telegram-web-app.js";
const mocks = {
  [crazySdk]: crazyMock,
  [youtubeSdk]: `window.ytgame={game:{firstFrameReady(){window.__egRecord("frame")},gameReady(){window.__egRecord("interactive")}}}`,
  [telegramSdk]: `window.Telegram={WebApp:{ready(){window.__egRecord("telegram")}}}`
};
const inputs = ["click", "tap", "drag", "swipe", "press"];
const actions = [...inputs, "advanceMs", "resize", "reload", "reopen"];
const navigation = action => action==="reload" || action==="reopen";
const userInput = action => inputs.includes(action);
const fields = new Set([...actions, "expect", "text", "position", "to", "key", "timeoutMs", "id", "name",
  "lifecycle", "requireChange", "stableMs", "expectStorage"]);
const actionOf = step => actions.find(key => Object.hasOwn(step, key));
const selector = s => typeof s === "string" && s.trim() && s.length <= 512;
const point = p => [p?.x, p?.y].every(n => Number.isFinite(n) && n >= 0 && n < 1);
const stepLocation = (step, index) => ({
  file:"publish.config.json", step:index + 1, path:`adapt.replay[${index}]`, selector:step?.expect ?? null
});

// Each step asserts exact DOM text. Coordinates are fractions of the element
// (CSS pixels, independent of DPR). advanceMs opts the entire run into virtual time.
function validateSteps(steps, crazy) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 30) {
    throw diagnostic("INVALID_REPLAY", "回放需要 1–30 步", { file:"publish.config.json", path:"adapt.replay" });
  }
  const virtual = steps.some(s => s?.advanceMs !== undefined);
  for (const [i, s] of steps.entries()) {
    const invalid = msg => { throw diagnostic("INVALID_REPLAY", msg, stepLocation(s,i)); };
    if (!selector(s?.expect) || typeof s.text !== "string") invalid("需要 expect 选择器与 text 字符串");
    const unknown = Object.keys(s).find(k=>!fields.has(k));
    if (unknown) invalid(`未知回放字段 ${unknown}`);
    if (Object.hasOwn(s,"expectStorage")) validateStorageChecks(s.expectStorage,invalid);
    if (s.lifecycle!==undefined && !["start","pause","resume","end"].includes(s.lifecycle)) invalid("未知生命周期事件");
    const selected = actions.filter(key => Object.hasOwn(s,key));
    const [action] = selected;
    if (selected.length > 1) invalid("每步只能有一个动作");
    if (s.requireChange !== undefined && typeof s.requireChange !== "boolean") invalid("requireChange 应为布尔值");
    if (s.requireChange && !userInput(action)) invalid("requireChange 需要点击、触摸、拖动或按键输入");
    if (s.stableMs !== undefined) {
      if (!Number.isInteger(s.stableMs) || s.stableMs < 1 || s.stableMs > 1000) invalid("stableMs 应为 1–1000 毫秒");
      if (virtual) invalid("stableMs 不能与同一回放中的 advanceMs 虚拟时钟混用");
    }
    if (navigation(action)) {
      if (s[action] !== true) invalid(`${action} 只能为 true`);
      if (virtual) invalid(`${action} 不能与同一回放中的 advanceMs 虚拟时钟混用`);
      if (crazy || s.lifecycle !== undefined) invalid(`${action} 不支持 CrazyGames SDK 生命周期回放`);
    } else if (action === "resize") {
      if (!s.resize || Object.keys(s.resize).length!==2 ||
          ![s.resize.width,s.resize.height].every(n=>Number.isInteger(n) && n>=240 && n<=1920)) {
        invalid("resize 需要 240–1920 范围内的整数 width 和 height");
      }
    } else if (action === "advanceMs") {
      if (!Number.isInteger(s.advanceMs) || s.advanceMs < 1 || s.advanceMs > 180000) invalid("advanceMs 应为 1–180000 毫秒");
    } else if (action && !selector(s[action])) invalid("请指定动作目标选择器");
    if (action === "press" && !selector(s.key)) invalid("press 缺少 key");
    if (s.key !== undefined && action !== "press") invalid("key 仅用于 press");
    const motion=action==="drag" || action==="swipe";
    if (s.to !== undefined && !motion) invalid("to 仅用于 drag 或 swipe");
    if (motion && (!point(s.position) || !point(s.to))) invalid(`${action} 需要 position 和 to 相对坐标`);
    if (action==="swipe" && s.position.x===s.to.x && s.position.y===s.to.y) invalid("滑动起点与终点不能相同");
    if (s.position !== undefined && (!point(s.position) || !["click","tap","drag","swipe"].includes(action))) {
      invalid("position.x/y 应为 [0,1) 内的相对坐标");
    }
    if (s.timeoutMs !== undefined && (!Number.isInteger(s.timeoutMs) || s.timeoutMs < 1 || s.timeoutMs > 5000)) {
      invalid("timeoutMs 应为 1–5000 毫秒");
    }
  }
}

// Seeds model a returning player with durable data from an older version.
// Only plain key/value pairs and out-of-line IndexedDB records are allowed.
function hasProtoKey(value, seen = new Set()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Object.hasOwn(value, "__proto__")) return true;
  if (Array.isArray(value)) return value.some(item => hasProtoKey(item, seen));
  if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    return Object.values(value).some(item => hasProtoKey(item, seen));
  return false;
}

function validateSeed(seed) {
  const invalid = msg => {
    throw diagnostic("INVALID_REPLAY", msg, { file:"publish.config.json", path:"adapt.seed" });
  };
  const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!plain(seed)) invalid("adapt.seed 需要对象");
  const unknown = Object.keys(seed).find(key => !["localStorage","indexedDB"].includes(key));
  if (unknown) invalid(`未知 seed 字段 ${unknown}`);
  const out = {};
  if (seed.localStorage !== undefined) {
    if (!plain(seed.localStorage)) invalid("seed.localStorage 需要对象");
    const entries = Object.entries(seed.localStorage);
    if (!entries.length) invalid("seed.localStorage 不能为空");
    let size = 0;
    for (const [key, value] of entries) {
      if (!key || key.length > 512 || typeof value !== "string") invalid("seed.localStorage 需要非空键与字符串值");
      size += key.length + value.length;
    }
    if (entries.length > 128 || size > 262144) invalid("seed.localStorage 超出 128 项 / 256 KiB 预算");
    out.localStorage = Object.fromEntries(entries);
  }
  if (seed.indexedDB !== undefined) {
    if (!plain(seed.indexedDB)) invalid("seed.indexedDB 需要对象");
    const names = Object.entries(seed.indexedDB);
    if (!names.length) invalid("seed.indexedDB 不能为空");
    if (names.length > 16) invalid("seed.indexedDB 最多 16 个数据库");
    const databases = [];
    let records = 0;
    for (const [name, def] of names) {
      if (!name || name.length > 128 || !plain(def)) invalid("seed.indexedDB 数据库名或定义无效");
      if (!Number.isInteger(def.version) || def.version < 1 || def.version > 100) {
        invalid("seed.indexedDB.version 应为 1–100 的整数");
      }
      if (!plain(def.stores) || !Object.keys(def.stores).length) invalid("seed.indexedDB.stores 不能为空");
      const stores = [];
      for (const [store, rows] of Object.entries(def.stores)) {
        if (!store || store.length > 128 || !Array.isArray(rows)) invalid("seed.indexedDB 仓库定义无效");
        const keys = new Set();
        const entries = rows.map(row => {
          const validKey = (typeof row?.key === "string" && row.key) ||
            (typeof row?.key === "number" && Number.isFinite(row.key));
          if (!plain(row) || !validKey) invalid("seed.indexedDB 记录需要字符串或数字 key");
          const tag = `${typeof row.key}:${row.key}`;
          if (keys.has(tag)) invalid("seed.indexedDB 同一仓库不能包含重复 key");
          keys.add(tag);
          return { key: row.key, value: row.value === undefined ? null : row.value };
        });
        records += rows.length;
        stores.push([store, entries]);
      }
      databases.push([name, { version: def.version, stores: Object.fromEntries(stores) }]);
    }
    if (records > 512) invalid("seed.indexedDB 最多 512 条记录");
    out.indexedDB = Object.fromEntries(databases);
  }
  if (!out.localStorage && !out.indexedDB) invalid("seed 至少需要 localStorage 或 indexedDB");
  return out;
}

async function seedStorage(page, seed, url) {
  await page.goto(url, { timeout:15000 });
  // Entry arrays survive host serialization even for names such as "__proto__".
  const payload = {
    localStorage: Object.entries(seed.localStorage || {}),
    indexedDB: Object.entries(seed.indexedDB || {}).map(([name, def]) =>
      [name, def.version, Object.entries(def.stores).map(([store, rows]) =>
        [store, rows.map(row => {
          const encoded = hasProtoKey(row.value);
          return { key: row.key, encoded, value: encoded ? JSON.stringify(row.value) : row.value };
        })])])
  };
  const error = await page.evaluate(async payload => {
    try {
      for (const [key, value] of payload.localStorage) localStorage.setItem(key, value);
      for (const [name, version, stores] of payload.indexedDB) {
        await new Promise((resolve, reject) => {
          const open = indexedDB.open(name, version);
          open.onupgradeneeded = () => {
            for (const [store] of stores)
              if (!open.result.objectStoreNames.contains(store)) open.result.createObjectStore(store);
          };
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            try {
              const tx = db.transaction(stores.map(([store]) => store), "readwrite");
              for (const [store, rows] of stores)
                for (const row of rows) tx.objectStore(store).put(
                  row.encoded ? JSON.parse(row.value) : row.value, row.key);
              tx.onabort = () => { const err = tx.error; db.close(); reject(err); };
              tx.oncomplete = () => { db.close(); resolve(); };
            } catch (err) { db.close(); reject(err); }
          };
        });
      }
      return null;
    } catch (err) {
      return err?.name==="QuotaExceededError" ? {quota:true} : {message:err?.message || String(err)};
    }
  }, payload);
  const location={file:"publish.config.json",path:"adapt.seed"};
  if (error?.quota) throw diagnostic("BROWSER_QUOTA_EXCEEDED",quotaMessage,location);
  if (error) throw diagnostic("INVALID_REPLAY", `初始化存档失败：${error.message}`, location);
}

async function readStorage(surface,checks) {
  // Never pass expected values into the game. A step only needs the selected
  // keys; loading an unrelated DB can block behind its versionchange lock.
  const selection=checks?.map(({localStorage,database,store,key})=>({localStorage,database,store,key}));
  // Return entry arrays from the page; host serialization drops names such as "__proto__".
  const raw = await surface.evaluate(async selection => {
    // IndexedDB can store much more than a JSON report. Check the original
    // value (before toJSON) so a Date, Map or NaN cannot match a lossy copy.
    function jsonField(key, value) {
      const item=this[key];
      if (item===null || typeof item==="string" || typeof item==="boolean" ||
          (Number.isFinite(item) && !Object.is(item,-0))) return value;
      if (typeof item==="object") {
        if (Array.isArray(item)) {
          if (Object.keys(item).length===item.length) return value;
        } else if ([Object.prototype,null].includes(Object.getPrototypeOf(item))) return value;
      }
      throw new TypeError("Non-JSON IndexedDB field");
    }
    const dump = storage => Array.from({ length: storage.length }, (_, i) => storage.key(i)).sort()
      .map(key => [key, storage.getItem(key)]);
    const result = { localStorage: [], sessionStorage: [], indexedDB: [] };
    if (selection) {
      for (const {localStorage:key} of selection) {
        if (key===undefined) continue;
        const value=localStorage.getItem(key);
        if (value!==null) result.localStorage.push([key,value]);
      }
      if (!selection.some(s=>s.database!==undefined)) return result;
    } else {
      result.localStorage=dump(localStorage);
      result.sessionStorage=dump(sessionStorage);
    }
    const listed = await indexedDB.databases();
    for (const { name, version } of listed.filter(db => db.name).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const requested=selection?.filter(s=>s.database===name);
      if (requested?.length===0) continue;
      const db = await new Promise((resolve, reject) => {
        // A game can delete or replace a DB between enumeration and open.
        // Snapshot collection must never recreate or upgrade it.
        const request = indexedDB.open(name);
        request.onupgradeneeded = () => request.transaction.abort();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        if (db.version !== version) throw new Error("IndexedDB version changed during snapshot");
        const names = [...db.objectStoreNames].filter(s=>!requested || requested.some(r=>r.store===s)).sort();
        const stores = names.map(store => [store, []]);
        // One transaction keeps a checkpoint and its backup consistent.
        if (names.length) await new Promise((resolve,reject) => {
          const tx = db.transaction(names, "readonly");
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error || new Error("IndexedDB snapshot aborted"));
          for (const [store, rows] of stores) {
            const keys=requested?requested.filter(r=>r.store===store).map(r=>r.key):[undefined];
            for (const key of keys) {
              const cursor = tx.objectStore(store).openCursor(key);
              cursor.onsuccess = () => {
                const current = cursor.result;
                if (!current) return;
                try {
                  rows.push(JSON.stringify({key:current.key,value:current.value},jsonField));
                } catch {
                  reject(new Error("IndexedDB 记录无法无损保存为 JSON"));
                  tx.abort();
                  return;
                }
                if (!requested) current.continue();
              };
            }
          }
        });
        result.indexedDB.push([name, stores, db.version]);
      } finally { db.close(); }
    }
    return result;
  },selection);
  const decodeRows = rows => rows.map(row=>JSON.parse(row));
  return {
    localStorage: Object.fromEntries(raw.localStorage),
    sessionStorage: Object.fromEntries(raw.sessionStorage),
    ...(raw.indexedDB.length ? {indexedDBVersions:Object.fromEntries(raw.indexedDB.map(([name,,version])=>[name,version]))} : {}),
    indexedDB: Object.fromEntries(raw.indexedDB.map(([name, stores]) =>
      [name, Object.fromEntries(stores.map(([store, rows]) => [store, decodeRows(rows)]))]))
  };
}

// Chromium receives real touch input in top-level CSS pixels. A Playwright
// bounding box already includes the cross-origin iframe offset and scrolling.
async function swipe(page,box,from,to) {
  const client=await page.context().newCDPSession(page);
  let touching=false;
  try {
    for(let i=0;i<=12;i++) {
      const x=box.x+from.x+(to.x-from.x)*i/12;
      const y=box.y+from.y+(to.y-from.y)*i/12;
      await client.send("Input.dispatchTouchEvent",{type:i?"touchMove":"touchStart",touchPoints:[{x,y,id:1}]});
      touching=true;
    }
    await client.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    touching=false;
  } finally {
    if (touching) await client.send("Input.dispatchTouchEvent",{type:"touchCancel",touchPoints:[]}).catch(()=>{});
    await client.detach().catch(()=>{});
  }
}

async function perform(page, s, action, timeout) {
  if (!action) return;
  if (action === "resize") return page.topPage.setViewportSize(s.resize);
  if (action === "advanceMs") return page.clock.runFor(s.advanceMs);
  const target = page.locator(s[action]);
  if (action === "press") return target.press(s.key, { timeout });
  if (!s.position) return target[action]({ timeout });
  await target.scrollIntoViewIfNeeded({ timeout });
  const box = await target.boundingBox({ timeout });
  if (!box?.width || !box.height) throw new Error("目标不可见");
  const scale = p => ({ x:p.x * box.width, y:p.y * box.height });
  const position = scale(s.position);
  if (action==="swipe") return swipe(page.topPage,box,position,scale(s.to));
  if (action !== "drag") return target[action]({ position, timeout });
  await target.hover({ position, timeout });
  await page.mouse.down();
  try {
    const end = scale(s.to);
    await page.mouse.move(box.x + end.x, box.y + end.y, { steps:12 });
  } finally { await page.mouse.up(); }
}

async function runSteps(page, steps, trace, demo = false) {
  let changed = false;
  for (const s of steps) {
    page.checkErrors();
    const i = trace.steps.length;
    const action = actionOf(s), timeout = s.timeoutMs ?? 5000;
    const location = demo ? { file:"index.html", step:i+1, selector:s.expect } : stepLocation(s,i);
    const record = { step:i+1, ...s, status:"failed" };
    const read = (stableMs = 0) => page.locator(s.expect).evaluateAll((nodes, { text, stableMs, selector, visible }) => {
      if (nodes.length > 1) throw new Error("断言目标不唯一");
      const node = nodes[0];
      const valueOf = el => {
        if (!el) return null;
        if (!visible) return el.textContent;
        const rect = el.getBoundingClientRect();
        if (!el.checkVisibility({ opacityProperty:true, visibilityProperty:true }) ||
            !rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 ||
            rect.top >= innerHeight || rect.left >= innerWidth) return null;
        return el.innerText ?? el.textContent;
      };
      const actual = valueOf(node);
      if (!stableMs || actual !== text) return { actual };
      // Start watching in the same task as the first match, including changes
      // that revert between two Playwright reads.
      return new Promise(resolve => {
        const finish = value => {
          observer.disconnect();
          clearTimeout(timer);
          resolve({ matched:actual, actual:value });
        };
        // Re-resolve ordinary CSS targets during rerenders. Playwright-only
        // selectors still get a full locator check at the window boundary.
        const root = node.getRootNode();
        let current = () => node.isConnected ? valueOf(node) : null;
        if (CSS.supports(`selector(${selector})`) && root.querySelector(selector) === node) {
          current = () => {
            const matches = root.querySelectorAll(selector);
            return matches.length === 1 ? valueOf(matches[0]) : null;
          };
        }
        const observer = new MutationObserver(() => {
          const value = current();
          if (value !== text) finish(value);
        });
        observer.observe(root, { childList:true, subtree:true, characterData:true, attributes:true });
        const timer = setTimeout(() => finish(current()), stableMs);
      });
    }, { text:s.text, stableMs, selector:s.expect, visible:!!trace.loads })
      .catch(err => {
        page.checkErrors();
        if (!trace.steps[i]) trace.steps.push(record);
        throw diagnostic("INVALID_REPLAY", `${s.expect}：${err.message}`, location);
      });
    record.before = (await read()).actual;
    // Until the pre-input read completes, a pending error still belongs to
    // the previous step (or boot). A new failed record would imply progress.
    page.checkErrors();
    trace.steps.push(record);
    try {
      if (navigation(action)) await page.navigate(record.step,action);
      else await perform(page, s, action, timeout);
    } catch (err) {
      if (err.location) throw err;
      throw diagnostic("REPLAY_ACTION_FAILED", `${action} ${s[action]}：${err.message.split("\n")[0]}`,
        navigation(action) ? location : { ...location, selector:s[action] });
    }
    const end = Date.now() + timeout;
    do {
      page.checkErrors();
      Object.assign(record, await read(s.stableMs));
      page.checkErrors();
      if (record.matched !== undefined) {
        // Resolve the selector again in case the original node was replaced.
        if (record.actual === s.text) record.actual = (await read()).actual;
        page.checkErrors();
        break;
      }
      if (record.actual === s.text || action === "advanceMs" || Date.now() >= end) break;
      await page.waitForTimeout(40);
    } while (true);
    if (record.actual !== s.text) {
      const reason = record.matched === undefined ? "" : `命中后未能稳定保持 ${s.stableMs} 毫秒，`;
      throw diagnostic(action === "advanceMs" ? "TIMER_MISMATCH" : "REPLAY_ASSERTION_FAILED",
        `${s.expect} ${reason}期望 ${JSON.stringify(s.text)}，实际 ${JSON.stringify(record.actual).slice(0,200)}`, location);
    }
    if (s.requireChange && record.before === record.actual) {
      throw diagnostic("REPLAY_NO_EFFECT", `${s.expect} 本步输入未改变断言文本 ${JSON.stringify(record.actual).slice(0,200)}`, location);
    }
    if (s.expectStorage) {
      const storage=await page.snapshotStorage(record.step,s.expectStorage);
      page.checkErrors();
      record.observedStorage=observeStorage(s.expectStorage,storage);
      const mismatch=s.expectStorage.findIndex((expected,j)=>!isDeepStrictEqual(expected,record.observedStorage[j]));
      if (mismatch!==-1) {
        const at=`${location.path}.expectStorage[${mismatch}]`;
        throw diagnostic("STORAGE_ASSERTION_FAILED",`${at} 存档与预期不符`,{...location,path:at});
      }
    }
    if (navigation(action)) await page.capture();
    page.checkErrors();
    if (userInput(action) && record.before !== record.actual) changed = true;
    if (trace.crazy) record.events=trace.events.slice();
    record.status = "passed";
    if (page.recordStep) await page.recordStep();
  }
  if (!changed && !demo) {
    const index = steps.findIndex(s=>userInput(actionOf(s)));
    const i = Math.max(0,index);
    throw diagnostic("REPLAY_NO_EFFECT", "没有输入使断言状态发生变化", stepLocation(steps[i],i));
  }
}

async function starPosition(page) {
  return page.locator("#stage").evaluate(el => {
    const data = el.getContext("2d").getImageData(0,0,el.width,el.height).data;
    let x = 0, y = 0, n = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] !== 250 || data[i+1] !== 204 || data[i+2] !== 21) continue;
      x += i/4 % el.width;
      y += Math.floor(i/4 / el.width);
      n++;
    }
    return n ? { x:x/n/el.width, y:y/n/el.height } : null;
  });
}

async function exerciseDemo(page, evidence, trace) {
  const seconds = await page.locator("#easygame-rules").evaluate(e => JSON.parse(e.textContent).roundSeconds);
  const star = async () => {
    const pos = await starPosition(page);
    if (!pos) throw diagnostic("NO_STAR", "未绘制可点击的星星", { file:"index.html", selector:"#stage" });
    return pos;
  };
  const score = text => ({ expect:"#score", text });
  const time = n => ({ expect:"#time", text:String(n) });
  const restart = { click:"#restart", ...score("0") };
  await runSteps(page, [
    score("0"), time(seconds),
    { click:"#stage", position:{ x:.02, y:.02 }, ...score("0") },
    { click:"#stage", position:await star(), ...score("1") }
  ], trace, true);
  const last = await star();
  await runSteps(page, [{ advanceMs:seconds*1000, ...time(0) }], trace, true);
  await page.screenshot({ path:path.join(evidence,"settled.png") });
  if (await starPosition(page)) throw diagnostic("GAMEPLAY", "结算后仍有星星", { file:"index.html", selector:"#stage" });
  await runSteps(page, [
    { click:"#stage", position:last, ...score("1") },
    restart, time(seconds), restart, time(seconds),
    { advanceMs:1000, ...time(seconds-1) }
  ], trace, true);
  await star();
  return `命中、计分、重开 ${seconds} 秒`;
}

async function exercise(page, steps, evidence, trace) {
  if (steps) {
    await runSteps(page,steps,trace);
    return `完成 ${steps.length} 步${steps.every(s=>s.click) ? "点击" : "交互"}与断言`;
  }
  if (await page.evaluate(() => !!globalThis.__omGame?.state?.().rivals)) {
    await page.waitForFunction(() => __omGame.state().assetsReady === 16);
    const canvas = page.locator("canvas").first(), box = await canvas.boundingBox();
    const x = box.x + box.width * .5, y = box.y + box.height * .55;
    const initial = await page.evaluate(() => __omGame.state());
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x+box.width*.3,y+box.height*.08,{steps:5});
    await page.waitForFunction(vol => {
      const s = __omGame.state();
      return s.running && s.players["player-1"].x > 260 && s.elapsed > .25 && s.volume > vol;
    }, initial.volume);
    await page.mouse.up();
    const state = await page.evaluate(() => __omGame.state());
    await page.screenshot({path:path.join(evidence,"playing.png")});
    const tests = await page.evaluate(() => __omGame.runSelfTests());
    if (Object.keys(tests).length !== 3 || !Object.values(tests).every(t=>t.pass) || state.rivals.length !== 3 || state.remaining >= initial.remaining) fail("GAMEPLAY", "计时、对手或计分逻辑不符");
    await page.evaluate(() => __omGame.restart());
    await page.waitForFunction(v => __omGame.state().phase === "ready" && __omGame.state().volume === v, initial.volume);
    return { initial, state, tests, restart:true };
  }
  return null;
}

const entry = { file:"index.html" };

// Inspect the composited viewport, including CSS, WebGL and overlays. DOM text
// alone is misleading when the game is transparent, off-screen or covered.
async function captureFrame(page, file) {
  const deadline = Date.now() + 5000;
  let lastScreenshotErr = null;
  do {
    page.checkErrors();
    let png;
    try {
      png = await page.screenshot({ scale:"css" });
      lastScreenshotErr = null;
    } catch (err) {
      if (!/Unable to capture screenshot|Protocol error/i.test(err?.message || "")) throw err;
      lastScreenshotErr = err;
      await page.waitForTimeout(100);
      continue;
    }
    const painted = await page.evaluate(async data => {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type:"image/png" }));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d");
      context.drawImage(image,0,0);
      image.close();
      const pixels = new Uint32Array(context.getImageData(0,0,canvas.width,canvas.height).data.buffer);
      return pixels.some(pixel => pixel !== pixels[0]);
    }, png.toString("base64"));
    page.checkErrors();
    if (painted) {
      fs.writeFileSync(file,png);
      return;
    }
    await page.waitForTimeout(100);
  } while (Date.now() < deadline);
  if (lastScreenshotErr) throw lastScreenshotErr;
  throw diagnostic("BLANK_SCREEN", `未检测到可见画面 (${path.basename(file)})`, entry);
}

function checkEvents(platformId, events, location = entry) {
  if (platformId === "youtube-playables") {
    if (!events.includes("ready")) throw diagnostic("READY_HOOK_MISSING", "未观察到 easygame:ready", location);
    if (events.join(",") !== "ready,frame,interactive") {
      throw diagnostic("SDK_READY_MISMATCH", `YouTube 就绪回调次数或顺序异常：${events.join(",")}`, location);
    }
  }
  if (platformId === "telegram-miniapp" && events.filter(e=>e==="telegram").length !== 1) {
    throw diagnostic("SDK_READY_MISMATCH", "Telegram 未正确就绪", location);
  }
}

function scriptLocation(err) {
  const [match,caller] = (err.stack||"").matchAll(/https:\/\/play\.easygame\.invalid\/game\/([^\s?]+?)(?:\?[^\s]*)?:(\d+):(\d+)/g);
  if (!match) return entry;
  const location={file:match[1],line:Number(match[2]),column:Number(match[3])};
  if (caller) {
    location.callerLine=Number(caller[2]);
    location.callerColumn=Number(caller[3]);
    if (caller[1]!==match[1]) location.callerFile=caller[1];
  }
  return location;
}

// Serve bytes from the unpacked archive only. No localhost access or live SDK calls.
export async function replay(browser, root, config, evidence, platformId = "source", recorder = null) {
  const steps = config?.adapt?.replay;
  const seed = config?.adapt?.seed;
  if (!browser) {
    if (seed!==undefined || (Array.isArray(steps) && steps.some(s=>s?.expectStorage!==undefined)))
      fail("STORAGE_SNAPSHOT_FAILED","存档验收需要 playwright-core 与 Chromium");
    return { status:"not_run", reason:"未安装可选的 playwright-core 与 Chromium" };
  }
  const tree = inventory(root);
  const html = fs.readFileSync(path.join(root,"index.html"),"utf8");
  const demo = !steps && /<script\b[^>]*\bid=["']easygame-rules["']/i.test(html)
    && /<canvas\b[^>]*\bid=["']stage["']/i.test(html);
  const crazy=platformId==="crazygames" && html.includes('data-easygame-crazy="v3"');
  const orientation=config?.platforms?.["taptap-play"]?.screenOrientation;
  if (platformId==="taptap-play" && orientation!==undefined && ![0,1].includes(orientation))
    fail("INVALID_ORIENTATION","TapTap 屏幕方向应为 0（横屏）或 1（竖屏）");
  const landscape=platformId==="taptap-play" && orientation===0;
  const run = { browser, root, tree, steps, demo, platformId, crazy, landscape, seed, recorder };
  const result = await replayOnce(run,evidence);
  if ((platformId === "youtube-playables" || crazy || platformId==="telegram-miniapp") && result.status === "passed") {
    // Exercise the very same package in a fresh context without the host SDK.
    await replayOnce(run,path.join(evidence,"sdk-offline"),true);
  }
  return result;
}

function gameSurface(page,frame) {
  if(!frame) throw diagnostic("FRAME_MISSING","嵌入页面未加载",entry);
  return {topPage:page,clock:page.clock,mouse:page.mouse,screenshot:page.screenshot.bind(page),
    title:frame.title.bind(frame),evaluate:frame.evaluate.bind(frame),locator:frame.locator.bind(frame),
    waitForFunction:frame.waitForFunction.bind(frame),waitForTimeout:frame.waitForTimeout.bind(frame)};
}

async function replayOnce({ browser, root, tree, steps, demo, platformId, crazy, landscape, seed, recorder }, evidence, offline = false) {
  fs.mkdirSync(evidence, {recursive:true});
  const embedded = platformId === "itch-io" || platformId === "google-playground";
  const viewport = landscape ? {width:844,height:390} : { width:390, height:844 };
  const allowed = new Set(tree.files.map(([name])=>name));
  const events = [];
  let browserError, replaying = false;
  const trace = { version:1, platformId, crazy, browser:browser.version(), payloadTreeSha256:tree.sha,
    viewport, embedded, deviceScaleFactor:2, environment:"browser", offline, events, resources:[], steps:[] };
  function reportError(code, message, location) {
    if (browserError) return;
    const record = replaying && trace.steps.at(-1);
    if (record) {
      record.status = "failed";
      location = { ...location, step:record.step };
    }
    browserError = diagnostic(code,message,location);
  }
  function checkErrors() {
    if (browserError) throw browserError;
  }
  const seedUrl = `${origin}/__easygame-seed`;
  let surface;
  async function snapshotStorage(nextStep,checks) {
    // A pending IDB upgrade can leave open() waiting indefinitely. The
    // deadline belongs to the host, independent of the game's clock.
    let timer;
    try {
      return await Promise.race([readStorage(surface,checks),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error("存档读取超时（5 秒）")),5000);
      })]);
    } catch (err) {
      trace.storageError=err.message;
      const load=trace.loads?.at(-1);
      if (load) load.storageError=err.message;
      const location=nextStep?stepLocation(steps[nextStep-1],nextStep-1):entry;
      throw diagnostic("STORAGE_SNAPSHOT_FAILED",
        `${checks?"步骤":nextStep?"导航前":"最终"}存档快照读取失败：${err.message}`,location);
    } finally {
      clearTimeout(timer);
    }
  }
  const ctx = await browser.newContext({ viewport, deviceScaleFactor:2, locale:"en-US",
    hasTouch:Array.isArray(steps) && steps.some(s=>s?.tap || s?.swipe),
    acceptDownloads:false, serviceWorkers:"block", permissions:[] });
  try {
    if (steps !== undefined) validateSteps(steps, crazy);
    if (seed !== undefined) {
      if (steps === undefined) {
        throw diagnostic("INVALID_REPLAY", "adapt.seed 需要与 adapt.replay 步骤一起使用", { file:"publish.config.json", path:"adapt.seed" });
      }
      seed = validateSeed(seed);
      trace.seed = seed;
    }
    const documentKey=randomUUID();
    if (steps?.some(s=>s.reload || s.reopen)) {
      trace.loads = [];
      await ctx.addInitScript(key=>{
        const bytes=crypto.getRandomValues(new Uint8Array(16));
        Object.defineProperty(document,key,{value:Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("")});
      },documentKey);
    }
    const trackTabs=steps?.some(s=>s.reopen);
    let tab=1;
    let page = await newGamePage();
    if (demo || steps?.some(s=>s.advanceMs)) {
      const start = new Date("2025-01-01T00:00:00Z");
      await page.clock.install({ time:start });
      await page.clock.pauseAt(new Date(start.getTime()+10000));
    }
    async function newGamePage() {
      const fresh=await ctx.newPage();
      fresh.setDefaultTimeout(5000);
      await fresh.exposeFunction("__egRecord", event => {
        events.push(event);
        trace.loads?.at(-1)?.events.push(event);
      });
      await fresh.exposeFunction("__egResourceError", url => {
        if (offline && Object.hasOwn(mocks,url)) return;
        const file = url.split(/[?#]/)[0].replace(`${origin}/game/`,"");
        reportError("RESOURCE_ERROR", "资源加载或解码失败", { file });
      });
      if (platformId === "xiaohongshu-widget") {
        await fresh.exposeFunction("__egCspViolation", (directive, blockedUri, sourceFile, lineNumber) => {
          const file = sourceFile ? String(sourceFile).replace(`${origin}/game/`, "") : "index.html";
          reportError("XHS_CSP_VIOLATION", `小红书严格 CSP 拦截（${directive}：${blockedUri || "inline"}）`, { file, line: lineNumber || undefined });
        });
      }
      fresh.on("pageerror", err=>{
        // Chromium includes the storage key in the exception text. A full
        // origin is not a source defect, even in the full patch protocol.
        if (err.name==="QuotaExceededError") {
          reportError("BROWSER_QUOTA_EXCEEDED",quotaMessage,scriptLocation(err));
          return;
        }
        const type=/^(?:Type|Reference|Syntax|Range)Error$/.test(err.name)?`${err.name}: `:"";
        reportError("PAGE_ERROR",type+err.message,scriptLocation(err));
      });
      return fresh;
    }
    await ctx.addInitScript(() => {
      document.addEventListener("easygame:ready",()=>window.__egRecord("ready"));
      document.addEventListener("securitypolicyviolation", e => {
        if (typeof window.__egCspViolation === "function") {
          window.__egCspViolation(e.violatedDirective || e.effectiveDirective || "csp", e.blockedURI || "", e.sourceFile || "", e.lineNumber || 0);
        }
      });
      window.addEventListener("error", ({target}) => {
        if (target instanceof HTMLImageElement || target instanceof HTMLScriptElement) {
          window.__egResourceError(target.currentSrc || target.src);
        }
      }, true);
    });
    await ctx.routeWebSocket("**/*", socket => {
      reportError("NETWORK_BLOCKED","不允许 WebSocket 访问",entry);
      socket.close();
    });
    await ctx.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (seed && url.href === seedUrl) {
        return route.fulfill({contentType:"text/html",body:"<!doctype html><meta charset=utf-8><title>seed</title>"});
      }
      if (embedded && url.href===embed && route.request().isNavigationRequest() && !route.request().frame().parentFrame()) {
        return route.fulfill({contentType:"text/html",body:`<!doctype html><style>iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style>
          <iframe name="game" sandbox="allow-scripts allow-same-origin allow-pointer-lock" src="${origin}/game/index.html"></iframe>`});
      }
      if (offline && Object.hasOwn(mocks,url.href)) {
        trace.resources.push({ file:url.href, status:"simulated_failure" });
        return route.abort();
      }
      if (Object.hasOwn(mocks,url.href)) {
        trace.environment = "mock-sdk";
        trace.resources.push({ file:url.href, status:"mocked" });
        return route.fulfill({contentType:"text/javascript",body:mocks[url.href]});
      }
      const local = url.origin === origin && url.pathname.startsWith("/game/");
      let key;
      try { key = decodeURIComponent(url.pathname.slice("/game/".length)); } catch { /* deny malformed paths */ }
      if (!local || !allowed.has(key)) {
        const file = local && key || `${url.origin}${url.pathname}`;
        trace.resources.push({ file, status:"blocked" });
        reportError(local ? "MISSING_RESOURCE" : "NETWORK_BLOCKED", "资源不可用", { file });
        return route.abort();
      }
      trace.resources.push({ file:key, status:"served" });
      const headers = platformId === "xiaohongshu-widget" && /\.html?$/i.test(key)
        ? { "Content-Security-Policy": XHS_STRICT_CSP }
        : undefined;
      return route.fulfill({path:path.join(root,key),contentType:types[key.split(".").pop().toLowerCase()] || "application/octet-stream",headers});
    });
    // A later boot must neither compensate for a missing SDK call nor make
    // a valid earlier boot look like a duplicate. Keep the aggregate trace too.
    async function finishLoad(nextStep) {
      checkErrors();
      const load = trace.loads?.at(-1);
      if (load) load.resourceEnd = trace.resources.length;
      const location = load?.step ? { ...entry, step:load.step } : entry;
      if (!offline) checkEvents(platformId,load?.events ?? events,location);
      const sdk = platformId === "youtube-playables" ? youtubeSdk : platformId === "telegram-miniapp" ? telegramSdk : null;
      if (load && sdk) {
        const status = offline ? "simulated_failure" : "mocked";
        const attempts = trace.resources.slice(load.resourceStart).filter(r=>r.file===sdk && r.status===status);
        if (attempts.length !== 1) {
          throw diagnostic("SDK_READY_MISMATCH", `SDK 加载次数异常 (${status})：${attempts.length}`, location);
        }
      }
      if (seed) {
        const storage=await snapshotStorage(nextStep);
        if (load) load.storage=storage;
        // The final load and the final report describe the same checkpoint.
        if (!nextStep) trace.storage=storage;
        checkErrors();
      }
    }
    surface = { checkErrors, navigate, snapshotStorage, async capture() {
      const load = trace.loads?.at(-1);
      const file = load?.step ? `${steps[load.step-1].reopen?"reopen":"reload"}-${load.step}.png` : "start.png";
      await captureFrame(surface,path.join(evidence,file));
      if (load) load.screenshot = file;
    }};
    async function navigate(step = 0,action) {
      const previous = trace.loads?.at(-1);
      if (previous) await finishLoad(step);
      if (action==="reopen") {
        // Retain origin storage, not the previous page's sessionStorage,
        // timers, JS globals or opener. Preserve any replayed viewport change.
        const size=page.viewportSize();
        await page.close();
        if(!page.isClosed()) throw new Error("旧游戏页未关闭");
        page=await newGamePage();
        if(await page.opener()) throw new Error("新游戏页继承了旧标签页");
        await page.setViewportSize(size);
        tab++;
      }
      trace.loads?.push({ step, events:[], resourceStart:trace.resources.length, ...(trackTabs?{tab}:{}) });
      if (action==="reload") await page.reload({timeout:15000});
      else await page.goto(embedded?embed:`${origin}/game/index.html`, {timeout:15000});
      // Reload the host, then bind every action and the final checks to the
      // new game frame. Keep the page, storage, routing and listeners alive.
      const frame = embedded ? page.frame({name:"game"}) : page.mainFrame();
      Object.assign(surface,gameSurface(page,frame));
      const load = trace.loads?.at(-1);
      if (load) {
        Object.assign(load,await page.evaluate(key=>({
          navigationType:performance.getEntriesByType("navigation")[0]?.type,
          timeOrigin:performance.timeOrigin,documentId:document[key]
        }),documentKey));
        const game=embedded ? await frame.evaluate(key=>({
          timeOrigin:performance.timeOrigin,documentId:document[key]
        }),documentKey) : load;
        load.gameTimeOrigin=game.timeOrigin;
        load.gameDocumentId=game.documentId;
        const problem=loadIdentityError(trace.loads,trace.loads.length-1,embedded);
        if (problem || load.navigationType !== (action==="reload"?"reload":"navigate"))
          throw new Error(`未检测到顶层页面与游戏文档重载：${problem || "navigation type"}`);
      }
      checkErrors();
    }
    if (seed) await seedStorage(page, seed, seedUrl);
    await navigate();
    await surface.capture();
    if (recorder) {
      await recorder.start(() => surface.topPage);
      // Only pace replays whose game clock is paused. Real-time assertions
      // must not wait for an artificial cut between inputs.
      const pacedSteps=demo ? 12 : steps?.some(s=>s.advanceMs) ? steps.length : 0;
      surface.recordStep = () => recorder.frame(pacedSteps);
    }
    replaying = true;
    const interaction = demo ? await exerciseDemo(surface,evidence,trace) : await exercise(surface,steps,evidence,trace);
    replaying = false;
    if (recorder) await recorder.finish(Boolean(interaction));
    checkErrors();
    await page.setViewportSize(landscape?{width:800,height:360}:{width:360,height:800});
    await captureFrame(surface,path.join(evidence,"compact.png"));
    const title = await surface.title();
    await finishLoad();
    if (!offline && crazy) checkCrazy(trace,steps);
    trace.status = interaction ? "passed" : "not_run";
    const envName = platformId === "xiaohongshu-widget"
      ? "xhs-offline-csp"
      : platformId === "google-playground"
        ? "google-playground-iframe"
        : platformId === "taptap-maker"
          ? "taptap-maker-browser"
          : "browser";
    return {status:trace.status, reason:interaction?undefined:"首屏已显示，暂无可验证的交互脚本", boot:true,
      environment:envName,
      ...(platformId === "xiaohongshu-widget" ? { cspEnforced: true, deviceValidation: "not_verified" } : {}),
      ...(platformId === "google-playground" ? { sandboxedIframe: true, deviceValidation: "not_verified" } : {}),
      ...(platformId === "taptap-maker" ? { independentFromPlay: true, deviceValidation: "not_verified" } : {}),
      embedded, viewport, sdk:trace.environment==="mock-sdk"?"simulated":undefined,
      browser:browser.version(), title, events, interaction };
  } catch(err) {
    replaying = false;
    const problem = browserError || (err.location ? err : diagnostic(err.code || "BROWSER_ERROR",err.message,entry));
    await ctx.pages()[0]?.screenshot({path:path.join(evidence,"failed.png"),timeout:1500}).catch(()=>{});
    if (offline) problem.message = `${platformId} SDK 加载失败时：${problem.message}`;
    trace.status = "failed";
    trace.error = { code:problem.code, message:problem.message, location:problem.location };
    throw Object.assign(problem,{ platformId, phase:"validating" });
  } finally {
    recorder?.stop();
    if (trace.error && seed && surface?.evaluate && trace.storage===undefined && trace.storageError===undefined) {
      try { trace.storage=await snapshotStorage(); }
      catch { /* Keep the original interaction error and the snapshot diagnostic. */ }
    }
    await ctx.close();
    const last = trace.loads?.at(-1);
    if (last) last.resourceEnd = trace.resources.length;
    fs.writeFileSync(path.join(evidence,"replay.json"), JSON.stringify(trace,null,2));
  }
}

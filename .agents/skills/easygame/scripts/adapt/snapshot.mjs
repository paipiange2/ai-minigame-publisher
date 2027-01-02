import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { executableScript, htmlScripts, htmlTitle, maskInertHtml, scriptSrc } from "./html-scripts.mjs";

export const digest = data => createHash("sha256").update(Buffer.isBuffer(data) ? data : JSON.stringify(data)).digest("hex");
export const read = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
// Windows viewers and antivirus scanners can briefly lock a freshly written
// file or directory. Retry only transient rename errors a bounded number of times.
export function move(from, to) {
  const transient = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; }
    catch (err) {
      if (!transient.has(err.code) || attempt >= 4) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt);
    }
  }
}
export function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  move(tmp, file);
}
export function fail(code, message) { throw Object.assign(new Error(message), { code }); }
export function inside(root, name) {
  const full = path.resolve(root, name);
  const rel = path.relative(root, full);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) fail("OUTSIDE_ROOT", "路径超出工程目录");
  return full;
}
export function store() {
  return path.resolve(process.env.EASYGAME_ADAPT_HOME || path.join(os.homedir(), ".easygame", "adapt"));
}
export function record(type, id) {
  if (!/^(job|rel)_[a-f0-9-]{36}$/.test(id)) fail("BAD_ID", "无效的任务或版本编号");
  return path.join(store(), type, id);
}

const privateFile = /^(?:\.|node_modules$|dist-publish$|publish(?:\.config|-report|-history)\.json$|thumbs\.db$|credentials\.json$|id_rsa)|\.(?:pem|key|pfx|p12|log)$/i;
export function inventory(dir, exclude = null) {
  const files = [], names = new Set();
  let size = 0;
  function walk(base, prefix) {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (exclude && (privateFile.test(entry.name) || exclude.has(entry.name))) continue;
      const file = path.join(base, entry.name), name = prefix + entry.name;
      if (entry.isSymbolicLink() || /[\\:\0]/.test(entry.name)) fail("UNSAFE_PATH", `不允许链接或特殊路径：${name}`);
      const key = name.normalize().toLowerCase();
      if (names.has(key)) fail("COLLISION", `大小写或规范化路径冲突：${name}`);
      names.add(key);
      if (entry.isDirectory()) { walk(file, name + "/"); continue; }
      if (!entry.isFile()) fail("UNSAFE_PATH", name);
      size += fs.statSync(file).size;
      if (size > 256 * 1024 ** 2 || files.length >= 15000) fail("LIMIT", "超出本地构建预算：256 MiB / 15000 个文件");
      const bytes = fs.readFileSync(file);
      if (bytes.length < 256 && bytes.toString().startsWith("version https://git-lfs.github.com/spec/")) fail("LFS_POINTER", `${name} 是 LFS 指针，请拉取真实资源`);
      files.push([name, bytes.length, digest(bytes)]);
    }
  }
  walk(dir, "");
  files.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  return { files, size, sha: digest(files) };
}

export function source(project) {
  const root = fs.realpathSync(project);
  const cfg = path.join(root, "publish.config.json");
  if (fs.existsSync(cfg) && fs.lstatSync(cfg).isSymbolicLink()) fail("UNSAFE_PATH", "配置不能为链接");
  const config = fs.existsSync(cfg) ? read(cfg) : {};
  let web = inside(root, config.entryDir || ".");
  if (!fs.existsSync(path.join(web, "index.html")) && fs.existsSync(path.join(web, "dist", "index.html"))) {
    web = path.join(web, "dist");
  }
  const hasIndex = fs.existsSync(path.join(web, "index.html"));
  const isMiniGameStandard = !hasIndex &&
    fs.existsSync(path.join(web, "game.js")) &&
    fs.existsSync(path.join(web, "game.json")) &&
    fs.existsSync(path.join(web, "project.config.json"));
  if (!hasIndex && !isMiniGameStandard) fail("NEEDS_BUILD", "请先生成 index.html 或 dist/index.html");
  inside(root, fs.realpathSync(web));
  if (path.relative(root, web) !== path.relative(root, fs.realpathSync(web))) fail("UNSAFE_PATH", "入口不能通过链接访问");
  if (!path.relative(root, store()).startsWith("..") && !path.isAbsolute(path.relative(root, store()))) fail("OUTSIDE_ROOT", "构建缓存必须位于工程之外");
  const tree = inventory(web, new Set(config.exclude || []));
  if (isMiniGameStandard) {
    let projCfg = {};
    try { projCfg = read(path.join(web, "project.config.json")); } catch { /* ignore invalid JSON here */ }
    const gameJsHead = fs.readFileSync(path.join(web, "game.js"), "utf8").slice(0, 65536);
    const hasWechatSignal = projCfg?.compileType === "game" || /\bwx\s*\./.test(gameJsHead);
    const hasDouyinSignal = /\b(?:dy|tt)\s*\./.test(gameJsHead) ||
      /douyin-interact-bridge|openplay/i.test(gameJsHead) ||
      Boolean(projCfg?.openplay || projCfg?.engine === "douyin");
    const kind = hasWechatSignal && hasDouyinSignal
      ? "ambiguous-minigame"
      : hasWechatSignal
        ? "wechat-minigame-standard"
        : "douyin-xiaozhan-standard";
    const profile = {
      schemaVersion: 1, sourceTreeSha256: tree.sha, kind, entry: "game.js",
      webRoot: path.relative(root, web) || ".", size: tree.size, files: tree.files.length,
      renderers: ["canvas"], title: config.title || projCfg?.projectname || path.basename(root), ready: false
    };
    return { root, web, config, profile, tree, projectId: digest(root) };
  }
  if (!tree.files.some(([f]) => f === "index.html")) fail("NEEDS_BUILD", "找不到可发布的 index.html");
  const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
  const markup = maskInertHtml(html);
  const hook=/dispatchEvent\s*\(\s*new (?:Custom)?Event\s*\(\s*["']easygame:ready["']/;
  const inlineReady=htmlScripts(html).some(({attrs,code})=>scriptSrc(attrs)===undefined &&
    executableScript(attrs) && hook.test(code));
  const ready=inlineReady||tree.files.some(([file,size])=>/\.m?js$/i.test(file)&&size<2*1024**2&&
    hook.test(fs.readFileSync(path.join(web,file),"utf8")));
  const names = new Set(tree.files.map(([f]) => f));
  const douyinProject = names.has("openplay.json") && names.has("scenes/feed.js") && names.has("scenes/detail.js");
  const profile = {
    schemaVersion: 1, sourceTreeSha256: tree.sha, kind: "h5-web", entry: "index.html",
    webRoot: path.relative(root, web) || ".", size: tree.size, files: tree.files.length,
    renderers: [/<canvas\b/i.test(markup) ? "canvas" : "dom"],
    title: config.title || htmlTitle(html) || path.basename(root),
    ready,
    ...(douyinProject ? { douyinProject: true } : {})
  };
  return { root, web, config, profile, tree, projectId: digest(root) };
}
export function snapshot(src) {
  const dest = path.join(store(), "snapshots", src.tree.sha);
  if (!fs.existsSync(dest)) {
    const stage = dest + "-" + randomUUID();
    for (const [name] of src.tree.files) {
      const file = path.join(stage, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(path.join(src.web, name), file);
    }
    if (inventory(stage).sha !== src.tree.sha || source(src.root).tree.sha !== src.tree.sha) fail("SOURCE_CHANGED", "源码已变化，请重新构建");
    try { move(stage, dest); } catch (err) { if (!fs.existsSync(dest)) throw err; }
  }
  if (inventory(dest).sha !== src.tree.sha) fail("SNAPSHOT_CHANGED", "快照摘要不匹配");
  return dest;
}

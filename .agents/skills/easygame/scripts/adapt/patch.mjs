import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Script } from "node:vm";
import { spawnSync } from "node:child_process";
import { digest, fail, inside, move } from "./snapshot.mjs";

// Resolve tooling relative to EasyGame, never from the candidate.
let acorn;
try {
  const parser = createRequire(import.meta.url)("acorn");
  if (Number.parseInt(parser.version, 10) >= 8) acorn = parser;
}
catch (err) { if (err.code !== "MODULE_NOT_FOUND") throw err; }

const text = s => typeof s === "string" && !!s.trim();
const strings = a => Array.isArray(a) && a.length && a.every(text);
const shape = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));
const lines = s => s ? s.split(/\r\n|[\n\r\u2028\u2029]/).length : 0;

function validate(p, options) {
  const { issue, files, taskId } = options ?? {};
  if (!shape(p, ["schemaVersion", "taskId", "issue", "reason", "edits", "expectedChecks"]) ||
      p.schemaVersion !== 1 || !text(p.reason) || !strings(p.expectedChecks) ||
      !Array.isArray(p.edits) || !p.edits.length || !strings(files))
    fail("PATCH_SCHEMA", "补丁字段或文件白名单不合法");
  if (!text(taskId) || !text(issue) || p.taskId !== taskId || p.issue !== issue)
    fail("PATCH_CONTEXT", "任务号或问题编号不匹配");
  if (p.edits.length > 16 || Buffer.byteLength(JSON.stringify(p)) > 65536)
    fail("PATCH_LIMIT", "补丁超过 16 处或 64 KiB");

  const groups = new Map(), names = new Set();
  let count = 0;
  for (const e of p.edits) {
    if (!shape(e, ["file", "baseSha256", "before", "after"]) || !text(e.file) ||
        !text(e.before) || typeof e.after !== "string" || e.before === e.after ||
        typeof e.baseSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(e.baseSha256) ||
        /[\0\uD800-\uDFFF\u202a-\u202e\u2066-\u2069]/u.test(e.after))
      fail("PATCH_SCHEMA", "编辑字段不合法或内容未变化");
    count += lines(e.before) + lines(e.after);
    if (count > 200) fail("PATCH_LIMIT", "补丁增删合计超过 200 行");
    if (!files.includes(e.file)) fail("PATCH_FILE", "文件不在允许范围内");
    if (!groups.has(e.file)) {
      const key = e.file.normalize().toLowerCase();
      if (names.has(key)) fail("PATCH_FILE", "文件名冲突");
      names.add(key);
      groups.set(e.file, []);
    }
    groups.get(e.file).push(e);
  }
  return groups;
}

const protectedName = /(?:^|[-_.])(?:node_modules|vendor|third[-_]?party|tests?|spec|checks?|validat\w*|verify|platforms?|rules?|snapshots?|publish\w*|config|credentials?|secrets?|tokens?|keys?|lock|sdk\w*|\w*sdk|ytgame|telegram-web-app|game_api|wx|tt)(?:[-_.]|$)/i;
function readSource(root, name) {
  if (name !== "index.html" && !/\.m?js$/.test(name)) fail("PATCH_FILE", "只允许 JS 和入口内联脚本");
  const parts = name.split("/");
  for (const part of parts) {
    if (!part || part.startsWith(".") || /[. ]$|[\\:~<>|?*"\p{C}]|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part) ||
        protectedName.test(part)) fail("PATCH_FILE", "路径不合法或文件受保护");
  }
  let file = root, stat = fs.lstatSync(root);
  if (!stat.isDirectory()) fail("PATCH_FILE", "候选根目录不合法");
  for (const part of parts) {
    file = inside(root, path.join(file, part));
    stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) fail("PATCH_FILE", "文件不存在或路径包含链接");
  }
  if (!stat.isFile() || stat.nlink !== 1) fail("PATCH_FILE", "不是独立普通文件");
  if (stat.size > 2 * 1024 ** 2) fail("PATCH_LIMIT", "单文件超过 2 MiB");
  const bytes = fs.readFileSync(file), source = bytes.toString("utf8");
  if (source.includes("\0") || !bytes.equals(Buffer.from(source))) fail("PATCH_FILE", "需要 UTF-8 文本文件");
  return { file, name, source, sha: digest(bytes), mode: stat.mode };
}

// Only recognize unambiguous HTML. Skip quoted attributes, comments and raw
// text as units so that a literal "<script>" cannot grant an editable range.
function inlineScripts(html) {
  const scripts = [];
  const invalid = () => fail("PATCH_HTML", "无法安全确定内联脚本边界");
  const tag = /<(\/?)([a-z][\w:-]*)(?=[\t\n\f\r />])((?:[^<>"']|"[^"]*"|'[^']*')*)>/iy;
  for (let i = 0; (i = html.indexOf("<", i)) !== -1;) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end < 0) invalid();
      i = end + 3;
      continue;
    }
    if (/^<!doctype html>/i.test(html.slice(i, i + 15))) { i += 15; continue; }
    tag.lastIndex = i;
    const match = tag.exec(html);
    if (!match) invalid();
    i = tag.lastIndex;
    const [, closing, raw, attrs] = match, name = raw.toLowerCase();
    if (closing) continue;
    if (/^(?:svg|math|plaintext|template)$/.test(name)) invalid();
    if (!/^(?:script|style|textarea|title|noscript|iframe|xmp|noembed|noframes)$/.test(name)) continue;
    const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "ig");
    close.lastIndex = i;
    const end = close.exec(html);
    if (!end || !/^[\t\n\f\r ]*>/.test(html.slice(close.lastIndex))) invalid();
    if (name === "script") {
      if (html.slice(i, end.index).includes("<!--")) invalid();
      const attr = /[\t\n\f\r ]+([\w:-]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;
      const values = new Map();
      for (let j = 0; attrs.slice(j).trim(); ) {
        attr.lastIndex = j;
        const a = attr.exec(attrs);
        if (!a || values.has(a[1].toLowerCase())) invalid();
        values.set(a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "");
        j = attr.lastIndex;
      }
      const type = (values.get("type") || "").trim().toLowerCase();
      if (!values.has("src") && !values.has("language") && /^(?:module|(?:text|application)\/javascript)?$/.test(type))
        scripts.push({ start: i, end: end.index, module: type === "module" });
    }
    i = html.indexOf(">", close.lastIndex) + 1;
  }
  return scripts;
}

const globals = new Set(("window document globalThis self console navigator location performance " +
  "dispatchEvent addEventListener removeEventListener Event CustomEvent Image Audio " +
  "requestAnimationFrame cancelAnimationFrame setTimeout clearTimeout setInterval clearInterval " +
  "Math JSON Date String Number Boolean Object Array Map Set Promise Error TypeError RegExp " +
  "parseInt parseFloat isNaN isFinite undefined NaN Infinity innerWidth innerHeight devicePixelRatio").split(" "));
const scopeError = name => fail("PATCH_SCOPE", `无法确认标识符作用域：${name}`);

// Collect bindings before resolving references. Blocks, parameters and loops
// must not donate declarations to their parent or to a sibling function.
function freeNames(tree) {
  const refs = [], free = new Map();
  function bind(node, scope, at) {
    if (!node) return;
    switch (node.type) {
      case "Identifier": scope.names.set(node.name, at); break;
      case "RestElement": bind(node.argument, scope, at); break;
      case "AssignmentPattern": bind(node.left, scope, at); visit(node.right, scope); break;
      case "ArrayPattern": for (const item of node.elements) bind(item, scope, at); break;
      case "ObjectPattern":
        for (const item of node.properties) {
          if (item.computed) visit(item.key, scope);
          bind(item.value || item, scope, at);
        }
    }
  }
  function visit(node, parent) {
    if (!node?.type) return;
    const type = node.type;
    if (type === "FunctionDeclaration") bind(node.id, parent, 0);
    if (type === "ClassDeclaration") bind(node.id, parent, node.start);
    const fn = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(type);
    const block = /^(?:Program|BlockStatement|CatchClause|For(?:In|Of)?Statement|SwitchStatement|ClassExpression|ClassDeclaration|StaticBlock)$/.test(type);
    const scope = fn || block ? { parent, names: new Map() } : parent;
    if (fn) {
      if (type !== "ArrowFunctionExpression") scope.names.set("arguments", 0);
      bind(node.id, scope, 0);
      for (const arg of node.params) bind(arg, scope, arg.end);
      visit(node.body, scope);
      return;
    }
    switch (type) {
      case "Identifier": refs.push([node, scope]); return;
      case "VariableDeclarator":
        bind(node.id, scope, node.end);
        visit(node.init, scope);
        return;
      case "ImportDeclaration":
        for (const item of node.specifiers) bind(item.local, scope, 0);
        return;
      case "CatchClause": bind(node.param, scope, 0); visit(node.body, scope); return;
      case "ClassExpression": case "ClassDeclaration":
        visit(node.superClass, scope); bind(node.id, scope, node.start); visit(node.body, scope); return;
      case "MemberExpression":
        visit(node.object, scope); if (node.computed) visit(node.property, scope); return;
      case "Property": case "MethodDefinition": case "PropertyDefinition":
        if (node.computed) visit(node.key, scope);
        visit(node.value, scope);
        return;
      case "ExportSpecifier": visit(node.local, scope); return;
      case "LabeledStatement": visit(node.body, scope); return;
      case "BreakStatement": case "ContinueStatement": case "MetaProperty": return;
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) for (const item of child) visit(item, scope);
      else if (child?.type) visit(child, scope);
    }
  }
  visit(tree, null);
  for (const [{ name, start }, scope] of refs) {
    let owner = scope;
    while (owner && !owner.names.has(name)) owner = owner.parent;
    if (owner ? owner.names.get(name) <= start : globals.has(name)) continue;
    free.set(name, (free.get(name) || 0) + 1);
  }
  return free;
}

function syntax(source, module) {
  if (!module) return new Script(source); // Compile only; never run candidate code.
  const check = spawnSync(process.execPath, ["--input-type=module", "--check"], {
    input: source, windowsHide: true, timeout: 5000, env: { ...process.env, NODE_OPTIONS: "" }
  });
  if (check.status !== 0) throw new SyntaxError();
}

// Without Acorn accept only lexically simple edits. Do not infer declarations
// from text inside comments, strings, regexes, templates or nested scopes.
function simpleTokens(source) {
  const lexer = /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[$\w]+|=>|[{}()[\].,;:?+*=!%&|^<>~/-]/y;
  const tokens = [];
  for (let i = 0; i < source.length;) {
    lexer.lastIndex = i;
    const m = lexer.exec(source);
    if (!m) scopeError("复杂语法需要 acorn");
    i = lexer.lastIndex;
    const token = m[0];
    if (token === "/") {
      const last = tokens.at(-1) || "";
      if (!/^[\w$]+$/.test(last) || /^(return|yield|throw|case|typeof|void|new|await|in|of|else|do|delete|instanceof)$/.test(last))
        scopeError("正则或歧义除法需要 acorn");
    }
    if (!/^(?:\s|\/\/|\/\*)/.test(token)) tokens.push(token);
  }
  return tokens;
}

function fallbackScope(before, after) {
  const a = simpleTokens(before), b = simpleTokens(after);
  let i = 0, j = 0;
  while (i < a.length && a[i] === b[i]) i++;
  while (j < Math.min(a.length, b.length) - i && a.at(-1 - j) === b.at(-1 - j)) j++;
  const removed = a.slice(i, a.length - j), added = b.slice(i, b.length - j);
  if ([...removed, ...added].some(t => /^(?:[{}]|=>|function|class|import|export|var|let|const|catch|with)$/.test(t)) ||
      /^(?:var|let|const|function|class)$/.test(b[i - 1]) || b[i + added.length] === "=>")
    scopeError("结构调整需要 acorn");
  const known = new Set(globals);
  let depth = 0, pending;
  for (let k = 0; k < i; k++) {
    if ("{([".includes(b[k])) depth++;
    if ("})]".includes(b[k])) depth--;
    if (depth === 0 && /^(?:let|const|var|function)$/.test(b[k]) &&
        (!k || [";", "}", "export"].includes(b[k - 1]))) {
      if (!/^[a-z_$]/i.test(b[k + 1])) continue;
      if (b[k] === "function") known.add(b[k + 1]);
      else pending = b[k + 1];
    }
    if (!depth && b[k] === ";" && pending) {
      known.add(pending);
      pending = undefined;
    }
  }
  // Preserve pre-existing references between separate changes. A property
  // name like window.host is not evidence of an in-scope variable host.
  const references = tokens => tokens.filter((token, k) =>
    /^[a-z_$]/i.test(token) && tokens[k - 1] !== "." && !known.has(token) &&
    !/^(?:true|false|null|this|new|typeof|void|return|throw|if|else|await)$/.test(token));
  const original = references(a);
  let cursor = 0;
  for (const token of references(b)) {
    cursor = original.indexOf(token, cursor);
    if (cursor < 0) scopeError(token);
    cursor++;
  }
}

const gameplay = /score|points?\b|victory|defeat|game[_-]?over|win(?:ner|ning)?\b|\bwin(?!dow)|won\b|lose|lost\b|lives|health|roundSeconds|timeLeft|得分|计分|分数|胜利|失败|输赢/i;
const risks = [
  gameplay,
  /https?:|wss?:|ftp:|\/\/[a-z0-9[]|javascript:|data:|\\(?:u|x|[0-7])|["'`]\s*\+|\+\s*["'`]/i,
  /\b(?:eval|Function|constructor|__proto__|prototype|import|require|process|WebAssembly|Worker|SharedWorker|serviceWorker|atob|fromCharCode)\b/,
  /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|postMessage|open|location|src|href|innerHTML|outerHTML|insertAdjacentHTML|write|createElement|setAttribute)\b/i,
  /\b(?:permissions?|geolocation|mediaDevices|getUserMedia|getDisplayMedia|clipboard|camera|microphone|notifications?|requestPermission|requestFullscreen|bluetooth|usb|serial|credentials|cookie|localStorage|sessionStorage|indexedDB|paymentRequest)\b/i,
  /\b(?:setTimeout|setInterval|execScript)\b|[\w$)\]](?:\s*\?\.)?\s*\[\s*[^0-9\s]/i
];

// Inspect both sides including surrounding code: replacing just the "1" in
// score += 1 or joining two innocuous edits must not hide the operation.
function risk(source, start, end) {
  const from = Math.max(...[";", "{", "}"].map(c => source.lastIndexOf(c, start - 1))) + 1;
  const right = source.slice(end).split(/[;{}]/, 1)[0];
  const context = source.slice(from, end) + right;
  const brace = end + right.length;
  if (source[brace] === "{" && /\b(?:if|while|for|switch)\s*\(/.test(context)) {
    const close = source.indexOf("}", brace);
    if (gameplay.test(source.slice(brace, close < 0 ? undefined : close)))
      fail("PATCH_REVIEW", "游戏规则的控制条件需要人工审查");
  }
  if (risks.some(pattern => pattern.test(context)) || /\/\*|\*\//.test(context))
    fail("PATCH_REVIEW", "涉及外部访问、动态执行、敏感能力或游戏规则，需要人工审查");
}

function replace(source, edits, offset = 0) {
  let result = "", cursor = 0;
  for (const e of edits) {
    result += source.slice(cursor, e.start - offset) + e.after;
    cursor = e.end - offset;
  }
  return result + source.slice(cursor);
}

function checkScript(source, region, edits, inline) {
  const before = source.slice(region.start, region.end);
  const after = replace(before, edits, region.start);
  if (inline && /<\/?script(?=[\s/>]|$)|<!--/i.test(after))
    fail("PATCH_HTML", "不能改变内联脚本边界");
  let delta = 0;
  for (const e of edits) {
    let prefix = 0, suffix = 0;
    const min = Math.min(e.before.length, e.after.length);
    while (prefix < min && e.before[prefix] === e.after[prefix]) prefix++;
    while (suffix + prefix < min && e.before.at(-1 - suffix) === e.after.at(-1 - suffix)) suffix++;
    const start = e.start - region.start;
    risk(before, start + prefix, start + e.before.length - suffix);
    risk(after, start + delta + prefix, start + delta + e.after.length - suffix);
    delta += e.after.length - e.before.length;
  }
  const module = region.module ?? /^[ \t]*(?:export\b|import\s*["'{*\w$])/m.test(before);
  try {
    if (acorn) {
      const parse = code => acorn.parse(code, { ecmaVersion: "latest", sourceType: module ? "module" : "script" });
      const old = freeNames(parse(before));
      for (const [name, count] of freeNames(parse(after))) {
        if (count > (old.get(name) || 0) || name === "host") scopeError(name);
      }
    } else {
      syntax(after, module);
      fallbackScope(before, after);
    }
  } catch (err) {
    if (err.code === "PATCH_SCOPE") throw err;
    fail("PATCH_SYNTAX", "脚本解析失败");
  }
}

function prepare(root, name, group) {
  const input = readSource(root, name);
  const { source } = input;
  const edits = group.map(e => {
    if (e.baseSha256.toLowerCase() !== input.sha) fail("PATCH_STALE", `${name} 摘要不匹配`);
    const start = source.indexOf(e.before);
    if (start < 0 || source.indexOf(e.before, start + 1) !== -1)
      fail("PATCH_MATCH", `${name} 原文没有唯一匹配`);
    return { ...e, start, end: start + e.before.length };
  }).sort((a, b) => a.start - b.start);
  const inline = name === "index.html";
  const regions = inline ? inlineScripts(source) : [{ start: 0, end: source.length, module: name.endsWith(".mjs") || undefined }];
  const changed = new Map();
  for (const [i, edit] of edits.entries()) {
    if (i && edits[i - 1].end > edit.start) fail("PATCH_OVERLAP", `${name} 编辑范围重叠`);
    const region = regions.find(r => r.start <= edit.start && edit.end <= r.end);
    if (!region) fail("PATCH_HTML", "只能编辑内联 JavaScript 内容");
    if (!changed.has(region)) changed.set(region, []);
    changed.get(region).push(edit);
  }
  for (const [region, changes] of changed) checkScript(source, region, changes, inline);
  const result = replace(source, edits);
  if (source === result) fail("PATCH_SCHEMA", "补丁未产生变化");
  return { ...input, edits, result };
}

// Expand partial replacements to complete original lines. Merge edits on
// the same line and account for all preceding insertions in the new range.
function diff({ name, source, edits }) {
  const hunks = [];
  for (const edit of edits) {
    const start = source.lastIndexOf("\n", edit.start - 1) + 1;
    const next = source.indexOf("\n", edit.end);
    const end = next < 0 ? source.length : next + 1;
    if (!hunks.length || hunks.at(-1).end < start) hunks.push({ start, edits: [] });
    hunks.at(-1).end = end;
    hunks.at(-1).edits.push(edit);
  }
  const output = [`--- a/${name}`, `+++ b/${name}`];
  function format(s, prefix) {
    if (!s) return [];
    const rows = s.split("\n");
    if (s.endsWith("\n")) rows.pop();
    return rows.map(line => prefix + line);
  }
  let delta = 0;
  for (const h of hunks) {
    const line = source.slice(0, h.start).split("\n").length;
    const a = source.slice(h.start, h.end), b = replace(a, h.edits, h.start);
    const minus = format(a, "-"), plus = format(b, "+");
    output.push(`@@ -${line},${minus.length} +${line + delta - (plus.length ? 0 : 1)},${plus.length} @@`);
    output.push(...minus);
    if (!a.endsWith("\n")) output.push("\\ No newline at end of file");
    output.push(...plus);
    if (b && !b.endsWith("\n")) output.push("\\ No newline at end of file");
    delta += plus.length - minus.length;
  }
  return output.join("\n") + "\n";
}

// The caller owns an isolated, disposable tree. Stage all files before
// replacing any one of them, and restore earlier replacements on I/O error.
function commit(root, batch) {
  const written = [], staged = new Set();
  function stage(item, value) {
    const tmp = `${item.file}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, value, { flag: "wx", mode: item.mode });
    staged.add(tmp);
    return tmp;
  }
  try {
    for (const item of batch) item.tmp = stage(item, item.result);
    for (const item of batch) {
      if (readSource(root, item.name).sha !== item.sha) fail("PATCH_STALE", "写入前文件已变化");
      move(item.tmp, item.file);
      written.push(item);
      staged.delete(item.tmp);
    }
  } catch (err) {
    for (const item of written.reverse()) {
      const tmp = stage(item, item.source);
      move(tmp, item.file);
      staged.delete(tmp);
    }
    throw err;
  } finally {
    for (const tmp of staged) fs.rmSync(tmp, { force: true });
  }
}

export function applyPatch(root, patch, options) {
  const groups = validate(patch, options);
  const batch = [...groups].map(([name, group]) => prepare(path.resolve(root), name, group));
  const review = batch.map(diff).join("");
  if (Buffer.byteLength(review) > 256 * 1024) fail("PATCH_LIMIT", "差异过大，无法安全审查");
  commit(path.resolve(root), batch);
  return { diff: review, files: [...groups.keys()], parser: acorn ? "acorn" : "fallback" };
}

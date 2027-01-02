import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createZipFromDir } from "../publish.mjs";
import { maskCodeComments } from "../project-doctor.mjs";
import { executableScript, htmlScripts, maskInertHtml, scriptSrc } from "./html-scripts.mjs";
import { digest, fail, inside, inventory } from "./snapshot.mjs";
import { convertEsmToCommonJs } from "./wechat.mjs";

export const XHS_ADAPTER_VERSION = "3.4.0";
export const XHS_SINGLE_FILE_LIMIT = 10 * 1024 * 1024;
export const XHS_UNPACKED_HARD_LIMIT = 30 * 1024 * 1024;
export const XHS_ZIP_HARD_LIMIT = 10 * 1024 * 1024;
export const XHS_ZIP_RECOMMENDED_LIMIT = 2 * 1024 * 1024;

export const XHS_STRICT_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' data:",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'"
].join("; ");

const XHS_ALLOWED_EXTS = new Set([
  ".html", ".htm", ".css", ".js", ".json",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico",
  ".mp3", ".wav", ".ogg", ".m4a", ".aac",
  ".mp4", ".webm",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".txt", ".xml", ".glb", ".gltf", ".bin", ".atlas", ".skel", ".fnt"
]);

const XHS_INLINE_EVENT_RE = /\s(on(?:click|dblclick|touchstart|touchend|touchmove|pointerdown|pointerup|mousedown|mouseup|change|submit|input|keydown|keyup|load|error))\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

function isXhsBuildJunk(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (base.endsWith(".map")) return true;
  return (
    base === "package.json" ||
    base === "package-lock.json" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "xhs-session.json" ||
    base === ".redapp-session.json" ||
    base.startsWith(".redapp") ||
    base.startsWith("vite.config.") ||
    base.startsWith("webpack.config.") ||
    base.startsWith("rollup.config.") ||
    base === "tsconfig.json" ||
    (base.startsWith("tsconfig.") && base.endsWith(".json"))
  );
}

function isModuleScriptTag(attrs) {
  const m = String(attrs || "").match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const val = m ? (m[1] ?? m[2] ?? m[3] ?? "").trim().toLowerCase() : "";
  return val === "module";
}

function hasEsmSyntax(code) {
  const { maskedNoStrings } = maskCodeComments(code, "js");
  return /(?:^|[\n;{}])\s*(?:import\s+(?:[\w*{]|["'])|export\s+(?:default\b|const\b|let\b|var\b|function\b|async\s+function\b|class\b|\{|\*))/m.test(maskedNoStrings);
}

function hasDynamicImport(code) {
  const { maskedNoStrings } = maskCodeComments(code, "js");
  return /\bimport\s*\(/.test(maskedNoStrings);
}

function hasDynamicExec(code) {
  const { maskedNoStrings } = maskCodeComments(code, "js");
  return /\beval\s*\(|\bnew\s+Function\s*\(/.test(maskedNoStrings);
}

function hasWasmCode(code) {
  const { maskedNoStrings } = maskCodeComments(code, "js");
  return /\bWebAssembly\s*\./.test(maskedNoStrings);
}

function resolveRelativeSpec(rootDir, fromFileRel, spec) {
  if (!spec || (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("/"))) {
    fail("XHS_EXTERNAL_IMPORT_UNSUPPORTED", `小红书离线容器不支持外部或裸模块导入：${spec}`);
  }
  const fromDir = fromFileRel ? path.dirname(inside(rootDir, fromFileRel)) : rootDir;
  const targetAbs = spec.startsWith("/")
    ? inside(rootDir, spec.replace(/^\/+/, ""))
    : inside(rootDir, path.relative(rootDir, path.resolve(fromDir, spec)));
  const candidates = [targetAbs, `${targetAbs}.js`, `${targetAbs}.mjs`, path.join(targetAbs, "index.js")];
  const hit = candidates.find(p => fs.existsSync(p) && fs.statSync(p).isFile());
  if (!hit) fail("XHS_MISSING_MODULE", `找不到相对导入模块：${spec}（来自 ${fromFileRel || "index.html"}）`);
  return path.relative(rootDir, hit).replaceAll("\\", "/");
}

function transformModuleBodyToCjs(rawCode, rootDir, fromFileRel, onDep) {
  if (hasDynamicImport(rawCode)) {
    fail("XHS_DYNAMIC_IMPORT_UNSUPPORTED", `检测到动态 import()（${fromFileRel || "index.html"}），小红书离线打包当前仅支持静态相对 import`);
  }
  let code = String(rawCode || "");

  // Handle import.meta.url safely for classic scripts
  code = code.replace(/\bimport\.meta\.url\b/g, "((document.currentScript && document.currentScript.src) || location.href)");

  // Handle re-exports before delegating to convertEsmToCommonJs:
  // export * from "./mod.js";
  code = code.replace(
    /^\s*export\s*\*\s*from\s*(["'])([^"']+)\1\s*;?/gm,
    (_, _q, spec) => {
      const id = resolveRelativeSpec(rootDir, fromFileRel, spec);
      onDep(id);
      return `Object.assign(exports, require(${JSON.stringify(id)}));`;
    }
  );
  // export { a, b as c } from "./mod.js";
  code = code.replace(
    /^\s*export\s*\{([^}]+)\}\s*from\s*(["'])([^"']+)\2\s*;?/gm,
    (_, specList, _q, modSpec) => {
      const id = resolveRelativeSpec(rootDir, fromFileRel, modSpec);
      onDep(id);
      const varName = `__eg_reexp_${digest(id + specList).slice(0, 8)}`;
      const lines = [`const ${varName} = require(${JSON.stringify(id)});`];
      for (const rawItem of specList.split(",").map(s => s.trim()).filter(Boolean)) {
        const parts = rawItem.split(/\s+as\s+/);
        const srcName = parts[0].trim();
        const dstName = (parts[1] || parts[0]).trim();
        lines.push(`exports.${dstName} = ${varName}.${srcName};`);
      }
      return lines.join("\n");
    }
  );

  // Normalize all import specifiers to canonical root-relative IDs before CJS conversion
  code = code.replace(
    /^(\s*import\b[\s\S]*?\bfrom\s*)(["'])([^"']+)\2/gm,
    (_, prefix, _q, spec) => {
      const id = resolveRelativeSpec(rootDir, fromFileRel, spec);
      onDep(id);
      return `${prefix}${JSON.stringify(id)}`;
    }
  );
  code = code.replace(
    /^(\s*import\s*)(["'])([^"']+)\2/gm,
    (_, prefix, _q, spec) => {
      const id = resolveRelativeSpec(rootDir, fromFileRel, spec);
      onDep(id);
      return `${prefix}${JSON.stringify(id)}`;
    }
  );

  return convertEsmToCommonJs(code, fromFileRel || "index.html");
}

export function bundleEsmEntry({ rootDir, entryCode = null, entryRelPath = null, collectedFiles = new Set() }) {
  const modules = new Map();
  const visiting = new Set();

  function visitFile(relPath) {
    if (modules.has(relPath) || visiting.has(relPath)) return;
    visiting.add(relPath);
    collectedFiles.add(relPath);
    const abs = inside(rootDir, relPath);
    const raw = fs.readFileSync(abs, "utf8");
    const deps = [];
    const cjs = transformModuleBodyToCjs(raw, rootDir, relPath, dep => deps.push(dep));
    modules.set(relPath, cjs);
    visiting.delete(relPath);
    for (const dep of deps) visitFile(dep);
  }

  let entryId;
  if (entryRelPath) {
    entryId = resolveRelativeSpec(rootDir, "", entryRelPath);
    visitFile(entryId);
  } else {
    entryId = "__eg_inline_entry__";
    const deps = [];
    const cjs = transformModuleBodyToCjs(entryCode || "", rootDir, "", dep => deps.push(dep));
    modules.set(entryId, cjs);
    for (const dep of deps) visitFile(dep);
  }

  const parts = [
    "// Bundled by EasyGame V3.4 Xiaohongshu offline CSP adapter (ESM -> classic IIFE)",
    "(function () {",
    '  "use strict";',
    "  var __egModules = Object.create(null);",
    "  var __egCache = Object.create(null);",
    "  function __egRequire(id) {",
    "    if (__egCache[id]) return __egCache[id].exports;",
    "    var mod = (__egCache[id] = { exports: {} });",
    "    var factory = __egModules[id];",
    '    if (!factory) throw new Error("Missing bundled module: " + id);',
    "    factory(mod.exports, __egRequire, mod);",
    "    return mod.exports;",
    "  }"
  ];

  for (const [id, cjs] of modules.entries()) {
    parts.push(`  __egModules[${JSON.stringify(id)}] = function (exports, require, module) {\n${cjs}\n  };`);
  }
  parts.push(`  __egRequire(${JSON.stringify(entryId)});`);
  parts.push("})();\n");

  const bundle = parts.join("\n");
  try {
    new vm.Script(bundle, { filename: entryRelPath || "xhs-bundle.js" });
  } catch (err) {
    fail("XHS_BUNDLE_SYNTAX_ERROR", `小红书 ESM 打包产物语法校验失败：${err.message}`);
  }
  return { bundle, moduleCount: modules.size };
}

export function xhsPlan(src) {
  const official = "待使用 redapp preview 生成真机预览码并在小红书 App 内真机确认";
  if (src.profile.kind === "ambiguous-minigame") {
    return {
      readiness: "blocked",
      blockers: ["AMBIGUOUS_HOST"],
      blockerDetails: [{ code: "AMBIGUOUS_HOST", detail: "检测到冲突的小游戏宿主标记，小红书小工具仅支持标准 H5 工程" }],
      autoFixes: [],
      warnings: [],
      steps: ["xhs-check"],
      official
    };
  }
  if (src.profile.kind !== "h5-web") {
    return {
      readiness: "blocked",
      blockers: ["H5_ENTRY_REQUIRED"],
      blockerDetails: [{ code: "H5_ENTRY_REQUIRED", detail: "小红书小工具需要包含 index.html 的 H5 工程" }],
      autoFixes: [],
      warnings: [],
      steps: ["xhs-check"],
      official
    };
  }

  const html = fs.readFileSync(path.join(src.web, "index.html"), "utf8");
  const markup = maskInertHtml(html);
  const blockers = [];
  const blockerDetails = [];
  const autoFixes = [];
  const warnings = [];
  const addBlocker = (code, detail) => {
    if (!blockers.includes(code)) blockers.push(code);
    blockerDetails.push({ code, detail });
  };

  if (/<(?:iframe|object)\b/i.test(markup)) {
    addBlocker("XHS_IFRAME_UNSUPPORTED", "小红书离线容器禁止 <iframe> 与 <object>");
  }
  if (/<base\s+href\b/i.test(markup)) {
    addBlocker("XHS_BASE_HREF_FORBIDDEN", "小红书离线容器禁止 <base href>");
  }
  if (/\b(?:href|src|action)\s*=\s*["']\s*javascript\s*:/i.test(markup)) {
    addBlocker("XHS_JAVASCRIPT_URI", "检测到 javascript: URI，会被小红书容器 CSP 拦截");
  }

  const scripts = htmlScripts(html);
  let moduleCount = 0;
  let inlineClassicCount = 0;
  for (const s of scripts) {
    const srcAttr = scriptSrc(s.attrs);
    if (srcAttr && /^https?:\/\//i.test(srcAttr)) {
      addBlocker("XHS_EXTERNAL_SCRIPT_FORBIDDEN", `小红书离线容器禁止外链脚本：${srcAttr}`);
      continue;
    }
    if (isModuleScriptTag(s.attrs)) {
      moduleCount += 1;
      if (!srcAttr && hasDynamicImport(s.code)) {
        addBlocker("XHS_DYNAMIC_IMPORT_UNSUPPORTED", "index.html 内联模块脚本含动态 import()，无法静态打包为小红书经典脚本");
      }
      if (!srcAttr && hasDynamicExec(s.code)) {
        addBlocker("XHS_DYNAMIC_CODE_EXEC", "index.html 含 eval / new Function，小红书容器 CSP 禁止动态代码执行");
      }
      if (!srcAttr && hasWasmCode(s.code)) {
        addBlocker("XHS_WASM_UNSUPPORTED", "index.html 含 WebAssembly，小红书容器禁止 WASM");
      }
    } else if (!srcAttr && executableScript(s.attrs) && s.code.trim()) {
      inlineClassicCount += 1;
      if (hasDynamicExec(s.code)) {
        addBlocker("XHS_DYNAMIC_CODE_EXEC", "index.html 内联脚本含 eval / new Function，小红书容器 CSP 禁止动态代码执行");
      }
      if (hasWasmCode(s.code)) {
        addBlocker("XHS_WASM_UNSUPPORTED", "index.html 内联脚本含 WebAssembly，小红书容器禁止 WASM");
      }
    }
  }

  if (/<link\b[^>]*rel\s*=\s*["']?stylesheet["']?[^>]*href\s*=\s*["']https?:\/\//i.test(markup)) {
    addBlocker("XHS_EXTERNAL_SCRIPT_FORBIDDEN", "小红书离线容器禁止外链样式表，请先本地化");
  }

  let unpackedTotal = 0;
  let junkCount = 0;
  for (const [rel, size] of src.tree.files) {
    if (isXhsBuildJunk(rel)) {
      junkCount += 1;
      continue;
    }
    unpackedTotal += size;
    const ext = path.extname(rel).toLowerCase();
    if (ext === ".wasm") {
      addBlocker("XHS_WASM_UNSUPPORTED", `检测到 WebAssembly 文件：${rel}，小红书容器不支持 WASM`);
    }
    if (size > XHS_SINGLE_FILE_LIMIT) {
      addBlocker("XHS_SINGLE_FILE_OVER_10MB", `${rel} 超过小红书单文件 10 MiB 上限`);
    }
    if (/\.(?:m?js|cjs)$/i.test(rel) && size <= 3 * 1024 * 1024) {
      const code = fs.readFileSync(path.join(src.web, rel), "utf8");
      const isVendor = /(?:^|\/)(?:vendor|libs?|third[_-]?party)\/|\.min\.m?js$/i.test(rel);
      if (!isVendor && hasDynamicExec(code)) {
        addBlocker("XHS_DYNAMIC_CODE_EXEC", `${rel} 含 eval / new Function，小红书容器 CSP 禁止动态代码执行`);
      }
      if (hasWasmCode(code)) {
        addBlocker("XHS_WASM_UNSUPPORTED", `${rel} 含 WebAssembly 调用，小红书容器禁止 WASM`);
      }
      if (hasDynamicImport(code)) {
        addBlocker("XHS_DYNAMIC_IMPORT_UNSUPPORTED", `${rel} 含动态 import()，无法静态打包为经典脚本`);
      }
    }
  }
  if (unpackedTotal > XHS_UNPACKED_HARD_LIMIT) {
    addBlocker("XHS_BUNDLE_OVER_30MB", `解压后总体积 ${(unpackedTotal / 1048576).toFixed(2)} MiB 超过小红书 30 MiB 硬性上限`);
  }

  if (junkCount > 0) autoFixes.push(`移除 ${junkCount} 个构建/调试元数据文件`);
  if (moduleCount > 0) autoFixes.push(`将 ${moduleCount} 处 ES Module 静态打包为经典 IIFE 脚本`);
  if (inlineClassicCount > 0) autoFixes.push(`将 ${inlineClassicCount} 段内联经典脚本外置为独立 .js 文件`);
  if (XHS_INLINE_EVENT_RE.test(markup)) autoFixes.push("将 HTML 行内事件属性外置为 addEventListener 脚本");
  XHS_INLINE_EVENT_RE.lastIndex = 0;
  if (/<meta[^>]+http-equiv\s*=\s*["']?Content-Security-Policy["']?/i.test(markup)) {
    autoFixes.push("移除自定义 CSP meta 标签（由小红书容器统一管理）");
  }
  if (/\b(?:src|href)\s*=\s*["']\/(?!\/)/i.test(markup)) {
    autoFixes.push("将根目录绝对路径改写为相对路径");
  }

  return {
    readiness: blockers.length ? "blocked" : "ready",
    blockers,
    blockerDetails,
    autoFixes,
    warnings,
    steps: ["xhs-prepare-csp-bundle", "xhs-static-audit", "validate-zip", "xhs-offline-csp-replay"],
    official
  };
}

function nextUniqueName(workDir, prefix, ext = ".js") {
  let idx = 1;
  while (fs.existsSync(path.join(workDir, `${prefix}-${idx}${ext}`))) idx += 1;
  return `${prefix}-${idx}${ext}`;
}

function externalizeInlineEventAttrs(html, workDir) {
  const bindings = [];
  let elemId = 0;

  // Replace only inside non-script, non-style, non-comment HTML open tags
  const parts = [];
  let cursor = 0;
  const inertRe = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi;
  let m;
  const processHtmlChunk = chunk => chunk.replace(/<([a-zA-Z][\w:-]*)(\s[^>]*?)(\/?)>/g, (full, tag, attrs, selfClose) => {
    XHS_INLINE_EVENT_RE.lastIndex = 0;
    if (!XHS_INLINE_EVENT_RE.test(attrs)) return full;
    XHS_INLINE_EVENT_RE.lastIndex = 0;
    let id = null;
    const existing = attrs.match(/\bdata-eg-xhs-evt\s*=\s*["'](\d+)["']/i);
    if (existing) id = existing[1];
    const cleaned = attrs.replace(XHS_INLINE_EVENT_RE, (_, attrName, dVal, sVal) => {
      if (!id) id = String(++elemId);
      const evt = attrName.slice(2).toLowerCase();
      const body = (dVal ?? sVal ?? "").trim();
      if (body) bindings.push({ id, evt, body });
      return "";
    });
    const marker = existing ? "" : ` data-eg-xhs-evt="${id}"`;
    return `<${tag}${cleaned}${marker}${selfClose}>`;
  });

  while ((m = inertRe.exec(html)) !== null) {
    parts.push(processHtmlChunk(html.slice(cursor, m.index)));
    parts.push(m[0]);
    cursor = m.index + m[0].length;
  }
  parts.push(processHtmlChunk(html.slice(cursor)));
  let updated = parts.join("");

  if (!bindings.length) return { html: updated, count: 0, file: null };

  const scriptName = nextUniqueName(workDir, "xhs-events");
  const lines = [
    "// Auto-externalized inline event handlers for Xiaohongshu strict CSP",
    "(function () {",
    '  "use strict";',
    "  function bind() {"
  ];
  for (let i = 0; i < bindings.length; i++) {
    const b = bindings[i];
    lines.push(`    var el${i} = document.querySelector('[data-eg-xhs-evt="${b.id}"]');`);
    lines.push(`    if (el${i}) el${i}.addEventListener(${JSON.stringify(b.evt)}, function (event) { ${b.body} });`);
  }
  lines.push("  }");
  lines.push('  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind, { once: true });');
  lines.push("  else bind();");
  lines.push("})();\n");

  const code = lines.join("\n");
  try {
    new vm.Script(code, { filename: scriptName });
  } catch (err) {
    fail("XHS_INLINE_EVENT_TRANSFORM_FAILED", `外置行内事件脚本语法错误：${err.message}`);
  }
  fs.writeFileSync(path.join(workDir, scriptName), code, "utf8");
  const tag = `<script src="./${scriptName}" defer></script>`;
  updated = /<\/body>/i.test(updated)
    ? updated.replace(/<\/body>/i, `${tag}</body>`)
    : updated + tag;
  return { html: updated, count: bindings.length, file: scriptName };
}

function rewriteRootAbsolutePaths(workDir, html) {
  let htmlRewrites = 0;
  let cssRewrites = 0;
  const updatedHtml = html.replace(/(\b(?:src|href)\s*=\s*)(["'])\/(?!\/)([^"'?#]+)([^"']*)\2/gi, (full, prefix, q, relPath, tail) => {
    if (fs.existsSync(path.join(workDir, relPath))) {
      htmlRewrites += 1;
      return `${prefix}${q}./${relPath}${tail}${q}`;
    }
    return full;
  });

  const tree = inventory(workDir);
  for (const [rel] of tree.files) {
    if (!rel.toLowerCase().endsWith(".css")) continue;
    const abs = path.join(workDir, rel);
    const dir = path.dirname(abs);
    const raw = fs.readFileSync(abs, "utf8");
    const next = raw.replace(/url\(\s*(["']?)\/(?!\/)([^"')?#]+)([^"')]*)\1\s*\)/gi, (full, q, targetRel, tail) => {
      const targetAbs = path.join(workDir, targetRel);
      if (!fs.existsSync(targetAbs)) return full;
      const computed = path.relative(dir, targetAbs).replaceAll("\\", "/");
      cssRewrites += 1;
      return `url(${q}${computed}${tail}${q})`;
    });
    if (next !== raw) fs.writeFileSync(abs, next, "utf8");
  }
  return { html: updatedHtml, count: htmlRewrites + cssRewrites };
}

export function transformXiaohongshu({ input, work, target }) {
  if (target.blockers?.length) {
    const first = target.blockerDetails?.[0];
    fail(target.blockers[0], first?.detail || `小红书容器准入受阻：${target.blockers[0]}`);
  }
  fs.cpSync(input, work, { recursive: true });

  // 1. Prune dev/build metadata files
  const pruned = [];
  for (const [rel] of inventory(work).files) {
    if (isXhsBuildJunk(rel)) {
      fs.rmSync(path.join(work, rel), { force: true });
      pruned.push(rel);
    }
  }

  const indexPath = path.join(work, "index.html");
  let html = fs.readFileSync(indexPath, "utf8");
  if (/name=["']easygame-target["']/i.test(html)) fail("ALREADY_ADAPTED", "请使用原始源码重新构建");

  // 2. Remove custom CSP <meta> tags
  let removedCspMeta = 0;
  html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>/gi, () => {
    removedCspMeta += 1;
    return "";
  });

  // 3. Rewrite root-absolute local paths
  const absFix = rewriteRootAbsolutePaths(work, html);
  html = absFix.html;

  // 4. Bundle ES Module scripts & externalize classic inline scripts (preserving inert data blocks)
  const bundledSourceFiles = new Set();
  const classicReferencedFiles = new Set();
  let bundledModules = 0;
  let externalizedInline = 0;

  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, attrs = "", body = "") => {
    const srcAttr = scriptSrc(attrs);
    if (isModuleScriptTag(attrs)) {
      const { bundle } = bundleEsmEntry({
        rootDir: work,
        entryCode: srcAttr ? null : body,
        entryRelPath: srcAttr ? srcAttr.split(/[?#]/)[0] : null,
        collectedFiles: bundledSourceFiles
      });
      const outFile = nextUniqueName(work, "xhs-bundle");
      fs.writeFileSync(path.join(work, outFile), bundle, "utf8");
      bundledModules += 1;
      return `<script src="./${outFile}" defer></script>`;
    }
    if (srcAttr) {
      const cleanRel = srcAttr.split(/[?#]/)[0].replace(/^\.\//, "");
      classicReferencedFiles.add(cleanRel);
      return full;
    }
    if (!executableScript(attrs) || !body.trim()) return full;
    const outFile = nextUniqueName(work, "xhs-inline");
    fs.writeFileSync(path.join(work, outFile), body.replace(/^\r?\n/, ""), "utf8");
    externalizedInline += 1;
    const cleanAttrs = attrs.trim();
    return `<script${cleanAttrs ? ` ${cleanAttrs}` : ""} src="./${outFile}"></script>`;
  });

  // Remove raw ESM files that were bundled and are not referenced as classic scripts
  const removedEsmFiles = [];
  for (const rel of bundledSourceFiles) {
    if (classicReferencedFiles.has(rel)) continue;
    const abs = path.join(work, rel);
    if (fs.existsSync(abs)) {
      fs.rmSync(abs, { force: true });
      removedEsmFiles.push(rel);
    }
  }

  // 5. Externalize inline event handlers (onclick=, etc.)
  const evtFix = externalizeInlineEventAttrs(html, work);
  html = evtFix.html;

  // 6. Ensure <head>, inject target marker and viewport-safe CSS
  if (!/<head(?:\s[^>]*)?>/i.test(html)) {
    html = html.replace(/^(\uFEFF?\s*(?:<!doctype\b[^>]*>\s*)?(?:<html\b[^>]*>\s*)?)/i, "$1<head>");
  }
  const inject = `<meta name="easygame-target" content="xiaohongshu-widget">` +
    `<style data-easygame-layout>html{overscroll-behavior:none}body>canvas:only-of-type{max-width:100%;max-height:100dvh}</style>`;
  html = html.replace(/<head(?:\s[^>]*)?>/i, head => head + inject);
  fs.writeFileSync(indexPath, html, "utf8");

  return {
    file: "index.html",
    bytes: Buffer.byteLength(html),
    mode: "xhs-offline-csp",
    bundledModules,
    externalizedInline,
    externalizedEvents: evtFix.count,
    rewrittenPaths: absFix.count,
    removedCspMeta,
    prunedFiles: pruned.length,
    removedEsmFiles: removedEsmFiles.length
  };
}

export function auditXiaohongshuPayload(payloadDir, zipBytes = null) {
  const indexPath = path.join(payloadDir, "index.html");
  if (!fs.existsSync(indexPath)) fail("XHS_AUDIT_FAILED", "小红书包根目录缺少 index.html");
  const html = fs.readFileSync(indexPath, "utf8");
  const markup = maskInertHtml(html);

  const errors = [];
  const warnings = [];
  const sdkUsage = { rewardAuthor: "unused", ai_chat: "unused", apiCloudStore: "unused" };

  for (const s of htmlScripts(html)) {
    const srcAttr = scriptSrc(s.attrs);
    if (isModuleScriptTag(s.attrs)) errors.push("产物仍含 <script type=\"module\">");
    if (!srcAttr && executableScript(s.attrs) && s.code.trim()) errors.push("产物仍含未外置的内联可执行 <script>");
    if (srcAttr && /^https?:\/\//i.test(srcAttr)) errors.push(`产物仍含外链脚本：${srcAttr}`);
  }
  XHS_INLINE_EVENT_RE.lastIndex = 0;
  if (XHS_INLINE_EVENT_RE.test(markup)) errors.push("产物仍含行内事件属性（如 onclick=）");
  XHS_INLINE_EVENT_RE.lastIndex = 0;
  if (/\b(?:href|src|action)\s*=\s*["']\s*javascript\s*:/i.test(markup)) errors.push("产物仍含 javascript: URI");
  if (/<base\s+href\b/i.test(markup)) errors.push("产物仍含 <base href>");
  if (/<(?:iframe|object)\b/i.test(markup)) errors.push("产物仍含 <iframe> 或 <object>");
  if (/<meta[^>]+http-equiv\s*=\s*["']?Content-Security-Policy["']?/i.test(markup)) errors.push("产物仍含自定义 CSP meta");

  const tree = inventory(payloadDir);
  let unpackedBytes = 0;
  const unsupportedExts = new Set();
  for (const [rel, size] of tree.files) {
    unpackedBytes += size;
    const ext = path.extname(rel).toLowerCase();
    if (ext === ".wasm") errors.push(`产物包含禁止的 WebAssembly 文件：${rel}`);
    if (size > XHS_SINGLE_FILE_LIMIT) errors.push(`${rel} 超过单文件 10 MiB 上限`);
    if (ext && !XHS_ALLOWED_EXTS.has(ext)) unsupportedExts.add(ext);
    if (/\.(?:m?js|cjs)$/i.test(rel) && size <= 3 * 1024 * 1024) {
      const raw = fs.readFileSync(path.join(payloadDir, rel), "utf8");
      if (hasEsmSyntax(raw)) errors.push(`${rel} 仍含 ES Module import/export 语法`);
      const isVendor = /(?:^|\/)(?:vendor|libs?|third[_-]?party)\/|\.min\.m?js$/i.test(rel);
      if (!isVendor && hasDynamicExec(raw)) errors.push(`${rel} 含 eval / new Function`);
      if (hasWasmCode(raw)) errors.push(`${rel} 含 WebAssembly 调用`);
      if (/\bxhs\.miniTool\.rewardAuthor\b/.test(raw)) sdkUsage.rewardAuthor = "used";
      if (/\bxhs\.AI\.createModel\b/.test(raw)) sdkUsage.ai_chat = "used";
      if (/\bxhs\.miniTool\.(?:submitScore|getRankList|getMyRank)\b/.test(raw)) sdkUsage.apiCloudStore = "used";
    }
  }
  if (unpackedBytes > XHS_UNPACKED_HARD_LIMIT) {
    errors.push(`解压后总体积 ${(unpackedBytes / 1048576).toFixed(2)} MiB 超过小红书 30 MiB 上限`);
  }
  if (zipBytes !== null && zipBytes > XHS_ZIP_HARD_LIMIT) {
    errors.push(`ZIP 压缩包体积 ${(zipBytes / 1048576).toFixed(2)} MiB 超过小红书 10 MiB 硬性上限`);
  } else if (zipBytes !== null && zipBytes > XHS_ZIP_RECOMMENDED_LIMIT) {
    warnings.push(`ZIP 压缩包体积 ${(zipBytes / 1048576).toFixed(2)} MiB 超过 2 MiB 首屏推荐目标`);
  }
  if (unsupportedExts.size > 0) {
    warnings.push(`含非常规扩展名：${[...unsupportedExts].join(", ")}`);
  }

  if (errors.length) {
    fail("XHS_AUDIT_FAILED", errors[0]);
  }
  return {
    ok: true,
    unpackedBytes,
    zipBytes,
    strictCsp: XHS_STRICT_CSP,
    warnings,
    sdkUsage
  };
}

export function packXiaohongshuWork(workDir, zipPath) {
  return createZipFromDir(workDir, zipPath, { reproducible: true });
}

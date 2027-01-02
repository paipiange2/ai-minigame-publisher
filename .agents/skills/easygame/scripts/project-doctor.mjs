/**
 * EasyGame Project Doctor — Read-only Static Compatibility Diagnostics
 * Zero external dependencies (Node.js 18+ built-ins only).
 * Never modifies the target project, never executes project scripts, never accesses the network.
 */

import fs from "node:fs";
import path from "node:path";
import { collectFiles, inspectProject, loadProjectConfig, loadRegistry, validateXiaohongshuImage } from "./publish.mjs";
import { executableScript, htmlScripts, maskInertHtml, scriptSrc } from "./adapt/html-scripts.mjs";
import { evaluateProjectRules } from "./project-doctor-rules.mjs";

const MIB = 1024 * 1024;
const MAX_SCAN_FILE_BYTES = 5 * MIB;

const XHS_ALLOWED_EXTS = new Set([
  ".html", ".htm", ".css", ".js", ".json",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico",
  ".mp3", ".wav", ".ogg", ".m4a", ".aac",
  ".mp4", ".webm",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".txt", ".xml", ".glb", ".gltf", ".bin", ".atlas", ".skel", ".fnt"
]);

const XHS_TEXT_EXTS = new Set([".html", ".htm", ".css", ".js", ".json"]);

const OFFICIAL_SDK_PATTERNS = [
  /youtube\.com\/game_api\b/i,
  /telegram\.org\/js\/telegram-web-app\.js\b/i,
  /sdk\.crazygames\.com\b/i
];

const IGNORED_NAMESPACE_URL_PATTERNS = [
  /^https?:\/\/(?:www\.)?w3\.org\//i,
  /^https?:\/\/schemas\./i,
  /^https?:\/\/ns\.adobe\.com\//i,
  /^https?:\/\/purl\.org\//i
];

const REGEX_PREV_KEYWORDS = new Set([
  "return", "case", "throw", "typeof", "void", "delete", "in", "of", "new", "yield", "await", "else", "do"
]);

function isXhsIgnoredBuildFile(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".map")) return true;
  return (
    lower === "package.json" ||
    lower === "package-lock.json" ||
    lower === "pnpm-lock.yaml" ||
    lower === "yarn.lock" ||
    lower === "xhs-session.json" ||
    lower === ".redapp-session.json" ||
    lower.startsWith(".redapp") ||
    lower.startsWith("vite.config.") ||
    lower.startsWith("webpack.config.") ||
    lower.startsWith("rollup.config.") ||
    lower === "tsconfig.json" ||
    (lower.startsWith("tsconfig.") && lower.endsWith(".json"))
  );
}

function isVendorLikePath(relPath) {
  return /(?:^|\/)(?:vendor|libs?|third[_-]?party|node_modules)\/|\.min\.m?js$/i.test(relPath);
}

function countLine(text, offset) {
  let line = 1;
  const end = Math.min(Math.max(0, offset), text.length);
  for (let i = 0; i < end; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function snippetAt(text, offset, maxLen = 120) {
  const start = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  const rawEnd = text.indexOf("\n", offset);
  const end = rawEnd === -1 ? text.length : rawEnd;
  const lineText = text.slice(start, end);
  if (lineText.trim().length <= maxLen) return lineText.trim();
  const relOffset = Math.max(0, Math.min(offset - start, lineText.length));
  const half = Math.floor(maxLen / 2);
  let sliceStart = Math.max(0, relOffset - half);
  let sliceEnd = Math.min(lineText.length, sliceStart + maxLen);
  if (sliceEnd - sliceStart < maxLen) sliceStart = Math.max(0, sliceEnd - maxLen);
  const prefix = sliceStart > 0 ? "…" : "";
  const suffix = sliceEnd < lineText.length ? "…" : "";
  return `${prefix}${lineText.slice(sliceStart, sliceEnd).trim()}${suffix}`;
}

function cleanUrl(raw) {
  return String(raw || "").replace(/[.,;:!?"'()[\]{}<>\\]+$/g, "");
}

function isIgnoredNamespaceUrl(url) {
  return IGNORED_NAMESPACE_URL_PATTERNS.some((re) => re.test(url));
}

function isOfficialSdkUrl(url) {
  return OFFICIAL_SDK_PATTERNS.some((re) => re.test(url));
}

function extractUrlsFromText(text) {
  const found = [];
  const matches = String(text || "").matchAll(/https?:\/\/[^\s"'`<>()[\]{}]+/gi);
  for (const m of matches) {
    const url = cleanUrl(m[0]);
    if (!url || isIgnoredNamespaceUrl(url)) continue;
    found.push({ url, index: m.index || 0 });
  }
  return found;
}

/**
 * Single-pass comment masker for JS and CSS.
 * Skips string literals (and basic regex literals in JS) so `//` or `/*` inside strings
 * never trigger false comment parsing. Replaces comment chars with spaces while keeping
 * `\n` and `\r` intact so all offsets and 1-based line numbers remain exact.
 */
export function maskCodeComments(code, mode = "js") {
  const src = String(code || "");
  const out = src.split("");
  const outNoStrings = src.split("");
  const comments = [];
  let line = 1;
  let i = 0;
  let lastSig = "";
  let lastWord = "";

  const isIdentChar = (ch) => /[a-zA-Z0-9_$]/.test(ch);
  const canStartRegex = () => {
    if (!lastSig) return true;
    if ("(,=:[!&|?{};~^+-*%<>".includes(lastSig)) return true;
    if (REGEX_PREV_KEYWORDS.has(lastWord)) return true;
    return false;
  };

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    // String literals: keep content in `out` for URL extraction, blank interior in `outNoStrings`
    if (ch === '"' || ch === "'" || (mode === "js" && ch === "`")) {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        const c = src[i];
        if (c === "\n") {
          line += 1;
          i += 1;
          continue;
        }
        if (c === "\\") {
          if (c !== "\r") outNoStrings[i] = " ";
          const esc = src[i + 1];
          if (esc !== undefined) {
            if (esc === "\n") line += 1;
            else if (esc !== "\r") outNoStrings[i + 1] = " ";
          }
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c !== "\r") outNoStrings[i] = " ";
        i += 1;
      }
      lastSig = quote;
      lastWord = "";
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      const start = i;
      const startLine = line;
      out[i] = " ";
      out[i + 1] = " ";
      outNoStrings[i] = " ";
      outNoStrings[i + 1] = " ";
      i += 2;
      while (i < src.length) {
        const c = src[i];
        if (c === "\n") {
          line += 1;
          i += 1;
          continue;
        }
        if (c === "*" && src[i + 1] === "/") {
          out[i] = " ";
          out[i + 1] = " ";
          outNoStrings[i] = " ";
          outNoStrings[i + 1] = " ";
          i += 2;
          break;
        }
        if (c !== "\r") {
          out[i] = " ";
          outNoStrings[i] = " ";
        }
        i += 1;
      }
      comments.push({ text: src.slice(start, i), line: startLine, offset: start });
      continue;
    }

    // Line comment // ... (JS only)
    if (mode === "js" && ch === "/" && next === "/") {
      const start = i;
      const startLine = line;
      while (i < src.length && src[i] !== "\n") {
        if (src[i] !== "\r") {
          out[i] = " ";
          outNoStrings[i] = " ";
        }
        i += 1;
      }
      comments.push({ text: src.slice(start, i), line: startLine, offset: start });
      continue;
    }

    // Basic JS regex literal guard so /https?:\/\// is not mistaken for a comment
    if (mode === "js" && ch === "/" && canStartRegex()) {
      let j = i + 1;
      let inClass = false;
      let valid = false;
      while (j < src.length) {
        const c = src[j];
        if (c === "\n" || c === "\r") break;
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "[") { inClass = true; j += 1; continue; }
        if (c === "]") { inClass = false; j += 1; continue; }
        if (c === "/" && !inClass) { valid = true; j += 1; break; }
        j += 1;
      }
      if (valid) {
        i = j;
        while (i < src.length && /[a-z]/i.test(src[i])) i += 1;
        lastSig = "/";
        lastWord = "";
        continue;
      }
    }

    if (isIdentChar(ch)) {
      const start = i;
      while (i < src.length && isIdentChar(src[i])) i += 1;
      lastWord = src.slice(start, i);
      lastSig = src[i - 1];
      continue;
    }

    if (!/\s/.test(ch)) {
      lastSig = ch;
      lastWord = "";
    }
    i += 1;
  }

  return { masked: out.join(""), maskedNoStrings: outNoStrings.join(""), comments };
}

function collectHtmlComments(html) {
  const comments = [];
  const matches = String(html || "").matchAll(/<!--([\s\S]*?)-->/g);
  for (const m of matches) {
    comments.push({ text: m[0], line: countLine(html, m.index || 0), offset: m.index || 0 });
  }
  return comments;
}

function collectStyleBlocks(html) {
  const blocks = [];
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf("<", i);
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const tagMatch = /^<style(?=[\t\n\f\r />])/i.exec(html.slice(open, open + 16));
    if (!tagMatch) {
      i = open + 1;
      continue;
    }
    const tagEnd = html.indexOf(">", open + tagMatch[0].length);
    if (tagEnd < 0) break;
    const closeRe = /<\/style(?=[\t\n\f\r />])/gi;
    closeRe.lastIndex = tagEnd + 1;
    const close = closeRe.exec(html);
    if (!close) break;
    blocks.push({ body: html.slice(tagEnd + 1, close.index), bodyOffset: tagEnd + 1 });
    const closeEnd = html.indexOf(">", close.index);
    i = closeEnd < 0 ? html.length : closeEnd + 1;
  }
  return blocks;
}

function buildSuggestedRelativeRef(fromRelFile, targetCleanPath, rawSuffix = "") {
  const fromDir = path.posix.dirname(fromRelFile);
  let rel = path.posix.relative(fromDir === "." ? "" : fromDir, targetCleanPath);
  if (!rel) rel = path.posix.basename(targetCleanPath);
  if (!rel.startsWith(".") && !rel.startsWith("/")) {
    rel = `./${rel}`;
  }
  return `${rel}${rawSuffix}`;
}

export function extractProjectFacts(projectDir, config = {}, configPath = null) {
  const inspection = inspectProject(projectDir, config);
  const absDir = inspection.projectDir;
  const packageRoot = inspection.packageRoot || inspection.webRoot || inspection.effectiveRoot;
  const relativePackageRoot = path.relative(absDir, packageRoot).replace(/\\/g, "/") || ".";
  const displayPath = (rel) => (relativePackageRoot === "." ? rel : `${relativePackageRoot}/${rel}`);

  const extraExcludes = new Set(Array.isArray(config.exclude) ? config.exclude : []);
  const files = collectFiles(packageRoot, { extraExcludes });
  const fileSet = new Set(files.map((f) => f.relPath));
  const lowerFileMap = new Map();
  for (const f of files) {
    const key = f.relPath.toLowerCase();
    if (!lowerFileMap.has(key)) lowerFileMap.set(key, f.relPath);
  }

  // Unbuilt repository hints for `unknown` projects
  const repoHints = { hasPackageJson: false, hasBuildScript: false, hasSrcDir: false };
  if (inspection.detectedKind === "unknown") {
    const pkgPath = path.join(absDir, "package.json");
    if (fs.statSync(pkgPath, { throwIfNoEntry: false })?.isFile()) {
      repoHints.hasPackageJson = true;
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, ""));
        repoHints.hasBuildScript = Boolean(pkg?.scripts && typeof pkg.scripts.build === "string");
      } catch { /* ignore malformed package.json */ }
    }
    repoHints.hasSrcDir = Boolean(fs.statSync(path.join(absDir, "src"), { throwIfNoEntry: false })?.isDirectory());
  }

  const htmlFiles = [];
  const wasmFiles = [];
  const largeFilesOver5MiB = [];
  const largeFilesOver10MiB = [];
  const largeTextFilesOver2MiB = [];
  const xhsUnsupportedExts = new Set();
  let textBytes = 0;

  for (const f of files) {
    const ext = path.extname(f.relPath).toLowerCase();
    const baseName = path.basename(f.relPath);
    if (ext === ".html" || ext === ".htm") htmlFiles.push(displayPath(f.relPath));
    if (ext === ".wasm") wasmFiles.push({ file: f.relPath, displayFile: displayPath(f.relPath), bytes: f.size });
    if (f.size > 5 * MIB) largeFilesOver5MiB.push({ file: f.relPath, displayFile: displayPath(f.relPath), bytes: f.size });
    if (f.size > 10 * MIB) largeFilesOver10MiB.push({ file: f.relPath, displayFile: displayPath(f.relPath), bytes: f.size });
    if (XHS_TEXT_EXTS.has(ext)) {
      textBytes += f.size;
      if (f.size > 2 * MIB) {
        largeTextFilesOver2MiB.push({ file: f.relPath, displayFile: displayPath(f.relPath), bytes: f.size });
      }
    }
    if (ext && !XHS_ALLOWED_EXTS.has(ext) && !isXhsIgnoredBuildFile(baseName)) {
      xhsUnsupportedExts.add(ext);
    }
  }

  const hasWechatGameJs = fileSet.has("game.js") && fileSet.has("project.config.json");
  const hasFeedDetailSplit = files.some((f) => {
    const lower = f.relPath.toLowerCase();
    return lower.includes("scenes/feed.js") || lower.includes("scenes/detail.js");
  });

  // Douyin openplay.json inspection (read-only)
  let openplay = null;
  for (const candidateRoot of [packageRoot, absDir]) {
    const candidatePath = path.join(candidateRoot, "openplay.json");
    if (fs.statSync(candidatePath, { throwIfNoEntry: false })?.isFile()) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidatePath, "utf8").replace(/^\uFEFF/, ""));
        const rel = path.relative(absDir, candidatePath).replace(/\\/g, "/") || "openplay.json";
        openplay = {
          file: rel,
          feedOrientation: typeof parsed.feedOrientation === "string" ? parsed.feedOrientation : null,
          deviceOrientation: typeof parsed.deviceOrientation === "string" ? parsed.deviceOrientation : null,
          customDetailEntryButton: typeof parsed.customDetailEntryButton === "boolean" ? parsed.customDetailEntryButton : null
        };
        break;
      } catch { /* ignore malformed openplay.json */ }
    }
  }

  // Asset cropping opportunities (i18n/docs/demo dirs + large uncompressed wav/bmp)
  const CROP_DIR_RE = /^(?:lang|langs|locale|locales|i18n|wiki|docs?|demos?|samples?|examples?|tutorials?)$/i;
  const cropDirGroups = new Map();
  const cropAudioOrBmp = [];
  const croppableFileSet = new Set();
  for (const f of files) {
    const segments = f.relPath.split("/");
    const dirSegments = segments.slice(0, -1);
    const matchIdx = dirSegments.findIndex((seg) => CROP_DIR_RE.test(seg));
    if (matchIdx !== -1) {
      const groupKey = `${dirSegments.slice(0, matchIdx + 1).join("/")}/`;
      const prev = cropDirGroups.get(groupKey) || { type: "dir", path: displayPath(groupKey), bytes: 0, fileCount: 0 };
      prev.bytes += f.size;
      prev.fileCount += 1;
      cropDirGroups.set(groupKey, prev);
      croppableFileSet.add(f.relPath);
    }
    const ext = path.extname(f.relPath).toLowerCase();
    if ((ext === ".wav" || ext === ".bmp") && f.size >= 256 * 1024) {
      cropAudioOrBmp.push({ type: "uncompressed", path: displayPath(f.relPath), bytes: f.size, fileCount: 1, ext });
      croppableFileSet.add(f.relPath);
    }
  }
  let croppableBytes = 0;
  for (const f of files) {
    if (croppableFileSet.has(f.relPath)) croppableBytes += f.size;
  }
  const cropping = {
    croppableBytes,
    items: [...cropDirGroups.values(), ...cropAudioOrBmp].sort((a, b) => b.bytes - a.bytes)
  };

  const assets = { missing: [], rootAbsolute: [], douyinVirtualSdk: [] };
  const resourceUrls = [];
  const officialSdkUrls = new Set();
  const outboundLinks = [];
  const candidateCommentUrls = [];

  const htmlFacts = {
    iframes: [],
    baseHrefs: [],
    customCspMetas: [],
    inlineEventAttrs: [],
    javascriptUris: [],
    inlineClassicScripts: [],
    moduleScripts: [],
    freeTextInputs: []
  };

  const runtimeFacts = {
    wasmCodeHits: [],
    dynamicCodeExec: [],
    workers: [],
    networkApis: [],
    xhsRestrictedApis: [],
    esModuleSyntax: [],
    douyinLegacyOrHostSdk: [],
    douyinCustomEntryCalls: [],
    promptCalls: [],
    unguardedStorage: [],
    storageApis: new Set()
  };

  const xhsCapabilities = {
    leaderboard: null,
    aiChat: null,
    rewardAuthor: null
  };

  const sdks = {
    youtube: false,
    youtubeHasSdkScript: false,
    youtubeHasYtgame: false,
    youtubeHasFirstFrame: false,
    youtubeHasGameReady: false,
    youtubeAudioHandled: false,
    crazygames: false,
    telegram: false,
    douyin: false,
    xiaohongshu: false,
    wechat: false
  };

  const rendererSet = new Set();
  let readyHook = false;
  let audioUsed = false;

  const networkPatterns = [
    ["fetch()", /\bfetch\s*\(/g],
    ["XMLHttpRequest", /\bXMLHttpRequest\b/g],
    ["WebSocket", /\bnew\s+WebSocket\s*\(/g],
    ["EventSource", /\bnew\s+EventSource\s*\(/g],
    ["RTCPeerConnection", /\bnew\s+RTCPeerConnection\s*\(/g]
  ];
  const xhsRestrictedPatterns = [
    ["Geolocation", /\bnavigator\.geolocation\b/g],
    ["Clipboard API", /\bnavigator\.clipboard\b/g],
    ["window.prompt()", /\bwindow\.prompt\s*\(/g],
    ["requestFullscreen", /\b(?:webkit)?requestFullscreen\b/gi]
  ];

  const recordAssetRef = (relFile, fullText, matchOffset, rawMatch, ref) => {
    const trimmed = String(ref || "").trim();
    if (!trimmed || /^(?:data:|blob:|#|mailto:|tel:|javascript:)/i.test(trimmed)) return;
    const refOffset = matchOffset + Math.max(0, rawMatch.indexOf(trimmed));
    const line = countLine(fullText, refOffset);
    const evidence = snippetAt(fullText, refOffset);
    const displayFile = displayPath(relFile);

    if (/^(?:https?:)?\/\//i.test(trimmed)) {
      const normalized = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
      if (isOfficialSdkUrl(normalized)) {
        officialSdkUrls.add(normalized);
        if (/youtube\.com\/game_api/i.test(normalized)) {
          sdks.youtube = true;
          sdks.youtubeHasSdkScript = true;
        }
        if (/telegram\.org\/js\/telegram-web-app\.js/i.test(normalized)) sdks.telegram = true;
        if (/sdk\.crazygames\.com/i.test(normalized)) sdks.crazygames = true;
        return;
      }
      if (isIgnoredNamespaceUrl(normalized)) return;
      resourceUrls.push({ file: relFile, displayFile, line, url: normalized, evidence });
      return;
    }

    const basePart = trimmed.split(/[?#]/)[0];
    const suffix = trimmed.slice(basePart.length);
    let decoded;
    try { decoded = decodeURIComponent(basePart); } catch { decoded = ""; }

    if (!decoded) {
      assets.missing.push({
        file: relFile, displayFile, line, ref: trimmed, evidence,
        caseMismatchActual: null, suggestedRef: null, isRootAbsolute: false
      });
      return;
    }

    if (decoded.startsWith("/")) {
      const clean = decoded.replace(/^\/+/, "");
      if (fileSet.has(clean)) {
        const suggestedRef = buildSuggestedRelativeRef(relFile, clean, suffix);
        const suggestedCode = evidence.includes(trimmed) ? evidence.replace(trimmed, suggestedRef) : suggestedRef;
        assets.rootAbsolute.push({
          file: relFile, displayFile, line, ref: trimmed, evidence,
          suggestedRef, suggestedCode
        });
      } else {
        assets.missing.push({
          file: relFile, displayFile, line, ref: trimmed, evidence,
          caseMismatchActual: lowerFileMap.get(clean.toLowerCase()) || null,
          suggestedRef: lowerFileMap.has(clean.toLowerCase())
            ? buildSuggestedRelativeRef(relFile, lowerFileMap.get(clean.toLowerCase()), suffix)
            : null,
          isRootAbsolute: true
        });
      }
      return;
    }

    const resolved = path.posix.join(path.posix.dirname(relFile), decoded);
    if (!fileSet.has(resolved)) {
      if (resolved === "douyin-interact-bridge-sdk.js") {
        assets.douyinVirtualSdk.push({ file: relFile, displayFile, line, ref: trimmed, evidence });
        sdks.douyin = true;
        return;
      }
      const actual = lowerFileMap.get(resolved.toLowerCase()) || null;
      const suggestedRef = actual ? buildSuggestedRelativeRef(relFile, actual, suffix) : null;
      assets.missing.push({
        file: relFile, displayFile, line, ref: trimmed, evidence,
        caseMismatchActual: actual, suggestedRef, isRootAbsolute: false
      });
    }
  };

  const scanJsCode = (relFile, fullText, code, baseOffset, { checkEsModule = false, isVendor = false } = {}) => {
    const displayFile = displayPath(relFile);
    const { masked, maskedNoStrings, comments } = maskCodeComments(code, "js");

    for (const c of comments) {
      for (const u of extractUrlsFromText(c.text)) {
        candidateCommentUrls.push({ file: relFile, displayFile, line: countLine(fullText, baseOffset + c.offset), url: u.url });
      }
    }

    // Relative module imports / new URL()
    for (const m of masked.matchAll(/\b(?:from\s+|import\s*\(?\s*|new\s+URL\(\s*)['"](\.{1,2}\/[^'"]+)['"](?!\s*\+)/g)) {
      if (maskedNoStrings[m.index] === " ") continue;
      recordAssetRef(relFile, fullText, baseOffset + m.index, m[0], m[1]);
    }

    // Ready hook detection
    if (/dispatchEvent\s*\(\s*new\s+(?:Custom)?Event\s*\(\s*["']easygame:ready["']/.test(masked)) {
      readyHook = true;
    }

    // SDK signals (identifier checks on maskedNoStrings; script-name strings on masked)
    if (/\bytgame\b/.test(maskedNoStrings)) {
      sdks.youtube = true;
      sdks.youtubeHasYtgame = true;
    }
    if (/\bfirstFrameReady\b/.test(maskedNoStrings)) sdks.youtubeHasFirstFrame = true;
    if (/\bgameReady\b/.test(maskedNoStrings)) sdks.youtubeHasGameReady = true;
    if (/\bonAudioEnabledChange\b|\bisAudioEnabled\b/.test(maskedNoStrings)) sdks.youtubeAudioHandled = true;
    if (/\bCrazyGames\b/.test(maskedNoStrings) || /crazygames-sdk/i.test(masked)) sdks.crazygames = true;
    if (/\bTelegram\.WebApp\b/.test(maskedNoStrings) || /telegram-web-app\.js/i.test(masked)) sdks.telegram = true;
    if (/\bdy\.deferFeedReady\b|\bdy\.onLifecycleChange\b/.test(maskedNoStrings)) sdks.douyin = true;
    if (/\bxhs\.(?:miniTool|AI)\b/.test(maskedNoStrings)) sdks.xiaohongshu = true;
    if (/\bwx\.(?:createCanvas|login|getSystemInfo)\b/.test(maskedNoStrings)) sdks.wechat = true;

    // Audio usage hints
    if (/\b(?:webkit)?AudioContext\b|\bnew\s+Audio\s*\(/.test(maskedNoStrings)) audioUsed = true;

    // Douyin direct host / legacy SDK calls
    const dyLegacyMatch = maskedNoStrings.match(/\btt\.(?:request|login|getSystemInfo|getSystemInfoSync|createCanvas|onTouchStart|showToast|showModal|saveImageToPhotosAlbum)\b|\bopenplay\.[a-zA-Z_$][\w$]*/);
    if (dyLegacyMatch) {
      const off = baseOffset + dyLegacyMatch.index;
      runtimeFacts.douyinLegacyOrHostSdk.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        evidence: snippetAt(fullText, off), isVendor
      });
    }
    const dyEntryMatch = maskedNoStrings.match(/\bdy\.(?:enterDetail|setBtnVisibility)\s*\(/);
    if (dyEntryMatch) {
      const off = baseOffset + dyEntryMatch.index;
      runtimeFacts.douyinCustomEntryCalls.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        evidence: snippetAt(fullText, off), isVendor
      });
    }
    const promptMatch = maskedNoStrings.match(/(?<![.\w$])(?:window\.)?prompt\s*\(/);
    if (promptMatch) {
      const off = baseOffset + promptMatch.index;
      runtimeFacts.promptCalls.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        evidence: snippetAt(fullText, off), isVendor
      });
    }

    // Xiaohongshu advanced SDK capability usage (first hit each)
    if (!xhsCapabilities.leaderboard) {
      const m = maskedNoStrings.match(/\bxhs\.miniTool\.(?:submitScore|getRankList|getMyRank)\b/);
      if (m) {
        const off = baseOffset + m.index;
        xhsCapabilities.leaderboard = { file: relFile, displayFile, line: countLine(fullText, off), evidence: snippetAt(fullText, off) };
      }
    }
    if (!xhsCapabilities.aiChat) {
      const m = maskedNoStrings.match(/\bxhs\.AI\.createModel\b/);
      if (m) {
        const off = baseOffset + m.index;
        xhsCapabilities.aiChat = { file: relFile, displayFile, line: countLine(fullText, off), evidence: snippetAt(fullText, off) };
      }
    }
    if (!xhsCapabilities.rewardAuthor) {
      const m = maskedNoStrings.match(/\bxhs\.miniTool\.rewardAuthor\b/);
      if (m) {
        const off = baseOffset + m.index;
        xhsCapabilities.rewardAuthor = { file: relFile, displayFile, line: countLine(fullText, off), evidence: snippetAt(fullText, off) };
      }
    }

    // Renderer hints
    if (/\bgetContext\s*\(\s*["']webgl2?["']/.test(masked) || /\b(?:THREE|PIXI|Phaser)\b/.test(maskedNoStrings)) {
      rendererSet.add("webgl");
    }

    // Storage APIs & sandbox try/catch hint (non-vendor files)
    const storageMatch = maskedNoStrings.match(/\b(?:localStorage|sessionStorage|indexedDB)\b/);
    if (/\blocalStorage\b/.test(maskedNoStrings)) runtimeFacts.storageApis.add("localStorage");
    if (/\bsessionStorage\b/.test(maskedNoStrings)) runtimeFacts.storageApis.add("sessionStorage");
    if (/\bindexedDB\b/.test(maskedNoStrings)) runtimeFacts.storageApis.add("indexedDB");
    if (storageMatch && !isVendor && !/\btry\s*\{/.test(maskedNoStrings)) {
      const off = baseOffset + storageMatch.index;
      runtimeFacts.unguardedStorage.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        evidence: snippetAt(fullText, off)
      });
    }

    // WASM calls (code identifiers on maskedNoStrings + Base64-inlined WASM v1 binary header on masked)
    const wasmMatch = maskedNoStrings.match(/\bWebAssembly\.(?:instantiate|instantiateStreaming|compile|compileStreaming|Module|Instance)\b/);
    if (wasmMatch) {
      const off = baseOffset + wasmMatch.index;
      runtimeFacts.wasmCodeHits.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        evidence: snippetAt(fullText, off), isVendor
      });
    } else {
      const b64Match = masked.match(/(?:data:application\/wasm;base64,|["'`])AGFzbQEAA[A-D][A-Za-z0-9+/=]{24,}/);
      if (b64Match) {
        const off = baseOffset + b64Match.index;
        runtimeFacts.wasmCodeHits.push({
          file: relFile, displayFile, line: countLine(fullText, off),
          evidence: "内联 Base64 WebAssembly 二进制模块 (AGFzbQE...)", isVendor
        });
      }
    }

    // Dynamic code execution
    const dynMatch = maskedNoStrings.match(/\beval\s*\(|\bnew\s+Function\s*\(/);
    if (dynMatch) {
      const off = baseOffset + dynMatch.index;
      runtimeFacts.dynamicCodeExec.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        evidence: snippetAt(fullText, off), isVendor
      });
    }

    // Workers / ServiceWorker
    const workerMatch = maskedNoStrings.match(/\bnew\s+(?:Shared)?Worker\s*\(|\bnavigator\.serviceWorker\b/);
    if (workerMatch) {
      const off = baseOffset + workerMatch.index;
      runtimeFacts.workers.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        api: /serviceWorker/.test(workerMatch[0]) ? "Service Worker" : "Web Worker",
        evidence: snippetAt(fullText, off), isVendor
      });
    }

    // Network APIs (deduplicate per file+api)
    for (const [api, re] of networkPatterns) {
      const m = re.exec(maskedNoStrings);
      re.lastIndex = 0;
      if (m) {
        const off = baseOffset + m.index;
        runtimeFacts.networkApis.push({
          file: relFile, displayFile, line: countLine(fullText, off),
          api, evidence: snippetAt(fullText, off), isVendor
        });
      }
    }

    // XHS restricted APIs (deduplicate per file+api)
    let hasClipboardHit = false;
    for (const [api, re] of xhsRestrictedPatterns) {
      const m = re.exec(maskedNoStrings);
      re.lastIndex = 0;
      if (m) {
        if (api === "Clipboard API") hasClipboardHit = true;
        const off = baseOffset + m.index;
        runtimeFacts.xhsRestrictedApis.push({
          file: relFile, displayFile, line: countLine(fullText, off),
          api, evidence: snippetAt(fullText, off), isVendor
        });
      }
    }
    if (!hasClipboardHit) {
      for (const m of masked.matchAll(/\bdocument\.execCommand\s*\(\s*["'](?:copy|cut|paste)["']/g)) {
        if (maskedNoStrings[m.index] === " ") continue;
        const off = baseOffset + m.index;
        runtimeFacts.xhsRestrictedApis.push({
          file: relFile, displayFile, line: countLine(fullText, off),
          api: "Clipboard API", evidence: snippetAt(fullText, off), isVendor
        });
        break;
      }
    }

    // ES Module syntax in .js files (run on maskedNoStrings so UI/i18n text like "import bonus" never triggers)
    if (checkEsModule) {
      const esmMatch = maskedNoStrings.match(/\bimport\s+(?:[\w*{]|["'])|\bexport\s+(?:default|const|let|var|function|class|\{)/);
      if (esmMatch) {
        const off = baseOffset + esmMatch.index;
        runtimeFacts.esModuleSyntax.push({
          file: relFile, displayFile, line: countLine(fullText, off),
          evidence: snippetAt(fullText, off), isVendor
        });
      }
    }

    // window.open outbound links
    for (const m of masked.matchAll(/\bwindow\.open\s*\(\s*["'](https?:\/\/[^"']+)["']/gi)) {
      if (maskedNoStrings[m.index] === " ") continue;
      const url = cleanUrl(m[1]);
      if (!url || isIgnoredNamespaceUrl(url)) continue;
      const off = baseOffset + m.index;
      outboundLinks.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        url, evidence: snippetAt(fullText, off)
      });
    }

    // Active JS resource URLs inside fetch() / new URL() / src = ...
    for (const m of masked.matchAll(/(?:\bfetch\s*\(\s*|\bnew\s+URL\s*\(\s*|\.\s*src\s*=\s*)["'](https?:\/\/[^"']+)["']/gi)) {
      if (maskedNoStrings[m.index] === " ") continue;
      const url = cleanUrl(m[1]);
      if (!url || isIgnoredNamespaceUrl(url)) continue;
      if (isOfficialSdkUrl(url)) {
        officialSdkUrls.add(url);
        continue;
      }
      const off = baseOffset + m.index;
      resourceUrls.push({
        file: relFile, displayFile, line: countLine(fullText, off),
        url, evidence: snippetAt(fullText, off)
      });
    }
  };

  for (const f of files) {
    const ext = path.extname(f.relPath).toLowerCase();
    if (!/\.(?:html?|css|m?js)$/i.test(ext) || f.size > MAX_SCAN_FILE_BYTES) continue;
    const text = fs.readFileSync(f.absPath, "utf8");
    const displayFile = displayPath(f.relPath);
    const isVendor = isVendorLikePath(f.relPath);

    if (ext === ".html" || ext === ".htm") {
      const isEntryHtml = inspection.detectedKind === "h5-web" && f.relPath.toLowerCase() === "index.html";
      const markup = maskInertHtml(text);

      if (/<canvas\b/i.test(markup)) rendererSet.add("canvas");
      if (/<audio\b/i.test(markup)) audioUsed = true;

      // Free-text inputs (forbidden in Douyin Xiaozhan)
      for (const m of markup.matchAll(/<textarea\b[^>]*>?/gi)) {
        htmlFacts.freeTextInputs.push({ file: f.relPath, displayFile, line: countLine(text, m.index), kind: "textarea", evidence: snippetAt(text, m.index) });
      }
      for (const m of markup.matchAll(/<input\b([^>]*)>?/gi)) {
        const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(m[1] || "");
        const inputType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "text").trim().toLowerCase();
        if (/^(?:text|search|password|email|number|tel|url)$/.test(inputType)) {
          htmlFacts.freeTextInputs.push({ file: f.relPath, displayFile, line: countLine(text, m.index), kind: `input[type=${inputType}]`, evidence: snippetAt(text, m.index) });
        }
      }
      for (const m of markup.matchAll(/<[a-z][a-z0-9-]*\b[^>]*?\bcontenteditable(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?[^>]*>?/gi)) {
        const val = (m[1] ?? m[2] ?? m[3] ?? "").trim().toLowerCase();
        if (val !== "false") {
          htmlFacts.freeTextInputs.push({ file: f.relPath, displayFile, line: countLine(text, m.index), kind: "contenteditable", evidence: snippetAt(text, m.index) });
        }
      }

      // Collect HTML comment URLs
      for (const c of collectHtmlComments(text)) {
        for (const u of extractUrlsFromText(c.text)) {
          candidateCommentUrls.push({ file: f.relPath, displayFile, line: c.line, url: u.url });
        }
      }

      // HTML asset refs
      for (const m of markup.matchAll(/<(?:script|img|link|source|audio|video)\b[^>]*?\s(?:src|href|poster)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi)) {
        const ref = m[1] ?? m[2] ?? m[3];
        recordAssetRef(f.relPath, text, m.index, m[0], ref);
      }

      // Outbound <a> links
      for (const m of markup.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)')/gi)) {
        const url = cleanUrl(m[1] ?? m[2]);
        if (!url || isIgnoredNamespaceUrl(url)) continue;
        const line = countLine(text, m.index);
        outboundLinks.push({ file: f.relPath, displayFile, line, url, evidence: snippetAt(text, m.index) });
      }

      // Structure / CSP markup checks
      for (const m of markup.matchAll(/<(?:iframe|object)\b[^>]*>?/gi)) {
        htmlFacts.iframes.push({ file: f.relPath, displayFile, line: countLine(text, m.index), evidence: snippetAt(text, m.index) });
      }
      for (const m of markup.matchAll(/<base\b[^>]*\bhref\s*=[^>]*>?/gi)) {
        htmlFacts.baseHrefs.push({ file: f.relPath, displayFile, line: countLine(text, m.index), evidence: snippetAt(text, m.index) });
      }
      for (const m of markup.matchAll(/<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>?/gi)) {
        htmlFacts.customCspMetas.push({ file: f.relPath, displayFile, line: countLine(text, m.index), evidence: snippetAt(text, m.index) });
      }
      for (const m of markup.matchAll(/\son(?:click|dblclick|touchstart|touchend|touchmove|pointerdown|pointerup|mousedown|mouseup|change|submit|input|keydown|keyup|load|error)\s*=/gi)) {
        htmlFacts.inlineEventAttrs.push({ file: f.relPath, displayFile, line: countLine(text, m.index), evidence: snippetAt(text, m.index) });
      }
      for (const m of markup.matchAll(/javascript\s*:/gi)) {
        htmlFacts.javascriptUris.push({ file: f.relPath, displayFile, line: countLine(text, m.index), evidence: snippetAt(text, m.index) });
      }

      // Inline <style> CSS url() / @import (scan masked markup so <script> document.write("<style>...") is ignored)
      for (const block of collectStyleBlocks(markup)) {
        const { masked, comments } = maskCodeComments(block.body, "css");
        for (const c of comments) {
          for (const u of extractUrlsFromText(c.text)) {
            candidateCommentUrls.push({ file: f.relPath, displayFile, line: countLine(text, block.bodyOffset + c.offset), url: u.url });
          }
        }
        for (const m of masked.matchAll(/(?:url\(\s*|@import\s+)["']?([^'")\s]+)["']?/gi)) {
          recordAssetRef(f.relPath, text, block.bodyOffset + m.index, m[0], m[1]);
        }
      }

      // Inline <script> blocks
      for (const { attrs, code, tagEnd } of htmlScripts(text)) {
        const hasSrc = scriptSrc(attrs) !== undefined;
        const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
        const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").trim().toLowerCase();
        if (hasSrc || !executableScript(attrs)) continue;

        const scriptStartLine = countLine(text, tagEnd);
        const tagOpen = Math.max(0, text.lastIndexOf("<script", tagEnd));
        if (scriptType === "module") {
          htmlFacts.moduleScripts.push({
            file: f.relPath, displayFile, line: scriptStartLine,
            evidence: snippetAt(text, tagOpen)
          });
        } else if (code.trim()) {
          htmlFacts.inlineClassicScripts.push({
            file: f.relPath, displayFile, line: scriptStartLine,
            isEntryHtml, evidence: snippetAt(text, tagOpen)
          });
        }
        scanJsCode(f.relPath, text, code, tagEnd + 1, { checkEsModule: false, isVendor });
      }
    } else if (ext === ".css") {
      const { masked, comments } = maskCodeComments(text, "css");
      for (const c of comments) {
        for (const u of extractUrlsFromText(c.text)) {
          candidateCommentUrls.push({ file: f.relPath, displayFile, line: c.line, url: u.url });
        }
      }
      for (const m of masked.matchAll(/(?:url\(\s*|@import\s+)["']?([^'")\s]+)["']?/gi)) {
        recordAssetRef(f.relPath, text, m.index, m[0], m[1]);
      }
    } else if (ext === ".js" || ext === ".mjs") {
      scanJsCode(f.relPath, text, text, 0, { checkEsModule: ext === ".js", isVendor });
    }
  }

  // Deduplicate active URLs and keep comment-only URLs separate
  const activeResourceUrlSet = new Set(resourceUrls.map((u) => u.url));
  const outboundUrlSet = new Set(outboundLinks.map((u) => u.url));
  const commentOnlyMap = new Map();
  for (const c of candidateCommentUrls) {
    if (activeResourceUrlSet.has(c.url) || officialSdkUrls.has(c.url) || outboundUrlSet.has(c.url)) continue;
    if (!commentOnlyMap.has(c.url)) commentOnlyMap.set(c.url, c);
  }

  // Explicit config media existence checks (read-only, strictly inside projectDir)
  const resolveInsideProject = (relPath) => {
    const abs = path.resolve(absDir, relPath);
    const rel = path.relative(absDir, abs);
    if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) return null;
    return abs;
  };
  const missingConfigMedia = [];
  const checkMediaRef = (scope, field, relVal) => {
    if (typeof relVal !== "string" || !relVal.trim()) return;
    if (/^(?:https?:|data:|blob:)/i.test(relVal.trim())) return;
    const abs = resolveInsideProject(relVal.trim());
    if (!abs || !fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) {
      missingConfigMedia.push({ scope, field, ref: relVal.trim(), path: relVal.trim() });
    }
  };
  checkMediaRef("global", "cover", config.cover);
  checkMediaRef("global", "icon", config.icon);
  if (config.platforms && typeof config.platforms === "object") {
    for (const [pid, platCfg] of Object.entries(config.platforms)) {
      if (!platCfg || typeof platCfg !== "object") continue;
      for (const field of ["cover", "icon", "poster", "firstScreen"]) {
        checkMediaRef(pid, field, platCfg[field]);
      }
    }
  }

  // Xiaohongshu config, copy length, and media spec checks
  const xhsPlatCfg = (config.platforms && typeof config.platforms === "object" && config.platforms["xiaohongshu-widget"]) || {};
  const explicitAppName = typeof xhsPlatCfg.appName === "string" && xhsPlatCfg.appName.trim() ? xhsPlatCfg.appName.trim() : null;
  const explicitSlogan = typeof xhsPlatCfg.slogan === "string" && xhsPlatCfg.slogan.trim() ? xhsPlatCfg.slogan.trim() : null;
  const effectiveTitle = explicitAppName || (typeof config.title === "string" && config.title.trim() ? config.title.trim() : inspection.inferredTitle || path.basename(absDir));
  const effectiveSummary = explicitSlogan
    || (typeof xhsPlatCfg.summary === "string" && xhsPlatCfg.summary.trim() ? xhsPlatCfg.summary.trim() : null)
    || (typeof config.summary === "string" && config.summary.trim() ? config.summary.trim() : null)
    || inspection.inferredSummary
    || null;
  const xhsIconRel = (typeof xhsPlatCfg.icon === "string" && xhsPlatCfg.icon.trim())
    ? xhsPlatCfg.icon.trim()
    : (typeof config.icon === "string" && config.icon.trim() ? config.icon.trim() : null);
  let iconCheck = null;
  if (xhsIconRel && !/^(?:https?:|data:|blob:)/i.test(xhsIconRel)) {
    const absIcon = resolveInsideProject(xhsIconRel);
    if (absIcon && fs.statSync(absIcon, { throwIfNoEntry: false })?.isFile()) {
      iconCheck = { explicit: true, rel: xhsIconRel, ...validateXiaohongshuImage(absIcon, "icon") };
    }
  }
  const explicitCoverRel = (typeof xhsPlatCfg.cover === "string" && xhsPlatCfg.cover.trim())
    ? xhsPlatCfg.cover.trim()
    : (typeof config.cover === "string" && config.cover.trim() ? config.cover.trim() : null);
  const coverRel = explicitCoverRel || inspection.coverCandidate || null;
  let coverCheck = null;
  if (coverRel && !/^(?:https?:|data:|blob:)/i.test(coverRel)) {
    const absCover = resolveInsideProject(coverRel);
    if (absCover && fs.statSync(absCover, { throwIfNoEntry: false })?.isFile()) {
      coverCheck = { explicit: Boolean(explicitCoverRel), rel: coverRel, ...validateXiaohongshuImage(absCover, "cover") };
    }
  }
  const xhsConfig = {
    explicitAppName,
    explicitSlogan,
    effectiveTitle,
    effectiveSummary,
    advancedAbilities: Array.isArray(xhsPlatCfg.advancedAbilities) ? [...new Set(xhsPlatCfg.advancedAbilities.map(String))] : [],
    authorizations: Array.isArray(xhsPlatCfg.authorizations) ? [...new Set(xhsPlatCfg.authorizations.map(String))] : [],
    rewardEnabled: Boolean(xhsPlatCfg.rewardAbility && typeof xhsPlatCfg.rewardAbility === "object" && xhsPlatCfg.rewardAbility.enabled !== false),
    iconCheck,
    coverCheck
  };

  const renderers = rendererSet.size > 0
    ? Array.from(rendererSet)
    : (inspection.detectedKind === "h5-web" ? ["dom"] : []);

  return {
    projectDir: absDir,
    effectiveRoot: inspection.effectiveRoot,
    webRoot: inspection.webRoot,
    packageRoot,
    relativePackageRoot,
    displayEntryHtml: displayPath("index.html"),
    detectedKind: inspection.detectedKind,
    isOpenGame: inspection.isOpenGame,
    entryFile: inspection.entryFile,
    hasConfiguredEntryDir: Boolean(config.entryDir),
    title: config.title || inspection.inferredTitle || path.basename(absDir),
    configCover: config.cover || null,
    coverCandidate: inspection.coverCandidate,
    hasWebpCover: inspection.signals.hasWebpCover,
    fileCount: files.length,
    totalBytes: inspection.totalBytes,
    totalSizeMB: inspection.totalSizeMB,
    totalSizeMiB: Number((inspection.totalBytes / MIB).toFixed(2)),
    indexHtmlBytes: inspection.indexHtmlBytes,
    renderers,
    audioUsed,
    readyHook,
    hasFeedDetailSplit,
    hasWechatGameJs,
    openplay,
    cropping,
    metadata: { missingConfigMedia },
    xhsConfig,
    xhsCapabilities,
    htmlFiles,
    wasmFiles,
    xhsUnsupportedExts: Array.from(xhsUnsupportedExts).sort(),
    size: {
      textBytes,
      largeFilesOver5MiB,
      largeFilesOver10MiB,
      largeTextFilesOver2MiB
    },
    assets,
    urls: {
      resource: resourceUrls,
      outbound: outboundLinks,
      officialSdks: Array.from(officialSdkUrls),
      commentOnly: Array.from(commentOnlyMap.values())
    },
    html: htmlFacts,
    runtime: {
      ...runtimeFacts,
      storageApis: Array.from(runtimeFacts.storageApis).sort()
    },
    sdks,
    repoHints,
    discoveredSubprojects: inspection.discoveredSubprojects
  };
}

export function diagnoseProject({ projectDir, platforms = null, configPath = null, registry = null } = {}) {
  if (!projectDir || typeof projectDir !== "string") {
    throw new Error("缺少项目目录参数。");
  }
  const absProject = path.resolve(projectDir);
  if (!fs.existsSync(absProject) || !fs.statSync(absProject).isDirectory()) {
    throw new Error(`项目目录不存在或不是目录：${absProject}`);
  }
  const reg = registry || loadRegistry();
  const selectedPlatforms = Array.isArray(platforms) && platforms.length > 0 ? platforms : reg.platforms;
  const { configPath: resolvedConfigPath, data: cfg } = loadProjectConfig(absProject, configPath);
  const facts = extractProjectFacts(absProject, cfg, resolvedConfigPath);
  const evaluated = evaluateProjectRules(facts, selectedPlatforms, reg);

  const includesNonDouyinH5 = selectedPlatforms.some(
    (p) => p.id !== "douyin-xiaozhan" && p.acceptedProjectKinds.includes("h5-web")
  );
  return {
    ok: true,
    schemaVersion: "1.0.0",
    mode: "project-doctor",
    readOnly: true,
    checkedAt: new Date().toISOString(),
    project: {
      projectDir: facts.projectDir,
      configPath: resolvedConfigPath,
      title: facts.title,
      detectedKind: facts.detectedKind,
      isOpenGame: facts.isOpenGame,
      entryFile: facts.entryFile,
      webRoot: facts.relativePackageRoot,
      renderers: facts.renderers,
      fileCount: facts.fileCount,
      totalBytes: facts.totalBytes,
      totalSizeMiB: facts.totalSizeMiB,
      totalSizeMB: facts.totalSizeMB,
      coverCandidate: facts.coverCandidate
    },
    structure: {
      hasEntryHtml: facts.detectedKind === "h5-web",
      htmlFileCount: facts.htmlFiles.length,
      iframeCount: facts.html.iframes.length,
      wasmCount: facts.wasmFiles.length + facts.runtime.wasmCodeHits.length,
      workerCount: facts.runtime.workers.length,
      missingAssetCount: facts.assets.missing.length + (includesNonDouyinH5 ? facts.assets.douyinVirtualSdk.length : 0),
      rootAbsoluteCount: facts.assets.rootAbsolute.length,
      readyHook: facts.readyHook,
      hasFeedDetailSplit: facts.hasFeedDetailSplit,
      storageApis: facts.runtime.storageApis
    },
    externalResources: {
      resourceUrlCount: facts.urls.resource.length,
      outboundLinkCount: facts.urls.outbound.length,
      officialSdkUrls: facts.urls.officialSdks,
      commentUrlCount: facts.urls.commentOnly.length,
      dynamicNetworkApiCount: facts.runtime.networkApis.length
    },
    openplay: facts.openplay,
    cropping: {
      croppableBytes: facts.cropping.croppableBytes,
      croppableMiB: Number((facts.cropping.croppableBytes / MIB).toFixed(2)),
      itemCount: facts.cropping.items.length
    },
    summary: evaluated.summary,
    platforms: evaluated.platforms,
    priorities: evaluated.priorities,
    findings: evaluated.findings,
    unverified: [
      "静态分析无法确认动态联网请求实际目标、第三方库未执行分支及运行时异常；请结合 `adapt.mjs build` 与浏览器回放复验。",
      "诊断结果不代表官方审核通过；各平台仍须以官方模拟器、真机预览与审核结果为准。"
    ]
  };
}

const EFFORT_LABEL = { low: "低", medium: "中", high: "高" };

export function formatProjectDoctorReport(report) {
  const lines = [];
  const p = report.project;
  const s = report.structure;
  const e = report.externalResources;

  lines.push("EasyGame Project Doctor");
  lines.push("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  lines.push("");
  lines.push(`项目       ${p.title}`);
  lines.push(`工程类型   ${p.detectedKind}${p.isOpenGame ? " (OpenGame)" : ""}${p.renderers.length ? ` / ${p.renderers.join(" / ")}` : ""}`);
  lines.push(`发布目录   ${p.webRoot === "." ? "./" : `${p.webRoot}/`}`);
  lines.push(`文件数量   ${p.fileCount}`);
  lines.push(`原始体积   ${p.totalSizeMiB.toFixed(2)} MiB`);
  lines.push("");

  lines.push("工程结构");
  lines.push(`  ${s.hasEntryHtml ? "✓" : (p.detectedKind === "unknown" ? "✗" : "•")} ${s.hasEntryHtml ? `找到游戏入口 ${p.entryFile}` : `工程入口：${p.entryFile || "未识别"}`}`);
  if (s.hasEntryHtml) {
    lines.push(`  ${s.missingAssetCount === 0 ? "✓" : "✗"} ${s.missingAssetCount === 0 ? "未发现缺失的本地静态资源" : `检测到 ${s.missingAssetCount} 处缺失或大小写不匹配的静态资源`}`);
    if (s.htmlFileCount > 1) lines.push(`  ⚠ 检测到 ${s.htmlFileCount} 个 HTML 页面`);
    if (s.iframeCount > 0) lines.push(`  ⚠ 检测到 ${s.iframeCount} 处 iframe / object`);
    if (s.wasmCount > 0) lines.push(`  ⚠ 检测到 WebAssembly（${s.wasmCount} 处）`);
    if (s.workerCount > 0) lines.push(`  ⚠ 检测到 Worker / Service Worker（${s.workerCount} 处）`);
    if (s.rootAbsoluteCount > 0) lines.push(`  ✗ 检测到 ${s.rootAbsoluteCount} 处根绝对路径资源`);
  }
  lines.push("");

  lines.push("外部资源");
  if (e.commentUrlCount > 0) lines.push(`  ✓ 已识别注释中的 ${e.commentUrlCount} 个 URL（不计入运行时外链）`);
  if (e.officialSdkUrls.length > 0) lines.push(`  ✓ 已识别官方 SDK URL：${e.officialSdkUrls.length} 个`);
  if (e.resourceUrlCount > 0) lines.push(`  ⚠ 检测到 ${e.resourceUrlCount} 处外部资源 URL 引用`);
  else lines.push("  ✓ 未检测到静态外部资源 URL 引用");
  if (e.outboundLinkCount > 0) lines.push(`  ⚠ 存在 ${e.outboundLinkCount} 处站外跳转链接`);
  if (e.dynamicNetworkApiCount > 0) lines.push(`  ? 检测到 ${e.dynamicNetworkApiCount} 处联网 API 调用，动态行为尚未验证`);
  else lines.push("  ? 动态联网行为尚未验证");
  lines.push("");

  lines.push("多平台适配建议");
  const statusIcon = { pass: "✓", warning: "⚠", blocked: "✗", unsupported: "-", unknown: "?" };
  for (const plat of report.platforms) {
    const icon = statusIcon[plat.status] || "•";
    const namePad = plat.name.padEnd(20);
    lines.push(`  ${icon} ${namePad} ${plat.label} (${plat.status})`);
  }
  lines.push("");

  if (report.priorities.length > 0) {
    lines.push("建议优先处理");
    report.priorities.slice(0, 6).forEach((item, idx) => {
      const fixTag = item.autoFixable ? " [可自动修复]" : "";
      lines.push(`  ${idx + 1}. ${item.title}（影响 ${item.affectedPlatforms.length} 个平台，成本${EFFORT_LABEL[item.effort] || item.effort}${fixTag}）`);
    });
    lines.push("");
  }

  const actionable = report.findings.filter((f) => f.severity === "error" || f.severity === "warning");
  if (actionable.length > 0) {
    lines.push("问题详情");
    for (const f of actionable) {
      const tag = f.severity === "error" ? "[ERROR]" : "[WARN]";
      lines.push("");
      lines.push(`${tag} ${f.id}${f.truncated ? `（共 ${f.totalOccurrences} 处，仅展示前 20 处）` : ""}`);
      if (f.file) {
        lines.push(`  文件     ${f.file}${f.line ? `:${f.line}` : ""}`);
      }
      lines.push(`  问题     ${f.advice}`);
      if (f.evidence) lines.push(`  当前代码 ${f.evidence}`);
      if (f.suggestedFix) lines.push(`  建议修改 ${f.suggestedFix}`);
      lines.push(`  影响平台 ${f.platforms.join(" / ")}`);
      lines.push(`  修复成本 ${EFFORT_LABEL[f.effort] || f.effort} | 置信度 ${f.confidence} | 自动修复 ${f.autoFixable ? `支持 (${f.autoFixBy})` : "不支持"}`);
    }
    lines.push("");
  }

  const infoAuto = report.findings.filter((f) => f.severity === "info" && f.autoFixable);
  if (infoAuto.length > 0) {
    lines.push("可自动处理项");
    for (const f of infoAuto) {
      lines.push(`  [INFO] ${f.id} (${f.file || "-"}) — ${f.fixMethod}`);
    }
    lines.push("");
  }

  lines.push("说明：本报告为纯本地只读静态分析，不修改游戏工程，不代表平台官方审核结果。");
  return lines.join("\n");
}

export function buildDoctorFixPrompt(report) {
  const p = report.project;
  const platIds = (report.platforms || []).map((x) => x.id);
  const lines = [];
  lines.push(`# EasyGame 项目适配修复清单：${p.title}`);
  lines.push("");
  lines.push(`- 工程目录：\`${p.projectDir}\``);
  lines.push(`- 工程类型：\`${p.detectedKind}\`${p.renderers?.length ? ` (${p.renderers.join(" / ")})` : ""}`);
  lines.push(`- 发布目录：\`${p.webRoot === "." ? "./" : `${p.webRoot}/`}\`（${p.fileCount} 个文件，${p.totalSizeMiB.toFixed(2)} MiB）`);
  lines.push(`- 目标平台：${platIds.join(", ")}`);
  lines.push("");

  const errors = (report.findings || []).filter((f) => f.severity === "error");
  const warnings = (report.findings || []).filter((f) => f.severity === "warning");
  const autoInfos = (report.findings || []).filter((f) => f.severity === "info" && f.autoFixable);

  if (errors.length === 0 && warnings.length === 0) {
    lines.push("当前静态体检未发现阻断项或风险项，可直接进入打包 / 适配验证阶段。");
  } else {
    lines.push("请严格只修改下列定位到的问题，保持游戏核心玩法不变，不要提交无关重构：");
    lines.push("");
    const ordered = [...errors, ...warnings];
    ordered.forEach((f, idx) => {
      const loc = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ""}\`` : "`<project>`";
      const sev = f.severity === "error" ? "BLOCKER" : "WARN";
      lines.push(`${idx + 1}. **[${sev}] ${f.id}** — ${f.title}`);
      lines.push(`   - 位置：${loc}`);
      lines.push(`   - 影响平台：${f.platforms.join(", ")}`);
      lines.push(`   - 成本 / 置信度：${EFFORT_LABEL[f.effort] || f.effort} / ${f.confidence}`);
      lines.push(`   - 要求：${f.advice}`);
      if (f.evidence) lines.push(`   - 当前代码：\`${String(f.evidence).replace(/`/g, "\\`")}\``);
      if (f.suggestedFix) lines.push(`   - 建议修改：\`${String(f.suggestedFix).replace(/`/g, "\\`")}\``);
    });
  }

  if (autoInfos.length > 0) {
    lines.push("");
    lines.push("## 无需手工修改（工具可自动处理）");
    for (const f of autoInfos) {
      lines.push(`- \`${f.id}\`${f.file ? ` (\`${f.file}\`)` : ""}：${f.fixMethod}`);
    }
  }

  lines.push("");
  lines.push("## 修改完成后复验");
  lines.push("```bash");
  const platArg = platIds.length === 18 ? "--preset all" : `--platforms ${platIds.join(",")}`;
  lines.push(`node .agents/skills/easygame/scripts/publish.mjs doctor --project "${p.projectDir}" ${platArg}`);
  lines.push("```");
  return lines.join("\n");
}

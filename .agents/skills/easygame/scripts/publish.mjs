#!/usr/bin/env node
/**
 * AI Mini-Game Multi-Platform Publisher Orchestrator
 * Zero external dependencies (Node.js 18+ built-ins only).
 * Supports: studio | list | doctor [--auth] | setup | login | scan | inspect | plan | pack | run | status | open | create-taptap-draft
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import zlib from "node:zlib";
import https from "node:https";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildCanvasTarget, CANVAS_TARGET_IDS, readCanvasRelease } from "./canvas-targets.mjs";
import { prepareRelease } from "./adapt/release.mjs";
import { confirmRelease, claimSubmission, deliveryResult, remoteReceipt, validateDestinations } from "./adapt/delivery.mjs";
import { prepareTapAudit } from "./adapt/taptap.mjs";
import { fail, store } from "./adapt/snapshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, "..");
const REGISTRY_PATH = path.join(SKILL_ROOT, "resources", "platforms.json");

const DEFAULT_EXCLUDES = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  ".douyin-interact-bridge-cli",
  ".dycard",
  "dist-publish",
  ".studio-backup",
  ".DS_Store",
  "Thumbs.db",
  "publish-report.json",
  "publish.config.json"
]);

// ============================================================================
// Pure helpers: Registry, CLI arg parsing, CRC32 & standard PKZIP writer
// ============================================================================

function loadRegistry() {
  const raw = fs.readFileSync(REGISTRY_PATH, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(raw);
}

// Reject ambiguous consent before starting any installer or platform adapter.
const ACTION_FLAGS = new Set(["execute", "confirm-submit", "yes", "open", "no-open", "auth", "live", "dry-run"]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const key = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      if (["release", "scope", "confirm-scope", "platforms"].includes(key) && Object.hasOwn(flags, key))
        throw new Error(`请只指定一次 --${key}。`);
      let value = true;
      if (eqIdx !== -1) {
        value = token.slice(eqIdx + 1);
      } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) {
        value = argv[++i];
      }
      if (ACTION_FLAGS.has(key)) {
        if (Object.hasOwn(flags, key)) throw new Error(`请只指定一次 --${key}。`);
        if (value !== true) {
          if (!/^(true|false|1|0)$/i.test(value)) {
            throw new Error(`--${key} 仅接受 true、false、1 或 0。`);
          }
          value = /^(true|1)$/i.test(value);
        }
      }
      flags[key] = value;
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || "help", positionals: positionals.slice(1), flags };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, d.getFullYear()) - 1980;
  const dosDate = ((year & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  return { dosDate, dosTime };
}

function shouldExclude(name, extraExcludes) {
  if (DEFAULT_EXCLUDES.has(name)) return true;
  if (name === ".env" || name.startsWith(".env.")) return true;
  if (extraExcludes && extraExcludes.has(name)) return true;
  return false;
}

function collectFiles(rootDir, { extraExcludes = new Set(), skipAbsDir = null } = {}) {
  const files = [];
  const normSkip = skipAbsDir ? path.resolve(skipAbsDir).toLowerCase() : null;

  function walk(currentDir, relPrefix) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (shouldExclude(entry.name, extraExcludes)) continue;
      const absPath = path.join(currentDir, entry.name);
      if (normSkip && path.resolve(absPath).toLowerCase() === normSkip) continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        const stat = fs.statSync(absPath);
        files.push({ absPath, relPath, size: stat.size, mtime: stat.mtime });
      }
    }
  }

  walk(rootDir, "");
  return files;
}

export function createZipFromDir(sourceDir, outputZipPath, { extraExcludes = new Set(), skipAbsDir = null, prefixDir = "", reproducible = false } = {}) {
  const files = collectFiles(sourceDir, { extraExcludes, skipAbsDir });
  // Frozen games should not depend on host locale or staging timestamps.
  if (reproducible) files.sort((a, b) => a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let rawBytes = 0;

  for (const file of files) {
    const raw = fs.readFileSync(file.absPath);
    rawBytes += raw.length;
    const deflated = zlib.deflateRawSync(raw, { level: 6 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);
    const rel = prefixDir ? `${prefixDir}/${file.relPath}` : file.relPath;
    const nameBuf = Buffer.from(rel.replace(/\\/g, "/"), "utf8");
    const { dosDate, dosTime } = reproducible
      ? { dosDate: 0x21, dosTime: 0 } // 1980-01-01, the first representable ZIP date
      : toDosDateTime(file.mtime);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, body);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const zipBuf = Buffer.concat([...localParts, centralBuf, eocd]);
  fs.mkdirSync(path.dirname(outputZipPath), { recursive: true });
  fs.writeFileSync(outputZipPath, zipBuf);

  const sha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");
  return { zipPath: outputZipPath, fileCount: files.length, rawBytes, zipBytes: zipBuf.length, sha256 };
}

// ============================================================================
// Environment, Binary Resolution & Auto-Setup
// ============================================================================

function expandEnvPath(p) {
  if (!p) return null;
  let out = p;
  if (out.startsWith("~/")) out = path.join(os.homedir(), out.slice(2));
  out = out.replace(/%([^%]+)%/g, (_, key) => process.env[key] || "");
  return out;
}

function resolveBinary(binName, fallbackWin = null, fallbackUnix = null) {
  if (!binName || binName === "builtin-http") return null;
  const isWin = process.platform === "win32";
  const probe = spawnSync(isWin ? "where.exe" : "which", [binName], {
    encoding: "utf8",
    windowsHide: true
  });
  if (probe.status === 0 && probe.stdout) {
    const candidates = probe.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && fs.existsSync(s));
    if (isWin && candidates.length > 0) {
      const rank = (p) => {
        const ext = path.extname(p).toLowerCase();
        if (ext === ".exe") return 0;
        if (ext === ".cmd") return 1;
        if (ext === ".bat") return 2;
        if (ext === ".com") return 3;
        if (ext === ".ps1") return 4;
        return 5;
      };
      candidates.sort((a, b) => rank(a) - rank(b));
    }
    if (candidates[0]) return candidates[0];
  }
  const fallback = expandEnvPath(isWin ? fallbackWin : fallbackUnix);
  if (fallback && fs.existsSync(fallback)) return fallback;
  if (!isWin) {
    const localBin = path.join(os.homedir(), ".local", "bin", binName);
    if (fs.existsSync(localBin)) return localBin;
  }
  return null;
}

function checkCompanionSkill(skillName) {
  if (!skillName) return null;
  const candidates = [
    path.join(os.homedir(), ".agents", "skills", skillName, "SKILL.md"),
    path.join(os.homedir(), ".claude", "skills", skillName, "SKILL.md"),
    path.join(process.cwd(), ".agents", "skills", skillName, "SKILL.md")
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function runCommandSafe(binPath, args, { cwd = process.cwd(), timeoutMs = 120000 } = {}) {
  const isWin = process.platform === "win32";
  const ext = path.extname(binPath).toLowerCase();
  const useShell = isWin && (ext === ".cmd" || ext === ".bat");
  const res = spawnSync(binPath, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    shell: useShell
  });
  return {
    exitCode: typeof res.status === "number" ? res.status : -1,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error ? res.error.message : null
  };
}

function runOfficialInstaller(cmdString) {
  const isWin = process.platform === "win32";
  if (isWin) {
    const res = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmdString], {
      encoding: "utf8",
      timeout: 300000,
      windowsHide: true
    });
    return {
      exitCode: typeof res.status === "number" ? res.status : -1,
      stdout: (res.stdout || "").trim(),
      stderr: (res.stderr || "").trim(),
      error: res.error ? res.error.message : null
    };
  }
  const res = spawnSync("bash", ["-lc", cmdString], {
    encoding: "utf8",
    timeout: 300000
  });
  return {
    exitCode: typeof res.status === "number" ? res.status : -1,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error ? res.error.message : null
  };
}

function openFileInBrowser(targetPath) {
  const isWin = process.platform === "win32";
  if (isWin) {
    spawn("cmd.exe", ["/c", "start", "", targetPath], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [targetPath], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [targetPath], { detached: true, stdio: "ignore" }).unref();
  }
}

function selectPlatforms(registry, flags) {
  const byId = new Map(registry.platforms.map((p) => [p.id, p]));
  const selectedIds = [];
  if (flags.preset) {
    const preset = registry.presets[flags.preset];
    if (!preset) {
      throw new Error(`未知预设 "${flags.preset}"。可用预设：${Object.keys(registry.presets).join(", ")}`);
    }
    selectedIds.push(...preset.platforms);
  }
  if (flags.platforms) {
    const list = String(flags.platforms).split(",").map((s) => s.trim()).filter(Boolean);
    for (const id of list) {
      if (!byId.has(id)) {
        throw new Error(`未知平台 ID "${id}"。可用平台 ID：${registry.platforms.map((p) => p.id).join(", ")}`);
      }
      if (!selectedIds.includes(id)) selectedIds.push(id);
    }
  }
  return selectedIds.length === 0 ? registry.platforms : selectedIds.map((id) => byId.get(id));
}

export function loadProjectConfig(projectDir, explicitConfigPath) {
  const candidate = explicitConfigPath
    ? path.resolve(explicitConfigPath)
    : path.join(projectDir, "publish.config.json");
  if (!fs.existsSync(candidate)) {
    return { configPath: null, data: {} };
  }
  const raw = fs.readFileSync(candidate, "utf8").replace(/^\uFEFF/, "");
  return { configPath: candidate, data: JSON.parse(raw) };
}

// ============================================================================
// Project Inspection
// ============================================================================

export function findWebEntry(effectiveRoot) {
  return ["index.html", "dist/index.html"].find((file) =>
    fs.statSync(path.join(effectiveRoot, file), { throwIfNoEntry: false })?.isFile()
  ) || null;
}

export function inspectProject(projectDir, config = {}) {
  const absDir = path.resolve(projectDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`项目目录不存在或不是目录：${absDir}`);
  }

  const effectiveRoot = config.entryDir ? path.resolve(absDir, config.entryDir) : absDir;
  if (!fs.existsSync(effectiveRoot) || !fs.statSync(effectiveRoot).isDirectory()) {
    throw new Error(`配置的 entryDir 不存在：${effectiveRoot}`);
  }

  const rootEntries = fs.readdirSync(effectiveRoot);
  const rootSet = new Set(rootEntries);

  let detectedKind = "unknown";
  let entryFile = null;
  const webEntry = findWebEntry(effectiveRoot);

  const rbxlFile = rootEntries.find((f) => f.endsWith(".rbxl") || f.endsWith(".rbxlx"));
  const apkFile = rootEntries.find((f) => f.endsWith(".apk"));
  const layaFile = rootEntries.find((f) => f.endsWith(".laya"));

  if (fs.existsSync(path.join(absDir, ".dycard", "project.json"))) {
    detectedKind = "douyin-interest-card";
    entryFile = ".dycard/project.json";
  } else if (rootSet.has("game.js") && rootSet.has("game.json") && rootSet.has("project.config.json")) {
    detectedKind = "douyin-xiaozhan-standard";
    entryFile = "game.js";
  } else if (rbxlFile) {
    detectedKind = "roblox-place";
    entryFile = rbxlFile;
  } else if (apkFile) {
    detectedKind = "meta-apk";
    entryFile = apkFile;
  } else if (rootSet.has("project.godot")) {
    detectedKind = "godot";
    entryFile = "project.godot";
  } else if (layaFile) {
    detectedKind = "laya";
    entryFile = layaFile;
  } else if (fs.existsSync(path.join(effectiveRoot, "ProjectSettings", "ProjectVersion.txt"))) {
    detectedKind = "unity";
    entryFile = "ProjectSettings/ProjectVersion.txt";
  } else if (webEntry) {
    detectedKind = "h5-web";
    entryFile = webEntry;
  }

  const extraExcludes = new Set(Array.isArray(config.exclude) ? config.exclude : []);
  const files = collectFiles(effectiveRoot, { extraExcludes });
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);

  const externalUrls = new Set();
  let hasYtGameSdk = false;
  let hasDySdk = false;
  let hasCrazyGamesSdk = false;
  let hasTelegramSdk = false;
  let hasFeedDetailSplit = false;
  let coverCandidate = null;
  let hasWebpCover = false;
  let webpAssetCount = 0;
  let indexHtmlBytes = 0;
  let inferredTitle = null;
  let inferredSummary = null;

  // Detect OpenGame template structure (DESIGN.md / game.json / cover.webp / sdk.js / heroes|skins|themes)
  const hasDesignMd = rootSet.has("DESIGN.md");
  const hasGameJson = rootSet.has("game.json");
  const hasSdkJs = rootSet.has("sdk.js");
  const hasOpenGameDirs = rootSet.has("heroes") || rootSet.has("skins") || rootSet.has("themes");
  const isOpenGame =
    detectedKind === "h5-web" &&
    ((hasDesignMd && (hasGameJson || hasSdkJs || rootSet.has("cover.webp") || hasOpenGameDirs)) ||
      (hasGameJson && (hasSdkJs || rootSet.has("cover.webp") || hasOpenGameDirs)));

  if (hasGameJson) {
    try {
      const gj = JSON.parse(fs.readFileSync(path.join(effectiveRoot, "game.json"), "utf8").replace(/^\uFEFF/, ""));
      if (typeof gj.title === "string" && gj.title.trim()) inferredTitle = gj.title.trim();
      else if (typeof gj.name === "string" && gj.name.trim()) inferredTitle = gj.name.trim();
      if (typeof gj.description === "string" && gj.description.trim()) inferredSummary = gj.description.trim();
      else if (typeof gj.summary === "string" && gj.summary.trim()) inferredSummary = gj.summary.trim();
    } catch { /* ignore malformed game.json */ }
  }

  if (hasDesignMd && (!inferredTitle || !inferredSummary)) {
    try {
      const md = fs.readFileSync(path.join(effectiveRoot, "DESIGN.md"), "utf8").replace(/^\uFEFF/, "");
      const mdLines = md.split(/\r?\n/).map((l) => l.trim());
      if (!inferredTitle) {
        const h1 = mdLines.find((l) => l.startsWith("# "));
        if (h1) inferredTitle = h1.replace(/^#\s+/, "").trim();
      }
      if (!inferredSummary) {
        const para = mdLines.find((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith(">") && !l.startsWith("-") && !l.startsWith("|"));
        if (para) inferredSummary = para.slice(0, 160);
      }
    } catch { /* ignore unreadable DESIGN.md */ }
  }

  for (const f of files) {
    const lower = f.relPath.toLowerCase();
    if (lower === "index.html" || lower === "dist/index.html") {
      indexHtmlBytes = f.size;
    }
    if (lower.endsWith(".webp")) {
      webpAssetCount += 1;
      if (lower === "cover.webp") hasWebpCover = true;
    }
    if (!coverCandidate && (lower === "cover.png" || lower === "cover.jpg" || lower === "cover.jpeg" || lower === "icon.png")) {
      coverCandidate = f.relPath;
    }
    if (lower.includes("scenes/feed.js") || lower.includes("scenes/detail.js")) {
      hasFeedDetailSplit = true;
    }
    if (
      (lower.endsWith(".html") || lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".css")) &&
      f.size <= 2 * 1024 * 1024
    ) {
      const content = fs.readFileSync(f.absPath, "utf8");
      if (!inferredTitle && (lower === "index.html" || lower === "dist/index.html")) {
        const titleMatch = content.match(/<title[^>]*>([^<]+)<\/title>/i);
        if (titleMatch && titleMatch[1].trim()) inferredTitle = titleMatch[1].trim();
      }
      const matches = content.match(/https?:\/\/[^\s"'`<>)]+/g);
      if (matches) {
        for (const m of matches.slice(0, 30)) {
          if (!m.startsWith("http://www.w3.org/") && !m.startsWith("https://www.w3.org/")) {
            externalUrls.add(m);
          }
        }
      }
      if (/\bytgame\b/.test(content) || /firstFrameReady/.test(content)) hasYtGameSdk = true;
      if (/\bdy\.deferFeedReady\b|\bdy\.onLifecycleChange\b/.test(content)) hasDySdk = true;
      if (/CrazyGames|crazygames-sdk/i.test(content)) hasCrazyGamesSdk = true;
      if (/telegram-web-app\.js|Telegram\.WebApp/i.test(content)) hasTelegramSdk = true;
    }
  }

  if (!coverCandidate && hasWebpCover) {
    coverCandidate = "cover.webp";
  }

  const registry = loadRegistry();
  const compatiblePlatforms = registry.platforms
    .filter((p) => p.acceptedProjectKinds.includes(detectedKind))
    .map((p) => ({ id: p.id, name: p.name, tier: p.tier }));

  const warnings = [];
  if (externalUrls.size > 0) {
    warnings.push(`检测到 ${externalUrls.size} 个外部 URL 引用，YouTube Playables / 抖音 / 小红书等平台通常要求资源完全离线化。`);
  }
  if (hasWebpCover && coverCandidate === "cover.webp" && !config.cover) {
    warnings.push("检测到 OpenGame 默认封面 cover.webp；抖音小站、TapTap、Bilibili Toy 上传封面通常要求 PNG/JPG，建议另存一份 cover.png。");
  } else if (!coverCandidate && !config.cover) {
    warnings.push("未检测到默认封面图（cover.png / cover.jpg）且配置中未指定 cover。");
  }
  if (detectedKind === "h5-web" && entryFile === "dist/index.html") {
    warnings.push("检测到 index.html 位于 dist/ 子目录，打包时会自动以 dist/ 为根；建议在 publish.config.json 中显式设置 entryDir=\"dist\"。");
  }
  if (indexHtmlBytes > 1024 * 1024) {
    warnings.push(`入口 index.html 体积 ${(indexHtmlBytes / (1024 * 1024)).toFixed(2)} MB，超过 Bilibili Toy 的 1 MB 限制。`);
  }

  if (detectedKind === "unknown") {
    warnings.push("当前目录未直接识别出标准入口，请检查是否选择了包含多个子项目的父目录（可运行 `scan <目录>` 自动发现子工程）。");
  }

  const discoveredSubprojects = detectedKind === "unknown"
    ? scanDirectoryForProjects(absDir, { maxDepth: 2, includeSelf: false })
    : [];

  return {
    projectDir: absDir,
    effectiveRoot,
    webRoot: detectedKind === "h5-web" ? path.dirname(path.join(effectiveRoot, entryFile)) : null,
    detectedKind,
    isOpenGame,
    entryFile,
    inferredTitle,
    inferredSummary,
    fileCount: files.length,
    totalBytes,
    totalSizeMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    indexHtmlBytes,
    coverCandidate,
    signals: {
      isOpenGame,
      hasDesignMd,
      hasGameJson,
      hasWebpCover,
      webpAssetCount,
      hasYtGameSdk,
      hasDySdk,
      hasCrazyGamesSdk,
      hasTelegramSdk,
      hasFeedDetailSplit,
      externalUrlCount: externalUrls.size,
      externalUrlSamples: Array.from(externalUrls).slice(0, 8)
    },
    compatiblePlatforms,
    discoveredSubprojects,
    warnings
  };
}

function quickDetectDirKind(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return null;
  }
  const set = new Set(entries);
  if (fs.existsSync(path.join(dirPath, ".dycard", "project.json"))) {
    return { detectedKind: "douyin-interest-card", entryFile: ".dycard/project.json" };
  }
  if (set.has("game.js") && set.has("game.json") && set.has("project.config.json")) {
    return { detectedKind: "douyin-xiaozhan-standard", entryFile: "game.js" };
  }
  const rbxl = entries.find((f) => f.endsWith(".rbxl") || f.endsWith(".rbxlx"));
  if (rbxl) return { detectedKind: "roblox-place", entryFile: rbxl };
  const apk = entries.find((f) => f.endsWith(".apk"));
  if (apk) return { detectedKind: "meta-apk", entryFile: apk };
  if (set.has("project.godot")) return { detectedKind: "godot", entryFile: "project.godot" };
  const laya = entries.find((f) => f.endsWith(".laya"));
  if (laya) return { detectedKind: "laya", entryFile: laya };
  if (fs.existsSync(path.join(dirPath, "ProjectSettings", "ProjectVersion.txt"))) {
    return { detectedKind: "unity", entryFile: "ProjectSettings/ProjectVersion.txt" };
  }
  if (set.has("index.html")) return { detectedKind: "h5-web", entryFile: "index.html" };
  return null;
}

function scanDirectoryForProjects(rootDir, { maxDepth = 2, includeSelf = true } = {}) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    throw new Error(`扫描目录不存在或不是目录：${absRoot}`);
  }
  const skipDirs = new Set([
    ...DEFAULT_EXCLUDES,
    "runs",
    "dist",
    "build",
    "assets",
    "assets-src",
    "share",
    ".agents",
    ".claude",
    ".cursor",
    ".trae",
    ".workbuddy",
    ".github",
    "docs"
  ]);
  const registry = loadRegistry();
  const found = [];

  function walk(dir, depth) {
    if (includeSelf || depth > 0) {
      const detected = quickDetectDirKind(dir);
      if (detected) {
        const files = collectFiles(dir);
        const totalBytes = files.reduce((s, f) => s + f.size, 0);
        const compatible = registry.platforms
          .filter((p) => p.acceptedProjectKinds.includes(detected.detectedKind))
          .map((p) => p.id);
        found.push({
          projectDir: dir,
          relativePath: path.relative(absRoot, dir) || ".",
          detectedKind: detected.detectedKind,
          entryFile: detected.entryFile,
          fileCount: files.length,
          totalSizeMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
          compatibleCount: compatible.length,
          compatiblePlatforms: compatible
        });
        return; // Don't recurse inside an already-detected project
      }
    }
    if (depth >= maxDepth) return;
    let subEntries;
    try {
      subEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    subEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of subEntries) {
      if (!ent.isDirectory()) continue;
      if (skipDirs.has(ent.name) || ent.name.startsWith(".")) continue;
      walk(path.join(dir, ent.name), depth + 1);
    }
  }

  walk(absRoot, 0);
  return found;
}

// ============================================================================
// Doctor & Auto-Setup
// ============================================================================

function probePlatformAuth(platform, binPath, cache) {
  if (platform.id === "roblox-build") {
    const ok = Boolean(process.env.ROBLOX_API_KEY && String(process.env.ROBLOX_API_KEY).trim());
    return { status: ok ? "api_key_set" : "missing_env", loggedIn: ok, detail: ok ? "ROBLOX_API_KEY 已设置" : "未设置 ROBLOX_API_KEY" };
  }
  if (platform.id === "meta-horizon") {
    const ok = Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET);
    return { status: ok ? "env_set" : "missing_env", loggedIn: ok, detail: ok ? "META_APP_ID/SECRET 已设置" : "未设置 META_APP_ID / META_APP_SECRET" };
  }
  if (!binPath || binPath === "builtin-http") {
    return { status: "no_cli", loggedIn: null, detail: "未安装 CLI" };
  }

  if (platform.id === "bilibili-toy") {
    const res = runCommandSafe(binPath, ["whoami", "--json"], { timeoutMs: 15000 });
    if (res.exitCode === 0) {
      try {
        const d = JSON.parse(res.stdout);
        return { status: "logged_in", loggedIn: true, account: `${d.name || "unknown"} (uid:${d.uid || "?"})` };
      } catch {
        return { status: "logged_in", loggedIn: true, account: "已登录" };
      }
    }
    return { status: "not_logged_in", loggedIn: false, detail: "未登录（运行 `toy login`）" };
  }

  if (platform.id === "taptap-maker" || platform.id === "taptap-play") {
    if (!cache.taptapAuth) {
      const res = runCommandSafe(binPath, ["overview", "--json"], { timeoutMs: 20000 });
      if (res.exitCode === 0) {
        try {
          const d = JSON.parse(res.stdout);
          const authed = Boolean(d?.data?.authentication?.authenticated);
          const dev = d?.data?.selectedDeveloper;
          cache.taptapAuth = authed
            ? { status: "logged_in", loggedIn: true, account: dev ? `${dev.name} (dev:${dev.id})` : "已登录" }
            : { status: "not_logged_in", loggedIn: false, detail: "未登录（运行 `taptap-cli auth login --no-wait --json` 获取授权链接）" };
        } catch {
          cache.taptapAuth = { status: "unknown", loggedIn: null, detail: "无法解析 taptap-cli overview 输出" };
        }
      } else {
        cache.taptapAuth = { status: "not_logged_in", loggedIn: false, detail: "未登录或接口异常（运行 `taptap-cli auth login --no-wait --json` 获取授权链接）" };
      }
    }
    return cache.taptapAuth;
  }

  if (platform.id === "douyin-xiaozhan") {
    const res = runCommandSafe(binPath, ["auth", "status", "--require-access", "--json"], { timeoutMs: 20000 });
    try {
      const d = JSON.parse(res.stdout);
      if (res.exitCode === 0 && d.logged_in) {
        return {
          status: d.access_granted ? "logged_in" : "needs_invite",
          loggedIn: true,
          accessGranted: Boolean(d.access_granted),
          expireTime: d.expire_time || null,
          account: d.access_granted ? "已授权且已开通资格" : "已登录但待开通资格"
        };
      }
      return { status: "not_logged_in", loggedIn: false, detail: d.error || "未登录（运行 `douyin-interact-bridge-cli login --json`）" };
    } catch {
      return { status: res.exitCode === 4 ? "not_logged_in" : "unknown", loggedIn: false, detail: res.stdout || res.stderr || "未登录" };
    }
  }

  if (platform.id === "douyin-interest-card") {
    const res = runCommandSafe(binPath, ["list", "--json"], { timeoutMs: 20000 });
    if (res.exitCode === 0) {
      return { status: "logged_in", loggedIn: true, account: "已登录创作者中心" };
    }
    const text = `${res.stdout}\n${res.stderr}`;
    if (/CARD_AUTH_EXPIRED|未登录|auth/i.test(text)) {
      return { status: "not_logged_in", loggedIn: false, detail: "未登录（运行 `interest-card-cli login --platform creator --json`）" };
    }
    return { status: "unknown", loggedIn: null, detail: text.slice(0, 140) || "状态未知" };
  }

  if (platform.id === "itch-io") {
    const hasEnv = Boolean(process.env.BUTLER_API_KEY && String(process.env.BUTLER_API_KEY).trim());
    const credPaths = [
      path.join(os.homedir(), ".config", "itch", "butler_creds"),
      process.env.APPDATA ? path.join(process.env.APPDATA, "itch", "butler_creds") : null
    ].filter(Boolean);
    const hasCredFile = credPaths.some((p) => fs.existsSync(p));
    if (hasEnv || hasCredFile) {
      return { status: "logged_in", loggedIn: true, account: hasEnv ? "BUTLER_API_KEY 已设置" : "已存在 butler 登录凭证" };
    }
    return { status: "not_logged_in", loggedIn: false, detail: "未登录（运行 `butler login` 或设置 BUTLER_API_KEY）" };
  }

  return { status: "web_portal", loggedIn: null, detail: "网页后台登录" };
}

function runDoctor(registry, platforms, { checkAuth = false } = {}) {
  const authCache = {};
  const results = platforms.map((p) => {
    const primaryBin = p.cli?.primary
      ? resolveBinary(p.cli.primary, p.cli.windowsFallbackPath, p.cli.unixFallbackPath)
      : null;
    const uploadBin = p.cli?.uploadBin && p.cli.uploadBin !== "builtin-http"
      ? resolveBinary(p.cli.uploadBin, p.cli.windowsFallbackPath, p.cli.unixFallbackPath)
      : (p.cli?.uploadBin === "builtin-http" ? "builtin-http" : null);

    const envStatus = {};
    const missingEnv = [];
    for (const key of p.requiredEnv || []) {
      const present = Boolean(process.env[key] && String(process.env[key]).trim().length > 0);
      envStatus[key] = present ? "set" : "missing";
      if (!present) missingEnv.push(key);
    }

    const companionSkillPath = checkCompanionSkill(p.companionSkill);

    let readiness = "ready";
    const missing = [];
    if (p.tier === "A") {
      if (p.cli?.uploadBin && p.cli.uploadBin !== "builtin-http" && !uploadBin) {
        readiness = "needs_cli";
        missing.push(`缺少 CLI: ${p.cli.uploadBin}`);
      }
      if (missingEnv.length > 0) {
        readiness = readiness === "ready" ? "needs_env" : readiness;
        missing.push(`缺少环境变量: ${missingEnv.join(", ")}`);
      }
    } else if (p.tier === "B") {
      readiness = "pack_ready";
    } else {
      readiness = "handoff_ready";
    }

    let auth = null;
    if (checkAuth) {
      if (p.tier === "A") {
        auth = probePlatformAuth(p, uploadBin || primaryBin, authCache);
        if (readiness === "ready" && auth.loggedIn === false) {
          readiness = "needs_auth";
          missing.push(auth.detail || "未登录");
        }
      } else {
        auth = { status: "web_portal", loggedIn: null, detail: `网页端登录：${p.portalUrl}` };
      }
    }

    return {
      id: p.id,
      name: p.name,
      tier: p.tier,
      tierLabel: p.tierLabel,
      readiness,
      auth,
      autoInstallSupported: Boolean(p.cli?.autoInstallSupported),
      primaryCli: p.cli?.primary ? { name: p.cli.primary, resolvedPath: primaryBin } : null,
      uploadCli: p.cli?.uploadBin ? { name: p.cli.uploadBin, resolvedPath: uploadBin } : null,
      companionSkill: p.companionSkill ? { name: p.companionSkill, path: companionSkillPath, installed: Boolean(companionSkillPath) } : null,
      skillsSyncCommand: p.skillsSyncCommand || null,
      envStatus,
      missing,
      authCommand: p.cli?.authCommand || null,
      installHint:
        (process.platform === "win32" ? p.cli?.installHintWindows : p.cli?.installHintUnix) ||
        p.cli?.installHint ||
        null
    };
  });

  return {
    nodeVersion: process.version,
    os: `${process.platform}-${process.arch}`,
    authChecked: checkAuth,
    checkedAt: new Date().toISOString(),
    platforms: results
  };
}

function runLoginHelper(registry, platforms, { dryRun = false } = {}) {
  const doctor = runDoctor(registry, platforms, { checkAuth: true });
  const seenBin = new Set();
  const actions = [];

  for (const item of doctor.platforms) {
    if (item.tier !== "A") {
      actions.push({ platformId: item.id, name: item.name, status: "web_portal", portalUrl: registry.platforms.find((x) => x.id === item.id)?.portalUrl });
      continue;
    }
    if (item.auth?.loggedIn === true) {
      actions.push({ platformId: item.id, name: item.name, status: "already_logged_in", account: item.auth.account || "已登录" });
      continue;
    }
    if (item.readiness === "needs_cli") {
      actions.push({ platformId: item.id, name: item.name, status: "needs_cli", installHint: item.installHint });
      continue;
    }
    if (item.id === "roblox-build" || item.id === "meta-horizon") {
      actions.push({ platformId: item.id, name: item.name, status: "needs_env", authCommand: item.authCommand });
      continue;
    }

    const binPath = item.uploadCli?.resolvedPath || item.primaryCli?.resolvedPath;
    if (!binPath) {
      actions.push({ platformId: item.id, name: item.name, status: "needs_cli", installHint: item.installHint });
      continue;
    }
    if (seenBin.has(binPath)) {
      actions.push({ platformId: item.id, name: item.name, status: "shared_auth_handled" });
      continue;
    }
    seenBin.add(binPath);

    let loginArgs = [];
    if (item.id === "bilibili-toy") loginArgs = ["login"];
    else if (item.id === "taptap-maker" || item.id === "taptap-play") loginArgs = ["auth", "login", "--no-wait", "--json"];
    else if (item.id === "douyin-xiaozhan") loginArgs = ["login", "--json"];
    else if (item.id === "douyin-interest-card") loginArgs = ["login", "--platform", "creator", "--json"];
    else if (item.id === "itch-io") loginArgs = ["login"];

    if (dryRun) {
      actions.push({ platformId: item.id, name: item.name, status: "planned_login", command: `${item.uploadCli?.name || binPath} ${loginArgs.join(" ")}` });
    } else {
      const res = runCommandSafe(binPath, loginArgs, { timeoutMs: 30000 });
      if (item.id === "taptap-maker" || item.id === "taptap-play") {
        let data = null;
        try { data = JSON.parse(res.stdout)?.data || null; } catch { /* ignore */ }
        if (res.exitCode === 0 && data?.verification_url) {
          const resumeArgs = [
            "auth", "login",
            "--device-code", data.device_code,
            "--expires-at-unix", String(data.expires_at),
            "--interval-seconds", String(data.interval || 1)
          ];
          actions.push({
            platformId: item.id,
            name: item.name,
            status: "authorization_link_ready",
            verificationUrl: data.verification_url,
            nextCommand: `${item.uploadCli?.name || "taptap-cli"} ${resumeArgs.join(" ")}`,
            expiresIn: data.expires_in || null
          });
        } else {
          actions.push({
            platformId: item.id,
            name: item.name,
            status: "failed",
            exitCode: res.exitCode,
            stdout: res.stdout,
            stderr: res.stderr
          });
        }
        continue;
      }
      actions.push({
        platformId: item.id,
        name: item.name,
        status: (res.exitCode === 0 || res.exitCode === 7) ? "auth_initiated" : "failed",
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr
      });
    }
  }

  return { ok: actions.every((a) => a.status !== "failed"), dryRun, actions };
}

function appendPublishHistory(outDir, report, config) {
  const historyPath = path.join(outDir, "publish-history.json");
  let history = { schemaVersion: "1.0.0", entries: [] };
  if (fs.existsSync(historyPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(historyPath, "utf8").replace(/^\uFEFF/, ""));
      if (parsed && Array.isArray(parsed.entries)) history = parsed;
    } catch { /* reset corrupted history */ }
  }

  const platformsSummary = report.results.map((r) => {
    let previewUrl = null;
    if (r.platformId === "bilibili-toy" && r.commandResult?.stdout) {
      try { previewUrl = JSON.parse(r.commandResult.stdout).preview_url || null; } catch { /* ignore */ }
    }
    return {
      platformId: r.platformId,
      name: r.name,
      tier: r.tier,
      status: r.status,
      previewUrl,
      zipPath: r.artifact?.zipPath || null,
      zipSha256: r.artifact?.sha256 || null,
      ...(r.releaseId && { releaseId: r.releaseId, outcome: r.outcome, checksDigest: r.checksDigest,
        payloadTreeSha256: r.payloadTreeSha256, environment: r.environment, receipt: r.receipt }),
      nextAction: r.nextAction || r.reason || null
    };
  });

  history.entries.push({
    timestamp: report.generatedAt,
    mode: report.mode,
    execute: report.execute,
    confirmSubmit: report.confirmSubmit,
    ...(report.releaseId && { releaseId: report.releaseId, scopeDigest: report.scopeDigest }),
    projectDir: report.inspection.projectDir,
    title: config.title || report.inspection.inferredTitle || path.basename(report.inspection.projectDir),
    version: config.version || "1.0.0",
    summary: report.summary,
    platforms: platformsSummary
  });
  if (history.entries.length > 50) {
    history.entries = history.entries.slice(-50);
  }
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2), "utf8");
  return historyPath;
}

function readPublishStatus(targetDir, { live = false } = {}) {
  const abs = path.resolve(targetDir);
  const candidates = [
    path.join(abs, "publish-history.json"),
    path.join(abs, "dist-publish", "publish-history.json"),
    path.join(abs, "publish-report.json"),
    path.join(abs, "dist-publish", "publish-report.json")
  ];
  const foundPath = candidates.find((c) => fs.existsSync(c)) || null;
  let latest = null;
  let totalRuns = 0;

  if (foundPath) {
    const raw = JSON.parse(fs.readFileSync(foundPath, "utf8").replace(/^\uFEFF/, ""));
    if (Array.isArray(raw.entries)) {
      totalRuns = raw.entries.length;
      latest = raw.entries[raw.entries.length - 1] || null;
    } else if (raw.results) {
      totalRuns = 1;
      latest = {
        timestamp: raw.generatedAt,
        mode: raw.mode,
        execute: raw.execute,
        confirmSubmit: raw.confirmSubmit,
        projectDir: raw.inspection?.projectDir || abs,
        title: path.basename(raw.inspection?.projectDir || abs),
        summary: raw.summary,
        platforms: raw.results.map((r) => ({
          platformId: r.platformId,
          name: r.name,
          tier: r.tier,
          status: r.status,
          zipPath: r.artifact?.zipPath || null,
          nextAction: r.nextAction || r.reason || null
        }))
      };
    }
  }

  let liveChecks = null;
  if (live) {
    const registry = loadRegistry();
    liveChecks = runDoctor(registry, registry.platforms.filter((p) => p.tier === "A"), { checkAuth: true }).platforms.map((p) => ({
      platformId: p.id,
      readiness: p.readiness,
      auth: p.auth
    }));
  }

  return {
    ok: true,
    sourcePath: foundPath,
    totalRuns,
    latest,
    liveChecks
  };
}

function runCompanionSkillSync(platformDef) {
  const cmd = String(platformDef?.skillsSyncCommand || "").trim();
  if (!cmd) return null;
  const binPath = resolveBinary(
    platformDef.cli?.uploadBin || platformDef.cli?.primary,
    platformDef.cli?.windowsFallbackPath,
    platformDef.cli?.unixFallbackPath
  );
  if (!binPath) return { status: "skill_sync_failed", syncCmd: cmd, error: "找不到 CLI 可执行文件" };
  const parts = cmd.split(/\s+/);
  const res = runCommandSafe(binPath, parts.slice(1), { timeoutMs: 300000 });
  return { status: res.exitCode === 0 ? "skills_synced" : "skill_sync_failed", syncCmd: cmd, result: res };
}

function runSetup(registry, platforms, { executeYes }) {
  const before = runDoctor(registry, platforms);
  const seenInstallCmds = new Set();
  const seenSkillSyncCmds = new Set();
  const actions = [];
  const getPlatformDef = (id) => platforms.find((p) => p.id === id) || registry.platforms.find((p) => p.id === id);

  for (const item of before.platforms) {
    const platformDef = getPlatformDef(item.id);

    if (item.readiness !== "needs_cli") {
      if (item.companionSkill && !item.companionSkill.installed && platformDef?.skillsSyncCommand) {
        const syncCmd = String(platformDef.skillsSyncCommand).trim();
        if (!executeYes) {
          actions.push({
            platformId: item.id,
            name: item.name,
            status: "planned_skill_sync",
            installCmd: item.installHint,
            syncCmd,
            authCommand: item.authCommand
          });
          continue;
        }
        if (seenSkillSyncCmds.has(syncCmd)) {
          actions.push({
            platformId: item.id,
            name: item.name,
            status: "shared_with_previous_sync",
            syncCmd
          });
          continue;
        }
        seenSkillSyncCmds.add(syncCmd);
        const sync = runCompanionSkillSync(platformDef);
        actions.push({
          platformId: item.id,
          name: item.name,
          status: sync?.status || "skill_sync_failed",
          installCmd: item.installHint,
          syncCmd,
          authCommand: item.authCommand,
          ...(sync?.result ? { result: sync.result } : {})
        });
        continue;
      }
      actions.push({
        platformId: item.id,
        name: item.name,
        status: item.readiness === "ready" ? "already_installed" : item.readiness,
        installCmd: item.installHint,
        authCommand: item.authCommand
      });
      continue;
    }

    if (!item.autoInstallSupported || !item.installHint) {
      actions.push({
        platformId: item.id,
        name: item.name,
        status: "manual_install_required",
        installCmd: item.installHint
      });
      continue;
    }

    if (seenInstallCmds.has(item.installHint)) {
      actions.push({
        platformId: item.id,
        name: item.name,
        status: executeYes ? "shared_with_previous_installer" : "planned_shared",
        installCmd: item.installHint
      });
      continue;
    }
    seenInstallCmds.add(item.installHint);

    if (!executeYes) {
      actions.push({
        platformId: item.id,
        name: item.name,
        status: "planned_install",
        installCmd: item.installHint,
        syncCmd: platformDef?.skillsSyncCommand || null,
        authCommand: item.authCommand
      });
    } else {
      const res = runOfficialInstaller(item.installHint);
      const action = {
        platformId: item.id,
        name: item.name,
        status: res.exitCode === 0 ? "installed" : "install_failed",
        installCmd: item.installHint,
        authCommand: item.authCommand,
        result: res
      };
      if (res.exitCode === 0 && item.companionSkill && platformDef?.skillsSyncCommand) {
        const syncCmd = String(platformDef.skillsSyncCommand).trim();
        if (!seenSkillSyncCmds.has(syncCmd)) {
          seenSkillSyncCmds.add(syncCmd);
          action.skillsSync = runCompanionSkillSync(platformDef);
        }
      }
      actions.push(action);
    }
  }

  const after = executeYes ? runDoctor(registry, platforms) : before;
  return {
    ok: actions.every((a) => a.status !== "install_failed" && a.status !== "skill_sync_failed" && a.skillsSync?.status !== "skill_sync_failed"),
    executed: executeYes,
    actions,
    doctorAfter: after
  };
}

// ============================================================================
// Roblox Open Cloud Real Uploader
// ============================================================================

function uploadRobloxPlace({ universeId, placeId, placeFilePath, versionType, apiKey }) {
  return new Promise((resolve) => {
    const body = fs.readFileSync(placeFilePath);
    const reqPath = `/universes/v1/${encodeURIComponent(universeId)}/places/${encodeURIComponent(placeId)}/versions?versionType=${encodeURIComponent(versionType)}`;
    const req = https.request(
      {
        hostname: "apis.roblox.com",
        port: 443,
        path: reqPath,
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "Content-Type": "application/octet-stream",
          "Content-Length": body.length
        },
        timeout: 60000
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch { /* ignore */ }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            statusCode: res.statusCode,
            body: json || text
          });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Roblox Open Cloud 请求超时（60s）")));
    req.on("error", (err) => resolve({ ok: false, statusCode: 0, error: err.message }));
    req.write(body);
    req.end();
  });
}

// ============================================================================
// Checklist & Interactive One-Click Launchpad HTML Generator
// ============================================================================

function writeUploadChecklist(platform, outDir, inspection, config, zipInfo, warnings) {
  const title = config.title || inspection.inferredTitle || path.basename(inspection.projectDir);
  const summary = config.summary || inspection.inferredSummary || "（待补充游戏简介）";
  const lines = [
    `# ${platform.name} 发布核对清单`,
    "",
    `- **平台 ID**：\`${platform.id}\`（Tier ${platform.tier}：${platform.tierLabel}）`,
    `- **官方后台**：${platform.portalUrl}`,
    `- **作品标题**：${title}`,
    `- **作品简介**：${summary}`,
    `- **构建版本**：${config.version || "1.0.0"}`,
    `- **构建产物**：\`${zipInfo ? path.basename(zipInfo.zipPath) : "无"}\``,
    zipInfo ? `- **包体大小**：${(zipInfo.zipBytes / (1024 * 1024)).toFixed(2)} MB（${zipInfo.fileCount} 个文件${platform.maxBundleSizeMB ? `，建议上限 ${platform.maxBundleSizeMB} MB` : ""}）` : "",
    zipInfo ? `- **SHA-256**：\`${zipInfo.sha256}\`` : "",
    "",
    "## 自动体检告警",
    ...(warnings.length > 0 ? warnings.map((w) => `- [!] ${w}`) : ["- 无阻塞告警"]),
    "",
    "## 发布步骤",
    ...(platform.id === "233-leyuan" ? [
      "1. 安装官方 233 CLI（Windows：[install.ps1](https://wstatic-01-ali.233leyuan.com/common/skills/creator/releases/0.2.40/install.ps1)；macOS/Linux：[install.sh](https://wstatic-01-ali.233leyuan.com/common/skills/creator/releases/0.2.40/install.sh)），阅读安装后的 `.233-agent/233-skill.md`。",
      "2. 在游戏项目根目录运行 `233 check`，按官方说明运行 `233 auth`。",
      "3. 运行 `233 bundle-check <ZIP 路径>` 检查生成的 ZIP。如需重打包，使用 `233 bundle-pack <构建目录> <ZIP 路径>`。",
      "4. 按 233 Skill 完成兼容性复核和预览，准备 `publish.json`、图标、截图、宣传图、视频及封面。更新作品时先用 `233 game/list` 和 `233 game/bind <code>` 绑定。",
      "5. 用户确认具体提交内容后，运行 `233 publish <ZIP 路径> --compatibility-reviewed` 保存作品版本。",
      "6. 核对作品编号和版本，用户单独确认提审后运行 `233 game/arraign <gameCode> <gameVersion>`。"
    ] : [
      platform.id === "youtube-playables" ? "- 上传前，用 [YouTube Playables SDK Test Suite](https://developers.google.com/youtube/gaming/playables/test_suite) 验证加载、首帧和交互就绪。" : "",
      `1. 打开 ${platform.portalUrl} 并登录创作者账号。`,
      zipInfo ? `2. 上传本目录下的 \`${path.basename(zipInfo.zipPath)}\`。` : "2. 按平台要求导入项目源码与素材。",
      "3. 粘贴标题与简介、上传封面图，确认后提交审核。",
    ]),
    "",
    `> 平台备注：${platform.notes}`
  ].filter((l) => l !== "");
  const filePath = path.join(outDir, platform.tier === "C" ? "HANDOFF_GUIDE.md" : "UPLOAD_CHECKLIST.md");
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function writeLaunchpadHtml(outDir, report, config) {
  const title = config.title || report.inspection.inferredTitle || path.basename(report.inspection.projectDir);
  const summary = config.summary || report.inspection.inferredSummary || "一款 AI 小游戏作品";
  const version = config.version || "1.0.0";

  const statusMeta = {
    submitted: { label: "已提审/已发布", cls: "ok" },
    uploaded: { label: "已上传草稿/预览", cls: "ok" },
    packaged: { label: "已打标准包（待网页上传）", cls: "pack" },
    manual_handoff: { label: "已生成工作台交接包", cls: "handoff" },
    ready: { label: "CLI 就绪（待 --execute）", cls: "ready" },
    needs_cli: { label: "缺官方 CLI（可一键 setup）", cls: "warn" },
    needs_auth: { label: "需登录授权", cls: "warn" },
    needs_env: { label: "缺环境变量", cls: "warn" },
    needs_config: { label: "待补配置（含可用 ZIP）", cls: "warn" },
    incompatible: { label: "工程类型不兼容", cls: "muted" },
    failed: { label: "执行失败", cls: "err" }
  };

  const cardsHtml = report.results.map((r) => {
    const meta = statusMeta[r.status] || { label: r.status, cls: "muted" };
    const zipPath = r.artifact?.zipPath || "";
    const portalUrl = r.portalUrl || "";
    const warns = Array.isArray(r.warnings) ? r.warnings : [];
    const note = r.reason || r.nextAction || "";
    return `
      <div class="card status-${meta.cls}">
        <div class="card-head">
          <div>
            <span class="tier">Tier ${escapeHtml(r.tier)}</span>
            <h3>${escapeHtml(r.name)}</h3>
            <code>${escapeHtml(r.platformId)}</code>
          </div>
          <span class="badge badge-${meta.cls}">${escapeHtml(meta.label)}</span>
        </div>
        ${note ? `<p class="note">${escapeHtml(note)}</p>` : ""}
        ${zipPath ? `<div class="meta-line"><span>产物包：</span><code>${escapeHtml(zipPath)}</code></div>` : ""}
        ${r.artifact?.sha256 ? `<div class="meta-line"><span>SHA-256：</span><code>${escapeHtml(r.artifact.sha256.slice(0, 16))}…</code> (${(r.artifact.zipBytes / 1024).toFixed(1)} KB)</div>` : ""}
        ${warns.length > 0 ? `<ul class="warns">${warns.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>` : ""}
        <div class="actions">
          ${portalUrl ? `<a class="btn primary" href="${escapeHtml(portalUrl)}" target="_blank" rel="noopener">打开官方发布后台</a>` : ""}
          ${r.platformId === "233-leyuan" && r.guidePath ? `<a class="btn" href="./233-leyuan/UPLOAD_CHECKLIST.md">查看 233 CLI 发布指引</a>` : ""}
          ${zipPath ? `<button class="btn" data-copy="${escapeHtml(zipPath)}">复制 ZIP 路径</button>` : ""}
          <button class="btn" data-copy="${escapeHtml(title)}">复制标题</button>
          <button class="btn" data-copy="${escapeHtml(summary)}">复制简介</button>
        </div>
      </div>`;
  }).join("\n");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AI 小游戏一键发布台 — ${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --card:#161b22; --border:#30363d; --text:#e6edf3; --muted:#8b949e; --accent:#2f81f7; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); padding: 28px; }
  .wrap { max-width: 1180px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; border-bottom: 1px solid var(--border); padding-bottom: 18px; margin-bottom: 22px; }
  h1 { margin: 0 0 6px; font-size: 24px; }
  .sub { color: var(--muted); font-size: 13px; }
  .stats { display: flex; gap: 10px; flex-wrap: wrap; }
  .stat { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 8px 14px; font-size: 13px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
  .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .card h3 { margin: 4px 0 2px; font-size: 16px; }
  .tier { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: .5px; }
  code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; color: #79c0ff; word-break: break-all; }
  .badge { font-size: 12px; padding: 3px 9px; border-radius: 999px; white-space: nowrap; font-weight: 600; }
  .badge-ok { background: #1f4d2e; color: #7ee787; }
  .badge-pack { background: #1d3557; color: #79c0ff; }
  .badge-handoff { background: #3b2d5c; color: #d2a8ff; }
  .badge-ready { background: #1e3a3a; color: #56d4dd; }
  .badge-warn { background: #4d3800; color: #f2cc60; }
  .badge-err { background: #5a1e1e; color: #ffa198; }
  .badge-muted { background: #21262d; color: var(--muted); }
  .note { margin: 0; font-size: 13px; color: #c9d1d9; line-height: 1.5; }
  .meta-line { font-size: 12px; color: var(--muted); }
  .warns { margin: 0; padding-left: 18px; font-size: 12px; color: #f2cc60; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: auto; padding-top: 6px; }
  .btn { background: #21262d; color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 6px 11px; font-size: 12px; cursor: pointer; text-decoration: none; }
  .btn:hover { border-color: #8b949e; }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
  .toast { position: fixed; bottom: 24px; right: 24px; background: #238636; color: #fff; padding: 9px 14px; border-radius: 8px; font-size: 13px; opacity: 0; transition: opacity .2s; pointer-events: none; }
  .toast.show { opacity: 1; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>AI 小游戏多平台一键发布台</h1>
      <div class="sub">作品：<strong>${escapeHtml(title)}</strong> · 版本 ${escapeHtml(version)} · 类型 ${escapeHtml(report.inspection.detectedKind)} · 生成于 ${escapeHtml(report.generatedAt)}</div>
    </div>
    <div class="stats">
      <div class="stat">总计：<strong>${report.summary.total}</strong></div>
      <div class="stat">已上传/提审：<strong>${report.summary.uploaded + report.summary.submitted}</strong></div>
      <div class="stat">标准包/交接包：<strong>${report.summary.packaged + report.summary.manualHandoff}</strong></div>
      <div class="stat">待配置/CLI：<strong>${report.summary.blocked}</strong></div>
    </div>
  </header>
  <div class="grid">${cardsHtml}</div>
</div>
<div id="toast" class="toast">已复制到剪贴板</div>
<script>
const toast = document.getElementById('toast');
let timer = null;
document.querySelectorAll('[data-copy]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const val = btn.getAttribute('data-copy');
    try {
      await navigator.clipboard.writeText(val);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = val; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    toast.textContent = '已复制：' + (val.length > 36 ? val.slice(0, 36) + '…' : val);
    toast.classList.add('show');
    clearTimeout(timer);
    timer = setTimeout(() => toast.classList.remove('show'), 1800);
  });
});
</script>
</body>
</html>`;
  const launchpadPath = path.join(outDir, "launchpad.html");
  fs.writeFileSync(launchpadPath, html, "utf8");
  return launchpadPath;
}

// ============================================================================
// Per-Platform Execution
// ============================================================================

async function executeForPlatform(platform, { inspection, config, outRoot, mode, execute, confirmSubmit, canvasRelease, preparedArtifact, recheck }) {
  const platOutDir = path.join(outRoot, platform.id);
  const platCfg = (config.platforms && config.platforms[platform.id]) || {};
  const extraExcludes = new Set(Array.isArray(config.exclude) ? config.exclude : []);
  const warnings = [...inspection.warnings];

  if (!preparedArtifact && !platform.acceptedProjectKinds.includes(inspection.detectedKind)) {
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: "incompatible",
      reason: `当前工程类型为 "${inspection.detectedKind}"，该平台需要：${platform.acceptedProjectKinds.join(" / ")}`,
      nextAction:
        platform.id === "douyin-interest-card"
          ? "先使用 `interest-card-cli create --blank` 或 `pull` 建立标准 .dycard 工程。"
          : platform.id === "roblox-build"
            ? "请在 Roblox Studio 导出 .rbxl / .rbxlx 文件后再执行 Roblox Open Cloud 发布。"
            : `请先准备兼容 ${platform.name} 的工程格式（${platform.acceptedProjectKinds.join(" / ")}）。`
    };
  }

  if (platform.maxBundleSizeMB && inspection.totalSizeMB > platform.maxBundleSizeMB) {
    warnings.push(`当前工程未压缩体积 ${inspection.totalSizeMB} MB，超过该平台常规建议上限 ${platform.maxBundleSizeMB} MB。`);
  }
  const missingYouTubeSdk = platform.id === "youtube-playables" && !inspection.signals.hasYtGameSdk;
  const youtubeSdkWarning = "未检测到 `ytgame` / `firstFrameReady` 调用，YouTube Playables 正式提审前需接入官方 Playables SDK。";
  if (platform.id === "crazygames" && !inspection.signals.hasCrazyGamesSdk) {
    warnings.push("未检测到 CrazyGames SDK；Basic Launch 可直接提交，如需广告分成与云存档建议接入 CrazyGames SDK v3。");
  }
  if (platform.id === "telegram-miniapp" && !inspection.signals.hasTelegramSdk) {
    warnings.push("未检测到 Telegram WebApp SDK（telegram-web-app.js），建议引入以支持全屏适配、触觉反馈与分享，并部署至 HTTPS 静态托管后用 @BotFather 绑定。");
  }
  if (platform.id === "wechat-minigame" && inspection.totalSizeMB > 4) {
    warnings.push(`当前未压缩体积 ${inspection.totalSizeMB} MB，超过微信小游戏 4 MB 主包上限，建议启用分包加载或远程资源托管。`);
  }
  if (platform.id === "douyin-xiaozhan" && inspection.detectedKind === "h5-web" && !inspection.signals.hasFeedDetailSplit) {
    warnings.push("未检测到 Feed/详情拆页（scenes/feed.js 与 scenes/detail.js），正式上传抖音小站前请按抖音小站容器规范完成适配与双 DPR 自检。");
  }

  if (mode === "plan") {
    if (missingYouTubeSdk) warnings.push(youtubeSdkWarning);
    const doctorInfo = runDoctor({ platforms: [platform] }, [platform]).platforms[0];
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: doctorInfo.readiness,
      warnings,
      plannedOutputDir: platOutDir,
      plannedAction:
        platform.tier === "A"
          ? (confirmSubmit ? platform.cli.submitCommand || platform.cli.uploadCommand : platform.cli.previewUploadCommand || platform.cli.uploadCommand || platform.cli.verifyCommand)
          : platform.tier === "B"
            ? "校验并生成标准 ZIP + Launchpad / 浏览器辅助上传"
            : "生成源码交接包 + Launchpad 网页工作台导入",
      missing: doctorInfo.missing,
      installHint: doctorInfo.installHint
    };
  }

  fs.mkdirSync(platOutDir, { recursive: true });
  const rawSlug = config.title || inspection.inferredTitle || path.basename(inspection.projectDir);
  const gameSlug = String(rawSlug).replace(/[^\w\u4e00-\u9fa5-]+/g, "_").replace(/^_+|_+$/g, "") || "game";
  let canvasTarget;
  if (canvasRelease && CANVAS_TARGET_IDS.includes(platform.id)) {
    try {
      const build = buildCanvasTarget(platform.id, canvasRelease);
      const entryDir = path.join(platOutDir, "build");
      fs.mkdirSync(entryDir, { recursive: true });
      fs.writeFileSync(path.join(entryDir, "index.html"), build.html, "utf8");
      canvasTarget = { ...build.metadata, entryDir };
    } catch (err) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", reason: err.message };
    }
  }
  if (missingYouTubeSdk && !canvasTarget?.sdk) warnings.push(youtubeSdkWarning);

  const buildZip = () => {
    const zipTarget = path.join(platOutDir, `${gameSlug}-${platform.id}.zip`);
    if (canvasTarget) return createZipFromDir(canvasTarget.entryDir, zipTarget);
    const sourceRoot = inspection.webRoot || inspection.effectiveRoot;
    return createZipFromDir(sourceRoot, zipTarget, { extraExcludes, skipAbsDir: outRoot });
  };

  // Tier B, Tier C, or Meta Horizon non-APK fallback
  if (platform.tier === "B" || platform.tier === "C" || (platform.id === "meta-horizon" && inspection.detectedKind !== "meta-apk")) {
    if (platform.id === "233-leyuan") {
      for (const entry of [".233-agent", "publish.json", "publish.config.json"]) extraExcludes.add(entry);
    }
    const zipInfo = buildZip();
    const guidePath = writeUploadChecklist(platform, platOutDir, inspection, config, zipInfo, warnings);
    const manifestPath = path.join(platOutDir, "manifest.json");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          platformId: platform.id,
          platformName: platform.name,
          tier: platform.tier,
          title: config.title || inspection.inferredTitle || path.basename(inspection.projectDir),
          summary: config.summary || inspection.inferredSummary || "",
          version: config.version || "1.0.0",
          artifact: zipInfo,
          guidePath,
          portalUrl: platform.portalUrl,
          ...(canvasTarget && { adaptation: canvasTarget }),
          warnings,
          generatedAt: new Date().toISOString()
        },
        null,
        2
      ),
      "utf8"
    );

    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: platform.tier === "B" ? "packaged" : "manual_handoff",
      artifact: zipInfo,
      guidePath,
      manifestPath,
      ...(canvasTarget && { adaptation: canvasTarget }),
      warnings,
      nextAction:
        platform.id === "233-leyuan"
          ? "已生成 H5 ZIP。按发布核对清单交给官方 233 CLI 复核和发布。"
          : platform.tier === "B"
          ? `已打包标准 ZIP（${path.basename(zipInfo.zipPath)}），可通过 Agent 浏览器辅助或 Launchpad 上传至 ${platform.portalUrl}。`
          : `已生成工作台交接包，可通过 Launchpad 打开 ${platform.portalUrl} 导入发布。`
    };
  }

  // Tier A: Roblox Open Cloud
  if (platform.id === "roblox-build") {
    const universeId = String(platCfg.universeId || "").trim();
    const placeId = String(platCfg.placeId || "").trim();
    const placeFileRel = platCfg.placeFile || inspection.entryFile;
    const placeFilePath = placeFileRel ? path.resolve(inspection.effectiveRoot, placeFileRel) : null;
    const versionType = confirmSubmit ? "Published" : "Saved";
    const manifestPath = path.join(platOutDir, "manifest.json");

    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          platformId: platform.id,
          endpoint: `https://apis.roblox.com/universes/v1/${universeId || "<UNIVERSE_ID>"}/places/${placeId || "<PLACE_ID>"}/versions?versionType=${versionType}`,
          placeFilePath,
          versionType,
          apiKeyPresent: Boolean(process.env.ROBLOX_API_KEY)
        },
        null,
        2
      ),
      "utf8"
    );

    if (!/^\d+$/.test(universeId) || !/^\d+$/.test(placeId)) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "needs_config",
        manifestPath,
        reason: "缺少合法数字形式的 platforms.roblox-build.universeId 或 placeId。",
        nextAction: "在 publish.config.json 填写 universeId 与 placeId，并设置环境变量 ROBLOX_API_KEY。"
      };
    }
    if (!placeFilePath || !fs.existsSync(placeFilePath) || fs.statSync(placeFilePath).size === 0) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "failed",
        manifestPath,
        reason: `找不到非空的 .rbxl/.rbxlx 文件：${placeFilePath || "(未指定)"}`
      };
    }
    if (!execute) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: process.env.ROBLOX_API_KEY ? "ready" : "needs_env",
        manifestPath,
        nextAction: process.env.ROBLOX_API_KEY
          ? "加上 --execute 上传 Saved 版本，或加 --execute --confirm-submit 正式 Published。"
          : "先设置环境变量 ROBLOX_API_KEY。"
      };
    }
    if (!process.env.ROBLOX_API_KEY) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "needs_env",
        manifestPath,
        reason: "环境变量 ROBLOX_API_KEY 未设置。"
      };
    }
    const resp = await uploadRobloxPlace({ universeId, placeId, placeFilePath, versionType, apiKey: process.env.ROBLOX_API_KEY });
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: resp.ok ? (confirmSubmit ? "submitted" : "uploaded") : "failed",
      manifestPath,
      versionType,
      httpStatus: resp.statusCode,
      response: resp.body || resp.error
    };
  }

  // Tier A: CLI-backed platforms
  const binPath = resolveBinary(
    platform.cli.uploadBin || platform.cli.primary,
    platform.cli.windowsFallbackPath,
    platform.cli.unixFallbackPath
  );
  const installCmd =
    (process.platform === "win32" ? platform.cli.installHintWindows : platform.cli.installHintUnix) ||
    platform.cli.installHint;
  const manifestPath = path.join(platOutDir, "manifest.json");

  let zipInfo = preparedArtifact || null;
  if (!zipInfo && inspection.detectedKind === "h5-web" && (canvasTarget || mode === "pack" || platform.id === "taptap-maker" || platform.id === "taptap-play" || platform.id === "itch-io")) {
    zipInfo = buildZip();
  }

  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        platformId: platform.id,
        name: platform.name,
        cliBinary: platform.cli.uploadBin || platform.cli.primary,
        resolvedBinary: binPath,
        installCmd,
        authCommand: platform.cli.authCommand,
        companionSkill: platform.companionSkill,
        artifact: zipInfo,
        ...(canvasTarget && { adaptation: canvasTarget }),
        warnings,
        generatedAt: new Date().toISOString()
      },
      null,
      2
    ),
    "utf8"
  );

  if (canvasTarget && !execute) {
    const guidePath = writeUploadChecklist(platform, platOutDir, inspection, config, zipInfo, warnings);
    return {
      platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl,
      status: "packaged", artifact: zipInfo, guidePath, manifestPath, adaptation: canvasTarget, warnings,
      nextAction: "平台适配包已生成，可本地试玩；上传请走对应平台的发布流程。"
    };
  }

  if (!binPath) {
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: "needs_cli",
      manifestPath,
      artifact: zipInfo,
      warnings,
      reason: `未在本机找到官方 CLI：${platform.cli.uploadBin || platform.cli.primary}`,
      nextAction: platform.cli.autoInstallSupported
        ? `可一键安装：node publish.mjs setup --platforms ${platform.id} --yes（或手动执行：${installCmd}）`
        : `安装说明：${installCmd}`
    };
  }

  if (!execute) {
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: "ready",
      manifestPath,
      artifact: zipInfo,
      warnings,
      resolvedBinary: binPath,
      nextAction: `CLI 已就绪（${binPath}）。确认后使用 --execute 执行上传预览，或 --execute --confirm-submit 正式提审。`
    };
  }

  // 1) TapTap Maker & TapTap Play (aligned with taptap-cli 2026.12.x agent contracts)
  if (platform.id === "taptap-maker" || platform.id === "taptap-play") {
    if (!zipInfo) zipInfo = buildZip();
    const devId = platCfg.devId ? String(platCfg.devId).trim() : "";
    const appId = platCfg.appId ? String(platCfg.appId).trim() : "";
    if (!devId || !appId) {
      const guidePath = writeUploadChecklist(platform, platOutDir, inspection, config, zipInfo, warnings);
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "needs_config",
        artifact: zipInfo,
        guidePath,
        manifestPath,
        warnings,
        reason: `已打包标准 ZIP，但缺少 TapTap devId/appId（可运行 taptap-cli overview 查询后写入 publish.config.json）。`,
        nextAction: `补全 platforms.${platform.id}.devId 与 appId 后重跑 --execute，或直接通过 Launchpad 上传 ZIP。`
      };
    }

    const steps = [];
    const uploadCmd = platform.id === "taptap-play" ? "upload-h5-package" : "upload-mini-app-package";
    // IMPORTANT: taptap-cli enforces that package path stays inside CWD (no absolute paths / ..)
    const uploadArgs = [uploadCmd, path.basename(zipInfo.zipPath), "--dev-id", devId, "--app-id", appId, "--yes", "--json"];
    if (platform.id === "taptap-play" && (platCfg.screenOrientation === 0 || platCfg.screenOrientation === 1)) {
      uploadArgs.push("--screen-orientation", String(platCfg.screenOrientation));
    }
    const upRes = runCommandSafe(binPath, uploadArgs, { cwd: path.dirname(zipInfo.zipPath), timeoutMs: 300000 });
    steps.push({ step: uploadCmd, ...upRes });
    if (upRes.exitCode !== 0 || (preparedArtifact && remoteReceipt(upRes, uploadCmd).status !== "uploaded")) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", artifact: zipInfo, steps, warnings };
    }

    // Tap 小游戏：upload-mini-app-package 只产出解析产物，需要 +create-mini-app-version 才得到开发版本
    if (platform.id === "taptap-maker") {
      let uploadData = null;
      try { uploadData = JSON.parse(upRes.stdout)?.data || null; } catch { /* ignore */ }
      const artifactId = uploadData?.miniAppArtifactId;
      const taskId = uploadData?.taskId;
      const versionName = String(platCfg.versionName || config.version || "1.0.0").trim();
      const validVersion = /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(versionName);
      if (!artifactId || !taskId || !validVersion) {
        warnings.push("Tap 小游戏产物已解析，但未能创建开发版本：缺少 miniAppArtifactId/taskId 或 versionName 不是 x.y.z 格式。");
        return {
          platformId: platform.id,
          name: platform.name,
          tier: platform.tier,
          portalUrl: platform.portalUrl,
          status: "needs_config",
          artifact: zipInfo,
          steps,
          warnings,
          reason: "Tap 小游戏产物已上传，但未能创建开发版本：缺少 miniAppArtifactId/taskId 或版本号不是 x.y.z 格式。",
          nextAction: "在 publish.config.json 设置 platforms.taptap-maker.versionName（或 version）为 x.y.z 三段式版本号后重试；详细版本流程可阅读 `taptap-cli skills read taptap-package-management`。"
        };
      }
      const versionKey = `easygame-mini-${crypto.createHash("sha256").update(`${devId}:${appId}:${artifactId}:${versionName}`).digest("hex").slice(0, 16)}`;
      const verArgs = [
        "package-management", "+create-mini-app-version",
        "--dev-id", devId,
        "--app-id", appId,
        "--artifact-id", String(artifactId),
        "--task-id", String(taskId),
        "--version-name", versionName,
        "--idempotency-key", versionKey,
        "--yes", "--json"
      ];
      const verRes = runCommandSafe(binPath, verArgs, { cwd: platOutDir, timeoutMs: 300000 });
      steps.push({ step: "package-management +create-mini-app-version", ...verRes });
      if (verRes.exitCode !== 0) {
        return {
          platformId: platform.id,
          name: platform.name,
          tier: platform.tier,
          portalUrl: platform.portalUrl,
          status: "failed",
          artifact: zipInfo,
          steps,
          warnings,
          reason: "Tap 小游戏产物已上传，但创建开发版本失败（package-management +create-mini-app-version）。"
        };
      }
    }

    if (!confirmSubmit) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "uploaded",
        artifact: zipInfo,
        steps,
        warnings,
        nextAction: "TapTap 包体已上传。确认无误后加 --confirm-submit，先复核并预检，无阻塞项再调用 `taptap-cli app submit-review` 提审。"
      };
    }

    // 冻结版本发布链路（--release）保持 prepareTapAudit + audit:submit 契约
    if (preparedArtifact) {
      try { recheck(); } catch (err) {
        return { status: "uploaded", code: "RELEASE_STALE", remote: [remoteReceipt(upRes, uploadCmd)],
          reason: err.message, nextAction: "包体已上传，但复查失败，已停止提审。请在平台核对包体。" };
      }
      const auditPayloadFile = path.join(platOutDir, "audit-submit.json");
      fs.writeFileSync(auditPayloadFile, JSON.stringify({ release_schedule: { kind: "immediate" } }), "utf8");
      if (platform.id === "taptap-play") {
        const stopped = prepareTapAudit({
          upload: upRes, dir: platOutDir, expected: platCfg.expectedH5VersionId,
          scope: ["--dev-id", devId, "--app-id", appId], recheck, scheduleFile: "@audit-submit.json",
          run: (args) => runCommandSafe(binPath, args, { cwd: platOutDir, timeoutMs: 120000 })
        });
        if (stopped) return stopped;
      }
      const subRes = runCommandSafe(
        binPath,
        ["audit:submit", "--dev-id", devId, "--app-id", appId, "--data", "@audit-submit.json", "--yes", "--json"],
        { cwd: platOutDir, timeoutMs: 300000 }
      );
      steps.push({ step: "audit:submit", ...subRes });
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: subRes.exitCode === 0 ? "submitted" : "failed",
        artifact: zipInfo,
        steps,
        warnings
      };
    }

    // 提审流程：prepare-review-snapshot → precheck-review → 确认后 submit-review（同一 release_schedule 与同一 scope）
    const snapRes = runCommandSafe(
      binPath,
      ["app", "prepare-review-snapshot", "--dev-id", devId, "--app-id", appId, "--json"],
      { cwd: platOutDir, timeoutMs: 120000 }
    );
    steps.push({ step: "app prepare-review-snapshot", ...snapRes });
    if (snapRes.exitCode !== 0) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "failed",
        artifact: zipInfo,
        steps,
        warnings,
        reason: "生成审核复核快照失败（taptap-cli app prepare-review-snapshot）。"
      };
    }

    const payloadFile = path.join(platOutDir, "review-release.json");
    fs.writeFileSync(payloadFile, JSON.stringify({ release_schedule: { kind: "immediate" } }), "utf8");
    const preRes = runCommandSafe(
      binPath,
      ["app", "precheck-review", "--dev-id", devId, "--app-id", appId, "--data", "@review-release.json", "--json"],
      { cwd: platOutDir, timeoutMs: 300000 }
    );
    steps.push({ step: "app precheck-review", ...preRes });
    if (preRes.exitCode !== 0) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "failed",
        artifact: zipInfo,
        steps,
        warnings,
        reason: "TapTap 提审预检失败（taptap-cli app precheck-review）。"
      };
    }
    let preData = null;
    try { preData = JSON.parse(preRes.stdout)?.data || null; } catch { /* ignore */ }
    const blockers = Array.isArray(preData?.blockers) ? preData.blockers : [];
    if (!preData || blockers.length > 0) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "precheck_blocked",
        artifact: zipInfo,
        steps,
        warnings,
        precheck: preData,
        reason: preData ? `TapTap 提审预检存在 ${blockers.length} 个阻塞项，已停止提交。` : "无法解析 TapTap 提审预检结果，已停止提交。",
        nextAction: "按预检 blockers / warnings 处理后再重跑 --execute --confirm-submit。"
      };
    }

    const submitKey = String(
      platCfg.submitIdempotencyKey ||
      `easygame-submit-${crypto.createHash("sha256").update(`${devId}:${appId}:${zipInfo.sha256}`).digest("hex").slice(0, 16)}`
    ).trim();
    const subArgs = [
      "app", "submit-review",
      "--dev-id", devId,
      "--app-id", appId,
      "--data", "@review-release.json",
      "--idempotency-key", submitKey,
      "--yes",
      "--json"
    ];
    const subRes = runCommandSafe(binPath, subArgs, { cwd: platOutDir, timeoutMs: 300000 });
    steps.push({ step: "app submit-review", ...subRes });
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: subRes.exitCode === 0 ? "submitted" : "failed",
      artifact: zipInfo,
      steps,
      warnings,
      precheck: preData
    };
  }

  // 2) Bilibili Toy (verified real toy v0.9.0 flags!)
  if (platform.id === "bilibili-toy") {
    const modeCmd = platCfg.mode === "update" ? "update" : "create";
    const targetPath = preparedArtifact?.payloadDir || canvasTarget?.entryDir || inspection.webRoot || inspection.effectiveRoot;

    const args = [modeCmd];
    if (modeCmd === "update" && platCfg.toyId) {
      args.push(String(platCfg.toyId));
    }
    args.push(targetPath);

    const title = config.title || inspection.inferredTitle || "";
    if (title) args.push("--title", String(title));
    args.push("--category", String(platCfg.category || "GAME"));
    if (platCfg.visibility) args.push("--visibility", String(platCfg.visibility));
    if (platCfg.theme) args.push("--theme", String(platCfg.theme));
    const poster = platCfg.poster || config.cover;
    if (poster && fs.existsSync(path.resolve(inspection.projectDir, poster))) {
      args.push("--poster", path.resolve(inspection.projectDir, poster));
    }
    if (platCfg.icon && fs.existsSync(path.resolve(inspection.projectDir, platCfg.icon))) {
      args.push("--icon", path.resolve(inspection.projectDir, platCfg.icon));
    }
    if (platCfg.watermark === true) args.push("--watermark");
    if (platCfg.activity) args.push("--activity", String(platCfg.activity));
    if (confirmSubmit) args.push("--yes");
    args.push("--json");

    const res = runCommandSafe(binPath, args, { cwd: inspection.projectDir, timeoutMs: 300000 });
    const needsAuth = res.exitCode !== 0 && /login|未登录|过期|auth/i.test(`${res.stdout}\n${res.stderr}`);
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: res.exitCode === 0 ? (confirmSubmit ? "submitted" : "uploaded") : (needsAuth ? "needs_auth" : "failed"),
      command: `toy ${args.join(" ")}`,
      commandResult: res,
      ...(canvasTarget && { artifact: zipInfo, adaptation: canvasTarget }),
      warnings,
      nextAction: needsAuth
        ? "请先执行 `toy login` 登录 B 站创作者账号后重试。"
        : (res.exitCode === 0 && !confirmSubmit ? "预览包已上传。检查预览链接无误后加 --confirm-submit 正式送审。" : undefined)
    };
  }

  // 3) Douyin Xiaozhan
  if (platform.id === "douyin-xiaozhan") {
    const steps = [];
    const checkRes = runCommandSafe(binPath, ["check", inspection.projectDir, "--json"]);
    steps.push({ step: "check", ...checkRes });
    if (checkRes.exitCode === 4) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "needs_auth", steps, nextAction: "执行 `douyin-interact-bridge-cli login --json` 完成抖音授权。" };
    }
    if (checkRes.exitCode !== 0) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", steps, warnings };
    }

    const packCmd = platCfg.pcMode ? "pack-pc" : "pack";
    const packRes = runCommandSafe(binPath, [packCmd, inspection.projectDir, "--json"]);
    steps.push({ step: packCmd, ...packRes });
    if (packRes.exitCode !== 0) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", steps, warnings };
    }

    const stateFile = path.join(inspection.projectDir, ".douyin-interact-bridge-cli", "state.json");
    const hasExistingState = fs.existsSync(stateFile);
    const uploadArgs = [platCfg.pcMode ? "upload-pc" : "upload", inspection.projectDir, "--json"];
    if (platCfg.taskId) {
      uploadArgs.push("--task", String(platCfg.taskId));
    } else if (!hasExistingState) {
      const dyTitle = config.title || inspection.inferredTitle;
      if (dyTitle) uploadArgs.push("--title", String(dyTitle));
      const coverPath = config.cover || (inspection.coverCandidate && !inspection.coverCandidate.toLowerCase().endsWith(".webp") ? inspection.coverCandidate : null);
      if (coverPath) uploadArgs.push("--cover", path.resolve(inspection.projectDir, coverPath));
    }
    if (platCfg.firstScreen) {
      uploadArgs.push("--first-screen", path.resolve(inspection.projectDir, platCfg.firstScreen));
    }

    const uploadRes = runCommandSafe(binPath, uploadArgs, { timeoutMs: 300000 });
    steps.push({ step: "upload", ...uploadRes });
    if (uploadRes.exitCode === 4) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "needs_auth", steps, nextAction: "执行 `douyin-interact-bridge-cli login --json` 完成抖音授权。" };
    }
    if (uploadRes.exitCode !== 0) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", steps, warnings };
    }

    if (confirmSubmit && !platCfg.pcMode) {
      const pubRes = runCommandSafe(binPath, ["publish", inspection.projectDir, "--json"]);
      steps.push({ step: "publish", ...pubRes });
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: (pubRes.exitCode === 0 || pubRes.exitCode === 7) ? "submitted" : "failed",
        steps,
        warnings,
        nextAction: "抖音小站发布页已打开，请在浏览器确认投稿。"
      };
    }

    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: "uploaded",
      steps,
      warnings,
      nextAction: "草稿已上传。确认无误后加 --confirm-submit 打开投稿页完成发布。"
    };
  }

  // 4) Douyin Interest Card
  if (platform.id === "douyin-interest-card") {
    const steps = [];
    const upgRes = runCommandSafe(binPath, ["upgrade", "--check", "--json"], { cwd: inspection.projectDir });
    steps.push({ step: "upgrade-check", ...upgRes });
    const verRes = runCommandSafe(binPath, ["verify", "--json"], { cwd: inspection.projectDir });
    steps.push({ step: "verify", ...verRes });
    if (verRes.exitCode !== 0) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", steps, warnings };
    }
    const chkRes = runCommandSafe(binPath, ["publish", "check", "--json"], { cwd: inspection.projectDir });
    steps.push({ step: "publish-check", ...chkRes });
    if (chkRes.exitCode !== 0) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", steps, warnings };
    }
    if (confirmSubmit) {
      const subArgs = ["publish", "submit", "--type", "card", "--json"];
      if (Array.isArray(platCfg.scenes) && platCfg.scenes.length > 0) {
        subArgs.push("--scenes", platCfg.scenes.join(","));
      }
      const subRes = runCommandSafe(binPath, subArgs, { cwd: inspection.projectDir });
      steps.push({ step: "publish-submit", ...subRes });
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: subRes.exitCode === 0 ? "submitted" : "failed", steps, warnings };
    }
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: "ready",
      steps,
      warnings,
      nextAction: "兴趣卡发布前检查已通过。确认后加 --confirm-submit 正式送审。"
    };
  }

  // 5) Meta Horizon APK
  if (platform.id === "meta-horizon") {
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "needs_env", reason: "缺少环境变量 META_APP_ID 或 META_APP_SECRET。" };
    }
    const apkPath = path.resolve(inspection.effectiveRoot, platCfg.apkPath || inspection.entryFile);
    if (!fs.existsSync(apkPath)) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", reason: `APK 不存在：${apkPath}` };
    }
    const channel = String(platCfg.channel || "alpha");
    const notes = String(platCfg.releaseNotes || `Release ${config.version || "1.0.0"}`);
    const res = runCommandSafe(
      binPath,
      ["upload-gear-build", "--app_id", appId, "--app_secret", appSecret, "--apk", apkPath, "--channel", channel, "--notes", notes],
      { cwd: inspection.projectDir, timeoutMs: 600000 }
    );
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: res.exitCode === 0 ? (confirmSubmit ? "submitted" : "uploaded") : "failed",
      channel,
      apkPath,
      commandResult: { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, error: res.error }
    };
  }

  // 6) itch.io (official butler CLI + ZIP fallback)
  if (platform.id === "itch-io") {
    if (!zipInfo) zipInfo = buildZip();
    const rawTarget = String(platCfg.target || "").trim();
    const channel = String(platCfg.channel || "html5").trim();
    if (!rawTarget) {
      const guidePath = writeUploadChecklist(platform, platOutDir, inspection, config, zipInfo, warnings);
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "needs_config",
        artifact: zipInfo,
        guidePath,
        manifestPath,
        warnings,
        reason: "已打包标准 HTML5 ZIP，但缺少 platforms.itch-io.target（格式：username/game-slug 或 username/game-slug:html5）。",
        nextAction: "在 publish.config.json 补充 platforms.itch-io.target 后重跑，或直接通过 Launchpad 上传 ZIP 至 https://itch.io/game/new。"
      };
    }

    const targetSpec = rawTarget.includes(":") ? rawTarget : `${rawTarget}:${channel}`;
    if (!confirmSubmit) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "ready",
        artifact: zipInfo,
        manifestPath,
        warnings,
        targetSpec,
        nextAction: `butler push 会直接更新 itch.io 目标频道（${targetSpec}）。确认无误后追加 --confirm-submit 执行推送。`
      };
    }

    const pushArgs = ["push", zipInfo.zipPath, targetSpec];
    if (config.version) pushArgs.push("--userversion", String(config.version));
    const res = runCommandSafe(binPath, pushArgs, { cwd: platOutDir, timeoutMs: 300000 });
    const needsAuth = res.exitCode !== 0 && /login|api key|credential|unauthorized/i.test(`${res.stdout}\n${res.stderr}`);
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: res.exitCode === 0 ? "submitted" : (needsAuth ? "needs_auth" : "failed"),
      artifact: zipInfo,
      targetSpec,
      command: `butler ${pushArgs.join(" ")}`,
      commandResult: res,
      warnings,
      nextAction: needsAuth ? "请先执行 `butler login` 或设置 BUTLER_API_KEY 后重试。" : undefined
    };
  }

  return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", reason: `未实现的平台适配器：${platform.id}` };
}

// ============================================================================
// Pretty Human Output & Entrypoint
// ============================================================================

function printHumanList(registry) {
  console.log(`=== ${registry.platforms.length} 个 AI 小游戏平台 ===`);
  for (const p of registry.platforms) {
    console.log(`${String(p.order).padStart(2, "0")}. [${p.tier}] ${p.id.padEnd(22)} ${p.name} — ${p.tierLabel}`);
  }
  console.log("\n=== 预设组合 (--preset) ===");
  for (const [k, v] of Object.entries(registry.presets)) {
    console.log(`- ${k.padEnd(16)} ${v.label} (${v.platforms.length} 个): ${v.platforms.join(", ")}`);
  }
}

function printHumanDoctor(report) {
  console.log(`环境诊断 | Node ${report.nodeVersion} | ${report.os} | authChecked=${Boolean(report.authChecked)}`);
  for (const p of report.platforms) {
    const authTag = p.auth
      ? ` | auth=${p.auth.status}${p.auth.account ? ` (${p.auth.account})` : ""}`
      : "";
    const detail = p.missing.length > 0 ? p.missing.join("; ") : (p.uploadCli?.resolvedPath || p.tierLabel);
    console.log(`- [${p.tier}] ${p.id.padEnd(22)} ${p.readiness.padEnd(14)} ${detail}${authTag}`);
  }
}

function printHumanRunReport(report) {
  if (report.releaseId) {
    console.log(`冻结版本: ${report.releaseId}\n${JSON.stringify(report.metadata)}\n${JSON.stringify(report.destinations)}`);
    if (report.scope) console.log(`确认有效至 ${new Date(report.expiresAt).toISOString()} | --scope ${report.scope}`);
  }
  console.log(`执行模式: ${report.mode} | execute=${report.execute} | confirmSubmit=${report.confirmSubmit}`);
  console.log(`项目: ${report.inspection.projectDir} (${report.inspection.detectedKind}, ${report.inspection.totalSizeMB} MB)`);
  console.log(`输出目录: ${report.outDir}`);
  if (report.launchpadPath) console.log(`一键发布台: ${report.launchpadPath}`);
  console.log("");
  for (const r of report.results) {
    const extra = r.artifact?.zipPath || r.reason || r.nextAction || "";
    console.log(`- [${r.tier}] ${r.platformId.padEnd(22)} ${r.status.padEnd(15)} ${extra}`);
  }
}

async function main() {
  let asJson = process.argv.includes("--json");

  try {
    const { command, positionals, flags } = parseArgs(process.argv.slice(2));
    asJson = Boolean(flags.json);
    const registry = loadRegistry();
    if (command === "help" || flags.help) {
      console.log([
        "AI Mini-Game Multi-Platform Publisher (publish.mjs)",
        "",
        "用法:",
        "  node publish.mjs studio [--workspace <dir>] [--port 4173] [--no-open]",
        "  node publish.mjs list [--json]",
        "  node publish.mjs doctor [--platforms a,b | --preset name] [--auth] [--json]",
        "  node publish.mjs setup  [--platforms a,b | --preset name] [--yes] [--json]",
        "  node publish.mjs login  [--platforms a,b | --preset name] [--dry-run] [--json]",
        "  node publish.mjs scan <rootDir> [--depth 2] [--json]",
        "  node publish.mjs inspect <projectDir> [--config file] [--json]",
        "  node publish.mjs plan <projectDir> [--platforms a,b | --preset name] [--config file] [--out dir] [--json]",
        "  node publish.mjs pack <projectDir> [--platforms a,b | --preset name] [--config file] [--out dir] [--open] [--json]",
        "  node publish.mjs run  <projectDir> [--platforms a,b | --preset name] [--config file] [--out dir] [--execute] [--confirm-submit] [--open] [--json]",
        "  node publish.mjs plan|pack|run <projectDir> --release rel_<id> [--platforms a,b] [--json]",
        "  正式提交冻结版本: run ... --platforms a,b --execute --confirm-submit --scope <plan.scope>（5 分钟内一次有效）",
        "  node publish.mjs status <outDirOrProjectDir> [--live] [--json]",
        "  node publish.mjs open <outDir>",
        "  node publish.mjs create-taptap-draft <projectDir> --dev-id <id> [--title <name>] [--category casual] [--package-type h5] [--idempotency-key <key>] [--yes] [--json]"
      ].join("\n"));
      process.exit(0);
    }

    if (Object.hasOwn(flags, "release") && !["plan", "pack", "run"].includes(command))
      throw new Error("--release 仅支持 plan、pack、run");
    if (Object.hasOwn(flags, "scope") || Object.hasOwn(flags, "confirm-scope")) {
      if (!flags.release || !flags["confirm-submit"] || (Object.hasOwn(flags, "scope") && Object.hasOwn(flags, "confirm-scope")))
        throw new Error("--scope 仅用于确认冻结版本提交");
    }
    if (command === "studio") {
      const { startStudioServer } = await import("./studio.mjs");
      const workspaceDir = flags.workspace || positionals[0] || process.cwd();
      const port = Number(flags.port) || 4173;
      const openBrowser = !Boolean(flags["no-open"]);
      await startStudioServer({ port, workspaceDir, openBrowser });
      return;
    }

    if (command === "scan") {
      const rootDir = positionals[0] || process.cwd();
      const maxDepth = Math.max(1, Math.min(5, Number(flags.depth) || 2));
      const projects = scanDirectoryForProjects(rootDir, { maxDepth, includeSelf: true });
      const report = { ok: true, rootDir: path.resolve(rootDir), maxDepth, count: projects.length, projects };
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`扫描目录: ${report.rootDir}（最大深度 ${maxDepth}，共发现 ${projects.length} 个可发布工程）\n`);
        for (const p of projects) {
          console.log(`- ${p.relativePath.padEnd(28)} ${p.detectedKind.padEnd(22)} ${String(p.totalSizeMB + " MB").padEnd(10)} 兼容 ${p.compatibleCount} 平台`);
        }
      }
      process.exit(0);
    }

    if (command === "create-taptap-draft") {
      const targetDir = positionals[0];
      if (!targetDir) throw new Error("缺少参数 <projectDir>。");
      const absDir = path.resolve(targetDir);
      const { data: cfg } = loadProjectConfig(absDir, flags.config);
      const devId = String(flags["dev-id"] || cfg.platforms?.["taptap-play"]?.devId || cfg.platforms?.["taptap-maker"]?.devId || "").trim();
      if (!/^\d+$/.test(devId)) {
        throw new Error("缺少合法数字 --dev-id（可先执行 `taptap-cli overview` 查看开发者 ID）。");
      }
      const tapBin = resolveBinary("taptap-cli");
      if (!tapBin) {
        throw new Error("未找到 taptap-cli，请先执行 `node publish.mjs setup --platforms taptap-play --yes`。");
      }
      const title = String(flags.title || cfg.title || path.basename(absDir)).trim();
      const category = String(flags.category || "casual").trim();
      const packageType = String(flags["package-type"] || "h5").trim();
      const executeYes = Boolean(flags.yes);
      const idempotencyKey = String(
        flags["idempotency-key"] ||
        `easygame-create-${crypto.createHash("sha256").update(`${devId}:${title}:${category}:${packageType}`).digest("hex").slice(0, 16)}`
      ).trim();
      const tmpPayloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "taptap-draft-"));
      const payloadName = "create-app.json";
      fs.writeFileSync(
        path.join(tmpPayloadDir, payloadName),
        JSON.stringify({ title, category, package_type: packageType }),
        "utf8"
      );
      const args = [
        "app", "create",
        "--dev-id", devId,
        "--data", `@${payloadName}`,
        "--idempotency-key", idempotencyKey,
        executeYes ? "--yes" : "--dry-run",
        "--json"
      ];
      const res = runCommandSafe(tapBin, args, { cwd: tmpPayloadDir, timeoutMs: 60000 });
      try { fs.rmSync(tmpPayloadDir, { recursive: true, force: true }); } catch { /* ignore */ }
      let parsed = null;
      try { parsed = JSON.parse(res.stdout); } catch { /* ignore */ }
      const out = { ok: res.exitCode === 0, executed: executeYes, devId, title, category, packageType, idempotencyKey, exitCode: res.exitCode, response: parsed || res.stdout || res.stderr };
      if (asJson) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(`TapTap 建草稿 (${executeYes ? "LIVE" : "DRY-RUN"}) | devId=${devId} | title=${title} | exit=${res.exitCode}`);
        console.log(res.stdout || res.stderr);
      }
      process.exit(res.exitCode === 0 ? 0 : 1);
    }

    if (command === "list") {
      asJson ? console.log(JSON.stringify(registry, null, 2)) : printHumanList(registry);
      process.exit(0);
    }

    if (command === "doctor") {
      const selected = selectPlatforms(registry, flags);
      const report = runDoctor(registry, selected, { checkAuth: Boolean(flags.auth) });
      asJson ? console.log(JSON.stringify(report, null, 2)) : printHumanDoctor(report);
      process.exit(0);
    }

    if (command === "login") {
      const selected = selectPlatforms(registry, flags);
      const report = runLoginHelper(registry, selected, { dryRun: Boolean(flags["dry-run"]) });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`一键登录引导 | dryRun=${report.dryRun}`);
        for (const a of report.actions) {
          const extra = a.account || a.command || a.authCommand || a.installHint || a.portalUrl || a.verificationUrl || "";
          console.log(`- ${a.platformId.padEnd(22)} ${a.status.padEnd(20)} ${extra}`);
          if (a.nextCommand) console.log(`  授权后继续登录：${a.nextCommand}`);
        }
      }
      process.exit(report.ok ? 0 : 1);
    }

    if (command === "status") {
      const target = positionals[0] || process.cwd();
      const st = readPublishStatus(target, { live: Boolean(flags.live) });
      if (asJson) {
        console.log(JSON.stringify(st, null, 2));
      } else {
        console.log(`发布台账来源: ${st.sourcePath || "(暂无历史记录)"} | 历史次数: ${st.totalRuns}`);
        if (st.latest) {
          console.log(`最近一次: ${st.latest.timestamp} | 作品: ${st.latest.title} | mode=${st.latest.mode}`);
          for (const p of st.latest.platforms || []) {
            console.log(`- [${p.tier}] ${p.platformId.padEnd(22)} ${p.status.padEnd(15)} ${p.previewUrl || p.nextAction || ""}`);
          }
        }
        if (st.liveChecks) {
          console.log("\n实时 CLI 登录态:");
          for (const l of st.liveChecks) {
            console.log(`- ${l.platformId.padEnd(22)} ${l.readiness.padEnd(14)} ${l.auth?.account || l.auth?.detail || l.auth?.status || ""}`);
          }
        }
      }
      process.exit(0);
    }

    if (command === "setup") {
      const selected = selectPlatforms(registry, flags);
      const report = runSetup(registry, selected, { executeYes: Boolean(flags.yes) });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`一键补装官方 CLI | executed=${report.executed}`);
        for (const a of report.actions) {
          console.log(`- ${a.platformId.padEnd(22)} ${a.status.padEnd(24)} ${a.syncCmd || a.installCmd || ""}`);
        }
        if (!report.executed) console.log("\n提示：确认后追加 --yes 即可自动执行上述官方安装命令。");
      }
      process.exit(report.ok ? 0 : 1);
    }

    if (command === "open") {
      const target = positionals[0];
      if (!target) throw new Error("缺少参数 <outDir> 或 launchpad.html 路径。");
      const resolved = fs.statSync(path.resolve(target)).isDirectory()
        ? path.join(path.resolve(target), "launchpad.html")
        : path.resolve(target);
      if (!fs.existsSync(resolved)) throw new Error(`找不到一键发布台文件：${resolved}`);
      openFileInBrowser(resolved);
      if (asJson) console.log(JSON.stringify({ ok: true, opened: resolved }, null, 2));
      else console.log(`已在浏览器打开：${resolved}`);
      process.exit(0);
    }

    if (command === "inspect") {
      const targetDir = positionals[0];
      if (!targetDir) throw new Error("缺少参数 <projectDir>。");
      const { configPath, data: cfg } = loadProjectConfig(path.resolve(targetDir), flags.config);
      const info = { configPath, ...inspectProject(targetDir, cfg) };
      if (asJson) {
        console.log(JSON.stringify(info, null, 2));
      } else {
        console.log(`项目目录: ${info.projectDir}`);
        console.log(`识别类型: ${info.detectedKind}${info.isOpenGame ? " (OpenGame 模板)" : ""} (入口: ${info.entryFile || "无"})`);
        if (info.inferredTitle) console.log(`自动识别标题: ${info.inferredTitle}`);
        console.log(`文件数: ${info.fileCount} | 总大小: ${info.totalSizeMB} MB`);
        console.log(`兼容平台 (${info.compatiblePlatforms.length}): ${info.compatiblePlatforms.map((p) => p.id).join(", ")}`);
        if (info.warnings.length > 0) {
          console.log("告警:");
          for (const w of info.warnings) console.log(`  - ${w}`);
        }
      }
      process.exit(0);
    }

    if (command === "plan" || command === "pack" || command === "run") {
      const targetDir = positionals[0];
      if (!targetDir) throw new Error("缺少参数 <projectDir>。");
      const absProject = path.resolve(targetDir);
      const frozen = Object.hasOwn(flags, "release");
      if (frozen && Object.hasOwn(flags, "config") &&
          path.resolve(flags.config) !== path.join(absProject, "publish.config.json"))
        throw new Error("冻结版本不允许覆盖 --config");
      let selected = selectPlatforms(registry, flags);
      const outDir = path.resolve(flags.out || path.join(absProject, "dist-publish"));
      const execute = command === "run" && Boolean(flags.execute) && !(frozen && flags["dry-run"]);
      const confirmSubmit = execute && Boolean(flags["confirm-submit"]);
      let release, configPath, cfg, inspection, recheck;
      function inspect() {
        ({ configPath, data: cfg } = loadProjectConfig(absProject, flags.config));
        inspection = inspectProject(absProject, cfg);
      }
      if (frozen) {
        if (flags["confirm-submit"] && (!execute || !flags.platforms || flags["dry-run"]))
          throw new Error("正式提交需要 run --execute --platforms ... --confirm-submit --scope ...");
        if (Object.hasOwn(flags, "platforms")) {
          const list = String(flags.platforms).split(",").map(id => id.trim());
          if (flags.preset || list.some(id => !id) || new Set(list).size !== list.length)
            fail("BAD_PLATFORM", "冻结版本请指定不重复的平台列表，不能同时使用预设");
        }
        const ids = flags.platforms || flags.preset ? selected.map(p => p.id) : undefined;
        const prepare = () => {
          inspect();
          return prepareRelease(absProject, flags.release, ids, cfg, inspection, execute && !confirmSubmit);
        };
        release = confirmSubmit ? confirmRelease(prepare, flags.scope ?? flags["confirm-scope"]) : prepare();
        if (execute && !confirmSubmit) validateDestinations(release.destinations);
        recheck = () => {
          if (prepare().scopeDigest !== release.scopeDigest) fail("RELEASE_STALE", "发布期间目标或产物已变化");
        };
        selected = release.prepared.map(t => registry.platforms.find(p => p.id === t.platformId));
        let parent = outDir;
        while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
        const rel = path.relative(fs.realpathSync(store()), fs.realpathSync(parent));
        if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`))
          throw new Error("输出目录不能位于冻结缓存内");
      } else inspect();
      const canvasRelease = !release && command !== "plan" && selected.some(({ id }) => CANVAS_TARGET_IDS.includes(id))
        ? readCanvasRelease(inspection)
        : null;

      if (command !== "plan") fs.mkdirSync(outDir, { recursive: true });

      const results = [];
      for (const platform of selected) {
        const context = { inspection, config: cfg, outRoot: outDir, mode: command, execute, confirmSubmit, canvasRelease };
        if (!release) {
          results.push(await executeForPlatform(platform, context));
          continue;
        }
        const prepared = release.prepared.find(t => t.platformId === platform.id);
        const base = { name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl,
          releaseId: release.releaseId, ...prepared };
        if (!execute || platform.tier !== "A" || prepared.outcome !== "verified") {
          results.push({ ...base, status: command === "plan" ? "ready" : "packaged" });
          continue;
        }
        if (platform.id === "itch-io" && !confirmSubmit) {
          results.push({ ...base, status: "ready", nextAction: "需确认后才能更新 itch.io 线上频道。" });
          continue;
        }
        if (results.length) recheck();
        let finish;
        try {
          finish = claimSubmission(release, prepared);
        } catch (err) {
          if (err.code !== "ALREADY_SUBMITTED" || selected.length === 1) throw err;
          results.push({ ...base, status: "blocked", code: err.code, reason: err.message });
          continue;
        }
        let result;
        try {
          result = deliveryResult(await executeForPlatform(platform, { ...context, preparedArtifact: prepared.artifact, recheck }));
        } catch (err) {
          result = { status: "unknown", code: err.code, reason: err.message, nextAction: "请先核对平台回执。" };
        }
        results.push({ ...base, ...result, artifact: prepared.artifact, receipt: finish(result) });
      }

      const summary = {
        total: results.length,
        submitted: results.filter((r) => r.status === "submitted").length,
        uploaded: results.filter((r) => r.status === "uploaded").length,
        packaged: results.filter((r) => r.status === "packaged").length,
        manualHandoff: results.filter((r) => r.status === "manual_handoff").length,
        ready: results.filter((r) => r.status === "ready").length,
        precheckBlocked: results.filter((r) => r.status === "precheck_blocked").length,
        blocked: results.filter((r) => ["needs_cli", "needs_auth", "needs_env", "needs_config", "incompatible", "blocked", "precheck_blocked"].includes(r.status)).length,
        failed: results.filter((r) => ["failed", "rejected", "unknown"].includes(r.status) ||
          ["AUDIT_FAILED","BIND_REQUIRED","BIND_CONFLICT","BIND_UNCONFIRMED","REVIEW_REQUIRED","RELEASE_STALE"].includes(r.code)).length
      };

      const report = {
        ok: summary.failed === 0,
        ...(release && { releaseId: release.releaseId, jobId: release.jobId, scopeDigest: release.scopeDigest,
          projectId: release.projectId, releaseDigest: release.releaseDigest, checkPolicy: release.checkPolicy,
          ...(command === "plan" && { scope: release.scope, expiresAt: release.expiresAt }),
          sourceTreeSha256: release.sourceTreeSha256, metadata: release.metadata, destinations: release.destinations }),
        mode: command,
        execute,
        confirmSubmit,
        configPath,
        outDir,
        launchpadPath: null,
        generatedAt: new Date().toISOString(),
        inspection,
        summary,
        results
      };

      if (command !== "plan") {
        report.launchpadPath = writeLaunchpadHtml(outDir, report, cfg);
        report.historyPath = appendPublishHistory(outDir, report, cfg);
        fs.writeFileSync(path.join(outDir, "publish-report.json"), JSON.stringify(report, null, 2), "utf8");
        if (flags.open) openFileInBrowser(report.launchpadPath);
      }

      asJson ? console.log(JSON.stringify(report, null, 2)) : printHumanRunReport(report);
      process.exit(summary.failed > 0 ? 1 : 0);
    }

    throw new Error(`未知命令 "${command}"，请运行 --help 查看用法。`);
  } catch (err) {
    if (asJson) console.log(JSON.stringify({ ok: false, code: err.code, error: err.message }, null, 2));
    else console.error(`错误: ${err.message}`);
    process.exit(2);
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main();
}

#!/usr/bin/env node
/**
 * AI Mini-Game Multi-Platform Publisher Orchestrator
 * Zero external dependencies (Node.js 18+ built-ins only).
 * Supports: studio | list | doctor [--auth] | setup | login | scan | inspect | plan | pack | run | status | open | create-taptap-draft | xhs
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

import { VERSION, summarize, resultBucket, environmentChecks } from './publish-health.mjs';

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
  ".skill",
  ".claude",
  ".codex",
  "xhs-session.json",
  "dist-publish",
  ".studio-backup",
  ".easygame-doctor-backup",
  ".DS_Store",
  "Thumbs.db",
  "publish-report.json",
  "publish.config.json"
]);

// ============================================================================
// Pure helpers: Registry, CLI arg parsing, CRC32 & standard PKZIP writer
// ============================================================================

export function loadRegistry() {
  const raw = fs.readFileSync(REGISTRY_PATH, "utf8").replace(/^\uFEFF/, "");
  return JSON.parse(raw);
}

// Reject ambiguous consent before starting any installer or platform adapter.
const ACTION_FLAGS = new Set(["execute", "confirm-submit", "xhs-preview-confirmed", "yes", "open", "no-open", "auth", "live", "dry-run", "no-fix", "cancel", "history"]);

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

export function collectFiles(rootDir, { extraExcludes = new Set(), skipAbsDir = null } = {}) {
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

// Include effective assets outside entryDir (icons, covers, native builds) as well as
// project files. File lengths and names frame each digest; timestamps are irrelevant.
export async function publishDigest(projectDir, config) {
  const hash = crypto.createHash('sha256').update(JSON.stringify(config));
  const root = path.resolve(projectDir, config.entryDir || '.');
  const files = new Set(collectFiles(projectDir).map(f => f.absPath));
  if (root !== projectDir) for (const f of collectFiles(root)) files.add(f.absPath);
  for (const cfg of [config, ...Object.values(config.platforms || {})]) {
    for (const key of ['cover','icon','poster','firstScreen','apkPath','placeFile']) {
      if (typeof cfg?.[key] !== 'string') continue;
      const file = path.resolve(['apkPath','placeFile'].includes(key) ? root : projectDir, cfg[key]);
      if (fs.statSync(file, {throwIfNoEntry:false})?.isFile()) files.add(file);
    }
  }
  for (const name of ['.dycard/project.json','.douyin-interact-bridge-cli/project.json']) {
    const file = path.join(projectDir,name);
    if (fs.existsSync(file)) files.add(file);
  }
  for (const file of [...files].sort()) {
    hash.update(JSON.stringify(path.relative(projectDir,file)));
    const fileHash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    for await (const chunk of stream) fileHash.update(chunk);
    hash.update(fileHash.digest());
  }
  return hash.digest('hex');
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
// Safe PKZIP Extractor, Image Inspector, Xiaohongshu CSP Audit & redapp Helpers
// ============================================================================

const XHS_MIB = 1024 * 1024;
const XHS_ZIP_HARD_LIMIT = 10 * XHS_MIB;
const XHS_ZIP_RECOMMENDED_LIMIT = 2 * XHS_MIB;
const XHS_UNPACKED_HARD_LIMIT = 30 * XHS_MIB;
const XHS_SINGLE_FILE_LIMIT = 10 * XHS_MIB;
const XHS_TEXT_FILE_WARNING = 2 * XHS_MIB;
const XHS_TEXT_TOTAL_WARNING = 5 * XHS_MIB;
const XHS_ICON_MAX_BYTES = 5 * XHS_MIB;
const XHS_COVER_MAX_BYTES = 10 * XHS_MIB;
const XHS_TEXT_EXTS = new Set([".html", ".css", ".js", ".json"]);
const XHS_ALLOWED_EXTS = new Set([
  ".html", ".css", ".js", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg",
  ".woff", ".woff2", ".json", ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm", ".txt"
]);
const REDAPP_REQUIRED_HELP_TOKENS = [
  "config",
  "list",
  "status",
  "history",
  "upload",
  "preview",
  "submit",
  "edit",
  "--env",
  "--agent",
  "--dry-run",
  "--confirm"
];

export function extractZipSafe(zipBuf, destDir) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error("无效的 ZIP 归档：文件过小或非二进制 Buffer");
  }
  const minEocd = Math.max(0, zipBuf.length - 22 - 65535);
  let eocdOff = -1;
  for (let i = zipBuf.length - 22; i >= minEocd; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff === -1) {
    throw new Error("文件不是有效的 ZIP 归档（未找到 End of Central Directory）");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOff + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
  if (cdOffset + cdSize > zipBuf.length) {
    throw new Error("ZIP Central Directory 越界或已损坏");
  }

  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, { recursive: true });

  const extractedFiles = [];
  const skippedEntries = [];
  const seenNames = new Set();
  let pos = cdOffset;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`ZIP Central Directory 第 ${idx + 1} 项签名无效`);
    }
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const externalAttr = zipBuf.readUInt32LE(pos + 38);
    const localHeaderOff = zipBuf.readUInt32LE(pos + 42);
    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    const isSymlink = ((externalAttr >>> 16) & 0xf000) === 0xa000;
    if (isSymlink) {
      throw new Error(`ZIP 包含软链接，已拒绝：${rawName}`);
    }
    if (!rawName || rawName.includes("\0") || rawName.includes("\\") || rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
      throw new Error(`ZIP 包含不安全路径：${rawName}`);
    }
    const parts = rawName.split("/").filter((p) => p.length > 0);
    if (parts.some((p) => p === "." || p === "..")) {
      throw new Error(`ZIP 包含路径越界（ZIP Slip）：${rawName}`);
    }
    if (parts.some((p) => p === "__MACOSX" || p === ".DS_Store" || p.startsWith("._") || p.startsWith("."))) {
      skippedEntries.push(rawName);
      continue;
    }
    const normKey = parts.join("/") + (rawName.endsWith("/") ? "/" : "");
    if (seenNames.has(normKey)) {
      throw new Error(`ZIP 包含重复路径：${rawName}`);
    }
    seenNames.add(normKey);

    if (rawName.endsWith("/") || parts.length === 0) continue;

    const targetPath = path.resolve(absDest, ...parts);
    if (!targetPath.startsWith(absDest + path.sep)) {
      throw new Error(`ZIP 解压路径越出目标目录：${rawName}`);
    }

    if (localHeaderOff + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOff) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏：${rawName}`);
    }
    const lfhNameLen = zipBuf.readUInt16LE(localHeaderOff + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart + compSize > zipBuf.length) {
      throw new Error(`ZIP 数据段越界：${rawName}`);
    }
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = compSlice;
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`ZIP 使用不支持的压缩方法 (${method})：${rawName}`);
    }
    if (data.length !== uncompSize) {
      throw new Error(`ZIP 解压大小不匹配：${rawName}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC32 校验失败：${rawName}`);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, data);
    extractedFiles.push(parts.join("/"));
  }

  return { extractedFiles, skippedEntries };
}

export function inspectImageBasic(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    return { ok: false, format: null, sizeBytes: 0, width: 0, height: 0, error: `图片文件不存在：${abs}` };
  }
  const stat = fs.lstatSync(abs);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { ok: false, format: null, sizeBytes: 0, width: 0, height: 0, error: "图片必须是普通文件（不能为目录或软链接）" };
  }
  if (stat.size === 0) {
    return { ok: false, format: null, sizeBytes: 0, width: 0, height: 0, error: "图片文件为空（0 字节）" };
  }
  const buf = fs.readFileSync(abs);

  // PNG: 8-byte signature + IHDR chunk
  if (
    buf.length >= 24 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
    buf.toString("ascii", 12, 16) === "IHDR"
  ) {
    return {
      ok: true,
      format: "png",
      sizeBytes: stat.size,
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      error: null
    };
  }

  // JPEG: FF D8 FF + SOF0..SOF15 (excluding DHT/JPG/DAC)
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let i = 2;
    while (i < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      while (i < buf.length && buf[i] === 0xff) i += 1;
      if (i >= buf.length) break;
      const marker = buf[i];
      i += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (i + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segLen >= 7) {
          const height = buf.readUInt16BE(i + 3);
          const width = buf.readUInt16BE(i + 5);
          return { ok: true, format: "jpg", sizeBytes: stat.size, width, height, error: null };
        }
      }
      i += segLen;
    }
    return { ok: false, format: "jpg", sizeBytes: stat.size, width: 0, height: 0, error: "无法解析 JPEG 尺寸（SOF 帧缺失）" };
  }

  if (buf.length >= 6 && (buf.toString("ascii", 0, 6) === "GIF87a" || buf.toString("ascii", 0, 6) === "GIF89a")) {
    return { ok: true, format: "gif", sizeBytes: stat.size, width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), error: null };
  }
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return { ok: true, format: "webp", sizeBytes: stat.size, width: 0, height: 0, error: null };
  }
  return { ok: false, format: "unknown", sizeBytes: stat.size, width: 0, height: 0, error: "未能识别图片格式（需真实 JPG/PNG 字节头，不能仅改后缀）" };
}

export function validateXiaohongshuImage(filePath, role) {
  const info = inspectImageBasic(filePath);
  const errors = [];
  if (!info.ok) {
    errors.push(info.error || "图片无效");
    return { ok: false, ...info, errors };
  }
  if (info.format !== "png" && info.format !== "jpg") {
    errors.push(`当前图片真实格式为 ${info.format}，小红书发布${role === "icon" ? "图标" : "封面"}仅支持 JPG/JPEG/PNG`);
  }
  const maxBytes = role === "icon" ? XHS_ICON_MAX_BYTES : XHS_COVER_MAX_BYTES;
  const maxLabel = role === "icon" ? "5 MiB" : "10 MiB";
  if (info.sizeBytes > maxBytes) {
    errors.push(`${role === "icon" ? "图标" : "封面"}体积 ${(info.sizeBytes / XHS_MIB).toFixed(2)} MiB，超过小红书 ${maxLabel} 上限`);
  }
  if (info.width <= 0 || info.height <= 0) {
    errors.push("无法读取有效图片像素尺寸");
  } else if (role === "icon" && info.width !== info.height) {
    errors.push(`当前图标尺寸 ${info.width}×${info.height}，小红书要求 1:1 正方形（如 512×512）`);
  } else if (role === "cover" && info.width * 4 !== info.height * 3) {
    errors.push(`当前封面尺寸 ${info.width}×${info.height}，小红书要求 3:4 竖版比例（width*4 === height*3）`);
  }
  return { ...info, ok: errors.length === 0, errors };
}

function isXhsExcludedFile(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".map")) return true;
  if (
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
  ) {
    return true;
  }
  return false;
}

function stripJsComments(code) {
  return String(code || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1 ");
}

export function stageAndAuditXiaohongshuBundle(
  sourceRoot,
  stageDir,
  { extraExcludes = new Set(), skipAbsDir = null, autoExternalizeScripts = true } = {}
) {
  const absSource = path.resolve(sourceRoot);
  const absStage = path.resolve(stageDir);
  fs.mkdirSync(absStage, { recursive: true });

  const sourceFiles = collectFiles(absSource, { extraExcludes, skipAbsDir });
  const excludedForXhs = [];
  const stagedRelPaths = new Set();

  for (const f of sourceFiles) {
    const baseName = path.basename(f.relPath);
    if (isXhsExcludedFile(baseName)) {
      excludedForXhs.push(f.relPath);
      continue;
    }
    const dest = path.join(absStage, ...f.relPath.split("/"));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.absPath, dest);
    fs.utimesSync(dest, f.mtime, f.mtime);
    stagedRelPaths.add(f.relPath);
  }

  const errors = [];
  const warnings = [];
  const autoFixes = [];
  const sdkUsage = { rewardAuthor: "unused", ai_chat: "unused", apiCloudStore: "unused" };
  const sdkEvidence = { rewardAuthor: [], ai_chat: [], apiCloudStore: [] };

  if (excludedForXhs.length > 0) {
    autoFixes.push(`已自动过滤 ${excludedForXhs.length} 个构建配置/SourceMap 文件（如 ${excludedForXhs.slice(0, 3).join(", ")}）`);
  }

  const indexStagePath = path.join(absStage, "index.html");
  if (!fs.existsSync(indexStagePath)) {
    errors.push("根目录缺少 index.html（小红书小工具要求 ZIP 根目录直接包含 index.html）");
  } else {
    const indexMtime = fs.statSync(indexStagePath).mtime;
    let html = fs.readFileSync(indexStagePath, "utf8");
    let inlineCounter = 0;
    let extractedCount = 0;
    let hasInlineScriptUnfixed = false;
    let hasModuleScript = false;

    const updatedHtml = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (fullMatch, attrs = "", body = "") => {
      const hasSrc = /\bsrc\s*=/i.test(attrs);
      const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const scriptType = typeMatch ? (typeMatch[1] ?? typeMatch[2] ?? typeMatch[3] ?? "").trim().toLowerCase() : "";

      if (scriptType === "module") {
        hasModuleScript = true;
        return fullMatch;
      }
      if (hasSrc) {
        return fullMatch;
      }
      // Preserve non-JS data blocks (WebGL shaders, JSON data, importmap, templates)
      if (scriptType && scriptType !== "text/javascript" && scriptType !== "application/javascript") {
        return fullMatch;
      }
      if (!body.trim()) {
        return fullMatch;
      }
      if (!autoExternalizeScripts) {
        hasInlineScriptUnfixed = true;
        return fullMatch;
      }

      inlineCounter += 1;
      let scriptRel = `xhs-inline-${inlineCounter}.js`;
      while (stagedRelPaths.has(scriptRel) || fs.existsSync(path.join(absStage, scriptRel))) {
        inlineCounter += 1;
        scriptRel = `xhs-inline-${inlineCounter}.js`;
      }
      const scriptAbsPath = path.join(absStage, scriptRel);
      fs.writeFileSync(scriptAbsPath, body.replace(/^\r?\n/, ""), "utf8");
      fs.utimesSync(scriptAbsPath, indexMtime, indexMtime);
      stagedRelPaths.add(scriptRel);
      extractedCount += 1;

      const cleanedAttrs = attrs.trim();
      const attrPart = cleanedAttrs ? ` ${cleanedAttrs}` : "";
      return `<script${attrPart} src="./${scriptRel}"></script>`;
    });

    if (extractedCount > 0) {
      fs.writeFileSync(indexStagePath, updatedHtml, "utf8");
      fs.utimesSync(indexStagePath, indexMtime, indexMtime);
      html = updatedHtml;
      autoFixes.push(`已自动将 index.html 中 ${extractedCount} 段内联 <script> 外置为独立 .js 文件以适配小红书容器 CSP（script-src 不允许 unsafe-inline）`);
    }
    if (hasInlineScriptUnfixed) {
      warnings.push("index.html 含内联 <script>：小红书容器 CSP 禁止内联脚本，须外置为 <script src=\"./app.js\">。");
    }
    if (hasModuleScript) {
      warnings.push("检测到 <script type=\"module\">：小红书离线 ZIP 容器不支持 ES Module 相对 import，建议打包为经典脚本 <script src=\"./app.js\">。");
    }
    if (/\son(?:click|dblclick|touchstart|touchend|touchmove|pointerdown|pointerup|mousedown|mouseup|change|submit|input|keydown|keyup|load|error)\s*=/i.test(html)) {
      warnings.push("index.html 含行内事件属性（如 onclick=）：小红书容器 CSP 会拦截行内事件，请改用 addEventListener。");
    }
    if (/javascript\s*:/i.test(html)) {
      warnings.push("index.html 含 javascript: URI，会被小红书容器 CSP 拦截。");
    }
    if (/<base\s+href/i.test(html)) {
      warnings.push("index.html 含 <base href>，小红书真机容器禁止使用 <base href>。");
    }
    if (/<iframe\b|<object\b/i.test(html)) {
      warnings.push("index.html 含 <iframe> 或 <object>，小红书小工具容器禁止嵌入 iframe/object。");
    }
    if (/<meta[^>]+http-equiv\s*=\s*["']?Content-Security-Policy["']?/i.test(html)) {
      warnings.push("index.html 含自定义 CSP <meta>，小红书容器由平台统一管理安全策略，请移除自建 CSP。");
    }
    if (/\b(?:src|href)\s*=\s*["']\/(?!\/)/i.test(html)) {
      warnings.push("index.html 含根绝对路径引用（如 /assets/...），小红书离线包须全部使用相对路径（./assets/...）。");
    }
  }

  const finalFiles = collectFiles(absStage);
  let unpackedTotal = 0;
  let textTotal = 0;
  let htmlCount = 0;
  const unsupportedExts = new Set();
  const forbiddenApiHits = new Set();
  let hasEsModuleSyntax = false;
  let hasDynamicExecOrWasm = false;

  const forbiddenPatterns = [
    ["fetch()", /\bfetch\s*\(/],
    ["XMLHttpRequest", /\bXMLHttpRequest\b/],
    ["WebSocket", /\bnew\s+WebSocket\s*\(/],
    ["EventSource", /\bnew\s+EventSource\s*\(/],
    ["RTCPeerConnection", /\bnew\s+RTCPeerConnection\s*\(/],
    ["Web Worker", /\bnew\s+(?:Shared)?Worker\s*\(/],
    ["Service Worker", /\bnavigator\.serviceWorker\b/],
    ["Geolocation", /\bnavigator\.geolocation\b/],
    ["Clipboard API", /\bnavigator\.clipboard\b|document\.execCommand\s*\(\s*["'](?:copy|cut|paste)["']/],
    ["window.open/prompt", /\bwindow\.(?:open|prompt)\s*\(/],
    ["requestFullscreen", /\b(?:webkit)?requestFullscreen\b/i]
  ];

  for (const f of finalFiles) {
    unpackedTotal += f.size;
    const ext = path.extname(f.relPath).toLowerCase();
    if (ext === ".html") htmlCount += 1;
    if (ext && !XHS_ALLOWED_EXTS.has(ext)) {
      unsupportedExts.add(ext);
    }
    if (f.size > XHS_SINGLE_FILE_LIMIT) {
      errors.push(`${f.relPath} 体积 ${(f.size / XHS_MIB).toFixed(2)} MiB，超过小红书单文件 10 MiB 上限`);
    }
    if (XHS_TEXT_EXTS.has(ext)) {
      textTotal += f.size;
      if (f.size > XHS_TEXT_FILE_WARNING) {
        warnings.push(`${f.relPath} 文本体积 ${(f.size / XHS_MIB).toFixed(2)} MiB（> 2 MiB），请检查首屏解析与内存开销。`);
      }
    }
    if ((ext === ".js" || ext === ".html") && f.size <= 3 * XHS_MIB) {
      const rawContent = fs.readFileSync(f.absPath, "utf8");
      const code = ext === ".js" ? stripJsComments(rawContent) : rawContent;
      if (ext === ".js") {
        if (/\bimport\s+(?:[\w*{]|["'])|\bexport\s+(?:default|const|let|var|function|class|\{)/.test(code)) {
          hasEsModuleSyntax = true;
        }
        if (/\beval\s*\(|\bnew\s+Function\s*\(|\bWebAssembly\b/.test(code)) {
          hasDynamicExecOrWasm = true;
        }
        for (const [label, regex] of forbiddenPatterns) {
          if (regex.test(code)) forbiddenApiHits.add(label);
        }
      }
      // Track Xiaohongshu SDK capabilities for pre-preview graded guidance
      if (/\bxhs\.miniTool\.rewardAuthor\b/.test(code)) {
        sdkUsage.rewardAuthor = "used";
        sdkEvidence.rewardAuthor.push(f.relPath);
      } else if (sdkUsage.rewardAuthor === "unused" && /\bxhs\.miniTool\s*\[/.test(code)) {
        sdkUsage.rewardAuthor = "unknown";
      }
      if (/\bxhs\.AI\.createModel\b/.test(code)) {
        sdkUsage.ai_chat = "used";
        sdkEvidence.ai_chat.push(f.relPath);
      } else if (sdkUsage.ai_chat === "unused" && /\bxhs\.AI\s*\[/.test(code)) {
        sdkUsage.ai_chat = "unknown";
      }
      if (/\bxhs\.miniTool\.(?:submitScore|getRankList|getMyRank)\b/.test(code)) {
        sdkUsage.apiCloudStore = "used";
        sdkEvidence.apiCloudStore.push(f.relPath);
      } else if (sdkUsage.apiCloudStore === "unused" && /\bxhs\.miniTool\s*\[/.test(code)) {
        sdkUsage.apiCloudStore = "unknown";
      }
    }
  }

  if (unpackedTotal > XHS_UNPACKED_HARD_LIMIT) {
    errors.push(`解压后总体积 ${(unpackedTotal / XHS_MIB).toFixed(2)} MiB，超过小红书 30 MiB 硬性上限`);
  }
  if (textTotal > XHS_TEXT_TOTAL_WARNING) {
    warnings.push(`HTML/CSS/JS/JSON 文本总体积 ${(textTotal / XHS_MIB).toFixed(2)} MiB（> 5 MiB），请避免在包内塞入大型静态数据库或长 Base64。`);
  }
  if (htmlCount > 1) {
    warnings.push(`检测到 ${htmlCount} 个 .html 文件，小红书小工具建议单页应用（仅保留根目录 index.html）。`);
  }
  if (unsupportedExts.size > 0) {
    warnings.push(`包内包含非常规扩展名（${Array.from(unsupportedExts).join(", ")}），请确认符合小红书小工具文件类型规范。`);
  }
  if (hasEsModuleSyntax) {
    warnings.push("JS 代码中检测到 ES Module import/export 语法，小红书离线容器要求经典脚本格式。");
  }
  if (hasDynamicExecOrWasm) {
    warnings.push("JS 代码中检测到 eval / new Function / WebAssembly，小红书容器 CSP 禁止动态代码执行与 WASM。");
  }
  if (forbiddenApiHits.size > 0) {
    warnings.push(`检测到小红书离线容器受限 Web API：${Array.from(forbiddenApiHits).join("、")}，真机运行可能被拦截或报错。`);
  }

  return {
    ok: errors.length === 0,
    fileCount: finalFiles.length,
    unpackedBytes: unpackedTotal,
    textBytes: textTotal,
    autoFixes,
    errors,
    warnings,
    sdkUsage,
    sdkEvidence
  };
}

export function parseRedappOutput(stdout = "", stderr = "") {
  const combined = `${stdout || ""}\n${stderr || ""}`;
  const lines = combined.split(/\r?\n/);
  const prompts = [];
  const results = [];
  let lastProgress = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("PROMPT:")) {
      try { prompts.push(JSON.parse(line.slice("PROMPT:".length))); } catch { /* ignore */ }
    } else if (line.startsWith("RESULT_JSON:")) {
      try { results.push(JSON.parse(line.slice("RESULT_JSON:".length))); } catch { /* ignore */ }
    } else if (line.startsWith("UPLOAD_PROGRESS:")) {
      const n = Number(line.slice("UPLOAD_PROGRESS:".length).trim());
      if (Number.isFinite(n)) lastProgress = n;
    }
  }
  return {
    result: results.length > 0 ? results[results.length - 1] : null,
    results,
    prompts,
    lastProgress
  };
}

export function validateRedappHelpText(helpText) {
  const text = String(helpText || "");
  const missing = REDAPP_REQUIRED_HELP_TOKENS.filter((token) => !text.includes(token));
  return { ok: missing.length === 0, missing };
}

function buildRedappEnvArgs(platCfg = {}) {
  const envName = String(platCfg.env || process.env.REDAPP_ENV || "prod").trim().toLowerCase();
  if (envName !== "prod" && envName !== "beta") {
    throw new Error(`小红书 --env 仅支持 prod 或 beta，当前值：${envName}`);
  }
  const envArgs = envName === "beta" ? ["--env", "beta"] : [];
  const apiBase = platCfg.apiBase ? String(platCfg.apiBase).trim() : "";
  const apiBaseArgs = apiBase ? ["--api-base", apiBase] : [];
  return { envName, envArgs, apiBase, apiBaseArgs };
}

function resolveRedappSource(platCfg = {}) {
  return String(platCfg.source || process.env.REDAPP_SOURCE || "thirdAgent").trim() || "thirdAgent";
}

function buildXiaohongshuGuidance(audit, configData = null, platCfg = {}) {
  const lines = [];
  const cfg = configData?.configs || {};
  const canSetPaid = cfg.canSetPaid === "true";
  const canSetReward = cfg.canSetReward === "true";
  const selectable = Array.isArray(configData?.advancedAbilityOptions)
    ? configData.advancedAbilityOptions.filter((o) => o && o.showOption === true)
    : [];
  const selectableCodes = new Set(selectable.map((o) => o.code));

  // 1. Paid setting is always strong-reminded on line 1
  if (platCfg.paySetting?.payMode === 1) {
    lines.push(`【付费设置】当前配置为付费 ${platCfg.paySetting.price} 元${canSetPaid ? `（允许区间 ${cfg.minPrice || "?"}-${cfg.maxPrice || "?"} 元）` : "（注意：当前账号配置未开放付费）"}。`);
  } else if (canSetPaid) {
    lines.push(`【付费设置】请确认本次免费还是付费（默认免费；如付费可在 platforms.xiaohongshu-widget.paySetting 配置 ${cfg.minPrice || "0.1"}-${cfg.maxPrice || "100"} 元）。`);
  } else {
    lines.push("【付费设置】默认免费（当前配置未开放付费或尚未拉取价格区间）。");
  }

  // 2. Strong reminders for used / unknown SDK capabilities
  const unusedAvailable = [];
  if (audit.sdkUsage.apiCloudStore === "used") {
    const locs = (audit.sdkEvidence.apiCloudStore || []).join(", ") || "代码包";
    lines.push(`【排行榜】检测到 ${locs} 调用了排行榜 SDK（submitScore/getRankList/getMyRank），未开启可能导致成绩无法上榜；开启排行榜将自动勾选「用户头像和昵称」权限（apiCloudStore）。`);
  } else if (audit.sdkUsage.apiCloudStore === "unknown") {
    lines.push("【排行榜】代码中存在动态调用 xhs.miniTool[...]，无法自动确认是否使用排行榜，请在送审前人工核对。");
  } else if (selectableCodes.has("apiCloudStore")) {
    unusedAvailable.push("排行榜");
  }

  if (audit.sdkUsage.ai_chat === "used") {
    const locs = (audit.sdkEvidence.ai_chat || []).join(", ") || "代码包";
    lines.push(`【AI 对话】检测到 ${locs} 调用了 xhs.AI.createModel()，未开启 ai_chat 能力可能导致平台对话不可用。`);
  } else if (audit.sdkUsage.ai_chat === "unknown") {
    lines.push("【AI 对话】代码中存在动态调用 xhs.AI[...]，无法自动确认是否使用 AI 对话，请人工核对。");
  } else if (selectableCodes.has("ai_chat")) {
    unusedAvailable.push("AI 对话");
  }

  if (audit.sdkUsage.rewardAuthor === "used") {
    const locs = (audit.sdkEvidence.rewardAuthor || []).join(", ") || "代码包";
    lines.push(`【赞赏】检测到 ${locs} 调用了 xhs.miniTool.rewardAuthor()，未开启赞赏可能导致无法调起赞赏面板。`);
  } else if (audit.sdkUsage.rewardAuthor === "unknown") {
    lines.push("【赞赏】代码中存在动态调用 xhs.miniTool[...]，无法自动确认是否使用赞赏，请人工核对。");
  } else if (canSetReward) {
    unusedAvailable.push("赞赏");
  }

  if (unusedAvailable.length > 0) {
    lines.push(`可选高级功能：${unusedAvailable.join("、")}（代码未调用，按需在 publish.config.json 配置即可）。`);
  }
  return lines;
}

function runRedappTwoPhaseWrite(binPath, baseArgs, { confirmExtraArgs = [], cwd = process.cwd(), timeoutMs = 180000 } = {}) {
  const dryRes = runCommandSafe(binPath, [...baseArgs, "--dry-run", "--agent"], { cwd, timeoutMs });
  const dryParsed = parseRedappOutput(dryRes.stdout, dryRes.stderr);
  if (dryRes.exitCode !== 0 || dryParsed.result?.status !== "dry_run" || !dryParsed.result?.plan?.planHash) {
    return {
      ok: false,
      phase: "dry-run",
      outcomeUnknown: false,
      dryRunPlan: dryParsed.result?.plan || null,
      res: dryRes,
      parsed: dryParsed
    };
  }
  const plan = dryParsed.result.plan;
  const confirmRes = runCommandSafe(
    binPath,
    [...baseArgs, "--confirm", plan.planHash, ...confirmExtraArgs, "--agent"],
    { cwd, timeoutMs }
  );
  const confirmParsed = parseRedappOutput(confirmRes.stdout, confirmRes.stderr);
  const outcomeUnknown = confirmParsed.result?.code === "OUTCOME_UNKNOWN";
  const ok =
    confirmRes.exitCode === 0 &&
    !outcomeUnknown &&
    (confirmParsed.result?.status === "ok" || confirmParsed.result?.status === "submitted");
  return {
    ok,
    phase: "confirm",
    outcomeUnknown,
    dryRunPlan: plan,
    res: confirmRes,
    parsed: confirmParsed
  };
}

function readXhsSession(sessionPath) {
  if (!fs.existsSync(sessionPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(sessionPath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function writeXhsSessionAtomic(sessionPath, data) {
  const dir = path.dirname(sessionPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.xhs-session.${process.pid}.${Date.now()}.tmp`);
  const payload = { ...data, updatedAt: new Date().toISOString() };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, sessionPath);
  return sessionPath;
}

function downloadUrlBuffer(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        downloadUrlBuffer(nextUrl, redirects - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`下载失败 HTTP ${res.statusCode}: ${url}`));
        return;
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("timeout", () => req.destroy(new Error(`下载超时（30s）：${url}`)));
    req.on("error", reject);
  });
}

function dirsContentEqual(dirA, dirB) {
  if (!fs.existsSync(dirA) || !fs.existsSync(dirB)) return false;
  const filesA = collectFiles(dirA);
  const filesB = collectFiles(dirB);
  if (filesA.length !== filesB.length) return false;
  for (let i = 0; i < filesA.length; i += 1) {
    if (filesA[i].relPath !== filesB[i].relPath) return false;
    if (filesA[i].size !== filesB[i].size) return false;
    const bufA = fs.readFileSync(filesA[i].absPath);
    const bufB = fs.readFileSync(filesB[i].absPath);
    if (!bufA.equals(bufB)) return false;
  }
  return true;
}

function installSkillDirWithBackup(sourceDir, targetBaseDir, skillName) {
  const destDir = path.join(targetBaseDir, skillName);
  fs.mkdirSync(targetBaseDir, { recursive: true });
  if (fs.existsSync(destDir)) {
    if (dirsContentEqual(sourceDir, destDir)) {
      return { skillName, destDir, status: "skipped_identical", backupPath: null };
    }
    const backupRoot = path.join(os.homedir(), ".skillhub-upload", "skill-backups");
    fs.mkdirSync(backupRoot, { recursive: true });
    const backupPath = path.join(backupRoot, `${skillName}-${Date.now()}`);
    fs.cpSync(destDir, backupPath, { recursive: true });
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.cpSync(sourceDir, destDir, { recursive: true });
    return { skillName, destDir, status: "updated", backupPath };
  }
  fs.cpSync(sourceDir, destDir, { recursive: true });
  return { skillName, destDir, status: "installed", backupPath: null };
}

async function syncXiaohongshuCompanionSkills(platform, redappBinPath, { targetDir = null } = {}) {
  const targets = targetDir
    ? [path.resolve(targetDir)]
    : [
        path.join(os.homedir(), ".agents", "skills"),
        ...(fs.existsSync(path.join(os.homedir(), ".claude")) ? [path.join(os.homedir(), ".claude", "skills")] : [])
      ];
  const results = [];
  const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "xhs-skills-"));

  try {
    // 1. Install redapp-cli from installed redskillhub-upload package first, falling back to official URL
    let redappSkillSrc = null;
    if (redappBinPath && fs.existsSync(redappBinPath)) {
      try {
        const realBin = fs.realpathSync(redappBinPath);
        const candidate = path.resolve(path.dirname(realBin), "..", "..", "skills", "redapp-cli");
        if (fs.existsSync(path.join(candidate, "SKILL.md"))) {
          redappSkillSrc = candidate;
        }
      } catch { /* ignore */ }
    }
    if (!redappSkillSrc && platform?.cli?.officialSkillUrls?.["redapp-cli"]) {
      try {
        const buf = await downloadUrlBuffer(platform.cli.officialSkillUrls["redapp-cli"]);
        const extractDir = path.join(tmpStage, "redapp-extract");
        extractZipSafe(buf, extractDir);
        const candidate = path.join(extractDir, "redapp-cli");
        if (fs.existsSync(path.join(candidate, "SKILL.md"))) {
          redappSkillSrc = candidate;
        }
      } catch (err) {
        results.push({ skillName: "redapp-cli", status: "download_failed", error: err.message });
      }
    }
    if (redappSkillSrc) {
      for (const base of targets) {
        results.push(installSkillDirWithBackup(redappSkillSrc, base, "redapp-cli"));
      }
    }

    // 2. Install minitool-zip-builder from official URL (optional, non-fatal if offline)
    const minitoolUrl = platform?.cli?.officialSkillUrls?.["minitool-zip-builder"];
    if (minitoolUrl) {
      try {
        const buf = await downloadUrlBuffer(minitoolUrl);
        const extractDir = path.join(tmpStage, "minitool-extract");
        extractZipSafe(buf, extractDir);
        const candidate = path.join(extractDir, "minitool-zip-builder");
        if (fs.existsSync(path.join(candidate, "SKILL.md"))) {
          for (const base of targets) {
            results.push(installSkillDirWithBackup(candidate, base, "minitool-zip-builder"));
          }
        }
      } catch (err) {
        results.push({ skillName: "minitool-zip-builder", status: "download_skipped", error: err.message });
      }
    }
  } finally {
    try { fs.rmSync(tmpStage, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return results;
}

function runRedappLoginInteractive(binPath, envArgs = [], { timeoutMs = 300000, streamPromptToStderr = true } = {}) {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const ext = path.extname(binPath).toLowerCase();
    const useShell = isWin && (ext === ".cmd" || ext === ".bat");
    const args = ["login", ...envArgs, "--agent"];
    const child = spawn(binPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: useShell
    });

    let stdout = "";
    let stderr = "";
    let lineBuf = "";
    let settled = false;
    const prompts = [];

    const finish = (exitCode, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const parsed = parseRedappOutput(stdout, stderr);
      resolve({
        exitCode: typeof exitCode === "number" ? exitCode : -1,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        error,
        prompts: prompts.length > 0 ? prompts : parsed.prompts,
        result: parsed.result
      });
    };

    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      finish(-1, `小红书登录等待超时（${Math.round(timeoutMs / 1000)}s），可重新运行恢复轮询或运行 redapp login --cancel --agent 取消`);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      lineBuf += chunk;
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() || "";
      for (const raw of parts) {
        const line = raw.trim();
        if (line.startsWith("PROMPT:")) {
          try {
            const p = JSON.parse(line.slice("PROMPT:".length));
            prompts.push(p);
            if (streamPromptToStderr) {
              process.stderr.write(
                `\n[小红书登录授权] 请用小红书 App 扫描二维码：${p.qrCodePath || "(无本地图片)"}\n` +
                `若无法扫码，请在手机浏览器打开：${p.authorizeH5Url || p.authorizeUrl || "(无链接)"}\n` +
                `授权码：${p.userCode || "(无)"}（有效约 ${Math.max(1, Math.ceil(Number(p.expiresInSeconds || 600) / 60))} 分钟）\n\n`
              );
            }
          } catch { /* ignore */ }
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => finish(-1, err.message));
    child.on("close", (code) => finish(code));
  });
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
    path.join(os.homedir(), ".codex", "skills", skillName, "SKILL.md"),
    path.join(process.cwd(), ".agents", "skills", skillName, "SKILL.md"),
    path.join(process.cwd(), ".claude", "skills", skillName, "SKILL.md"),
    path.join(process.cwd(), ".codex", "skills", skillName, "SKILL.md"),
    path.join(process.cwd(), ".skill", skillName, "SKILL.md")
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

  const webRoot = detectedKind === "h5-web" ? path.dirname(path.join(effectiveRoot, entryFile)) : null;
  const packageRoot = webRoot || effectiveRoot;
  const extraExcludes = new Set(Array.isArray(config.exclude) ? config.exclude : []);
  const files = collectFiles(packageRoot, { extraExcludes });
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);

  const externalUrls = new Set();
  let hasYtGameSdk = false;
  let hasDySdk = false;
  let hasCrazyGamesSdk = false;
  let hasTelegramSdk = false;
  let hasXhsSdk = false;
  let hasInlineScript = false;
  let hasFeedDetailSplit = false;
  let coverCandidate = null;
  let hasWebpCover = false;
  let webpAssetCount = 0;
  let indexHtmlBytes = 0;
  let inferredTitle = null;
  let inferredSummary = null;

  // Preserve metadata, OpenGame detection, and cover lookup across packageRoot / effectiveRoot / projectDir.
  const metaRoots = [...new Set([packageRoot, effectiveRoot, absDir])];
  const metaEntrySet = new Set();
  for (const dir of metaRoots) {
    try {
      for (const name of fs.readdirSync(dir)) metaEntrySet.add(name);
    } catch { /* ignore unreadable dir */ }
  }

  // Detect OpenGame template structure (DESIGN.md / game.json / cover.webp / sdk.js / heroes|skins|themes)
  const hasDesignMd = metaEntrySet.has("DESIGN.md");
  const hasGameJson = metaEntrySet.has("game.json");
  const hasSdkJs = metaEntrySet.has("sdk.js");
  const hasOpenGameDirs = metaEntrySet.has("heroes") || metaEntrySet.has("skins") || metaEntrySet.has("themes");
  const isOpenGame =
    detectedKind === "h5-web" &&
    ((hasDesignMd && (hasGameJson || hasSdkJs || metaEntrySet.has("cover.webp") || hasOpenGameDirs)) ||
      (hasGameJson && (hasSdkJs || metaEntrySet.has("cover.webp") || hasOpenGameDirs)));

  if (hasGameJson) {
    for (const dir of metaRoots) {
      const gameJsonPath = path.join(dir, "game.json");
      if (!fs.statSync(gameJsonPath, { throwIfNoEntry: false })?.isFile()) continue;
      try {
        const gj = JSON.parse(fs.readFileSync(gameJsonPath, "utf8").replace(/^\uFEFF/, ""));
        if (typeof gj.title === "string" && gj.title.trim()) inferredTitle = gj.title.trim();
        else if (typeof gj.name === "string" && gj.name.trim()) inferredTitle = gj.name.trim();
        if (typeof gj.description === "string" && gj.description.trim()) inferredSummary = gj.description.trim();
        else if (typeof gj.summary === "string" && gj.summary.trim()) inferredSummary = gj.summary.trim();
      } catch { /* ignore malformed game.json */ }
      break;
    }
  }

  if (hasDesignMd && (!inferredTitle || !inferredSummary)) {
    for (const dir of metaRoots) {
      const designPath = path.join(dir, "DESIGN.md");
      if (!fs.statSync(designPath, { throwIfNoEntry: false })?.isFile()) continue;
      try {
        const md = fs.readFileSync(designPath, "utf8").replace(/^\uFEFF/, "");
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
      break;
    }
  }

  // Cover paths are resolved relative to projectDir by downstream publishers & Studio.
  const coverRoots = [...new Set([absDir, effectiveRoot, packageRoot])];
  const findTopLevelFile = (roots, candidates) => {
    for (const candidate of candidates) {
      for (const dir of roots) {
        let entries;
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        const match = entries.find((e) => e.isFile() && e.name.toLowerCase() === candidate);
        if (match) return path.join(dir, match.name);
      }
    }
    return null;
  };
  const primaryCoverAbs =
    findTopLevelFile(coverRoots, ["cover.png", "cover.jpg", "cover.jpeg"]) ||
    findTopLevelFile(coverRoots, ["icon.png"]);
  const webpCoverAbs = findTopLevelFile(coverRoots, ["cover.webp"]);
  hasWebpCover = Boolean(webpCoverAbs);
  if (primaryCoverAbs) {
    coverCandidate = path.relative(absDir, primaryCoverAbs).replace(/\\/g, "/");
  } else if (webpCoverAbs) {
    coverCandidate = path.relative(absDir, webpCoverAbs).replace(/\\/g, "/");
  }

  for (const f of files) {
    const lower = f.relPath.toLowerCase();
    const isEntryHtml = detectedKind === "h5-web" && lower === "index.html";
    if (isEntryHtml) {
      indexHtmlBytes = f.size;
    }
    if (lower.endsWith(".webp")) {
      webpAssetCount += 1;
    }
    if (lower.includes("scenes/feed.js") || lower.includes("scenes/detail.js")) {
      hasFeedDetailSplit = true;
    }
    if (
      (lower.endsWith(".html") || lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".css")) &&
      f.size <= 2 * 1024 * 1024
    ) {
      const content = fs.readFileSync(f.absPath, "utf8");
      if (!inferredTitle && isEntryHtml) {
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
      if (/\bxhs\.(?:miniTool|AI)\b/.test(content)) hasXhsSdk = true;
      if (isEntryHtml && /<script(?![^>]*\bsrc\s*=)(?![^>]*\btype\s*=\s*["']?(?:application\/json|importmap|x-shader|text\/template))[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(content)) {
        hasInlineScript = true;
      }
    }
  }

  const registry = loadRegistry();
  const compatiblePlatforms = registry.platforms
    .filter((p) => p.acceptedProjectKinds.includes(detectedKind))
    .map((p) => ({ id: p.id, name: p.name, tier: p.tier }));

  const warnings = [];
  if (externalUrls.size > 0) {
    warnings.push(`检测到 ${externalUrls.size} 个外部 URL 引用，YouTube Playables / 抖音 / 小红书等平台通常要求资源完全离线化。`);
  }
  if (hasWebpCover && coverCandidate && path.posix.basename(coverCandidate).toLowerCase() === "cover.webp" && !config.cover) {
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
    webRoot,
    packageRoot,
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
      hasXhsSdk,
      hasInlineScript,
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
  let effectiveRoot = dirPath;
  let extraExcludes = new Set();
  try {
    const { data: cfg } = loadProjectConfig(dirPath);
    if (Array.isArray(cfg.exclude)) extraExcludes = new Set(cfg.exclude);
    if (typeof cfg.entryDir === "string" && cfg.entryDir.trim()) {
      const candidate = path.resolve(dirPath, cfg.entryDir);
      const rel = path.relative(dirPath, candidate);
      if (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)) {
        if (fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
          effectiveRoot = candidate;
        }
      }
    }
  } catch { /* ignore invalid optional config during directory scan */ }

  let entries;
  try {
    entries = fs.readdirSync(effectiveRoot);
  } catch {
    return null;
  }
  const set = new Set(entries);
  if (fs.existsSync(path.join(dirPath, ".dycard", "project.json"))) {
    return { detectedKind: "douyin-interest-card", entryFile: ".dycard/project.json", packageRoot: effectiveRoot, extraExcludes };
  }
  if (set.has("game.js") && set.has("game.json") && set.has("project.config.json")) {
    return { detectedKind: "douyin-xiaozhan-standard", entryFile: "game.js", packageRoot: effectiveRoot, extraExcludes };
  }
  const rbxl = entries.find((f) => f.endsWith(".rbxl") || f.endsWith(".rbxlx"));
  if (rbxl) return { detectedKind: "roblox-place", entryFile: rbxl, packageRoot: effectiveRoot, extraExcludes };
  const apk = entries.find((f) => f.endsWith(".apk"));
  if (apk) return { detectedKind: "meta-apk", entryFile: apk, packageRoot: effectiveRoot, extraExcludes };
  if (set.has("project.godot")) return { detectedKind: "godot", entryFile: "project.godot", packageRoot: effectiveRoot, extraExcludes };
  const laya = entries.find((f) => f.endsWith(".laya"));
  if (laya) return { detectedKind: "laya", entryFile: laya, packageRoot: effectiveRoot, extraExcludes };
  if (fs.existsSync(path.join(effectiveRoot, "ProjectSettings", "ProjectVersion.txt"))) {
    return { detectedKind: "unity", entryFile: "ProjectSettings/ProjectVersion.txt", packageRoot: effectiveRoot, extraExcludes };
  }
  const webEntry = findWebEntry(effectiveRoot);
  if (webEntry) {
    return {
      detectedKind: "h5-web",
      entryFile: webEntry,
      packageRoot: path.dirname(path.join(effectiveRoot, webEntry)),
      extraExcludes
    };
  }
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
        const files = collectFiles(detected.packageRoot || dir, { extraExcludes: detected.extraExcludes || new Set() });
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

  if (platform.id === "xiaohongshu-widget") {
    const { envArgs } = buildRedappEnvArgs();
    const helpRes = runCommandSafe(binPath, ["--help", ...envArgs, "--agent"], { timeoutMs: 15000 });
    const proto = validateRedappHelpText(`${helpRes.stdout}\n${helpRes.stderr}`);
    if (helpRes.exitCode !== 0 || !proto.ok) {
      return {
        status: "protocol_incompatible",
        loggedIn: false,
        detail: `redapp 命令协议不兼容（缺少：${proto.missing.join(", ")}），请升级 redskillhub-upload`
      };
    }
    const res = runCommandSafe(binPath, ["whoami", ...envArgs, "--agent"], { timeoutMs: 15000 });
    const parsed = parseRedappOutput(res.stdout, res.stderr);
    const creds = parsed.result?.credentials;
    if (res.exitCode === 0 && creds?.loggedIn) {
      const refExp = Number(creds.refreshExpireTimeMs || 0);
      if (Number.isFinite(refExp) && refExp > 0 && refExp <= Date.now()) {
        return {
          status: "not_logged_in",
          loggedIn: false,
          detail: "登录凭证已过期（运行 `redapp login --agent` 或 `node publish.mjs login --platforms xiaohongshu-widget`）"
        };
      }
      const account = creds.userId
        ? `user:${creds.userId}`
        : (creds.openId ? `openId:${String(creds.openId).slice(0, 10)}…` : "已登录小红书创作者账号");
      return {
        status: "logged_in",
        loggedIn: true,
        account,
        openId: creds.openId || null,
        userId: creds.userId || null,
        scope: creds.scope || null
      };
    }
    return {
      status: "not_logged_in",
      loggedIn: false,
      detail: "未登录（运行 `redapp login --agent` 或 `node publish.mjs login --platforms xiaohongshu-widget`）"
    };
  }

  return { status: "web_portal", loggedIn: null, detail: "网页后台登录" };
}

export function runDoctor(registry, platforms, { checkAuth = false, configuredKeys = [] } = {}) {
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
      const present = configuredKeys.includes(key) || Boolean(process.env[key]?.trim());
      envStatus[key] = present ? "set" : "missing";
      if (!present) missingEnv.push(key);
    }

    const companionSkillPath = checkCompanionSkill(p.companionSkill);
    const companionSkillsStatus = Array.isArray(p.companionSkills)
      ? p.companionSkills.map((name) => ({ name, path: checkCompanionSkill(name) }))
      : (p.companionSkill ? [{ name: p.companionSkill, path: companionSkillPath }] : []);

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
      companionSkills: companionSkillsStatus,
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

async function runLoginHelper(registry, platforms, { dryRun = false } = {}) {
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
    else if (item.id === "xiaohongshu-widget") {
      const { envArgs } = buildRedappEnvArgs();
      loginArgs = ["login", ...envArgs, "--agent"];
    }

    if (dryRun) {
      actions.push({ platformId: item.id, name: item.name, status: "planned_login", command: `${item.uploadCli?.name || binPath} ${loginArgs.join(" ")}` });
    } else if (item.id === "xiaohongshu-widget") {
      const { envArgs } = buildRedappEnvArgs();
      const res = await runRedappLoginInteractive(binPath, envArgs, { timeoutMs: 300000, streamPromptToStderr: true });
      const ok = res.exitCode === 0 && res.result?.status === "ok" && Boolean(res.result?.credentials?.loggedIn);
      actions.push({
        platformId: item.id,
        name: item.name,
        status: ok ? "logged_in" : "failed",
        exitCode: res.exitCode,
        prompts: res.prompts,
        result: res.result,
        error: res.error || res.result?.message || null
      });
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
    let previewUrl = r.previewUrl || null;
    if (!previewUrl && r.platformId === "bilibili-toy" && r.commandResult?.stdout) {
      try { previewUrl = JSON.parse(r.commandResult.stdout).preview_url || null; } catch { /* ignore */ }
    }
    return {
      platformId: r.platformId,
      name: r.name,
      tier: r.tier,
      status: r.status, bucket: r.bucket,
      appId: r.appId || null,
      previewUrl,
      qrCodePath: r.qrCodePath || null,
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

async function runSetup(registry, platforms, { executeYes }) {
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
      if (item.id === "xiaohongshu-widget" && res.exitCode === 0) {
        const platDef = registry.platforms.find((p) => p.id === "xiaohongshu-widget");
        const redappBin = resolveBinary("redapp", platDef?.cli?.windowsFallbackPath, platDef?.cli?.unixFallbackPath);
        if (!redappBin) {
          action.status = "install_failed";
          action.protocolCheck = { ok: false, error: "安装完成但未在 PATH 中找到 redapp 可执行文件" };
        } else {
          const helpRes = runCommandSafe(redappBin, ["--help", "--agent"], { timeoutMs: 15000 });
          const proto = validateRedappHelpText(`${helpRes.stdout}\n${helpRes.stderr}`);
          action.protocolCheck = { ok: helpRes.exitCode === 0 && proto.ok, missing: proto.missing, resolvedPath: redappBin };
          if (!action.protocolCheck.ok) {
            action.status = "install_failed";
          } else {
            action.companionSkillsSync = await syncXiaohongshuCompanionSkills(platDef, redappBin);
          }
        }
      }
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
    unknown: { label: "结果不明，请核对回执", cls: "warn" },
    blocked: { label: "待处理", cls: "warn" },
    awaitingPreview: { label: "待真机预览确认", cls: "warn" },
    live: { label: "已上线", cls: "ok" },
    submitted: { label: "已提交", cls: "ok" },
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
    const meta = statusMeta[r.bucket] || statusMeta[r.status] || { label: r.status, cls: "muted" };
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
        ${r.previewUrl ? `<div class="meta-line"><span>预览链接：</span><a href="${escapeHtml(r.previewUrl)}" target="_blank" rel="noopener">${escapeHtml(r.previewUrl)}</a></div>` : ""}
        ${r.qrCodePath ? `<div class="meta-line"><span>预览二维码：</span><code>${escapeHtml(r.qrCodePath)}</code></div>` : ""}
        ${warns.length > 0 ? `<ul class="warns">${warns.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>` : ""}
        <div class="actions">
          ${portalUrl ? `<a class="btn primary" href="${escapeHtml(portalUrl)}" target="_blank" rel="noopener">打开官方发布后台</a>` : ""}
          ${r.platformId === "233-leyuan" && r.guidePath ? `<a class="btn" href="./233-leyuan/UPLOAD_CHECKLIST.md">查看 233 CLI 发布指引</a>` : ""}
          ${r.previewUrl ? `<a class="btn" href="${escapeHtml(r.previewUrl)}" target="_blank" rel="noopener">打开预览链接</a>` : ""}
          ${r.qrCodePath ? `<button class="btn" data-copy="${escapeHtml(r.qrCodePath)}">复制二维码路径</button>` : ""}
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
      <div class="stat">已上线 / 已提交 / 已上传：<strong>${report.summary.live} / ${report.summary.submitted} / ${report.summary.uploaded}</strong></div>
      <div class="stat">标准包/交接包：<strong>${report.summary.packaged + report.summary.manualHandoff}</strong></div>
      <div class="stat">待处理 / 失败 / 待核对：<strong>${report.summary.blocked + report.summary.awaitingPreview + report.summary.ready} / ${report.summary.failed} / ${report.summary.unknown}</strong></div>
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

async function executeForPlatform(platform, { inspection, config, outRoot, mode, execute, confirmSubmit, canvasRelease, preparedArtifact, recheck, previewConfirmedFlag = false }) {
  const checkInput = preparedArtifact ? undefined : recheck;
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
  if (!preparedArtifact && platform.id === "douyin-xiaozhan" && inspection.detectedKind === "h5-web" && !inspection.signals.hasFeedDetailSplit) {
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

  // Tier A: Xiaohongshu Minitool (redapp CLI + minitool-zip-builder CSP audit & auto-externalize)
  if (platform.id === "xiaohongshu-widget") {
    const sourceRoot = preparedArtifact?.payloadDir || inspection.webRoot || inspection.effectiveRoot;
    const autoExternalize = !preparedArtifact && platCfg.autoExternalizeScripts !== false;
    const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "xhs-stage-"));
    let audit;
    let zipInfo;
    try {
      audit = stageAndAuditXiaohongshuBundle(sourceRoot, tmpStage, {
        extraExcludes: preparedArtifact ? new Set() : extraExcludes,
        skipAbsDir: preparedArtifact ? null : outRoot,
        autoExternalizeScripts: autoExternalize
      });
      if (preparedArtifact?.zipPath) {
        zipInfo = {
          zipPath: preparedArtifact.zipPath,
          zipBytes: preparedArtifact.zipBytes,
          sha256: preparedArtifact.sha256,
          fileCount: preparedArtifact.fileCount,
          rawBytes: preparedArtifact.rawBytes
        };
      } else {
        const zipTarget = path.join(platOutDir, `${gameSlug}-${platform.id}.zip`);
        zipInfo = createZipFromDir(tmpStage, zipTarget);
      }
    } finally {
      try { fs.rmSync(tmpStage, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    const xhsWarnings = [...warnings, ...audit.warnings];
    const xhsErrors = [...audit.errors];
    if (zipInfo.zipBytes > XHS_ZIP_HARD_LIMIT) {
      xhsErrors.push(`ZIP 压缩包体积 ${(zipInfo.zipBytes / XHS_MIB).toFixed(2)} MiB，超过小红书 10 MiB 硬性上限。`);
    } else if (zipInfo.zipBytes > XHS_ZIP_RECOMMENDED_LIMIT) {
      xhsWarnings.push(`ZIP 压缩包体积 ${(zipInfo.zipBytes / XHS_MIB).toFixed(2)} MiB，超过小红书推荐的 2 MiB 首屏体验目标。`);
    }

    const guidePath = writeUploadChecklist(platform, platOutDir, inspection, config, zipInfo, xhsWarnings);
    const binPath = resolveBinary(
      platform.cli.uploadBin || platform.cli.primary,
      platform.cli.windowsFallbackPath,
      platform.cli.unixFallbackPath
    );
    const installCmd =
      (process.platform === "win32" ? platform.cli.installHintWindows : platform.cli.installHintUnix) ||
      platform.cli.installHint;
    const { envName, envArgs, apiBase, apiBaseArgs } = buildRedappEnvArgs(platCfg);
    const source = resolveRedappSource(platCfg);
    const manifestPath = path.join(platOutDir, "manifest.json");
    const sessionPath = path.join(platOutDir, "xhs-session.json");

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
          companionSkills: platform.companionSkills || [platform.companionSkill].filter(Boolean),
          context: { env: envName, apiBase: apiBase || null, source },
          artifact: zipInfo,
          guidePath,
          xhsAudit: {
            ok: xhsErrors.length === 0,
            autoFixes: audit.autoFixes,
            sdkUsage: audit.sdkUsage,
            errors: xhsErrors,
            warnings: audit.warnings
          },
          warnings: xhsWarnings,
          generatedAt: new Date().toISOString()
        },
        null,
        2
      ),
      "utf8"
    );

    if (xhsErrors.length > 0) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "failed",
        artifact: zipInfo,
        guidePath,
        manifestPath,
        xhsAudit: { ...audit, errors: xhsErrors },
        warnings: xhsWarnings,
        reason: xhsErrors.join("；")
      };
    }

    if (!binPath) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "needs_cli",
        artifact: zipInfo,
        guidePath,
        manifestPath,
        xhsAudit: audit,
        warnings: xhsWarnings,
        reason: `已按 minitool-zip-builder 规范打好小红书合规 ZIP，但本机未安装官方 CLI：${platform.cli.uploadBin}`,
        nextAction: `可一键安装：node publish.mjs setup --platforms xiaohongshu-widget --yes（或手动执行：${installCmd}）`
      };
    }

    const helpRes = runCommandSafe(binPath, ["--help", ...envArgs, "--agent"], { timeoutMs: 15000 });
    const proto = validateRedappHelpText(`${helpRes.stdout}\n${helpRes.stderr}`);
    if (helpRes.exitCode !== 0 || !proto.ok) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "failed",
        artifact: zipInfo,
        guidePath,
        manifestPath,
        warnings: xhsWarnings,
        reason: `本机 redapp 命令协议不兼容（缺少：${proto.missing.join(", ")}），请升级 redskillhub-upload。`
      };
    }

    if (!execute) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "ready",
        artifact: zipInfo,
        guidePath,
        manifestPath,
        xhsAudit: audit,
        warnings: xhsWarnings,
        resolvedBinary: binPath,
        nextAction: `redapp CLI 已就绪（${binPath}）。确认后加 --execute 上传代码包并生成小红书真机预览二维码。`
      };
    }

    // Live execution: 1) Check login before any dry-run (planHash binds account!)
    const authInfo = probePlatformAuth(platform, binPath, {});
    if (!authInfo.loggedIn) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "needs_auth",
        artifact: zipInfo,
        guidePath,
        manifestPath,
        xhsAudit: audit,
        warnings: xhsWarnings,
        reason: authInfo.detail || "未登录小红书创作者账号",
        nextAction: "请先运行 `node publish.mjs login --platforms xiaohongshu-widget` 或 `redapp login --agent` 扫码授权后重试。"
      };
    }

    const steps = [];
    // 2) Preflight config check
    const cfgRes = runCommandSafe(
      binPath,
      ["config", "--source", source, ...envArgs, ...apiBaseArgs, "--agent"],
      { cwd: platOutDir, timeoutMs: 30000 }
    );
    const cfgParsed = parseRedappOutput(cfgRes.stdout, cfgRes.stderr);
    steps.push({ step: "config", exitCode: cfgRes.exitCode, result: cfgParsed.result });
    if (cfgRes.exitCode !== 0 || cfgParsed.result?.status !== "ok") {
      const code = cfgParsed.result?.code || "";
      const isAuthErr = code === "AUTH_REQUIRED" || code === "NEED_LOGIN" || cfgRes.exitCode === 2 || cfgRes.exitCode === 3;
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: isAuthErr ? "needs_auth" : "failed",
        artifact: zipInfo,
        manifestPath,
        steps,
        warnings: xhsWarnings,
        reason: cfgParsed.result?.message || cfgRes.stderr || cfgRes.stdout || "redapp config 预检失败",
        nextAction: isAuthErr ? "请重新执行 `redapp login --agent` 并核对小工具接口权限。" : undefined
      };
    }
    const configData = cfgParsed.result.data || {};
    const xhsGuidance = buildXiaohongshuGuidance(audit, configData, platCfg);

    // 3) Load or reset session bound to (env, apiBase, source, account)
    const accountId = authInfo.openId || authInfo.userId || authInfo.account || null;
    const prevSession = readXhsSession(sessionPath);
    const sameContext =
      prevSession &&
      prevSession.context?.env === envName &&
      (prevSession.context?.apiBase || "") === apiBase &&
      prevSession.context?.source === source &&
      prevSession.context?.account === accountId;
    const session = sameContext
      ? prevSession
      : {
          schemaVersion: 1,
          projectRoot: inspection.projectDir,
          context: { env: envName, apiBase: apiBase || null, source, account: accountId },
          files: { pkg: null, icon: null, cover: null },
          previewReview: null,
          appId: platCfg.appId || null,
          lastVersion: null,
          lastResult: null
        };

    const uploadAssetIfNeeded = async (role, filePath, uploadType, expectedSha256 = null) => {
      const absFile = path.resolve(filePath);
      const sha256 = expectedSha256 || crypto.createHash("sha256").update(fs.readFileSync(absFile)).digest("hex");
      const cached = session.files?.[role];
      if (cached && cached.sha256 === sha256 && cached.fileId && (uploadType !== "pkg" || cached.md5)) {
        steps.push({ step: `upload-${role}-reused`, fileId: cached.fileId, sha256 });
        return { ok: true, data: cached };
      }
      // Note: redapp upload NEVER accepts --source
      await checkInput?.();
      const up = runRedappTwoPhaseWrite(
        binPath,
        ["upload", "--file", absFile, "--type", uploadType, ...envArgs, ...apiBaseArgs],
        { cwd: platOutDir, timeoutMs: 300000 }
      );
      steps.push({ step: `upload-${role}`, phase: up.phase, exitCode: up.res.exitCode, result: up.parsed.result });
      if (!up.ok) {
        return {
          ok: false,
          outcomeUnknown: up.outcomeUnknown,
          reason: up.parsed.result?.message || up.res.stderr || up.res.stdout || `上传 ${role} 失败`
        };
      }
      const d = up.parsed.result.data;
      const record = {
        role,
        path: absFile,
        sha256: d.sha256 || sha256,
        md5: d.md5 || null,
        fileId: d.fileId,
        uploadedAt: new Date().toISOString()
      };
      session.files[role] = record;
      writeXhsSessionAtomic(sessionPath, session);
      return { ok: true, data: record };
    };

    // 4) Upload (or reuse) ZIP package
    const pkgUp = await uploadAssetIfNeeded("pkg", zipInfo.zipPath, "pkg", zipInfo.sha256);
    if (!pkgUp.ok) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "failed",
        artifact: zipInfo,
        sessionPath,
        steps,
        xhsGuidance,
        warnings: xhsWarnings,
        reason: pkgUp.outcomeUnknown
          ? "上传结果未知（OUTCOME_UNKNOWN），已停止自动重试，请核对后重新执行。"
          : pkgUp.reason
      };
    }

    // 5) Optional icon upload for preview (if configured & valid)
    const rawIconRel = platCfg.icon || (fs.existsSync(path.join(inspection.projectDir, "icon.png")) ? "icon.png" : (fs.existsSync(path.join(inspection.projectDir, "icon.jpg")) ? "icon.jpg" : ""));
    const resolvedIconPath = rawIconRel ? path.resolve(inspection.projectDir, rawIconRel) : null;
    let iconFileId = null;
    if (resolvedIconPath && fs.existsSync(resolvedIconPath)) {
      const iconCheck = validateXiaohongshuImage(resolvedIconPath, "icon");
      if (iconCheck.ok) {
        const iconUp = await uploadAssetIfNeeded("icon", resolvedIconPath, "image");
        if (iconUp.ok) {
          iconFileId = iconUp.data.fileId;
        } else if (confirmSubmit) {
          return {
            platformId: platform.id,
            name: platform.name,
            tier: platform.tier,
            portalUrl: platform.portalUrl,
            status: "failed",
            artifact: zipInfo,
            sessionPath,
            steps,
            xhsGuidance,
            warnings: xhsWarnings,
            reason: iconUp.reason
          };
        }
      } else if (!confirmSubmit) {
        xhsWarnings.push(`图标未通过小红书前置校验（预览阶段已跳过图标）：${iconCheck.errors.join("；")}`);
      }
    }

    // 6) Ensure phone QR preview exists for THIS exact pkgSha256 + context
    const existingPreview = session.previewReview;
    const targetAppId = platCfg.appId ? String(platCfg.appId).trim() : null;
    const previewAlreadyExisted = Boolean(
      existingPreview && existingPreview.status === 'awaiting_user' &&
      existingPreview.pkgSha256 === zipInfo.sha256 &&
      (existingPreview.targetAppId || null) === targetAppId &&
      existingPreview.previewUrl &&
      existingPreview.qrCodePath &&
      fs.existsSync(existingPreview.qrCodePath)
    );

    if (session.lastResult?.status === 'unknown' && existingPreview?.pkgSha256 === zipInfo.sha256) {
      return {platformId:platform.id, name:platform.name, tier:platform.tier, status:'unknown',
        reason:'上次送审回执不明。请先使用 xhs status 核对，避免重复提交。'};
    }
    if (!previewAlreadyExisted) {
      const previewPayload = {
        pkgFileId: pkgUp.data.fileId,
        md5: pkgUp.data.md5
      };
      const candidateName = String(platCfg.appName || config.title || inspection.inferredTitle || "").trim();
      if (candidateName && candidateName.length <= 14) {
        previewPayload.appName = candidateName;
      } else if (candidateName.length > 14 && !confirmSubmit) {
        xhsWarnings.push(`作品名称「${candidateName}」长度 ${candidateName.length}/14 超过小红书 14 字符上限（预览已省略名称；送审前请在 platforms.xiaohongshu-widget.appName 设置 ≤14 字名称）。`);
      }
      const ver = String(config.version || "1.0.0").trim();
      if (/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(ver)) {
        previewPayload.version = ver;
      }
      if (iconFileId) previewPayload.iconFileId = iconFileId;

      const previewJsonPath = path.join(platOutDir, "preview.json");
      fs.writeFileSync(previewJsonPath, JSON.stringify(previewPayload, null, 2) + "\n", "utf8");
      const qrOutPath = path.join(platOutDir, `preview-qr-${zipInfo.sha256.slice(0, 8)}-${Date.now()}.png`);
      await checkInput?.();
      const prevRun = runRedappTwoPhaseWrite(
        binPath,
        ["preview", "--source", source, ...envArgs, ...apiBaseArgs, "--file", previewJsonPath],
        { confirmExtraArgs: ["--qr-out", qrOutPath], cwd: platOutDir, timeoutMs: 120000 }
      );
      steps.push({ step: "preview", phase: prevRun.phase, exitCode: prevRun.res.exitCode, result: prevRun.parsed.result });
      if (!prevRun.ok) {
        return {
          platformId: platform.id,
          name: platform.name,
          tier: platform.tier,
          portalUrl: platform.portalUrl,
          status: "failed",
          artifact: zipInfo,
          sessionPath,
          steps,
          xhsGuidance,
          warnings: xhsWarnings,
          reason: prevRun.outcomeUnknown
            ? "生成预览结果未知（OUTCOME_UNKNOWN），已停止自动重试，请人工核对后再决定是否重新预览。"
            : (prevRun.parsed.result?.message || prevRun.res.stderr || prevRun.res.stdout || "生成小红书手机预览失败")
        };
      }
      const prevData = prevRun.parsed.result.data || {};
      session.previewReview = {
        status: "awaiting_user",
        pkgSha256: zipInfo.sha256,
        targetAppId,
        previewUrl: prevData.previewUrl || null,
        qrCodePath: prevData.qrCodePath || (fs.existsSync(qrOutPath) ? qrOutPath : null),
        qrError: prevData.qrError || null,
        generatedAt: new Date().toISOString(),
        confirmedAt: null
      };
      writeXhsSessionAtomic(sessionPath, session);
    }

    if (!confirmSubmit) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "uploaded",
        previewConfirmationRequired: true,
        artifact: zipInfo,
        previewUrl: session.previewReview.previewUrl,
        qrCodePath: session.previewReview.qrCodePath,
        xhsGuidance,
        xhsAudit: audit,
        sessionPath,
        steps,
        warnings: xhsWarnings,
        nextAction: `已上传代码包并生成小红书真机预览二维码（${session.previewReview.qrCodePath || session.previewReview.previewUrl}）。请核对分级提醒并扫码体验确认「预览通过」后，补齐送审资料并运行 --execute --confirm-submit --xhs-preview-confirmed 正式送审。`
      };
    }

    // 7) Formal submit validation (never silently truncate appName / slogan!)
    const submitIssues = [];
    const appName = String(platCfg.appName || config.title || inspection.inferredTitle || "").trim();
    if (!appName) {
      submitIssues.push("缺少小工具名称（platforms.xiaohongshu-widget.appName 或 title，最多 14 个字符）");
    } else if (appName.length > 14) {
      submitIssues.push(`小工具名称「${appName}」当前 ${appName.length}/14 字符，超过小红书 14 字符上限（禁止静默截断，请在 platforms.xiaohongshu-widget.appName 精简至 ≤14 字）`);
    }

    const slogan = String(platCfg.slogan || config.summary || inspection.inferredSummary || "").trim();
    if (!slogan) {
      submitIssues.push("缺少一句话简介（platforms.xiaohongshu-widget.slogan 或 summary，最多 14 个字符）");
    } else if (slogan.length > 14) {
      submitIssues.push(`一句话简介当前 ${slogan.length}/14 字符，超过小红书 14 字符上限（禁止静默截断，请在 platforms.xiaohongshu-widget.slogan 设置 ≤14 字简介）`);
    }

    const version = String(config.version || "1.0.0").trim();
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
      submitIssues.push(`版本号 "${version}" 不符合小红书三段整数规范 x.y.z（例如 1.0.0）`);
    }

    // Icon check (1:1, <= 5 MiB, JPG/PNG)
    if (!resolvedIconPath || !fs.existsSync(resolvedIconPath)) {
      submitIssues.push("缺少小工具图标（请在 platforms.xiaohongshu-widget.icon 指定 1:1 的 JPG/PNG，≤5 MiB）");
    } else {
      const iconCheck = validateXiaohongshuImage(resolvedIconPath, "icon");
      if (!iconCheck.ok) submitIssues.push(`图标不合格：${iconCheck.errors.join("；")}`);
    }

    // Cover check (3:4, <= 10 MiB, JPG/PNG)
    const rawCoverRel = platCfg.cover || config.cover || inspection.coverCandidate || "";
    const resolvedCoverPath = rawCoverRel ? path.resolve(inspection.projectDir, rawCoverRel) : null;
    if (!resolvedCoverPath || !fs.existsSync(resolvedCoverPath)) {
      submitIssues.push("缺少小工具封面（请在 platforms.xiaohongshu-widget.cover 指定 3:4 竖版 JPG/PNG，≤10 MiB）");
    } else {
      const coverCheck = validateXiaohongshuImage(resolvedCoverPath, "cover");
      if (!coverCheck.ok) submitIssues.push(`封面不合格：${coverCheck.errors.join("；")}`);
    }

    // Category resolution against configData.categories
    const availCategories = Array.isArray(configData.categories) ? configData.categories : [];
    const requestedCat = Array.isArray(platCfg.categories) && platCfg.categories.length > 0
      ? String(platCfg.categories[0]).trim()
      : String(platCfg.category || "").trim();
    let resolvedCategoryCode = null;
    if (requestedCat) {
      const matched = availCategories.find((c) => String(c.code) === requestedCat || String(c.name) === requestedCat);
      if (matched) {
        resolvedCategoryCode = String(matched.code);
      } else if (availCategories.length === 0) {
        resolvedCategoryCode = requestedCat;
      } else {
        submitIssues.push(`类目 "${requestedCat}" 不在当前可选类目中；可选：${availCategories.map((c) => `${c.code}(${c.name})`).join("、")}`);
      }
    } else if (availCategories.length === 1) {
      resolvedCategoryCode = String(availCategories[0].code);
    } else {
      submitIssues.push(
        `未指定类目（请在 platforms.xiaohongshu-widget.category 选 1 项）${availCategories.length > 0 ? `；可选：${availCategories.map((c) => `${c.code}(${c.name})`).join("、")}` : ""}`
      );
    }

    if (submitIssues.length > 0) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "needs_config",
        artifact: zipInfo,
        previewUrl: session.previewReview.previewUrl,
        qrCodePath: session.previewReview.qrCodePath,
        xhsGuidance,
        sessionPath,
        steps,
        warnings: xhsWarnings,
        reason: submitIssues.join("；"),
        nextAction: "请按上述要求补全 publish.config.json 中 platforms.xiaohongshu-widget 配置后重新运行。"
      };
    }

    // Upload (or reuse) icon & cover
    if (!iconFileId) {
      const iconUp = await uploadAssetIfNeeded("icon", resolvedIconPath, "image");
      if (!iconUp.ok) {
        return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", artifact: zipInfo, sessionPath, steps, warnings: xhsWarnings, reason: iconUp.reason };
      }
      iconFileId = iconUp.data.fileId;
    }
    const coverUp = await uploadAssetIfNeeded("cover", resolvedCoverPath, "image");
    if (!coverUp.ok) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", artifact: zipInfo, sessionPath, steps, warnings: xhsWarnings, reason: coverUp.reason };
    }

    const authorizations = Array.isArray(platCfg.authorizations) ? [...new Set(platCfg.authorizations.map(String))] : [];
    const submitPayload = {
      ...(targetAppId ? { appId: targetAppId } : {}),
      appName,
      slogan,
      iconFileId,
      coverFileId: coverUp.data.fileId,
      version,
      pkgFileId: pkgUp.data.fileId,
      md5: pkgUp.data.md5,
      categories: [resolvedCategoryCode],
      authorizations
    };
    if (Array.isArray(platCfg.advancedAbilities)) {
      submitPayload.advancedAbilities = [...new Set(platCfg.advancedAbilities.map(String))];
      if (submitPayload.advancedAbilities.includes("apiCloudStore") && !submitPayload.authorizations.includes("apiCloudStore")) {
        submitPayload.authorizations.push("apiCloudStore");
      }
    }
    if (platCfg.paySetting && typeof platCfg.paySetting === "object") {
      submitPayload.paySetting = platCfg.paySetting;
    }
    if (platCfg.rewardAbility && typeof platCfg.rewardAbility === "object") {
      submitPayload.rewardAbility = platCfg.rewardAbility;
    }

    const submitJsonPath = path.join(platOutDir, "submit.json");
    fs.writeFileSync(submitJsonPath, JSON.stringify(submitPayload, null, 2) + "\n", "utf8");

    // Always dry-run submit first to validate full payload & obtain planHash
    const subDryRes = runCommandSafe(
      binPath,
      ["submit", "--source", source, ...envArgs, ...apiBaseArgs, "--file", submitJsonPath, "--dry-run", "--agent"],
      { cwd: platOutDir, timeoutMs: 60000 }
    );
    const subDryParsed = parseRedappOutput(subDryRes.stdout, subDryRes.stderr);
    steps.push({ step: "submit-dry-run", exitCode: subDryRes.exitCode, result: subDryParsed.result });
    if (subDryRes.exitCode !== 0 || subDryParsed.result?.status !== "dry_run" || !subDryParsed.result?.plan?.planHash) {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "failed",
        artifact: zipInfo,
        previewUrl: session.previewReview.previewUrl,
        qrCodePath: session.previewReview.qrCodePath,
        xhsGuidance,
        sessionPath,
        steps,
        warnings: xhsWarnings,
        reason: subDryParsed.result?.message || subDryRes.stderr || subDryRes.stdout || "submit --dry-run 校验失败"
      };
    }

    // Mandatory phone QR preview confirmation gate (enforced by redapp-cli workflow!)
    const userConfirmedPreview = previewConfirmedFlag === true;
    if (!previewAlreadyExisted || !userConfirmedPreview || session.previewReview.status !== "awaiting_user") {
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "uploaded",
        previewConfirmationRequired: true,
        artifact: zipInfo,
        previewUrl: session.previewReview.previewUrl,
        qrCodePath: session.previewReview.qrCodePath,
        submitPlanSummary: subDryParsed.result.plan.payload,
        xhsGuidance,
        sessionPath,
        steps,
        warnings: xhsWarnings,
        nextAction: `送审参数预检已通过，但小红书强制要求先对当前代码包真机扫码预览确认。请用小红书 App 扫描二维码（${session.previewReview.qrCodePath || session.previewReview.previewUrl}）体验确认通过后，追加 --xhs-preview-confirmed 再次运行完成正式送审。`
      };
    }

    // Execute final submit --confirm <planHash>
    await checkInput?.();
    const subConfirmRes = runCommandSafe(
      binPath,
      ["submit", "--source", source, ...envArgs, ...apiBaseArgs, "--file", submitJsonPath, "--confirm", subDryParsed.result.plan.planHash, "--agent"],
      { cwd: platOutDir, timeoutMs: 180000 }
    );
    const subConfirmParsed = parseRedappOutput(subConfirmRes.stdout, subConfirmRes.stderr);
    steps.push({ step: "submit-confirm", exitCode: subConfirmRes.exitCode, result: subConfirmParsed.result });
    if (subConfirmParsed.result?.code === "OUTCOME_UNKNOWN") {
      session.lastResult = { status: "unknown", code: "OUTCOME_UNKNOWN", at: new Date().toISOString() };
      writeXhsSessionAtomic(sessionPath, session);
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: "failed",
        outcomeUnknown: true,
        artifact: zipInfo,
        sessionPath,
        steps,
        warnings: xhsWarnings,
        reason: "送审返回 OUTCOME_UNKNOWN，已停止自动重试。请立即运行 `node publish.mjs xhs list` 或 `xhs status` 核对服务端是否已接收送审。"
      };
    }
    const submittedOk = subConfirmRes.exitCode === 0 && subConfirmParsed.result?.status === "submitted";
    const returnedAppId = subConfirmParsed.result?.data?.appId || targetAppId || null;
    if (submittedOk) {
      session.previewReview.status = "passed";
      session.previewReview.confirmedAt = new Date().toISOString();
      session.appId = returnedAppId;
      session.lastVersion = version;
      session.lastResult = { status: "submitted", appId: returnedAppId, version, at: new Date().toISOString() };
      writeXhsSessionAtomic(sessionPath, session);
    }
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: submittedOk ? "submitted" : "failed",
      appId: returnedAppId,
      version,
      artifact: zipInfo,
      previewUrl: session.previewReview.previewUrl,
      qrCodePath: session.previewReview.qrCodePath,
      xhsGuidance,
      sessionPath,
      steps,
      warnings: xhsWarnings,
      reason: submittedOk ? undefined : (subConfirmParsed.result?.message || subConfirmRes.stderr || subConfirmRes.stdout || "redapp submit 失败"),
      nextAction: submittedOk
        ? `已提交小红书审核（appId: ${returnedAppId || "见回执"}，版本 ${version}，submitted 仅表示接收送审）。可用 \`node publish.mjs xhs status --app-id ${returnedAppId || "<APP_ID>"} --history\` 跟进审核进度。`
        : undefined
    };
  }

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
    await checkInput?.();
    const resp = await uploadRobloxPlace({ universeId, placeId, placeFilePath, versionType, apiKey: process.env.ROBLOX_API_KEY });
    return {
      platformId: platform.id,
      name: platform.name,
      tier: platform.tier,
      portalUrl: platform.portalUrl,
      status: resp.ok ? (confirmSubmit ? "live" : "uploaded") : "failed",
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
    await checkInput?.();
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
      await checkInput?.();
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
      await checkInput?.();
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
    await checkInput?.();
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

    await checkInput?.();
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
    const targetInput = preparedArtifact ? preparedArtifact.zipPath : inspection.projectDir;
    const checkRes = runCommandSafe(binPath, ["check", targetInput, "--json"]);
    steps.push({ step: "douyin-check", ...checkRes });
    if (checkRes.exitCode === 4) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "needs_auth", steps, nextAction: "执行 `douyin-interact-bridge-cli login --json` 完成抖音授权。" };
    }
    if (checkRes.exitCode !== 0) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", steps, warnings };
    }

    if (!preparedArtifact) {
      const packCmd = platCfg.pcMode ? "pack-pc" : "pack";
      const packRes = runCommandSafe(binPath, [packCmd, inspection.projectDir, "--json"]);
      steps.push({ step: packCmd, ...packRes });
      if (packRes.exitCode !== 0) {
        return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", steps, warnings };
      }
    }

    const stateFile = path.join(inspection.projectDir, ".douyin-interact-bridge-cli", "state.json");
    const hasExistingState = !preparedArtifact && fs.existsSync(stateFile);
    const uploadArgs = [platCfg.pcMode ? "upload-pc" : "upload", targetInput, "--json"];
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

    await checkInput?.();
    const uploadRes = runCommandSafe(binPath, uploadArgs, { timeoutMs: 300000 });
    steps.push({ step: "douyin-upload", ...uploadRes });
    if (uploadRes.exitCode === 4) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "needs_auth", steps, nextAction: "执行 `douyin-interact-bridge-cli login --json` 完成抖音授权。" };
    }
    if (uploadRes.exitCode !== 0) {
      return { platformId: platform.id, name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl, status: "failed", steps, warnings };
    }

    if (confirmSubmit && !platCfg.pcMode) {
      await checkInput?.();
      const pubRes = runCommandSafe(binPath, ["publish", targetInput, "--json"]);
      steps.push({ step: "douyin-publish", ...pubRes });
      const opened = pubRes.exitCode === 0 || pubRes.exitCode === 7;
      return {
        platformId: platform.id,
        name: platform.name,
        tier: platform.tier,
        portalUrl: platform.portalUrl,
        status: opened ? "awaiting_user" : "failed",
        steps,
        warnings,
        nextAction: opened ? "抖音小站发布页已打开，请在浏览器确认投稿；打开网页不代表已投稿。" : "打开抖音小站发布页失败，请核对草稿任务状态。"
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
      nextAction: "草稿已上传。真机验证无误后加 --confirm-submit 打开网页确认投稿。"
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
      await checkInput?.();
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
    await checkInput?.();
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
    await checkInput?.();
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
// Xiaohongshu Agent Management Subcommand (`publish.mjs xhs <action>`)
// ============================================================================

async function handleXhsCommand(positionals, flags, registry, asJson) {
  const subAction = positionals[0] || "help";
  const platDef = registry.platforms.find((p) => p.id === "xiaohongshu-widget");

  if (subAction === "help" || flags.help) {
    const text = [
      "小红书小工具 Agent 管理与审计命令 (publish.mjs xhs)",
      "",
      "用法:",
      "  node publish.mjs xhs audit <projectDir> [--out <zipPath>] [--no-fix] [--config <file>] [--json]",
      "  node publish.mjs xhs install-skills [--target-dir <skillsDir>] [--json]",
      "  node publish.mjs xhs whoami [--env prod|beta] [--api-base <url>] [--json]",
      "  node publish.mjs xhs login [--cancel] [--env prod|beta] [--api-base <url>] [--json]",
      "  node publish.mjs xhs config [--source thirdAgent] [--env prod|beta] [--api-base <url>] [--json]",
      "  node publish.mjs xhs list [--page 1] [--size 20] [--source thirdAgent] [--env prod|beta] [--api-base <url>] [--json]",
      "  node publish.mjs xhs status --app-id <id> [--history] [--source thirdAgent] [--env prod|beta] [--api-base <url>] [--json]",
      "  node publish.mjs xhs edit --app-id <id> [--name <str>] [--slogan <str>] [--icon <path>] [--cover <path>] [--yes] [--json]",
      "  node publish.mjs xhs dev <projectDir> [--no-open] [--env prod|beta] [--config <file>]"
    ].join("\n");
    if (asJson) console.log(JSON.stringify({ ok: true, help: text }, null, 2));
    else console.log(text);
    return 0;
  }

  if (subAction === "audit") {
    const targetDir = positionals[1] || process.cwd();
    const absProject = path.resolve(targetDir);
    const { data: cfg } = loadProjectConfig(absProject, flags.config);
    const inspection = inspectProject(absProject, cfg);
    const sourceRoot = inspection.webRoot || inspection.effectiveRoot;
    const rawSlug = cfg.title || inspection.inferredTitle || path.basename(absProject);
    const gameSlug = String(rawSlug).replace(/[^\w\u4e00-\u9fa5-]+/g, "_").replace(/^_+|_+$/g, "") || "game";
    const zipTarget = flags.out
      ? path.resolve(flags.out)
      : path.join(absProject, "dist-publish", "xiaohongshu-widget", `${gameSlug}-xiaohongshu-widget.zip`);
    const extraExcludes = new Set(Array.isArray(cfg.exclude) ? cfg.exclude : []);
    const autoExternalize = !Boolean(flags["no-fix"]);

    const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), "xhs-audit-"));
    let audit;
    let zipInfo;
    try {
      audit = stageAndAuditXiaohongshuBundle(sourceRoot, tmpStage, {
        extraExcludes,
        skipAbsDir: path.dirname(zipTarget),
        autoExternalizeScripts: autoExternalize
      });
      zipInfo = createZipFromDir(tmpStage, zipTarget);
    } finally {
      try { fs.rmSync(tmpStage, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    const errors = [...audit.errors];
    const warnings = [...audit.warnings];
    if (zipInfo.zipBytes > XHS_ZIP_HARD_LIMIT) {
      errors.push(`ZIP 体积 ${(zipInfo.zipBytes / XHS_MIB).toFixed(2)} MiB，超过小红书 10 MiB 硬性上限`);
    } else if (zipInfo.zipBytes > XHS_ZIP_RECOMMENDED_LIMIT) {
      warnings.push(`ZIP 体积 ${(zipInfo.zipBytes / XHS_MIB).toFixed(2)} MiB，超过推荐的 2 MiB 目标`);
    }
    const report = {
      ok: errors.length === 0,
      projectDir: absProject,
      sourceRoot,
      artifact: zipInfo,
      unpackedBytes: audit.unpackedBytes,
      textBytes: audit.textBytes,
      autoFixes: audit.autoFixes,
      sdkUsage: audit.sdkUsage,
      sdkEvidence: audit.sdkEvidence,
      errors,
      warnings,
      verifyReminder: "请将生成的 ZIP 上传至小红书创服平台模拟器，并分别使用 Android 真机与 iOS 真机扫码验证。"
    };
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`小红书小工具审计 (${report.ok ? "PASS" : "FAILED"}) | 产物: ${zipInfo.zipPath}`);
      console.log(`ZIP: ${(zipInfo.zipBytes / 1024).toFixed(1)} KB | 解压: ${(audit.unpackedBytes / 1024).toFixed(1)} KB | 文件数: ${zipInfo.fileCount}`);
      for (const f of audit.autoFixes) console.log(`  [AUTO-FIX] ${f}`);
      for (const e of errors) console.log(`  [ERROR] ${e}`);
      for (const w of warnings) console.log(`  [WARN] ${w}`);
      console.log(`提示: ${report.verifyReminder}`);
    }
    return report.ok ? 0 : 1;
  }

  if (subAction === "install-skills") {
    const redappBin = resolveBinary("redapp", platDef?.cli?.windowsFallbackPath, platDef?.cli?.unixFallbackPath);
    const synced = await syncXiaohongshuCompanionSkills(platDef, redappBin, { targetDir: flags["target-dir"] || null });
    const out = { ok: synced.some((s) => s.status === "installed" || s.status === "updated" || s.status === "skipped_identical"), redappBin, synced };
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else {
      console.log("小红书官方配套 Skill 同步结果:");
      for (const s of synced) console.log(`- ${s.skillName}: ${s.status} ${s.destDir || s.error || ""}`);
    }
    return out.ok ? 0 : 1;
  }

  // All remaining xhs actions require the redapp CLI binary
  const binPath = resolveBinary("redapp", platDef?.cli?.windowsFallbackPath, platDef?.cli?.unixFallbackPath);
  if (!binPath) {
    throw new Error("未找到 redapp CLI，请先执行 `node publish.mjs setup --platforms xiaohongshu-widget --yes`。");
  }
  const { envName, envArgs, apiBaseArgs } = buildRedappEnvArgs({
    env: flags.env,
    apiBase: flags["api-base"]
  });
  const source = resolveRedappSource({ source: flags.source });

  const helpRes = runCommandSafe(binPath, ["--help", ...envArgs, "--agent"], { timeoutMs: 15000 });
  const proto = validateRedappHelpText(`${helpRes.stdout}\n${helpRes.stderr}`);
  if (helpRes.exitCode !== 0 || !proto.ok) {
    throw new Error(`本机 redapp 命令协议不兼容（缺少：${proto.missing.join(", ")}），请重新安装最新版 redskillhub-upload。`);
  }

  if (subAction === "whoami") {
    const res = runCommandSafe(binPath, ["whoami", ...envArgs, "--agent"], { timeoutMs: 15000 });
    const parsed = parseRedappOutput(res.stdout, res.stderr);
    const out = { ok: res.exitCode === 0, env: envName, binPath, exitCode: res.exitCode, result: parsed.result };
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else console.log(`redapp whoami (${envName}):`, JSON.stringify(parsed.result?.credentials || parsed.result, null, 2));
    return res.exitCode === 0 ? 0 : 1;
  }

  if (subAction === "login") {
    if (flags.cancel) {
      const res = runCommandSafe(binPath, ["login", "--cancel", ...envArgs, "--agent"], { timeoutMs: 15000 });
      const parsed = parseRedappOutput(res.stdout, res.stderr);
      const out = { ok: res.exitCode === 0, env: envName, exitCode: res.exitCode, result: parsed.result };
      if (asJson) console.log(JSON.stringify(out, null, 2));
      else console.log(`已取消等待中的小红书登录：${JSON.stringify(parsed.result)}`);
      return res.exitCode === 0 ? 0 : 1;
    }
    const res = await runRedappLoginInteractive(binPath, envArgs, { timeoutMs: 300000, streamPromptToStderr: true });
    const ok = res.exitCode === 0 && res.result?.status === "ok" && Boolean(res.result?.credentials?.loggedIn);
    const out = { ok, env: envName, exitCode: res.exitCode, prompts: res.prompts, result: res.result, error: res.error };
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else console.log(ok ? "小红书登录授权成功！" : `小红书登录未完成：${res.error || res.result?.message || res.stderr}`);
    return ok ? 0 : 1;
  }

  if (subAction === "config") {
    const res = runCommandSafe(binPath, ["config", "--source", source, ...envArgs, ...apiBaseArgs, "--agent"], { timeoutMs: 30000 });
    const parsed = parseRedappOutput(res.stdout, res.stderr);
    const ok = res.exitCode === 0 && parsed.result?.status === "ok";
    const out = { ok, env: envName, source, exitCode: res.exitCode, result: parsed.result };
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else console.log(ok ? JSON.stringify(parsed.result.data, null, 2) : `查询 config 失败：${parsed.result?.message || res.stderr}`);
    return ok ? 0 : 1;
  }

  if (subAction === "list") {
    const pageNum = String(flags.page || flags["page-num"] || "1");
    const pageSize = String(flags.size || flags["page-size"] || "20");
    const res = runCommandSafe(
      binPath,
      ["list", "--source", source, "--page-num", pageNum, "--page-size", pageSize, ...envArgs, ...apiBaseArgs, "--agent"],
      { timeoutMs: 30000 }
    );
    const parsed = parseRedappOutput(res.stdout, res.stderr);
    const ok = res.exitCode === 0 && parsed.result?.status === "ok";
    const out = { ok, env: envName, source, pageNum: Number(pageNum), pageSize: Number(pageSize), exitCode: res.exitCode, result: parsed.result };
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else if (ok) {
      const apps = parsed.result.data?.apps || [];
      console.log(`小红书小工具列表（共 ${parsed.result.data?.total ?? apps.length} 个，第 ${pageNum} 页）：`);
      for (const a of apps) {
        console.log(`- ${a.appId || a.id} | ${a.appName || a.name} | ${a.statusText || a.status} | v${a.version || "?"}`);
      }
    } else {
      console.log(`查询列表失败：${parsed.result?.message || res.stderr}`);
    }
    return ok ? 0 : 1;
  }

  if (subAction === "status") {
    const appId = String(flags["app-id"] || positionals[1] || "").trim();
    if (!appId) throw new Error("缺少参数 --app-id <小工具ID>。");
    const stRes = runCommandSafe(
      binPath,
      ["status", "--source", source, "--app-id", appId, ...envArgs, ...apiBaseArgs, "--agent"],
      { timeoutMs: 30000 }
    );
    const stParsed = parseRedappOutput(stRes.stdout, stRes.stderr);
    const stOk = stRes.exitCode === 0 && stParsed.result?.status === "ok";
    let history = null;
    if (flags.history) {
      const histRes = runCommandSafe(
        binPath,
        ["history", "--source", source, "--app-id", appId, ...envArgs, ...apiBaseArgs, "--agent"],
        { timeoutMs: 30000 }
      );
      history = parseRedappOutput(histRes.stdout, histRes.stderr).result;
    }
    const out = { ok: stOk, env: envName, source, appId, status: stParsed.result, history };
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else console.log(JSON.stringify(out, null, 2));
    return stOk ? 0 : 1;
  }

  if (subAction === "edit") {
    const appId = String(flags["app-id"] || "").trim();
    if (!appId) throw new Error("缺少参数 --app-id <小工具ID>。");
    const editPayload = { appId };
    const issues = [];
    if (flags.name !== undefined) {
      const v = String(flags.name).trim();
      if (!v) issues.push("--name 不能为空白");
      else if (v.length > 14) issues.push(`--name 当前 ${v.length}/14 字符，超过小红书 14 字符上限（禁止静默截断）`);
      else editPayload.appName = v;
    }
    if (flags.slogan !== undefined) {
      const v = String(flags.slogan).trim();
      if (!v) issues.push("--slogan 不能为空白");
      else if (v.length > 14) issues.push(`--slogan 当前 ${v.length}/14 字符，超过小红书 14 字符上限（禁止静默截断）`);
      else editPayload.slogan = v;
    }
    const iconPath = flags.icon ? path.resolve(flags.icon) : null;
    const coverPath = flags.cover ? path.resolve(flags.cover) : null;
    if (iconPath) {
      const chk = validateXiaohongshuImage(iconPath, "icon");
      if (!chk.ok) issues.push(`图标不合格：${chk.errors.join("；")}`);
    }
    if (coverPath) {
      const chk = validateXiaohongshuImage(coverPath, "cover");
      if (!chk.ok) issues.push(`封面不合格：${chk.errors.join("；")}`);
    }
    if (!editPayload.appName && !editPayload.slogan && !iconPath && !coverPath) {
      issues.push("edit 至少需要指定 --name、--slogan、--icon 或 --cover 中的一项。");
    }
    if (issues.length > 0) {
      throw new Error(issues.join("；"));
    }

    const executeYes = Boolean(flags.yes);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xhs-edit-"));
    try {
      if (iconPath) {
        if (!executeYes) {
          editPayload.iconFileId = "<PENDING_ICON_UPLOAD>";
        } else {
          const up = runRedappTwoPhaseWrite(binPath, ["upload", "--file", iconPath, "--type", "image", ...envArgs, ...apiBaseArgs], { cwd: tmpDir, timeoutMs: 180000 });
          if (!up.ok) throw new Error(`上传图标失败：${up.parsed.result?.message || up.res.stderr}`);
          editPayload.iconFileId = up.parsed.result.data.fileId;
        }
      }
      if (coverPath) {
        if (!executeYes) {
          editPayload.coverFileId = "<PENDING_COVER_UPLOAD>";
        } else {
          const up = runRedappTwoPhaseWrite(binPath, ["upload", "--file", coverPath, "--type", "image", ...envArgs, ...apiBaseArgs], { cwd: tmpDir, timeoutMs: 180000 });
          if (!up.ok) throw new Error(`上传封面失败：${up.parsed.result?.message || up.res.stderr}`);
          editPayload.coverFileId = up.parsed.result.data.fileId;
        }
      }
      const editJsonPath = path.join(tmpDir, "edit.json");
      fs.writeFileSync(editJsonPath, JSON.stringify(editPayload, null, 2) + "\n", "utf8");

      if (!executeYes) {
        const dry = runCommandSafe(
          binPath,
          ["edit", "--source", source, ...envArgs, ...apiBaseArgs, "--file", editJsonPath, "--dry-run", "--agent"],
          { cwd: tmpDir, timeoutMs: 30000 }
        );
        const parsed = parseRedappOutput(dry.stdout, dry.stderr);
        const ok = dry.exitCode === 0 && parsed.result?.status === "dry_run";
        const out = { ok, executed: false, env: envName, source, payload: editPayload, result: parsed.result };
        if (asJson) console.log(JSON.stringify(out, null, 2));
        else console.log(`小红书基础信息编辑预检 (DRY-RUN, 加 --yes 确认提交):\n${JSON.stringify(parsed.result, null, 2)}`);
        return ok ? 0 : 1;
      }

      const runRes = runRedappTwoPhaseWrite(
        binPath,
        ["edit", "--source", source, ...envArgs, ...apiBaseArgs, "--file", editJsonPath],
        { cwd: tmpDir, timeoutMs: 120000 }
      );
      const out = {
        ok: runRes.ok,
        executed: true,
        outcomeUnknown: runRes.outcomeUnknown,
        env: envName,
        source,
        payload: editPayload,
        result: runRes.parsed.result
      };
      if (asJson) console.log(JSON.stringify(out, null, 2));
      else console.log(runRes.ok ? `编辑已提交审核：${JSON.stringify(runRes.parsed.result)}` : `编辑失败：${runRes.parsed.result?.message || runRes.res.stderr}`);
      return runRes.ok ? 0 : 1;
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  if (subAction === "dev") {
    const major = Number(process.versions.node.split(".")[0]);
    if (major < 20) {
      throw new Error(`redapp dev 本地模拟器要求 Node.js 20+，当前版本：${process.version}`);
    }
    const targetDir = positionals[1] || process.cwd();
    const absProject = path.resolve(targetDir);
    const { data: cfg } = loadProjectConfig(absProject, flags.config);
    const inspection = inspectProject(absProject, cfg);
    const sourceRoot = inspection.webRoot || inspection.effectiveRoot;
    const extraExcludes = new Set(Array.isArray(cfg.exclude) ? cfg.exclude : []);
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "xhs-dev-"));
    const audit = stageAndAuditXiaohongshuBundle(sourceRoot, stageDir, {
      extraExcludes,
      autoExternalizeScripts: cfg.platforms?.["xiaohongshu-widget"]?.autoExternalizeScripts !== false
    });
    if (audit.errors.length > 0) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw new Error(`无法启动本地模拟器：${audit.errors.join("；")}`);
    }
    // Note: redapp dev NEVER accepts --source or --api-base
    const devArgs = ["dev", "--dir", stageDir, ...(flags["no-open"] ? ["--no-open"] : []), ...envArgs, "--agent"];
    const isWin = process.platform === "win32";
    const ext = path.extname(binPath).toLowerCase();
    const child = spawn(binPath, devArgs, {
      stdio: "inherit",
      shell: isWin && (ext === ".cmd" || ext === ".bat")
    });
    const cleanup = () => {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    };
    process.on("SIGINT", () => child.kill("SIGINT"));
    process.on("SIGTERM", () => child.kill("SIGTERM"));
    return await new Promise((resolve) => {
      child.on("close", (code) => {
        cleanup();
        resolve(typeof code === "number" ? code : 1);
      });
      child.on("error", () => {
        cleanup();
        resolve(1);
      });
    });
  }

  throw new Error(`未知 xhs 子命令 "${subAction}"，请运行 \`node publish.mjs xhs help\` 查看用法。`);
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
  for (const c of report.environment || []) console.log(`${c.ok ? "✓" : "!"} ${c.name}: ${c.detail}${c.ok ? "" : " · " + c.fix}`);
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
  console.log(`已上线 ${report.summary.live} · 已提交 ${report.summary.submitted} · 已上传 ${report.summary.uploaded} · 待操作 ${report.summary.pending} · 失败 ${report.summary.failed} · 待核对 ${report.summary.unknown}`);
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
    if ((flags.version && command === "help") || command === 'version') {
      console.log(asJson ? JSON.stringify({version:VERSION}) : VERSION);
      return;
    }
    if (command === "help" || flags.help) {
      console.log([
        `EasyGame ${VERSION} — AI Mini-Game Multi-Platform Publisher (publish.mjs)`,
        "",
        "用法:",
        "  node publish.mjs preflight <projectDir> [--platforms a,b | --preset name] [--auth] [--json]",
        "  node publish.mjs promo <projectDir> [--parts check,copy,art,video] [--languages zh-CN,en,ja,ko,es,fr] [--seconds 6] [--ai off|copy|image|both] [--image-model name] [--style text] [--json]",
        "  node publish.mjs studio [--workspace <dir>] [--port 4173] [--no-open]",
        "  node publish.mjs list [--json]",
        "  node publish.mjs doctor [--platforms a,b | --preset name] [--auth] [--environment] [--json]",
        "  node publish.mjs doctor --project <projectDir> [--platforms a,b | --preset name] [--config file] [--prompt] [--json]",
        "  node publish.mjs doctor --project <projectDir> --fix [--apply] [--json] | --backups [--json] | --rollback [backupId] [--json]",
        "  node publish.mjs import <game.zip> [--workspace <dir>] [--name <folder>] [--overwrite] [--json]",
        "  node publish.mjs import-git <https://...> [--workspace <dir>] [--branch <ref>] [--subdir <path>] [--name <folder>] [--overwrite] [--json]",
        "  node publish.mjs setup  [--platforms a,b | --preset name] [--yes] [--json]",
        "  node publish.mjs login  [--platforms a,b | --preset name] [--dry-run] [--json]",
        "  node publish.mjs scan <rootDir> [--depth 2] [--json]",
        "  node publish.mjs inspect <projectDir> [--config file] [--json]",
        "  node publish.mjs plan <projectDir> [--platforms a,b | --preset name] [--config file] [--out dir] [--json]",
        "  node publish.mjs pack <projectDir> [--platforms a,b | --preset name] [--config file] [--out dir] [--open] [--json]",
        "  node publish.mjs run  <projectDir> [--platforms a,b | --preset name] [--config file] [--out dir] [--execute] [--confirm-submit] [--xhs-preview-confirmed] [--open] [--json]",
        "  node publish.mjs plan|pack|run <projectDir> --release rel_<id> [--platforms a,b] [--json]",
        "  正式提交冻结版本: run ... --platforms a,b --execute --confirm-submit --scope <plan.scope>（5 分钟内一次有效）",
        "  node publish.mjs status <outDirOrProjectDir> [--live] [--json]",
        "  node publish.mjs open <outDir>",
        "  node publish.mjs create-taptap-draft <projectDir> --dev-id <id> [--title <name>] [--category casual] [--package-type h5] [--idempotency-key <key>] [--yes] [--json]",
        "  node publish.mjs xhs <audit|whoami|login|config|list|status|edit|dev|install-skills> [args...] [--json]"
      ].join("\n"));
      process.exitCode = 0;
      return;
    }

    if (Object.hasOwn(flags, "release") && !["plan", "pack", "run"].includes(command))
      throw new Error("--release 仅支持 plan、pack、run");
    if (Object.hasOwn(flags, "scope") || Object.hasOwn(flags, "confirm-scope")) {
      if (!flags.release || !flags["confirm-submit"] || (Object.hasOwn(flags, "scope") && Object.hasOwn(flags, "confirm-scope")))
        throw new Error("--scope 仅用于确认冻结版本提交");
    }
    if (command === 'preflight' || command === 'promo') {
      const {generate} = await import('./promo.mjs');
      const {loadLlmSettings} = await import('./studio.mjs');
      const settings = flags.ai && flags.ai !== 'off' ? loadLlmSettings() : undefined;
      const report = await generate(path.resolve(positionals[0] || '.'), registry, selectPlatforms(registry,flags), {
        parts: command==='preflight'?'check':flags.parts, languages:flags.languages, seconds:flags.seconds,
        auth:flags.auth, ai:flags.ai, imageModel:flags['image-model'], style:flags.style
      },settings);
      if (asJson) console.log(JSON.stringify(report,null,2));
      else {
        if (report.check) {
          console.log(`推荐优先检查：${report.check.recommended.join('、') || '暂无'}（本地体检）`);
          for (const r of report.check.rows) console.log(`${r.name} · ${r.route} · ${r.status}  ${[...r.blockers,...r.fixes,...r.warnings].join('；')}`);
        }
        for (const warning of report.warnings) console.log(`提示：${warning}`);
        if (report.output) console.log(`素材目录：${report.output}`);
      }
      if (report.partial) process.exitCode=3;
      return;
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
      process.exitCode = 0;
      return;
    }

    if (command === "import") {
      const zipPath = positionals[0];
      if (!zipPath) throw new Error("缺少参数 <zipPath>（用法：publish.mjs import <game.zip> [--workspace <dir>] [--name <folder>] [--overwrite]）。");
      const { importZipFile } = await import("./import-project.mjs");
      const workspaceDir = flags.workspace ? path.resolve(String(flags.workspace)) : process.cwd();
      const report = importZipFile(zipPath, {
        workspaceDir,
        projectName: flags.name ? String(flags.name) : undefined,
        overwrite: Boolean(flags.overwrite)
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`已安全导入 ZIP 工程：${report.projectName}`);
        console.log(`目录：${report.projectDir}`);
        console.log(`类型：${report.detectedKind} · 文件数：${report.fileCount} · 体积：${(report.totalBytes / 1048576).toFixed(2)} MiB`);
        console.log(`代码体检：通过 ${report.doctorSummary.pass} · 告警 ${report.doctorSummary.warning} · 受阻 ${report.doctorSummary.blocked}`);
      }
      process.exitCode = 0;
      return;
    }

    if (command === "import-git") {
      const repoUrl = positionals[0];
      if (!repoUrl) throw new Error("缺少参数 <repoUrl>（用法：publish.mjs import-git <https://github.com/user/repo> [--branch main] [--subdir path] [--workspace <dir>] [--name <folder>] [--overwrite]）。");
      const { importGitRepo } = await import("./import-project.mjs");
      const workspaceDir = flags.workspace ? path.resolve(String(flags.workspace)) : process.cwd();
      const report = importGitRepo({
        repoUrl,
        workspaceDir,
        branch: flags.branch ? String(flags.branch) : undefined,
        subdir: flags.subdir ? String(flags.subdir) : undefined,
        projectName: flags.name ? String(flags.name) : undefined,
        overwrite: Boolean(flags.overwrite),
        allowLocalFile: process.env.EASYGAME_ALLOW_LOCAL_GIT === "1"
      });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`已安全克隆导入 Git 工程：${report.projectName}`);
        console.log(`来源：${report.repoUrl}${report.branch ? ` (${report.branch})` : ""}`);
        console.log(`目录：${report.projectDir}`);
        console.log(`类型：${report.detectedKind} · 文件数：${report.fileCount} · 体积：${(report.totalBytes / 1048576).toFixed(2)} MiB`);
        console.log(`代码体检：通过 ${report.doctorSummary.pass} · 告警 ${report.doctorSummary.warning} · 受阻 ${report.doctorSummary.blocked}`);
      }
      process.exitCode = 0;
      return;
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
      process.exitCode = res.exitCode === 0 ? 0 : 1;
      return;
    }

    if (command === "list") {
      asJson ? console.log(JSON.stringify(registry, null, 2)) : printHumanList(registry);
      process.exitCode = 0;
      return;
    }

    if (command === "doctor") {
      const hasProjectFlag = Object.hasOwn(flags, "project");
      if (hasProjectFlag && (typeof flags.project !== "string" || !flags.project.trim())) {
        throw new Error("--project 需要指定游戏工程目录路径。");
      }
      if (hasProjectFlag && positionals[0] && path.resolve(flags.project) !== path.resolve(positionals[0])) {
        throw new Error("请勿同时指定不同的 --project 与位置参数目录。");
      }
      const projectTarget = hasProjectFlag ? flags.project : (positionals[0] || null);
      const selected = selectPlatforms(registry, flags);
      if (projectTarget) {
        if (flags.auth || flags.environment) {
          throw new Error("doctor --project 为纯本地只读工程代码体检，不支持与 --auth 或 --environment 同时使用；检查本机环境或登录态请运行 `doctor --environment` / `doctor --auth`。");
        }
        if (flags.backups) {
          const { listDoctorBackups } = await import("./project-doctor-fix.mjs");
          const backups = listDoctorBackups(projectTarget);
          const payload = { ok: true, version: VERSION, projectDir: path.resolve(projectTarget), backups };
          if (asJson) {
            console.log(JSON.stringify(payload, null, 2));
          } else if (backups.length === 0) {
            console.log("当前项目暂无 doctor --fix 备份记录。");
          } else {
            console.log(`EasyGame Doctor Backups（共 ${backups.length} 条，按时间倒序）：`);
            for (const b of backups) {
              console.log(`- ${b.id} | 文件 ${b.fileCount} 个 | ${b.restoredAt ? `已回滚于 ${b.restoredAt}` : "未回滚"}`);
            }
          }
          process.exitCode = 0;
          return;
        }
        if (flags.rollback) {
          const { rollbackDoctorFixes } = await import("./project-doctor-fix.mjs");
          const backupId = typeof flags.rollback === "string" && flags.rollback.trim() ? flags.rollback.trim() : null;
          const result = rollbackDoctorFixes({
            projectDir: projectTarget,
            backupId,
            platforms: selected,
            configPath: flags.config || null,
            registry
          });
          result.version = VERSION;
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(`EasyGame Doctor Rollback — 已校验 SHA-256 并回滚备份 ${result.backupId}`);
            console.log(`已恢复文件：${result.filesRestored.length} 个${result.filesRemoved.length ? `，移除新建文件：${result.filesRemoved.length} 个` : ""}`);
          }
          process.exitCode = 0;
          return;
        }
        if (flags.fix) {
          const { applyDoctorFixes } = await import("./project-doctor-fix.mjs");
          const result = applyDoctorFixes({
            projectDir: projectTarget,
            platforms: selected,
            configPath: flags.config || null,
            registry,
            apply: Boolean(flags.apply)
          });
          result.version = VERSION;
          if (asJson) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            const modeLabel = result.applied ? "已备份并应用修复" : "干跑预览（未修改任何文件，追加 --apply 执行写入）";
            console.log(`EasyGame Doctor Fix — ${modeLabel}`);
            console.log(`发现可自动修复项：${result.fixCount} 处（涉及 ${result.filesAffected.length} 个文件）`);
            if (result.backupDir) console.log(`自动备份目录：${result.backupDir}`);
            for (const fx of result.fixes) {
              console.log(`- [${fx.ruleId}] ${fx.file}：${fx.description}（${fx.before} -> ${fx.after || "(移除)"}）`);
            }
          }
          process.exitCode = 0;
          return;
        }
        const { diagnoseProject, formatProjectDoctorReport, buildDoctorFixPrompt } = await import("./project-doctor.mjs");
        const report = diagnoseProject({
          projectDir: projectTarget,
          platforms: selected,
          configPath: flags.config || null,
          registry
        });
        report.version = VERSION;
        if (flags.prompt) {
          const aiFixPrompt = buildDoctorFixPrompt(report);
          if (asJson) {
            report.aiFixPrompt = aiFixPrompt;
            console.log(JSON.stringify(report, null, 2));
          } else {
            console.log(aiFixPrompt);
          }
        } else {
          asJson ? console.log(JSON.stringify(report, null, 2)) : console.log(formatProjectDoctorReport(report));
        }
        process.exitCode = 0;
        return;
      }
      if (flags.prompt || flags.fix || flags.apply || flags.rollback || flags.backups) {
        throw new Error("--prompt / --fix / --apply / --rollback / --backups 仅支持与 doctor --project <projectDir> 同时使用。");
      }
      const report = runDoctor(registry, selected, { checkAuth: Boolean(flags.auth) });
      report.version = VERSION;
      if (flags.environment) report.environment = await environmentChecks();
      asJson ? console.log(JSON.stringify(report, null, 2)) : printHumanDoctor(report);
      process.exitCode = 0;
      return;
    }

    if (command === "xhs") {
      const code = await handleXhsCommand(positionals, flags, registry, asJson);
      process.exitCode = code;
      return;
    }

    if (command === "login") {
      const selected = selectPlatforms(registry, flags);
      const report = await runLoginHelper(registry, selected, { dryRun: Boolean(flags["dry-run"]) });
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
      process.exitCode = report.ok ? 0 : 1;
      return;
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
      process.exitCode = 0;
      return;
    }

    if (command === "setup") {
      const selected = selectPlatforms(registry, flags);
      const report = await runSetup(registry, selected, { executeYes: Boolean(flags.yes) });
      if (asJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`一键补装官方 CLI | executed=${report.executed}`);
        for (const a of report.actions) {
          console.log(`- ${a.platformId.padEnd(22)} ${a.status.padEnd(24)} ${a.syncCmd || a.installCmd || ""}`);
        }
        if (!report.executed) console.log("\n提示：确认后追加 --yes 即可自动执行上述官方安装命令。");
      }
      process.exitCode = report.ok ? 0 : 1;
      return;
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
      process.exitCode = 0;
      return;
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
      process.exitCode = 0;
      return;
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
      const previewConfirmedFlag = Boolean(flags["xhs-preview-confirmed"]);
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

      if (!release && flags['input-digest']) {
        recheck = async () => {
          const data = loadProjectConfig(absProject,flags.config).data;
          if (await publishDigest(absProject,data) !== flags['input-digest'])
            fail('RELEASE_STALE','发布期间工程或配置发生变化，已停止写入，请重新预览。');
        };
      }
      const results = [];
      for (const platform of selected) {
        process.send?.({ current:platform.id, done:results.map(r => [r.platformId,resultBucket(r)]) });
        const context = { inspection, config: cfg, outRoot: outDir, mode: command, execute, confirmSubmit, canvasRelease, previewConfirmedFlag, recheck };
        if (!release) {
          try {
            await recheck?.();
            const result = await executeForPlatform(platform, context);
            const commands = [...(result.steps || []),result.commandResult].filter(Boolean);
            const uncertain = result.outcomeUnknown || result.httpStatus === 0 || result.httpStatus >= 500 ||
              commands.some(c => c.exitCode === -1 || c.result?.code === 'OUTCOME_UNKNOWN') ||
              /OUTCOME_UNKNOWN/.test(result.reason);
            if (result.status === 'failed' && uncertain) result.status = 'unknown';
            results.push(result);
          } catch (err) {
            const stale = err.code === 'RELEASE_STALE';
            results.push({platformId:platform.id, name:platform.name, code:err.code,
              status:stale ? 'blocked' : execute && platform.tier === 'A' ? 'unknown' : 'failed', reason:err.message});
          }
          continue;
        }
        const prepared = release.prepared.find(t => t.platformId === platform.id);
        const base = { name: platform.name, tier: platform.tier, portalUrl: platform.portalUrl,
          releaseId: release.releaseId, ...prepared };
        const douyinDraft = platform.id === "douyin-xiaozhan" && !confirmSubmit && prepared.official === "cli_simulator_passed";
        const xhsPreview = platform.id === "xiaohongshu-widget" && !confirmSubmit && prepared.verification === "passed";
        if (!execute || platform.tier !== "A" || (prepared.outcome !== "verified" && !douyinDraft && !xhsPreview)) {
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

      for (const r of results) r.bucket = resultBucket(r);
      const summary = summarize(results);
      const hasErrors = summary.failed + summary.unknown > 0 || results.some(r => r.bucket === 'blocked' && r.code && r.code !== 'ALREADY_SUBMITTED');
      const report = {
        ok: !hasErrors, complete: !hasErrors && !summary.pending,
        version: VERSION,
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
      process.exitCode = hasErrors ? 1 : 0;
      return;
    }

    throw new Error(`未知命令 "${command}"，请运行 --help 查看用法。`);
  } catch (err) {
    if (asJson) console.log(JSON.stringify({ ok: false, code: err.code, error: err.message }, null, 2));
    else console.error(`错误: ${err.message}`);
    process.exitCode = 2;
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main();
}

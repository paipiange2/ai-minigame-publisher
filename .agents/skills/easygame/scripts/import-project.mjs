import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractZipSafe, inspectProject, loadProjectConfig } from "./publish.mjs";
import { diagnoseProject } from "./project-doctor.mjs";

export const MAX_ZIP_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const MAX_IMPORT_UNPACKED_BYTES = 100 * 1024 * 1024;
export const MAX_IMPORT_FILE_COUNT = 5000;

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

export function sanitizeProjectFolderName(rawName) {
  const base = path.basename(String(rawName || "").trim(), ".zip").trim();
  const cleaned = base
    .replace(/[\\/:*?"<>|\0]+/g, "-")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 64);
  if (!cleaned || cleaned === "." || cleaned === ".." || WINDOWS_RESERVED.test(cleaned)) {
    throw fail("INVALID_PROJECT_NAME", `无效的项目文件夹名：${rawName || "(空)"}`);
  }
  return cleaned;
}

/**
 * Inspect ZIP Central Directory BEFORE inflating to reject zip bombs,
 * excessive entry counts, and symbolic links up front.
 */
export function precheckZipArchive(zipBuf, {
  maxArchiveBytes = MAX_ZIP_ARCHIVE_BYTES,
  maxUnpackedBytes = MAX_IMPORT_UNPACKED_BYTES,
  maxFiles = MAX_IMPORT_FILE_COUNT
} = {}) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw fail("INVALID_ZIP", "无效的 ZIP 文件：内容过小或损坏");
  }
  if (zipBuf.length > maxArchiveBytes) {
    throw fail("ZIP_TOO_LARGE", `ZIP 文件体积 ${(zipBuf.length / 1048576).toFixed(2)} MiB 超过 ${(maxArchiveBytes / 1048576).toFixed(0)} MiB 上限`);
  }
  const minEocd = Math.max(0, zipBuf.length - 22 - 65535);
  let eocdOff = -1;
  for (let i = zipBuf.length - 22; i >= minEocd; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff === -1) throw fail("INVALID_ZIP", "文件不是有效的 ZIP 归档");

  const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOff + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
  if (cdOffset + cdSize > zipBuf.length) throw fail("INVALID_ZIP", "ZIP 目录结构越界或损坏");
  if (totalEntries > maxFiles) {
    throw fail("ZIP_TOO_MANY_FILES", `ZIP 内文件数 ${totalEntries} 超过安全上限 ${maxFiles}`);
  }

  let declaredTotal = 0;
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw fail("INVALID_ZIP", `ZIP 第 ${i + 1} 项目录签名无效`);
    }
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const extAttrs = zipBuf.readUInt32LE(pos + 38);
    const unixMode = (extAttrs >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw fail("ZIP_SYMLINK_FORBIDDEN", "安全拦截：ZIP 内不允许包含符号链接");
    }
    declaredTotal += uncompSize;
    if (declaredTotal > maxUnpackedBytes) {
      throw fail("ZIP_UNPACKED_TOO_LARGE", `ZIP 解压后体积超过安全上限 ${(maxUnpackedBytes / 1048576).toFixed(0)} MiB`);
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return { totalEntries, declaredTotal };
}

function measureDir(rootDir, maxUnpackedBytes, maxFiles) {
  let fileCount = 0;
  let totalBytes = 0;
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) throw fail("ZIP_SYMLINK_FORBIDDEN", `检测到非法符号链接：${ent.name}`);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        fileCount += 1;
        totalBytes += fs.statSync(full).size;
        if (fileCount > maxFiles) {
          throw fail("ZIP_TOO_MANY_FILES", `解压文件数超过安全上限 ${maxFiles}`);
        }
        if (totalBytes > maxUnpackedBytes) {
          throw fail("ZIP_UNPACKED_TOO_LARGE", `解压总体积超过安全上限 ${(maxUnpackedBytes / 1048576).toFixed(0)} MiB`);
        }
      }
    }
  }
  walk(rootDir);
  return { fileCount, totalBytes };
}

function unwrapSingleContainerDir(rootDir, maxDepth = 3) {
  let current = rootDir;
  let unwrappedLevels = 0;
  const entryMarkers = new Set(["index.html", "game.js", "package.json", "publish.config.json", "openplay.json"]);
  for (let i = 0; i < maxDepth; i += 1) {
    const entries = fs.readdirSync(current, { withFileTypes: true }).filter(e => e.name !== "__MACOSX" && e.name !== ".DS_Store");
    if (entries.some(e => e.isFile() && entryMarkers.has(e.name.toLowerCase()))) break;
    if (entries.length === 1 && entries[0].isDirectory()) {
      current = path.join(current, entries[0].name);
      unwrappedLevels += 1;
    } else {
      break;
    }
  }
  return { effectiveDir: current, unwrappedLevels };
}

function moveDirSafe(fromDir, toDir) {
  try {
    fs.renameSync(fromDir, toDir);
  } catch (err) {
    if (err.code !== "EXDEV" && err.code !== "EPERM") throw err;
    fs.cpSync(fromDir, toDir, { recursive: true });
  }
}

export function importZipBuffer({
  zipBuffer,
  workspaceDir,
  projectName,
  fileName = "imported-game.zip",
  overwrite = false,
  limits = {}
} = {}) {
  if (!workspaceDir || !fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) {
    throw fail("INVALID_WORKSPACE", `工作区目录不存在：${workspaceDir || "(空)"}`);
  }
  const absWorkspace = fs.realpathSync(workspaceDir);
  const folderName = sanitizeProjectFolderName(projectName || fileName);
  const targetDir = path.resolve(absWorkspace, folderName);
  const rel = path.relative(absWorkspace, targetDir);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) {
    throw fail("OUTSIDE_WORKSPACE", "导入路径超出当前工作区目录");
  }

  const maxArchiveBytes = limits.maxArchiveBytes ?? MAX_ZIP_ARCHIVE_BYTES;
  const maxUnpackedBytes = limits.maxUnpackedBytes ?? MAX_IMPORT_UNPACKED_BYTES;
  const maxFiles = limits.maxFiles ?? MAX_IMPORT_FILE_COUNT;

  precheckZipArchive(zipBuffer, { maxArchiveBytes, maxUnpackedBytes, maxFiles });

  if (fs.existsSync(targetDir)) {
    if (!overwrite) {
      throw fail("PROJECT_EXISTS", `工作区内已存在同名项目「${folderName}」，请更换名称或显式允许覆盖`);
    }
  }

  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "eg-import-zip-"));
  const extractDir = path.join(stageRoot, "extracted");
  try {
    extractZipSafe(zipBuffer, extractDir);
    const measured = measureDir(extractDir, maxUnpackedBytes, maxFiles);
    if (measured.fileCount === 0) {
      throw fail("EMPTY_ZIP", "ZIP 归档内未包含有效游戏文件");
    }
    const { effectiveDir, unwrappedLevels } = unwrapSingleContainerDir(extractDir);
    if (fs.existsSync(targetDir) && overwrite) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    moveDirSafe(effectiveDir, targetDir);

    const { data: cfg } = loadProjectConfig(targetDir);
    const inspection = inspectProject(targetDir, cfg);
    const doctor = diagnoseProject({ projectDir: targetDir });

    return {
      ok: true,
      projectName: folderName,
      projectDir: targetDir,
      unwrappedLevels,
      fileCount: measured.fileCount,
      totalBytes: measured.totalBytes,
      detectedKind: inspection.detectedKind,
      title: cfg.title || inspection.inferredTitle || folderName,
      entryFile: inspection.entryFile,
      webRoot: path.relative(targetDir, inspection.webRoot || targetDir).replaceAll("\\", "/") || ".",
      doctorSummary: doctor.summary
    };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

export function importZipFile(zipFilePath, options = {}) {
  const absZip = path.resolve(String(zipFilePath || ""));
  if (!fs.existsSync(absZip) || !fs.statSync(absZip).isFile()) {
    throw fail("ZIP_NOT_FOUND", `找不到 ZIP 文件：${absZip}`);
  }
  const stat = fs.statSync(absZip);
  const maxArchiveBytes = options.limits?.maxArchiveBytes ?? MAX_ZIP_ARCHIVE_BYTES;
  if (stat.size > maxArchiveBytes) {
    throw fail("ZIP_TOO_LARGE", `ZIP 文件体积 ${(stat.size / 1048576).toFixed(2)} MiB 超过 ${(maxArchiveBytes / 1048576).toFixed(0)} MiB 上限`);
  }
  const zipBuffer = fs.readFileSync(absZip);
  return importZipBuffer({
    ...options,
    zipBuffer,
    fileName: path.basename(absZip)
  });
}

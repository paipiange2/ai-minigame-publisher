import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { collectFiles } from "./publish.mjs";
import { buildDoctorFixPrompt, diagnoseProject } from "./project-doctor.mjs";

const BACKUP_ROOT_NAME = ".easygame-doctor-backup";
const SAFE_BACKUP_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function inside(root, target) {
  const full = path.resolve(root, target);
  const rel = path.relative(root, full);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) {
    throw new Error(`路径越界：${target}`);
  }
  return full;
}

function toPosix(p) {
  return p.replaceAll("\\", "/");
}

function relativeRef(fromFileAbs, targetAbs) {
  const rel = toPosix(path.relative(path.dirname(fromFileAbs), targetAbs));
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function computeFileFixes(absProject, webRootAbs, report) {
  const files = collectFiles(webRootAbs);
  const exactMap = new Map();
  const lowerMap = new Map();
  const lowerConflicts = new Set();
  for (const f of files) {
    exactMap.set(f.relPath, f.absPath);
    const low = f.relPath.toLowerCase();
    if (lowerMap.has(low)) lowerConflicts.add(low);
    else lowerMap.set(low, f.relPath);
  }

  const fixes = [];
  const pendingWrites = new Map(); // absPath -> { absFile, relDisplay, existed, original, updated }

  const loadEditable = (absFile, { allowCreate = false } = {}) => {
    if (pendingWrites.has(absFile)) return pendingWrites.get(absFile);
    const existed = fs.existsSync(absFile);
    if (!existed && !allowCreate) {
      throw new Error(`文件不存在：${absFile}`);
    }
    const original = existed ? fs.readFileSync(absFile, "utf8") : "";
    const entry = {
      absFile,
      relDisplay: toPosix(path.relative(absProject, absFile)),
      existed,
      original,
      updated: original
    };
    pendingWrites.set(absFile, entry);
    return entry;
  };

  for (const f of files) {
    const ext = path.extname(f.relPath).toLowerCase();
    if (ext === ".html" || ext === ".htm") {
      const entry = loadEditable(f.absPath);
      let html = entry.updated;

      // 1. Remove custom CSP <meta> tags
      html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>\s*/gi, (match) => {
        fixes.push({
          ruleId: "XHS_CUSTOM_CSP_META",
          file: entry.relDisplay,
          description: "移除自定义 CSP meta 标签（由平台容器统一管理）",
          before: match.trim(),
          after: ""
        });
        return "";
      });

      // 2. Remove safe self-referential <base href="."> / <base href="./">
      html = html.replace(/<base\b[^>]*href\s*=\s*(?:"\.\/?"|'\.\/?')[^>]*>\s*/gi, (match) => {
        fixes.push({
          ruleId: "XHS_BASE_HREF_FORBIDDEN",
          file: entry.relDisplay,
          description: "移除自引用 <base href>，满足小红书容器约束",
          before: match.trim(),
          after: ""
        });
        return "";
      });

      // 3. Replace exact no-op javascript:void(0) / javascript:; hrefs with "#"
      html = html.replace(
        /(\bhref\s*=\s*)(["'])\s*javascript\s*:\s*(?:void\s*\(\s*0\s*\)\s*;?|;)\s*\2/gi,
        (full, prefix, q) => {
          fixes.push({
            ruleId: "XHS_JAVASCRIPT_URI",
            file: entry.relDisplay,
            description: "将空操作 javascript: 伪协议链接替换为 #",
            before: full.trim(),
            after: `${prefix}${q}#${q}`
          });
          return `${prefix}${q}#${q}`;
        }
      );

      // 4. Rewrite root-absolute & case-mismatched local HTML src/href/poster
      html = html.replace(
        /(\b(?:src|href|poster)\s*=\s*)(["'])([^"'?#]+)([^"']*)\2/gi,
        (full, prefix, q, rawRef, tail) => {
          if (/^(?:https?:|data:|blob:|mailto:|javascript:|\/\/|#)/i.test(rawRef)) return full;
          if (rawRef.startsWith("/")) {
            const candidateRel = rawRef.replace(/^\/+/, "");
            const exact = exactMap.get(candidateRel);
            const low = candidateRel.toLowerCase();
            const resolvedRel = exact ? candidateRel : (!lowerConflicts.has(low) ? lowerMap.get(low) : null);
            if (!resolvedRel) return full;
            const targetAbs = exactMap.get(resolvedRel);
            const nextRef = relativeRef(f.absPath, targetAbs);
            fixes.push({
              ruleId: "RESOURCE_ROOT_ABSOLUTE",
              file: entry.relDisplay,
              description: "将根目录绝对路径改为相对路径",
              before: `${rawRef}${tail}`,
              after: `${nextRef}${tail}`
            });
            return `${prefix}${q}${nextRef}${tail}${q}`;
          }
          // Relative path case-mismatch fix
          const resolvedAbs = path.resolve(path.dirname(f.absPath), rawRef);
          const relFromWeb = toPosix(path.relative(webRootAbs, resolvedAbs));
          if (relFromWeb.startsWith("..") || exactMap.has(relFromWeb)) return full;
          const low = relFromWeb.toLowerCase();
          if (!lowerConflicts.has(low) && lowerMap.has(low)) {
            const actualRel = lowerMap.get(low);
            const nextRef = relativeRef(f.absPath, exactMap.get(actualRel));
            fixes.push({
              ruleId: "MISSING_RESOURCE",
              file: entry.relDisplay,
              description: "修正本地资源路径大小写以匹配真实文件",
              before: `${rawRef}${tail}`,
              after: `${nextRef}${tail}`
            });
            return `${prefix}${q}${nextRef}${tail}${q}`;
          }
          return full;
        }
      );

      entry.updated = html;
    } else if (ext === ".css") {
      const entry = loadEditable(f.absPath);
      let css = entry.updated;

      css = css.replace(
        /(url\(\s*)(["']?)([^"')?#]+)([^"')]*)\2(\s*\))/gi,
        (full, open, q, rawRef, tail, close) => {
          if (/^(?:https?:|data:|blob:|\/\/|#)/i.test(rawRef)) return full;
          if (rawRef.startsWith("/")) {
            const candidateRel = rawRef.replace(/^\/+/, "");
            const exact = exactMap.get(candidateRel);
            const low = candidateRel.toLowerCase();
            const resolvedRel = exact ? candidateRel : (!lowerConflicts.has(low) ? lowerMap.get(low) : null);
            if (!resolvedRel) return full;
            const targetAbs = exactMap.get(resolvedRel);
            const nextRef = toPosix(path.relative(path.dirname(f.absPath), targetAbs));
            fixes.push({
              ruleId: "RESOURCE_ROOT_ABSOLUTE",
              file: entry.relDisplay,
              description: "将 CSS 根绝对路径改为相对路径",
              before: `url(${q}${rawRef}${tail}${q})`,
              after: `url(${q}${nextRef}${tail}${q})`
            });
            return `${open}${q}${nextRef}${tail}${q}${close}`;
          }
          const resolvedAbs = path.resolve(path.dirname(f.absPath), rawRef);
          const relFromWeb = toPosix(path.relative(webRootAbs, resolvedAbs));
          if (relFromWeb.startsWith("..") || exactMap.has(relFromWeb)) return full;
          const low = relFromWeb.toLowerCase();
          if (!lowerConflicts.has(low) && lowerMap.has(low)) {
            const actualRel = lowerMap.get(low);
            const nextRef = toPosix(path.relative(path.dirname(f.absPath), exactMap.get(actualRel)));
            fixes.push({
              ruleId: "MISSING_RESOURCE",
              file: entry.relDisplay,
              description: "修正 CSS 资源路径大小写",
              before: `url(${q}${rawRef}${tail}${q})`,
              after: `url(${q}${nextRef}${tail}${q})`
            });
            return `${open}${q}${nextRef}${tail}${q}${close}`;
          }
          return full;
        }
      );

      entry.updated = css;
    }
  }

  // 5. Douyin landscape Feed button conflict in openplay.json
  if (report.openplay?.feedOrientation === "landscape" && report.openplay?.customDetailEntryButton === true) {
    const opAbs = inside(absProject, report.openplay.file);
    if (fs.existsSync(opAbs)) {
      const entry = loadEditable(opAbs);
      try {
        const parsed = JSON.parse(entry.updated.replace(/^\uFEFF/, ""));
        if (parsed.customDetailEntryButton === true) {
          parsed.customDetailEntryButton = false;
          entry.updated = JSON.stringify(parsed, null, 2) + "\n";
          fixes.push({
            ruleId: "DOUYIN_LANDSCAPE_FEED_BUTTON_CONFLICT",
            file: entry.relDisplay,
            description: "横屏抖音 Feed 强制使用平台主按钮（customDetailEntryButton: false）",
            before: '"customDetailEntryButton": true',
            after: '"customDetailEntryButton": false'
          });
        }
      } catch { /* ignore malformed JSON */ }
    }
  }

  // 6. Explicit entryDir: "dist" in publish.config.json when ENTRY_SUBDIR_UNCONFIGURED is reported
  if ((report.findings || []).some(f => f.id === "ENTRY_SUBDIR_UNCONFIGURED")) {
    const cfgAbs = inside(absProject, "publish.config.json");
    const entry = loadEditable(cfgAbs, { allowCreate: true });
    try {
      const parsed = entry.existed && entry.updated.trim()
        ? JSON.parse(entry.updated.replace(/^\uFEFF/, ""))
        : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !parsed.entryDir) {
        parsed.entryDir = "dist";
        entry.updated = JSON.stringify(parsed, null, 2) + "\n";
        fixes.push({
          ruleId: "ENTRY_SUBDIR_UNCONFIGURED",
          file: entry.relDisplay,
          description: '在 publish.config.json 中显式声明 entryDir: "dist"',
          before: entry.existed ? "(未配置 entryDir)" : "(新建 publish.config.json)",
          after: '"entryDir": "dist"'
        });
      }
    } catch { /* ignore malformed JSON */ }
  }

  const changedFiles = [...pendingWrites.values()].filter(e => !e.existed || e.updated !== e.original);
  return { fixes, changedFiles };
}

export function listDoctorBackups(projectDir) {
  const absProject = path.resolve(projectDir);
  const root = path.join(absProject, BACKUP_ROOT_NAME);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
  const items = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory() || !SAFE_BACKUP_ID_RE.test(ent.name)) continue;
    const dir = path.join(root, ent.name);
    const manifestPath = path.join(dir, "backup-manifest.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const files = Array.isArray(manifest.files) ? manifest.files : [];
      items.push({
        id: ent.name,
        backupDir: toPosix(path.relative(absProject, dir)),
        createdAt: manifest.createdAt || null,
        restoredAt: manifest.restoredAt || null,
        fileCount: files.length,
        files: files.map(f => f.file)
      });
    } catch { /* ignore broken manifest */ }
  }
  items.sort((a, b) => String(b.id).localeCompare(String(a.id)));
  return items;
}

export function planDoctorFixes({ projectDir, platforms = null, configPath = null, registry = null } = {}) {
  const absProject = path.resolve(projectDir);
  const report = diagnoseProject({ projectDir: absProject, platforms, configPath, registry });
  const webRootRel = report.project?.webRoot && report.project.webRoot !== "." ? report.project.webRoot : ".";
  const webRootAbs = inside(absProject, webRootRel);
  const { fixes, changedFiles } = computeFileFixes(absProject, webRootAbs, report);

  return {
    ok: true,
    applied: false,
    projectDir: absProject,
    fixCount: fixes.length,
    filesAffected: changedFiles.map(c => c.relDisplay),
    fixes,
    beforeSummary: report.summary,
    backups: listDoctorBackups(absProject),
    report
  };
}

export function applyDoctorFixes({ projectDir, platforms = null, configPath = null, registry = null, apply = false } = {}) {
  const absProject = path.resolve(projectDir);
  const report = diagnoseProject({ projectDir: absProject, platforms, configPath, registry });
  const webRootRel = report.project?.webRoot && report.project.webRoot !== "." ? report.project.webRoot : ".";
  const webRootAbs = inside(absProject, webRootRel);
  const { fixes, changedFiles } = computeFileFixes(absProject, webRootAbs, report);

  if (!apply || changedFiles.length === 0) {
    return {
      ok: true,
      applied: false,
      projectDir: absProject,
      fixCount: fixes.length,
      filesAffected: changedFiles.map(c => c.relDisplay),
      fixes,
      beforeSummary: report.summary,
      afterSummary: report.summary,
      backupId: null,
      backupDir: null,
      backups: listDoctorBackups(absProject),
      report,
      aiFixPrompt: buildDoctorFixPrompt(report)
    };
  }

  const baseStamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupRoot = path.join(absProject, BACKUP_ROOT_NAME);
  let backupId = baseStamp;
  let seq = 1;
  while (fs.existsSync(path.join(backupRoot, backupId))) {
    backupId = `${baseStamp}-${seq++}`;
  }
  const backupDir = path.join(backupRoot, backupId);
  fs.mkdirSync(backupDir, { recursive: true });
  const manifest = { schemaVersion: 1, id: backupId, createdAt: new Date().toISOString(), files: [] };

  for (const item of changedFiles) {
    if (item.existed) {
      const rawBuf = fs.readFileSync(item.absFile);
      const bakPath = inside(backupDir, item.relDisplay);
      fs.mkdirSync(path.dirname(bakPath), { recursive: true });
      fs.writeFileSync(bakPath, rawBuf);
      manifest.files.push({ file: item.relDisplay, existed: true, sha256: sha256(rawBuf) });
    } else {
      manifest.files.push({ file: item.relDisplay, existed: false, sha256: null });
    }
  }
  fs.writeFileSync(path.join(backupDir, "backup-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  for (const item of changedFiles) {
    fs.mkdirSync(path.dirname(item.absFile), { recursive: true });
    fs.writeFileSync(item.absFile, item.updated, "utf8");
  }

  const afterReport = diagnoseProject({ projectDir: absProject, platforms, configPath, registry });
  return {
    ok: true,
    applied: true,
    projectDir: absProject,
    fixCount: fixes.length,
    filesAffected: changedFiles.map(c => c.relDisplay),
    fixes,
    backupId,
    backupDir: toPosix(path.relative(absProject, backupDir)),
    backups: listDoctorBackups(absProject),
    beforeSummary: report.summary,
    afterSummary: afterReport.summary,
    report: afterReport,
    aiFixPrompt: buildDoctorFixPrompt(afterReport)
  };
}

export function rollbackDoctorFixes({ projectDir, backupId = null, platforms = null, configPath = null, registry = null } = {}) {
  const absProject = path.resolve(projectDir);
  const backups = listDoctorBackups(absProject);
  if (backups.length === 0) {
    const err = new Error("当前项目没有可回滚的 doctor --fix 备份记录。");
    err.code = "NO_DOCTOR_BACKUP";
    throw err;
  }

  const chosenId = backupId ? String(backupId).trim() : backups[0].id;
  if (!SAFE_BACKUP_ID_RE.test(chosenId)) {
    const err = new Error(`非法的备份 ID：${chosenId}`);
    err.code = "INVALID_BACKUP_ID";
    throw err;
  }
  const backupRoot = path.join(absProject, BACKUP_ROOT_NAME);
  const backupDir = inside(backupRoot, chosenId);
  const manifestPath = path.join(backupDir, "backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    const err = new Error(`找不到指定备份或清单缺失：${chosenId}`);
    err.code = "BACKUP_NOT_FOUND";
    throw err;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const entries = Array.isArray(manifest.files) ? manifest.files : [];
  if (entries.length === 0) {
    const err = new Error("备份清单为空，无法回滚。");
    err.code = "BACKUP_CORRUPT";
    throw err;
  }

  // Phase 1: Verify every backed-up file and SHA-256 BEFORE mutating project files
  const plan = [];
  for (const entry of entries) {
    if (!entry || typeof entry.file !== "string" || !entry.file.trim()) {
      const err = new Error("备份清单包含非法文件路径。");
      err.code = "BACKUP_CORRUPT";
      throw err;
    }
    const targetAbs = inside(absProject, entry.file);
    const existed = entry.existed !== false;
    if (existed) {
      const bakAbs = inside(backupDir, entry.file);
      if (!fs.existsSync(bakAbs)) {
        const err = new Error(`备份文件缺失：${entry.file}`);
        err.code = "BACKUP_CORRUPT";
        throw err;
      }
      const rawBuf = fs.readFileSync(bakAbs);
      if (typeof entry.sha256 !== "string" || sha256(rawBuf) !== entry.sha256) {
        const err = new Error(`备份文件 SHA-256 校验失败，已中止回滚：${entry.file}`);
        err.code = "BACKUP_CORRUPT";
        throw err;
      }
      plan.push({ file: entry.file, targetAbs, existed: true, rawBuf });
    } else {
      plan.push({ file: entry.file, targetAbs, existed: false, rawBuf: null });
    }
  }

  // Phase 2: Restore exact bytes (or remove newly created file)
  const filesRestored = [];
  const filesRemoved = [];
  for (const item of plan) {
    if (item.existed) {
      fs.mkdirSync(path.dirname(item.targetAbs), { recursive: true });
      fs.writeFileSync(item.targetAbs, item.rawBuf);
      filesRestored.push(item.file);
    } else if (fs.existsSync(item.targetAbs)) {
      fs.rmSync(item.targetAbs, { force: true });
      filesRemoved.push(item.file);
    }
  }

  manifest.restoredAt = new Date().toISOString();
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const afterReport = diagnoseProject({ projectDir: absProject, platforms, configPath, registry });
  return {
    ok: true,
    restored: true,
    projectDir: absProject,
    backupId: chosenId,
    backupDir: toPosix(path.relative(absProject, backupDir)),
    filesRestored,
    filesRemoved,
    backups: listDoctorBackups(absProject),
    afterSummary: afterReport.summary,
    report: afterReport,
    aiFixPrompt: buildDoctorFixPrompt(afterReport)
  };
}

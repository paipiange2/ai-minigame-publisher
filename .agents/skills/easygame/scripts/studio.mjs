#!/usr/bin/env node
/**
 * Local Visual Studio Server for easygame (formerly ai-minigame-publisher)
 * - Zero external npm dependencies (Node 18+ built-ins only)
 * - Beginner-friendly visual platform auth (QR/OAuth interactive login + local Key/Token vault)
 * - Beginner-friendly visual AI configuration with live connection test (optional; zero-LLM works out of the box)
 * - Curated 36 OpenGame templates + dynamic 400+ catalog loader & single-template puller
 * - Multi-select / Select-All publishing across all 18 platforms via publish.mjs
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";
import { Worker } from 'node:worker_threads';
import { applyKit, kitFile } from './promo.mjs';
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { createPublishJobs, xhsPreview } from './publish-jobs.mjs';
import { VERSION, repairEnvironment } from './publish-health.mjs';
import { publishDigest, inspectProject, loadProjectConfig } from "./publish.mjs";
import { diagnoseProject, buildDoctorFixPrompt } from "./project-doctor.mjs";
import { applyDoctorFixes, listDoctorBackups, rollbackDoctorFixes } from "./project-doctor-fix.mjs";
import { importZipBuffer, importGitRepo, MAX_ZIP_ARCHIVE_BYTES } from "./import-project.mjs";
import { createAdaptApi } from "./adapt/studio-api.mjs";
import { prepareRelease } from "./adapt/release.mjs";
import { validateDestinations } from "./adapt/delivery.mjs";
import { ids as adaptTargets } from "./adapt/plan.mjs";
import { CANVAS_TARGET_IDS, readCanvasRelease, readCanvasRules, updateCanvasRules } from "./canvas-targets.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, "..");
const PUBLISH_MJS = path.join(__dirname, "publish.mjs");
const FEATURED_PATH = path.join(SKILL_ROOT, "resources", "opengame-featured.json");
const PLATFORMS_PATH = path.join(SKILL_ROOT, "resources", "platforms.json");
const STUDIO_UI_PATH = path.join(SKILL_ROOT, "resources", "studio-ui.html");
const SUBMISSION_TTL_MS = 5 * 60 * 1000;

const USER_DATA_DIR = path.join(os.homedir(), ".easygame");
const LEGACY_USER_DATA_DIR = path.join(os.homedir(), ".ai-minigame-publisher");
const SETTINGS_PATH = path.join(USER_DATA_DIR, "studio-settings.json");
const CREDENTIALS_PATH = path.join(USER_DATA_DIR, "platform-credentials.json");
const CATALOG_CACHE_PATH = path.join(USER_DATA_DIR, "opengame-catalog-cache.json");

const OPENGAME_REPO = "nexu-io/opengame";
const OPENGAME_BRANCH = "main";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".zip": "application/zip",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8"
};

export function migrateLegacyUserData(targetDir = USER_DATA_DIR, legacyDir = LEGACY_USER_DATA_DIR) {
  fs.mkdirSync(targetDir, { recursive: true });
  if (!legacyDir || path.resolve(targetDir) === path.resolve(legacyDir) || !fs.existsSync(legacyDir)) {
    return [];
  }
  const migrated = [];
  for (const name of ["studio-settings.json", "platform-credentials.json", "opengame-catalog-cache.json"]) {
    const src = path.join(legacyDir, name);
    const dst = path.join(targetDir, name);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try {
        fs.copyFileSync(src, dst);
        try { fs.chmodSync(dst, 0o600); } catch { /* Windows chmod noop */ }
        migrated.push(name);
      } catch { /* ignore copy errors */ }
    }
  }
  return migrated;
}

function ensureUserDataDir() {
  migrateLegacyUserData(USER_DATA_DIR, LEGACY_USER_DATA_DIR);
}

function readJsonClean(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

function getGithubProxyPrefix() {
  const p = String(process.env.GITHUB_PROXY || "").trim();
  if (!p) return "";
  return p.endsWith("/") ? p : `${p}/`;
}

function buildRawUrl(relPath) {
  const base = `https://raw.githubusercontent.com/${OPENGAME_REPO}/${OPENGAME_BRANCH}/${relPath}`;
  const proxy = getGithubProxyPrefix();
  return proxy ? `${proxy}${base}` : base;
}

function sanitizeSlug(raw) {
  const s = String(raw || "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,90}$/.test(s) || s.includes("..")) {
    throw new Error("无效的模板或项目名称（仅允许字母、数字、点、横杠与下划线）。");
  }
  return s;
}

function maskSecret(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "*".repeat(s.length);
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

// ============================================================================
// Local Settings: Optional LLM Config & Platform Credentials Vault
// ============================================================================

export function loadLlmSettings(settingsPath = SETTINGS_PATH) {
  if (settingsPath === SETTINGS_PATH) ensureUserDataDir();
  const saved = readJsonClean(settingsPath, {}) || {};
  return {
    enabled: Boolean(saved.enabled),
    provider: String(saved.provider || "custom").trim(),
    baseUrl: String(saved.baseUrl || "https://api.deepseek.com/v1").trim(),
    model: String(saved.model || "deepseek-chat").trim(),
    apiKey: String(saved.apiKey || "").trim()
  };
}

export function getPublicLlmSettings(settingsPath = SETTINGS_PATH) {
  const cfg = loadLlmSettings(settingsPath);
  return {
    enabled: cfg.enabled,
    provider: cfg.provider,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyMasked: maskSecret(cfg.apiKey)
  };
}

export function saveLlmSettings(patch, settingsPath = SETTINGS_PATH) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const prev = loadLlmSettings(settingsPath);
  const next = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
    provider: typeof patch.provider === "string" && patch.provider.trim() ? patch.provider.trim() : prev.provider,
    baseUrl: typeof patch.baseUrl === "string" && patch.baseUrl.trim() ? patch.baseUrl.trim() : prev.baseUrl,
    model: typeof patch.model === "string" && patch.model.trim() ? patch.model.trim() : prev.model,
    apiKey: patch.clearKey
      ? ""
      : (typeof patch.apiKey === "string" && patch.apiKey.trim() ? patch.apiKey.trim() : prev.apiKey)
  };
  fs.writeFileSync(settingsPath, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  return getPublicLlmSettings(settingsPath);
}

export function loadPlatformCredentials(credPath = CREDENTIALS_PATH) {
  if (credPath === CREDENTIALS_PATH) ensureUserDataDir();
  const saved = readJsonClean(credPath, {}) || {};
  return {
    robloxApiKey: String(saved.robloxApiKey || "").trim(),
    robloxUniverseId: String(saved.robloxUniverseId || "").trim(),
    robloxPlaceId: String(saved.robloxPlaceId || "").trim(),
    itchApiKey: String(saved.itchApiKey || "").trim(),
    itchTarget: String(saved.itchTarget || "").trim(),
    metaAppId: String(saved.metaAppId || "").trim(),
    metaAppSecret: String(saved.metaAppSecret || "").trim(),
    taptapDevId: String(saved.taptapDevId || "").trim(),
    taptapAppId: String(saved.taptapAppId || "").trim()
  };
}

export function getPublicPlatformCredentials(credPath = CREDENTIALS_PATH) {
  const c = loadPlatformCredentials(credPath);
  return {
    hasRobloxApiKey: Boolean(c.robloxApiKey || process.env.ROBLOX_API_KEY),
    robloxApiKeyMasked: maskSecret(c.robloxApiKey || process.env.ROBLOX_API_KEY),
    robloxUniverseId: c.robloxUniverseId,
    robloxPlaceId: c.robloxPlaceId,
    hasItchApiKey: Boolean(c.itchApiKey || process.env.BUTLER_API_KEY),
    itchApiKeyMasked: maskSecret(c.itchApiKey || process.env.BUTLER_API_KEY),
    itchTarget: c.itchTarget,
    metaAppId: c.metaAppId || String(process.env.META_APP_ID || ""),
    hasMetaAppSecret: Boolean(c.metaAppSecret || process.env.META_APP_SECRET),
    metaAppSecretMasked: maskSecret(c.metaAppSecret || process.env.META_APP_SECRET),
    taptapDevId: c.taptapDevId,
    taptapAppId: c.taptapAppId
  };
}

export function savePlatformCredentials(patch, credPath = CREDENTIALS_PATH) {
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  const prev = loadPlatformCredentials(credPath);
  const pickStr = (k) => (typeof patch[k] === "string" ? patch[k].trim() : prev[k]);
  const pickSecret = (k, clearFlag) => {
    if (patch[clearFlag]) return "";
    if (typeof patch[k] === "string" && patch[k].trim()) return patch[k].trim();
    return prev[k];
  };
  const next = {
    robloxApiKey: pickSecret("robloxApiKey", "clearRobloxApiKey"),
    robloxUniverseId: pickStr("robloxUniverseId"),
    robloxPlaceId: pickStr("robloxPlaceId"),
    itchApiKey: pickSecret("itchApiKey", "clearItchApiKey"),
    itchTarget: pickStr("itchTarget"),
    metaAppId: pickStr("metaAppId"),
    metaAppSecret: pickSecret("metaAppSecret", "clearMetaAppSecret"),
    taptapDevId: pickStr("taptapDevId"),
    taptapAppId: pickStr("taptapAppId")
  };
  fs.writeFileSync(credPath, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  return getPublicPlatformCredentials(credPath);
}

function buildSubprocessEnv(credPath = CREDENTIALS_PATH) {
  const creds = loadPlatformCredentials(credPath);
  const env = { ...process.env };
  if (creds.robloxApiKey) env.ROBLOX_API_KEY = creds.robloxApiKey;
  if (creds.itchApiKey) env.BUTLER_API_KEY = creds.itchApiKey;
  if (creds.metaAppId) env.META_APP_ID = creds.metaAppId;
  if (creds.metaAppSecret) env.META_APP_SECRET = creds.metaAppSecret;
  return env;
}

// ============================================================================
// Network & Subprocess Helpers
// ============================================================================

function httpRequest(urlStr, { method = "GET", headers = {}, body = null, timeoutMs = 30000, maxRedirects = 4 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === "http:" ? http : https;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "http:" ? 80 : 443),
        path: u.pathname + u.search,
        method,
        headers: {
          "User-Agent": "easygame-studio/2.2",
          ...headers
        },
        timeout: timeoutMs
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
          const nextUrl = new URL(res.headers.location, urlStr).toString();
          res.resume();
          return httpRequest(nextUrl, { method, headers, body, timeoutMs, maxRedirects: maxRedirects - 1 }).then(resolve, reject);
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          resolve({ statusCode: res.statusCode || 0, headers: res.headers, buffer: buf, text: buf.toString("utf8") });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`请求超时（${timeoutMs}ms）：${urlStr}`)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function runPublishCli(args, { timeoutMs = 180000, credPath = CREDENTIALS_PATH } = {}) {
  const res = spawnSync(process.execPath, [PUBLISH_MJS, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    env: buildSubprocessEnv(credPath)
  });
  let json = null;
  try {
    json = JSON.parse((res.stdout || "").trim());
  } catch { /* ignore */ }
  return {
    exitCode: typeof res.status === "number" ? res.status : -1,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    json
  };
}

function runCliAsync(args,credentialsPath) {
  return new Promise(resolve=>{
    execFile(process.execPath,[PUBLISH_MJS,...args],{
      env:buildSubprocessEnv(credentialsPath), windowsHide:true,timeout:900000,maxBuffer:8*1024*1024
    },(error,stdout,stderr)=>{
      let json;
      try { json=JSON.parse(stdout); } catch { /* Unknown delivery, do not resubmit. */ }
      resolve({exitCode:error?.code??0,json,stderr});
    });
  });
}

function extractFirstUrl(text) {
  const m = String(text || "").match(/https?:\/\/[^\s"'<>)\]]+/i);
  return m ? m[0].replace(/[.,;!?]+$/, "") : null;
}

async function triggerSinglePlatformLogin(platformId, credPath = CREDENTIALS_PATH) {
  const docRes = runPublishCli(["doctor", "--platforms", platformId, "--auth", "--json"], { timeoutMs: 45000, credPath });
  const item = docRes.json?.platforms?.[0];
  if (!item) {
    throw new Error(`未知平台：${platformId}`);
  }
  if (item.tier !== "A") {
    const registry = readJsonClean(PLATFORMS_PATH, { platforms: [] });
    const plat = registry.platforms.find((p) => p.id === platformId);
    return {
      ok: true,
      platformId,
      mode: "web_portal",
      authUrl: plat?.portalUrl || null,
      message: "该平台使用网页后台登录，点击下方按钮在浏览器中登录即可。"
    };
  }
  if (item.auth?.loggedIn === true) {
    return {
      ok: true,
      platformId,
      mode: "already_logged_in",
      alreadyLoggedIn: true,
      account: item.auth.account || "已登录",
      message: `已登录：${item.auth.account || "状态正常"}`
    };
  }
  if (platformId === "roblox-build" || platformId === "meta-horizon") {
    return {
      ok: true,
      platformId,
      mode: "needs_key_form",
      message: "该平台通过 API Key / Secret 鉴权，直接在平台卡片里填写即可。"
    };
  }
  if (item.readiness === "needs_cli") {
    return {
      ok: false,
      platformId,
      needsCli: true,
      autoInstallSupported: Boolean(item.autoInstallSupported),
      error: `尚未安装官方 CLI（${item.uploadCli?.name || item.primaryCli?.name || "CLI"}），请先点击「一键安装工具」。`
    };
  }

  const binPath = item.uploadCli?.resolvedPath || item.primaryCli?.resolvedPath;
  if (!binPath) {
    return { ok: false, platformId, needsCli: true, error: "找不到官方 CLI 可执行文件。" };
  }

  let loginArgs = [];
  if (platformId === "bilibili-toy") loginArgs = ["login"];
  else if (platformId === "taptap-maker" || platformId === "taptap-play") loginArgs = ["auth", "login"];
  else if (platformId === "douyin-xiaozhan") loginArgs = ["login", "--json"];
  else if (platformId === "douyin-interest-card") loginArgs = ["login", "--platform", "creator", "--json"];
  else if (platformId === "xiaohongshu-widget") loginArgs = ["login", "--agent"];
  else if (platformId === "itch-io") loginArgs = ["login"];
  else throw new Error(`暂不支持自动拉起登录：${platformId}`);

  // Spawn non-blocking so interactive OAuth/QR CLIs can print URL/QR and wait for browser callback
  const isWin = process.platform === "win32";
  const ext = path.extname(binPath).toLowerCase();
  const useShell = isWin && (ext === ".cmd" || ext === ".bat");

  return await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const child = spawn(binPath, loginArgs, {
      windowsHide: true,
      shell: useShell,
      env: buildSubprocessEnv(credPath)
    });

    // Guard against zombie login processes (auto-close after 3 minutes)
    const hardKillTimer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, 180000);
    hardKillTimer.unref();

    const finish = (pendingCallback, exitCode = null) => {
      if (settled) return;
      settled = true;
      const combined = `${stdout}\n${stderr}`.trim();
      let parsed = null;
      let promptObj = null;
      for (const rawLine of combined.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith("PROMPT:")) {
          try { promptObj = JSON.parse(line.slice("PROMPT:".length)); } catch { /* ignore */ }
        }
      }
      try { parsed = JSON.parse(stdout.trim()); } catch { /* ignore */ }
      let qrDataUrl = null;
      if (promptObj?.qrCodePath && fs.existsSync(promptObj.qrCodePath)) {
        try {
          qrDataUrl = `data:image/png;base64,${fs.readFileSync(promptObj.qrCodePath).toString("base64")}`;
        } catch { /* ignore */ }
      }
      const authUrl =
        promptObj?.authorizeH5Url ||
        promptObj?.authorizeUrl ||
        parsed?.auth_url ||
        parsed?.login_url ||
        parsed?.url ||
        parsed?.data?.authUrl ||
        parsed?.data?.url ||
        extractFirstUrl(combined);
      const userMsg =
        promptObj?.message ||
        parsed?.data?.userMessage ||
        parsed?.message ||
        parsed?.tip ||
        (authUrl ? "已获取官方扫码/授权链接，请点击下方按钮在浏览器完成登录，完成后点击「刷新登录状态」。" : "已拉起官方登录流程（如浏览器已自动弹出，请直接扫码或确认授权）。");

      resolve({
        ok: exitCode === null || exitCode === 0 || exitCode === 7 || Boolean(authUrl) || Boolean(qrDataUrl),
        platformId,
        mode: pendingCallback ? "interactive_pending" : "completed",
        pendingCallback,
        exitCode,
        authUrl,
        qrDataUrl,
        userCode: promptObj?.userCode || null,
        message: userMsg,
        output: combined.slice(0, 1200)
      });
    };

    child.stdout?.on("data", (d) => {
      stdout += d.toString("utf8");
      if (stdout.includes("PROMPT:") || extractFirstUrl(stdout)) {
        setTimeout(() => finish(true), 600);
      }
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString("utf8");
      if (extractFirstUrl(stderr)) {
        setTimeout(() => finish(true), 600);
      }
    });
    child.on("close", (code) => {
      clearTimeout(hardKillTimer);
      finish(false, code);
    });
    child.on("error", (err) => {
      clearTimeout(hardKillTimer);
      if (!settled) {
        settled = true;
        resolve({ ok: false, platformId, error: err.message });
      }
    });

    // Return promptly after 3.5s even if CLI is silently waiting for browser OAuth callback
    setTimeout(() => finish(true), 3500);
  });
}

function queryTapTapOverview(credPath = CREDENTIALS_PATH) {
  const docRes = runPublishCli(["doctor", "--platforms", "taptap-play", "--json"], { timeoutMs: 25000, credPath });
  const binPath = docRes.json?.platforms?.[0]?.uploadCli?.resolvedPath;
  if (!binPath) throw new Error("未找到 taptap-cli，请先点击「一键安装工具」。");
  const isWin = process.platform === "win32";
  const ext = path.extname(binPath).toLowerCase();
  const res = spawnSync(binPath, ["overview", "--json"], {
    encoding: "utf8",
    timeout: 25000,
    windowsHide: true,
    shell: isWin && (ext === ".cmd" || ext === ".bat"),
    env: buildSubprocessEnv(credPath)
  });
  if (res.status !== 0) {
    throw new Error("读取 TapTap 开发者信息失败，请先完成 TapTap 扫码/浏览器登录。");
  }
  const d = JSON.parse((res.stdout || "").trim());
  const dev = d?.data?.selectedDeveloper;
  const devs = d?.data?.developers || (dev ? [dev] : []);
  return {
    ok: true,
    authenticated: Boolean(d?.data?.authentication?.authenticated),
    selectedDeveloper: dev || null,
    developers: devs
  };
}

// ============================================================================
// OpenGame Catalog & Single-Template Pull
// ============================================================================

function loadFeaturedCatalog() {
  const data = readJsonClean(FEATURED_PATH, { categories: ["全部"], templates: [] });
  return {
    ...data,
    templates: (data.templates || []).map((t) => ({
      ...t,
      featured: true,
      coverUrl: buildRawUrl(`templates/games/${t.slug}/cover.webp`)
    }))
  };
}

async function fetchFullOpenGameCatalog({ forceRefresh = false } = {}) {
  ensureUserDataDir();
  const featured = loadFeaturedCatalog();
  const featuredMap = new Map(featured.templates.map((t) => [t.slug, t]));

  const cached = readJsonClean(CATALOG_CACHE_PATH, null);
  const cacheAgeMs = cached?.fetchedAt ? Date.now() - Date.parse(cached.fetchedAt) : Infinity;
  if (!forceRefresh && cached && Array.isArray(cached.slugs) && cached.slugs.length > 0 && cacheAgeMs < 24 * 60 * 60 * 1000) {
    return buildMergedCatalog(cached.slugs, featuredMap, cached.fetchedAt, "cache");
  }

  let slugs = null;
  let source = "github-api";

  try {
    const resp = await httpRequest(`https://api.github.com/repos/${OPENGAME_REPO}/contents/templates/games`, {
      headers: { Accept: "application/vnd.github+json" },
      timeoutMs: 25000
    });
    if (resp.statusCode === 200) {
      const arr = JSON.parse(resp.text);
      if (Array.isArray(arr)) {
        slugs = arr.filter((item) => item && item.type === "dir" && item.name).map((item) => item.name);
      }
    }
  } catch { /* fallback below */ }

  if (!slugs) {
    const ghRes = spawnSync("gh", ["api", `repos/${OPENGAME_REPO}/contents/templates/games`], {
      encoding: "utf8",
      timeout: 25000,
      windowsHide: true
    });
    if (ghRes.status === 0 && ghRes.stdout) {
      try {
        const arr = JSON.parse(ghRes.stdout);
        if (Array.isArray(arr)) {
          slugs = arr.filter((item) => item && item.type === "dir" && item.name).map((item) => item.name);
          source = "gh-cli";
        }
      } catch { /* ignore */ }
    }
  }

  if (!slugs || slugs.length === 0) {
    if (cached && Array.isArray(cached.slugs) && cached.slugs.length > 0) {
      return buildMergedCatalog(cached.slugs, featuredMap, cached.fetchedAt, "stale-cache");
    }
    throw new Error("无法连接 GitHub 获取 OpenGame 全部目录；可先直接使用内置 36 个精选模板或设置 GITHUB_PROXY 后重试。");
  }

  slugs.sort((a, b) => a.localeCompare(b));
  const fetchedAt = new Date().toISOString();
  fs.writeFileSync(CATALOG_CACHE_PATH, JSON.stringify({ fetchedAt, count: slugs.length, slugs }, null, 2), "utf8");
  return buildMergedCatalog(slugs, featuredMap, fetchedAt, source);
}

function buildMergedCatalog(slugs, featuredMap, fetchedAt, source) {
  const templates = slugs.map((slug) => {
    const f = featuredMap.get(slug);
    if (f) return f;
    const readable = slug
      .replace(/-sv$/, "")
      .split("-")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
      .join(" ");
    return {
      slug,
      nameZh: readable,
      titleEn: readable,
      category: "更多模板",
      tags: ["OpenGame"],
      summaryZh: `OpenGame 开源模板（${slug}），点击即可按需拉取到本地试玩与上架。`,
      featured: false,
      coverUrl: buildRawUrl(`templates/games/${slug}/cover.webp`)
    };
  });
  templates.sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0) || a.slug.localeCompare(b.slug));
  return { ok: true, source, fetchedAt, count: templates.length, templates };
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDirRecursive(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

async function downloadDirectoryViaApi(apiPath, destDir, depth = 0) {
  if (depth > 6) return;
  const resp = await httpRequest(`https://api.github.com/repos/${OPENGAME_REPO}/contents/${apiPath}`, {
    headers: { Accept: "application/vnd.github+json" },
    timeoutMs: 25000
  });
  if (resp.statusCode !== 200) throw new Error(`GitHub API 返回 HTTP ${resp.statusCode}（${apiPath}）`);
  const items = JSON.parse(resp.text);
  if (!Array.isArray(items)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of items) {
    if (item.type === "dir") {
      await downloadDirectoryViaApi(item.path, path.join(destDir, item.name), depth + 1);
    } else if (item.type === "file") {
      const fileResp = await httpRequest(buildRawUrl(item.path), { timeoutMs: 45000 });
      if (fileResp.statusCode !== 200) throw new Error(`下载模板文件失败（HTTP ${fileResp.statusCode}）：${item.path}`);
      fs.writeFileSync(path.join(destDir, item.name), fileResp.buffer);
    }
  }
}

async function hydrateExternalDownloadIfNeeded(slug, targetDir) {
  const indexPath = path.join(targetDir, "index.html");
  if (fs.existsSync(indexPath)) return;
  try {
    const dlResp = await httpRequest(buildRawUrl("templates/game-downloads.json"), { timeoutMs: 20000 });
    if (dlResp.statusCode !== 200) return;
    const dl = JSON.parse(dlResp.text);
    const entry = dl?.games?.[slug];
    if (entry && entry.url && entry.format === "html") {
      const htmlResp = await httpRequest(entry.url, { timeoutMs: 60000 });
      if (htmlResp.statusCode === 200 && htmlResp.buffer.length > 0) {
        fs.writeFileSync(indexPath, htmlResp.buffer);
      }
    }
  } catch { /* non-fatal */ }
}

async function pullOpenGameTemplate(workspaceDir, slugRaw, folderNameRaw, credPath = CREDENTIALS_PATH) {
  const slug = sanitizeSlug(slugRaw);
  const folderName = sanitizeSlug(folderNameRaw || slug);
  const root = path.resolve(workspaceDir);
  const destDir = path.resolve(root, folderName);
  if (!destDir.startsWith(root + path.sep)) throw new Error("拒绝访问工作区之外的路径。");
  fs.mkdirSync(root, { recursive: true });

  let pulledBy = null;
  const tmpClone = fs.mkdtempSync(path.join(os.tmpdir(), "amp-opengame-pull-"));
  try {
    const proxy = getGithubProxyPrefix();
    const repoUrl = `${proxy}https://github.com/${OPENGAME_REPO}.git`;
    const c1 = spawnSync("git", ["clone", "--filter=blob:none", "--no-checkout", "--depth", "1", repoUrl, tmpClone], {
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true
    });
    if (c1.status === 0) {
      const c2 = spawnSync("git", ["sparse-checkout", "set", "--cone", `templates/games/${slug}`], {
        cwd: tmpClone,
        encoding: "utf8",
        timeout: 30000,
        windowsHide: true
      });
      const c3 = c2.status === 0
        ? spawnSync("git", ["checkout", OPENGAME_BRANCH], { cwd: tmpClone, encoding: "utf8", timeout: 60000, windowsHide: true })
        : { status: 1 };
      const extracted = path.join(tmpClone, "templates", "games", slug);
      if (c3.status === 0 && fs.existsSync(extracted)) {
        copyDirRecursive(extracted, destDir);
        pulledBy = "git-sparse-checkout";
      }
    }
  } finally {
    try { fs.rmSync(tmpClone, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  if (!pulledBy) {
    await downloadDirectoryViaApi(`templates/games/${slug}`, destDir);
    pulledBy = "github-api-raw";
  }

  await hydrateExternalDownloadIfNeeded(slug, destDir);
  const insp = runPublishCli(["inspect", destDir, "--json"], { credPath });
  return { ok: true, slug, pulledBy, projectName: folderName, projectDir: destDir, inspection: insp.json || null };
}

// ============================================================================
// Project Management, Customization, Cover, Restore & AI Modification
// ============================================================================

function listWorkspaceProjects(workspaceDir, credPath = CREDENTIALS_PATH) {
  const absRoot = path.resolve(workspaceDir);
  if (!fs.existsSync(absRoot)) return [];
  const res = runPublishCli(["scan", absRoot, "--depth", "2", "--json"], { credPath });
  return (res.json?.projects || []).map((p) => {
    const rel = path.relative(absRoot, p.projectDir).replace(/\\/g, "/");
    return {
      name: rel === "" || rel === "." ? "__root__" : rel,
      label: rel === "" || rel === "." ? path.basename(absRoot) : rel,
      projectDir: p.projectDir,
      detectedKind: p.detectedKind,
      totalSizeMB: p.totalSizeMB,
      compatibleCount: p.compatibleCount
    };
  });
}

function resolveProjectByName(workspaceDir, nameRaw) {
  const root = path.resolve(workspaceDir);
  const name = String(nameRaw || "").trim();
  if (!name || name === "__root__" || name === ".") return root;
  const parts = name.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length === 0 || parts.length > 2 || parts.some((p) => p === ".." || p === "." || !/^[a-zA-Z0-9\u4e00-\u9fa5._ -]+$/.test(p))) {
    throw new Error("无效的项目路径名称。");
  }
  const full = path.resolve(root, ...parts);
  if (!isWithinDirectory(root, full)) {
    throw new Error("拒绝访问工作区之外的目录。");
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) {
    throw new Error(`项目目录不存在：${name}`);
  }
  if (!isWithinDirectory(fs.realpathSync(root), fs.realpathSync(full))) {
    throw new Error("拒绝访问工作区之外的目录。");
  }
  return full;
}

const CUSTOMIZED_CONFIG_FIELDS = ["title", "summary", "version", "studioAccentColor", "studioBannerText"];
const CONFIG_BACKUP_FILE = "publish-fields.json";

function hasOriginalBackup(projectDir) {
  return [CONFIG_BACKUP_FILE, "index.html", "game.json"].some(name =>
    fs.existsSync(path.join(projectDir, ".studio-backup", name)));
}

function backupOriginalFiles(projectDir) {
  const backupDir = path.join(projectDir, ".studio-backup");
  if (!hasOriginalBackup(projectDir)) {
    const { data } = loadProjectConfig(projectDir);
    const fields = Object.fromEntries(CUSTOMIZED_CONFIG_FIELDS.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]));
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, CONFIG_BACKUP_FILE), JSON.stringify(fields, null, 2), { encoding: "utf8", flag: "wx" });
  }
  for (const rel of ["index.html", "game.json"]) {
    const src = path.join(projectDir, rel);
    const dst = path.join(backupDir, rel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
    }
  }
}

function injectStudioOverlayIntoHtml(html, { title, accentColor, bannerText }) {
  let out = html;
  if (title) {
    const safeTitle = String(title).replace(/[<>]/g, "");
    if (/<title[^>]*>[\s\S]*?<\/title>/i.test(out)) {
      out = out.replace(/<title[^>]*>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`);
    } else if (/<head[^>]*>/i.test(out)) {
      out = out.replace(/<head[^>]*>/i, (m) => `${m}\n<title>${safeTitle}</title>`);
    }
  }

  out = out.replace(/\n?<!-- amp-studio-override:start -->[\s\S]*?<!-- amp-studio-override:end -->\n?/g, "");

  const hasColor = typeof accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(accentColor.trim());
  const cleanBanner = String(bannerText || "").trim().slice(0, 48).replace(/[<>&"]/g, "");

  if (hasColor || cleanBanner) {
    const cssParts = [];
    if (hasColor) {
      cssParts.push(`:root { --amp-accent: ${accentColor.trim()}; }`);
      cssParts.push(`button, .btn { accent-color: ${accentColor.trim()}; }`);
    }
    const styleBlock = cssParts.length > 0 ? `<style data-amp-studio>${cssParts.join(" ")}</style>` : "";
    const bannerBlock = cleanBanner
      ? `<div id="amp-studio-badge" style="position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:99999;pointer-events:none;background:rgba(15,23,42,.72);color:#fff;border:1px solid ${hasColor ? accentColor.trim() : "rgba(255,255,255,.28)"};backdrop-filter:blur(6px);padding:4px 12px;border-radius:999px;font:600 12px/1.4 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.25);transition:opacity .6s;">${cleanBanner}</div><script>(function(){var b=document.getElementById('amp-studio-badge');if(b)setTimeout(function(){b.style.opacity='0';setTimeout(function(){b.remove();},650);},3200);})();</script>`
      : "";
    const snippet = `\n<!-- amp-studio-override:start -->${styleBlock}${bannerBlock}<!-- amp-studio-override:end -->\n`;
    if (/<\/body>/i.test(out)) out = out.replace(/<\/body>/i, `${snippet}</body>`);
    else out += snippet;
  }
  return out;
}

function customizeProject(projectDir, payload, credPath = CREDENTIALS_PATH) {
  const cfgPath = path.join(projectDir, "publish.config.json");
  const prevCfg = readJsonClean(cfgPath, {}) || {};
  const indexPath = path.join(projectDir, "index.html");
  const indexFile = resolveServedFile(projectDir, "index.html");
  let html = indexFile ? fs.readFileSync(indexFile, "utf8") : null;
  let canvasRules;
  if (Object.hasOwn(payload, "roundSeconds")) {
    if (html === null || prevCfg.entryDir) throw new Error("仅支持修改独立 Canvas 源码页的玩法。");
    html = updateCanvasRules(html, payload.roundSeconds);
    canvasRules = readCanvasRules(html);
  }
  const nextCfg = {
    ...prevCfg,
    title: typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : prevCfg.title,
    summary: typeof payload.summary === "string" ? payload.summary.trim() : prevCfg.summary,
    version: typeof payload.version === "string" && payload.version.trim() ? payload.version.trim() : (prevCfg.version || "1.0.0")
  };
  if (payload.platforms && typeof payload.platforms === "object") {
    nextCfg.platforms = { ...(prevCfg.platforms || {}), ...payload.platforms };
  }
  if (typeof payload.accentColor === "string") nextCfg.studioAccentColor = payload.accentColor.trim();
  if (typeof payload.bannerText === "string") nextCfg.studioBannerText = payload.bannerText.trim();

  backupOriginalFiles(projectDir);
  fs.writeFileSync(cfgPath, JSON.stringify(nextCfg, null, 2), "utf8");

  const gameJsonPath = path.join(projectDir, "game.json");
  if (fs.existsSync(gameJsonPath)) {
    const gj = readJsonClean(gameJsonPath, null);
    if (gj && typeof gj === "object") {
      if (nextCfg.title) gj.title = nextCfg.title;
      if (typeof nextCfg.summary === "string" && nextCfg.summary) gj.description = nextCfg.summary;
      fs.writeFileSync(gameJsonPath, JSON.stringify(gj, null, 2), "utf8");
    }
  }

  if (html !== null) {
    const updated = injectStudioOverlayIntoHtml(html, {
      title: nextCfg.title,
      accentColor: nextCfg.studioAccentColor,
      bannerText: nextCfg.studioBannerText
    });
    fs.writeFileSync(indexPath, updated, "utf8");
  }

  const insp = runPublishCli(["inspect", projectDir, "--json"], { credPath });
  return { ok: true, config: nextCfg, canvasRules, hasBackup: fs.existsSync(path.join(projectDir, ".studio-backup")), inspection: insp.json || null };
}

function projectConfigWithVaultDefaults(projectDir, credPath = CREDENTIALS_PATH) {
  const creds = loadPlatformCredentials(credPath);
  const { data: cfg } = loadProjectConfig(projectDir);
  const plats = { ...(cfg.platforms || {}) };
  let changed = false;

  if (creds.taptapDevId) {
    plats["taptap-play"] = { ...(plats["taptap-play"] || {}), devId: plats["taptap-play"]?.devId || creds.taptapDevId };
    plats["taptap-maker"] = { ...(plats["taptap-maker"] || {}), devId: plats["taptap-maker"]?.devId || creds.taptapDevId };
    changed = true;
  }
  if (creds.taptapAppId && !plats["taptap-play"]?.appId) {
    plats["taptap-play"] = { ...(plats["taptap-play"] || {}), appId: creds.taptapAppId };
    changed = true;
  }
  if (creds.itchTarget && !plats["itch-io"]?.target) {
    plats["itch-io"] = { ...(plats["itch-io"] || {}), target: creds.itchTarget };
    changed = true;
  }
  if ((creds.robloxUniverseId || creds.robloxPlaceId) && (!plats["roblox-build"]?.universeId || !plats["roblox-build"]?.placeId)) {
    plats["roblox-build"] = {
      ...(plats["roblox-build"] || {}),
      universeId: plats["roblox-build"]?.universeId || creds.robloxUniverseId,
      placeId: plats["roblox-build"]?.placeId || creds.robloxPlaceId
    };
    changed = true;
  }
  return { changed, config: changed ? { ...cfg, platforms: plats } : cfg };
}

function saveCoverFromDataUrl(projectDir, dataUrl, credPath = CREDENTIALS_PATH) {
  const m = String(dataUrl || "").match(/^data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) throw new Error("封面格式仅支持 PNG 或 JPG Base64 Data URL。");
  const ext = m[1] === "png" ? "png" : "jpg";
  const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
  if (buf.length === 0 || buf.length > 5 * 1024 * 1024) throw new Error("封面图片大小须在 1 字节至 5 MB 之间。");
  const coverName = `cover.${ext}`;
  fs.writeFileSync(path.join(projectDir, coverName), buf);

  const cfgPath = path.join(projectDir, "publish.config.json");
  const prevCfg = readJsonClean(cfgPath, {}) || {};
  prevCfg.cover = coverName;
  fs.writeFileSync(cfgPath, JSON.stringify(prevCfg, null, 2), "utf8");

  const insp = runPublishCli(["inspect", projectDir, "--json"], { credPath });
  return { ok: true, coverFile: coverName, bytes: buf.length, inspection: insp.json || null };
}

function restoreProjectBackup(projectDir, credPath = CREDENTIALS_PATH) {
  const backupDir = path.join(projectDir, ".studio-backup");
  if (!fs.existsSync(backupDir)) throw new Error("当前项目尚未生成备份，无需还原。");
  const snapshot = readJsonClean(path.join(backupDir, CONFIG_BACKUP_FILE));
  const { data: config } = snapshot ? loadProjectConfig(projectDir) : { data: null };
  const restoredFiles = [];
  for (const rel of ["index.html", "game.json"]) {
    const src = path.join(backupDir, rel);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(projectDir, rel));
      restoredFiles.push(rel);
    }
  }
  if (snapshot) {
    for (const key of CUSTOMIZED_CONFIG_FIELDS) {
      if (Object.hasOwn(snapshot, key)) config[key] = snapshot[key];
      else delete config[key];
    }
    fs.writeFileSync(path.join(projectDir, "publish.config.json"), JSON.stringify(config, null, 2), "utf8");
    restoredFiles.push("publish.config.json");
  }
  const insp = runPublishCli(["inspect", projectDir, "--json"], { credPath });
  return { ok: true, restoredFiles, restoredPublishFields: Boolean(snapshot), inspection: insp.json || null };
}

function buildModelsUrl(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) throw new Error("大模型接口地址（Base URL）不能为空。");
  if (/\/chat\/completions$/i.test(clean)) return clean.replace(/\/chat\/completions$/i, "/models");
  if (/\/models$/i.test(clean)) return clean;
  return `${clean}/models`;
}

async function fetchLlmModels(override, settingsPath = SETTINGS_PATH) {
  const saved = loadLlmSettings(settingsPath);
  const baseUrl = String(override?.baseUrl || saved.baseUrl || "").trim();
  const apiKey = String(override?.apiKey || saved.apiKey || "").trim();
  if (!baseUrl) throw new Error("请先填写接口地址（Base URL）。");
  const endpoint = buildModelsUrl(baseUrl);
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const resp = await httpRequest(endpoint, { method: "GET", headers, timeoutMs: 20000 });
  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    throw new Error(`拉取模型列表失败（HTTP ${resp.statusCode}），可直接手动输入任意模型名称。`);
  }
  const parsed = JSON.parse(resp.text);
  const list = Array.isArray(parsed?.data)
    ? parsed.data.map((m) => m?.id).filter(Boolean)
    : (Array.isArray(parsed?.models) ? parsed.models.map((m) => m?.name || m?.id).filter(Boolean) : []);
  const unique = Array.from(new Set(list)).sort();
  return { ok: true, count: unique.length, models: unique.slice(0, 200) };
}

function buildChatCompletionsUrl(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) throw new Error("大模型接口地址（Base URL）不能为空。");
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

async function testLlmConnection(override, settingsPath = SETTINGS_PATH) {
  const saved = loadLlmSettings(settingsPath);
  const baseUrl = String(override?.baseUrl || saved.baseUrl || "").trim();
  const model = String(override?.model || saved.model || "").trim();
  const apiKey = String(override?.apiKey || saved.apiKey || "").trim();
  if (!baseUrl || !model) throw new Error("请先填写接口地址（Base URL）和模型名称。");
  if (!apiKey) throw new Error("请先填写 API Key（本地 Ollama 可填 ollama）。");

  const endpoint = buildChatCompletionsUrl(baseUrl);
  const t0 = Date.now();
  const resp = await httpRequest(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      max_tokens: 12,
      temperature: 0,
      messages: [{ role: "user", content: "Reply with OK only." }]
    }),
    timeoutMs: 25000
  });
  const latencyMs = Date.now() - t0;

  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    let detail = resp.text.slice(0, 260);
    try { detail = JSON.parse(resp.text)?.error?.message || detail; } catch { /* ignore */ }
    throw new Error(`连接失败（HTTP ${resp.statusCode}）：${detail}`);
  }

  let reply = "OK";
  try {
    const parsed = JSON.parse(resp.text);
    reply = String(parsed?.choices?.[0]?.message?.content || "OK").trim().slice(0, 40);
  } catch { /* ignore */ }

  return { ok: true, latencyMs, model, reply, message: `连接成功！模型 ${model} 响应正常（耗时 ${latencyMs} ms）。` };
}

function extractAiJsonPayload(rawContent) {
  const text = String(rawContent || "").trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
  }
  if (/<html[\s>]|<!doctype\s+html/i.test(text)) {
    const htmlFence = text.match(/```(?:html)?\s*([\s\S]*?)```/i);
    return { changeNote: "已按指令更新 index.html", html: htmlFence ? htmlFence[1].trim() : text };
  }
  throw new Error("模型返回的内容无法解析为有效 JSON 或完整 HTML，未写入原文件。");
}

async function runAiModifyProject(projectDir, instruction, settingsPath = SETTINGS_PATH, credPath = CREDENTIALS_PATH) {
  const prompt = String(instruction || "").trim();
  if (!prompt) throw new Error("请输入你想要修改的内容描述。");

  const llm = loadLlmSettings(settingsPath);
  if (!llm.enabled || !llm.apiKey) {
    throw new Error("尚未启用或配置大模型 API Key。点击顶部「🤖 AI 助手配置」选一个服务商填 Key 即可，或直接使用零模型改皮表单。");
  }

  const indexPath = path.join(projectDir, "index.html");
  if (!fs.existsSync(indexPath)) throw new Error("当前项目根目录未找到 index.html，暂不支持单文件 AI 修改。");
  const indexHtml = fs.readFileSync(indexPath, "utf8");
  if (indexHtml.length > 260000) {
    throw new Error(`index.html 体积 ${(indexHtml.length / 1024).toFixed(0)} KB 超过单次 AI 改写安全上限（250 KB），建议先用左侧零模型表单改皮。`);
  }

  const designPath = path.join(projectDir, "DESIGN.md");
  const designMd = fs.existsSync(designPath) ? fs.readFileSync(designPath, "utf8").slice(0, 4000) : "";

  const endpoint = buildChatCompletionsUrl(llm.baseUrl);
  const reqBody = JSON.stringify({
    model: llm.model,
    temperature: 0.4,
    messages: [
      {
        role: "system",
        content: [
          "You are a senior HTML5 mini-game developer.",
          "Modify the provided single-file HTML5 game strictly according to the user's request while keeping it 100% playable offline with zero broken external CDN links.",
          "Respond ONLY with a valid JSON object of the form: {\"title\":\"optional new title\",\"summary\":\"optional short summary\",\"changeNote\":\"short Chinese summary of edits\",\"html\":\"complete updated index.html\"}."
        ].join(" ")
      },
      {
        role: "user",
        content: [
          `User modification request:\n${prompt}`,
          designMd ? `\nProject DESIGN.md (reference):\n${designMd}` : "",
          `\nCurrent index.html:\n${indexHtml}`
        ].join("\n")
      }
    ]
  });

  const resp = await httpRequest(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${llm.apiKey}` },
    body: reqBody,
    timeoutMs: 120000
  });

  if (resp.statusCode < 200 || resp.statusCode >= 300) {
    let errMsg = resp.text.slice(0, 300);
    try { errMsg = JSON.parse(resp.text)?.error?.message || errMsg; } catch { /* ignore */ }
    throw new Error(`大模型接口返回 HTTP ${resp.statusCode}：${errMsg}`);
  }

  const data = JSON.parse(resp.text);
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("大模型返回内容为空，未修改原文件。");

  const parsed = extractAiJsonPayload(content);
  const nextHtml = String(parsed.html || "").trim();
  if (nextHtml.length < 120 || !/(<html|<body|<canvas|<script)/i.test(nextHtml)) {
    throw new Error("模型返回的 HTML 不完整，已拒绝覆盖原文件以保护工程安全。");
  }

  backupOriginalFiles(projectDir);
  fs.writeFileSync(indexPath, nextHtml, "utf8");

  if (parsed.title || parsed.summary) {
    const cfgPath = path.join(projectDir, "publish.config.json");
    const cfg = readJsonClean(cfgPath, {}) || {};
    if (parsed.title) cfg.title = String(parsed.title).trim();
    if (parsed.summary) cfg.summary = String(parsed.summary).trim();
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    const gjPath = path.join(projectDir, "game.json");
    const gj = readJsonClean(gjPath, null);
    if (gj && typeof gj === "object") {
      if (parsed.title) gj.title = String(parsed.title).trim();
      if (parsed.summary) gj.description = String(parsed.summary).trim();
      fs.writeFileSync(gjPath, JSON.stringify(gj, null, 2), "utf8");
    }
  }

  const insp = runPublishCli(["inspect", projectDir, "--json"], { credPath });
  return {
    ok: true,
    changeNote: String(parsed.changeNote || "已完成 AI 修改并自动备份原文件"),
    title: parsed.title || null,
    summary: parsed.summary || null,
    hasBackup: true,
    inspection: insp.json || null
  };
}

// ============================================================================
// HTTP Server
// ============================================================================

function readRequestBuffer(req, maxBytes = MAX_ZIP_ARCHIVE_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`上传内容超过 ${(maxBytes / 1048576).toFixed(0)} MiB 上限。`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function readRequestBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("请求体过大。"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(obj));
}

function localOrigins(port) {
  return ["127.0.0.1", "localhost"].map((host) => `http://${host}:${port}`);
}

function isWithinDirectory(root, target) {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveServedFile(root, file) {
  const target = path.resolve(root, file);
  if (!isWithinDirectory(root, target) || !fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return null;
  const real = fs.realpathSync(target);
  return isWithinDirectory(fs.realpathSync(root), real) ? real : null;
}

function serveFile(res, file, headers = {}) {
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  pipeline(fs.createReadStream(file), res, () => {});
}

function encodeProjectName(name) {
  return encodeURIComponent(name && name !== "." ? name : "__root__");
}

function publishPlatforms(raw) {
  const registry = readJsonClean(PLATFORMS_PATH, { platforms: [] });
  const selected = new Set(Array.isArray(raw) ? raw : []);
  const platforms = registry.platforms.filter((platform) => selected.has(platform.id));
  if (!platforms.length || platforms.length !== selected.size) {
    throw new Error("请勾选至少 1 个有效的目标平台。");
  }
  return platforms;
}

async function submissionDetails(projectDir, platforms, config) {
  const inspection = inspectProject(projectDir, config);
  const sourceSha256 = platforms.some(({ id }) => CANVAS_TARGET_IDS.includes(id))
    ? readCanvasRelease(inspection)?.sourceSha256
    : undefined;
  const details = {
    inputDigest: await publishDigest(projectDir,config),
    title: config.title || inspection.inferredTitle || path.basename(projectDir),
    summary: config.summary || inspection.inferredSummary || "",
    version: config.version || "1.0.0",
    cover: config.cover || inspection.coverCandidate || "",
    platforms: platforms.map(({ id, name }) => ({ id, name }))
  };
  // Bind both the displayed metadata and the effective platform settings to the confirmation.
  const scope = createHash("sha256").update(JSON.stringify([fs.realpathSync(projectDir), details, config, sourceSha256])).digest("hex");
  return { details, scope };
}

function openUrlInBrowser(url) {
  if (process.platform === "win32") {
    spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

export function createStudioServer({
  workspaceDir = process.cwd(),
  settingsPath = SETTINGS_PATH,
  credentialsPath = CREDENTIALS_PATH,
  adaptV3 = true
} = {}) {
  let absWorkspace = path.resolve(workspaceDir);
  function workspaceApi(root) {
    return createAdaptApi({ project: name => resolveProjectByName(root, name),
      modelSettings:()=>({...loadLlmSettings(settingsPath),format:process.env.EASYGAME_AI_FORMAT}),
      previewOrigin, readRequestBody, sendJson, resolveServedFile });
  }
  let adapt = workspaceApi(absWorkspace);
  const pendingSubmissions = new Map();
  const jobs = createPublishJobs(settingsPath);
  let repairing = false;
  const promoBusy = new Set();
  let previewOriginPromise;

  // Project-controlled files are served by a separate loopback server with no Studio API routes.
  const previewServer = http.createServer((req, res) => {
    try {
      const previewPort = previewServer.address()?.port;
      if (req.headers.host !== `127.0.0.1:${previewPort}`) return sendJson(res, 403, { ok: false });
      if (req.method !== "GET") return sendJson(res, 405, { ok: false });
      const pathname = new URL(req.url || "/", `http://${req.headers.host}`).pathname;
      const release = adaptV3 && pathname.match(/^\/releases\/([^/]+)\/([^/]+)\/(.*)$/);
      if (release) {
        const file = adapt.preview(release[1], release[2], decodeURIComponent(release[3] || "index.html"));
        if (!file) return sendJson(res, 404, { ok: false });
        return serveFile(res, file, {
          "Content-Security-Policy": `sandbox allow-scripts allow-same-origin allow-pointer-lock; frame-ancestors ${localOrigins(server.address()?.port).join(" ")}`
        });
      }
      const match = pathname.match(/^\/(preview|launchpad)\/([^/]+)(?:\/(.*))?$/);
      if (!match) return sendJson(res, 404, { ok: false });
      const [, route, encodedName, suffix] = match;
      const projectDir = resolveProjectByName(absWorkspace, decodeURIComponent(encodedName));
      if (route === "launchpad") {
        const file = !suffix && resolveServedFile(projectDir, "dist-publish/launchpad.html");
        if (!file) return sendJson(res, 404, { ok: false });
        return serveFile(res, file, { "Content-Security-Policy": "frame-ancestors 'none'" });
      }

      const { data: cfg } = loadProjectConfig(projectDir);
      const effectiveRoot = path.resolve(projectDir, cfg.entryDir || ".");
      if (!isWithinDirectory(fs.realpathSync(projectDir), fs.realpathSync(effectiveRoot))) {
        return sendJson(res, 403, { ok: false });
      }
      const relFile = decodeURIComponent(suffix || "index.html");
      if (relFile.split(/[\\/]/).some((part) => part.startsWith(".") || part.toLowerCase() === "publish.config.json")) {
        return sendJson(res, 404, { ok: false });
      }
      const file = resolveServedFile(effectiveRoot, relFile);
      if (!file || path.basename(file).toLowerCase() === "publish.config.json") return sendJson(res, 404, { ok: false });
      return serveFile(res, file, {
        "Content-Security-Policy": `sandbox allow-scripts allow-same-origin allow-pointer-lock; frame-ancestors ${localOrigins(server.address()?.port).join(" ")}`
      });
    } catch (err) {
      return sendJson(res, err.code === "ENOENT" ? 404 : 400, { ok: false });
    }
  });

  function previewOrigin() {
    if (!previewOriginPromise) {
      previewOriginPromise = new Promise((resolve, reject) => {
        previewServer.once("error", reject);
        previewServer.listen(0, "127.0.0.1", () => {
          previewServer.removeListener("error", reject);
          resolve(`http://127.0.0.1:${previewServer.address().port}`);
        });
      });
    }
    return previewOriginPromise;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const studioOrigin = `http://${req.headers.host}`;
      if (!localOrigins(server.address()?.port).includes(studioOrigin)) {
        return sendJson(res, 403, { ok: false, error: "Forbidden host" });
      }
      const reqUrl = new URL(req.url || "/", studioOrigin);
      const pathname = reqUrl.pathname;

      if (pathname.startsWith("/api/")) {
        const { origin, "sec-fetch-site": fetchSite } = req.headers;
        if ((origin && origin !== studioOrigin) || (fetchSite && !["none", "same-origin"].includes(fetchSite))) {
          return sendJson(res, 403, { ok: false, error: "Forbidden origin" });
        }
        const ct = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
        const allowZip = pathname === "/api/projects/import-zip" && ct === "application/zip";
        if (req.method === "POST" && ct !== "application/json" && !allowZip) {
          return sendJson(res, 415, { ok: false, error: "Expected application/json" });
        }
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = fs.readFileSync(STUDIO_UI_PATH, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "frame-ancestors 'none'"
        });
        return res.end(html);
      }

      if (adaptV3 && pathname.startsWith("/api/adapt/")) return await adapt.handle(req, res, reqUrl);

      if (req.method === "GET" && pathname === "/api/project/cover-webp") {
        const projectDir = resolveProjectByName(absWorkspace, reqUrl.searchParams.get("name"));
        const file = resolveServedFile(projectDir, "cover.webp");
        if (!file) return sendJson(res, 404, { ok: false });
        return serveFile(res, file, { "Content-Type": "image/webp" });
      }

      if (req.method === "GET" && pathname === "/api/state") {
        const registry = readJsonClean(PLATFORMS_PATH, { platforms: [], presets: {} });
        const featured = loadFeaturedCatalog();
        const cached = readJsonClean(CATALOG_CACHE_PATH, null);
        return sendJson(res, 200, {
          ok: true,
          version: VERSION,
          skillName: "easygame",
          legacySkillName: "ai-minigame-publisher",
          workspaceDir: absWorkspace,
          adaptTargets: adaptV3 ? adaptTargets : [],
          featured,
          catalogCacheCount: cached?.count || 0,
          platforms: registry.platforms || [],
          presets: registry.presets || {},
          projects: listWorkspaceProjects(absWorkspace, credentialsPath),
          llm: getPublicLlmSettings(settingsPath),
          credentials: getPublicPlatformCredentials(credentialsPath)
        });
      }

      if (req.method === "POST" && pathname === "/api/workspace/select") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const nextDir = path.resolve(String(body.folderPath || "").trim());
        if (!nextDir || !fs.existsSync(nextDir) || !fs.statSync(nextDir).isDirectory()) {
          throw new Error(`目录不存在或不是有效文件夹：${body.folderPath || "(空)"}`);
        }
        if (jobs.busyAny || promoBusy.size) return sendJson(res,409,{ok:false,error:'请稍后切换工作区，仍有任务进行中。'});
        if (absWorkspace !== nextDir) adapt = workspaceApi(nextDir);
        absWorkspace = nextDir;
        pendingSubmissions.clear();
        return sendJson(res, 200, {
          ok: true,
          workspaceDir: absWorkspace,
          projects: listWorkspaceProjects(absWorkspace, credentialsPath)
        });
      }

      if (req.method === "GET" && pathname === "/api/projects") {
        return sendJson(res, 200, { ok: true, workspaceDir: absWorkspace, projects: listWorkspaceProjects(absWorkspace, credentialsPath) });
      }

      if (req.method === "GET" && pathname === "/api/templates/all") {
        const refresh = reqUrl.searchParams.get("refresh") === "1";
        return sendJson(res, 200, await fetchFullOpenGameCatalog({ forceRefresh: refresh }));
      }

      if (req.method === "POST" && pathname === "/api/templates/pull") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        return sendJson(res, 200, await pullOpenGameTemplate(absWorkspace, body.slug, body.folderName, credentialsPath));
      }

      if (req.method === "POST" && pathname === "/api/projects/import-zip") {
        if (jobs.busyAny || promoBusy.size) {
          return sendJson(res, 409, { ok: false, error: "当前有任务进行中，请稍后再导入。" });
        }
        const contentType = String(req.headers["content-type"] || "").toLowerCase();
        let zipBuffer;
        let projectName;
        let fileName;
        let overwrite = false;
        if (contentType.includes("application/json")) {
          const body = JSON.parse((await readRequestBody(req, Math.ceil(MAX_ZIP_ARCHIVE_BYTES * 1.4))) || "{}");
          if (typeof body.zipBase64 !== "string" || !body.zipBase64.trim()) {
            throw new Error("缺少 zipBase64 数据。");
          }
          zipBuffer = Buffer.from(body.zipBase64.replace(/^data:[^;]+;base64,/i, ""), "base64");
          projectName = body.projectName;
          fileName = body.fileName || "imported-game.zip";
          overwrite = body.overwrite === true;
        } else {
          zipBuffer = await readRequestBuffer(req, MAX_ZIP_ARCHIVE_BYTES);
          projectName = reqUrl.searchParams.get("name") || undefined;
          fileName = reqUrl.searchParams.get("fileName") || "imported-game.zip";
          overwrite = reqUrl.searchParams.get("overwrite") === "1";
        }
        const imported = importZipBuffer({
          zipBuffer,
          workspaceDir: absWorkspace,
          projectName,
          fileName,
          overwrite
        });
        return sendJson(res, 200, { ...imported, projects: listWorkspaceProjects(absWorkspace, credentialsPath) });
      }

      if (req.method === "POST" && pathname === "/api/projects/import-git") {
        if (jobs.busyAny || promoBusy.size) {
          return sendJson(res, 409, { ok: false, error: "当前有任务进行中，请稍后再导入。" });
        }
        const body = JSON.parse((await readRequestBody(req, 32768)) || "{}");
        const imported = importGitRepo({
          repoUrl: body.repoUrl,
          workspaceDir: absWorkspace,
          branch: body.branch,
          subdir: body.subdir,
          projectName: body.projectName,
          overwrite: body.overwrite === true,
          allowLocalFile: process.env.EASYGAME_ALLOW_LOCAL_GIT === "1"
        });
        return sendJson(res, 200, { ...imported, projects: listWorkspaceProjects(absWorkspace, credentialsPath) });
      }

      if (req.method === "GET" && pathname === "/api/project/inspect") {
        const name = reqUrl.searchParams.get("name") || "";
        const projDir = resolveProjectByName(absWorkspace, name);
        const { configPath, data: cfg } = loadProjectConfig(projDir);
        const inspection = { configPath, ...inspectProject(projDir, cfg) };
        const entryPath = inspection.webRoot && inspection.entryFile;
        const previewUrl = entryPath && resolveServedFile(projDir, path.join(path.relative(projDir, inspection.effectiveRoot), entryPath))
          ? `${await previewOrigin()}/preview/${encodeProjectName(name)}/${entryPath.split("/").map(encodeURIComponent).join("/")}`
          : null;
        const canvasRules = previewUrl ? readCanvasRelease(inspection)?.rules || null : null;
        return sendJson(res, 200, {
          ok: true,
          projectName: name,
          projectDir: projDir,
          inspection,
          config: cfg,
          canvasRules,
          canvasTargets: canvasRules ? CANVAS_TARGET_IDS : [],
          hasBackup: hasOriginalBackup(projDir),
          hasCoverPng: fs.existsSync(path.join(projDir, "cover.png")) || fs.existsSync(path.join(projDir, "cover.jpg")),
          hasCoverWebp: fs.existsSync(path.join(projDir, "cover.webp")),
          previewUrl,
          coverWebpUrl: `/api/project/cover-webp?name=${encodeProjectName(name)}`
        });
      }

      if (req.method === "POST" && pathname === "/api/project/customize") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const projDir = resolveProjectByName(absWorkspace, body.projectName);
        return sendJson(res, 200, customizeProject(projDir, body, credentialsPath));
      }

      if (req.method === "POST" && pathname === "/api/project/cover") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const projDir = resolveProjectByName(absWorkspace, body.projectName);
        return sendJson(res, 200, saveCoverFromDataUrl(projDir, body.dataUrl, credentialsPath));
      }

      if (req.method === "POST" && pathname === "/api/project/restore") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const projDir = resolveProjectByName(absWorkspace, body.projectName);
        return sendJson(res, 200, restoreProjectBackup(projDir, credentialsPath));
      }

      if (req.method === "GET" && pathname === "/api/llm/config") {
        return sendJson(res, 200, { ok: true, llm: getPublicLlmSettings(settingsPath) });
      }

      if (req.method === "POST" && pathname === "/api/llm/config") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        return sendJson(res, 200, { ok: true, llm: saveLlmSettings(body, settingsPath) });
      }

      if (req.method === "POST" && pathname === "/api/llm/test") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        return sendJson(res, 200, await testLlmConnection(body, settingsPath));
      }

      if (req.method === "POST" && pathname === "/api/llm/models") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        return sendJson(res, 200, await fetchLlmModels(body, settingsPath));
      }

      if (req.method === "GET" && pathname === "/api/credentials") {
        return sendJson(res, 200, { ok: true, credentials: getPublicPlatformCredentials(credentialsPath) });
      }

      if (req.method === "POST" && pathname === "/api/credentials") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        return sendJson(res, 200, { ok: true, credentials: savePlatformCredentials(body, credentialsPath) });
      }

      if (req.method === "POST" && pathname === "/api/platform/login") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const platformId = String(body.platformId || "").trim();
        if (!platformId) throw new Error("缺少 platformId。");
        return sendJson(res, 200, await triggerSinglePlatformLogin(platformId, credentialsPath));
      }

      if (req.method === "POST" && pathname === "/api/platform/taptap-overview") {
        return sendJson(res, 200, queryTapTapOverview(credentialsPath));
      }

      if (req.method === "POST" && pathname === "/api/project/ai-modify") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const projDir = resolveProjectByName(absWorkspace, body.projectName);
        return sendJson(res, 200, await runAiModifyProject(projDir, body.instruction, settingsPath, credentialsPath));
      }

      if (req.method === 'GET' && pathname === '/api/promo/file') {
        const query=reqUrl.searchParams;
        const project=resolveProjectByName(absWorkspace,query.get('projectName'));
        const name=query.get('file');
        const file=kitFile(project,query.get('id'),name);
        return serveFile(res,file,{'Content-Security-Policy':"default-src 'none'; sandbox",
          'Content-Disposition':`${query.has('download')?'attachment':'inline'}; filename="${name}"`});
      }
      if (req.method === 'POST' && ['/api/promo','/api/promo/apply'].includes(pathname)) {
        const body=JSON.parse(await readRequestBody(req,32768));
        const project=resolveProjectByName(absWorkspace,body.projectName);
        if (repairing || jobs.busy(project) || promoBusy.has(project))
          return sendJson(res,409,{ok:false,error:'当前项目已有任务，请稍后再试。'});
        promoBusy.add(project);
        try {
          if (pathname==='/api/promo/apply') {
            if (body.confirm!==true) return sendJson(res,409,{ok:false,error:'请确认要应用的文案和图片。'});
            const result=await applyKit(project,body);
            pendingSubmissions.clear();
            return sendJson(res,200,result);
          }
          const registry=readJsonClean(PLATFORMS_PATH);
          const platforms=body.platforms ? publishPlatforms(body.platforms) : registry.platforms;
          const {config}=projectConfigWithVaultDefaults(project,credentialsPath);
          const env=buildSubprocessEnv(credentialsPath);
          const configuredKeys=platforms.flatMap(p=>p.requiredEnv || []).filter(key=>env[key]?.trim());
          const options={parts:body.parts,languages:body.languages,seconds:body.seconds,ai:body.ai,
            imageModel:body.imageModel,style:body.style,configuredKeys};
          const settings=options.ai && options.ai!=='off' ? loadLlmSettings(settingsPath) : undefined;
          const result=await new Promise((resolve,reject)=>{
            const worker=new Worker(new URL('./promo-worker.mjs',import.meta.url),{
              workerData:{project,registry,platforms,config,options,settings},execArgv:[]
            });
            worker.once('message',resolve);
            worker.once('error',reject);
            worker.once('exit',()=>reject(Error('素材任务意外结束。')));
          });
          return sendJson(res,result.ok?200:400,result);
        } finally { promoBusy.delete(project); }
      }

      if (req.method === "GET" && pathname === "/api/doctor") {
        const checkAuth = reqUrl.searchParams.get("auth") !== "0";
        const args = ["doctor", "--json"];
        if (checkAuth) args.splice(1, 0, "--auth");
        if (reqUrl.searchParams.get('environment') === '1') args.push('--environment');
        const resDoc = await runCliAsync(args,credentialsPath);
        return sendJson(res, 200, { ok: resDoc.exitCode === 0, doctor: resDoc.json, stderr: resDoc.stderr });
      }

      if (req.method === "GET" && pathname === "/api/doctor/project") {
        const projectName = reqUrl.searchParams.get("projectName") ?? reqUrl.searchParams.get("name") ?? "";
        const projDir = resolveProjectByName(absWorkspace, projectName);
        const registry = readJsonClean(PLATFORMS_PATH);
        const rawPlatforms = (reqUrl.searchParams.get("platforms") || "")
          .split(",")
          .map(s => s.trim())
          .filter(Boolean);
        const platforms = rawPlatforms.length ? publishPlatforms(rawPlatforms) : registry.platforms;
        const report = diagnoseProject({ projectDir: projDir, platforms, registry });
        report.version = VERSION;
        const aiFixPrompt = buildDoctorFixPrompt(report);
        const backups = listDoctorBackups(projDir);
        return sendJson(res, 200, { ok: true, projectName, report, aiFixPrompt, backups });
      }

      if (req.method === "GET" && pathname === "/api/doctor/backups") {
        const projectName = reqUrl.searchParams.get("projectName") ?? reqUrl.searchParams.get("name") ?? "";
        const projDir = resolveProjectByName(absWorkspace, projectName);
        return sendJson(res, 200, { ok: true, projectName, backups: listDoctorBackups(projDir) });
      }

      if (req.method === "POST" && pathname === "/api/doctor/fix") {
        const body = JSON.parse((await readRequestBody(req, 32768)) || "{}");
        const projectName = String(body.projectName || body.name || "").trim();
        const projDir = resolveProjectByName(absWorkspace, projectName);
        if (jobs.busy(projDir) || promoBusy.has(projDir)) {
          return sendJson(res, 409, { ok: false, error: "当前项目有任务进行中，请稍后再修复。" });
        }
        const registry = readJsonClean(PLATFORMS_PATH);
        const platforms = Array.isArray(body.platforms) && body.platforms.length ? publishPlatforms(body.platforms) : registry.platforms;
        const result = applyDoctorFixes({ projectDir: projDir, platforms, registry, apply: body.confirm === true });
        if (result.applied) pendingSubmissions.clear();
        return sendJson(res, 200, { ...result, projectName });
      }

      if (req.method === "POST" && pathname === "/api/doctor/rollback") {
        const body = JSON.parse((await readRequestBody(req, 32768)) || "{}");
        const projectName = String(body.projectName || body.name || "").trim();
        const projDir = resolveProjectByName(absWorkspace, projectName);
        if (jobs.busy(projDir) || promoBusy.has(projDir)) {
          return sendJson(res, 409, { ok: false, error: "当前项目有任务进行中，请稍后再回滚。" });
        }
        const registry = readJsonClean(PLATFORMS_PATH);
        const platforms = Array.isArray(body.platforms) && body.platforms.length ? publishPlatforms(body.platforms) : registry.platforms;
        const result = rollbackDoctorFixes({
          projectDir: projDir,
          backupId: body.backupId || null,
          platforms,
          registry
        });
        pendingSubmissions.clear();
        return sendJson(res, 200, { ...result, projectName });
      }

      if (req.method === 'POST' && pathname === '/api/environment/repair') {
        const body = JSON.parse(await readRequestBody(req));
        if (body.confirm !== true || repairing || jobs.busyAny || promoBusy.size)
          return sendJson(res,409,{ok:false,error:'请确认安装，并等待其他任务结束。'});
        repairing = true;
        try {
          await repairEnvironment();
          return sendJson(res,200,{ok:true});
        } catch {
          return sendJson(res,500,{ok:false,error:'修复未完成。请检查 npm、网络和目录写入权限，或按自检提示手动安装。'});
        } finally { repairing = false; }
      }

      if (req.method === "POST" && pathname === "/api/setup") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const ids = Array.isArray(body.platforms) ? body.platforms.filter(Boolean).join(",") : "";
        const args = ["setup", "--yes", "--json"];
        if (ids) args.splice(1, 0, "--platforms", ids);
        const resSet = await runCliAsync(args,credentialsPath);
        return sendJson(res, 200, { ok: resSet.exitCode === 0, result: resSet.json, stderr: resSet.stderr });
      }

      if (req.method === "POST" && pathname === "/api/login") {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const ids = Array.isArray(body.platforms) ? body.platforms.filter(Boolean).join(",") : "";
        const args = ["login", "--json"];
        if (ids) args.splice(1, 0, "--platforms", ids);
        const resLogin = await runCliAsync(args,credentialsPath);
        return sendJson(res, 200, { ok: resLogin.exitCode === 0, result: resLogin.json, stderr: resLogin.stderr });
      }

      if (req.method === 'GET' && pathname === '/api/publish/jobs') {
        const dir = resolveProjectByName(absWorkspace,reqUrl.searchParams.get('projectName'));
        const id = reqUrl.searchParams.get('id');
        return sendJson(res,200,{ok:true,tasks:jobs.list(dir),result:id ? jobs.result(dir,id) : undefined});
      }

      if (req.method === "POST" && ["/api/publish", "/api/publish/prepare"].includes(pathname)) {
        const body = JSON.parse((await readRequestBody(req)) || "{}");
        const launchpadOrigin = pathname === "/api/publish" ? await previewOrigin() : null;
        const projDir = resolveProjectByName(absWorkspace, body.projectName);
        const platforms = publishPlatforms(body.platforms);
        if (repairing || promoBusy.has(projDir) || jobs.busy(projDir)) return sendJson(res,409,{ok:false,error:'该项目正在发布，请等待当前任务结束。'});
        const ids = platforms.map(p=>p.id);
        const previous = jobs.list(projDir);
        const retry = previous[0];
        if (body.retryOf && (!retry || retry.id !== body.retryOf || !retry.retry.length ||
            retry.retry.length !== ids.length || !ids.every(id=>retry.retry.includes(id)) ||
            retry.releaseId !== body.releaseId || (pathname === '/api/publish' && retry.action !== body.action)))
          return sendJson(res,409,{ok:false,error:'重试范围已变化，请刷新任务中心。'});
        const launch = async (args,metadata) => {
          const url = `${launchpadOrigin}/launchpad/${encodeProjectName(body.projectName)}`;
          const job = jobs.start(projDir,{platforms:ids, ...metadata},args,buildSubprocessEnv(credentialsPath),url);
          if (body.background === true) return sendJson(res,202,{ok:true,jobId:job.id});
          return sendJson(res,200,await job.result);
        };
        if ("releaseId" in body) {
          const {releaseId}=body;
          if(!adaptV3 || typeof releaseId!=="string" || platforms.length!==body.platforms.length)
            return sendJson(res,400,{ok:false,error:"无效的冻结版本或平台"});
          const pending=pendingSubmissions.get(body.confirmationToken);
          if (pathname==="/api/publish") pendingSubmissions.delete(body.confirmationToken);
          try {
            const rel=adapt.release(releaseId);
            if (ids.some(id=>!rel.targets.some(t=>t.platformId===id && t.outcome==="verified")))
              return sendJson(res,409,{ok:false,error:"只能提交当前版本中已验证的平台"});
            const cfg=loadProjectConfig(projDir).data;
            const frozen=prepareRelease(projDir,releaseId,ids,cfg,inspectProject(projDir,cfg));
            validateDestinations(frozen.destinations);
            if (pathname==="/api/publish/prepare") {
              const confirmationToken=randomUUID();
              if (pendingSubmissions.size>=64) pendingSubmissions.delete(pendingSubmissions.keys().next().value);
              pendingSubmissions.set(confirmationToken,{releaseId,studioOrigin,scope:frozen.scope,
                scopeDigest:frozen.scopeDigest,expiresAt:frozen.expiresAt});
              const details={...frozen.metadata,releaseId,destinations:frozen.destinations,
                platforms:platforms.map(({id,name})=>{
                  const t=rel.targets.find(item=>item.platformId===id);
                  return {id,name,sha256:t.kind==="directory"?t.payloadTreeSha256:t.archiveSha256,kind:t.kind};
                })};
              return sendJson(res,200,{ok:true,confirmationToken,details,expiresAt:frozen.expiresAt});
            }
            if(body.action!=="submit" || !pending || pending.releaseId!==releaseId || pending.studioOrigin!==studioOrigin ||
                pending.expiresAt<=Date.now() || pending.scopeDigest!==frozen.scopeDigest)
              return sendJson(res,409,{ok:false,error:"适配版本确认已失效，请重新核对"});
            return await launch(["run",projDir,"--release",releaseId,"--platforms",ids.join(","),
              "--execute","--confirm-submit","--scope",pending.scope,"--json"],
              {action:'submit',releaseId,version:frozen.metadata.version,inputDigest:frozen.sourceTreeSha256});
          } catch(err) { return sendJson(res,409,{ok:false,code:err.code,error:err.message}); }
        }
        const { config, changed } = projectConfigWithVaultDefaults(projDir, credentialsPath);
        const preparing = pathname === '/api/publish/prepare';
        const action = preparing ? 'submit' : (body.action ?? 'pack');
        const { details, scope } = await submissionDetails(projDir, platforms, config);
        if (repairing || promoBusy.has(projDir) || jobs.busy(projDir) || jobs.list(projDir)[0]?.id !== previous[0]?.id ||
            projDir !== resolveProjectByName(absWorkspace,body.projectName) ||
            JSON.stringify(config) !== JSON.stringify(projectConfigWithVaultDefaults(projDir,credentialsPath).config))
          return sendJson(res,409,{ok:false,error:'检查期间项目或任务状态发生变化，请刷新后重试。'});
        const { inputDigest } = details;
        if (action === 'submit') {
          for (const platform of platforms) {
            const preview = previous.find(t=>t.action==='preview' && t.platforms.includes(platform.id));
            if (preview && preview.inputDigest !== inputDigest)
              return sendJson(res,409,{ok:false,error:`${platform.name} 预览后工程内容已变化，请重新上传预览。`});
            if (platform.id === 'xiaohongshu-widget') {
              const xhs = xhsPreview(projDir);
              if (!xhs || xhs.id !== preview?.previewId)
                return sendJson(res,409,{ok:false,error:'请先上传小红书预览并扫码验证当前版本。'});
              details.xhs = xhs;
            }
          }
        }
        if (preparing) {
          const now = Date.now();
          for (const [token, pending] of pendingSubmissions) {
            if (pending.expiresAt <= now) pendingSubmissions.delete(token);
          }
          if (pendingSubmissions.size >= 64) pendingSubmissions.delete(pendingSubmissions.keys().next().value);
          const confirmationToken = randomUUID();
          pendingSubmissions.set(confirmationToken, { scope, previewId:details.xhs?.id, studioOrigin, expiresAt: now + SUBMISSION_TTL_MS });
          return sendJson(res, 200, { ok: true, confirmationToken, details });
        }

        if (!["pack", "preview", "submit"].includes(action)) {
          return sendJson(res, 400, { ok: false, error: "无效的发布操作。" });
        }
        if (action === "submit") {
          const pending = pendingSubmissions.get(body.confirmationToken);
          pendingSubmissions.delete(body.confirmationToken);
          if (!pending || pending.studioOrigin !== studioOrigin || pending.expiresAt <= Date.now() ||
              pending.scope !== scope || pending.previewId !== details.xhs?.id ||
              (details.xhs && body.xhsPreviewConfirmed !== true)) {
            return sendJson(res, 409, { ok: false, error: "正式发布确认已失效。请核对项目和目标平台后重新确认。" });
          }
        }
        if (changed) {
          fs.writeFileSync(path.join(projDir, "publish.config.json"), JSON.stringify(config, null, 2), "utf8");
        }
        const outDir = path.join(projDir, "dist-publish");

        const args = [action === "pack" ? "pack" : "run", projDir, "--platforms", platforms.map(({ id }) => id).join(","), "--out", outDir, "--json"];
        if (action !== "pack") args.push("--execute", "--input-digest",inputDigest);
        if (action === "submit") {
          args.push("--confirm-submit");
          if (details.xhs) args.push("--xhs-preview-confirmed");
        }
        return await launch(args,{action,version:details.version,inputDigest});
      }

      sendJson(res, 404, { ok: false, error: `Not Found: ${pathname}` });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  });

  server.on("close", () => {
    if (previewServer.listening) {
      previewServer.close();
      previewServer.closeAllConnections?.();
    }
  });
  return server;
}

export async function startStudioServer({ port = 4173, workspaceDir = process.cwd(), openBrowser = true, adaptV3 = true } = {}) {
  const server = createStudioServer({ workspaceDir, adaptV3 });
  const chosenPort = await new Promise((resolve, reject) => {
    let attempt = port === 0 ? 0 : Number(port) || 4173;
    const tryListen = () => {
      server.once("error", (err) => {
        if (err.code === "EADDRINUSE" && attempt < 4200) {
          attempt += 1;
          tryListen();
        } else {
          reject(err);
        }
      });
      server.listen(attempt, "127.0.0.1", () => {
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : attempt);
      });
    };
    tryListen();
  });

  const migrated = migrateLegacyUserData();
  const url = `http://127.0.0.1:${chosenPort}`;
  console.log(`\n🚀 拍片哥EasyGame — AI 小游戏可视化发布工作台 v${VERSION} 已启动：${url}`);
  console.log(`📁 当前工作区：${path.resolve(workspaceDir)}`);
  if (migrated.length > 0) {
    console.log(`♻️ 已自动继承旧版 ~/.ai-minigame-publisher/ 配置：${migrated.join(", ")} -> ~/.easygame/`);
  }
  console.log(`🔐 账号登录/Key 与 AI 配置均保存在本机 ~/.easygame/，不会上传或写入项目仓库。`);
  console.log(`按 Ctrl+C 停止工作台。\n`);

  if (openBrowser) {
    openUrlInBrowser(url);
  }
  return { server, port: chosenPort, url };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  const args = process.argv.slice(2);
  let port = 4173;
  let workspaceDir = process.cwd();
  let openBrowser = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === "--workspace" && args[i + 1]) workspaceDir = args[++i];
    else if (args[i] === "--no-open") openBrowser = false;
  }
  startStudioServer({ port, workspaceDir, openBrowser }).catch((err) => {
    console.error("启动 Studio 失败:", err.message);
    process.exit(1);
  });
}

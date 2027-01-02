import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { digest, fail, inside, inventory, read, write } from "./snapshot.mjs";
import { readCanvasRules } from "../canvas-targets.mjs";
import { maskInertHtml } from "./html-scripts.mjs";
import { extractZipSafe } from "../publish.mjs";

export const DOUYIN_ADAPTER_VERSION = "3.2.0";

const TEMPLATE_SUPPORT_FILES = [
  "douyin-interact-bridge-sdk.js",
  "pointer-coordinates.js",
  "safe-layout.js",
  "layer-cache.js",
  "asset-scope.js",
  "cloud-progress.js",
  ".dy/dy.d.ts",
  "fonts/NotoSansSC-Subset.ttf",
  "fonts/OFL-NotoSansSC.txt"
];

export function parseCliJson(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed;
  } catch { /* May have leading progress or NDJSON log lines */ }
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() === "{") {
      try {
        const parsed = JSON.parse(lines.slice(i).join("\n"));
        if (parsed && typeof parsed === "object") return parsed;
      } catch { /* keep scanning */ }
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object") return parsed;
      } catch { /* keep scanning */ }
    }
  }
  return null;
}

export function findDouyinCli() {
  const override = process.env.EASYGAME_DOUYIN_CLI;
  if (override) {
    return fs.existsSync(override) ? override : null;
  }
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const found = spawnSync(cmd, ["douyin-interact-bridge-cli"], { encoding: "utf8", windowsHide: true });
  if (found.status === 0 && found.stdout) {
    const first = found.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  }
  const candidates = process.platform === "win32"
    ? [
        path.join(process.env.LOCALAPPDATA || "", "Programs", "douyin-interact-bridge-cli", "douyin-interact-bridge-cli.exe"),
        path.join(os.homedir(), ".local", "bin", "douyin-interact-bridge-cli.exe")
      ]
    : [
        path.join(os.homedir(), ".local", "bin", "douyin-interact-bridge-cli"),
        "/usr/local/bin/douyin-interact-bridge-cli"
      ];
  return candidates.find(p => p && fs.existsSync(p)) || null;
}

export function runDouyinCli(bin, args, options = {}) {
  const isNodeScript = /\.(?:m?js|cjs)$/i.test(bin);
  const exec = isNodeScript ? process.execPath : bin;
  const execArgs = isNodeScript ? [bin, ...args] : args;
  const res = spawnSync(exec, execArgs, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    timeout: options.timeoutMs ?? 180_000,
    cwd: options.cwd,
    env: options.env ?? process.env
  });
  const stdout = res.stdout || "";
  const stderr = res.stderr || "";
  return {
    exitCode: res.error ? -1 : (res.status ?? 1),
    error: res.error?.message,
    stdout,
    stderr,
    json: parseCliJson(stdout) || parseCliJson(stderr)
  };
}

export function douyinCliVersion(bin) {
  const res = runDouyinCli(bin, ["version", "--json"], { timeoutMs: 20_000 });
  if (res.exitCode === 0 && res.json?.version) {
    return { version: String(res.json.version), sdkVersion: res.json.sdk_version ? String(res.json.sdk_version) : undefined };
  }
  const m = `${res.stdout}\n${res.stderr}`.match(/(\d+\.\d+\.\d+)/);
  return { version: m ? m[1] : "unknown" };
}

function inferOrientation(html, platCfg) {
  const valid = v => v === "portrait" || v === "landscape";
  let inferred = "portrait";
  const m = html.match(/<canvas\b[^>]*>/i);
  if (m) {
    const w = Number(m[0].match(/\bwidth\s*=\s*["']?(\d+)/i)?.[1]);
    const h = Number(m[0].match(/\bheight\s*=\s*["']?(\d+)/i)?.[1]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      inferred = w > h ? "landscape" : "portrait";
    }
  }
  const orientation = valid(platCfg.orientation) ? platCfg.orientation : inferred;
  const feedOrientation = valid(platCfg.feedOrientation) ? platCfg.feedOrientation : orientation;
  // container.md §3.2: landscape Feed MUST use platform host button.
  const customDetailEntryButton = feedOrientation === "landscape"
    ? false
    : (platCfg.customDetailEntryButton !== false);
  return { orientation, feedOrientation, customDetailEntryButton };
}

function scanScripts(src) {
  const texts = [];
  for (const [file, size] of src.tree.files) {
    if (size > 2 * 1024 * 1024) continue;
    if (/\.(?:html?|m?js)$/i.test(file)) {
      texts.push([file, fs.readFileSync(path.join(src.web, file), "utf8")]);
    }
  }
  return texts;
}

function detectGameModule(src) {
  const configured = src.config.adapt?.douyin?.gameModule;
  const files = new Set(src.tree.files.map(([name]) => name));
  if (configured !== undefined) {
    if (typeof configured !== "string" || !configured || path.isAbsolute(configured) ||
        configured.split(/[\\/]/).includes("..") || !/\.m?js$/i.test(configured)) {
      return { error: "DOUYIN_INVALID_GAME_MODULE", detail: `无效的 adapt.douyin.gameModule：${configured}` };
    }
    const norm = configured.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!files.has(norm)) {
      return { error: "DOUYIN_INVALID_GAME_MODULE", detail: `找不到指定的 Canvas 2D 模块：${norm}` };
    }
    const code = fs.readFileSync(path.join(src.web, norm), "utf8");
    if (!/export\s+(?:async\s+)?function\s+createGame\b|export\s+(?:const|let|var)\s+createGame\b|export\s*\{[^}]*\bcreateGame\b/.test(code)) {
      return { error: "DOUYIN_INVALID_GAME_MODULE", detail: `Canvas 2D 模块 ${norm} 未导出 createGame(host)` };
    }
    return { module: norm };
  }
  for (const candidate of ["src/game.js", "src/game.mjs", "game-core.js"]) {
    if (!files.has(candidate)) continue;
    const code = fs.readFileSync(path.join(src.web, candidate), "utf8");
    if (/export\s+(?:async\s+)?function\s+createGame\b|export\s+const\s+createGame\b/.test(code)) {
      return { module: candidate };
    }
  }
  return null;
}

export function douyinPlan(src) {
  const platCfg = src.config.platforms?.["douyin-xiaozhan"] || {};
  const official = "官方 CLI 校验与双 DPR 模拟器自检通过后，真机体验与网页投稿仍需单独确认";
  if (src.profile.kind === "ambiguous-minigame") {
    return {
      mode: "blocked",
      orientation: "portrait",
      feedOrientation: "portrait",
      customDetailEntryButton: false,
      detailEntryMode: "standard",
      readiness: "blocked",
      blockers: ["AMBIGUOUS_HOST"],
      blockerDetails: [{ code: "AMBIGUOUS_HOST", detail: "同时检测到微信小游戏与抖音小站宿主标记，请明确工程类型后再构建" }],
      steps: ["douyin-check"],
      official
    };
  }
  if (src.profile.kind === "wechat-minigame-standard") {
    return {
      mode: "blocked",
      orientation: "portrait",
      feedOrientation: "portrait",
      customDetailEntryButton: false,
      detailEntryMode: "standard",
      readiness: "blocked",
      blockers: ["DOUYIN_WECHAT_PROJECT_UNSUPPORTED"],
      blockerDetails: [{ code: "DOUYIN_WECHAT_PROJECT_UNSUPPORTED", detail: "检测到微信小游戏工程，请从原始 H5 Canvas 2D 源码迁移至抖音小站" }],
      steps: ["douyin-check"],
      official
    };
  }
  if (src.profile.kind === "douyin-xiaozhan-standard") {
    return {
      mode: "standard-product",
      orientation: platCfg.orientation === "landscape" ? "landscape" : "portrait",
      feedOrientation: platCfg.feedOrientation === "landscape" ? "landscape" : "portrait",
      customDetailEntryButton: false,
      detailEntryMode: "standard",
      readiness: "ready",
      blockers: [],
      blockerDetails: [],
      steps: ["douyin-check", "douyin-pack", "douyin-preview"],
      official
    };
  }
  const files = new Set(src.tree.files.map(([name]) => name));
  const html = fs.readFileSync(path.join(src.web, "index.html"), "utf8");
  const orient = inferOrientation(html, platCfg);
  const detailButtonText = typeof platCfg.detailButtonText === "string" && platCfg.detailButtonText.trim()
    ? platCfg.detailButtonText.trim().slice(0, 12)
    : "进入完整挑战";

  if (files.has("openplay.json") && files.has("scenes/feed.js") && files.has("scenes/detail.js")) {
    let openplay = {};
    try { openplay = read(path.join(src.web, "openplay.json")); } catch { /* validated by CLI check */ }
    const orientation = openplay.orientation === "landscape" ? "landscape" : orient.orientation;
    const feedOrientation = openplay.feedOrientation === "landscape"
      ? "landscape"
      : (openplay.feedOrientation === "portrait" ? "portrait" : orientation);
    const custom = feedOrientation === "landscape" ? false : openplay.customDetailEntryButton !== false;
    return {
      mode: "standard-project",
      orientation,
      feedOrientation,
      customDetailEntryButton: custom,
      detailEntryMode: custom ? "self-drawn" : "host",
      detailButtonText,
      readiness: "ready",
      blockers: [],
      blockerDetails: [],
      steps: ["copy-web-root", "douyin-check", "douyin-pack", "douyin-preview"],
      official
    };
  }

  const markup = maskInertHtml(html);
  const blockers = [];
  const blockerDetails = [];
  const addBlocker = (code, detail) => {
    if (!blockers.includes(code)) blockers.push(code);
    blockerDetails.push({ code, detail });
  };

  if (/<(?:input|textarea)\b/i.test(markup)) {
    addBlocker("DOUYIN_TEXT_INPUT_FORBIDDEN", "抖音小站互动内容禁止自由文本输入控件（<input>/<textarea>），请改用画布点选");
  }

  const scanned = scanScripts(src);
  const hasWebgl = scanned.some(([, code]) =>
    /getContext\s*\(\s*["'](?:experimental-)?webgl2?["']/.test(code) ||
    /\bTHREE\.(?:WebGLRenderer|Scene|PerspectiveCamera)\b/.test(code) ||
    /from\s+["'][^"']*three(?:\.module)?(?:\.min)?\.js["']/.test(code)
  );
  if (hasWebgl) {
    addBlocker("DOUYIN_WEBGL_UNSUPPORTED", "检测到 WebGL / Three.js；抖音小站 V3.2 专用迁移当前仅支持 Canvas 2D，Three.js 请走专用路线");
  }

  const hasCanvas = /<canvas\b/i.test(markup) ||
    scanned.some(([, code]) => /createElement\s*\(\s*["']canvas["']\s*\)/.test(code));
  if (!hasCanvas) {
    addBlocker("DOUYIN_CANVAS_REQUIRED", "未检测到 Canvas 2D 画布；抖音小站 V3.2 专用迁移仅支持 Canvas 2D 或已有抖音小站工程");
  }

  const demoRules = html.includes('id="easygame-rules"') && html.includes('id="stage"') && readCanvasRules(html);
  const detectedModule = !demoRules ? detectGameModule(src) : null;
  if (detectedModule?.error) {
    addBlocker(detectedModule.error, detectedModule.detail);
  }

  let mode = null;
  let gameModule;
  if (demoRules) {
    mode = "canvas2d-demo";
  } else if (detectedModule?.module) {
    mode = "canvas2d-module";
    gameModule = detectedModule.module;
  } else if (!blockers.length) {
    const domHooks = [];
    if (/<button\b/i.test(markup)) domHooks.push("<button>");
    if (scanned.some(([, c]) => /document\.(?:getElementById|querySelector)\b/.test(c))) domHooks.push("DOM 查询");
    addBlocker(
      "DOUYIN_MANUAL_MIGRATION_REQUIRED",
      `该 Canvas 2D 工程含未拆离的页面逻辑${domHooks.length ? `（${domHooks.join("、")}）` : ""}，请导出 createGame(host) 玩法模块并配置 adapt.douyin.gameModule 后再自动迁移`
    );
  }

  const webpAssets = src.tree.files.map(([name]) => name).filter(name => /\.webp$/i.test(name));
  const warnings = webpAssets.length
    ? [`发现 ${webpAssets.length} 个 .webp 资源（${webpAssets.slice(0, 3).join("、")}），抖音移动端建议转为同尺寸 PNG/JPG`]
    : [];

  return {
    mode: mode || "blocked",
    gameModule,
    roundSeconds: demoRules?.roundSeconds,
    ...orient,
    detailEntryMode: orient.customDetailEntryButton ? "self-drawn" : "host",
    detailButtonText,
    readiness: blockers.length ? "blocked" : "ready",
    blockers,
    blockerDetails,
    warnings,
    steps: ["douyin-template", "douyin-migrate-canvas2d", "douyin-check", "douyin-pack", "douyin-preview"],
    official
  };
}

function buildDemoCoreJs(title, roundSeconds) {
  return `// 共享核心玩法（由 EasyGame V3.2 抖音小站 Canvas 2D 专用适配器生成）
// 保留原版 roundSeconds=${roundSeconds}、得分、命中半径、计时与重开规则，无任何 DOM 依赖。
export const CONFIG = Object.freeze({
  title: ${JSON.stringify(title)},
  roundSeconds: ${Number(roundSeconds) || 15},
  starRadius: 46,
  hitPadding: 14
});

export function createStarState(initialScore = 0) {
  return {
    score: Number.isSafeInteger(initialScore) && initialScore >= 0 ? initialScore : 0,
    timeLeft: CONFIG.roundSeconds,
    elapsed: 0,
    playing: true,
    star: { x: 0.5, y: 0.52 },
    hits: 0,
    pulse: 0
  };
}

export function resetRound(state) {
  state.score = 0;
  state.timeLeft = CONFIG.roundSeconds;
  state.elapsed = 0;
  state.playing = true;
  state.star.x = 0.5;
  state.star.y = 0.52;
  state.hits = 0;
  state.pulse = 0;
}

export function nextStarPosition(state) {
  const presets = [
    [0.34, 0.44],
    [0.66, 0.46],
    [0.50, 0.58],
    [0.36, 0.62],
    [0.64, 0.54],
    [0.50, 0.42]
  ];
  const [nx, ny] = presets[state.hits % presets.length];
  state.star.x = nx;
  state.star.y = ny;
}

export function starPointInArena(state, arena) {
  const pad = CONFIG.starRadius + 16;
  const usableW = Math.max(1, arena.w - pad * 2);
  const usableH = Math.max(1, arena.h - pad * 2);
  return {
    x: arena.x + pad + usableW * state.star.x,
    y: arena.y + pad + usableH * state.star.y,
    r: CONFIG.starRadius
  };
}

export function tryHitStar(state, point, arena, onScore) {
  if (!state.playing) return false;
  const target = starPointInArena(state, arena);
  if (Math.hypot(point.x - target.x, point.y - target.y) > target.r + CONFIG.hitPadding) return false;
  state.score += 1;
  state.hits += 1;
  state.pulse = 1;
  nextStarPosition(state);
  onScore?.(state.score);
  return true;
}

export function stepTimer(state, dt) {
  if (state.pulse > 0) state.pulse = Math.max(0, state.pulse - dt * 4);
  if (!state.playing) return state.pulse > 0;
  state.elapsed += dt;
  const remaining = Math.max(0, CONFIG.roundSeconds - Math.floor(state.elapsed));
  if (remaining !== state.timeLeft) {
    state.timeLeft = remaining;
    if (state.timeLeft <= 0) state.playing = false;
  }
  return true;
}

export function drawBackdrop(ctx, cw, ch) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const bands = ["#0b1120", "#0f172a", "#132038", "#172744"];
  const step = Math.ceil(ch / bands.length);
  for (let i = 0; i < bands.length; i++) {
    ctx.fillStyle = bands[i];
    ctx.fillRect(0, i * step, cw, i === bands.length - 1 ? ch - i * step : step);
  }
}

export function drawRoundedBox(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

export function drawStarDisc(ctx, x, y, r, pulse, font) {
  const outer = r + pulse * 14;
  ctx.beginPath();
  ctx.arc(x, y, outer + 8, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(250, 204, 21, 0.22)";
  ctx.fill();

  ctx.beginPath();
  ctx.arc(x, y, outer, 0, Math.PI * 2);
  ctx.fillStyle = "#facc15";
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = "#fef08a";
  ctx.stroke();

  ctx.fillStyle = "#0f172a";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "bold 36px " + font;
  ctx.fillText("★", x, y + 2);
}
`;
}

function buildDemoFeedSceneJs(detailButtonText) {
  return `// Feed 场景（仅独立单击，无拖拽/长按/弹窗，按安全区居中排布）
import { CONFIG, drawBackdrop, drawRoundedBox, drawStarDisc } from "../shared/game-core.js";

const TAP_SLOP = 22;
const TAP_TIME = 750;
const ENTRY_MIN_WIDTH = 120;
const CTA_LABEL = ${JSON.stringify(detailButtonText)};

export function createScene() {
  let app = null;
  let assets = null;
  let press = null;
  let pulse = 0;
  let cachedBox = null;
  let cached = null;

  function metrics() {
    const box = app.box;
    const safe = app.safe || box;
    if (cachedBox === box && cached) return cached;
    const safeW = safe.right - safe.left;
    const safeH = safe.bottom - safe.top;
    const cx = (safe.left + safe.right) / 2;
    const titleY = safe.top + safeH * 0.09;
    const subY = safe.top + safeH * 0.17;
    const headerBand = app.centeredBand(safe.top, subY + 40);
    const entry = app.selfDrawnDetail ? (() => {
      const e = app.placeCenteredHitbox({
        width: Math.min(340, safeW - 24),
        height: 88,
        preferredY: safe.bottom - 44 - 36,
        hardMinWidth: ENTRY_MIN_WIDTH,
        minHeight: 88,
        bottomGap: 36
      });
      return { left: e.x, top: e.y, width: e.width, height: e.height };
    })() : null;
    const playBottomGap = entry ? Math.max(24, safe.bottom - entry.top + 16) : 28;
    const hit = app.placeCenteredHitbox({
      width: 180,
      height: 180,
      preferredY: app.H * 0.52,
      hardMinWidth: 120,
      minHeight: 120,
      bottomGap: playBottomGap
    });
    const r = Math.max(52, Math.min(72, Math.min(hit.width, hit.height) * 0.42));
    cachedBox = box;
    cached = { box, headerBand, titleY, subY, cx, target: { x: hit.cx, y: hit.cy, r }, entry };
    return cached;
  }

  function inCircle(p, c) { return Math.hypot(p.x - c.x, p.y - c.y) <= c.r + 16; }
  function inRect(p, r) { return r && p.x >= r.left && p.x <= r.left + r.width && p.y >= r.top && p.y <= r.top + r.height; }

  return {
    mount(hostApp) {
      app = hostApp;
      assets = app.createAssets();
      press = null;
      pulse = 0;
      cachedBox = null;
      cached = null;
    },
    unmount() {
      assets?.dispose();
      assets = null;
      press = null;
      pulse = 0;
      cachedBox = null;
      cached = null;
      app = null;
    },
    onLayout(sizeChanged) {
      if (sizeChanged) press = null;
      cachedBox = null;
      cached = null;
    },
    cancelPress() { press = null; },
    update(dt) {
      if (pulse > 0) pulse = Math.max(0, pulse - dt * 4);
      return pulse > 0;
    },
    onPointer(type, p, e) {
      if (!app) return;
      if (type === "pointerdown") {
        if (app.box && (!press || e.timeStamp - press.time > TAP_TIME)) {
          const m = metrics();
          const hit = inRect(p, m.entry) ? "entry" : inCircle(p, m.target) ? "target" : null;
          if (hit) {
            press = { id: e.pointerId, x: e.clientX, y: e.clientY, time: e.timeStamp, moved: false, hit, target: m.target, entry: m.entry };
            app.invalidate();
          }
        }
        return;
      }
      if (!press || e.pointerId !== press.id) return;
      if (!press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) > TAP_SLOP) {
        press.moved = true;
        app.invalidate();
      }
      let action;
      if (type === "pointerup" && !press.moved && e.timeStamp - press.time <= TAP_TIME) {
        if (press.hit === "entry" && inRect(p, press.entry)) action = "enter-detail";
        if (press.hit === "target" && inCircle(p, press.target)) {
          app.store.addScore(1);
          pulse = 1;
          app.vibrate();
        }
      }
      if (type === "pointerup" || type === "pointercancel") {
        press = null;
        app.invalidate();
      }
      return action;
    },
    render(ctx = app?.ctx) {
      if (!app) return;
      drawBackdrop(ctx, app.canvas.width, app.canvas.height);
      if (!app.box) return;
      const m = metrics();
      app.applyDesignTransform(ctx);
      ctx.fillStyle = "#f8fafc";
      app.drawFittedText(CONFIG.title, m.headerBand.cx, m.titleY, m.headerBand.width - 24, 72, {
        fontSize: 46, minFontSize: 28, fontWeight: "bold", fontFamily: app.font
      });
      ctx.fillStyle = "#94a3b8";
      const hudText = "得分 " + app.store.score + "  ·  最高 " + app.store.best + "  ·  " + CONFIG.roundSeconds + "秒挑战";
      app.drawFittedText(hudText, m.headerBand.cx, m.subY, m.headerBand.width - 24, 48, {
        fontSize: 28, minFontSize: 20, fontWeight: "600", fontFamily: app.font
      });

      const activePress = press && !press.moved && press.hit === "target";
      drawStarDisc(ctx, m.target.x, m.target.y, m.target.r, activePress ? 0.5 : pulse, app.font);

      ctx.fillStyle = "#cbd5e1";
      app.drawFittedText("点一下星星立即计分", m.headerBand.cx, m.target.y + m.target.r + 48, m.headerBand.width - 32, 44, {
        fontSize: 26, minFontSize: 18, fontFamily: app.font
      });

      if (m.entry) {
        const down = press && !press.moved && press.hit === "entry";
        drawRoundedBox(ctx, m.entry.left, m.entry.top, m.entry.width, m.entry.height, 44);
        ctx.fillStyle = down ? "#0284c7" : "#38bdf8";
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = "#bae6fd";
        ctx.stroke();
        ctx.fillStyle = "#082f49";
        app.drawFittedText(CTA_LABEL, m.entry.left + m.entry.width / 2, m.entry.top + m.entry.height / 2, m.entry.width - 32, m.entry.height - 16, {
          fontSize: 30, minFontSize: 20, fontWeight: "bold", fontFamily: app.font
        });
      }
    }
  };
}
`;
}

function buildDemoDetailSceneJs() {
  return `// 详情页场景（完整 roundSeconds 计时回合、继承 Feed 分数、支持详情独立冷启动与画布内重开）
import {
  CONFIG, createStarState, drawBackdrop, drawRoundedBox, drawStarDisc,
  resetRound, starPointInArena, stepTimer, tryHitStar
} from "../shared/game-core.js";

export function createScene() {
  let app = null;
  let assets = null;
  let state = null;
  let arena = { x: 0, y: 0, w: 1, h: 1 };
  let restartBtn = null;
  let dragId = null;

  function layout() {
    const box = app.box;
    const safe = app.safe || box;
    if (!box) return;
    const header = Math.min(164, (box.bottom - box.top) * 0.18);
    const footer = 112;
    arena = {
      x: box.left,
      y: box.top + header,
      w: Math.max(160, box.right - box.left),
      h: Math.max(220, box.bottom - box.top - header - footer)
    };
    const btn = app.placeCenteredHitbox({
      width: Math.min(280, (safe.right - safe.left) - 24),
      height: 88,
      preferredY: safe.bottom - 52,
      hardMinWidth: 140,
      minHeight: 88,
      bottomGap: 16
    });
    restartBtn = { left: btn.x, top: btn.y, width: btn.width, height: btn.height };
  }

  function inRect(p, r) { return r && p.x >= r.left && p.x <= r.left + r.width && p.y >= r.top && p.y <= r.top + r.height; }
  function inArena(p) { return p.x >= arena.x && p.x <= arena.x + arena.w && p.y >= arena.y && p.y <= arena.y + arena.h; }

  return {
    mount(hostApp) {
      app = hostApp;
      assets = app.createAssets();
      dragId = null;
      // 继承 Feed 当前分数；若从详情页冷启动则从 0 分开局。
      state = createStarState(app.store.score);
      layout();
    },
    unmount() {
      dragId = null;
      assets?.dispose();
      assets = null;
      app = null;
    },
    onLayout() {
      dragId = null;
      layout();
    },
    cancelPress() { dragId = null; },
    update(dt) {
      if (!state) return false;
      return stepTimer(state, dt);
    },
    onPointer(type, p, e) {
      if (!app || !app.box || !state) return;
      if (type === "pointerdown") {
        if (inRect(p, restartBtn)) {
          resetRound(state);
          app.store.score = 0;
          app.invalidate();
          return;
        }
        if (state.playing && inArena(p)) {
          dragId = e.pointerId;
          if (tryHitStar(state, p, arena, score => {
            app.store.score = score;
            app.store.recordBest(score);
          })) {
            app.vibrate();
            app.invalidate();
          }
        }
        return;
      }
      if (e.pointerId !== dragId) return;
      if (type === "pointermove" && state.playing && inArena(p)) {
        if (tryHitStar(state, p, arena, score => {
          app.store.score = score;
          app.store.recordBest(score);
        })) {
          app.vibrate();
          app.invalidate();
        }
      } else if (type === "pointerup" || type === "pointercancel") {
        dragId = null;
      }
    },
    render(ctx = app?.ctx) {
      if (!app) return;
      drawBackdrop(ctx, app.canvas.width, app.canvas.height);
      if (!app.box || !state) return;
      app.applyDesignTransform(ctx);
      const safe = app.safe || app.box;
      const band = app.centeredBand(safe.top, arena.y);
      ctx.fillStyle = "#f8fafc";
      app.drawFittedText(CONFIG.title, band.cx, safe.top + 36, band.width - 24, 56, {
        fontSize: 38, minFontSize: 24, fontWeight: "bold", fontFamily: app.font
      });
      ctx.fillStyle = "#38bdf8";
      const hud = "得分 " + state.score + "  ·  剩余 " + state.timeLeft + "s  ·  最高 " + app.store.best;
      app.drawFittedText(hud, band.cx, safe.top + 96, band.width - 24, 44, {
        fontSize: 28, minFontSize: 20, fontWeight: "600", fontFamily: app.font
      });

      drawRoundedBox(ctx, arena.x, arena.y, arena.w, arena.h, 24);
      ctx.fillStyle = "rgba(255, 255, 255, 0.05)";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
      ctx.stroke();

      if (state.playing) {
        const star = starPointInArena(state, arena);
        drawStarDisc(ctx, star.x, star.y, star.r, state.pulse, app.font);
      } else {
        ctx.fillStyle = "#f8fafc";
        app.drawFittedText("本局得分：" + state.score, arena.x + arena.w / 2, arena.y + arena.h * 0.45, arena.w - 32, 60, {
          fontSize: 42, minFontSize: 26, fontWeight: "bold", fontFamily: app.font
        });
        ctx.fillStyle = "#94a3b8";
        app.drawFittedText("点击下方按钮再来一局", arena.x + arena.w / 2, arena.y + arena.h * 0.58, arena.w - 32, 44, {
          fontSize: 26, minFontSize: 18, fontFamily: app.font
        });
      }

      if (restartBtn) {
        drawRoundedBox(ctx, restartBtn.left, restartBtn.top, restartBtn.width, restartBtn.height, 44);
        ctx.fillStyle = "#38bdf8";
        ctx.fill();
        ctx.fillStyle = "#082f49";
        app.drawFittedText("重新开始", restartBtn.left + restartBtn.width / 2, restartBtn.top + restartBtn.height / 2, restartBtn.width - 28, restartBtn.height - 16, {
          fontSize: 28, minFontSize: 20, fontWeight: "bold", fontFamily: app.font
        });
      }
    }
  };
}
`;
}

function buildModuleAdapterScenes(gameModule, detailButtonText) {
  const importPath = `../${gameModule.replace(/^\.\//, "")}`;
  const bridge = `// 通用 Canvas 2D 模块桥接（由 EasyGame V3.2 抖音小站适配器生成）
import { createGame } from ${JSON.stringify(importPath)};

export function createHostBridge(app, sceneName) {
  return {
    scene: sceneName,
    get width() { return app.W; },
    get height() { return app.H; },
    get box() { return app.box; },
    get safe() { return app.safe; },
    get font() { return app.font; },
    get score() { return app.store.score; },
    get best() { return app.store.best; },
    storage: {
      load() { return app.store.getSaveData(); },
      save(data) { app.store.setSaveData(data); }
    },
    setScore(value) {
      if (Number.isSafeInteger(value) && value >= 0) {
        app.store.score = value;
        app.store.recordBest(value);
      }
    },
    addScore(delta) { app.store.addScore(delta); },
    invalidate() { app.invalidate(); },
    vibrate() { app.vibrate(); },
    centeredBand(top, bottom) { return app.centeredBand(top, bottom); },
    placeCenteredHitbox(spec) { return app.placeCenteredHitbox(spec); },
    drawFittedText(text, x, y, maxW, maxH, opts) { return app.drawFittedText(text, x, y, maxW, maxH, opts); }
  };
}

function cloneJson(value) {
  return value === null || value === undefined ? null : JSON.parse(JSON.stringify(value));
}

export function mountModule(app, sceneName) {
  const host = createHostBridge(app, sceneName);
  const instance = createGame(host);
  if (app.store.sharedState && typeof instance.setState === "function") {
    try { instance.setState(cloneJson(app.store.sharedState)); } catch { /* Cold start fallback */ }
  }
  return instance;
}

export function saveModuleState(app, instance) {
  if (!instance || typeof instance.getState !== "function") return;
  try { app.store.sharedState = cloneJson(instance.getState()); } catch { /* ignore non-cloneable */ }
}

export function drawRoundedBox(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}
`;

  const feed = `// Feed 场景（桥接用户 Canvas 2D 模块，仅派发独立单击）
import { drawRoundedBox, mountModule, saveModuleState } from "../shared/game-core.js";

const TAP_SLOP = 22;
const TAP_TIME = 750;
const CTA_LABEL = ${JSON.stringify(detailButtonText)};

export function createScene() {
  let app = null;
  let assets = null;
  let game = null;
  let press = null;
  let entry = null;

  function computeEntry() {
    if (!app?.selfDrawnDetail || !app.box) { entry = null; return; }
    const safe = app.safe || app.box;
    const e = app.placeCenteredHitbox({
      width: Math.min(340, (safe.right - safe.left) - 24),
      height: 88,
      preferredY: safe.bottom - 44 - 36,
      hardMinWidth: 120,
      minHeight: 88,
      bottomGap: 36
    });
    entry = { left: e.x, top: e.y, width: e.width, height: e.height };
  }

  function inRect(p, r) { return r && p.x >= r.left && p.x <= r.left + r.width && p.y >= r.top && p.y <= r.top + r.height; }

  return {
    mount(hostApp) {
      app = hostApp;
      assets = app.createAssets();
      press = null;
      computeEntry();
      game = mountModule(app, "feed");
    },
    unmount() {
      saveModuleState(app, game);
      game?.dispose?.();
      game = null;
      assets?.dispose();
      assets = null;
      press = null;
      app = null;
    },
    onLayout(sizeChanged) {
      if (sizeChanged) press = null;
      computeEntry();
      game?.onLayout?.(app.box);
    },
    cancelPress() { press = null; },
    update(dt) { return game?.update ? game.update(dt) : false; },
    onPointer(type, p, e) {
      if (!app || !app.box) return;
      if (type === "pointerdown") {
        if (!press || e.timeStamp - press.time > TAP_TIME) {
          const hit = inRect(p, entry) ? "entry" : "play";
          press = { id: e.pointerId, x: e.clientX, y: e.clientY, time: e.timeStamp, moved: false, hit, entry };
          app.invalidate();
        }
        return;
      }
      if (!press || e.pointerId !== press.id) return;
      if (!press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) > TAP_SLOP) press.moved = true;
      let action;
      if (type === "pointerup" && !press.moved && e.timeStamp - press.time <= TAP_TIME) {
        if (press.hit === "entry" && inRect(p, press.entry)) action = "enter-detail";
        else if (press.hit === "play") game?.onTap?.(p) ?? game?.onPointer?.("tap", p, e);
      }
      if (type === "pointerup" || type === "pointercancel") {
        press = null;
        app.invalidate();
      }
      return action;
    },
    render(ctx = app?.ctx) {
      if (!app) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, app.canvas.width, app.canvas.height);
      if (!app.box) return;
      app.applyDesignTransform(ctx);
      game?.render?.(ctx, app.box);
      if (entry) {
        drawRoundedBox(ctx, entry.left, entry.top, entry.width, entry.height, 44);
        ctx.fillStyle = "#38bdf8";
        ctx.fill();
        ctx.fillStyle = "#082f49";
        app.drawFittedText(CTA_LABEL, entry.left + entry.width / 2, entry.top + entry.height / 2, entry.width - 32, entry.height - 16, {
          fontSize: 30, minFontSize: 20, fontWeight: "bold", fontFamily: app.font
        });
      }
    }
  };
}
`;

  const detail = `// 详情页场景（完整交互，支持安全区内拖动与独立冷启动）
import { mountModule, saveModuleState } from "../shared/game-core.js";

export function createScene() {
  let app = null;
  let assets = null;
  let game = null;

  return {
    mount(hostApp) {
      app = hostApp;
      assets = app.createAssets();
      game = mountModule(app, "detail");
    },
    unmount() {
      saveModuleState(app, game);
      game?.dispose?.();
      game = null;
      assets?.dispose();
      assets = null;
      app = null;
    },
    onLayout() { game?.onLayout?.(app.box); },
    cancelPress() { game?.cancelPress?.(); },
    update(dt) { return game?.update ? game.update(dt) : false; },
    onPointer(type, p, e) {
      if (!app || !app.box || !game) return;
      if (type === "pointerdown" && !app.isPointInteractive(p)) return;
      game.onPointer?.(type, p, e);
      if (type === "pointerup") game.onTap?.(p);
    },
    render(ctx = app?.ctx) {
      if (!app) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(0, 0, app.canvas.width, app.canvas.height);
      if (!app.box) return;
      app.applyDesignTransform(ctx);
      game?.render?.(ctx, app.box);
    }
  };
}
`;
  return { bridge, feed, detail };
}

function buildMainJs({ title, orientation, customDetailEntryButton }) {
  const isLandscape = orientation === "landscape";
  const W = isLandscape ? 1560 : 720;
  const H = isLandscape ? 720 : 1560;
  // container.md §3.2: landscape Feed never imports or calls dy.enterDetail().
  const requestDetailLine = customDetailEntryButton
    ? "const requestDetail = () => dy.enterDetail();"
    : "const requestDetail = null;";
  return `/// <reference path="./.dy/dy.d.ts" />
// 由 EasyGame V3.2 抖音小站 Canvas 2D 适配器生成：单入口管理生命周期、安全区、Ready 与云存档。
import { createAssetScope } from "./asset-scope.js";
import { createCloudProgress } from "./cloud-progress.js";
import { screen as canvas, createLayerCache } from "./layer-cache.js";
import { pointerToCanvasUV } from "./pointer-coordinates.js";
import { centeredBand, drawFittedText, isPointInteractive, placeCenteredHitbox, resolveSafeRegions, safeBox } from "./safe-layout.js";
import { createScene as createFeedScene } from "./scenes/feed.js";

const ready = dy.deferFeedReady();
${requestDetailLine}

const TITLE = ${JSON.stringify(title)};
const W = ${W};
const H = ${H};
const MIN_HIT = 88;
const MAX_CANVAS_PIXELS = 2400000;
const DESIGN_BOUNDS = { left: 0, top: 0, right: W, bottom: H };

const view = { dpr: 0, scale: 1, ox: 0, oy: 0 };

function applyCanvasSize() {
  const area = Math.max(1, window.innerWidth * window.innerHeight);
  const nextDpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(MAX_CANVAS_PIXELS / area));
  const nextW = Math.max(1, Math.round(window.innerWidth * nextDpr));
  const nextH = Math.max(1, Math.round(window.innerHeight * nextDpr));
  if (view.dpr === nextDpr && canvas.width === nextW && canvas.height === nextH) return false;
  view.dpr = nextDpr;
  if (canvas.width !== nextW) canvas.width = nextW;
  if (canvas.height !== nextH) canvas.height = nextH;
  view.scale = Math.min(canvas.width / W, canvas.height / H);
  view.ox = (canvas.width - W * view.scale) / 2;
  view.oy = (canvas.height - H * view.scale) / 2;
  return true;
}

applyCanvasSize();
const ctx = canvas.getContext("2d");
let snapshot = null;
let lastSnapshot = undefined;
let wanted = "feed";
let regions = null;
let box = null;
let font = "sans-serif";

function toDesign(x, y) {
  return { x: (x * view.dpr - view.ox) / view.scale, y: (y * view.dpr - view.oy) / view.scale };
}
function pointerToDesign(e) {
  const point = pointerToCanvasUV(e);
  if (!point) return null;
  return { x: (point.x * canvas.width - view.ox) / view.scale, y: (point.y * canvas.height - view.oy) / view.scale };
}
function designRect(rect) {
  const a = toDesign(rect.left, rect.top);
  const b = toDesign(rect.right, rect.bottom);
  return { left: a.x, top: a.y, right: b.x, bottom: b.y };
}
function viewportDesignRect() {
  return {
    left: -view.ox / view.scale,
    top: -view.oy / view.scale,
    right: (canvas.width - view.ox) / view.scale,
    bottom: (canvas.height - view.oy) / view.scale
  };
}
function safeLayoutOptions() { return { transformRect: designRect, fallbackBounds: DESIGN_BOUNDS }; }
function computeRegions(scene = wanted) { return resolveSafeRegions(viewportDesignRect(), snapshot, scene, safeLayoutOptions()); }
function layoutBox(resolved = regions, scene = wanted) {
  return safeBox(resolved || computeRegions(scene), snapshot, scene, {
    ...safeLayoutOptions(), minWidth: MIN_HIT * 2, minHeight: MIN_HIT * 3
  });
}

function cloneJson(value) {
  return value === null || value === undefined ? null : JSON.parse(JSON.stringify(value));
}
let bestScore = 0;
let savedData = null;
const cloud = createCloudProgress(
  () => (savedData === null ? { best: bestScore } : { best: bestScore, data: savedData }),
  record => {
    if (!record || typeof record !== "object") throw new Error("无效云存档");
    if (record.best !== undefined) {
      if (!Number.isSafeInteger(record.best) || record.best < 0) throw new Error("无效的最高分");
      if (record.best > bestScore) bestScore = record.best;
    }
    if (Object.hasOwn(record, "data") && record.data !== undefined && savedData === null) {
      savedData = record.data;
    }
    scheduleFrame();
  }
);
const store = {
  score: 0,
  sharedState: null,
  get best() { return bestScore; },
  recordBest(score) {
    if (!Number.isSafeInteger(score) || score <= bestScore) return;
    bestScore = score;
    cloud.changed();
  },
  getSaveData() { return cloneJson(savedData); },
  setSaveData(value) {
    savedData = cloneJson(value);
    cloud.changed();
  },
  addScore(delta) {
    this.score += delta;
    this.recordBest(this.score);
  }
};

const vibrateShort = navigator.platform === "web" ? null : dy.vibrateShort;
let lastVibrateAt = 0;

const app = {
  title: TITLE, W, H, canvas, ctx, store,
  selfDrawnDetail: requestDetail !== null,
  createLayerCache,
  createAssets(options) { return createAssetScope({ onChange: scheduleFrame, ...options }); },
  get dpr() { return view.dpr || 1; },
  get font() { return font; },
  get box() { return box; },
  get safe() { return (regions || computeRegions(wanted)).safe; },
  centeredBand(yTop, yBottom) { return centeredBand(yTop, yBottom, regions || computeRegions(wanted)); },
  placeCenteredHitbox(spec) {
    return placeCenteredHitbox({ minHeight: MIN_HIT, ...spec, hardMinWidth: spec.hardMinWidth ?? spec.minWidth ?? MIN_HIT }, regions || computeRegions(wanted));
  },
  drawFittedText,
  isPointInteractive(point, options) {
    return isPointInteractive(point, regions || computeRegions(wanted), snapshot, wanted, options);
  },
  invalidate: scheduleFrame,
  applyDesignTransform(target = ctx) { target.setTransform(view.scale, 0, 0, view.scale, view.ox, view.oy); },
  vibrate() {
    if (typeof vibrateShort !== "function") return;
    const now = performance.now();
    if (now - lastVibrateAt < 70) return;
    lastVibrateAt = now;
    vibrateShort({});
  }
};

function loadDetailModule() { return import("./scenes/detail.js"); }

const loaded = { feed: createFeedScene };
let active = null;
let activeName = "";
let switching = null;
let loadFailed = false;
let readyCalled = false;
let detailPreloaded = false;
let paused = true;
let disposed = false;
let last = 0;
let frameId = null;

function prefetchDetailIfFeed() {
  if (detailPreloaded || paused || activeName !== "feed" || wanted !== "feed") return;
  detailPreloaded = true;
  loadDetailModule().catch(() => { detailPreloaded = false; });
}

function render() {
  if (paused) return;
  if (active) {
    active.render();
  } else {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#0b1120";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  if (wanted !== "detail" || activeName === wanted || !box) return;
  app.applyDesignTransform();
  ctx.fillStyle = "#0b1120";
  ctx.fillRect(box.left, box.bottom - MIN_HIT, box.right - box.left, MIN_HIT);
  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "28px " + font;
  ctx.fillText(loadFailed ? "详情加载失败，点此重试" : "正在加载详情…", (box.left + box.right) / 2, box.bottom - MIN_HIT / 2);
}

function markReady() {
  if (readyCalled || paused || !active || activeName !== wanted || !box) return;
  readyCalled = true;
  ready();
  setTimeout(function () {
    if (disposed) return;
    void cloud.start();
    (window.requestIdleCallback || setTimeout)(prefetchDetailIfFeed);
    loadFont().catch(() => {});
  }, 0);
}

function switchScene(name) {
  const sceneChanged = name !== wanted;
  if (sceneChanged) {
    active?.cancelPress?.();
    loadFailed = false;
    scheduleFrame();
  }
  wanted = name;
  if (sceneChanged || !regions) {
    regions = computeRegions(wanted);
    box = layoutBox(regions, wanted);
  }
  if (switching || name === activeName || loadFailed) return;
  if (loaded[name]) {
    if (active) active.unmount();
    active = loaded[name]();
    activeName = name;
    active.mount(app);
    render();
    markReady();
    scheduleFrame();
    return;
  }
  if (active && activeName !== name) {
    active.unmount();
    active = null;
    activeName = "";
    render();
  }
  switching = loadDetailModule()
    .then(async function (mod) {
      if (disposed) return;
      if (mod.prepareScene) await mod.prepareScene();
      loaded[name] = mod.createScene;
    })
    .catch(function () {
      if (wanted === name) {
        loadFailed = true;
        scheduleFrame();
      }
    })
    .then(function () {
      switching = null;
      if (!disposed) switchScene(wanted);
    });
}

function relayout(sizeChanged) {
  const snapshotChanged = snapshot !== lastSnapshot;
  const nextRegions = computeRegions(wanted);
  const nextBox = layoutBox(nextRegions, wanted);
  const sameBox = nextBox === box || (nextBox && box &&
    nextBox.left === box.left && nextBox.top === box.top &&
    nextBox.right === box.right && nextBox.bottom === box.bottom);
  regions = nextRegions;
  lastSnapshot = snapshot;
  if (!sizeChanged && !snapshotChanged && sameBox) return;
  box = nextBox;
  if (active && typeof active.onLayout === "function") active.onLayout(sizeChanged);
  if (active) {
    render();
    markReady();
  }
}

function resize() {
  const sizeChanged = applyCanvasSize();
  if (!safeAreaSub?.supportsChanges) snapshot = dy.refreshSafeArea();
  relayout(sizeChanged);
}

let enteringDetail = false;
["pointerdown", "pointermove", "pointerup", "pointercancel"].forEach(function (type) {
  canvas.addEventListener(type, function (e) {
    const point = pointerToDesign(e);
    if (paused || !point) return;
    if (loadFailed && wanted === "detail" && box && type === "pointerup" &&
        point.x >= box.left && point.x <= box.right && point.y >= box.bottom - MIN_HIT && point.y <= box.bottom) {
      loadFailed = false;
      switchScene(wanted);
      scheduleFrame();
    } else if (active && activeName === wanted) {
      const action = active.onPointer(type, point, e);
      if (activeName === "feed" && action === "enter-detail" && requestDetail && !enteringDetail) {
        enteringDetail = true;
        requestDetail().catch(() => {}).finally(function () { enteringDetail = false; });
      }
      if (type !== "pointermove") scheduleFrame();
    }
  });
});
window.addEventListener("resize", resize);
let safeAreaSub = null;

function scheduleFrame() {
  if (paused || frameId !== null) return;
  last = performance.now();
  frameId = requestAnimationFrame(frame);
}

function frame(now) {
  frameId = null;
  if (paused) return;
  const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
  last = now;
  const animating = active?.update && active.update(dt) !== false;
  render();
  markReady();
  if (animating && frameId === null) frameId = requestAnimationFrame(frame);
}

async function loadFont() {
  const fontPath = "fonts/NotoSansSC-Subset.ttf";
  let family = typeof dy.loadFont === "function" ? dy.loadFont(fontPath) : null;
  if (!family && typeof FontFace === "function" && document.fonts) {
    const face = await new FontFace("GameFont", "url(" + fontPath + ")").load();
    document.fonts.add(face);
    family = face.family;
  }
  if (family) {
    font = JSON.stringify(family) + ", sans-serif";
    scheduleFrame();
  }
}

if (typeof dy.setPreferredFramesPerSecond === "function") dy.setPreferredFramesPerSecond(60);
safeAreaSub = dy.watchSafeArea(function (next) {
  snapshot = next;
  relayout(applyCanvasSize());
});
window.addEventListener("pagehide", function (event) {
  if (disposed || event?.persisted) return;
  disposed = true;
  setPaused(true);
  dy.offLifecycleChange(handleLifecycle);
  window.removeEventListener("resize", resize);
  safeAreaSub?.unsubscribe();
  active?.unmount();
  active = null;
});
function setPaused(value) {
  paused = value;
  if (paused) {
    active?.cancelPress?.();
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
  }
}
function handleLifecycle(state) {
  setPaused(!state.visible);
  if (paused) return;
  if (state.type === "show") void cloud.start();
  switchScene(state.scene ?? "feed");
  scheduleFrame();
}
dy.onLifecycleChange(handleLifecycle);
`;
}

function buildIndexHtml({ title, orientation }) {
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="openplay-orientation" content="${orientation}">
<title>${esc(title)}</title>
<style>html,body{margin:0;height:100%;background:#0b1120;overflow:hidden;touch-action:none;-webkit-user-select:none;user-select:none}canvas{display:block;width:100%;height:100%}</style>
<script src="douyin-interact-bridge-sdk.js"></script>
</head>
<body>
<canvas id="main-canvas" aria-label="${esc(title)}"></canvas>
<script type="module" src="main.js"></script>
</body>
</html>
`;
}

export function defaultDouyinActions(target, config) {
  if (config?.adapt?.douyin?.actions) return config.adapt.douyin.actions;
  if (target.mode === "standard-product" || target.mode === "standard-project") return null;
  const steps = [
    {
      id: "feed-tap",
      name: "Feed 单击核心互动区",
      scene: "feed",
      canvas_point: { x: 0.5, y: 0.52 },
      gesture: { type: "tap" },
      expect: { region_change: { x: 0.1, y: 0.12, width: 0.8, height: 0.65, min_fraction: 0.002 } }
    }
  ];
  if (target.customDetailEntryButton) {
    steps.push({
      id: "feed-enter-detail",
      name: "点击自绘按钮进入详情页",
      scene: "feed",
      canvas_point: { x: 0.5, y: 0.825 },
      gesture: { type: "tap" },
      expect: { scene: "detail" }
    });
  }
  steps.push(
    {
      id: "detail-tap",
      name: "详情页核心点击互动",
      scene: "detail",
      canvas_point: { x: 0.5, y: 0.52 },
      gesture: { type: "tap" },
      expect: { region_change: { x: 0.1, y: 0.15, width: 0.8, height: 0.7, min_fraction: 0.002 } }
    },
    {
      id: "detail-timer",
      name: "详情页计时与画面持续推进",
      scene: "detail",
      gesture: { type: "wait", duration_ms: 1200 },
      expect: { region_change: { x: 0.1, y: 0.1, width: 0.8, height: 0.75, min_fraction: 0.001 } }
    }
  );
  return { steps };
}

export function transformDouyin({ input, work, target, src, cli }) {
  if (target.blockers.length) {
    const first = target.blockerDetails?.[0];
    fail(target.blockers[0], first?.detail || `抖音小站适配受阻：${target.blockers[0]}`);
  }
  if (target.mode === "standard-product" || target.mode === "standard-project") {
    fs.cpSync(input, work, { recursive: true });
    const entry = target.mode === "standard-product" ? "game.js" : "openplay.json";
    return {
      file: entry,
      bytes: fs.existsSync(path.join(work, entry)) ? fs.statSync(path.join(work, entry)).size : 0,
      mode: target.mode,
      orientation: target.orientation,
      feedOrientation: target.feedOrientation,
      detailEntryMode: target.detailEntryMode
    };
  }
  if (!cli) fail("NEEDS_DOUYIN_CLI", "未检测到 douyin-interact-bridge-cli，无法生成并校验抖音小站工程");

  const tplDir = fs.mkdtempSync(path.join(os.tmpdir(), "eg-dy-tpl-"));
  const tplTarget = path.join(tplDir, "tpl");
  try {
    const tplArgs = [
      "template", tplTarget,
      "--engine", "canvas",
      "--detail-entry", target.customDetailEntryButton ? "self-drawn" : "host",
      "--name", src.profile.title || "EasyGame",
      "--json"
    ];
    const tplRes = runDouyinCli(cli, tplArgs, { timeoutMs: 60_000 });
    if (tplRes.exitCode !== 0 || tplRes.json?.ok === false) {
      fail("DOUYIN_TEMPLATE_FAILED", tplRes.json?.error || tplRes.stderr.trim() || "抖音小站模板生成失败");
    }

    fs.mkdirSync(work, { recursive: true });
    if (target.mode === "canvas2d-module") {
      // Preserve source assets and modules; generated shell overwrites entry files only.
      fs.cpSync(input, work, { recursive: true });
    }
    for (const rel of TEMPLATE_SUPPORT_FILES) {
      const from = path.join(tplTarget, rel);
      if (!fs.existsSync(from)) continue;
      const to = inside(work, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }

    const openplay = {
      detailEntry: "scenes/detail.js",
      orientation: target.orientation,
      feedOrientation: target.feedOrientation,
      customDetailEntryButton: target.customDetailEntryButton
    };
    write(path.join(work, "openplay.json"), openplay);
    fs.writeFileSync(path.join(work, "index.html"), buildIndexHtml({ title: src.profile.title, orientation: target.orientation }));
    fs.writeFileSync(path.join(work, "main.js"), buildMainJs({
      title: src.profile.title,
      orientation: target.orientation,
      customDetailEntryButton: target.customDetailEntryButton
    }));
    fs.mkdirSync(path.join(work, "shared"), { recursive: true });
    fs.mkdirSync(path.join(work, "scenes"), { recursive: true });

    if (target.mode === "canvas2d-demo") {
      fs.writeFileSync(path.join(work, "shared/game-core.js"), buildDemoCoreJs(src.profile.title, target.roundSeconds));
      fs.writeFileSync(path.join(work, "scenes/feed.js"), buildDemoFeedSceneJs(target.detailButtonText));
      fs.writeFileSync(path.join(work, "scenes/detail.js"), buildDemoDetailSceneJs());
    } else if (target.mode === "canvas2d-module") {
      const { bridge, feed, detail } = buildModuleAdapterScenes(target.gameModule, target.detailButtonText);
      fs.writeFileSync(path.join(work, "shared/game-core.js"), bridge);
      fs.writeFileSync(path.join(work, "scenes/feed.js"), feed);
      fs.writeFileSync(path.join(work, "scenes/detail.js"), detail);
    }
  } finally {
    fs.rmSync(tplDir, { recursive: true, force: true });
  }

  return {
    file: "openplay.json",
    bytes: fs.statSync(path.join(work, "openplay.json")).size,
    mode: target.mode,
    orientation: target.orientation,
    feedOrientation: target.feedOrientation,
    detailEntryMode: target.detailEntryMode,
    scenes: ["scenes/feed.js", "scenes/detail.js"],
    ...(target.roundSeconds ? { roundSeconds: target.roundSeconds } : {}),
    ...(target.gameModule ? { gameModule: target.gameModule } : {})
  };
}

export function unpackDouyinZip(zipPath, destDir, expectedSha = null) {
  extractZipSafe(fs.readFileSync(zipPath), destDir);
  const tree = inventory(destDir);
  if (expectedSha && tree.sha !== expectedSha) fail("ZIP_MISMATCH", "解压后抖音小站包文件清单不匹配");
  return tree;
}

export function checkDouyinPackageStructure(payloadDir) {
  const required = ["game.js", "game.json", "project.config.json"];
  const missing = required.filter(f => !fs.existsSync(path.join(payloadDir, f)));
  if (missing.length) fail("DOUYIN_PACKAGE_INVALID", `抖音小站包缺少必需文件：${missing.join(", ")}`);
  return { required, present: required };
}

function summarizeCheck(json) {
  const errors = Array.isArray(json?.errors) ? json.errors : [];
  const warnings = Array.isArray(json?.warnings) ? json.warnings : [];
  return {
    ok: json?.ok === true,
    engine: json?.engine,
    orientation: json?.orientation,
    errors: errors.map(e => ({ rule: e.rule, file: e.file, line: e.line, message: e.message })),
    warnings: warnings.map(w => ({ rule: w.rule, file: w.file, line: w.line, message: w.message })),
    apiCompatibility: json?.api_compatibility?.status,
    canvas2dSummary: json?.canvas2d?.summary,
    deviceValidation: json?.device_validation || "not_verified"
  };
}

function summarizePreview(json) {
  const st = json?.selftest || {};
  const dprChecks = Array.isArray(st.dpr_visual_checks) ? st.dpr_visual_checks : [];
  const mismatch = dprChecks.some(c => c.dpr_layout_mismatch === true);
  return {
    ok: json?.ok === true,
    cliVersion: st.cli_version,
    browser: st.environment?.browser,
    deviceValidation: st.environment?.device_validation || "not_verified",
    startup: st.startup,
    stability: st.stability,
    actions: st.actions,
    roundTrip: st.round_trip,
    dprLayoutMismatch: mismatch,
    dprChecks,
    visuals: st.visuals || [],
    evidence: st.evidence || [],
    reportErrors: Array.isArray(json?.report?.errors) ? json.report.errors : []
  };
}

export function verifyDouyinZip({ zipPath, evidenceDir, actions, cli, checkCancel }) {
  if (!cli) fail("NEEDS_DOUYIN_CLI", "未检测到 douyin-interact-bridge-cli，无法校验抖音小站互动内容包");
  fs.mkdirSync(evidenceDir, { recursive: true });
  const versionInfo = douyinCliVersion(cli);

  checkCancel?.();
  const checkRes = runDouyinCli(cli, ["check", zipPath, "--json"]);
  write(path.join(evidenceDir, "douyin-check.json"), checkRes.json || { exitCode: checkRes.exitCode, stdout: checkRes.stdout, stderr: checkRes.stderr });
  const checkSummary = summarizeCheck(checkRes.json);
  if (checkRes.exitCode !== 0 || !checkSummary.ok || checkSummary.errors.length) {
    const first = checkSummary.errors[0];
    fail("DOUYIN_CHECK_FAILED", first ? `[${first.rule}] ${first.file || ""}:${first.line || ""} ${first.message}` : (checkRes.json?.error || checkRes.stderr.trim() || "抖音小站 check 未通过"));
  }
  const blockingWarning = checkSummary.warnings.find(w =>
    w.rule === "perf.canvas2d-shadow-blur-blocked" || /^canvas2d\.offscreen-video-/.test(w.rule || "")
  );
  if (blockingWarning) {
    fail("DOUYIN_CHECK_FAILED", `[${blockingWarning.rule}] ${blockingWarning.message}`);
  }

  let actionsPath = null;
  if (actions) {
    actionsPath = path.join(evidenceDir, "douyin-actions.json");
    write(actionsPath, actions);
  }

  checkCancel?.();
  const feedEvDir = path.join(evidenceDir, "feed");
  fs.mkdirSync(feedEvDir, { recursive: true });
  const feedArgs = [
    "preview", zipPath, "--json", "--no-open", "--port", "0",
    "--selftest-browser", "auto", "--scene", "feed", "--dpr", "both",
    "--evidence", feedEvDir
  ];
  if (actionsPath) feedArgs.push("--actions", actionsPath);
  const feedRes = runDouyinCli(cli, feedArgs, { timeoutMs: 180_000 });
  write(path.join(evidenceDir, "douyin-preview-feed.json"), feedRes.json || { exitCode: feedRes.exitCode, stdout: feedRes.stdout, stderr: feedRes.stderr });
  const feedSummary = summarizePreview(feedRes.json);
  if (feedRes.exitCode !== 0 || !feedSummary.ok || feedSummary.startup !== "passed" ||
      feedSummary.stability !== "passed" || feedSummary.dprLayoutMismatch || feedSummary.reportErrors.length) {
    fail("DOUYIN_PREVIEW_FAILED", feedRes.json?.error || feedRes.json?.selftest?.error ||
      (feedSummary.dprLayoutMismatch ? "DPR 1 与 DPR 2 画面布局不一致" : "抖音小站 Feed 双 DPR 无头自检未通过"));
  }
  if (actionsPath && feedSummary.actions && feedSummary.actions !== "passed") {
    fail("DOUYIN_ACTIONS_FAILED", `抖音小站操作用例未通过（actions=${feedSummary.actions}）`);
  }

  checkCancel?.();
  const detailEvDir = path.join(evidenceDir, "detail");
  fs.mkdirSync(detailEvDir, { recursive: true });
  const detailRes = runDouyinCli(cli, [
    "preview", zipPath, "--json", "--no-open", "--port", "0",
    "--selftest-browser", "auto", "--scene", "detail", "--dpr", "1",
    "--evidence", detailEvDir
  ], { timeoutMs: 120_000 });
  write(path.join(evidenceDir, "douyin-preview-detail.json"), detailRes.json || { exitCode: detailRes.exitCode, stdout: detailRes.stdout, stderr: detailRes.stderr });
  const detailSummary = summarizePreview(detailRes.json);
  if (detailRes.exitCode !== 0 || !detailSummary.ok || detailSummary.startup !== "passed" ||
      detailSummary.stability !== "passed" || detailSummary.reportErrors.length) {
    fail("DOUYIN_DETAIL_FAILED", detailRes.json?.error || detailRes.json?.selftest?.error || "抖音小站详情页冷启动自检未通过");
  }

  const evidence = {
    status: "passed",
    environment: "douyin-cli-simulator",
    cliVersion: feedSummary.cliVersion || versionInfo.version,
    sdkVersion: versionInfo.sdkVersion,
    browser: feedSummary.browser,
    deviceValidation: "not_verified",
    check: checkSummary,
    feed: feedSummary,
    detail: detailSummary,
    reason: "已通过官方 CLI check、双 DPR Feed 自检与详情页冷启动；模拟器和真机尚未完全对齐，真机验证另记"
  };
  write(path.join(evidenceDir, "douyin-evidence.json"), evidence);
  return evidence;
}

export function buildAndValidateDouyin({ input, dest, target, src, notify, checkCancel }) {
  const cli = findDouyinCli();
  if (!cli) fail("NEEDS_DOUYIN_CLI", "未检测到 douyin-interact-bridge-cli，请先安装抖音小站官方 CLI");
  const work = path.join(dest, "work");
  const sealed = path.join(dest, "candidate");
  const evidenceDir = path.join(dest, "evidence");
  fs.mkdirSync(sealed, { recursive: true });

  notify("transforming");
  const change = transformDouyin({ input, work, target, src, cli });
  checkCancel?.();

  notify("building");
  const checkWork = runDouyinCli(cli, ["check", work, "--json"]);
  fs.mkdirSync(evidenceDir, { recursive: true });
  write(path.join(evidenceDir, "douyin-source-check.json"), checkWork.json || { exitCode: checkWork.exitCode, stdout: checkWork.stdout, stderr: checkWork.stderr });
  const sourceCheck = summarizeCheck(checkWork.json);
  if (checkWork.exitCode !== 0 || !sourceCheck.ok || sourceCheck.errors.length) {
    const first = sourceCheck.errors[0];
    fail("DOUYIN_CHECK_FAILED", first ? `[${first.rule}] ${first.file || ""}:${first.line || ""} ${first.message}` : (checkWork.json?.error || checkWork.stderr.trim() || "抖音小站工程 check 未通过"));
  }

  const zipPath = path.join(sealed, "game.zip");
  const packRes = runDouyinCli(cli, ["pack", work, "--out", zipPath, "--json"]);
  write(path.join(evidenceDir, "douyin-pack.json"), packRes.json || { exitCode: packRes.exitCode, stdout: packRes.stdout, stderr: packRes.stderr });
  if (packRes.exitCode !== 0 || packRes.json?.ok === false || !fs.existsSync(zipPath)) {
    fail("DOUYIN_PACK_FAILED", packRes.json?.error || packRes.stderr.trim() || "抖音小站 pack 失败");
  }

  const bytes = fs.readFileSync(zipPath);
  const archiveSha256 = digest(bytes);
  const payload = path.join(sealed, "payload");
  const tree = unpackDouyinZip(zipPath, payload);
  checkDouyinPackageStructure(payload);
  checkCancel?.();

  notify("validating");
  const actions = defaultDouyinActions(target, src.config);
  const result = verifyDouyinZip({ zipPath, evidenceDir, actions, cli, checkCancel });

  return {
    sealed,
    change,
    external: { ok: true, external: [] },
    artifact: { sha256: archiveSha256, zipBytes: bytes.length },
    tree,
    result,
    douyinActions: actions
  };
}

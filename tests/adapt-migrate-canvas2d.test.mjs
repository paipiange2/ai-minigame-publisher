import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { inventory, source } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { sourceScope } from "../.agents/skills/easygame/scripts/adapt/model.mjs";
import {
  collectSafeMigrationSources,
  validateMigratedModuleCode
} from "../.agents/skills/easygame/scripts/adapt/migrate-canvas2d.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeUnstructuredCanvasGame(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "index.html"),
    `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>单文件打砖块</title></head>
<body>
  <div id="hud">Score: <span id="score">0</span></div>
  <canvas id="game" width="750" height="1334"></canvas>
  <button id="restart">重开</button>
  <script>
    const canvas = document.getElementById("game");
    const ctx = canvas.getContext("2d");
    let score = 0;
    document.getElementById("restart").onclick = () => { score = 0; document.getElementById("score").textContent = "0"; };
    canvas.addEventListener("pointerdown", () => { score += 1; document.getElementById("score").textContent = String(score); });
    ctx.fillStyle = "#38bdf8"; ctx.fillRect(0, 0, 750, 1334);
  </script>
</body></html>`,
    "utf8"
  );
}

function makeMultiFileCanvasGame(dir) {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "index.html"),
    `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>多文件星海</title></head>
<body>
  <div id="hud">Score: <span id="score">0</span></div>
  <canvas id="game" width="750" height="1334"></canvas>
  <script type="module" src="./src/app.js"></script>
</body></html>`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "app.js"),
    `import { nextScore } from "./scoring.js";
const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
let score = 0;
canvas.addEventListener("pointerdown", () => { score = nextScore(score); document.getElementById("score").textContent = String(score); });
ctx.fillStyle = "#38bdf8"; ctx.fillRect(0, 0, 750, 1334);
`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "src", "scoring.js"),
    `export function nextScore(n) { return n + 1; }\n`,
    "utf8"
  );
}

function writeMockDouyinCli(dir) {
  const script = path.join(dir, "mock-douyin-cli.mjs");
  const createZipUrl = new URL("../.agents/skills/easygame/scripts/publish.mjs", import.meta.url).href;
  fs.writeFileSync(script, `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createZipFromDir } from ${JSON.stringify(createZipUrl)};

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "version") {
  console.log(JSON.stringify({ ok: true, version: "1.3.4-mock", sdk_version: "3.2.0" }));
  process.exit(0);
}
if (cmd === "template") {
  const targetDir = rest[0];
  fs.mkdirSync(path.join(targetDir, ".dy"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "fonts"), { recursive: true });
  for (const name of ["douyin-interact-bridge-sdk.js", "pointer-coordinates.js", "safe-layout.js",
    "layer-cache.js", "asset-scope.js", "cloud-progress.js", ".dy/dy.d.ts",
    "fonts/NotoSansSC-Subset.ttf", "fonts/OFL-NotoSansSC.txt"]) {
    fs.writeFileSync(path.join(targetDir, name), "// mock " + name + "\\n");
  }
  console.log(JSON.stringify({ ok: true, template: targetDir, engine: "Canvas 2D" }));
  process.exit(0);
}
if (cmd === "check") {
  console.log(JSON.stringify({ ok: true, engine: "Canvas 2D", orientation: "portrait", errors: [], warnings: null,
    api_compatibility: { status: "passed" }, canvas2d: { summary: "0 errors" }, device_validation: "not_verified" }));
  process.exit(0);
}
if (cmd === "pack") {
  const srcDir = rest[0];
  const outIdx = rest.indexOf("--out");
  const outZip = rest[outIdx + 1];
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "mock-dy-pack-"));
  try {
    fs.cpSync(srcDir, stage, { recursive: true });
    fs.writeFileSync(path.join(stage, "game.js"), "// compiled douyin entry\\n");
    fs.writeFileSync(path.join(stage, "game.json"), JSON.stringify({ deviceOrientation: "portrait" }));
    fs.writeFileSync(path.join(stage, "project.config.json"), JSON.stringify({ appid: "mock" }));
    fs.mkdirSync(path.dirname(outZip), { recursive: true });
    const z = createZipFromDir(stage, outZip, { reproducible: true });
    console.log(JSON.stringify({ ok: true, zip: outZip, sha256: z.sha256 }));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  process.exit(0);
}
if (cmd === "preview") {
  const sceneIdx = rest.indexOf("--scene");
  const scene = sceneIdx >= 0 ? rest[sceneIdx + 1] : "feed";
  const evIdx = rest.indexOf("--evidence");
  const evDir = evIdx >= 0 ? rest[evIdx + 1] : null;
  const hasActions = rest.includes("--actions");
  if (evDir) {
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(path.join(evDir, "dpr-1-" + scene + ".png"), "PNG");
  }
  console.log(JSON.stringify({
    ok: true,
    report: { errors: [] },
    selftest: {
      cli_version: "1.3.4-mock",
      environment: { browser: "MockHeadless", device_validation: "not_verified" },
      startup: "passed",
      stability: "passed",
      actions: hasActions ? "passed" : "not_covered",
      round_trip: hasActions ? "passed" : "not_covered",
      dpr_visual_checks: scene === "feed" ? [{ stage: "feed-init", dpr_layout_mismatch: false }] : [],
      evidence: evDir ? [path.join(evDir, "dpr-1-" + scene + ".png")] : []
    }
  }));
  process.exit(0);
}
process.exit(2);
`, "utf8");
  return script;
}

const VALID_MIGRATED_MODULE = `
export function createGame(host) {
  const saved = host.storage.load();
  const state = {
    score: 0,
    best: Math.max(host.best || 0, Number.isSafeInteger(saved?.best) ? saved.best : 0),
    timeLeft: 6,
    roundSeconds: 6,
    elapsed: 0,
    playing: true,
    hits: 0
  };
  let dragId = null;

  function starPos() {
    const spots = [[0.5, 0.5], [0.35, 0.45], [0.65, 0.55]];
    const [nx, ny] = spots[state.hits % spots.length];
    return { x: host.width * nx, y: host.height * ny, r: 54 };
  }
  function restartBox() {
    const btn = host.placeCenteredHitbox({ width: 260, height: 84, preferredY: host.safe.bottom - 52, hardMinWidth: 160, minHeight: 84, bottomGap: 16 });
    return { left: btn.x, top: btn.y, width: btn.width, height: btn.height, cx: btn.cx, cy: btn.cy };
  }
  function tryHit(pt) {
    if (!state.playing) return false;
    const s = starPos();
    if (Math.hypot(pt.x - s.x, pt.y - s.y) > s.r + 24) return false;
    state.score += 1;
    state.hits += 1;
    if (state.score > state.best) state.best = state.score;
    host.setScore(state.score);
    host.storage.save({ best: state.best });
    host.invalidate();
    return true;
  }

  return {
    getState() { return { ...state }; },
    getHitTargets() {
      const s = starPos();
      const b = restartBox();
      return { star: s, restart: { x: b.cx, y: b.cy, width: b.width, height: b.height } };
    },
    update(dt) {
      if (!state.playing) return false;
      state.elapsed += dt;
      const rem = Math.max(0, state.roundSeconds - Math.floor(state.elapsed));
      if (rem !== state.timeLeft) {
        state.timeLeft = rem;
        if (state.timeLeft <= 0) state.playing = false;
        host.invalidate();
      }
      return true;
    },
    onPointer(type, pt, e) {
      const b = restartBox();
      if (type === "pointerdown") {
        if (pt.x >= b.left && pt.x <= b.left + b.width && pt.y >= b.top && pt.y <= b.top + b.height) {
          state.score = 0; state.timeLeft = state.roundSeconds; state.elapsed = 0; state.playing = true; state.hits = 0;
          host.setScore(0); host.invalidate(); return;
        }
        dragId = e?.pointerId ?? 0;
        tryHit(pt);
      } else if (type === "pointermove" && dragId !== null) {
        tryHit(pt);
      } else if (type === "pointerup" || type === "pointercancel") {
        dragId = null;
      }
    },
    render(ctx) {
      const s = starPos();
      const b = restartBox();
      ctx.fillStyle = "#f8fafc";
      host.drawFittedText("得分 " + state.score + " 剩余 " + state.timeLeft + "s", host.width / 2, host.safe.top + 48, 600, 48, { fontSize: 32 });
      if (state.playing) {
        ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2); ctx.fillStyle = "#38bdf8"; ctx.fill();
      } else {
        host.drawFittedText("本局得分：" + state.score, host.width / 2, host.height * 0.45, 500, 56, { fontSize: 36 });
      }
      ctx.fillStyle = "#38bdf8"; ctx.fillRect(b.left, b.top, b.width, b.height);
      ctx.fillStyle = "#082f49"; host.drawFittedText("重新开始", b.cx, b.cy, b.width - 16, b.height - 12, { fontSize: 26 });
    }
  };
}
`;

test("validateMigratedModuleCode rejects DOM, navigation, dynamic import, worker/wasm, eval, fetch, missing export, and syntax errors", () => {
  assert.throws(() => validateMigratedModuleCode(""), err => err.code === "MIGRATE_INVALID_OUTPUT");
  assert.throws(() => validateMigratedModuleCode("export const x = 1;"), err => err.code === "MIGRATE_INVALID_OUTPUT");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { document.getElementById('a'); }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { globalThis.document.body; }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { window.location.href = '/'; }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { el.innerHTML = '<b>x</b>'; }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { localStorage.setItem('k','1'); }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { eval('1'); }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { import('./x.js'); }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { new Worker('a.js'); }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { WebAssembly.compile(buf); }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { fetch('https://x'); }"), err => err.code === "MIGRATE_FORBIDDEN_API");
  assert.throws(() => validateMigratedModuleCode("export function createGame() { const a = ; }"), err => err.code === "MIGRATE_SYNTAX_ERROR");
  assert.equal(validateMigratedModuleCode(VALID_MIGRATED_MODULE), VALID_MIGRATED_MODULE);
});

test("sourceScope(src, 'migrate') discloses relative ES module imports up front and collectSafeMigrationSources never reads unlisted files by default", () => {
  const tmp = makeTempDir("eg-mig-src-");
  try {
    makeMultiFileCanvasGame(tmp);
    const src = source(tmp);
    assert.deepEqual(sourceScope(src, false), ["src/app.js"]);
    assert.deepEqual(sourceScope(src, true), ["src/app.js", "src/scoring.js"]);

    // Default mode strictly obeys consented allowedFiles list (no hidden reads)
    const strictOnly = collectSafeMigrationSources(tmp, ["src/app.js"]);
    assert.deepEqual(strictOnly.map(s => s.file), ["src/app.js"]);

    // Explicit followImports traverses local relative ESM graph
    const expanded = collectSafeMigrationSources(tmp, ["src/app.js"], { followImports: true });
    assert.deepEqual(expanded.map(s => s.file), ["src/app.js", "src/scoring.js"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("aiMode=migrate converts standalone DOM+Canvas 2D game to WeChat createGame(host), retries rejected DOM output, caches verified output with re-verification, preserves source, and verifies frozen ZIP without AI", async () => {
  const tmp = makeTempDir("eg-ai-mig-");
  const proj = path.join(tmp, "game");
  makeUnstructuredCanvasGame(proj);
  const beforeSha = inventory(proj).sha;

  const prevHome = process.env.EASYGAME_ADAPT_HOME;
  const prevCli = process.env.EASYGAME_WECHAT_CLI;
  process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "adapt-home");
  process.env.EASYGAME_WECHAT_CLI = "";

  let callCount = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const userPayload = JSON.parse(body.messages[1].content);
    callCount += 1;

    // Round 1 deliberately emits forbidden document.* API to prove retry & feedback loop works!
    const moduleCode = callCount === 1
      ? "export function createGame(host) { document.getElementById('hud'); return { update(){}, render(){} }; }"
      : VALID_MIGRATED_MODULE;

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      usage: { total_tokens: 420 },
      choices: [{
        message: {
          content: JSON.stringify({
            schemaVersion: 1,
            taskId: userPayload.taskId,
            reason: callCount === 1 ? "first draft" : "removed DOM dependencies",
            moduleCode
          })
        }
      }]
    }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. aiMode=off stays blocked by WECHAT_MANUAL_MIGRATION_REQUIRED
    const offJob = await build(proj, ["wechat-minigame"]);
    assert.equal(offJob.targets[0].outcome, "blocked");
    assert.equal(offJob.targets[0].code, "WECHAT_MANUAL_MIGRATION_REQUIRED");
    assert.equal(callCount, 0);

    // 2. aiMode=migrate without authorized=true fails with AI_CONSENT and never calls model
    const noConsent = await build(proj, ["wechat-minigame"], {
      mode: "migrate",
      authorized: false,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "mock-coder"
    });
    assert.equal(noConsent.status, "failed");
    assert.equal(noConsent.code, "AI_CONSENT");
    assert.equal(callCount, 0);

    // 3. aiMode=migrate + authorized=true retries round 1 rejection and succeeds on round 2!
    const job = await build(proj, ["wechat-minigame"], {
      mode: "migrate",
      authorized: true,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "mock-coder",
      attempts: 3
    });
    assert.equal(inventory(proj).sha, beforeSha, "original source project must remain untouched");
    assert.equal(callCount, 2);
    assert.ok(job.releaseId);

    const target = job.targets[0];
    assert.equal(target.strategy, "ai-migrate");
    assert.equal(target.mode, "canvas2d-module");
    assert.equal(target.outcome, "candidate");
    assert.equal(target.attempts.length, 2);
    assert.equal(target.attempts[0].code, "MIGRATE_FORBIDDEN_API");
    assert.equal(target.attempts[1].code, "PASSED");
    assert.equal(target.checks.browser.status, "passed");
    assert.equal(target.checks.browser.runtime.tapVerified, true);
    assert.equal(target.checks.browser.runtime.dragVerified, true);
    assert.equal(target.checks.browser.runtime.timerVerified, true);
    assert.equal(target.checks.browser.runtime.savePersisted, true);

    // 4. Second run with identical source reuses verified migration cache (0 LLM calls) and still re-runs WeChat VM check
    const cachedJob = await build(proj, ["wechat-minigame"], {
      mode: "migrate",
      authorized: true,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "mock-coder",
      attempts: 3
    });
    assert.equal(callCount, 2, "verified migration cache hit must consume zero LLM calls");
    assert.equal(cachedJob.targets[0].outcome, "candidate");
    assert.equal(cachedJob.targets[0].attempts[0].cached, true);
    assert.equal(cachedJob.targets[0].attempts[0].code, "PASSED");
    assert.equal(cachedJob.targets[0].checks.browser.status, "passed");

    // 5. Frozen verifyRelease replays the sealed ZIP with ZERO additional model calls
    const verified = await verifyRelease(job.releaseId, ["wechat-minigame"]);
    assert.equal(callCount, 2, "verifyRelease must never invoke AI");
    assert.equal(verified.targets[0].outcome, "candidate");
    assert.equal(verified.targets[0].archiveSha256, target.archiveSha256);
    assert.equal(verified.targets[0].checks.browser.status, "passed");
  } finally {
    if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME = prevHome;
    if (prevCli === undefined) delete process.env.EASYGAME_WECHAT_CLI;
    else process.env.EASYGAME_WECHAT_CLI = prevCli;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("aiMode=migrate converts multi-file DOM+Canvas 2D game for douyin-xiaozhan via mock official CLI and verifies frozen ZIP without AI", async () => {
  const tmp = makeTempDir("eg-ai-mig-dy-");
  const proj = path.join(tmp, "game");
  makeMultiFileCanvasGame(proj);
  const beforeSha = inventory(proj).sha;
  const mockCli = writeMockDouyinCli(tmp);

  const prevHome = process.env.EASYGAME_ADAPT_HOME;
  const prevCli = process.env.EASYGAME_DOUYIN_CLI;
  process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "adapt-home");
  process.env.EASYGAME_DOUYIN_CLI = mockCli;

  let callCount = 0;
  let seenFiles = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const userPayload = JSON.parse(body.messages[1].content);
    callCount += 1;
    seenFiles = (userPayload.files || []).map(f => f.file);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      usage: { total_tokens: 510 },
      choices: [{
        message: {
          content: JSON.stringify({
            schemaVersion: 1,
            taskId: userPayload.taskId,
            reason: "migrated multi-file Canvas 2D game to createGame(host)",
            moduleCode: VALID_MIGRATED_MODULE
          })
        }
      }]
    }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const job = await build(proj, ["douyin-xiaozhan"], {
      mode: "migrate",
      authorized: true,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "mock-coder",
      attempts: 2
    });
    assert.equal(inventory(proj).sha, beforeSha, "source project must remain untouched");
    assert.equal(callCount, 1);
    assert.deepEqual(seenFiles, ["src/app.js", "src/scoring.js"]);
    assert.ok(job.releaseId);

    const target = job.targets[0];
    assert.equal(target.strategy, "ai-migrate");
    assert.equal(target.outcome, "candidate");
    assert.equal(target.checks.browser.status, "passed");

    const verified = await verifyRelease(job.releaseId, ["douyin-xiaozhan"]);
    assert.equal(callCount, 1, "verifyRelease must never invoke AI");
    assert.equal(verified.targets[0].outcome, "candidate");
    assert.equal(verified.targets[0].archiveSha256, target.archiveSha256);
  } finally {
    if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME = prevHome;
    if (prevCli === undefined) delete process.env.EASYGAME_DOUYIN_CLI;
    else process.env.EASYGAME_DOUYIN_CLI = prevCli;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

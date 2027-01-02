import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultIds, ids, plan } from "../.agents/skills/easygame/scripts/adapt/plan.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { inventory, record } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { updateCanvasRules } from "../.agents/skills/easygame/scripts/canvas-targets.mjs";
import {
  WECHAT_ADAPTER_VERSION,
  convertEsmToCommonJs,
  scanWechatResidualDom
} from "../.agents/skills/easygame/scripts/adapt/wechat.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const DEMO = path.join(REPO, "examples", "demo-h5");
const WECHAT_FIXTURE = path.join(REPO, "tests", "fixtures", "wechat-canvas2d");
const DOUYIN_FIXTURE = path.join(REPO, "tests", "fixtures", "douyin-canvas2d");

function withTempHome(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-wx-test-"));
  const prevHome = process.env.EASYGAME_ADAPT_HOME;
  const prevCli = process.env.EASYGAME_WECHAT_CLI;
  process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "adapt-home");
  process.env.EASYGAME_WECHAT_CLI = "";
  return Promise.resolve()
    .then(() => fn(tmp))
    .finally(() => {
      if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
      else process.env.EASYGAME_ADAPT_HOME = prevHome;
      if (prevCli === undefined) delete process.env.EASYGAME_WECHAT_CLI;
      else process.env.EASYGAME_WECHAT_CLI = prevCli;
      fs.rmSync(tmp, { recursive: true, force: true });
    });
}

function makeMockWechatCli(dir, { fail = false, name = "mock-wx-cli.mjs" } = {}) {
  const script = path.join(dir, name);
  fs.writeFileSync(script, `
import fs from "node:fs";
const args = process.argv.slice(2);
const infoIdx = args.indexOf("--info-output");
const qrIdx = args.indexOf("--qr-output");
const projIdx = args.indexOf("--project");
if (${fail ? "true" : "false"}) {
  console.error("Mock DevTools compile failed: invalid syntax");
  process.exit(2);
}
if (projIdx >= 0 && !fs.existsSync(args[projIdx + 1])) {
  console.error("Missing project dir");
  process.exit(1);
}
if (infoIdx >= 0 && args[infoIdx + 1]) {
  fs.writeFileSync(args[infoIdx + 1], JSON.stringify({ totalSize: 12345, compileOk: true }), "utf8");
}
if (qrIdx >= 0 && args[qrIdx + 1]) {
  fs.writeFileSync(args[qrIdx + 1], "MOCK_QR_BASE64", "utf8");
}
console.log(JSON.stringify({ ok: true, mode: "mock-devtools" }));
`, "utf8");
  return script;
}

test("wechat-minigame is registered as opt-in dedicated target without altering defaultIds", () => {
  assert.equal(defaultIds.length, 6);
  assert.equal(defaultIds.includes("wechat-minigame"), false);
  assert.equal(ids.includes("wechat-minigame"), true);
});

test("wechat intake blocks pure DOM, WebGL, unstructured DOM+Canvas, bad module, and ambiguous host", () => withTempHome((tmp) => {
  const domDir = path.join(tmp, "pure-dom");
  fs.mkdirSync(domDir, { recursive: true });
  fs.writeFileSync(path.join(domDir, "index.html"), "<!doctype html><html><body><div>No Canvas</div></body></html>");
  const pDom = plan(domDir, ["wechat-minigame"]).report.targets[0];
  assert.equal(pDom.readiness, "blocked");
  assert.ok(pDom.blockers.includes("WECHAT_CANVAS_REQUIRED"));

  const glDir = path.join(tmp, "webgl");
  fs.mkdirSync(glDir, { recursive: true });
  fs.writeFileSync(path.join(glDir, "index.html"), '<!doctype html><html><body><canvas></canvas><script>canvas.getContext("webgl2");</script></body></html>');
  const pGl = plan(glDir, ["wechat-minigame"]).report.targets[0];
  assert.equal(pGl.readiness, "blocked");
  assert.ok(pGl.blockers.includes("WECHAT_WEBGL_UNSUPPORTED"));

  const mixedDir = path.join(tmp, "mixed");
  fs.mkdirSync(mixedDir, { recursive: true });
  fs.writeFileSync(path.join(mixedDir, "index.html"), '<!doctype html><html><body><canvas></canvas><button id="go">Go</button><script>document.getElementById("go").onclick=()=>{};</script></body></html>');
  const pMixed = plan(mixedDir, ["wechat-minigame"]).report.targets[0];
  assert.equal(pMixed.readiness, "blocked");
  assert.ok(pMixed.blockers.includes("WECHAT_MANUAL_MIGRATION_REQUIRED"));

  const badModDir = path.join(tmp, "bad-mod");
  fs.mkdirSync(badModDir, { recursive: true });
  fs.writeFileSync(path.join(badModDir, "index.html"), "<!doctype html><html><body><canvas></canvas></body></html>");
  fs.writeFileSync(path.join(badModDir, "publish.config.json"), JSON.stringify({ adapt: { wechat: { gameModule: "../escape.js" } } }));
  const pBad = plan(badModDir, ["wechat-minigame"]).report.targets[0];
  assert.equal(pBad.readiness, "blocked");
  assert.ok(pBad.blockers.includes("WECHAT_INVALID_GAME_MODULE"));

  const ambigDir = path.join(tmp, "ambig");
  fs.mkdirSync(ambigDir, { recursive: true });
  fs.writeFileSync(path.join(ambigDir, "game.js"), "wx.createCanvas(); dy.deferFeedReady();");
  fs.writeFileSync(path.join(ambigDir, "game.json"), JSON.stringify({ deviceOrientation: "portrait" }));
  fs.writeFileSync(path.join(ambigDir, "project.config.json"), JSON.stringify({ compileType: "game" }));
  const pAmbigWx = plan(ambigDir, ["wechat-minigame"]).report.targets[0];
  const pAmbigDy = plan(ambigDir, ["douyin-xiaozhan"]).report.targets[0];
  assert.ok(pAmbigWx.blockers.includes("AMBIGUOUS_HOST"));
  assert.ok(pAmbigDy.blockers.includes("AMBIGUOUS_HOST"));

  const stdDyDir = path.join(tmp, "std-dy");
  fs.mkdirSync(stdDyDir, { recursive: true });
  fs.writeFileSync(path.join(stdDyDir, "game.js"), "console.log('dy');");
  fs.writeFileSync(path.join(stdDyDir, "game.json"), "{}");
  fs.writeFileSync(path.join(stdDyDir, "project.config.json"), "{}");
  const pStdDyOnWx = plan(stdDyDir, ["wechat-minigame"]).report.targets[0];
  assert.ok(pStdDyOnWx.blockers.includes("WECHAT_DOUYIN_PROJECT_UNSUPPORTED"));
}));

test("demo-h5 (roundSeconds=23) migrates faithfully to wechat-minigame, passes runtime sim & frozen verifyRelease", () => withTempHome(async (tmp) => {
  const proj = path.join(tmp, "demo-copy");
  fs.cpSync(DEMO, proj, { recursive: true });
  const htmlPath = path.join(proj, "index.html");
  fs.writeFileSync(htmlPath, updateCanvasRules(fs.readFileSync(htmlPath, "utf8"), 23), "utf8");
  const beforeSha = inventory(proj).sha;

  const job = await build(proj, ["wechat-minigame"]);
  assert.equal(inventory(proj).sha, beforeSha, "source project must remain untouched");
  assert.equal(job.status, "partial");
  assert.ok(job.releaseId);

  const target = job.targets[0];
  assert.equal(target.platformId, "wechat-minigame");
  assert.equal(target.adapterVersion, WECHAT_ADAPTER_VERSION);
  assert.equal(target.mode, "canvas2d-demo");
  assert.equal(target.roundSeconds, 23);
  assert.equal(target.outcome, "candidate");
  assert.equal(target.checks.official, "not_run");
  assert.equal(target.checks.browser.status, "passed");
  assert.equal(target.checks.browser.deviceValidation, "not_verified");
  assert.equal(target.checks.browser.residualDomCount, 0);

  const rt = target.checks.browser.runtime;
  assert.equal(rt.booted, true);
  assert.equal(rt.tapVerified, true);
  assert.equal(rt.dragVerified, true);
  assert.equal(rt.timerVerified, true);
  assert.equal(rt.lifecycleVerified, true);
  assert.equal(rt.restartVerified, true);
  assert.equal(rt.savePersisted, true);
  assert.equal(rt.duplicateTimers, false);
  assert.equal(rt.roundSeconds, 23);

  const payloadDir = path.join(record("releases", job.releaseId), "wechat-minigame", "payload");
  assert.equal(fs.existsSync(path.join(payloadDir, "game.js")), true);
  assert.equal(fs.existsSync(path.join(payloadDir, "game.json")), true);
  assert.equal(fs.existsSync(path.join(payloadDir, "project.config.json")), true);
  assert.equal(fs.existsSync(path.join(payloadDir, "wx-host.js")), true);
  assert.equal(fs.existsSync(path.join(payloadDir, "shared", "game-core.js")), true);
  assert.equal(fs.existsSync(path.join(payloadDir, "index.html")), false);
  assert.equal(scanWechatResidualDom(payloadDir).length, 0);

  // Frozen verifyRelease without rebuilding
  const verified = await verifyRelease(job.releaseId, ["wechat-minigame"]);
  assert.equal(verified.targets.length, 1);
  assert.equal(verified.targets[0].outcome, "candidate");
  assert.equal(verified.targets[0].archiveSha256, target.archiveSha256);
  assert.equal(verified.targets[0].payloadTreeSha256, target.payloadTreeSha256);
  assert.equal(verified.targets[0].checks.browser.status, "passed");
  assert.equal(verified.targets[0].checks.browser.runtime.savePersisted, true);
}));

test("multi-file wechat-canvas2d benchmark (tap, drag, timer, save) and douyin-canvas2d both migrate cleanly", () => withTempHome(async () => {
  const job = await build(WECHAT_FIXTURE, ["wechat-minigame"]);
  assert.equal(job.status, "partial");
  const target = job.targets[0];
  assert.equal(target.mode, "canvas2d-module");
  assert.equal(target.outcome, "candidate");
  assert.equal(target.checks.browser.appId, "wx1234567890abcdef");
  const rt = target.checks.browser.runtime;
  assert.equal(rt.tapVerified, true);
  assert.equal(rt.dragVerified, true);
  assert.equal(rt.timerVerified, true);
  assert.equal(rt.lifecycleVerified, true);
  assert.equal(rt.restartVerified, true);
  assert.equal(rt.savePersisted, true);

  const payloadDir = path.join(record("releases", job.releaseId), "wechat-minigame", "payload");
  assert.equal(fs.existsSync(path.join(payloadDir, "assets", "theme.json")), true);
  assert.equal(fs.existsSync(path.join(payloadDir, "src", "scoring.js")), true);
  assert.equal(scanWechatResidualDom(payloadDir).length, 0);

  // Shared createGame(host) fixture from Douyin also migrates to WeChat seamlessly
  const dyJob = await build(DOUYIN_FIXTURE, ["wechat-minigame"]);
  assert.equal(dyJob.targets[0].outcome, "candidate");
  assert.equal(dyJob.targets[0].checks.browser.runtime.tapVerified, true);
  assert.equal(dyJob.targets[0].checks.browser.runtime.dragVerified, true);
  assert.equal(dyJob.targets[0].checks.browser.runtime.savePersisted, true);
}));

test("standard WeChat Mini Game passes through cleanly while residual DOM fails with WECHAT_RESIDUAL_DOM", () => withTempHome(async (tmp) => {
  const cleanWx = path.join(tmp, "clean-wx");
  fs.mkdirSync(cleanWx, { recursive: true });
  fs.writeFileSync(path.join(cleanWx, "game.json"), JSON.stringify({ deviceOrientation: "landscape" }));
  fs.writeFileSync(path.join(cleanWx, "project.config.json"), JSON.stringify({ compileType: "game", appid: "wx999", projectname: "CleanWX" }));
  fs.writeFileSync(path.join(cleanWx, "game.js"), `
const c = wx.createCanvas();
const ctx = c.getContext("2d");
ctx.fillStyle = "#123456";
ctx.fillRect(0, 0, 300, 200);
wx.onTouchStart(() => { wx.setStorageSync("k", "1"); });
wx.onHide(() => {});
wx.onShow(() => {});
`, "utf8");

  const p = plan(cleanWx, ["wechat-minigame"]).report.targets[0];
  assert.equal(p.mode, "standard-wechat");
  assert.equal(p.orientation, "landscape");
  assert.equal(p.readiness, "ready");
  // Must be blocked on douyin-xiaozhan
  const pDy = plan(cleanWx, ["douyin-xiaozhan"]).report.targets[0];
  assert.ok(pDy.blockers.includes("DOUYIN_WECHAT_PROJECT_UNSUPPORTED"));

  const job = await build(cleanWx, ["wechat-minigame"]);
  assert.equal(job.targets[0].outcome, "candidate");
  assert.equal(job.targets[0].checks.browser.runtime.booted, true);

  // Inject residual localStorage into standard WeChat project -> must fail with WECHAT_RESIDUAL_DOM
  const dirtyWx = path.join(tmp, "dirty-wx");
  fs.cpSync(cleanWx, dirtyWx, { recursive: true });
  fs.appendFileSync(path.join(dirtyWx, "game.js"), '\nconst bad = localStorage.getItem("x");\n');
  const dirtyJob = await build(dirtyWx, ["wechat-minigame"]);
  assert.equal(dirtyJob.targets[0].outcome, "failed");
  assert.equal(dirtyJob.targets[0].code, "WECHAT_RESIDUAL_DOM");
}));

test("WeChat 4 MiB main package gate blocks oversized main bundle and passes when split via subpackages", () => withTempHome(async (tmp) => {
  const proj = path.join(tmp, "big-wx");
  fs.cpSync(WECHAT_FIXTURE, proj, { recursive: true });
  fs.writeFileSync(path.join(proj, "assets", "big-audio.bin"), Buffer.alloc(4.2 * 1024 * 1024, 0x41));

  // Without subpackages: blocked by WECHAT_MAIN_OVER_4MB
  const blockedPlan = plan(proj, ["wechat-minigame"]).report.targets[0];
  assert.equal(blockedPlan.readiness, "blocked");
  assert.ok(blockedPlan.blockers.includes("WECHAT_MAIN_OVER_4MB"));

  // Configure subpackage for assets/ -> main package shrinks below 4 MiB, total < 20 MiB -> passes!
  const cfgPath = path.join(proj, "publish.config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.adapt.wechat.subpackages = [{ name: "assetsPack", root: "assets/" }];
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  const okPlan = plan(proj, ["wechat-minigame"]).report.targets[0];
  assert.equal(okPlan.readiness, "ready");
  assert.equal(okPlan.budget.mainOver4MiB, false);
  assert.equal(okPlan.budget.totalOver20MiB, false);
  assert.ok(okPlan.budget.subpackages[0].bytes > 4 * 1024 * 1024);

  const job = await build(proj, ["wechat-minigame"]);
  assert.equal(job.targets[0].outcome, "candidate");
  const gameJson = JSON.parse(fs.readFileSync(path.join(record("releases", job.releaseId), "wechat-minigame", "payload", "game.json"), "utf8"));
  assert.equal(gameJson.subpackages[0].root, "assets/");
}));

test("mock EASYGAME_WECHAT_CLI propagates devtools_cli_passed and WECHAT_DEVTOOLS_CLI_FAILED accurately", () => withTempHome(async (tmp) => {
  const okCli = makeMockWechatCli(tmp, { fail: false, name: "mock-wx-ok.mjs" });
  process.env.EASYGAME_WECHAT_CLI = okCli;
  const okJob = await build(WECHAT_FIXTURE, ["wechat-minigame"]);
  assert.equal(okJob.targets[0].outcome, "candidate", okJob.targets[0].reason);
  assert.equal(okJob.targets[0].checks.official, "devtools_cli_passed");
  assert.equal(okJob.targets[0].checks.browser.environment, "wechat-devtools-cli");
  assert.equal(okJob.targets[0].checks.browser.deviceValidation, "not_verified");

  // verifyRelease also runs with mock CLI and keeps candidate + devtools_cli_passed
  const v = await verifyRelease(okJob.releaseId, ["wechat-minigame"]);
  assert.equal(v.targets[0].checks.official, "devtools_cli_passed");
  assert.equal(v.targets[0].outcome, "candidate");

  const failCli = makeMockWechatCli(tmp, { fail: true, name: "mock-wx-fail.mjs" });
  process.env.EASYGAME_WECHAT_CLI = failCli;
  const failJob = await build(WECHAT_FIXTURE, ["wechat-minigame"]);
  assert.equal(failJob.targets[0].outcome, "failed");
  assert.equal(failJob.targets[0].code, "WECHAT_DEVTOOLS_CLI_FAILED");
}));

test("convertEsmToCommonJs converts named, default, and namespace ESM syntax cleanly", () => {
  const cjs = convertEsmToCommonJs(`
import { a, b as c } from "./dep.js";
import * as util from "./util.js";
export const X = 1;
export function createGame(host) { return { a, c, util, X, host }; }
`, "sample.js");
  assert.ok(cjs.includes('require("./dep.js")'));
  assert.ok(cjs.includes('require("./util.js")'));
  assert.ok(cjs.includes("exports.createGame = createGame;"));
  assert.ok(cjs.includes("exports.X = X;"));
});

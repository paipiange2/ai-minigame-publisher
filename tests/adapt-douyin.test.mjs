import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { plan, defaultIds, ids } from "../.agents/skills/easygame/scripts/adapt/plan.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { prepareRelease, verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { destinationFor, remoteReceipt, deliveryResult } from "../.agents/skills/easygame/scripts/adapt/delivery.mjs";
import { parseCliJson } from "../.agents/skills/easygame/scripts/adapt/douyin.mjs";
import { digest, inventory, read, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { createZipFromDir, inspectProject } from "../.agents/skills/easygame/scripts/publish.mjs";

const demoH5 = fileURLToPath(new URL("../examples/demo-h5/", import.meta.url));
const moduleFixture = fileURLToPath(new URL("./fixtures/douyin-canvas2d/", import.meta.url));
const publishScript = fileURLToPath(new URL("../.agents/skills/easygame/scripts/publish.mjs", import.meta.url));

function makeTemp(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-dy-test-"));
  const prevHome = process.env.EASYGAME_ADAPT_HOME;
  const prevCli = process.env.EASYGAME_DOUYIN_CLI;
  process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "store");
  t.after(() => {
    if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME = prevHome;
    if (prevCli === undefined) delete process.env.EASYGAME_DOUYIN_CLI;
    else process.env.EASYGAME_DOUYIN_CLI = prevCli;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

function writeMockCli(dir, behavior = {}) {
  const script = path.join(dir, "mock-douyin-cli.mjs");
  const createZipUrl = new URL("../.agents/skills/easygame/scripts/publish.mjs", import.meta.url).href;
  fs.writeFileSync(script, `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createZipFromDir } from ${JSON.stringify(createZipUrl)};

const cfg = ${JSON.stringify(behavior)};
const [cmd, ...rest] = process.argv.slice(2);
if (cfg.logFile) fs.appendFileSync(cfg.logFile, JSON.stringify({ cmd, rest }) + "\\n");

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
  console.log("转换成互动内容产物…");
  if (cfg.failCheck) {
    console.log(JSON.stringify({ ok: false, errors: [{ rule: "canvas2d.bad", file: "main.js", line: 1, message: "模拟校验失败" }] }));
    process.exit(5);
  }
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
  console.log(JSON.stringify({ level: "info", text: "mock boot log" }));
  const mismatch = Boolean(cfg.dprMismatch && scene === "feed");
  console.log(JSON.stringify({
    ok: !mismatch,
    report: { errors: [] },
    selftest: {
      cli_version: "1.3.4-mock",
      environment: { browser: "MockHeadless", device_validation: "not_verified" },
      startup: "passed",
      stability: "passed",
      actions: hasActions ? "passed" : "not_covered",
      round_trip: hasActions ? "passed" : "not_covered",
      dpr_visual_checks: scene === "feed" ? [{ stage: "feed-init", dpr_layout_mismatch: mismatch }] : [],
      evidence: evDir ? [path.join(evDir, "dpr-1-" + scene + ".png")] : []
    }
  }, null, 2));
  process.exit(mismatch ? 5 : 0);
}
process.exit(2);
`);
  return script;
}

test("parseCliJson extracts final JSON object after progress lines and NDJSON logs", () => {
  assert.deepEqual(parseCliJson('转换成互动内容产物…\n{\n  "ok": true,\n  "errors": []\n}'), { ok: true, errors: [] });
  assert.deepEqual(parseCliJson('{"level":"info","text":"boot"}\n{"level":"info","text":"ready"}\n{\n "ok": true,\n "selftest": {"startup":"passed"}\n}'),
    { ok: true, selftest: { startup: "passed" } });
});

test("douyin-xiaozhan is registered without changing default 6-platform H5 matrix", () => {
  assert.equal(defaultIds.length, 6);
  assert.ok(!defaultIds.includes("douyin-xiaozhan"));
  assert.ok(ids.includes("douyin-xiaozhan"));
});

test("douyinPlan enforces intake gates, blockers, and landscape host button contract", t => {
  const tmp = makeTemp(t);

  // 1) Pure DOM blocked
  const domDir = path.join(tmp, "dom");
  fs.mkdirSync(domDir);
  fs.writeFileSync(path.join(domDir, "index.html"), "<!doctype html><html><body><h1>DOM</h1></body></html>");
  const domTarget = plan(domDir, ["douyin-xiaozhan"]).report.targets[0];
  assert.equal(domTarget.readiness, "blocked");
  assert.deepEqual(domTarget.blockers, ["DOUYIN_CANVAS_REQUIRED"]);

  // 2) WebGL / Three.js blocked
  const glDir = path.join(tmp, "webgl");
  fs.mkdirSync(glDir);
  fs.writeFileSync(path.join(glDir, "index.html"), '<!doctype html><canvas id="c"></canvas><script>c.getContext("webgl2");</script>');
  const glTarget = plan(glDir, ["douyin-xiaozhan"]).report.targets[0];
  assert.equal(glTarget.readiness, "blocked");
  assert.ok(glTarget.blockers.includes("DOUYIN_WEBGL_UNSUPPORTED"));

  // 3) Text input forbidden
  const inputDir = path.join(tmp, "text-input");
  fs.mkdirSync(inputDir);
  fs.writeFileSync(path.join(inputDir, "index.html"), '<!doctype html><canvas id="c"></canvas><input type="text">');
  const inputTarget = plan(inputDir, ["douyin-xiaozhan"]).report.targets[0];
  assert.equal(inputTarget.readiness, "blocked");
  assert.ok(inputTarget.blockers.includes("DOUYIN_TEXT_INPUT_FORBIDDEN"));

  // 4) Unstructured Canvas + DOM blocked cleanly
  const rawCanvas = path.join(tmp, "raw-canvas");
  fs.mkdirSync(rawCanvas);
  fs.writeFileSync(path.join(rawCanvas, "index.html"), '<!doctype html><canvas id="c"></canvas><button id="b">Play</button><script>document.getElementById("b");</script>');
  const rawTarget = plan(rawCanvas, ["douyin-xiaozhan"]).report.targets[0];
  assert.equal(rawTarget.readiness, "blocked");
  assert.deepEqual(rawTarget.blockers, ["DOUYIN_MANUAL_MIGRATION_REQUIRED"]);

  // 5) Landscape Feed forces customDetailEntryButton=false even if config sets true
  const landDir = path.join(tmp, "land");
  fs.cpSync(demoH5, landDir, { recursive: true });
  write(path.join(landDir, "publish.config.json"), {
    platforms: { "douyin-xiaozhan": { orientation: "landscape", feedOrientation: "landscape", customDetailEntryButton: true } }
  });
  const landTarget = plan(landDir, ["douyin-xiaozhan"]).report.targets[0];
  assert.equal(landTarget.readiness, "ready");
  assert.equal(landTarget.mode, "canvas2d-demo");
  assert.equal(landTarget.feedOrientation, "landscape");
  assert.equal(landTarget.customDetailEntryButton, false);
  assert.equal(landTarget.detailEntryMode, "host");

  // 6) Standard compiled Douyin product is accepted by douyin-xiaozhan and blocked on H5 targets
  const stdDir = path.join(tmp, "std");
  fs.mkdirSync(stdDir);
  fs.writeFileSync(path.join(stdDir, "game.js"), "// game");
  fs.writeFileSync(path.join(stdDir, "game.json"), "{}");
  fs.writeFileSync(path.join(stdDir, "project.config.json"), "{}");
  const stdPlan = plan(stdDir, ["douyin-xiaozhan", "itch-io"]).report.targets;
  assert.equal(stdPlan[0].mode, "standard-product");
  assert.equal(stdPlan[0].readiness, "ready");
  assert.equal(stdPlan[1].readiness, "blocked");
  assert.deepEqual(stdPlan[1].blockers, ["H5_ENTRY_REQUIRED"]);
});

test("douyin-xiaozhan migrates demo-h5 with edited roundSeconds, seals ZIP, verifies without rebuild, and preserves source", async t => {
  const tmp = makeTemp(t);
  const project = path.join(tmp, "demo");
  fs.cpSync(demoH5, project, { recursive: true });
  const htmlPath = path.join(project, "index.html");
  fs.writeFileSync(htmlPath, fs.readFileSync(htmlPath, "utf8").replace('"roundSeconds":15', '"roundSeconds":23'));
  const beforeSha = inventory(project).sha;

  const logFile = path.join(tmp, "cli.ndjson");
  process.env.EASYGAME_DOUYIN_CLI = writeMockCli(tmp, { logFile });

  const job = await build(project, ["douyin-xiaozhan"]);
  assert.equal(inventory(project).sha, beforeSha, "source project must stay read-only");
  assert.equal(job.status, "partial", JSON.stringify(job));
  assert.ok(job.releaseId);
  const [target] = job.targets;
  assert.equal(target.outcome, "candidate");
  assert.equal(target.checks.official, "cli_simulator_passed");
  assert.equal(target.checks.browser.deviceValidation, "not_verified");
  assert.equal(target.changes[0].roundSeconds, 23);

  const workDir = path.join(process.env.EASYGAME_ADAPT_HOME, "jobs", job.jobId, "targets", "douyin-xiaozhan", "work");
  assert.ok(fs.existsSync(path.join(workDir, "scenes/feed.js")));
  assert.ok(fs.existsSync(path.join(workDir, "scenes/detail.js")));
  assert.ok(fs.readFileSync(path.join(workDir, "shared/game-core.js"), "utf8").includes("roundSeconds: 23"));
  assert.equal(read(path.join(workDir, "openplay.json")).customDetailEntryButton, true);

  // Verify release replays frozen ZIP directly (no template/pack calls during verifyRelease)
  const callsBeforeVerify = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
  const verified = await verifyRelease(job.releaseId, ["douyin-xiaozhan"]);
  assert.equal(verified.targets[0].outcome, "candidate");
  assert.equal(verified.targets[0].checks.official, "cli_simulator_passed");
  const newCalls = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(callsBeforeVerify).map(l => JSON.parse(l).cmd);
  assert.ok(!newCalls.includes("template") && !newCalls.includes("pack"), `verifyRelease must not rebuild: ${newCalls}`);
  assert.ok(newCalls.includes("check") && newCalls.includes("preview"));

  // prepareRelease validates the frozen Douyin package structure
  const cfgPath = path.join(project, "publish.config.json");
  const cfg = fs.existsSync(cfgPath) ? read(cfgPath) : {};
  const prepared = prepareRelease(project, job.releaseId, ["douyin-xiaozhan"], cfg, inspectProject(project, cfg), true);
  assert.equal(prepared.destinations[0].action, "upload_draft");
  assert.equal(prepared.prepared[0].archiveSha256, target.archiveSha256);
});

test("douyin-xiaozhan migrates multi-file Canvas 2D createGame module and propagates check/DPR failures", async t => {
  const tmp = makeTemp(t);
  const project = path.join(tmp, "mod");
  fs.cpSync(moduleFixture, project, { recursive: true });
  process.env.EASYGAME_DOUYIN_CLI = writeMockCli(tmp);

  const okJob = await build(project, ["douyin-xiaozhan"]);
  assert.ok(okJob.releaseId, JSON.stringify(okJob));
  const workDir = path.join(process.env.EASYGAME_ADAPT_HOME, "jobs", okJob.jobId, "targets", "douyin-xiaozhan", "work");
  assert.ok(fs.existsSync(path.join(workDir, "src/game.js")));
  assert.ok(fs.readFileSync(path.join(workDir, "shared/game-core.js"), "utf8").includes('"../src/game.js"'));

  // Failure on CLI check blocks sealing
  process.env.EASYGAME_DOUYIN_CLI = writeMockCli(tmp, { failCheck: true });
  const failCheck = await build(project, ["douyin-xiaozhan"]);
  assert.equal(failCheck.releaseId, undefined);
  assert.equal(failCheck.targets[0].code, "DOUYIN_CHECK_FAILED");

  // Failure on DPR layout mismatch blocks sealing
  process.env.EASYGAME_DOUYIN_CLI = writeMockCli(tmp, { dprMismatch: true });
  const failDpr = await build(project, ["douyin-xiaozhan"]);
  assert.equal(failDpr.releaseId, undefined);
  assert.equal(failDpr.targets[0].code, "DOUYIN_PREVIEW_FAILED");
});

test("douyin delivery separates upload from publish and marks web publish page as awaiting_user", () => {
  assert.equal(destinationFor("douyin-xiaozhan", { taskId: "t_99" }, true).action, "upload_draft");
  assert.equal(destinationFor("douyin-xiaozhan", { taskId: "t_99" }, false).action, "open_publish_page");

  const upload = remoteReceipt({ exitCode: 0, stdout: JSON.stringify({ ok: true, task_id: "t_99", version: 2 }), stderr: "" }, "douyin-upload");
  assert.equal(upload.status, "uploaded");
  assert.equal(upload.taskId, "t_99");

  const publishWait = remoteReceipt({ exitCode: 7, stdout: JSON.stringify({ ok: false, url: "https://example.invalid/publish" }), stderr: "" }, "douyin-publish");
  assert.equal(publishWait.status, "awaiting_user");

  const authErr = remoteReceipt({ exitCode: 4, stdout: "", stderr: "未登录" }, "douyin-upload");
  assert.equal(authErr.status, "needs_auth");

  const partial = deliveryResult({
    platformId: "douyin-xiaozhan",
    steps: [
      { step: "douyin-check", exitCode: 0, stdout: '{"ok":true}', stderr: "" },
      { step: "douyin-upload", exitCode: 0, stdout: '{"ok":true,"task_id":"t_99"}', stderr: "" },
      { step: "douyin-publish", exitCode: 6, stdout: '{"ok":false}', stderr: "platform error" }
    ]
  });
  assert.equal(partial.status, "uploaded");
  assert.equal(partial.code, "PUBLISH_PAGE_FAILED");
});

test("douyinPlan validates createGame export and warns on .webp assets", t => {
  const tmp = makeTemp(t);
  const badMod = path.join(tmp, "bad-mod");
  fs.cpSync(moduleFixture, badMod, { recursive: true });
  fs.writeFileSync(path.join(badMod, "src/game.js"), "export function other() {}\n");
  const badTarget = plan(badMod, ["douyin-xiaozhan"]).report.targets[0];
  assert.equal(badTarget.readiness, "blocked");
  assert.deepEqual(badTarget.blockers, ["DOUYIN_INVALID_GAME_MODULE"]);

  const webpMod = path.join(tmp, "webp-mod");
  fs.cpSync(moduleFixture, webpMod, { recursive: true });
  fs.writeFileSync(path.join(webpMod, "cover.webp"), "RIFFxxxxWEBP");
  const webpTarget = plan(webpMod, ["douyin-xiaozhan"]).report.targets[0];
  assert.equal(webpTarget.readiness, "ready");
  assert.ok(webpTarget.warnings.some(w => w.includes(".webp")));
});

test("publish.mjs delivers frozen douyin-xiaozhan ZIP directly for draft upload without repacking source", async t => {
  const tmp = makeTemp(t);
  const project = path.join(tmp, "mod");
  fs.cpSync(moduleFixture, project, { recursive: true });
  fs.writeFileSync(path.join(project, "cover.png"), "fake-png");
  const cfgPath = path.join(project, "publish.config.json");
  write(cfgPath, { ...read(cfgPath), cover: "cover.png", exclude: ["cover.png"] });

  process.env.EASYGAME_DOUYIN_CLI = writeMockCli(tmp);
  const job = await build(project, ["douyin-xiaozhan"]);
  assert.ok(job.releaseId);
  const target = job.targets[0];

  const callsFile = path.join(tmp, "publish-calls.ndjson");
  const fakePub = path.join(tmp, "fake-dy-pub.mjs");
  fs.writeFileSync(fakePub, `
    import fs from "node:fs";
    import { digest } from ${JSON.stringify(new URL("../.agents/skills/easygame/scripts/adapt/snapshot.mjs", import.meta.url).href)};
    const [cmd, input, ...rest] = process.argv.slice(2);
    const sha = fs.existsSync(input) && fs.statSync(input).isFile() ? digest(fs.readFileSync(input)) : null;
    fs.appendFileSync(process.env.DY_CALLS, JSON.stringify({ cmd, input, sha, rest }) + "\\n");
    if (cmd === "check") { console.log(JSON.stringify({ ok: true })); process.exit(0); }
    if (cmd === "upload") { console.log(JSON.stringify({ ok: true, task_id: "dy_task_7", version: 1 })); process.exit(0); }
    if (cmd === "pack") { console.error("must not repack frozen release"); process.exit(9); }
    process.exit(2);
  `);
  const mockLoader = path.join(tmp, "mock-loader.mjs");
  fs.writeFileSync(mockLoader, `
    import child from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const fake = ${JSON.stringify(fakePub)};
    const orig = child.spawnSync;
    child.spawnSync = (bin, args, opts) => {
      if (["where.exe", "which"].includes(bin)) return { status: 0, stdout: fake };
      if (bin !== fake) return orig(bin, args, opts);
      return orig(process.execPath, [fake, ...args], opts);
    };
    syncBuiltinESMExports();
  `);

  const outDir = path.join(tmp, "pub-out");
  const run = spawnSync(process.execPath, [
    "--import", pathToFileURL(mockLoader).href,
    publishScript, "run", project,
    "--out", outDir,
    "--release", job.releaseId,
    "--platforms", "douyin-xiaozhan",
    "--execute", "--json"
  ], { encoding: "utf8", env: { ...process.env, DY_CALLS: callsFile } });
  assert.equal(run.status, 0, run.stderr + "\n" + run.stdout);
  const report = JSON.parse(run.stdout);
  assert.equal(report.results[0].status, "uploaded");
  const calls = fs.readFileSync(callsFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.deepEqual(calls.map(c => c.cmd), ["check", "upload"]);
  assert.ok(calls.every(c => c.sha === target.archiveSha256), "must check and upload exact frozen ZIP");
});

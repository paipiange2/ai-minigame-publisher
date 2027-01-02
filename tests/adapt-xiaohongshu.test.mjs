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
import { openBrowser, replay } from "../.agents/skills/easygame/scripts/adapt/validate.mjs";
import { updateCanvasRules } from "../.agents/skills/easygame/scripts/canvas-targets.mjs";
import { diagnoseProject } from "../.agents/skills/easygame/scripts/project-doctor.mjs";
import { XHS_ADAPTER_VERSION, auditXiaohongshuPayload, transformXiaohongshu } from "../.agents/skills/easygame/scripts/adapt/xiaohongshu.mjs";
import { checkAssets } from "../.agents/skills/easygame/scripts/adapt/validate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const DEMO = path.join(REPO, "examples", "demo-h5");
const SLIME_ZH = path.join(REPO, "examples", "slime-swell-zh");

const sharedBrowser = await openBrowser();
test.after(async () => sharedBrowser?.close());
const browserTest = (name, run) => test(name, async t => {
  if (sharedBrowser) return run(t);
  assert.notEqual(process.env.EASYGAME_REQUIRE_BROWSER, "1", "Install playwright-core and Chromium");
  t.skip("Optional playwright-core or Chromium missing");
});

function withTempHome(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-xhs-test-"));
  const prevHome = process.env.EASYGAME_ADAPT_HOME;
  process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "adapt-home");
  return Promise.resolve()
    .then(() => fn(tmp))
    .finally(() => {
      if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
      else process.env.EASYGAME_ADAPT_HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    });
}

test("xiaohongshu-widget is registered as opt-in dedicated target without altering defaultIds", () => {
  assert.equal(defaultIds.length, 6);
  assert.equal(defaultIds.includes("xiaohongshu-widget"), false);
  assert.equal(ids.includes("xiaohongshu-widget"), true);
});

test("xhsPlan blocks iframe, base href, javascript URI, wasm, eval, external scripts, dynamic import, and non-H5", () => withTempHome((tmp) => {
  const cases = [
    ["iframe", "<!doctype html><body><iframe src='./a.html'></iframe></body>", "XHS_IFRAME_UNSUPPORTED"],
    ["base", "<!doctype html><head><base href='./'></head><body><canvas></canvas></body>", "XHS_BASE_HREF_FORBIDDEN"],
    ["jsuri", '<!doctype html><body><a href="javascript:void(0)">Go</a></body>', "XHS_JAVASCRIPT_URI"],
    ["eval", "<!doctype html><body><script>eval('1+1')</script></body>", "XHS_DYNAMIC_CODE_EXEC"],
    ["ext", '<!doctype html><body><script src="https://cdn.example.com/lib.js"></script></body>', "XHS_EXTERNAL_SCRIPT_FORBIDDEN"],
    ["dynimp", '<!doctype html><body><script type="module">import("./a.js");</script></body>', "XHS_DYNAMIC_IMPORT_UNSUPPORTED"]
  ];
  for (const [name, html, expectedCode] of cases) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.html"), html, "utf8");
    const target = plan(dir, ["xiaohongshu-widget"]).report.targets[0];
    assert.equal(target.readiness, "blocked", name);
    assert.ok(target.blockers.includes(expectedCode), `${name}: expected ${expectedCode}, got ${target.blockers}`);
  }

  const wasmDir = path.join(tmp, "wasm");
  fs.mkdirSync(wasmDir, { recursive: true });
  fs.writeFileSync(path.join(wasmDir, "index.html"), "<!doctype html><body><canvas></canvas></body>");
  fs.writeFileSync(path.join(wasmDir, "core.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  assert.ok(plan(wasmDir, ["xiaohongshu-widget"]).report.targets[0].blockers.includes("XHS_WASM_UNSUPPORTED"));

  const wxDir = path.join(tmp, "wx");
  fs.mkdirSync(wxDir, { recursive: true });
  fs.writeFileSync(path.join(wxDir, "game.js"), "wx.createCanvas();");
  fs.writeFileSync(path.join(wxDir, "game.json"), JSON.stringify({ deviceOrientation: "portrait" }));
  fs.writeFileSync(path.join(wxDir, "project.config.json"), JSON.stringify({ compileType: "game" }));
  assert.ok(plan(wxDir, ["xiaohongshu-widget"]).report.targets[0].blockers.includes("H5_ENTRY_REQUIRED"));
}));

browserTest("demo-h5 (23s) migrates to xiaohongshu-widget, passes strict-CSP Chromium replay, project-doctor, and frozen verifyRelease", () => withTempHome(async (tmp) => {
  const proj = path.join(tmp, "demo-copy");
  fs.cpSync(DEMO, proj, { recursive: true });
  const htmlPath = path.join(proj, "index.html");
  fs.writeFileSync(htmlPath, updateCanvasRules(fs.readFileSync(htmlPath, "utf8"), 23), "utf8");
  const beforeSha = inventory(proj).sha;

  const job = await build(proj, ["xiaohongshu-widget"]);
  assert.equal(inventory(proj).sha, beforeSha, "source project must remain read-only");
  assert.equal(job.status, "partial");
  assert.ok(job.releaseId);

  const target = job.targets[0];
  assert.equal(target.platformId, "xiaohongshu-widget");
  assert.equal(target.adapterVersion, XHS_ADAPTER_VERSION);
  assert.equal(target.outcome, "candidate");
  assert.equal(target.checks.official, "not_run");
  assert.equal(target.checks.browser.status, "passed");
  assert.equal(target.checks.browser.environment, "xhs-offline-csp");
  assert.equal(target.checks.browser.cspEnforced, true);
  assert.equal(target.checks.browser.deviceValidation, "not_verified");
  assert.equal(target.changes[0].externalizedInline, 1);

  const payloadDir = path.join(record("releases", job.releaseId), "xiaohongshu-widget", "payload");
  assert.equal(auditXiaohongshuPayload(payloadDir, target.zipBytes).ok, true);
  const doc = diagnoseProject({ projectDir: payloadDir });
  const xhsRow = doc.platforms.find(p => p.id === "xiaohongshu-widget");
  assert.equal(xhsRow.status, "pass");

  const verified = await verifyRelease(job.releaseId, ["xiaohongshu-widget"]);
  assert.equal(verified.targets[0].outcome, "candidate");
  assert.equal(verified.targets[0].archiveSha256, target.archiveSha256);
  assert.equal(verified.targets[0].checks.browser.status, "passed");
  assert.equal(verified.targets[0].checks.browser.cspEnforced, true);
}));

browserTest("examples/slime-swell-zh (multi-file ESM OpenGame) flips from blocked to pass on xiaohongshu-widget under strict offline CSP", () => withTempHome(async () => {
  const beforeDoc = diagnoseProject({ projectDir: SLIME_ZH });
  assert.equal(beforeDoc.platforms.find(p => p.id === "xiaohongshu-widget").status, "blocked");

  const job = await build(SLIME_ZH, ["xiaohongshu-widget"]);
  assert.equal(job.status, "partial", job.error || job.targets[0]?.reason);
  const target = job.targets[0];
  assert.equal(target.outcome, "candidate", target.reason);
  assert.equal(target.checks.browser.status, "passed");
  assert.equal(target.checks.browser.environment, "xhs-offline-csp");
  assert.equal(target.checks.browser.cspEnforced, true);
  assert.equal(target.changes[0].bundledModules, 1);
  assert.equal(target.changes[0].externalizedInline, 1);
  assert.equal(target.changes[0].removedEsmFiles, 1);

  const payloadDir = path.join(record("releases", job.releaseId), "xiaohongshu-widget", "payload");
  assert.equal(fs.existsSync(path.join(payloadDir, "logic.js")), false, "raw ESM logic.js should be removed after bundling");
  const afterDoc = diagnoseProject({ projectDir: payloadDir });
  assert.equal(afterDoc.platforms.find(p => p.id === "xiaohongshu-widget").status, "pass");
  assert.equal(afterDoc.findings.some(f => f.id === "XHS_ES_MODULE_UNSUPPORTED"), false);

  const verified = await verifyRelease(job.releaseId, ["xiaohongshu-widget"]);
  assert.equal(verified.targets[0].outcome, "candidate");
  assert.equal(verified.targets[0].archiveSha256, target.archiveSha256);
  assert.equal(verified.targets[0].checks.browser.status, "passed");
}));

browserTest("nested ESM graph, inline onclick=, custom CSP meta, and build junk are all converted and pass strict CSP replay", () => withTempHome(async (tmp) => {
  const proj = path.join(tmp, "esm-events");
  fs.mkdirSync(path.join(proj, "src", "sub"), { recursive: true });
  fs.mkdirSync(path.join(proj, "assets"), { recursive: true });
  fs.writeFileSync(path.join(proj, "assets", "style.css"), "body{margin:0;background:#111;color:#fff} .bg{background:url(bg.txt);}", "utf8");
  fs.writeFileSync(path.join(proj, "assets", "bg.txt"), "ok", "utf8");
  fs.writeFileSync(path.join(proj, "tsconfig.json"), "{}", "utf8");
  fs.writeFileSync(path.join(proj, "app.js.map"), "{}", "utf8");
  fs.writeFileSync(path.join(proj, "src", "sub", "math.js"), "export const STEP = 5; export default function add(a, b) { return a + b; }", "utf8");
  fs.writeFileSync(path.join(proj, "src", "reexport.js"), 'export { STEP } from "./sub/math.js";', "utf8");
  fs.writeFileSync(path.join(proj, "src", "main.js"), `
import add from "./sub/math.js";
import { STEP } from "./reexport.js";
let count = 0;
window.hitBtn = function () {
  count = add(count, STEP);
  document.getElementById("score").textContent = String(count);
};
`, "utf8");
  fs.writeFileSync(path.join(proj, "index.html"), `<!doctype html>
<html><head>
  <meta http-equiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline'">
  <link rel="stylesheet" href="./assets/style.css">
  <title>ESM Event Test</title>
</head><body>
  <h1 id="score">0</h1>
  <button id="go" type="button" onclick="window.hitBtn()">Score</button>
  <script type="module" src="./src/main.js"></script>
</body></html>`, "utf8");
  fs.writeFileSync(path.join(proj, "publish.config.json"), JSON.stringify({
    adapt: {
      replay: [
        { click: "#go", expect: "#score", text: "5" },
        { click: "#go", expect: "#score", text: "10" }
      ]
    }
  }), "utf8");

  const job = await build(proj, ["xiaohongshu-widget"]);
  assert.equal(job.status, "partial", job.error || job.targets[0]?.reason);
  const target = job.targets[0];
  assert.equal(target.outcome, "candidate", target.reason);
  assert.equal(target.checks.browser.status, "passed");
  assert.equal(target.changes[0].bundledModules, 1);
  assert.equal(target.changes[0].externalizedEvents, 1);
  assert.equal(target.changes[0].removedCspMeta, 1);
  assert.equal(target.changes[0].prunedFiles, 2);

  const payloadDir = path.join(record("releases", job.releaseId), "xiaohongshu-widget", "payload");
  assert.equal(fs.existsSync(path.join(payloadDir, "tsconfig.json")), false);
  assert.equal(fs.existsSync(path.join(payloadDir, "app.js.map")), false);
  assert.equal(fs.existsSync(path.join(payloadDir, "src", "main.js")), false);

  // Also verify transformXiaohongshu rewrites root-absolute HTML & CSS paths into valid relative paths
  const rootAbsSrc = path.join(tmp, "root-abs-src");
  const rootAbsWork = path.join(tmp, "root-abs-work");
  fs.mkdirSync(path.join(rootAbsSrc, "assets"), { recursive: true });
  fs.writeFileSync(path.join(rootAbsSrc, "assets", "bg.txt"), "ok", "utf8");
  fs.writeFileSync(path.join(rootAbsSrc, "assets", "style.css"), ".bg{background:url(/assets/bg.txt);}", "utf8");
  fs.writeFileSync(path.join(rootAbsSrc, "index.html"), '<!doctype html><html><head><link rel="stylesheet" href="/assets/style.css"></head><body><h1>OK</h1></body></html>', "utf8");
  const change = transformXiaohongshu({ input: rootAbsSrc, work: rootAbsWork, target: { blockers: [] } });
  assert.equal(change.rewrittenPaths, 2);
  assert.ok(fs.readFileSync(path.join(rootAbsWork, "assets", "style.css"), "utf8").includes("url(bg.txt)"));
  assert.doesNotThrow(() => checkAssets(rootAbsWork));
}));

browserTest("strict offline CSP container actively rejects un-externalized inline script with XHS_CSP_VIOLATION", () => withTempHome(async (tmp) => {
  const dirty = path.join(tmp, "dirty-inline");
  fs.mkdirSync(dirty, { recursive: true });
  fs.writeFileSync(path.join(dirty, "index.html"), `<!doctype html>
<html><body style="background:#0f172a;color:#fff">
  <h1 id="s">0</h1>
  <script>document.getElementById("s").textContent = "1";</script>
</body></html>`, "utf8");

  await assert.rejects(
    () => replay(sharedBrowser, dirty, {}, path.join(tmp, "ev"), "xiaohongshu-widget"),
    err => err.code === "XHS_CSP_VIOLATION"
  );
}));

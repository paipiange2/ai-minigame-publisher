import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { maskCodeComments } from "../.agents/skills/easygame/scripts/project-doctor.mjs";
import { createStudioServer } from "../.agents/skills/easygame/scripts/studio.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const PUBLISH_MJS = path.join(REPO_ROOT, ".agents", "skills", "easygame", "scripts", "publish.mjs");

function runCli(args, { env = {} } = {}) {
  const res = spawnSync(process.execPath, [PUBLISH_MJS, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    windowsHide: true
  });
  return {
    exitCode: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim()
  };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function snapshotTree(rootDir) {
  const out = [];
  function walk(dir, rel) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const abs = path.join(dir, ent.name);
      const name = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        out.push({ name, type: "dir" });
        walk(abs, name);
      } else if (ent.isFile()) {
        const st = fs.statSync(abs);
        const sha = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
        out.push({ name, type: "file", size: st.size, mtimeMs: st.mtimeMs, sha });
      }
    }
  }
  walk(rootDir, "");
  return out;
}

test("maskCodeComments preserves line numbers, skips strings and regex literals, and collects comments", () => {
  const src = [
    "// MIT License https://opensource.org/licenses/MIT",
    'const api = "https://keep.example.com/a//not-comment";',
    "const re = /https?:\\/\\//g; /* block https://license.example.com/doc */",
    "const tail = 42;"
  ].join("\n");
  const { masked, maskedNoStrings, comments } = maskCodeComments(src, "js");
  assert.equal(masked.split("\n").length, src.split("\n").length);
  assert.equal(maskedNoStrings.split("\n").length, src.split("\n").length);
  assert.ok(masked.includes('"https://keep.example.com/a//not-comment"'));
  assert.ok(maskedNoStrings.includes(`"${" ".repeat("https://keep.example.com/a//not-comment".length)}"`));
  assert.equal(maskedNoStrings.includes("keep.example.com"), false);
  assert.ok(masked.includes("/https?:\\/\\//g"));
  assert.ok(maskedNoStrings.includes("/https?:\\/\\//g"));
  assert.equal(masked.includes("MIT License"), false);
  assert.equal(masked.includes("license.example.com"), false);
  assert.equal(comments.length, 2);
  assert.equal(comments[0].line, 1);
  assert.equal(comments[1].line, 3);
});

test("maskCodeComments maskedNoStrings suppresses i18n false positives while keeping real ESM hits", () => {
  const tmp = makeTempDir("amp-doctor-esm-strings-");
  try {
    fs.writeFileSync(
      path.join(tmp, "index.html"),
      '<!doctype html><html><body><script src="./i18n.js"></script><script src="./mod1.js"></script><script src="./mod2.js"></script><script src="./mod3.js"></script><script src="./wasm-inline.js"></script></body></html>',
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, "i18n.js"),
      [
        'window.TEXT = { a: "Trade import volume +10%", b: "export default config" };',
        'window.TPL = `Dealmaker import bonus and export default hint`;',
        'window.NOTE = "do not call eval() or fetch() or WebAssembly.instantiate() here";'
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(tmp, "mod1.js"), 'import x from "./i18n.js"; console.log(x);', "utf8");
    fs.writeFileSync(path.join(tmp, "mod2.js"), 'import "./i18n.js";', "utf8");
    fs.writeFileSync(path.join(tmp, "mod3.js"), "export const y = 1;", "utf8");
    fs.writeFileSync(
      path.join(tmp, "wasm-inline.js"),
      'window.WASM_B64 = "AGFzbQEAAAABBgFgAX8BfwMCAQAHBwEDZm9vAAACgkEAEEAGws=";',
      "utf8"
    );

    const res = runCli(["doctor", "--project", tmp, "--platforms", "xiaohongshu-widget", "--json"]);
    assert.equal(res.exitCode, 0);
    const report = JSON.parse(res.stdout);
    const esmFiles = report.findings
      .filter((f) => f.id === "XHS_ES_MODULE_UNSUPPORTED")
      .map((f) => f.file)
      .sort();
    assert.deepEqual(esmFiles, ["mod1.js", "mod2.js", "mod3.js"]);
    assert.equal(report.findings.some((f) => f.id === "XHS_DYNAMIC_CODE_EXEC"), false);
    assert.equal(report.findings.some((f) => f.id === "DYNAMIC_NETWORK_API"), false);
    const wasmFiles = report.findings
      .filter((f) => f.id === "XHS_WASM_UNSUPPORTED")
      .map((f) => f.file);
    assert.deepEqual(wasmFiles, ["wasm-inline.js"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("douyin-interact-bridge-sdk.js is treated as CLI-injected info for douyin-xiaozhan and missing error for other H5 platforms", () => {
  const tmp = makeTempDir("amp-doctor-dy-sdk-");
  try {
    fs.mkdirSync(path.join(tmp, "scenes"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "index.html"),
      '<!doctype html><html><head><script src="douyin-interact-bridge-sdk.js"></script></head><body><canvas></canvas></body></html>',
      "utf8"
    );
    fs.writeFileSync(path.join(tmp, "scenes", "feed.js"), "console.log('feed');", "utf8");
    fs.writeFileSync(path.join(tmp, "scenes", "detail.js"), "console.log('detail');", "utf8");

    const dyRes = runCli(["doctor", "--project", tmp, "--platforms", "douyin-xiaozhan", "--json"]);
    assert.equal(dyRes.exitCode, 0);
    const dyReport = JSON.parse(dyRes.stdout);
    assert.equal(dyReport.structure.missingAssetCount, 0);
    assert.notEqual(dyReport.platforms[0].status, "blocked");
    assert.equal(dyReport.platforms[0].status, "pass");
    assert.ok(dyReport.findings.some((f) => f.id === "DOUYIN_CLI_INJECTED_SDK" && f.severity === "info" && f.autoFixable === true));
    assert.equal(dyReport.findings.some((f) => f.id === "MISSING_RESOURCE"), false);

    const itchRes = runCli(["doctor", "--project", tmp, "--platforms", "itch-io", "--json"]);
    assert.equal(itchRes.exitCode, 0);
    const itchReport = JSON.parse(itchRes.stdout);
    assert.equal(itchReport.structure.missingAssetCount, 1);
    assert.equal(itchReport.platforms[0].status, "blocked");
    assert.ok(itchReport.findings.some((f) => f.id === "MISSING_RESOURCE" && f.severity === "error" && f.evidence.includes("douyin-interact-bridge-sdk.js")));
    assert.equal(itchReport.findings.some((f) => f.id === "DOUYIN_CLI_INJECTED_SDK"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Eonvale-style project diagnosis scopes to dist/, separates comment URLs, suggests relative fix, and classifies platforms", () => {
  const tmp = makeTempDir("amp-doctor-eonvale-");
  const proj = path.join(tmp, "eonvale");
  const dist = path.join(proj, "dist");
  const evolve = path.join(dist, "evolve");
  const lib = path.join(dist, "lib");
  const src = path.join(proj, "src");

  try {
    fs.mkdirSync(evolve, { recursive: true });
    fs.mkdirSync(lib, { recursive: true });
    fs.mkdirSync(src, { recursive: true });

    // Noise outside dist/
    fs.writeFileSync(path.join(src, "ignored.js"), "fetch('https://dev-noise.example.com/x');", "utf8");
    fs.writeFileSync(path.join(proj, "old-release.zip"), Buffer.alloc(48 * 1024, 0x55));
    fs.writeFileSync(path.join(proj, "DESIGN.md"), "# 星谷纪元 · Eonvale\n\nH5 Canvas game.\n", "utf8");

    // dist/ files
    fs.writeFileSync(
      path.join(dist, "index.html"),
      [
        "<!doctype html><html><head>",
        '<link rel="stylesheet" href="./evolve/evolve.css">',
        "</head><body>",
        '<canvas id="game"></canvas>',
        '<iframe id="engine" src="./sub.html"></iframe>',
        '<a href="https://example.org/about">About</a>',
        '<script src="./app.js"></script>',
        "</body></html>"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(dist, "sub.html"), "<!doctype html><html><body>Sub</body></html>", "utf8");
    fs.writeFileSync(path.join(dist, "help.html"), "<!doctype html><html><body>Help</body></html>", "utf8");
    fs.writeFileSync(path.join(lib, "noise.png"), "PNG_DATA", "utf8");
    fs.writeFileSync(path.join(dist, "core.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    const cssPath = path.join(evolve, "evolve.css");
    fs.writeFileSync(cssPath, ".bg { background: url(/lib/noise.png); }\n", "utf8");
    fs.writeFileSync(
      path.join(dist, "app.js"),
      [
        "/* MIT https://opensource.org/licenses/MIT */",
        "// Apache https://www.apache.org/licenses/LICENSE-2.0",
        "const w = new Worker('./worker.js');",
        "const s = localStorage.getItem('save');",
        "console.log(w, s);"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(dist, "worker.js"), "self.onmessage = () => {};", "utf8");

    // Before fix: RESOURCE_ROOT_ABSOLUTE should be reported at dist/evolve/evolve.css:1
    const res1 = runCli(["doctor", "--project", proj, "--preset", "all", "--json"]);
    assert.equal(res1.exitCode, 0);
    const r1 = JSON.parse(res1.stdout);
    assert.equal(r1.ok, true);
    assert.equal(r1.mode, "project-doctor");
    assert.equal(r1.readOnly, true);
    assert.equal(r1.project.webRoot, "dist");
    assert.equal(r1.project.fileCount, 8);
    assert.equal(r1.structure.htmlFileCount, 3);
    assert.equal(r1.structure.iframeCount, 1);
    assert.equal(r1.structure.wasmCount, 1);
    assert.equal(r1.structure.workerCount, 1);
    assert.equal(r1.externalResources.commentUrlCount, 2);
    assert.equal(r1.externalResources.resourceUrlCount, 0);
    assert.equal(r1.externalResources.outboundLinkCount, 1);

    const rootAbs = r1.findings.find((f) => f.id === "RESOURCE_ROOT_ABSOLUTE");
    assert.ok(rootAbs);
    assert.equal(rootAbs.severity, "error");
    assert.equal(rootAbs.file, "dist/evolve/evolve.css");
    assert.equal(rootAbs.line, 1);
    assert.ok(rootAbs.suggestedFix.includes("url(../lib/noise.png)"));
    assert.equal(r1.priorities[0].id, "RESOURCE_ROOT_ABSOLUTE");

    // Fix the single CSS root-absolute path and re-diagnose
    fs.writeFileSync(cssPath, ".bg { background: url(../lib/noise.png); }\n", "utf8");
    const res2 = runCli([
      "doctor",
      "--project", proj,
      "--platforms", "itch-io,taptap-play,crazygames,youtube-playables,douyin-xiaozhan,xiaohongshu-widget,wechat-minigame,roblox-build,douyin-interest-card",
      "--json"
    ]);
    assert.equal(res2.exitCode, 0);
    const r2 = JSON.parse(res2.stdout);
    assert.equal(r2.structure.missingAssetCount, 0);
    assert.equal(r2.structure.rootAbsoluteCount, 0);

    const byId = new Map(r2.platforms.map((p) => [p.id, p]));
    assert.equal(byId.get("itch-io").status, "pass");
    assert.equal(byId.get("taptap-play").status, "pass");
    assert.equal(byId.get("crazygames").status, "pass");
    assert.equal(byId.get("youtube-playables").status, "warning");
    assert.equal(byId.get("douyin-xiaozhan").status, "warning");
    assert.equal(byId.get("douyin-xiaozhan").label, "需要场景改造");
    assert.equal(byId.get("wechat-minigame").status, "warning");
    assert.equal(byId.get("wechat-minigame").label, "需要运行时迁移");
    assert.equal(byId.get("xiaohongshu-widget").status, "blocked");
    assert.equal(byId.get("xiaohongshu-widget").label, "需要架构改造");
    assert.equal(byId.get("roblox-build").status, "unsupported");
    assert.equal(byId.get("douyin-interest-card").status, "unsupported");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("multi-issue non-throwing scan detects case mismatch, missing assets, >1MB Bilibili HTML, XHS CSP/module/inline, and incomplete YouTube SDK", () => {
  const tmp = makeTempDir("amp-doctor-multi-");
  try {
    fs.mkdirSync(path.join(tmp, "assets"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "assets", "star.png"), "IMG", "utf8");
    fs.writeFileSync(path.join(tmp, "assets", "a.js"), "export const x = 1;", "utf8");
    fs.writeFileSync(path.join(tmp, "assets", "b.js"), "console.log('b');", "utf8");

    const padding = " ".repeat(1024 * 1024 + 64);
    const html = [
      "<!doctype html><html><head>",
      '<script src="https://www.youtube.com/game_api/v1"></script>',
      '<link rel="icon" href="./assets/Star.png">',
      '<link rel="stylesheet" href="./assets/missing.css">',
      '<script src="/assets/b.js"></script>',
      '<script src="/assets/a.js"></script>',
      "</head><body>",
      '<button onclick="go()">Go</button>',
      '<script type="module">import { x } from "./assets/a.js"; console.log(x);</script>',
      "<script>window.classic = 1; ytgame.game.firstFrameReady();</script>",
      `<!-- ${padding} -->`,
      "</body></html>"
    ].join("\n");
    fs.writeFileSync(path.join(tmp, "index.html"), html, "utf8");

    const res = runCli(["doctor", "--project", tmp, "--preset", "all", "--json"]);
    assert.equal(res.exitCode, 0);
    const report = JSON.parse(res.stdout);

    const missing = report.findings.filter((f) => f.id === "MISSING_RESOURCE");
    assert.equal(missing.length, 2);
    assert.ok(missing.some((f) => f.advice.includes("assets/star.png")));
    assert.ok(missing.some((f) => f.evidence.includes("missing.css")));

    const rootAbs = report.findings.filter((f) => f.id === "RESOURCE_ROOT_ABSOLUTE");
    assert.equal(rootAbs.length, 2);

    assert.ok(report.findings.some((f) => f.id === "BILIBILI_ENTRY_HTML_OVER_1MB" && f.severity === "error"));
    assert.ok(report.findings.some((f) => f.id === "XHS_ES_MODULE_UNSUPPORTED" && f.severity === "error"));
    assert.ok(report.findings.some((f) => f.id === "XHS_INLINE_EVENT_HANDLER" && f.severity === "warning"));
    assert.ok(report.findings.some((f) => f.id === "XHS_INLINE_CLASSIC_SCRIPT" && f.severity === "info" && f.autoFixable === true));
    assert.ok(report.findings.some((f) => f.id === "YOUTUBE_SDK_INCOMPLETE" && f.severity === "error"));
    assert.equal(report.findings.some((f) => f.id === "YOUTUBE_READY_MISSING"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("doctor --project is strictly read-only in both human and JSON modes", () => {
  const tmp = makeTempDir("amp-doctor-ro-");
  try {
    fs.writeFileSync(path.join(tmp, "index.html"), "<!doctype html><html><body><canvas></canvas><script>console.log(1);</script></body></html>", "utf8");
    const before = snapshotTree(tmp);

    const rJson = runCli(["doctor", "--project", tmp, "--preset", "all", "--json"]);
    assert.equal(rJson.exitCode, 0);
    const rHuman = runCli(["doctor", "--project", tmp, "--preset", "all"]);
    assert.equal(rHuman.exitCode, 0);
    assert.ok(rHuman.stdout.includes("EasyGame Project Doctor"));
    assert.ok(rHuman.stdout.includes("多平台适配建议"));

    const after = snapshotTree(tmp);
    assert.deepEqual(after, before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI compatibility, invalid flag guards, unbuilt repos, and non-H5 Roblox projects", () => {
  // 1. Existing host doctor output remains unchanged
  const hostDoc = runCli(["doctor", "--json"]);
  assert.equal(hostDoc.exitCode, 0);
  const hostData = JSON.parse(hostDoc.stdout);
  assert.ok(hostData.nodeVersion);
  assert.ok(Array.isArray(hostData.platforms));
  assert.equal(hostData.mode, undefined);

  // 2. Missing value after --project fails with exit 2
  const badFlag = runCli(["doctor", "--project", "--json"]);
  assert.equal(badFlag.exitCode, 2);
  assert.equal(JSON.parse(badFlag.stdout).ok, false);

  const tmp = makeTempDir("amp-doctor-edge-");
  const unbuilt = path.join(tmp, "unbuilt");
  const rbx = path.join(tmp, "rbx");
  try {
    fs.mkdirSync(path.join(unbuilt, "src"), { recursive: true });
    fs.writeFileSync(path.join(unbuilt, "package.json"), JSON.stringify({ scripts: { build: "vite build" } }), "utf8");

    // 3. --auth and --environment with --project rejected
    const conflict = runCli(["doctor", "--project", unbuilt, "--auth", "--json"]);
    assert.equal(conflict.exitCode, 2);
    assert.equal(JSON.parse(conflict.stdout).ok, false);
    const envConflict = runCli(["doctor", "--project", unbuilt, "--environment", "--json"]);
    assert.equal(envConflict.exitCode, 2);
    assert.equal(JSON.parse(envConflict.stdout).ok, false);

    // 4. Positional directory form works and reports unknown for unbuilt repo
    const posRes = runCli(["doctor", unbuilt, "--preset", "all", "--json"]);
    assert.equal(posRes.exitCode, 0);
    const posReport = JSON.parse(posRes.stdout);
    assert.equal(posReport.project.detectedKind, "unknown");
    assert.ok(posReport.findings.some((f) => f.id === "PROJECT_ENTRY_UNRECOGNIZED"));
    assert.ok(posReport.platforms.every((p) => p.status === "unknown"));

    // 5. Roblox .rbxl project marks roblox-build pass and H5 platforms unsupported
    fs.mkdirSync(rbx, { recursive: true });
    fs.writeFileSync(path.join(rbx, "world.rbxl"), "<roblox/>", "utf8");
    const rbxRes = runCli(["doctor", "--project", rbx, "--platforms", "roblox-build,itch-io,xiaohongshu-widget", "--json"]);
    assert.equal(rbxRes.exitCode, 0);
    const rbxReport = JSON.parse(rbxRes.stdout);
    const byId = new Map(rbxReport.platforms.map((p) => [p.id, p]));
    assert.equal(byId.get("roblox-build").status, "pass");
    assert.equal(byId.get("itch-io").status, "unsupported");
    assert.equal(byId.get("xiaohongshu-widget").status, "unsupported");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("smoke diagnostics succeed cleanly on repository example projects", () => {
  for (const name of ["demo-h5", "slime-swell-guangzhou", "slime-swell-zh"]) {
    const dir = path.join(REPO_ROOT, "examples", name);
    const res = runCli(["doctor", "--project", dir, "--preset", "all", "--json"]);
    assert.equal(res.exitCode, 0, name);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true, name);
    assert.equal(report.platforms.length, 18, name);
    assert.equal(report.structure.missingAssetCount, 0, `${name}: unexpected missing assets`);
    const byId = new Map(report.platforms.map((p) => [p.id, p]));
    assert.equal(byId.get("itch-io").status, "pass", name);
    assert.equal(byId.get("taptap-play").status, "pass", name);
    assert.equal(byId.get("roblox-build").status, "unsupported", name);
    if (name === "demo-h5") {
      assert.equal(report.summary.blocked, 0, name);
    } else {
      // slime-swell-* genuinely uses ES modules, which Xiaohongshu offline ZIP containers block
      assert.equal(byId.get("xiaohongshu-widget").status, "blocked", name);
      assert.ok(report.findings.some((f) => f.id === "XHS_ES_MODULE_UNSUPPORTED"), name);
      assert.equal(report.summary.blocked, 1, name);
    }
  }
});

test("Studio GET /api/doctor/project runs read-only diagnostics inside workspace and rejects path traversal", async () => {
  const ws = makeTempDir("amp-studio-doctor-");
  const proj = path.join(ws, "my-game");
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(
    path.join(proj, "index.html"),
    '<!doctype html><html><head><title>Studio Doctor Game</title></head><body><canvas width="360" height="640"></canvas><script src="/broken.js"></script></body></html>',
    "utf8"
  );
  fs.writeFileSync(path.join(proj, "broken.js"), "console.log(1);", "utf8");
  const before = snapshotTree(proj);
  const server = createStudioServer({ workspaceDir: ws, adaptV3: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/doctor/project?projectName=my-game&platforms=itch-io,douyin-xiaozhan,wechat-minigame`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.report.mode, "project-doctor");
    assert.equal(data.report.readOnly, true);
    assert.equal(data.report.platforms.length, 3);
    assert.ok(data.report.findings.some((f) => f.id === "RESOURCE_ROOT_ABSOLUTE"));
    assert.ok(data.report.findings.some((f) => f.id === "DOUYIN_SCENE_SPLIT_MISSING" && f.advice.includes("adapt.mjs build --platforms douyin-xiaozhan")));
    assert.ok(data.report.findings.some((f) => f.id === "WECHAT_RUNTIME_MIGRATION_REQUIRED" && f.advice.includes("adapt.mjs build --platforms wechat-minigame")));
    assert.deepEqual(snapshotTree(proj), before);

    const traversal = await fetch(`http://127.0.0.1:${port}/api/doctor/project?projectName=../outside`);
    assert.equal(traversal.status, 400);
    const badData = await traversal.json();
    assert.equal(badData.ok, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

function makeMinimalPng(width, height) {
  const buf = Buffer.alloc(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test("PR3 Douyin specialized rules detect free-text inputs, landscape Feed button conflict, legacy SDK, and >4MiB first package", () => {
  const tmp = makeTempDir("amp-doctor-dy-deep-");
  try {
    fs.mkdirSync(path.join(tmp, "scenes"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "openplay.json"),
      JSON.stringify({ feedOrientation: "landscape", deviceOrientation: "landscape", customDetailEntryButton: true }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, "index.html"),
      [
        "<!doctype html><html><body>",
        "<canvas></canvas>",
        '<input type="text" placeholder="name">',
        '<input type="hidden" value="ok">',
        '<textarea id="bio"></textarea>',
        '<div contenteditable="true">edit</div>',
        '<div contenteditable="false">readonly</div>',
        '<script src="./scenes/feed.js"></script>',
        "</body></html>"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, "scenes", "feed.js"),
      [
        "dy.deferFeedReady();",
        "dy.enterDetail();",
        "tt.getSystemInfoSync();",
        "openplay.startGame();",
        'const name = window.prompt("昵称");',
        "console.log(name);"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(tmp, "scenes", "detail.js"), "console.log('detail');", "utf8");
    fs.writeFileSync(path.join(tmp, "big.bin"), Buffer.alloc(4 * 1024 * 1024 + 1024, 0x11));

    const res = runCli(["doctor", "--project", tmp, "--platforms", "douyin-xiaozhan", "--json"]);
    assert.equal(res.exitCode, 0);
    const report = JSON.parse(res.stdout);
    const freeInputs = report.findings.filter((f) => f.id === "DOUYIN_FREE_TEXT_INPUT_FORBIDDEN");
    assert.equal(freeInputs.length, 4); // text input, textarea, contenteditable=true, window.prompt()
    const landscape = report.findings.filter((f) => f.id === "DOUYIN_LANDSCAPE_FEED_BUTTON_CONFLICT");
    assert.equal(landscape.length, 2); // openplay.json + dy.enterDetail()
    assert.ok(report.findings.some((f) => f.id === "DOUYIN_DIRECT_HOST_OR_LEGACY_SDK" && f.severity === "warning"));
    assert.ok(report.findings.some((f) => f.id === "DOUYIN_FIRST_PACKAGE_OVER_4MB" && f.severity === "warning"));
    assert.equal(report.platforms[0].status, "blocked");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PR3 Xiaohongshu deep rules, missing config media, asset cropping deduplication, and AI hints", () => {
  const tmp = makeTempDir("amp-doctor-xhs-deep-");
  try {
    fs.mkdirSync(path.join(tmp, "locales"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "index.html"), '<!doctype html><html><body><canvas></canvas><audio src="./locales/bgm.wav"></audio><script src="./app.js"></script></body></html>', "utf8");
    fs.writeFileSync(
      path.join(tmp, "app.js"),
      [
        "xhs.miniTool.submitScore(100);",
        "xhs.AI.createModel('default');",
        "xhs.miniTool.rewardAuthor();",
        "const s = localStorage.getItem('k');",
        "console.log(s);"
      ].join("\n"),
      "utf8"
    );
    // 1.2 MiB wav inside locales/ — must be counted once in croppableBytes
    fs.writeFileSync(path.join(tmp, "locales", "bgm.wav"), Buffer.alloc(1200 * 1024, 0));
    fs.writeFileSync(path.join(tmp, "bad-icon.png"), makeMinimalPng(200, 100));
    fs.writeFileSync(path.join(tmp, "bad-cover.png"), makeMinimalPng(400, 400));
    fs.writeFileSync(
      path.join(tmp, "publish.config.json"),
      JSON.stringify({
        title: "默认标题超过十四个字符的长度限制测试",
        cover: "missing-cover.png",
        platforms: {
          "xiaohongshu-widget": {
            appName: "这是一个明确配置且超过十四个字符的名称",
            slogan: "明确配置且超过十四个字符的一句话简介内容",
            icon: "bad-icon.png",
            cover: "bad-cover.png"
          }
        }
      }),
      "utf8"
    );

    const res = runCli(["doctor", "--project", tmp, "--platforms", "xiaohongshu-widget,youtube-playables,douyin-xiaozhan", "--json"]);
    assert.equal(res.exitCode, 0);
    const report = JSON.parse(res.stdout);

    assert.ok(report.findings.some((f) => f.id === "CONFIG_MEDIA_MISSING" && f.severity === "error" && f.evidence.includes("missing-cover.png")));
    assert.equal(report.findings.filter((f) => f.id === "XHS_SDK_ABILITY_CONFIG_MISMATCH").length, 3);
    assert.equal(report.findings.filter((f) => f.id === "XHS_MEDIA_SPEC_MISMATCH" && f.severity === "error").length, 2);
    assert.equal(report.findings.filter((f) => f.id === "XHS_COPY_LENGTH_LIMIT" && f.severity === "error").length, 2);
    assert.ok(report.findings.some((f) => f.id === "YOUTUBE_AUDIO_LIFECYCLE_HINT" && f.severity === "info"));
    assert.ok(report.findings.some((f) => f.id === "STORAGE_SANDBOX_GUARD_HINT" && f.severity === "info"));
    assert.ok(report.findings.some((f) => f.id === "ASSET_CROPPING_OPPORTUNITY" && f.severity === "info"));
    assert.equal(report.cropping.croppableBytes, 1200 * 1024);
    assert.ok(report.findings.find((f) => f.id === "DOUYIN_SCENE_SPLIT_MISSING")?.advice.includes("adapt.mjs build"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PR3 global XHS defaults emit auto-fixable info (not blocking) and --prompt emits AI Markdown checklist", () => {
  const tmp = makeTempDir("amp-doctor-prompt-");
  try {
    fs.writeFileSync(path.join(tmp, "index.html"), '<!doctype html><html><body><canvas></canvas><iframe src="./sub.html"></iframe></body></html>', "utf8");
    fs.writeFileSync(path.join(tmp, "sub.html"), "<!doctype html><html><body>sub</body></html>", "utf8");
    fs.writeFileSync(path.join(tmp, "cover.png"), makeMinimalPng(640, 360));
    fs.writeFileSync(
      path.join(tmp, "publish.config.json"),
      JSON.stringify({ title: "这是一个全局默认且超过十四个字符的游戏标题测试", summary: "这是一段超过十四个字符的全局默认简介说明文字" }),
      "utf8"
    );

    const badPrompt = runCli(["doctor", "--prompt", "--json"]);
    assert.equal(badPrompt.exitCode, 2);

    const resMd = runCli(["doctor", "--project", tmp, "--platforms", "xiaohongshu-widget", "--prompt"]);
    assert.equal(resMd.exitCode, 0);
    assert.ok(resMd.stdout.includes("# EasyGame 项目适配修复清单"));
    assert.ok(resMd.stdout.includes("XHS_IFRAME_UNSUPPORTED"));
    assert.ok(resMd.stdout.includes("doctor --project"));

    const resJson = runCli(["doctor", "--project", tmp, "--platforms", "xiaohongshu-widget", "--prompt", "--json"]);
    assert.equal(resJson.exitCode, 0);
    const data = JSON.parse(resJson.stdout);
    assert.ok(data.aiFixPrompt.includes("XHS_IFRAME_UNSUPPORTED"));
    const copyInfos = data.findings.filter((f) => f.id === "XHS_COPY_LENGTH_LIMIT");
    assert.equal(copyInfos.length, 2);
    assert.ok(copyInfos.every((f) => f.severity === "info" && f.autoFixable === true));
    const coverInfo = data.findings.find((f) => f.id === "XHS_MEDIA_SPEC_MISMATCH");
    assert.ok(coverInfo && coverInfo.severity === "info" && coverInfo.autoFixable === true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

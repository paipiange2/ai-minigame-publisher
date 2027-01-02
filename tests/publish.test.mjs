import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import vm from "node:vm";
import { inflateRawSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  extractZipSafe,
  inspectImageBasic,
  validateXiaohongshuImage,
  parseRedappOutput,
  validateRedappHelpText
} from "../.agents/skills/easygame/scripts/publish.mjs";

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

async function startTestStudio(t) {
  const { createStudioServer } = await import("../.agents/skills/easygame/scripts/studio.mjs");
  const dir = makeTempDir("easygame-studio-test-");
  const workspace = path.join(dir, "workspace");
  fs.mkdirSync(workspace);
  const server = createStudioServer({
    workspaceDir: workspace,
    settingsPath: path.join(dir, "settings.json"),
    credentialsPath: path.join(dir, "credentials.json")
  });
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const post = (url, data, headers = {}) => fetch(new URL(url, baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl, ...headers },
    body: JSON.stringify(data)
  });
  return { workspace, baseUrl, post };
}

function readZipEntry(zip, name) {
  for (let offset = 0; zip.readUInt32LE(offset) === 0x04034b50;) {
    const method = zip.readUInt16LE(offset + 8);
    const length = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const dataStart = offset + 30 + nameLength + zip.readUInt16LE(offset + 28);
    if (zip.toString("utf8", offset + 30, offset + 30 + nameLength) === name) {
      const bytes = zip.subarray(dataStart, dataStart + length);
      assert.ok(method === 0 || method === 8);
      return (method === 0 ? bytes : inflateRawSync(bytes)).toString("utf8");
    }
    offset = dataStart + length;
  }
  throw new Error(`ZIP entry missing: ${name}`);
}

function playCanvasRound(html, expectedSeconds, { youtube = false, sdkAvailable = true } = {}) {
  const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
  const rules = scripts.find(([, attrs]) => attrs.includes('id="easygame-rules"'));
  assert.ok(rules);
  let tick;
  let pointerDown;
  let restart;
  let frames = 0;
  const listeners = new EventTarget();
  const sdkCalls = [];
  const time = {};
  const score = {};
  const stage = {
    width: 320, height: 420,
    getContext: () => ({ clearRect() {}, beginPath() {}, arc() {}, fill() {}, fillText() { frames++; } }),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 420 }),
    addEventListener: (event, handler) => { assert.equal(event, "pointerdown"); pointerDown = handler; }
  };
  const nodes = {
    stage, time, score,
    "easygame-rules": { textContent: rules[2] },
    restart: { addEventListener: (event, handler) => { assert.equal(event, "click"); restart = handler; } }
  };
  const context = vm.createContext({
    document: Object.assign(listeners, { getElementById: (id) => nodes[id] }),
    Event,
    Math: Object.create(Math, { random: { value: () => 0.5 } }),
    setInterval(handler, ms) { assert.equal(ms, 1000); tick = handler; return 1; },
    clearInterval() { tick = null; }
  });
  const sdkTag = ' src="https://www.youtube.com/game_api/v1"';
  if (youtube) assert.equal(scripts[0]?.[1], sdkTag);
  const recordReady = (method) => {
    sdkCalls.push({ method, frames, seconds: time.textContent, canPlay: Boolean(pointerDown && restart && tick) });
  };
  for (const [, attrs, code] of scripts) {
    if (attrs === sdkTag) {
      assert.ok(youtube);
      if (sdkAvailable) context.ytgame = { game: {
        firstFrameReady: () => recordReady("firstFrameReady"),
        gameReady: () => recordReady("gameReady")
      } };
    } else if (!attrs.includes('type="application/json"')) {
      vm.runInContext(code, context, { timeout: 1000 });
    }
  }
  const hitCenter = () => pointerDown({ clientX: 160, clientY: 210 });
  assert.equal(time.textContent, String(expectedSeconds));
  hitCenter();
  assert.equal(score.textContent, "1");
  for (let second = 0; second < expectedSeconds; second++) tick();
  assert.equal(time.textContent, "0");
  assert.equal(tick, null);
  hitCenter();
  assert.equal(score.textContent, "1");
  restart();
  assert.equal(time.textContent, String(expectedSeconds));
  assert.equal(score.textContent, "0");
  assert.deepEqual(sdkCalls, youtube && sdkAvailable ? [
    { method: "firstFrameReady", frames: 1, seconds: String(expectedSeconds), canPlay: true },
    { method: "gameReady", frames: 1, seconds: String(expectedSeconds), canPlay: true }
  ] : []);
}

test("one Studio gameplay edit reaches and runs in all four Canvas platform ZIPs", async (t) => {
  const { workspace, baseUrl, post } = await startTestStudio(t);
  const projectName = "demo-h5";
  const dir = path.join(workspace, projectName);
  fs.cpSync(path.join(REPO_ROOT, "examples", projectName), dir, { recursive: true });
  const sourcePath = path.join(dir, "index.html");
  const inspect = async () => (await fetch(`${baseUrl}/api/project/inspect?name=${projectName}`)).json();
  const before = await inspect();
  assert.equal(before.canvasRules.roundSeconds, 15);
  playCanvasRound(await (await fetch(before.previewUrl)).text(), 15);
  const edited = await post("/api/project/customize", { projectName, roundSeconds: 23 });
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).canvasRules.roundSeconds, 23);
  const source = fs.readFileSync(sourcePath, "utf8");
  const sourceSha256 = crypto.createHash("sha256").update(source).digest("hex");
  playCanvasRound(await (await fetch((await inspect()).previewUrl)).text(), 23);

  const presentations = {
    "itch-io": "embedded-html5", "taptap-play": "mobile-safe-area", "bilibili-toy": "compact-toy", "youtube-playables": "youtube-embedded"
  };
  const platforms = before.canvasTargets;
  assert.deepEqual(new Set(platforms), new Set(Object.keys(presentations)));
  const packed = await (await post("/api/publish", { projectName, platforms, action: "pack" })).json();
  assert.equal(packed.ok, true);
  assert.equal(packed.report.summary.packaged, 4);
  assert.deepEqual(new Set(packed.report.results.map(({ platformId }) => platformId)), new Set(platforms));
  const zipDigests = new Set();
  for (const { platformId, status, artifact, adaptation, manifestPath, warnings } of packed.report.results) {
    assert.equal(status, "packaged");
    assert.equal(adaptation.sourceSha256, sourceSha256);
    assert.equal(adaptation.rules.roundSeconds, 23);
    const zip = fs.readFileSync(artifact.zipPath);
    const html = readZipEntry(zip, "index.html");
    assert.ok(html.includes(`<meta name="easygame-target" content="${platformId}">`));
    assert.ok(html.includes(`data-easygame-presentation="${presentations[platformId]}"`));
    assert.equal(crypto.createHash("sha256").update(html).digest("hex"), adaptation.entrySha256);
    assert.equal(fs.readFileSync(path.join(adaptation.entryDir, "index.html"), "utf8"), html);
    assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, "utf8")).adaptation, adaptation);
    if (platformId === "bilibili-toy") assert.ok(Buffer.byteLength(html) <= 1024 * 1024);
    const youtube = platformId === "youtube-playables";
    if (youtube) {
      assert.deepEqual(adaptation.sdk, {
        url: "https://www.youtube.com/game_api/v1",
        readyCallbacks: ["ytgame.game.firstFrameReady", "ytgame.game.gameReady"]
      });
      assert.ok(!warnings.some((warning) => warning.includes("ytgame")));
      playCanvasRound(html, 23, { youtube, sdkAvailable: false });
    } else {
      assert.equal(adaptation.sdk, undefined);
      assert.ok(!html.includes("youtube.com/game_api"));
    }
    zipDigests.add(crypto.createHash("sha256").update(zip).digest("hex"));
    playCanvasRound(html, 23, { youtube });
  }
  assert.equal(zipDigests.size, 4);
  assert.equal(fs.readFileSync(sourcePath, "utf8"), source);
  assert.equal((await post("/api/project/restore", { projectName })).status, 200);
  assert.equal((await inspect()).canvasRules.roundSeconds, 15);
});

test("list --json returns all 18 platforms and 9 presets", () => {
  const res = runCli(["list", "--json"]);
  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.platforms.length, 18);
  assert.equal(Object.keys(data.presets).length, 9);
  assert.ok(data.presets["opengame-combo"]);
  assert.ok(data.presets["indie-web"]);
});

test("explicit false and zero do not authorize actions", () => {
  const tmp = makeTempDir("amp-consent-");
  try {
    fs.writeFileSync(path.join(tmp, "index.html"), "<html></html>");
    const base = ["run", tmp, "--platforms", "youtube-playables", "--json"];
    for (const [args, execute, submit] of [
      [[], false, false],
      [["--execute=false", "--confirm-submit=false"], false, false],
      [["--execute=false", "--confirm-submit=true"], false, false],
      [["--execute", "0", "--confirm-submit"], false, false],
      [["--execute", "--confirm-submit", "false"], true, false],
      [["--execute=1", "--confirm-submit=0"], true, false],
      [["--execute", "--confirm-submit"], true, true]
    ]) {
      const result = runCli([...base, ...args]);
      assert.equal(result.exitCode, 0, args.join(" "));
      const report = JSON.parse(result.stdout);
      assert.deepEqual([report.execute, report.confirmSubmit], [execute, submit], args.join(" "));
    }
    for (const args of [["--yes=0"], ["--yes", "FALSE"]]) {
      const setup = runCli(["setup", "--platforms", "youtube-playables", ...args, "--json"]);
      assert.equal(setup.exitCode, 0);
      assert.equal(JSON.parse(setup.stdout).executed, false);
    }

    for (const invalid of [["--execute=maybe"], ["--execute", "--confirm-submit="], ["--execute=false", "--execute"]]) {
      const result = runCli([...base, ...invalid]);
      assert.equal(result.exitCode, 2);
      assert.equal(JSON.parse(result.stdout).ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unknown platform returns exit code 2 with ok:false", () => {
  const tmp = makeTempDir("amp-bad-plat-");
  try {
    fs.writeFileSync(path.join(tmp, "index.html"), "<html></html>", "utf8");
    const res = runCli(["plan", tmp, "--platforms", "does-not-exist", "--json"]);
    assert.equal(res.exitCode, 2);
    const data = JSON.parse(res.stdout);
    assert.equal(data.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("UTF-8 BOM in publish.config.json is handled cleanly and secrets are excluded from ZIP", () => {
  const tmp = makeTempDir("amp-zip-test-");
  const out = path.join(tmp, "out");
  try {
    fs.writeFileSync(path.join(tmp, "index.html"), "<html><script src='https://cdn.example.com/a.js'></script></html>", "utf8");
    fs.writeFileSync(path.join(tmp, "说明.txt"), "中文内容校验", "utf8");
    fs.writeFileSync(path.join(tmp, ".env"), "SECRET=12345", "utf8");
    fs.writeFileSync(path.join(tmp, ".env.local"), "SECRET2=67890", "utf8");
    // Write UTF-8 with BOM explicitly
    fs.writeFileSync(
      path.join(tmp, "publish.config.json"),
      "\uFEFF" + JSON.stringify({ title: "测试 <XSS> 游戏", summary: "简介", version: "1.2.3" }),
      "utf8"
    );

    const res = runCli(["pack", tmp, "--platforms", "youtube-playables,xiaohongshu-widget", "--out", out, "--json"]);
    assert.equal(res.exitCode, 0);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.results.length, 2);

    const yt = report.results.find((r) => r.platformId === "youtube-playables");
    assert.equal(yt.status, "packaged");
    assert.ok(yt.warnings.some((w) => w.includes("ytgame")));
    assert.ok(yt.warnings.some((w) => w.includes("外部 URL")));

    // Verify ZIP header, SHA-256, UTF-8 entry presence, and secret exclusion
    const zipBuf = fs.readFileSync(yt.artifact.zipPath);
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
    const actualSha = crypto.createHash("sha256").update(zipBuf).digest("hex");
    assert.equal(actualSha, yt.artifact.sha256);
    assert.ok(zipBuf.includes(Buffer.from("index.html", "utf8")));
    assert.ok(zipBuf.includes(Buffer.from("说明.txt", "utf8")));
    assert.equal(zipBuf.includes(Buffer.from(".env", "utf8")), false);
    assert.equal(zipBuf.includes(Buffer.from("publish.config.json", "utf8")), false);

    // Verify launchpad HTML XSS escaping & history ledger creation
    const lpHtml = fs.readFileSync(report.launchpadPath, "utf8");
    assert.ok(lpHtml.includes("&lt;XSS&gt;"));
    assert.equal(lpHtml.includes("<XSS>"), false);
    assert.ok(fs.existsSync(report.historyPath));

    // Verify status command reads history ledger cleanly
    const stRes = runCli(["status", out, "--json"]);
    assert.equal(stRes.exitCode, 0);
    const st = JSON.parse(stRes.stdout);
    assert.equal(st.totalRuns, 1);
    assert.equal(st.latest.platforms.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("scan discovers nested multi-project folders and inspect surfaces discoveredSubprojects", () => {
  const tmp = makeTempDir("amp-scan-test-");
  try {
    const p1 = path.join(tmp, "game-h5");
    const p2 = path.join(tmp, "nested", "game-roblox");
    const p3 = path.join(tmp, "card-app", ".dycard");
    fs.mkdirSync(p1, { recursive: true });
    fs.mkdirSync(p2, { recursive: true });
    fs.mkdirSync(p3, { recursive: true });
    fs.writeFileSync(path.join(p1, "index.html"), "<html></html>", "utf8");
    fs.writeFileSync(path.join(p2, "world.rbxl"), "<roblox/>", "utf8");
    fs.writeFileSync(path.join(p3, "project.json"), "{}", "utf8");

    const scanRes = runCli(["scan", tmp, "--json"]);
    assert.equal(scanRes.exitCode, 0);
    const scanData = JSON.parse(scanRes.stdout);
    assert.equal(scanData.count, 3);
    const kinds = new Set(scanData.projects.map((p) => p.detectedKind));
    assert.ok(kinds.has("h5-web"));
    assert.ok(kinds.has("roblox-place"));
    assert.ok(kinds.has("douyin-interest-card"));

    const inspRes = runCli(["inspect", tmp, "--json"]);
    assert.equal(inspRes.exitCode, 0);
    const inspData = JSON.parse(inspRes.stdout);
    assert.equal(inspData.detectedKind, "unknown");
    assert.equal(inspData.discoveredSubprojects.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("roblox-build validates universeId/placeId and missing ROBLOX_API_KEY without network calls", () => {
  const tmp = makeTempDir("amp-rbx-test-");
  const out = path.join(tmp, "out");
  try {
    fs.writeFileSync(path.join(tmp, "demo.rbxl"), "<roblox/>", "utf8");
    fs.writeFileSync(
      path.join(tmp, "publish.config.json"),
      JSON.stringify({ platforms: { "roblox-build": { universeId: "1001", placeId: "2002" } } }),
      "utf8"
    );
    const res = runCli(["run", tmp, "--platforms", "roblox-build", "--out", out, "--json"], {
      env: { ROBLOX_API_KEY: "" }
    });
    assert.equal(res.exitCode, 0);
    const data = JSON.parse(res.stdout);
    assert.equal(data.results[0].status, "needs_env");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("login --dry-run runs safely without launching browsers", () => {
  const res = runCli(["login", "--platforms", "roblox-build,xiaohongshu-widget", "--dry-run", "--json"], {
    env: { ROBLOX_API_KEY: "" }
  });
  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.dryRun, true);
  assert.equal(data.actions.length, 2);
});

test("OpenGame project auto-detection extracts title/summary, flags cover.webp, and packs opengame-combo + new platforms", () => {
  const tmp = makeTempDir("amp-opengame-test-");
  const out = path.join(tmp, "out");
  try {
    fs.writeFileSync(path.join(tmp, "index.html"), "<html><title>Fallback Title</title><body><canvas></canvas></body></html>", "utf8");
    fs.writeFileSync(path.join(tmp, "DESIGN.md"), "# Skyline Courier Remix\n\nFast 3D rooftop delivery arcade game built with OpenGame.\n", "utf8");
    fs.writeFileSync(path.join(tmp, "game.json"), JSON.stringify({ title: "Skyline Courier Remix", description: "3D rooftop delivery remix" }), "utf8");
    fs.writeFileSync(path.join(tmp, "cover.webp"), "RIFFxxxxWEBPVP8 ", "utf8");
    fs.writeFileSync(path.join(tmp, "sdk.js"), "window.OpenGameSDK = {};", "utf8");

    const inspRes = runCli(["inspect", tmp, "--json"]);
    assert.equal(inspRes.exitCode, 0);
    const insp = JSON.parse(inspRes.stdout);
    assert.equal(insp.detectedKind, "h5-web");
    assert.equal(insp.isOpenGame, true);
    assert.equal(insp.inferredTitle, "Skyline Courier Remix");
    assert.equal(insp.inferredSummary, "3D rooftop delivery remix");
    assert.equal(insp.coverCandidate, "cover.webp");
    assert.equal(insp.signals.hasWebpCover, true);
    assert.ok(insp.warnings.some((w) => w.includes("cover.webp")));

    const packRes = runCli([
      "pack",
      tmp,
      "--platforms",
      "itch-io,crazygames,wechat-minigame,telegram-miniapp",
      "--out",
      out,
      "--json"
    ]);
    assert.equal(packRes.exitCode, 0);
    const report = JSON.parse(packRes.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.results.length, 4);

    const itch = report.results.find((r) => r.platformId === "itch-io");
    assert.ok(itch.artifact && fs.existsSync(itch.artifact.zipPath));

    const cg = report.results.find((r) => r.platformId === "crazygames");
    assert.equal(cg.status, "packaged");
    assert.ok(cg.warnings.some((w) => w.includes("CrazyGames SDK")));

    const tg = report.results.find((r) => r.platformId === "telegram-miniapp");
    assert.equal(tg.status, "packaged");
    assert.ok(tg.warnings.some((w) => w.includes("Telegram WebApp SDK")));

    const wx = report.results.find((r) => r.platformId === "wechat-minigame");
    assert.equal(wx.status, "packaged");

    const lpHtml = fs.readFileSync(report.launchpadPath, "utf8");
    assert.ok(lpHtml.includes("Skyline Courier Remix"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("inspect and scan align H5 scope with packaged webRoot while preserving root metadata and cover", () => {
  const tmp = makeTempDir("amp-webroot-scope-");
  const proj = path.join(tmp, "eonvale-like");
  const distDir = path.join(proj, "dist");
  const srcDir = path.join(proj, "src");
  const out = path.join(tmp, "out");
  try {
    fs.mkdirSync(distDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><head><title>Dist Fallback</title></head><body><script src='./app.js'></script></body></html>", "utf8");
    fs.writeFileSync(path.join(distDir, "app.js"), "const cdn = 'https://cdn.example.com/a.js'; console.log(cdn);", "utf8");
    // Root-only development sources and historical archive must NOT count toward inspect/scan/pack
    fs.writeFileSync(
      path.join(srcDir, "dev.ts"),
      [
        "https://dev1.example.com/a",
        "https://dev2.example.com/b",
        "https://dev3.example.com/c",
        "https://dev4.example.com/d",
        "https://dev5.example.com/e"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(proj, "history-backup.zip"), Buffer.alloc(64 * 1024, 0x41));
    fs.writeFileSync(path.join(proj, "DESIGN.md"), "# Eonvale Test\n\nRoot design summary.\n", "utf8");
    fs.writeFileSync(path.join(proj, "cover.png"), makeMinimalPng(256, 256));

    const inspRootRes = runCli(["inspect", proj, "--json"]);
    assert.equal(inspRootRes.exitCode, 0);
    const inspRoot = JSON.parse(inspRootRes.stdout);

    const inspDistRes = runCli(["inspect", distDir, "--json"]);
    assert.equal(inspDistRes.exitCode, 0);
    const inspDist = JSON.parse(inspDistRes.stdout);

    assert.equal(inspRoot.detectedKind, "h5-web");
    assert.equal(inspRoot.entryFile, "dist/index.html");
    assert.equal(inspRoot.webRoot, distDir);
    assert.equal(inspRoot.packageRoot, distDir);
    assert.equal(inspRoot.fileCount, inspDist.fileCount);
    assert.equal(inspRoot.totalBytes, inspDist.totalBytes);
    assert.equal(inspRoot.signals.externalUrlCount, inspDist.signals.externalUrlCount);
    assert.equal(inspRoot.signals.externalUrlCount, 1);
    assert.equal(inspRoot.inferredTitle, "Eonvale Test");
    assert.equal(inspRoot.inferredSummary, "Root design summary.");
    assert.equal(inspRoot.coverCandidate, "cover.png");

    const packRes = runCli(["pack", proj, "--platforms", "crazygames", "--out", out, "--json"]);
    assert.equal(packRes.exitCode, 0);
    const packed = JSON.parse(packRes.stdout).results[0];
    assert.equal(packed.status, "packaged");
    assert.equal(packed.artifact.fileCount, inspRoot.fileCount);
    assert.equal(packed.artifact.rawBytes, inspRoot.totalBytes);

    const scanRes = runCli(["scan", tmp, "--json"]);
    assert.equal(scanRes.exitCode, 0);
    const scanned = JSON.parse(scanRes.stdout);
    assert.equal(scanned.count, 1);
    assert.equal(scanned.projects[0].entryFile, "dist/index.html");
    assert.equal(scanned.projects[0].fileCount, inspRoot.fileCount);
    assert.equal(scanned.projects[0].totalSizeMB, inspRoot.totalSizeMB);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("xhs audit uses webRoot for nested entryDir containing dist/index.html", () => {
  const tmp = makeTempDir("amp-xhs-nested-webroot-");
  const buildDist = path.join(tmp, "build", "dist");
  const outZip = path.join(tmp, "out", "nested-xhs.zip");
  const extractDir = path.join(tmp, "unzipped");
  try {
    fs.mkdirSync(buildDist, { recursive: true });
    fs.writeFileSync(path.join(tmp, "publish.config.json"), JSON.stringify({ entryDir: "build" }), "utf8");
    fs.writeFileSync(path.join(tmp, "build", "build-only.txt"), "do not pack", "utf8");
    fs.writeFileSync(path.join(buildDist, "index.html"), "<!doctype html><html><body><script>window.ok=true;</script></body></html>", "utf8");

    const res = runCli(["xhs", "audit", tmp, "--out", outZip, "--json"]);
    assert.equal(res.exitCode, 0);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.sourceRoot, buildDist);

    const ex = extractZipSafe(fs.readFileSync(outZip), extractDir);
    assert.ok(ex.extractedFiles.includes("index.html"));
    assert.equal(ex.extractedFiles.includes("build-only.txt"), false);
    assert.equal(ex.extractedFiles.includes("dist/index.html"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Studio preview is isolated and formal submission requires a fresh confirmation for the same release", async (t) => {
  const { workspace, baseUrl, post } = await startTestStudio(t);
  for (const name of ["demo", "other"]) {
    const dir = path.join(workspace, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Demo</title>");
    fs.writeFileSync(path.join(dir, "publish.config.json"), JSON.stringify({ title: "Saved title", version: "1.2.3" }));
  }
  const input = { projectName: "demo", platforms: ["crazygames"] };
  const inspected = await (await fetch(`${baseUrl}/api/project/inspect?name=demo`)).json();
  const previewOrigin = new URL(inspected.previewUrl).origin;
  assert.notEqual(previewOrigin, baseUrl);
  const preview = await fetch(inspected.previewUrl);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("content-security-policy"), /sandbox allow-scripts/);
  assert.match(await preview.text(), /<title>Demo<\/title>/);
  assert.equal((await fetch(new URL(new URL(inspected.previewUrl).pathname, baseUrl))).status, 404);
  assert.equal((await fetch(`${previewOrigin}/api/state`)).status, 404);
  assert.equal((await post(`${previewOrigin}/api/publish`, input)).status, 405);
  assert.equal((await post("/api/publish", input, { Origin: previewOrigin })).status, 403);
  assert.equal((await post("/api/publish/prepare", input, { Origin: previewOrigin })).status, 403);
  assert.equal((await post("/api/publish", input, { "Content-Type": "text/plain" })).status, 415);

  const prepare = async () => {
    const response = await post("/api/publish/prepare", input);
    assert.equal(response.status, 200);
    return response.json();
  };
  // A manual ZIP platform exercises the complete submission flow without remote calls.
  const submit = (confirmationToken, overrides = {}) => post("/api/publish", {
    ...input, action: "submit", confirmationToken, ...overrides
  });
  assert.equal((await submit()).status, 409);
  assert.equal((await submit((await prepare()).confirmationToken, { platforms: ["crazygames", "wechat-minigame"] })).status, 409);
  assert.equal((await submit((await prepare()).confirmationToken, { projectName: "other" })).status, 409);

  const oldContent = await prepare();
  const entry = path.join(workspace,'demo','index.html');
  const bytes = fs.readFileSync(entry);
  fs.appendFileSync(entry,'<!-- changed -->');
  assert.equal((await submit(oldContent.confirmationToken)).status,409);
  fs.writeFileSync(entry,bytes);
  const stale = await prepare();
  const configFile = path.join(workspace, "demo", "publish.config.json");
  fs.writeFileSync(configFile, JSON.stringify({ title: "Saved title", version: "1.2.4" }));
  assert.equal((await submit(stale.confirmationToken)).status, 409);
  assert.equal(fs.existsSync(path.join(workspace, "demo", "dist-publish")), false);

  const fresh = await prepare();
  assert.equal(fresh.details.title, "Saved title");
  assert.equal(fresh.details.version, "1.2.4");
  assert.deepEqual(fresh.details.platforms.map(({ id }) => id), input.platforms);
  const result = await (await submit(fresh.confirmationToken)).json();
  assert.equal(result.ok, true);
  assert.equal(result.report.confirmSubmit, true);
  assert.equal(result.report.results[0].status, "packaged");
  assert.equal(new URL(result.launchpadUrl).origin, previewOrigin);
  assert.equal((await submit(fresh.confirmationToken)).status, 409);
});

test("Studio previews dist and configured HTML entries with relative assets and packs the same files", async (t) => {
  const { workspace, baseUrl, post } = await startTestStudio(t);
  for (const [name, folder, entryDir] of [["group/dist-game", "dist"], ["configured", "build output", "build output"], ["nested-dist", "build/dist", "build"]]) {
    const projectDir = path.join(workspace, name);
    const webDir = path.join(projectDir, folder);
    fs.mkdirSync(path.join(webDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(webDir, "index.html"), '<!doctype html><title>Build</title><script type="module" src="./assets/game.js"></script>');
    fs.writeFileSync(path.join(webDir, "assets", "game.js"), "export const playable = true;");
    fs.writeFileSync(path.join(projectDir, "source-only.txt"), "outside the build");
    if (entryDir) fs.writeFileSync(path.join(projectDir, "publish.config.json"), JSON.stringify({ entryDir }));

    const inspection = await (await fetch(`${baseUrl}/api/project/inspect?name=${encodeURIComponent(name)}`)).json();
    const page = await fetch(inspection.previewUrl);
    assert.equal(page.status, 200);
    const [, scriptSrc] = (await page.text()).match(/src="([^"]+)"/);
    const script = await fetch(new URL(scriptSrc, page.url));
    assert.equal(script.status, 200, `Relative asset from ${page.url}: ${script.url}`);
    assert.match(script.headers.get("content-type"), /javascript/);
    assert.equal(await script.text(), "export const playable = true;");

    const pack = await (await post("/api/publish", { projectName: name, platforms: ["crazygames"] })).json();
    assert.equal(pack.ok, true);
    const zip = fs.readFileSync(pack.report.results[0].artifact.zipPath);
    assert.ok(zip.includes(Buffer.from("assets/game.js")));
    assert.equal(zip.includes(Buffer.from("dist/index.html")), false);
    assert.equal(zip.includes(Buffer.from("source-only.txt")), false);
  }
});

test("Studio restores original publish fields while keeping later platform and cover settings", async (t) => {
  const { workspace, baseUrl, post } = await startTestStudio(t);
  const dir = path.join(workspace, "demo");
  fs.mkdirSync(dir);
  const originalHtml = "<!doctype html><html><head><title>Original HTML</title></head><body>Game</body></html>";
  fs.writeFileSync(path.join(dir, "index.html"), originalHtml);
  const configFile = path.join(dir, "publish.config.json");
  const original = { title: "Original publish title", summary: "Original summary", version: "1.2.0" };
  fs.writeFileSync(configFile, JSON.stringify(original));
  for (const title of ["First edit", "Second edit"]) {
    const changed = await post("/api/project/customize", {
      projectName: "demo", title, summary: "New summary", version: "2.0.0", accentColor: "#ff00aa", bannerText: "New banner"
    });
    assert.equal(changed.status, 200);
  }
  const later = { platforms: { "itch-io": { target: "creator/new-game" } }, cover: "cover.png" };
  fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(configFile, "utf8")), ...later }));
  const restored = await (await post("/api/project/restore", { projectName: "demo" })).json();
  assert.equal(restored.restoredPublishFields, true);
  assert.equal(fs.readFileSync(path.join(dir, "index.html"), "utf8"), originalHtml);
  const inspected = await (await fetch(`${baseUrl}/api/project/inspect?name=demo`)).json();
  assert.deepEqual(inspected.config, { ...original, ...later });
  const prepared = await (await post("/api/publish/prepare", { projectName: "demo", platforms: ["crazygames"] })).json();
  assert.equal(prepared.details.title, original.title);
});

test("Studio preserves publish metadata when a legacy backup has no original fields", async (t) => {
  const { workspace, post } = await startTestStudio(t);
  const dir = path.join(workspace, "legacy");
  const backup = path.join(dir, ".studio-backup");
  fs.mkdirSync(backup, { recursive: true });
  fs.writeFileSync(path.join(backup, "index.html"), "<!doctype html><title>Original game</title>");
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Edited game</title>");
  const configFile = path.join(dir, "publish.config.json");
  fs.writeFileSync(configFile, JSON.stringify({ title: "Already edited" }));
  assert.equal((await post("/api/project/customize", { projectName: "legacy", title: "Second edit" })).status, 200);
  const restored = await (await post("/api/project/restore", { projectName: "legacy" })).json();
  assert.equal(restored.restoredPublishFields, false);
  assert.match(fs.readFileSync(path.join(dir, "index.html"), "utf8"), /Original game/);
  assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).title, "Second edit");
});

test("Studio HTTP server supports curated catalog, no-LLM customize/cover/restore, masked LLM config, and publish pack", async () => {
  const { createStudioServer, migrateLegacyUserData } = await import("../.agents/skills/easygame/scripts/studio.mjs");
  const tmpWs = makeTempDir("amp-studio-ws-");
  const tmpCfgDir = makeTempDir("amp-studio-cfg-");
  const settingsPath = path.join(tmpCfgDir, "studio-settings.json");
  const credentialsPath = path.join(tmpCfgDir, "platform-credentials.json");

  const gameDir = path.join(tmpWs, "demo-opengame");
  fs.mkdirSync(gameDir, { recursive: true });
  fs.writeFileSync(path.join(gameDir, "index.html"), "<!doctype html><html><head><title>Orig</title></head><body><canvas></canvas></body></html>", "utf8");
  fs.writeFileSync(path.join(gameDir, "game.json"), JSON.stringify({ title: "Orig Game", description: "Orig Desc" }), "utf8");
  fs.writeFileSync(path.join(gameDir, "DESIGN.md"), "# Orig Game\n\nTest OpenGame template.\n", "utf8");
  fs.writeFileSync(path.join(gameDir, "cover.webp"), "RIFFxxxxWEBPVP8 ", "utf8");

  const server = createStudioServer({ workspaceDir: tmpWs, settingsPath, credentialsPath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. UI HTML
    const uiRes = await fetch(`${baseUrl}/`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.ok(uiHtml.includes("AI 小游戏一键发布工作台"));
    assert.ok(uiHtml.includes("https://github.com/paipiange2/easygame"));
    assert.ok(uiHtml.includes("copySharePromptBtn"));

    // 2. State endpoint: 36 featured templates, 18 platforms, 9 presets, zero-LLM default
    const st = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(st.ok, true);
    assert.equal(st.featured.templates.length, 36);
    assert.equal(st.platforms.length, 18);
    assert.equal(Object.keys(st.presets).length, 9);
    assert.equal(st.llm.hasApiKey, false);
    assert.equal(st.projects.length, 1);

    // 3. Zero-LLM customize + live preview + backup creation
    const cust = await (await fetch(`${baseUrl}/api/project/customize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectName: "demo-opengame",
        title: "霓虹改版 3D",
        summary: "零大模型改皮测试",
        version: "1.1.0",
        accentColor: "#ff00aa",
        bannerText: "原创改版"
      })
    })).json();
    assert.equal(cust.ok, true);
    assert.equal(cust.hasBackup, true);

    const inspected = await (await fetch(`${baseUrl}/api/project/inspect?name=demo-opengame`)).json();
    const prevHtml = await (await fetch(inspected.previewUrl)).text();
    assert.ok(prevHtml.includes("<title>霓虹改版 3D</title>"));
    assert.ok(prevHtml.includes("原创改版"));

    // 4. Cover PNG save via Data URL (browser WebP->PNG path)
    const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const cov = await (await fetch(`${baseUrl}/api/project/cover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectName: "demo-opengame", dataUrl: `data:image/png;base64,${tinyPngB64}` })
    })).json();
    assert.equal(cov.ok, true);
    assert.equal(cov.coverFile, "cover.png");
    assert.ok(fs.existsSync(path.join(gameDir, "cover.png")));

    // 5. Publish pack via Studio API & ensure .studio-backup is excluded from ZIP
    const pub = await (await fetch(`${baseUrl}/api/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectName: "demo-opengame", platforms: ["crazygames", "telegram-miniapp"], action: "pack" })
    })).json();
    assert.equal(pub.ok, true);
    assert.equal(pub.report.results.length, 2);
    const cgZip = fs.readFileSync(pub.report.results[0].artifact.zipPath);
    assert.equal(cgZip.includes(Buffer.from(".studio-backup", "utf8")), false);

    const lpRes = await fetch(pub.launchpadUrl);
    assert.equal(lpRes.status, 200);
    assert.ok((await lpRes.text()).includes("霓虹改版 3D"));

    // 6. Restore original backup
    const rest = await (await fetch(`${baseUrl}/api/project/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectName: "demo-opengame" })
    })).json();
    assert.equal(rest.ok, true);
    assert.equal(rest.restoredPublishFields, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(gameDir, "publish.config.json"), "utf8")), { cover: "cover.png" });
    assert.ok(fs.readFileSync(path.join(gameDir, "index.html"), "utf8").includes("<title>Orig</title>"));

    // 7. Optional LLM config: key is persisted locally & strictly masked in API responses
    const llmSave = await (await fetch(`${baseUrl}/api/llm/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", apiKey: "testkey_1234567890" })
    })).json();
    assert.equal(llmSave.ok, true);
    assert.equal(llmSave.llm.hasApiKey, true);
    assert.equal(llmSave.llm.apiKeyMasked, "test****7890");
    assert.equal("apiKey" in llmSave.llm, false);

    // 8. Visual platform credentials vault (masked secrets + injected into doctor)
    const credSave = await (await fetch(`${baseUrl}/api/credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        robloxApiKey: "rbx_secret_99887766",
        robloxUniverseId: "111",
        robloxPlaceId: "222",
        itchApiKey: "itch_secret_11223344",
        itchTarget: "demo/game:html5",
        taptapDevId: "9001"
      })
    })).json();
    assert.equal(credSave.ok, true);
    assert.equal(credSave.credentials.hasRobloxApiKey, true);
    assert.equal(credSave.credentials.robloxApiKeyMasked, "rbx_****7766");
    assert.equal("robloxApiKey" in credSave.credentials, false);
    assert.equal(credSave.credentials.itchTarget, "demo/game:html5");

    // 9. Single-platform visual login responses (web portal & already-logged-in key vault)
    const webLogin = await (await fetch(`${baseUrl}/api/platform/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platformId: "youtube-playables" })
    })).json();
    assert.equal(webLogin.ok, true);
    assert.equal(webLogin.mode, "web_portal");

    const rbxLogin = await (await fetch(`${baseUrl}/api/platform/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platformId: "roblox-build" })
    })).json();
    assert.equal(rbxLogin.ok, true);
    assert.equal(rbxLogin.alreadyLoggedIn, true);

    // 10. Visual AI connection test + custom model list fetch against local mock OpenAI server
    const mockLlm = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/v1/models") {
        return res.end(JSON.stringify({ data: [{ id: "custom-model-a" }, { id: "custom-model-b" }] }));
      }
      res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
    });
    await new Promise((resolve) => mockLlm.listen(0, "127.0.0.1", resolve));
    try {
      const llmPort = mockLlm.address().port;
      const customSave = await (await fetch(`${baseUrl}/api/llm/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, provider: "custom", baseUrl: `http://127.0.0.1:${llmPort}/v1`, model: "custom-model-a", apiKey: "custom_relay_key_99" })
      })).json();
      assert.equal(customSave.ok, true);
      assert.equal(customSave.llm.provider, "custom");
      assert.equal(customSave.llm.model, "custom-model-a");

      const modelsRes = await (await fetch(`${baseUrl}/api/llm/models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      })).json();
      assert.equal(modelsRes.ok, true);
      assert.equal(modelsRes.count, 2);
      assert.ok(modelsRes.models.includes("custom-model-a"));

      const testRes = await (await fetch(`${baseUrl}/api/llm/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      })).json();
      assert.equal(testRes.ok, true);
      assert.equal(testRes.reply, "OK");
    } finally {
      await new Promise((resolve) => mockLlm.close(resolve));
    }

    // 11. Workspace directory switch
    const altWs = makeTempDir("amp-alt-ws-");
    try {
      const sw = await (await fetch(`${baseUrl}/api/workspace/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folderPath: altWs })
      })).json();
      assert.equal(sw.ok, true);
      assert.equal(sw.workspaceDir, path.resolve(altWs));
    } finally {
      fs.rmSync(altWs, { recursive: true, force: true });
    }

    // 12. Path traversal defense
    const badRes = await fetch(`${baseUrl}/api/project/customize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectName: "../escape", title: "Hack" })
    });
    assert.equal(badRes.status, 400);

    // 13. Legacy ~/.ai-minigame-publisher -> ~/.easygame auto-migration
    const legDir = makeTempDir("amp-legacy-data-");
    const newDir = makeTempDir("amp-new-data-");
    try {
      fs.writeFileSync(path.join(legDir, "studio-settings.json"), JSON.stringify({ enabled: true, model: "deepseek-chat" }), "utf8");
      fs.writeFileSync(path.join(legDir, "platform-credentials.json"), JSON.stringify({ taptapDevId: "7788" }), "utf8");
      const migrated = migrateLegacyUserData(newDir, legDir);
      assert.equal(migrated.length, 2);
      assert.equal(JSON.parse(fs.readFileSync(path.join(newDir, "platform-credentials.json"), "utf8")).taptapDevId, "7788");
    } finally {
      fs.rmSync(legDir, { recursive: true, force: true });
      fs.rmSync(newDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpCfgDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Xiaohongshu Minitool (redapp CLI + minitool-zip-builder) Tests
// ============================================================================

function makeMinimalPng(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function makeRawStoredZip(entries) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc = (b) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i += 1) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const sum = crc(body);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(body.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, body);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(body.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + body.length;
  }
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, eocd]);
}

test("xiaohongshu-widget is Tier A with redapp CLI and included in cli-auto preset", () => {
  const res = runCli(["list", "--json"]);
  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  const xhs = data.platforms.find((p) => p.id === "xiaohongshu-widget");
  assert.equal(xhs.tier, "A");
  assert.equal(xhs.cli.primary, "redapp");
  assert.equal(xhs.cli.autoInstallSupported, true);
  assert.equal(data.presets["cli-auto"].platforms.length, 9);
  assert.ok(data.presets["cli-auto"].platforms.includes("xiaohongshu-widget"));
  assert.ok(data.presets["cli-auto"].platforms.includes("itch-io"));
});

test("extractZipSafe rejects ZIP Slip and skips __MACOSX / hidden metadata", () => {
  const tmp = makeTempDir("amp-zipsafe-");
  try {
    const slipZip = makeRawStoredZip([{ name: "../evil.txt", content: "pwned" }]);
    assert.throws(() => extractZipSafe(slipZip, path.join(tmp, "out1")), /ZIP Slip|越界/);

    const absZip = makeRawStoredZip([{ name: "/etc/passwd", content: "pwned" }]);
    assert.throws(() => extractZipSafe(absZip, path.join(tmp, "out2")), /不安全路径/);

    const goodZip = makeRawStoredZip([
      { name: "__MACOSX/redapp-cli/._SKILL.md", content: "meta" },
      { name: "redapp-cli/.DS_Store", content: "ds" },
      { name: "redapp-cli/.hidden/secret.txt", content: "sec" },
      { name: "redapp-cli/SKILL.md", content: "---\nname: redapp-cli\n---\n" }
    ]);
    const dest = path.join(tmp, "out3");
    const r = extractZipSafe(goodZip, dest);
    assert.deepEqual(r.extractedFiles, ["redapp-cli/SKILL.md"]);
    assert.equal(r.skippedEntries.length, 3);
    assert.ok(fs.existsSync(path.join(dest, "redapp-cli", "SKILL.md")));
    assert.equal(fs.existsSync(path.join(dest, "__MACOSX")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("inspectImageBasic and validateXiaohongshuImage enforce 1:1 icon and 3:4 cover rules", () => {
  const tmp = makeTempDir("amp-img-");
  try {
    const icon1x1 = path.join(tmp, "icon.png");
    const cover3x4 = path.join(tmp, "cover.png");
    const wide16x9 = path.join(tmp, "wide.png");
    fs.writeFileSync(icon1x1, makeMinimalPng(512, 512));
    fs.writeFileSync(cover3x4, makeMinimalPng(600, 800));
    fs.writeFileSync(wide16x9, makeMinimalPng(160, 90));

    assert.equal(inspectImageBasic(icon1x1).width, 512);
    assert.equal(validateXiaohongshuImage(icon1x1, "icon").ok, true);
    assert.equal(validateXiaohongshuImage(cover3x4, "icon").ok, false);
    assert.equal(validateXiaohongshuImage(cover3x4, "cover").ok, true);
    assert.equal(validateXiaohongshuImage(wide16x9, "cover").ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("xhs audit auto-externalizes classic inline <script>, preserves WebGL shader <script>, excludes .map, and flags CSP/SDK usage", () => {
  const tmp = makeTempDir("amp-xhs-audit-");
  const outZip = path.join(tmp, "out", "demo-xhs.zip");
  const extractDir = path.join(tmp, "unzipped");
  try {
    const origHtml = [
      "<!doctype html><html><head><meta charset='utf-8'></head><body>",
      "<button onclick='bad()'>Go</button>",
      "<script id='vs' type='x-shader/x-vertex'>void main(){}</script>",
      "<script>window.score = 42; xhs.miniTool.submitScore({ score: 42 }); fetch('https://api.example.com');</script>",
      "</body></html>"
    ].join("\n");
    const fixedMtime = new Date("2025-06-01T12:00:00Z");
    fs.writeFileSync(path.join(tmp, "index.html"), origHtml, "utf8");
    fs.utimesSync(path.join(tmp, "index.html"), fixedMtime, fixedMtime);
    fs.writeFileSync(path.join(tmp, "app.js.map"), "{\"version\":3}", "utf8");

    const res = runCli(["xhs", "audit", tmp, "--out", outZip, "--json"]);
    assert.equal(res.exitCode, 0);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.sdkUsage.apiCloudStore, "used");
    assert.ok(report.autoFixes.some((f) => f.includes("内联 <script>")));
    assert.ok(report.warnings.some((w) => w.includes("onclick")));
    assert.ok(report.warnings.some((w) => w.includes("fetch()")));

    // Original index.html must remain untouched
    assert.equal(fs.readFileSync(path.join(tmp, "index.html"), "utf8"), origHtml);

    // Extracted ZIP must have externalized classic script, preserved shader, excluded .map, and deterministic mtime
    const zipBuf = fs.readFileSync(outZip);
    const dosDate = zipBuf.readUInt16LE(12);
    assert.equal((dosDate >> 9) + 1980, 2025);
    const ex = extractZipSafe(zipBuf, extractDir);
    assert.ok(ex.extractedFiles.includes("index.html"));
    assert.ok(ex.extractedFiles.includes("xhs-inline-1.js"));
    assert.equal(ex.extractedFiles.includes("app.js.map"), false);

    const packedHtml = fs.readFileSync(path.join(extractDir, "index.html"), "utf8");
    assert.ok(packedHtml.includes('<script src="./xhs-inline-1.js"></script>'));
    assert.ok(packedHtml.includes("<script id='vs' type='x-shader/x-vertex'>void main(){}</script>"));
    const packedJs = fs.readFileSync(path.join(extractDir, "xhs-inline-1.js"), "utf8");
    assert.ok(packedJs.includes("window.score = 42"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mock redapp CLI full lifecycle: doctor --auth, preview QR, mandatory preview gate, confirmed submit, and xhs management", async (t) => {
  const tmp = makeTempDir("amp-redapp-e2e-");
  const binDir = path.join(tmp, "bin");
  const projDir = path.join(tmp, "game");
  const outDir = path.join(tmp, "out");
  const callLog = path.join(tmp, "calls.jsonl");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const mockScriptPath = path.join(binDir, "redapp-mock.mjs");
  const mockCode = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const cmd = args[0] || "--help";
const logFile = process.env.MOCK_REDAPP_LOG;
if (logFile) fs.appendFileSync(logFile, JSON.stringify({ cmd, args }) + "\\n", "utf8");

function getFlag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
function hasFlag(name) { return args.includes(name); }
function out(obj) { process.stdout.write("RESULT_JSON:" + JSON.stringify(obj) + "\\n"); }

if (cmd === "--help" || hasFlag("--help")) {
  process.stdout.write("redapp config list status history upload preview submit edit --env --agent --dry-run --confirm\\n");
  process.exit(0);
}
if (!hasFlag("--agent")) {
  out({ status: "error", code: "INVALID_ARGS", message: "missing --agent" });
  process.exit(64);
}
if (cmd === "whoami") {
  out({ status: "ok", command: "whoami", credentials: { loggedIn: true, userId: "u_998", openId: "open_998", refreshExpireTimeMs: String(Date.now() + 3600000) } });
  process.exit(0);
}
if (cmd === "config") {
  out({
    status: "ok",
    command: "config",
    data: {
      categories: [{ code: "game_casual", name: "休闲游戏" }, { code: "tool_life", name: "生活工具" }],
      authorizations: [{ code: "apiCloudStore", name: "用户头像和昵称" }],
      advancedAbilityOptions: [
        { code: "apiCloudStore", title: "排行榜", showOption: true },
        { code: "ai_chat", title: "AI 对话", showOption: true }
      ],
      configs: { canSetPaid: "true", minPrice: "0.1", maxPrice: "100", canSetReward: "true" }
    }
  });
  process.exit(0);
}
if (cmd === "list") {
  out({ status: "ok", command: "list", data: { total: 1, apps: [{ appId: "app_123", appName: "点星小工具", status: 2, statusText: "已发布", version: "1.0.0" }] } });
  process.exit(0);
}
if (cmd === "status") {
  out({ status: "ok", command: "status", data: { appId: getFlag("--app-id"), status: 1, statusText: "审核中" } });
  process.exit(0);
}
if (cmd === "history") {
  out({ status: "ok", command: "history", data: { versions: [{ version: "1.0.0", auditStatus: 1, auditStatusText: "审核中" }] } });
  process.exit(0);
}
if (cmd === "upload") {
  if (hasFlag("--source")) {
    out({ status: "error", code: "INVALID_ARGS", message: "upload does not accept --source" });
    process.exit(64);
  }
  const file = path.resolve(getFlag("--file"));
  const type = getFlag("--type");
  const bytes = fs.readFileSync(file);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const md5 = crypto.createHash("md5").update(bytes).digest("hex");
  const planHash = crypto.createHash("sha256").update("upload:" + type + ":" + sha256).digest("hex");
  if (hasFlag("--dry-run")) {
    out({ status: "dry_run", plan: { command: "upload", planHash, payload: { filePath: file, type, sha256, md5 } } });
    process.exit(0);
  }
  if (getFlag("--confirm") !== planHash) {
    out({ status: "error", code: "INVALID_ARGS", message: "确认哈希不匹配" });
    process.exit(64);
  }
  process.stdout.write("UPLOAD_PROGRESS:100\\n");
  out({ status: "ok", command: "upload", data: { fileId: "fid_" + type + "_" + sha256.slice(0, 8), md5, sha256, size: bytes.length, type } });
  process.exit(0);
}
if (cmd === "preview" || cmd === "submit" || cmd === "edit") {
  const file = path.resolve(getFlag("--file"));
  const payload = JSON.parse(fs.readFileSync(file, "utf8"));
  const qrOut = getFlag("--qr-out");
  if (qrOut && fs.existsSync(qrOut)) {
    out({ status: "error", code: "INVALID_ARGS", message: "--qr-out 目标已存在" });
    process.exit(64);
  }
  const planHash = crypto.createHash("sha256").update(cmd + ":" + JSON.stringify(payload)).digest("hex");
  if (hasFlag("--dry-run")) {
    out({ status: "dry_run", plan: { command: cmd, planHash, payload } });
    process.exit(0);
  }
  if (getFlag("--confirm") !== planHash) {
    out({ status: "error", code: "INVALID_ARGS", message: "确认哈希不匹配" });
    process.exit(64);
  }
  if (cmd === "preview") {
    if (qrOut) fs.writeFileSync(qrOut, "FAKE_QR_PNG", { flag: "wx" });
    out({ status: "ok", command: "preview", data: { previewUrl: "https://xhs.example/preview/1", qrCodePath: qrOut ? path.resolve(qrOut) : null } });
    process.exit(0);
  }
  if (cmd === "submit") {
    out({ status: "submitted", command: "submit", data: { appId: payload.appId || "app_123", version: payload.version } });
    process.exit(0);
  }
  out({ status: "ok", command: "edit", data: { appId: payload.appId, updated: true } });
  process.exit(0);
}
out({ status: "error", code: "INVALID_ARGS", message: "unknown command: " + cmd });
process.exit(64);
`;

  try {
    fs.writeFileSync(mockScriptPath, mockCode, "utf8");
    if (process.platform === "win32") {
      fs.writeFileSync(
        path.join(binDir, "redapp.cmd"),
        `@echo off\r\n"${process.execPath}" "${mockScriptPath}" %*\r\n`,
        "utf8"
      );
    } else {
      const posixBin = path.join(binDir, "redapp");
      fs.writeFileSync(posixBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScriptPath}" "$@"\n`, "utf8");
      fs.chmodSync(posixBin, 0o755);
    }

    fs.writeFileSync(
      path.join(projDir, "index.html"),
      "<!doctype html><html><body><script>xhs.miniTool.submitScore({ score: 1 });</script></body></html>",
      "utf8"
    );
    fs.writeFileSync(path.join(projDir, "icon.png"), makeMinimalPng(512, 512));
    fs.writeFileSync(path.join(projDir, "cover.png"), makeMinimalPng(600, 800));
    fs.writeFileSync(
      path.join(projDir, "publish.config.json"),
      JSON.stringify({
        title: "超长的全局多平台游戏标题超过十四个字符",
        summary: "这是一段给抖音和TapTap用的比较长的游戏简介超过十四个字",
        version: "1.0.0",
        platforms: {
          "xiaohongshu-widget": {
            appName: "点星小工具",
            slogan: "三秒上手点星挑战",
            icon: "./icon.png",
            cover: "./cover.png",
            category: "game_casual",
            advancedAbilities: ["apiCloudStore"]
          }
        }
      }),
      "utf8"
    );

    const mockEnv = {
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
      MOCK_REDAPP_LOG: callLog
    };

    // Verify helper parsers
    assert.equal(validateRedappHelpText("config list status history upload preview submit edit --env --agent --dry-run --confirm").ok, true);
    assert.equal(parseRedappOutput('UPLOAD_PROGRESS:100\nRESULT_JSON:{"status":"ok"}').lastProgress, 100);

    // 1. doctor --auth
    const docRes = runCli(["doctor", "--platforms", "xiaohongshu-widget", "--auth", "--json"], { env: mockEnv });
    assert.equal(docRes.exitCode, 0);
    const doc = JSON.parse(docRes.stdout);
    assert.equal(doc.platforms[0].readiness, "ready");
    assert.equal(doc.platforms[0].auth.status, "logged_in");

    // 2. run --execute (uploads pkg + generates preview QR + pre-preview guidance)
    const run1 = runCli(["run", projDir, "--platforms", "xiaohongshu-widget", "--out", outDir, "--execute", "--json"], { env: mockEnv });
    assert.equal(run1.exitCode, 0);
    const r1 = JSON.parse(run1.stdout).results[0];
    assert.equal(r1.status, "uploaded");
    assert.equal(r1.previewUrl, "https://xhs.example/preview/1");
    assert.ok(r1.qrCodePath && fs.existsSync(r1.qrCodePath));
    assert.ok(r1.xhsGuidance.some((g) => g.includes("付费设置")));
    assert.ok(r1.xhsGuidance.some((g) => g.includes("排行榜")));

    // 3. run --execute --confirm-submit WITHOUT --xhs-preview-confirmed -> blocked at preview gate!
    const run2 = runCli(["run", projDir, "--platforms", "xiaohongshu-widget", "--out", outDir, "--execute", "--confirm-submit", "--json"], { env: mockEnv });
    assert.equal(run2.exitCode, 0);
    const r2 = JSON.parse(run2.stdout).results[0];
    assert.equal(r2.status, "uploaded");
    assert.equal(r2.previewConfirmationRequired, true);

    // 4. run --execute --confirm-submit --xhs-preview-confirmed -> reuses pkg + submits!
    const run3 = runCli(["run", projDir, "--platforms", "xiaohongshu-widget", "--out", outDir, "--execute", "--confirm-submit", "--xhs-preview-confirmed", "--json"], { env: mockEnv });
    assert.equal(run3.exitCode, 0);
    const r3 = JSON.parse(run3.stdout).results[0];
    assert.equal(r3.status, "submitted");
    assert.equal(r3.appId, "app_123");

    // Verify pkg was only uploaded once across all 3 runs (reused via xhs-session.json!)
    const logged = fs.readFileSync(callLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const pkgConfirmUploads = logged.filter((c) => c.cmd === "upload" && c.args.includes("pkg") && c.args.includes("--confirm"));
    assert.equal(pkgConfirmUploads.length, 1);

    // Exercise the same official CLI contract via Studio with an independent project.
    const { workspace, post } = await startTestStudio(t);
    const dir = path.join(workspace, 'xhs');
    fs.cpSync(projDir, dir, {recursive:true});
    const oldPath = process.env.PATH;
    process.env.PATH = mockEnv.PATH;
    try {
      const input = {projectName:'xhs', platforms:['xiaohongshu-widget']};
      const prepare = () => post('/api/publish/prepare',input);
      const submit = (token,pass) => post('/api/publish',{...input,action:'submit',confirmationToken:token,xhsPreviewConfirmed:pass});
      assert.equal((await prepare()).status,409);
      const preview = await (await post('/api/publish',{...input,action:'preview'})).json();
      const row = preview.report.results[0];
      assert.equal(row.status,'uploaded',JSON.stringify(row));
      assert.equal(Buffer.from(row.qrDataUrl.split(',')[1],'base64').toString(),'FAKE_QR_PNG');
      const first = await (await prepare()).json();
      assert.equal(first.details.xhs.qr,row.qrDataUrl);
      assert.equal((await submit(first.confirmationToken,'false')).status,409);
      const second = await (await prepare()).json();
      assert.equal((await submit(second.confirmationToken,true)).status,200);
      const report = JSON.parse(fs.readFileSync(path.join(dir,'dist-publish','publish-report.json')));
      assert.equal(report.results[0].status,'submitted');
      assert.equal((await prepare()).status,409);
    } finally { process.env.PATH = oldPath; }

    // 5. xhs list / status / edit management commands
    const listRes = runCli(["xhs", "list", "--json"], { env: mockEnv });
    assert.equal(listRes.exitCode, 0);
    assert.equal(JSON.parse(listRes.stdout).result.data.apps[0].appId, "app_123");

    const stRes = runCli(["xhs", "status", "--app-id", "app_123", "--history", "--json"], { env: mockEnv });
    assert.equal(stRes.exitCode, 0);
    const stJson = JSON.parse(stRes.stdout);
    assert.equal(stJson.status.data.statusText, "审核中");
    assert.equal(stJson.history.data.versions.length, 1);

    const editRes = runCli(["xhs", "edit", "--app-id", "app_123", "--slogan", "新的一句话简介", "--yes", "--json"], { env: mockEnv });
    assert.equal(editRes.exitCode, 0);
    assert.equal(JSON.parse(editRes.stdout).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function makeFakeTapTapCli(root) {
  const binDir = path.join(root, "bin");
  const homeDir = path.join(root, "home");
  const logPath = path.join(root, "taptap-cli.log");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(logPath, "");
  const script = [
    'const fs = require("fs");',
    'const args = process.argv.slice(2);',
    'try { fs.appendFileSync(process.env.FAKE_TAPTAP_LOG, JSON.stringify(args) + "\\n"); } catch {}',
    'function out(obj) { process.stdout.write(JSON.stringify(obj)); process.exit(0); }',
    'if (args[0] === "overview") {',
    '  if (process.env.FAKE_TAPTAP_UNAUTH === "1") out({ ok: true, data: { authentication: { authenticated: false } } });',
    '  out({ ok: true, data: { authentication: { authenticated: true }, selectedDeveloper: { id: 398387, name: "Fake Studio" }, developers: [{ id: 398387, name: "Fake Studio" }] } });',
    '}',
    'if (args[0] === "auth" && args[1] === "login") out({ ok: true, data: { verification_url: "https://accounts.taptap.cn/device?qrcode=1&user_code=fake", device_code: "dc-1", expires_in: 300, interval: 1, expires_at: 1798712759 } });',
    'if (args[0] === "upload-h5-package") out({ ok: true, data: { artifactId: "1", h5VersionId: "2", h5PackageId: "3" } });',
    'if (args[0] === "upload-mini-app-package") out({ ok: true, data: { miniAppArtifactId: 97001, taskId: "task-1" } });',
    'if (args[0] === "package-management" && args[1] === "+create-mini-app-version") out({ ok: true, data: { status: "applied", package_id: 123 } });',
    'if (args[0] === "app" && args[1] === "create") out({ ok: true, data: { app_id: 9001 } });',
    'if (args[0] === "app" && args[1] === "prepare-review-snapshot") out({ ok: true, data: { status: "ready", version_id: "v1", revision: 1, changes: [], warnings: [] } });',
    'if (args[0] === "app" && args[1] === "precheck-review") {',
    '  if (process.env.FAKE_TAPTAP_BLOCKERS === "1") out({ ok: true, data: { version_id: "v1", blockers: [{ code: "MISSING_REQUIRED", message: "missing" }], warnings: [], preaudit_status: "passed" } });',
    '  out({ ok: true, data: { version_id: "v1", blockers: [], warnings: [{ code: "X" }], preaudit_status: "passed", preaudit_passed: true } });',
    '}',
    'if (args[0] === "app" && args[1] === "submit-review") out({ ok: true, data: { audit_id: "a1", status: "reviewing", version_id: "v1" } });',
    'out({ ok: true, data: {} });',
    ''
  ].join("\n");
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "fake-taptap-cli.cjs"), script, "utf8");
    fs.writeFileSync(path.join(binDir, "taptap-cli.cmd"), '@echo off\r\nnode "%~dp0fake-taptap-cli.cjs" %*\r\n', "utf8");
  } else {
    const binPath = path.join(binDir, "taptap-cli");
    fs.writeFileSync(binPath, "#!/usr/bin/env node\n" + script, "utf8");
    fs.chmodSync(binPath, 0o755);
  }
  return {
    binDir,
    homeDir,
    logPath,
    env: {
      PATH: binDir + path.delimiter + (process.env.PATH || ""),
      HOME: homeDir,
      USERPROFILE: homeDir,
      FAKE_TAPTAP_LOG: logPath
    },
    calls() {
      return fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
    clear() {
      fs.writeFileSync(logPath, "");
    }
  };
}

test("TapTap CLI integration: official Agent Skill detection/sync, non-blocking login, and canonical app create", () => {
  const tmp = makeTempDir("amp-taptap-meta-");
  const fake = makeFakeTapTapCli(tmp);
  try {
    const doctor1 = JSON.parse(runCli(["doctor", "--platforms", "taptap-play", "--json"], { env: fake.env }).stdout);
    const tapDoc1 = doctor1.platforms[0];
    assert.equal(tapDoc1.companionSkill.name, "taptap-cli");
    assert.equal(tapDoc1.companionSkill.installed, false);
    assert.equal(tapDoc1.skillsSyncCommand, "taptap-cli update --force --json");

    const setup1 = JSON.parse(runCli(["setup", "--platforms", "taptap-play,taptap-maker", "--yes", "--json"], { env: fake.env }).stdout);
    assert.equal(setup1.ok, true);
    assert.ok(setup1.actions.some((a) => a.status === "skills_synced"));
    assert.ok(setup1.actions.some((a) => a.status === "shared_with_previous_sync"));
    assert.equal(fake.calls().filter((c) => c.join(" ") === "update --force --json").length, 1);

    const skillDir = path.join(fake.homeDir, ".agents", "skills", "taptap-cli");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: taptap-cli\n---\n", "utf8");
    const doctor2 = JSON.parse(runCli(["doctor", "--platforms", "taptap-play", "--json"], { env: fake.env }).stdout);
    assert.equal(doctor2.platforms[0].companionSkill.installed, true);
    fake.clear();
    const setup2 = JSON.parse(runCli(["setup", "--platforms", "taptap-play", "--yes", "--json"], { env: fake.env }).stdout);
    assert.equal(setup2.actions[0].status, "already_installed");
    assert.equal(fake.calls().length, 0);

    fake.clear();
    const login = JSON.parse(runCli(["login", "--platforms", "taptap-play", "--json"], { env: { ...fake.env, FAKE_TAPTAP_UNAUTH: "1" } }).stdout);
    assert.equal(login.ok, true);
    const loginAction = login.actions.find((a) => a.platformId === "taptap-play");
    assert.equal(loginAction.status, "authorization_link_ready");
    assert.match(loginAction.verificationUrl, /^https:\/\/accounts\.taptap\.cn\/device/);
    assert.match(loginAction.nextCommand, /auth login --device-code dc-1 --expires-at-unix 1798712759 --interval-seconds 1/);
    assert.ok(fake.calls().some((c) => c.join(" ") === "auth login --no-wait --json"));

    const proj = path.join(tmp, "proj");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "index.html"), "<html></html>", "utf8");
    fake.clear();
    const draft = JSON.parse(runCli(["create-taptap-draft", proj, "--dev-id", "398387", "--title", "Fake Game", "--json"], { env: fake.env }).stdout);
    assert.equal(draft.ok, true);
    assert.match(draft.idempotencyKey, /^easygame-create-[0-9a-f]{16}$/);
    const createCall = fake.calls().find((c) => c[0] === "app" && c[1] === "create");
    assert.ok(createCall);
    assert.ok(!fake.calls().some((c) => c[0] === "game:create"));
    assert.ok(createCall.includes("--dry-run"));
    assert.ok(createCall.includes("--idempotency-key"));
    assert.ok(createCall.includes("--data"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TapTap CLI integration: upload/create-version, precheck gate, and canonical submit-review", () => {
  const tmp = makeTempDir("amp-taptap-run-");
  const fake = makeFakeTapTapCli(tmp);
  const proj = path.join(tmp, "proj");
  const out = path.join(tmp, "out");
  try {
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, "index.html"), "<html><title>Tap Game</title></html>", "utf8");
    fs.writeFileSync(
      path.join(proj, "publish.config.json"),
      JSON.stringify({
        title: "Tap Game",
        version: "1.2.3",
        platforms: {
          "taptap-play": { devId: "398387", appId: "1205644", screenOrientation: 1 },
          "taptap-maker": { devId: "398387", appId: "1205644" }
        }
      }),
      "utf8"
    );

    const run1 = runCli(["run", proj, "--platforms", "taptap-play", "--out", out, "--execute", "--confirm-submit", "--json"], { env: fake.env });
    assert.equal(run1.exitCode, 0);
    const report1 = JSON.parse(run1.stdout);
    const res1 = report1.results[0];
    assert.equal(res1.status, "submitted");
    assert.deepEqual(
      res1.steps.map((s) => s.step),
      ["upload-h5-package", "app prepare-review-snapshot", "app precheck-review", "app submit-review"]
    );
    assert.equal(res1.precheck.warnings.length, 1);
    const calls1 = fake.calls();
    const submitCall = calls1.find((c) => c[0] === "app" && c[1] === "submit-review");
    assert.ok(submitCall);
    assert.ok(submitCall.includes("--idempotency-key"));
    assert.ok(submitCall.includes("@review-release.json"));
    assert.ok(!calls1.some((c) => c[0] === "audit:submit" || c[0] === "game:create"));
    const reviewFile = path.join(out, "taptap-play", "review-release.json");
    assert.equal(JSON.parse(fs.readFileSync(reviewFile, "utf8")).release_schedule.kind, "immediate");

    fake.clear();
    const runBlocked = runCli(["run", proj, "--platforms", "taptap-play", "--out", out, "--execute", "--confirm-submit", "--json"], {
      env: { ...fake.env, FAKE_TAPTAP_BLOCKERS: "1" }
    });
    assert.equal(runBlocked.exitCode, 0);
    const blockedReport = JSON.parse(runBlocked.stdout);
    assert.equal(blockedReport.results[0].status, "precheck_blocked");
    assert.equal(blockedReport.summary.precheckBlocked, 1);
    assert.ok(!fake.calls().some((c) => c[0] === "app" && c[1] === "submit-review"));

    fake.clear();
    const outMaker = path.join(tmp, "out-maker");
    const runMaker = runCli(["run", proj, "--platforms", "taptap-maker", "--out", outMaker, "--execute", "--json"], { env: fake.env });
    assert.equal(runMaker.exitCode, 0);
    const makerRes = JSON.parse(runMaker.stdout).results[0];
    assert.equal(makerRes.status, "uploaded");
    assert.deepEqual(
      makerRes.steps.map((s) => s.step),
      ["upload-mini-app-package", "package-management +create-mini-app-version"]
    );
    const versionCall = fake.calls().find((c) => c[0] === "package-management" && c[1] === "+create-mini-app-version");
    assert.ok(versionCall);
    assert.ok(versionCall.includes("--artifact-id") && versionCall.includes("97001"));
    assert.ok(versionCall.includes("--task-id") && versionCall.includes("task-1"));
    assert.ok(versionCall.includes("--version-name") && versionCall.includes("1.2.3"));
    assert.ok(versionCall.includes("--idempotency-key"));
    assert.ok(versionCall.includes("--yes"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V3.2 background tasks reject overlap and retry only the failed destination', async t => {
  const {workspace,baseUrl,post} = await startTestStudio(t);
  const dir = path.join(workspace,'game');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'index.html'),'<title>Test</title>');
  const large = path.join(dir,'large.bin');
  fs.writeFileSync(large,Buffer.alloc(11*1024*1024));
  const input = {projectName:'game',action:'pack',platforms:['crazygames','xiaohongshu-widget']};
  const response = await post('/api/publish',{...input,background:true});
  assert.equal(response.status,202);
  const {jobId} = await response.json();
  const read = async () => (await fetch(`${baseUrl}/api/publish/jobs?projectName=game&id=${jobId}`)).json();
  assert.equal((await read()).tasks[0].state,'running');
  assert.equal((await post('/api/publish',input)).status,409);
  let final;
  for (let i=0;i<200;i++) {
    final = await read();
    if (final.result) break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(final.result.report.summary.failed,1);
  assert.equal(final.result.report.summary.packaged,1);
  assert.deepEqual(final.tasks[0].retry,['xiaohongshu-widget']);
  assert.equal((await post('/api/publish',{...input,retryOf:jobId})).status,409);
  fs.unlinkSync(large);
  const retry = {...input,retryOf:jobId,platforms:final.tasks[0].retry};
  const retried = await (await post('/api/publish',retry)).json();
  assert.equal(retried.report.summary.total,1);
  assert.equal(retried.report.results[0].platformId,'xiaohongshu-widget');
  assert.equal((await post('/api/publish',retry)).status,409);
  assert.equal((await read()).tasks.length,2);
});

test('V3.2 plan accounts for all destinations, never retries uncertain or partial writes', async () => {
  const plan = JSON.parse(runCli(['plan',path.resolve('examples/demo-h5'),'--preset','all','--json']).stdout);
  const s=plan.summary;
  assert.equal(s.total,18);
  assert.equal(s.ready+s.packReady+s.handoffReady+s.blocked,18);
  assert.equal(plan.complete,false);
  const { retryCandidates } = await import('../.agents/skills/easygame/scripts/publish-jobs.mjs');
  const { summarize,resultBucket } = await import('../.agents/skills/easygame/scripts/publish-health.mjs');
  const results = [{status:'live'},{status:'submitted'},{status:'failed',outcomeUnknown:true},
    {status:'failed',steps:[{step:'upload',exitCode:0}]},{status:'failed'},{status:'uploaded',previewConfirmationRequired:true}]
    .map((row,platformId)=>({...row,platformId,bucket:resultBucket(row)}));
  assert.deepEqual(retryCandidates(results),[4]);
  assert.equal(summarize(results).unknown,1);
  assert.equal(summarize(results).awaitingPreview,1);
});

test('Studio task center: Chromium checks runtime, packs without an account and restores history',async t=>{
  const {openBrowser} = await import('../.agents/skills/easygame/scripts/adapt/validate.mjs');
  const browser = await openBrowser();
  if (!browser) {
    assert.notEqual(process.env.EASYGAME_REQUIRE_BROWSER,'1');
    return t.skip('Chromium is optional');
  }
  t.after(()=>browser.close());
  const {workspace,baseUrl}=await startTestStudio(t);
  fs.mkdirSync(path.join(workspace,'game'));
  fs.writeFileSync(path.join(workspace,'game','index.html'),'<title>Local</title>');
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/api/doctor?auth=1',route=>route.fulfill({json:{ok:true,doctor:{platforms:[]}}}));
  await page.goto(baseUrl+'/?tab=publish');
  await page.click('#checkEnvironment');
  await page.locator('#environmentReport').getByText(/Chromium/).first().waitFor();
  await page.click('#selectNoneBtn');
  await page.click('[data-toggle-pid="crazygames"]');
  await page.click('#btnPackOnly');
  await page.locator('#publishResultGrid').getByText('CrazyGames',{exact:false}).first().waitFor();
  await page.reload();
  await page.locator('#publishJobs').getByText(/CrazyGames.*已打包/).first().waitFor();
  await page.click('#selectNoneBtn');
  await page.click('[data-toggle-pid="crazygames"]');
  await page.click('#btnPublishPreview');
  await page.locator('#publishResultPanel').waitFor();
  fs.appendFileSync(path.join(workspace,'game','index.html'),'changed');
  await page.click('#btnPublishSubmit');
  await page.locator('#toast').filter({hasText:'重新上传预览'}).waitFor();
  assert.deepEqual(errors,[]);
});

test('Studio Project Doctor API serves unified read-only diagnostics with aiFixPrompt, filters platforms, rejects traversal and cross-origin, and keeps UI IDs', async (t) => {
  const { workspace, baseUrl } = await startTestStudio(t);
  const gameDir = path.join(workspace, 'docgame');
  fs.mkdirSync(gameDir, { recursive: true });
  const indexHtml = '<!doctype html><html><head><title>DocGame</title></head><body><canvas></canvas><iframe src="./sub.html"></iframe></body></html>';
  const subHtml = '<!doctype html><html><body>sub</body></html>';
  fs.writeFileSync(path.join(gameDir, 'index.html'), indexHtml, 'utf8');
  fs.writeFileSync(path.join(gameDir, 'sub.html'), subHtml, 'utf8');

  // UI contains new Project Doctor IDs and preserves upstream v3.4.0 / V3.3 element IDs
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const uiHtml = await htmlRes.text();
  for (const id of [
    'projectDoctorPanel', 'runProjectDoctorBtn', 'copyDoctorPromptBtn', 'fillAiFromDoctorBtn',
    'doctorSelectPassBtn', 'projectDoctorFilters', 'projectDoctorMeta', 'projectDoctorPlatforms',
    'projectDoctorFindings', 'promoDoctor', 'adaptHistory', 'publishJobs', 'checkEnvironment',
    'promoRun', 'promoCheck', 'copySharePromptBtn', 'inspectMetrics', 'inspectWarns', 'previewIframe'
  ]) {
    assert.ok(uiHtml.includes(`id="${id}"`), `Missing Studio UI element #${id}`);
  }

  // Unified upstream endpoint /api/doctor/project with ?projectName=...
  const docRes = await fetch(`${baseUrl}/api/doctor/project?projectName=docgame`);
  assert.equal(docRes.status, 200);
  const docData = await docRes.json();
  assert.equal(docData.ok, true);
  assert.equal(docData.projectName, 'docgame');
  assert.equal(docData.report.readOnly, true);
  assert.equal(docData.report.platforms.length, 18);
  assert.ok(docData.report.findings.some((f) => f.id === 'XHS_IFRAME_UNSUPPORTED'));
  assert.ok(docData.aiFixPrompt.includes('XHS_IFRAME_UNSUPPORTED'));

  // ?name= alias + platform filter
  const filtRes = await fetch(`${baseUrl}/api/doctor/project?name=docgame&platforms=xiaohongshu-widget,itch-io`);
  assert.equal(filtRes.status, 200);
  const filtData = await filtRes.json();
  assert.deepEqual(filtData.report.platforms.map((p) => p.id).sort(), ['itch-io', 'xiaohongshu-widget']);

  // Path traversal rejected
  const escRes = await fetch(`${baseUrl}/api/doctor/project?projectName=${encodeURIComponent('../outside')}`);
  assert.equal(escRes.status, 400);

  // Cross-origin rejected
  const corsRes = await fetch(`${baseUrl}/api/doctor/project?projectName=docgame`, {
    headers: { Origin: 'https://evil.example.com' }
  });
  assert.equal(corsRes.status, 403);

  // Strictly read-only guarantee
  assert.deepEqual(fs.readdirSync(gameDir).sort(), ['index.html', 'sub.html']);
  assert.equal(fs.readFileSync(path.join(gameDir, 'index.html'), 'utf8'), indexHtml);
  assert.equal(fs.readFileSync(path.join(gameDir, 'sub.html'), 'utf8'), subHtml);
});

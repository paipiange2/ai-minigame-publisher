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
      body: JSON.stringify({ platformId: "xiaohongshu-widget" })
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

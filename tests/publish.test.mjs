import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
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

    const prevHtml = await (await fetch(`${baseUrl}/preview/demo-opengame/index.html`)).text();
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

    const lpRes = await fetch(`${baseUrl}${pub.launchpadUrl}`);
    assert.equal(lpRes.status, 200);
    assert.ok((await lpRes.text()).includes("霓虹改版 3D"));

    // 6. Restore original backup
    const rest = await (await fetch(`${baseUrl}/api/project/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectName: "demo-opengame" })
    })).json();
    assert.equal(rest.ok, true);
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

test("mock redapp CLI full lifecycle: doctor --auth, preview QR, mandatory preview gate, confirmed submit, and xhs management", () => {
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

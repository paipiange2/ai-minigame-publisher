import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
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

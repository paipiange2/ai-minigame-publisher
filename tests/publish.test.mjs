import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const PUBLISH_MJS = path.join(REPO_ROOT, ".agents", "skills", "ai-minigame-publisher", "scripts", "publish.mjs");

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

test("list --json returns all 13 platforms and 7 presets", () => {
  const res = runCli(["list", "--json"]);
  assert.equal(res.exitCode, 0);
  const data = JSON.parse(res.stdout);
  assert.equal(data.platforms.length, 13);
  assert.equal(Object.keys(data.presets).length, 7);
});

test("explicit false and zero do not authorize actions", () => {
  const tmp = makeTempDir("amp-consent-");
  try {
    fs.writeFileSync(path.join(tmp, "index.html"), "<html></html>");
    // This target only writes local handoff files, even if execution is enabled.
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

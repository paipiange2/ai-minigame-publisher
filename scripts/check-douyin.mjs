// Real end-to-end verification against the installed douyin-interact-bridge-cli.
// Usage: node scripts/check-douyin.mjs [--verify runs/douyin-…]
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { findDouyinCli, douyinCliVersion, runDouyinCli } from "../.agents/skills/easygame/scripts/adapt/douyin.mjs";
import { digest, inventory, read, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const cli = findDouyinCli();
assert.ok(cli, "Install douyin-interact-bridge-cli before running check-douyin.mjs");
const cliInfo = douyinCliVersion(cli);

const verify = process.argv[2] === "--verify";
assert.ok(!process.argv[2] || (verify && process.argv[3]));
fs.mkdirSync("runs", { recursive: true });
const home = verify ? path.resolve(process.argv[3]) : fs.mkdtempSync(path.resolve("runs/douyin-"));
process.env.EASYGAME_ADAPT_HOME = home;
console.log(home);

const settlementActions = {
  steps: [
    {
      id: "feed-tap",
      name: "Feed 点击星星计分",
      scene: "feed",
      canvas_point: { x: 0.5, y: 0.52 },
      gesture: { type: "tap" },
      expect: { region_change: { x: 0.1, y: 0.12, width: 0.8, height: 0.65, min_fraction: 0.002 } }
    },
    {
      id: "feed-enter-detail",
      name: "点击自绘按钮进入详情页",
      scene: "feed",
      canvas_point: { x: 0.5, y: 0.825 },
      gesture: { type: "tap" },
      expect: { scene: "detail" }
    },
    {
      id: "detail-settle",
      name: "等待 5 秒回合倒计时结束进入结算画面",
      scene: "detail",
      gesture: { type: "wait", duration_ms: 5600 },
      expect: { region_change: { x: 0.1, y: 0.12, width: 0.8, height: 0.72, min_fraction: 0.005 } }
    },
    {
      id: "detail-restart",
      name: "点击画布内重新开始按钮重开回合",
      scene: "detail",
      canvas_point: { x: 0.5, y: 0.925 },
      gesture: { type: "tap" },
      expect: { region_change: { x: 0.1, y: 0.12, width: 0.8, height: 0.72, min_fraction: 0.005 } }
    }
  ]
};

const cases = [
  { name: "demo-h5-23s-portrait", source: "examples/demo-h5", editSeconds: 23 },
  { name: "canvas2d-module-portrait", source: "tests/fixtures/douyin-canvas2d" },
  { name: "demo-h5-landscape-host", source: "examples/demo-h5", landscape: true },
  { name: "standard-project-passthrough", template: true },
  { name: "demo-h5-5s-settlement-restart", source: "examples/demo-h5", editSeconds: 5, actions: settlementActions }
];

const reportFile = path.join(home, "report.json");
const previous = verify ? read(reportFile) : null;
const active = verify && previous.rows.length === 3 ? cases.slice(0, 3) : cases;
const rows = [];

for (const [idx, c] of active.entries()) {
  let job;
  if (!verify) {
    const project = path.join(home, c.name);
    if (c.template) {
      const tpl = runDouyinCli(cli, ["template", project, "--engine", "canvas", "--name", "标准直通", "--json"]);
      assert.equal(tpl.exitCode, 0, tpl.stderr);
    } else {
      fs.cpSync(c.source, project, { recursive: true });
      if (c.editSeconds) {
        const htmlPath = path.join(project, "index.html");
        fs.writeFileSync(htmlPath, fs.readFileSync(htmlPath, "utf8").replace('"roundSeconds":15', `"roundSeconds":${c.editSeconds}`));
      }
      if (c.landscape) {
        write(path.join(project, "publish.config.json"), {
          title: "极速点星横屏",
          platforms: { "douyin-xiaozhan": { orientation: "landscape", feedOrientation: "landscape" } }
        });
      }
      if (c.actions) {
        const cfgPath = path.join(project, "publish.config.json");
        const existing = fs.existsSync(cfgPath) ? read(cfgPath) : {};
        write(cfgPath, { ...existing, adapt: { ...(existing.adapt || {}), douyin: { actions: c.actions } } });
      }
    }
    const beforeSha = inventory(project).sha;
    job = await build(project, ["douyin-xiaozhan"]);
    assert.equal(inventory(project).sha, beforeSha);
  } else {
    const prevRow = previous.rows[idx];
    assert.equal(prevRow.name, c.name);
    job = read(path.join(home, "jobs", prevRow.jobId, "job.json"));
    assert.equal(job.releaseId, prevRow.releaseId);
  }

  const [t] = job.targets;
  assert.equal(t.platformId, "douyin-xiaozhan");
  assert.equal(t.outcome, "candidate", `${c.name}: ${t.code} ${t.reason}`);
  assert.equal(t.checks.official, "cli_simulator_passed");
  assert.equal(t.checks.browser.deviceValidation, "not_verified");
  assert.equal(t.checks.browser.check.errors.length, 0);
  assert.equal(t.checks.browser.feed.dprLayoutMismatch, false);
  assert.equal(t.checks.browser.detail.startup, "passed");

  const v = await verifyRelease(job.releaseId, ["douyin-xiaozhan"]);
  const [vt] = v.targets;
  assert.equal(vt.outcome, "candidate", `${c.name} verify: ${vt.code} ${vt.reason}`);
  assert.equal(vt.archiveSha256, t.archiveSha256);
  assert.equal(vt.checks.browser.feed.dprLayoutMismatch, false);
  assert.equal(vt.checks.browser.detail.startup, "passed");
  if (verify) {
    assert.equal(vt.archiveSha256, previous.rows[idx].archiveSha256);
  }
  const zipDisk = digest(fs.readFileSync(path.join(home, "releases", job.releaseId, "douyin-xiaozhan", "game.zip")));
  assert.equal(zipDisk, t.archiveSha256);

  const row = {
    name: c.name,
    mode: t.mode,
    orientation: t.orientation,
    feedOrientation: t.feedOrientation,
    detailEntryMode: t.detailEntryMode,
    jobId: job.jobId,
    releaseId: job.releaseId,
    verificationId: v.verificationId,
    archiveSha256: t.archiveSha256,
    zipBytes: t.zipBytes,
    cliVersion: vt.checks.browser.cliVersion,
    feedActions: vt.checks.browser.feed.actions,
    feedRoundTrip: vt.checks.browser.feed.roundTrip,
    dprLayoutMismatch: vt.checks.browser.feed.dprLayoutMismatch,
    detailStartup: vt.checks.browser.detail.startup,
    deviceValidation: vt.checks.browser.deviceValidation
  };
  console.log(c.name, JSON.stringify({
    mode: row.mode,
    detailEntryMode: row.detailEntryMode,
    zipBytes: row.zipBytes,
    actions: row.feedActions,
    roundTrip: row.feedRoundTrip,
    dprMismatch: row.dprLayoutMismatch,
    detail: row.detailStartup
  }));
  rows.push(row);
}

const outName = verify ? `douyin-${process.platform}-verify.json` : "report.json";
write(path.join(home, outName), { cli: cliInfo, rows });
console.log(outName);

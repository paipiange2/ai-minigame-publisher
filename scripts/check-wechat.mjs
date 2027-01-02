#!/usr/bin/env node
/**
 * End-to-end verification runner for EasyGame V3.3 WeChat Mini Game Canvas 2D migration.
 * Exercises:
 *   1. examples/demo-h5 (edited roundSeconds=23) -> build + runtime sim + frozen verifyRelease
 *   2. tests/fixtures/wechat-canvas2d (tap, drag, timer, save, multi-file ESM + assets) -> build + verifyRelease
 *   3. Standard WeChat Mini Game project passthrough -> build + verifyRelease
 * Usage:
 *   node scripts/check-wechat.mjs [--verify]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { inventory } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { updateCanvasRules } from "../.agents/skills/easygame/scripts/canvas-targets.mjs";
import { findWechatCli } from "../.agents/skills/easygame/scripts/adapt/wechat.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const runVerify = process.argv.includes("--verify");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-check-wechat-"));
const prevHome = process.env.EASYGAME_ADAPT_HOME;
process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "adapt-home");

try {
  const cli = findWechatCli();
  const cases = [];

  // Case 1: demo-h5 with edited roundSeconds=23
  const demoDir = path.join(tmp, "demo-23s");
  fs.cpSync(path.join(REPO, "examples", "demo-h5"), demoDir, { recursive: true });
  const demoHtml = path.join(demoDir, "index.html");
  fs.writeFileSync(demoHtml, updateCanvasRules(fs.readFileSync(demoHtml, "utf8"), 23), "utf8");
  const demoShaBefore = inventory(demoDir).sha;
  const demoJob = await build(demoDir, ["wechat-minigame"]);
  if (inventory(demoDir).sha !== demoShaBefore) throw new Error("demo-h5 source was modified");
  cases.push({ name: "demo-h5-23s", job: demoJob });

  // Case 2: multi-file wechat-canvas2d benchmark (tap, drag, timer, save)
  const benchJob = await build(path.join(REPO, "tests", "fixtures", "wechat-canvas2d"), ["wechat-minigame"]);
  cases.push({ name: "wechat-canvas2d-benchmark", job: benchJob });

  // Case 3: standard WeChat Mini Game passthrough
  const stdDir = path.join(tmp, "standard-wx");
  fs.mkdirSync(stdDir, { recursive: true });
  fs.writeFileSync(path.join(stdDir, "game.json"), JSON.stringify({ deviceOrientation: "portrait" }));
  fs.writeFileSync(path.join(stdDir, "project.config.json"), JSON.stringify({ compileType: "game", appid: "touristappid", projectname: "StdWx" }));
  fs.writeFileSync(path.join(stdDir, "game.js"), `
const canvas = wx.createCanvas();
const ctx = canvas.getContext("2d");
ctx.fillStyle = "#0f172a";
ctx.fillRect(0, 0, 390, 844);
wx.onTouchStart(() => { wx.setStorageSync("std_save", "ok"); });
wx.onHide(() => {});
wx.onShow(() => {});
`, "utf8");
  const stdJob = await build(stdDir, ["wechat-minigame"]);
  cases.push({ name: "standard-wechat-passthrough", job: stdJob });

  const results = [];
  for (const item of cases) {
    const t = item.job.targets[0];
    if (!t || t.outcome !== "candidate" || t.checks?.browser?.status !== "passed") {
      throw new Error(`Case ${item.name} failed: ${t?.code || item.job.status} ${t?.reason || item.job.error || ""}`);
    }
    let verifyStatus = "skipped";
    if (runVerify) {
      const v = await verifyRelease(item.job.releaseId, ["wechat-minigame"]);
      const vt = v.targets[0];
      if (!vt || vt.outcome !== "candidate" || vt.archiveSha256 !== t.archiveSha256) {
        throw new Error(`Verify failed for ${item.name}: ${vt?.reason || "unknown"}`);
      }
      verifyStatus = "passed";
    }
    results.push({
      name: item.name,
      mode: t.mode,
      outcome: t.outcome,
      official: t.checks.official,
      deviceValidation: t.checks.browser.deviceValidation,
      runtime: t.checks.browser.runtime,
      zipBytes: t.zipBytes,
      archiveSha256: t.archiveSha256.slice(0, 16),
      verifyStatus
    });
  }

  console.log(JSON.stringify({
    ok: true,
    wechatCliDetected: Boolean(cli),
    verifiedFrozen: runVerify,
    cases: results
  }, null, 2));
} finally {
  if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
  else process.env.EASYGAME_ADAPT_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
}

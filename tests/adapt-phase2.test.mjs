import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultIds, ids, plan } from "../.agents/skills/easygame/scripts/adapt/plan.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { openBrowser } from "../.agents/skills/easygame/scripts/adapt/validate.mjs";
import { destinationFor } from "../.agents/skills/easygame/scripts/adapt/delivery.mjs";
import { updateCanvasRules } from "../.agents/skills/easygame/scripts/canvas-targets.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const DEMO = path.join(REPO, "examples", "demo-h5");

const sharedBrowser = await openBrowser();
test.after(async () => sharedBrowser?.close());
const browserTest = (name, run) => test(name, async t => {
  if (sharedBrowser) return run(t);
  assert.notEqual(process.env.EASYGAME_REQUIRE_BROWSER, "1", "Install playwright-core and Chromium");
  t.skip("Optional playwright-core or Chromium missing");
});

function withTempHome(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-p2-test-"));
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

test("taptap-maker and google-playground are registered as opt-in targets without altering defaultIds", () => {
  assert.equal(defaultIds.length, 6);
  assert.equal(defaultIds.includes("taptap-maker"), false);
  assert.equal(defaultIds.includes("google-playground"), false);
  assert.equal(ids.includes("taptap-maker"), true);
  assert.equal(ids.includes("google-playground"), true);
  assert.equal(ids.length, 11);

  const makerDest = destinationFor("taptap-maker", { devId: "123", appId: "456", versionName: "1.2.0" }, true);
  assert.equal(makerDest.action, "upload_mini_app_preview");
  assert.equal(makerDest.devId, "123");
  assert.equal(makerDest.appId, "456");

  const gpDest = destinationFor("google-playground", { gcpProject: "demo-proj" }, false);
  assert.equal(gpDest.action, "portal_handoff");
  assert.equal(gpDest.gcpProject, "demo-proj");
});

test("taptap-maker and google-playground block non-H5 minigame packages cleanly", () => withTempHome((tmp) => {
  const wxDir = path.join(tmp, "wx");
  fs.mkdirSync(wxDir, { recursive: true });
  fs.writeFileSync(path.join(wxDir, "game.js"), "wx.createCanvas();");
  fs.writeFileSync(path.join(wxDir, "game.json"), JSON.stringify({ deviceOrientation: "portrait" }));
  fs.writeFileSync(path.join(wxDir, "project.config.json"), JSON.stringify({ compileType: "game" }));

  const report = plan(wxDir, ["taptap-maker", "google-playground"]).report;
  for (const t of report.targets) {
    assert.equal(t.readiness, "blocked", t.platformId);
    assert.ok(t.blockers.includes("H5_ENTRY_REQUIRED"), t.platformId);
  }
}));

browserTest("taptap-maker builds and verifies independently from taptap-play without inheriting Play archive or digest", () => withTempHome(async () => {
  const job = await build(DEMO, ["taptap-play", "taptap-maker"]);
  assert.ok(job.releaseId);

  const play = job.targets.find(t => t.platformId === "taptap-play");
  const maker = job.targets.find(t => t.platformId === "taptap-maker");
  assert.equal(play.outcome, "verified");
  assert.equal(play.archiveRoot, "game");

  assert.equal(maker.outcome, "candidate");
  assert.equal(maker.archiveRoot, ".");
  assert.equal(maker.checks.browser.status, "passed");
  assert.equal(maker.checks.browser.environment, "taptap-maker-browser");
  assert.equal(maker.checks.browser.independentFromPlay, true);
  assert.equal(maker.checks.browser.deviceValidation, "not_verified");
  assert.notEqual(maker.archiveSha256, play.archiveSha256);
  assert.notEqual(maker.checksDigest, play.checksDigest);

  const verified = await verifyRelease(job.releaseId, ["taptap-maker"]);
  assert.equal(verified.targets[0].outcome, "candidate");
  assert.equal(verified.targets[0].archiveSha256, maker.archiveSha256);
  assert.equal(verified.targets[0].checks.browser.status, "passed");
  assert.equal(verified.targets[0].checks.browser.independentFromPlay, true);
}));

browserTest("google-playground builds and passes sandboxed offline iframe replay + frozen verifyRelease", () => withTempHome(async (tmp) => {
  const proj = path.join(tmp, "demo-23s");
  fs.cpSync(DEMO, proj, { recursive: true });
  const htmlPath = path.join(proj, "index.html");
  fs.writeFileSync(htmlPath, updateCanvasRules(fs.readFileSync(htmlPath, "utf8"), 23), "utf8");

  const job = await build(proj, ["google-playground"]);
  assert.equal(job.status, "partial");
  const target = job.targets[0];
  assert.equal(target.outcome, "candidate");
  assert.equal(target.checks.official, "not_run");
  assert.equal(target.checks.browser.status, "passed");
  assert.equal(target.checks.browser.embedded, true);
  assert.equal(target.checks.browser.sandboxedIframe, true);
  assert.equal(target.checks.browser.environment, "google-playground-iframe");
  assert.equal(target.checks.browser.deviceValidation, "not_verified");

  const verified = await verifyRelease(job.releaseId, ["google-playground"]);
  assert.equal(verified.targets[0].outcome, "candidate");
  assert.equal(verified.targets[0].archiveSha256, target.archiveSha256);
  assert.equal(verified.targets[0].checks.browser.embedded, true);
  assert.equal(verified.targets[0].checks.browser.status, "passed");
}));

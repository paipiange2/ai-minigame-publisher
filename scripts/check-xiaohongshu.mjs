#!/usr/bin/env node
/**
 * End-to-end verification runner for EasyGame V3.4 Xiaohongshu Widget strict offline CSP migration.
 * Exercises:
 *   1. examples/demo-h5 (edited roundSeconds=23) -> strict CSP build + Chromium replay + verifyRelease
 *   2. examples/slime-swell-zh (real multi-file ESM OpenGame) -> ESM->IIFE bundle + strict CSP replay + verifyRelease
 * Usage:
 *   node scripts/check-xiaohongshu.mjs [--verify]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { inventory, record } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { updateCanvasRules } from "../.agents/skills/easygame/scripts/canvas-targets.mjs";
import { diagnoseProject } from "../.agents/skills/easygame/scripts/project-doctor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const runVerify = process.argv.includes("--verify");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-check-xhs-"));
const prevHome = process.env.EASYGAME_ADAPT_HOME;
process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "adapt-home");

try {
  const cases = [];

  const demoDir = path.join(tmp, "demo-23s");
  fs.cpSync(path.join(REPO, "examples", "demo-h5"), demoDir, { recursive: true });
  const demoHtml = path.join(demoDir, "index.html");
  fs.writeFileSync(demoHtml, updateCanvasRules(fs.readFileSync(demoHtml, "utf8"), 23), "utf8");
  const demoShaBefore = inventory(demoDir).sha;
  const demoJob = await build(demoDir, ["xiaohongshu-widget"]);
  if (inventory(demoDir).sha !== demoShaBefore) throw new Error("demo-h5 source was modified");
  cases.push({ name: "demo-h5-23s", job: demoJob });

  const slimeJob = await build(path.join(REPO, "examples", "slime-swell-zh"), ["xiaohongshu-widget"]);
  cases.push({ name: "slime-swell-zh-esm", job: slimeJob });

  const results = [];
  for (const item of cases) {
    const t = item.job.targets[0];
    if (!t || t.outcome !== "candidate" || t.checks?.browser?.status !== "passed") {
      throw new Error(`Case ${item.name} failed: ${t?.code || item.job.status} ${t?.reason || item.job.error || ""}`);
    }
    const payloadDir = path.join(record("releases", item.job.releaseId), "xiaohongshu-widget", "payload");
    const doc = diagnoseProject({ projectDir: payloadDir });
    const doctorStatus = doc.platforms.find(p => p.id === "xiaohongshu-widget")?.status;
    if (doctorStatus !== "pass") throw new Error(`Doctor status for ${item.name} was ${doctorStatus}`);

    let verifyStatus = "skipped";
    if (runVerify) {
      const v = await verifyRelease(item.job.releaseId, ["xiaohongshu-widget"]);
      const vt = v.targets[0];
      if (!vt || vt.outcome !== "candidate" || vt.archiveSha256 !== t.archiveSha256 || vt.checks?.browser?.status !== "passed") {
        throw new Error(`Verify failed for ${item.name}: ${vt?.reason || "unknown"}`);
      }
      verifyStatus = "passed";
    }
    results.push({
      name: item.name,
      outcome: t.outcome,
      environment: t.checks.browser.environment,
      cspEnforced: t.checks.browser.cspEnforced,
      deviceValidation: t.checks.browser.deviceValidation,
      doctorStatus,
      changes: t.changes[0],
      zipBytes: t.zipBytes,
      archiveSha256: t.archiveSha256.slice(0, 16),
      verifyStatus
    });
  }

  console.log(JSON.stringify({ ok: true, verifiedFrozen: runVerify, cases: results }, null, 2));
} finally {
  if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
  else process.env.EASYGAME_ADAPT_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
}

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pruneAdaptStore } from "../.agents/skills/easygame/scripts/adapt/gc.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { digest, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { createStudioServer } from "../.agents/skills/easygame/scripts/studio.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const ADAPT_MJS = path.join(REPO, ".agents", "skills", "easygame", "scripts", "adapt.mjs");
const WECHAT_FIXTURE = path.join(REPO, "tests", "fixtures", "wechat-canvas2d");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("pruneAdaptStore defaults to dry-run, protects active jobs, submission ledgers, and retained releases + backing jobs, while reclaiming orphans and expired entries", async () => {
  const tmp = makeTempDir("eg-adapt-gc-");
  const adaptHome = path.join(tmp, "adapt-home");
  const prevHome = process.env.EASYGAME_ADAPT_HOME;
  const prevWechatCli = process.env.EASYGAME_WECHAT_CLI;
  process.env.EASYGAME_ADAPT_HOME = adaptHome;
  process.env.EASYGAME_WECHAT_CLI = "";

  try {
    // 1. Create two real sealed WeChat releases (no browser needed)
    const job1 = await build(WECHAT_FIXTURE, ["wechat-minigame"]);
    assert.ok(job1.releaseId);
    // Slightly age job1 & rel1 so retention ordering is deterministic
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(path.join(adaptHome, "releases", job1.releaseId), oldTime, oldTime);
    fs.utimesSync(path.join(adaptHome, "jobs", job1.jobId), oldTime, oldTime);

    const job2 = await build(WECHAT_FIXTURE, ["wechat-minigame"]);
    assert.ok(job2.releaseId);

    // 2. Seed a durable submission ledger entry pinning job1.releaseId
    const ledgerDir = path.join(adaptHome, "submissions", digest("ledger-pin"));
    write(path.join(ledgerDir, "intent.json"), {
      attemptId: randomUUID(),
      releaseId: job1.releaseId,
      jobId: job1.jobId
    });

    // 3. Seed an active running job (current PID) + staging dir + snapshot
    const activeJobId = "job_" + randomUUID();
    const activeStagingId = "rel_" + randomUUID();
    const activeSnapSha = digest("active-snap");
    const activeJobDir = path.join(adaptHome, "jobs", activeJobId);
    fs.mkdirSync(activeJobDir, { recursive: true });
    fs.writeFileSync(path.join(activeJobDir, "worker"), String(process.pid), "utf8");
    write(path.join(activeJobDir, "job.json"), {
      jobId: activeJobId,
      createdAt: oldTime.toISOString(),
      project: WECHAT_FIXTURE,
      status: "running",
      stagingId: activeStagingId,
      profile: { sourceTreeSha256: activeSnapSha },
      targets: [{ platformId: "wechat-minigame", phase: "building", outcome: "pending" }]
    });
    fs.mkdirSync(path.join(adaptHome, "releases", activeStagingId), { recursive: true });
    fs.mkdirSync(path.join(adaptHome, "snapshots", activeSnapSha), { recursive: true });
    fs.writeFileSync(path.join(adaptHome, "snapshots", activeSnapSha, "a.txt"), "active", "utf8");

    // 4. Seed reclaimable garbage: orphaned staging rel, old unreferenced job, old unreferenced snapshot, orphaned verification, cache entry
    const orphanRelId = "rel_" + randomUUID();
    const orphanJobId = "job_" + randomUUID();
    const orphanSnapSha = digest("orphan-snap");
    fs.mkdirSync(path.join(adaptHome, "releases", orphanRelId), { recursive: true });
    fs.writeFileSync(path.join(adaptHome, "releases", orphanRelId, "junk.bin"), Buffer.alloc(1024, 1));
    fs.mkdirSync(path.join(adaptHome, "jobs", orphanJobId), { recursive: true });
    write(path.join(adaptHome, "jobs", orphanJobId, "job.json"), {
      jobId: orphanJobId,
      createdAt: oldTime.toISOString(),
      project: WECHAT_FIXTURE,
      status: "failed",
      targets: []
    });
    fs.utimesSync(path.join(adaptHome, "jobs", orphanJobId), oldTime, oldTime);
    fs.mkdirSync(path.join(adaptHome, "snapshots", orphanSnapSha), { recursive: true });
    fs.writeFileSync(path.join(adaptHome, "snapshots", orphanSnapSha, "old.txt"), "stale", "utf8");
    fs.utimesSync(path.join(adaptHome, "snapshots", orphanSnapSha), oldTime, oldTime);
    fs.mkdirSync(path.join(adaptHome, "verifications", orphanRelId), { recursive: true });
    fs.writeFileSync(path.join(adaptHome, "verifications", orphanRelId, "r.json"), "{}", "utf8");
    fs.mkdirSync(path.join(adaptHome, "cache", "migrate"), { recursive: true });
    fs.writeFileSync(path.join(adaptHome, "cache", "migrate", "sample.json"), "{}", "utf8");

    // 5. Dry-run reports reclaimable garbage without deleting anything
    const dry = pruneAdaptStore({ keepReleases: 1, maxAgeDays: 0, clearCache: true, apply: false });
    assert.equal(dry.ok, true);
    assert.equal(dry.applied, false);
    assert.equal(dry.reclaimedBytes, 0);
    assert.ok(dry.reclaimableCount >= 5);
    assert.equal(dry.protected.activeJobs, 1);
    assert.equal(dry.protected.ledgerReleases, 1);
    assert.equal(fs.existsSync(path.join(adaptHome, "releases", orphanRelId)), true);

    // 6. Apply reclaims orphans/cache while preserving active job, ledger-pinned rel1, newest rel2, and submissions/
    const applied = pruneAdaptStore({ keepReleases: 1, maxAgeDays: 0, clearCache: true, apply: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied, true);
    assert.ok(applied.reclaimedBytes > 0);
    assert.equal(fs.existsSync(path.join(adaptHome, "releases", orphanRelId)), false);
    assert.equal(fs.existsSync(path.join(adaptHome, "jobs", orphanJobId)), false);
    assert.equal(fs.existsSync(path.join(adaptHome, "snapshots", orphanSnapSha)), false);
    assert.equal(fs.existsSync(path.join(adaptHome, "verifications", orphanRelId)), false);
    assert.equal(fs.existsSync(path.join(adaptHome, "cache", "migrate")), false);

    // Protected artifacts MUST survive intact
    assert.equal(fs.existsSync(path.join(adaptHome, "jobs", activeJobId)), true);
    assert.equal(fs.existsSync(path.join(adaptHome, "releases", activeStagingId)), true);
    assert.equal(fs.existsSync(path.join(adaptHome, "snapshots", activeSnapSha)), true);
    assert.equal(fs.existsSync(ledgerDir), true);
    assert.equal(fs.existsSync(path.join(adaptHome, "releases", job1.releaseId)), true);
    assert.equal(fs.existsSync(path.join(adaptHome, "releases", job2.releaseId)), true);

    // Retained releases MUST still pass frozen verifyRelease() after GC
    const v1 = await verifyRelease(job1.releaseId, ["wechat-minigame"]);
    assert.equal(v1.targets[0].checks.browser.status, "passed");
    const v2 = await verifyRelease(job2.releaseId, ["wechat-minigame"]);
    assert.equal(v2.targets[0].checks.browser.status, "passed");
  } finally {
    if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME = prevHome;
    if (prevWechatCli === undefined) delete process.env.EASYGAME_WECHAT_CLI;
    else process.env.EASYGAME_WECHAT_CLI = prevWechatCli;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI adapt.mjs gc and Studio POST /api/adapt/gc honor dry-run and apply modes", async () => {
  const tmp = makeTempDir("eg-adapt-gc-api-");
  const adaptHome = path.join(tmp, "adapt-home");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  const orphanRelId = "rel_" + randomUUID();
  fs.mkdirSync(path.join(adaptHome, "releases", orphanRelId), { recursive: true });
  fs.writeFileSync(path.join(adaptHome, "releases", orphanRelId, "temp.dat"), "123456", "utf8");

  const prevHome = process.env.EASYGAME_ADAPT_HOME;
  process.env.EASYGAME_ADAPT_HOME = adaptHome;

  const cliDry = spawnSync(process.execPath, [ADAPT_MJS, "gc", "--keep-releases", "0", "--max-age-days", "0", "--json"], {
    encoding: "utf8",
    env: { ...process.env, EASYGAME_ADAPT_HOME: adaptHome },
    windowsHide: true
  });
  assert.equal(cliDry.status, 0, cliDry.stderr);
  const dryJson = JSON.parse(cliDry.stdout);
  assert.equal(dryJson.applied, false);
  assert.equal(dryJson.byBucket.releases, 1);
  assert.equal(fs.existsSync(path.join(adaptHome, "releases", orphanRelId)), true);

  const server = createStudioServer({ workspaceDir: ws, adaptV3: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/adapt/gc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keepReleases: 0, maxAgeDays: 0, confirm: true })
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.applied, true);
    assert.equal(json.byBucket.releases, 1);
    assert.equal(fs.existsSync(path.join(adaptHome, "releases", orphanRelId)), false);
  } finally {
    if (prevHome === undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME = prevHome;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

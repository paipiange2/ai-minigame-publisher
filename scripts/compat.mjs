import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { inventory, read } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
export const lock = read(path.join(root, "tests/compat/v3.json"));
const sha = data => createHash("sha256").update(data).digest("hex");

// Include replay configuration and notices. Normalize Git checkout line endings only.
export function fingerprint(dir) {
  const files = inventory(dir).files.map(([name, , hash]) => {
    const bytes = fs.readFileSync(path.join(dir, name));
    return [name, bytes.includes(0) ? hash : sha(Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1"))];
  });
  return sha(JSON.stringify(files));
}

export function validate({ platforms, samples }) {
  assert.equal(new Set(platforms).size, 6);
  assert.equal(platforms.length, 6);
  for (const key of ["id", "dir", "sha256"]) {
    assert.equal(new Set(samples.map(s => s[key])).size, samples.length, `Duplicate ${key}`);
  }
  for (const s of samples) {
    assert.equal(s.matrix.length, platforms.length);
    assert.ok(s.matrix.every(x => ["support", "explore", "handoff", "unsupported"].includes(x)));
    assert.equal(fingerprint(path.join(root, s.dir)), s.sha256, `Version drift: ${s.id}`);
  }
}

export function score(rows) {
  const supported = rows.filter(r => r.scope === "support");
  const count = field => supported.filter(r => r[field] === true).length;
  return { total: rows.length, supported: supported.length, built: count("built"),
    boot: count("boot"), interaction: count("interaction"), verified: count("verified"),
    officialPending: supported.filter(r => r.official === "not_run").length };
}

export async function run(matrix=lock, parallel=1) {
  validate(matrix);
  const runs = path.join(root, "runs");
  fs.mkdirSync(runs, { recursive: true });
  const out = fs.mkdtempSync(path.join(runs, "compat-"));
  Object.assign(process.env, { EASYGAME_ADAPT_HOME: out, TMP: out, TEMP: out, TMPDIR: out });
  const rows = [];
  console.log(out);
  async function check(sample) {
    const project = path.join(root, sample.dir);
    const before = inventory(project).sha;
    let job;
    try {
      job = await build(project, matrix.platforms);
    } catch (err) {
      job = { error: err.message, code: err.code, targets: [] };
    }
    const changed = before !== inventory(project).sha;
    const batch=[];
    for (const [i, platform] of matrix.platforms.entries()) {
      const t = job.targets.find(item => item.platformId === platform);
      const browser = t?.checks?.browser;
      const built = !!(job.releaseDir && ["candidate", "verified"].includes(t?.outcome)
        && t.checks?.zip === "passed" && t.checks.assets === "passed"
        && sha(fs.readFileSync(path.join(job.releaseDir, platform, "game.zip"))) === t.archiveSha256
        && inventory(path.join(job.releaseDir, platform, "payload")).sha === t.payloadTreeSha256);
      const boot = built && job.baseline?.boot === true && browser?.boot === true;
      const interaction = boot && job.baseline.status === "passed" && browser.status === "passed";
      batch.push({ sample: sample.id, platform, scope: sample.matrix[i], changed, built, boot, interaction,
        verified: interaction && t.outcome === "verified" && t.checks.official !== "not_run",
        official: t?.checks?.official, outcome: t?.outcome ?? "not_run", baseline: job.baseline?.status ?? "not_run",
        code: t?.code ?? job.code, reason: t?.reason || job.error || browser?.reason,
        browser: browser?.browser, rule: t?.adapterVersion, jobId: job.jobId, releaseId: job.releaseId,
        archiveSha256: t?.archiveSha256, payloadTreeSha256: t?.payloadTreeSha256 });
    }
    fs.writeFileSync(path.join(out,"progress.ndjson"),JSON.stringify(batch)+"\n",{flag:"a"});
    rows.push(...batch);
    console.log(sample.id, job.status, job.error ?? "");
  }
  const queue = matrix.samples.slice();
  async function worker() {
    while (queue.length) await check(queue.shift());
  }
  const finished=await Promise.allSettled(Array.from({length:parallel},worker));
  for(const result of finished) if(result.status==="rejected") throw result.reason;
  const order=new Map(matrix.samples.map((s,i)=>[s.id,i]));
  rows.sort((a,b)=>order.get(a.sample)-order.get(b.sample));
  const summary = score(rows);
  const byPlatform = Object.fromEntries(matrix.platforms.map(p => [p, score(rows.filter(r => r.platform === p))]));
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify({
    lock:matrix, node: process.version, os: process.platform, summary, byPlatform, rows
  }, null, 2));
  console.table(byPlatform);
  console.log(summary);
  if (rows.some(r => r.changed || (r.scope === "support" && !r.interaction))) process.exitCode = 1;
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run();

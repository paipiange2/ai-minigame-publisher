// node scripts/check-saves.mjs [--verify runs/saves-…] — separate from the corpus.
import assert from "node:assert/strict";
import { loadIdentityError } from "../.agents/skills/easygame/scripts/adapt/load-identity.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkReplay, checkVerification } from "./audit100.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { digest, inventory, read, record, source, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const platforms = ["itch-io", "taptap-play", "bilibili-toy", "youtube-playables", "crazygames", "telegram-miniapp"];
const sdk = {
  "youtube-playables": ["ready", "frame", "interactive"],
  "telegram-miniapp": ["ready", "telegram"]
};
const state = (text, depth, pearls, action = {}) => [
  { ...action, expect:"#status", text },
  { expect:"#depth", text:String(depth), timeoutMs:1000 },
  { expect:"#pearls", text:String(pearls), timeoutMs:1000 }
];
// Only startup renders 新航程 / 继续航程, and only after the async read.
const originalSteps = [
  ...state("新航程", 0, 0),
  ...state("已保存", 12, 3, {click:"#reef", requireChange:true}),
  ...state("继续航程", 12, 3, {reload:true}),
  ...state("满载而归", 29, 8, {click:"#cave", requireChange:true}),
  ...state("继续航程", 29, 8, {reload:true}),
  ...state("已清空", 0, 0, {click:"#clear", requireChange:true}),
  ...state("新航程", 0, 0, {reload:true})
];
const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 2 && args[0] === "--verify" && args[1]),
  "node scripts/check-saves.mjs [--verify <saves-dir>]");
if (!args.length) fs.mkdirSync(path.join(root,"runs"), {recursive:true});
const home = args.length ? path.resolve(args[1]) : fs.mkdtempSync(path.join(root,"runs/saves-"));
process.env.EASYGAME_ADAPT_HOME = home;
console.log(home);
// Preserve the exact original 21-step contract for frozen v1 reports.
const previous=args.length?read(path.join(home,"report.json")):null;
const extended=!previous || previous.version===2;
const steps=extended?originalSteps.flatMap((s,i)=>{
  const action=originalSteps[i-2];
  if(!action?.reload) return [s];
  const {reload,...expected}=action;
  return [s,{...expected,reopen:true},originalSteps[i-1],s];
}):originalSteps;
const loads = [0, ...steps.flatMap((s,i) => s.reload || s.reopen ? [i+1] : [])];

function auditLoads(dir, trace) {
  const { platformId, offline, resources } = trace;
  assert.equal(trace.embedded, platformId === "itch-io");
  assert.deepEqual(trace.loads.map(l => l.step), loads);
  assert.deepEqual(trace.events, trace.loads.flatMap(l => l.events));
  const events = !offline && sdk[platformId] || ["ready"];
  let start = 0, tab=1;
  for (const [i, load] of trace.loads.entries()) {
    const reopen=steps[load.step-1]?.reopen;
    if(reopen) tab++;
    if(extended) assert.equal(load.tab,tab);
    assert.equal(load.navigationType, i && !reopen ? "reload" : "navigate");
    assert.equal(loadIdentityError(trace.loads,i,trace.embedded),undefined);
    assert.deepEqual(load.events, events);
    assert.equal(load.screenshot, i ? `${reopen?"reopen":"reload"}-${load.step}.png` : "start.png");
    assert.ok(fs.statSync(path.join(dir, load.screenshot)).size > 0);
    assert.equal(load.resourceStart, start);
    const files = resources.slice(start, load.resourceEnd);
    assert.equal(files.filter(r => r.file === "index.html" && r.status === "served").length, 1);
    if (sdk[platformId])
      assert.equal(files.filter(r => r.status === (offline ? "simulated_failure" : "mocked")).length, 1);
    start = load.resourceEnd;
  }
  assert.equal(start, resources.length);
  let status;
  for (const s of trace.steps.filter(s => s.expect === "#status")) {
    if (status) assert.equal(s.before, status, `Unexpected status before step ${s.step}`);
    status = s.actual;
  }
}

function audit(dir, target) {
  const trace = read(path.join(dir,"replay.json"));
  assert.equal(target.checks.browser.status, "passed");
  assert.equal(target.checks.browser.boot, true);
  checkReplay(trace, target, steps);
  auditLoads(dir, trace);
  if (sdk[target.platformId]) {
    const offlineDir = path.join(dir,"sdk-offline");
    const offline = read(path.join(offlineDir,"replay.json"));
    assert.equal(offline.offline, true);
    for (const key of ["status","platformId","browser","payloadTreeSha256","viewport"])
      assert.deepEqual(offline[key], trace[key], `Offline ${key} drift`);
    // The first pre-read can race IndexedDB; only compare settled observations.
    const settled = t => t.steps.map(({before,...s}) => s);
    assert.deepEqual(settled(offline), settled(trace));
    auditLoads(offlineDir, offline);
  }
  return path.relative(home, path.join(dir,"replay.json"));
}

// Drop just one write in each disposable copy. The in-memory score must
// still pass; only a specific post-reload mismatch counts as a rejection.
const losses = [
  {store:"localStorage", selector:"#depth", write:"localStorage.setItem(key, String(depth));", replace:""},
  {store:"IndexedDB", selector:"#pearls", write:'store.put(pearls, "pearls")', replace:'store.get("pearls")'}
];
if(extended) losses.push({store:"sessionStorage",selector:"#depth",write:"localStorage.",replace:"sessionStorage.",tabOnly:true});

async function negative(project, loss) {
  const copy = path.join(home, `lost-${loss.store}`);
  fs.cpSync(project, copy, {recursive:true});
  const file = path.join(copy,"index.html");
  const html = fs.readFileSync(file,"utf8");
  assert.equal(html.split(loss.write).length, loss.tabOnly?4:2);
  fs.writeFileSync(file, html.replaceAll(loss.write,loss.replace));
  const job = await build(copy, ["itch-io"], {mode:"off"});
  return checkLoss(job.jobId, loss);
}

function checkLoss(jobId, {store, selector, tabOnly}) {
  const dir = record("jobs",jobId);
  const job = read(path.join(dir,"job.json"));
  const file = path.join(dir,"baseline/replay.json");
  const trace = read(file);
  const step = steps.findIndex((s,i) => i >= loads[tabOnly?2:1] && s.expect === selector) + 1;
  assert.equal(job.status, "failed");
  assert.equal(job.code, "REPLAY_ASSERTION_FAILED", job.error);
  assert.ok(!job.releaseId && job.targets.every(t => t.outcome === "blocked"));
  assert.equal(trace.status, "failed");
  assert.equal(trace.platformId, "source");
  assert.equal(trace.error.code, job.code);
  assert.equal(trace.error.location.step, step);
  assert.equal(trace.error.location.selector, selector);
  assert.equal(trace.loads[1].navigationType, "reload");
  if(tabOnly) {
    assert.equal(trace.loads[2].navigationType,"navigate");
    assert.equal(trace.loads[2].tab,2);
    assert.equal(trace.steps[7].actual,"12");
  }
  assert.equal(trace.steps.length, step);
  for (const [i,s] of trace.steps.entries()) {
    const failed = s.step === step;
    const {step:n, status, actual, before, ...action} = s;
    assert.equal(n, i+1);
    assert.deepEqual(action, steps[i]);
    assert.equal(status, failed ? "failed" : "passed");
    assert.equal(actual, failed ? "0" : s.text);
  }
  return {store, jobId, code:job.code, step, selector, expected:steps[step-1].text,
    actual:trace.steps.at(-1).actual, evidence:path.relative(home,file)};
}

async function verify(job, previous) {
  const release = read(path.join(record("releases",job.releaseId),"release.json"));
  assert.deepEqual(release.platforms, platforms);
  assert.deepEqual(release.verification.replay, steps);
  assert.deepEqual(job.targets.map(t => t.platformId), platforms);
  assert.equal(job.baseline.status, "passed");
  for (const t of job.targets) {
    assert.ok(["candidate","verified"].includes(t.outcome), `${t.platformId}: ${t.reason}`);
    assert.equal(t.strategy, "rules");
  }
  const verification = await verifyRelease(job.releaseId, platforms);
  const { verificationId, evidenceDir } = verification;
  console.log(evidenceDir);
  assert.equal(verification.replaySource, "release");
  assert.equal(verification.replayDigest, digest({adapt:{replay:steps},platforms:{"taptap-play":{}}}));
  assert.deepEqual(verification.targets.map(t => t.platformId), platforms);
  const rows = job.targets.map((target,i) => {
    const platform = target.platformId;
    const result = verification.targets[i];
    assert.notEqual(result.outcome, "failed", `${platform}: ${result.reason}`);
    const verified = checkVerification(verification, verificationId, job, target);
    const evidence = audit(verified.evidence, verified);
    const { outcome, archiveSha256, payloadTreeSha256 } = verified;
    const row = {platform, outcome, archiveSha256, payloadTreeSha256, official:verified.checks.official};
    if (previous) {
      for (const key of Object.keys(row)) assert.equal(previous.rows[i][key], row[key], `${platform}: ${key} drift`);
    } else {
      const dir = path.join(record("jobs",job.jobId),"targets",platform,"evidence");
      row.buildEvidence = audit(dir, target);
    }
    console.log(platform, outcome, evidence);
    return {...row, evidence, passed:true};
  });
  return {jobId:job.jobId, releaseId:job.releaseId, releaseDigest:job.releaseDigest,
    sourceTreeSha256:verification.sourceTreeSha256, verificationId, rows};
}

async function main() {
  const original = path.join(root,"tests/fixtures/save-game");
  const originalHash = inventory(original).sha;
  const project = path.join(home,"save-game");
  fs.cpSync(original, project, {recursive:true});
  write(path.join(project,"publish.config.json"), {adapt:{replay:steps}});
  const copyHash = inventory(project).sha;
  const {tree, profile} = source(project);
  assert.equal(tree.sha, source(original).tree.sha);
  assert.equal(profile.ready, true);
  const job = await build(project, platforms, {mode:"off"});
  assert.equal(job.baseline?.status, "passed", job.error || job.baseline?.reason);
  assert.equal(job.profile.sourceTreeSha256, tree.sha);
  const baseline = audit(path.join(record("jobs",job.jobId),"baseline"),
    {platformId:"source", payloadTreeSha256:tree.sha, checks:{browser:job.baseline}});
  const result = await verify(job);
  const negatives = [];
  for (const loss of losses) {
    const rejected = await negative(project, loss);
    negatives.push(rejected);
    console.log(rejected.store, rejected.code, rejected.selector, rejected.evidence);
  }
  const integrity = inventory(original).sha === originalHash && inventory(project).sha === copyHash;
  const summary = {integrity, total:platforms.length, passed:result.rows.length, rejected:negatives.length};
  write(path.join(home,"report.json"), {version:2,summary, originalHash, copyHash, steps, baseline, negatives, ...result});
  console.log(summary);
  assert.ok(integrity, "Source or build input changed");
}

async function recheck() {
  const report = previous;
  assert.deepEqual(report.steps, steps);
  assert.deepEqual(report.summary, {integrity:true, total:platforms.length, passed:platforms.length, rejected:losses.length});
  assert.deepEqual(report.rows.map(r => r.platform), platforms);
  assert.ok(report.rows.every(r => r.passed === true));
  // Re-read the negative jobs as well. A count in the summary is not
  // evidence that a specific storage failure was actually detected.
  assert.equal(report.negatives.length,losses.length);
  assert.equal(new Set(report.negatives.map(row=>row.jobId)).size,losses.length);
  for(const [i,loss] of losses.entries()) {
    const original=report.negatives[i];
    const actual=checkLoss(original.jobId,loss);
    const normalize=row=>({...row,evidence:row.evidence.replaceAll("\\","/")});
    assert.deepEqual(normalize(actual),normalize(original),`Negative trace drift for ${loss.store}`);
  }
  const job = read(path.join(record("jobs",report.jobId),"job.json"));
  for (const key of ["jobId","releaseId","releaseDigest"]) assert.equal(job[key], report[key]);
  assert.equal(job.profile.sourceTreeSha256, report.sourceTreeSha256);
  const result = await verify(job, report);
  assert.notEqual(result.verificationId, report.verificationId);
  const file = path.join(home,`saves-${process.platform}-${result.verificationId}.json`);
  write(file, {os:process.platform, node:process.version, ...result});
  console.log(file);
}

if (args.length) await recheck();
else await main();

// node scripts/check-save-migration.mjs [--verify runs/migration-…] — separate from the corpus.
import assert from "node:assert/strict";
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
  "youtube-playables": { file:"https://www.youtube.com/game_api/v1", events:["ready", "frame", "interactive"] },
  "telegram-miniapp": { file:"https://telegram.org/js/telegram-web-app.js", events:["ready", "telegram"] }
};
const oldKey = "lighthouse.save.v1";
const newKey = "lighthouse.save.v2";
const legacy = JSON.stringify({ version:1, depth:12, pearls:3 });
const migrated = JSON.stringify({ version:2, depth:12, pearls:3 });
const advanced = JSON.stringify({ version:2, depth:24, pearls:6 });
const incompatibleSave = JSON.stringify({ version:99, depth:12, pearls:3 });
const corruptSave = '{"version":1,"depth":';
const interruptedNew = '{"version":2,"de';

const state = (text, depth, pearls, action = {}) => [
  { ...action, expect:"#status", text },
  { expect:"#depth", text:String(depth), timeoutMs:1000 },
  { expect:"#pearls", text:String(pearls), timeoutMs:1000 }
];
const positiveLocal = { [oldKey]:legacy };
const positiveSteps = [
  ...state("发现旧版存档", 12, 3),
  ...state("迁移完成，刷新后验证", 12, 3, {click:"#migrate", requireChange:true}),
  ...state("迁移已验证", 12, 3, {reload:true}),
  ...state("继续航程", 12, 3, {reload:true}),
  ...state("已保存", 24, 6, {click:"#reef", requireChange:true}),
  ...state("继续航程", 24, 6, {reload:true}),
  ...state("已清空", 0, 0, {click:"#clear", requireChange:true}),
  ...state("新航程", 0, 0, {reload:true})
];
// Snapshots: after migrate (old kept), after read-back verify (old removed),
// after play, after clear, final boot. Seeded keys must match the fixture.
const positiveExpected = [
  { [oldKey]:legacy, [newKey]:migrated },
  { [newKey]:migrated },
  { [newKey]:advanced },
  {},
  {}
];

const scenarios = [
  {
    name:"incompatible-legacy",
    local:{ [oldKey]:incompatibleSave },
    steps:[
      ...state("旧版存档不兼容", 0, 0),
      ...state("旧版存档不兼容", 0, 0, {reload:true}),
      ...state("新航程", 0, 0, {click:"#ignore", requireChange:true}),
      ...state("已保存", 12, 3, {click:"#reef", requireChange:true}),
      ...state("继续航程", 12, 3, {reload:true})
    ],
    expected:[
      { [oldKey]:incompatibleSave },
      { [oldKey]:incompatibleSave, [newKey]:migrated },
      { [oldKey]:incompatibleSave, [newKey]:migrated }
    ]
  },
  {
    name:"corrupt-legacy",
    local:{ [oldKey]:corruptSave },
    steps:[
      ...state("旧存档损坏", 0, 0),
      ...state("旧存档损坏", 0, 0, {reload:true}),
      ...state("新航程", 0, 0, {click:"#ignore", requireChange:true}),
      ...state("已保存", 12, 3, {click:"#reef", requireChange:true}),
      ...state("继续航程", 12, 3, {reload:true})
    ],
    expected:[
      { [oldKey]:corruptSave },
      { [oldKey]:corruptSave, [newKey]:migrated },
      { [oldKey]:corruptSave, [newKey]:migrated }
    ]
  },
  {
    // Double-write interrupted after the new save was written but before the
    // next boot verified it and dropped the legacy copy.
    name:"double-write-interrupted",
    local:{ [oldKey]:legacy, [newKey]:migrated },
    steps:[
      ...state("迁移已验证", 12, 3),
      ...state("继续航程", 12, 3, {reload:true}),
      ...state("已保存", 24, 6, {click:"#reef", requireChange:true}),
      ...state("继续航程", 24, 6, {reload:true})
    ],
    expected:[
      { [newKey]:migrated },
      { [newKey]:advanced },
      { [newKey]:advanced }
    ]
  },
  {
    // Double-write interrupted while the new save was still truncated/corrupt.
    name:"double-write-corrupt-new",
    local:{ [oldKey]:legacy, [newKey]:interruptedNew },
    steps:[
      ...state("新存档损坏，已回退旧版", 12, 3),
      ...state("新存档损坏，已回退旧版", 12, 3, {reload:true}),
      ...state("迁移完成，刷新后验证", 12, 3, {click:"#migrate", requireChange:true}),
      ...state("迁移已验证", 12, 3, {reload:true}),
      ...state("继续航程", 12, 3, {reload:true})
    ],
    expected:[
      { [oldKey]:legacy, [newKey]:interruptedNew },
      { [oldKey]:legacy, [newKey]:migrated },
      { [newKey]:migrated },
      { [newKey]:migrated }
    ]
  },
  {
    // The same legacy read/retention path when the YouTube SDK fails to load.
    name:"sdk-offline-corrupt-legacy",
    platform:"youtube-playables",
    local:{ [oldKey]:corruptSave },
    steps:[
      ...state("旧存档损坏", 0, 0),
      ...state("旧存档损坏", 0, 0, {reload:true}),
      ...state("新航程", 0, 0, {click:"#ignore", requireChange:true}),
      ...state("已保存", 12, 3, {click:"#reef", requireChange:true}),
      ...state("继续航程", 12, 3, {reload:true})
    ],
    expected:[
      { [oldKey]:corruptSave },
      { [oldKey]:corruptSave, [newKey]:migrated },
      { [oldKey]:corruptSave, [newKey]:migrated }
    ]
  },
  {
    // The pending double-write state must survive Telegram SDK offline boot.
    name:"sdk-offline-double-write",
    platform:"telegram-miniapp",
    local:{ [oldKey]:legacy, [newKey]:migrated },
    steps:[
      ...state("迁移已验证", 12, 3),
      ...state("继续航程", 12, 3, {reload:true}),
      ...state("已保存", 24, 6, {click:"#reef", requireChange:true}),
      ...state("继续航程", 24, 6, {reload:true})
    ],
    expected:[
      { [newKey]:migrated },
      { [newKey]:advanced },
      { [newKey]:advanced }
    ]
  },
  {
    // Both the new and legacy saves are corrupt; neither byte string is overwritten.
    name:"both-saves-corrupt",
    local:{ [oldKey]:corruptSave, [newKey]:corruptSave },
    steps:[
      ...state("新存档损坏，旧存档也损坏", 0, 0),
      ...state("新存档损坏，旧存档也损坏", 0, 0, {reload:true}),
      ...state("新航程", 0, 0, {click:"#ignore", requireChange:true}),
      ...state("已保存", 12, 3, {click:"#reef", requireChange:true}),
      ...state("继续航程", 12, 3, {reload:true})
    ],
    expected:[
      { [oldKey]:corruptSave, [newKey]:corruptSave },
      { [oldKey]:corruptSave, [newKey]:migrated },
      { [oldKey]:corruptSave, [newKey]:migrated }
    ]
  },
  {
    // A corrupt new save with an incompatible legacy version keeps both raw values.
    name:"corrupt-new-incompatible-legacy",
    local:{ [oldKey]:incompatibleSave, [newKey]:corruptSave },
    steps:[
      ...state("新存档损坏，旧版不兼容", 0, 0),
      ...state("新存档损坏，旧版不兼容", 0, 0, {reload:true}),
      ...state("新航程", 0, 0, {click:"#ignore", requireChange:true}),
      ...state("已保存", 12, 3, {click:"#reef", requireChange:true}),
      ...state("继续航程", 12, 3, {reload:true})
    ],
    expected:[
      { [oldKey]:incompatibleSave, [newKey]:corruptSave },
      { [oldKey]:incompatibleSave, [newKey]:migrated },
      { [oldKey]:incompatibleSave, [newKey]:migrated }
    ]
  },
  {
    // Closing the tab keeps durable storage, so migration still verifies on reopen.
    name:"reopen-verifies-migration",
    platform:"taptap-play",
    local:{ [oldKey]:legacy },
    steps:[
      ...state("发现旧版存档", 12, 3),
      ...state("迁移完成，刷新后验证", 12, 3, {click:"#migrate", requireChange:true}),
      ...state("迁移已验证", 12, 3, {reopen:true}),
      ...state("继续航程", 12, 3, {reopen:true}),
      ...state("已保存", 24, 6, {click:"#reef", requireChange:true}),
      ...state("继续航程", 24, 6, {reopen:true})
    ],
    expected:[
      { [oldKey]:legacy, [newKey]:migrated },
      { [newKey]:migrated },
      { [newKey]:advanced },
      { [newKey]:advanced }
    ]
  }
];

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 2 && args[0] === "--verify" && args[1]),
  "node scripts/check-save-migration.mjs [--verify <migration-dir>]");
if (!args.length) fs.mkdirSync(path.join(root, "runs"), {recursive:true});
const home = args.length ? path.resolve(args[1]) : fs.mkdtempSync(path.join(root, "runs/migration-"));
process.env.EASYGAME_ADAPT_HOME = home;
console.log(home);
const previous = args.length ? read(path.join(home, "report.json")) : null;
const fixture = path.join(root, "tests/fixtures/save-migration");

const snapshot = local => ({ localStorage:local, sessionStorage:{}, indexedDB:{} });
const relative = file => path.relative(home, file);
function normalize(row) {
  const slash = value => value.replaceAll("\\", "/");
  const copy = structuredClone(row);
  if (typeof copy.evidence === "string") copy.evidence = slash(copy.evidence);
  else if (copy.evidence) for (const key of Object.keys(copy.evidence)) copy.evidence[key] = slash(copy.evidence[key]);
  if (typeof copy.buildEvidence === "string") copy.buildEvidence = slash(copy.buildEvidence);
  return copy;
}

function auditTrace(dir, trace, { platformId, steps, expected, local, offline = false }) {
  assert.equal(trace.platformId, platformId);
  assert.equal(trace.offline, offline);
  assert.equal(trace.embedded, platformId === "itch-io");
  assert.deepEqual(trace.seed, { localStorage:local });
  const trackTabs = steps.some(s => s.reopen);
  const loads = [0, ...steps.flatMap((s, i) => s.reload || s.reopen ? [i+1] : [])];
  assert.deepEqual(trace.loads?.map(l => l.step), loads);
  assert.equal(trace.loads.length, expected.length);
  assert.deepEqual(trace.events, trace.loads.flatMap(l => l.events));
  const adapter = sdk[platformId];
  const expectedEvents = !offline && adapter ? adapter.events : ["ready"];
  let start = 0, tab = 1;
  for (const [i, load] of trace.loads.entries()) {
    const at = `${platformId} load at step ${load.step}`;
    const reopen = Boolean(steps[load.step-1]?.reopen);
    if (reopen) tab++;
    if (trackTabs) assert.equal(load.tab, tab, `${at}: wrong reopen tab`);
    else assert.equal(load.tab, undefined, `${at}: unexpected reopen tab`);
    assert.equal(load.navigationType, i && !reopen ? "reload" : "navigate", `${at}: wrong navigation type`);
    for (const key of ["timeOrigin", "gameTimeOrigin"])
      assert.ok(Number.isFinite(load[key]) && load[key] > (i ? trace.loads[i-1][key] : 0), `${at}: stale ${key}`);
    assert.ok(trace.embedded ? load.gameTimeOrigin > load.timeOrigin : load.gameTimeOrigin === load.timeOrigin,
      `${at}: wrong game document`);
    assert.deepEqual(load.events, expectedEvents, `${at}: unexpected events`);
    const shot = i ? `${reopen ? "reopen" : "reload"}-${load.step}.png` : "start.png";
    assert.equal(load.screenshot, shot, `${at}: wrong screenshot`);
    assert.ok(fs.statSync(path.join(dir, load.screenshot)).size > 0, `${at}: empty screenshot`);
    assert.equal(load.resourceStart, start, `${at}: resource gap or overlap`);
    const end = load.resourceEnd;
    assert.ok(Number.isInteger(end) && end > start && end <= trace.resources.length, `${at}: invalid resource end`);
    const files = trace.resources.slice(start, end);
    assert.ok(files[0]?.file === "index.html" && files.filter(r => r?.file === "index.html").length === 1,
      `${at}: missing or duplicate index.html`);
    assert.ok(files.every(r => typeof r?.file === "string" && r.file &&
      r.status === (adapter && r.file === adapter.file ? (offline ? "simulated_failure" : "mocked") : "served")),
      `${at}: unexpected resource status`);
    if (adapter) assert.equal(files.filter(r => r.file === adapter.file).length, 1, `${at}: wrong SDK load count`);
    assert.deepEqual(load.storage, snapshot(expected[i]), `${at}: storage drift`);
    start = end;
  }
  assert.equal(start, trace.resources.length, "Unclaimed replay resources");
  assert.deepEqual(trace.storage, snapshot(expected.at(-1)), `${platformId}: final storage drift`);
  assert.equal(trace.storageError, undefined, `${platformId}: storage snapshot failed`);
  assert.equal(trace.steps.length, steps.length, "Replay length drift");
  for (const [i, expectedStep] of steps.entries()) {
    const { step:n, status, before, actual, events, matched, ...action } = trace.steps[i];
    assert.equal(n, i + 1);
    assert.equal(status, "passed");
    assert.deepEqual(action, expectedStep, `Replay step ${n} drift`);
    assert.equal(actual, expectedStep.text, `Replay assertion ${n} failed`);
    if (expectedStep.requireChange) assert.notEqual(before, actual, `Replay step ${n} had no effect`);
  }
  assert.ok(trace.steps.some(s => s.click && Object.hasOwn(s, "before") && s.before !== s.actual),
    "Replay has no observed input effect");
}

function auditStorage(trace, expected, label) {
  assert.equal(trace.loads.length, expected.length, `${label}: load snapshot count drift`);
  for (const [i, load] of trace.loads.entries())
    assert.deepEqual(load.storage, snapshot(expected[i]), `${label}: load at step ${load.step} storage drift`);
  assert.deepEqual(trace.storage, snapshot(expected.at(-1)), `${label}: final storage drift`);
  assert.equal(trace.storageError, undefined, `${label}: storage snapshot failed`);
}

async function scenario(def) {
  const copy = path.join(home, `scenario-${def.name}`);
  fs.cpSync(fixture, copy, {recursive:true});
  write(path.join(copy, "publish.config.json"), { adapt:{ replay:def.steps, seed:{ localStorage:def.local } } });
  const job = await build(copy, [def.platform || "itch-io"], {mode:"off"});
  const row = checkScenario(def, job);
  if (sdk[def.platform]) Object.assign(row, await verifyScenario(def, job));
  return row;
}

async function verifyScenario(def, jobRef) {
  const platform = def.platform;
  const dir = record("jobs", jobRef.jobId);
  const storedJob = read(path.join(dir, "job.json"));
  const targetRow = storedJob.targets.find(t => t.platformId === platform);
  const release = read(path.join(record("releases", storedJob.releaseId), "release.json"));
  assert.deepEqual(release.verification.replay, def.steps);
  assert.deepEqual(release.verification.seed, { localStorage:def.local });
  const verification = await verifyRelease(storedJob.releaseId, [platform]);
  const { verificationId, evidenceDir } = verification;
  assert.equal(verification.replaySource, "release");
  assert.equal(verification.replayDigest,
    digest({ adapt:{ replay:def.steps, seed:{ localStorage:def.local } }, platforms:{ "taptap-play":{} } }));
  assert.equal(verification.status, "partial", `${def.name}: ${verification.targets[0]?.reason}`);
  assert.deepEqual(verification.targets.map(t => t.platformId), [platform]);
  const verified = checkVerification(verification, verificationId, storedJob, targetRow);
  assert.equal(verified.outcome, "candidate", `${def.name}: ${verified.reason}`);
  assert.equal(verified.checks.browser.status, "passed");
  assert.deepEqual(read(path.join(verified.evidence, "result.json")),
    JSON.parse(JSON.stringify(verified)));
  const onlineDir = verified.evidence;
  const online = read(path.join(onlineDir, "replay.json"));
  auditTrace(onlineDir, online,
    { platformId:platform, steps:def.steps, expected:def.expected, local:def.local });
  const offlineDir = path.join(onlineDir, "sdk-offline");
  const offline = read(path.join(offlineDir, "replay.json"));
  assert.equal(offline.offline, true);
  for (const key of ["status", "platformId", "browser", "payloadTreeSha256", "viewport"])
    assert.deepEqual(offline[key], online[key], `${def.name}: verified offline ${key} drift`);
  const settled = t => t.steps.map(({ before, ...s }) => s);
  assert.deepEqual(settled(offline), settled(online), `${def.name}: verified offline step drift`);
  auditTrace(offlineDir, offline,
    { platformId:platform, steps:def.steps, expected:def.expected, local:def.local, offline:true });
  console.log("frozen", def.name, verificationId, verified.outcome);
  return { frozen:{ outcome:verified.outcome, archiveSha256:verified.archiveSha256,
    payloadTreeSha256:verified.payloadTreeSha256, official:verified.checks.official,
    replayDigest:verification.replayDigest } };
}

function checkScenario(def, job) {
  const platform = def.platform || "itch-io";
  assert.equal(job.jobId?.startsWith("job_"), true, `${def.name}: missing job`);
  const dir = record("jobs", job.jobId);
  const storedJob = read(path.join(dir, "job.json"));
  const traceFile = path.join(dir, "baseline", "replay.json");
  const targetDir = path.join(dir, "targets", platform, "evidence");
  const targetFile = path.join(targetDir, "replay.json");
  const baseline = read(traceFile);
  const target = read(targetFile);
  assert.equal(storedJob.jobId, job.jobId);
  assert.ok(["completed", "partial"].includes(storedJob.status), `${def.name}: ${storedJob.error}`);
  assert.equal(storedJob.error, undefined);
  assert.equal(storedJob.baseline.status, "passed");
  const release = read(path.join(record("releases", storedJob.releaseId), "release.json"));
  assert.deepEqual(release.platforms, [platform]);
  assert.deepEqual(release.verification.replay, def.steps);
  assert.deepEqual(release.verification.seed, { localStorage:def.local });
  const targetRow = storedJob.targets.find(t => t.platformId === platform);
  assert.ok(["verified", "candidate"].includes(targetRow.outcome), `${def.name}: ${targetRow.reason}`);
  assert.equal(targetRow.outcome, sdk[platform] ? "candidate" : "verified");
  assert.equal(targetRow.checks.browser.status, "passed");
  auditTrace(path.join(dir, "baseline"), baseline,
    { platformId:"source", steps:def.steps, expected:def.expected, local:def.local });
  auditTrace(targetDir, target,
    { platformId:platform, steps:def.steps, expected:def.expected, local:def.local });
  const evidence = { baseline:relative(traceFile), target:relative(targetFile) };
  if (sdk[platform]) {
    const offlineDir = path.join(targetDir, "sdk-offline");
    const offlineFile = path.join(offlineDir, "replay.json");
    const offline = read(offlineFile);
    assert.equal(offline.offline, true);
    for (const key of ["status", "platformId", "browser", "payloadTreeSha256", "viewport"])
      assert.deepEqual(offline[key], target[key], `${def.name}: offline ${key} drift`);
    const settled = t => t.steps.map(({ before, ...s }) => s);
    assert.deepEqual(settled(offline), settled(target), `${def.name}: offline step drift`);
    auditTrace(offlineDir, offline,
      { platformId:platform, steps:def.steps, expected:def.expected, local:def.local, offline:true });
    evidence.offline = relative(offlineFile);
  }
  return {
    name:def.name,
    ...(def.platform ? { platform } : {}),
    jobId:storedJob.jobId,
    releaseId:storedJob.releaseId,
    seed:def.local,
    loads:target.loads.map(l => l.step),
    expected:def.expected,
    final:def.expected.at(-1),
    evidence
  };
}

async function auditPositive(verified) {
  const platform = verified.platformId;
  const dir = verified.evidence;
  const trace = read(path.join(dir, "replay.json"));
  assert.equal(verified.checks.browser.status, "passed");
  assert.equal(verified.checks.browser.boot, true);
  checkReplay(trace, verified, positiveSteps);
  auditStorage(trace, positiveExpected, platform);
  assert.deepEqual(trace.seed, { localStorage:positiveLocal });
  if (sdk[platform]) {
    const offlineDir = path.join(dir, "sdk-offline");
    const offline = read(path.join(offlineDir, "replay.json"));
    assert.equal(offline.offline, true);
    for (const key of ["status", "platformId", "browser", "payloadTreeSha256", "viewport"])
      assert.deepEqual(offline[key], trace[key], `Offline ${key} drift`);
    const settled = t => t.steps.map(({ before, ...s }) => s);
    assert.deepEqual(settled(offline), settled(trace));
    auditTrace(offlineDir, offline,
      { platformId:platform, steps:positiveSteps, expected:positiveExpected, local:positiveLocal, offline:true });
  }
  return relative(path.join(dir, "replay.json"));
}

async function verify(job, stored) {
  const release = read(path.join(record("releases", job.releaseId), "release.json"));
  assert.deepEqual(release.platforms, platforms);
  assert.deepEqual(release.verification.replay, positiveSteps);
  assert.deepEqual(release.verification.seed, { localStorage:positiveLocal });
  assert.deepEqual(job.targets.map(t => t.platformId), platforms);
  assert.equal(job.baseline.status, "passed");
  for (const t of job.targets) {
    assert.ok(["candidate", "verified"].includes(t.outcome), `${t.platformId}: ${t.reason}`);
    assert.equal(t.strategy, "rules");
  }
  const verification = await verifyRelease(job.releaseId, platforms);
  const { verificationId, evidenceDir } = verification;
  console.log(evidenceDir);
  assert.equal(verification.replaySource, "release");
  assert.equal(verification.replayDigest,
    digest({ adapt:{ replay:positiveSteps, seed:{ localStorage:positiveLocal } }, platforms:{ "taptap-play":{} } }));
  assert.deepEqual(verification.targets.map(t => t.platformId), platforms);
  const rows = [];
  for (const [i, target] of job.targets.entries()) {
    const platform = target.platformId;
    const result = verification.targets[i];
    assert.notEqual(result.outcome, "failed", `${platform}: ${result.reason}`);
    const verified = checkVerification(verification, verificationId, job, target);
    const evidence = await auditPositive(verified);
    const { outcome, archiveSha256, payloadTreeSha256 } = verified;
    const row = { platform, outcome, archiveSha256, payloadTreeSha256, official:verified.checks.official };
    if (stored) {
      for (const key of Object.keys(row)) assert.equal(stored.rows[i][key], row[key], `${platform}: ${key} drift`);
    } else {
      const dir = path.join(record("jobs", job.jobId), "targets", platform, "evidence");
      row.buildEvidence = relative(path.join(dir, "replay.json"));
      auditStorage(read(path.join(dir, "replay.json")), positiveExpected, `${platform} baseline build`);
    }
    console.log(platform, outcome, evidence);
    rows.push({ ...row, evidence, passed:true });
  }
  return { jobId:job.jobId, releaseId:job.releaseId, releaseDigest:job.releaseDigest,
    sourceTreeSha256:verification.sourceTreeSha256, verificationId, rows };
}

const markerFor = eol => [
  '      // Keep the legacy key until the next boot reads the new save back.',
  '      localStorage.setItem(newKey, JSON.stringify({ version:2, depth, pearls }));'
].join(eol);

function checkRejected(jobId) {
  const dir = record("jobs", jobId);
  const job = read(path.join(dir, "job.json"));
  const file = path.join(dir, "baseline", "replay.json");
  const trace = read(file);
  assert.equal(job.status, "failed");
  assert.equal(job.code, "REPLAY_ASSERTION_FAILED", job.error);
  assert.ok(!job.releaseId && job.targets.every(t => t.outcome === "blocked"));
  assert.equal(trace.status, "failed");
  assert.equal(trace.platformId, "source");
  assert.equal(trace.error.code, job.code);
  assert.equal(trace.error.location.step, 7);
  assert.equal(trace.error.location.selector, "#status");
  assert.deepEqual(trace.seed, { localStorage:positiveLocal });
  assert.equal(trace.steps.length, 7);
  assert.equal(trace.steps.at(-1).status, "failed");
  assert.equal(trace.steps.at(-1).before, "迁移完成，刷新后验证");
  assert.equal(trace.steps.at(-1).actual, "新存档损坏");
  assert.deepEqual(trace.storage.localStorage, { [newKey]:'{"version":2' });
  assert.equal(trace.storageError, undefined);
  for (const [i, s] of trace.steps.entries()) {
    const { step:n, status, before, actual, matched, events, ...action } = s;
    assert.equal(n, i + 1);
    assert.deepEqual(action, positiveSteps[i], `Rejected step ${i + 1} action drift`);
    assert.equal(status, i === 6 ? "failed" : "passed");
  }
  return {
    name:"remove-legacy-before-verify",
    jobId,
    code:job.code,
    step:7,
    selector:"#status",
    expected:"迁移已验证",
    actual:"新存档损坏",
    finalStorage:trace.storage.localStorage,
    evidence:relative(file)
  };
}

function checkOverwriteRejected(jobId) {
  const dir = record("jobs", jobId);
  const job = read(path.join(dir, "job.json"));
  const file = path.join(dir, "baseline", "replay.json");
  const trace = read(file);
  const def = scenarios.find(s => s.name === "double-write-corrupt-new");
  assert.equal(job.status, "failed");
  assert.equal(job.code, "REPLAY_ASSERTION_FAILED", job.error);
  assert.ok(!job.releaseId && job.targets.every(t => t.outcome === "blocked"));
  assert.equal(trace.status, "failed");
  assert.equal(trace.platformId, "source");
  assert.equal(trace.error.code, job.code);
  assert.equal(trace.error.location.step, 4);
  assert.equal(trace.error.location.selector, "#status");
  assert.deepEqual(trace.seed, { localStorage:def.local });
  assert.equal(trace.steps.length, 4);
  assert.equal(trace.steps.at(-1).status, "failed");
  assert.equal(trace.steps.at(-1).before, "新存档损坏，已回退旧版");
  assert.equal(trace.steps.at(-1).actual, "迁移已验证");
  assert.deepEqual(trace.storage.localStorage, { [newKey]:migrated });
  assert.equal(trace.storageError, undefined);
  for (const [i, s] of trace.steps.entries()) {
    const { step:n, status, before, actual, matched, events, ...action } = s;
    assert.equal(n, i + 1);
    assert.deepEqual(action, def.steps[i], `Overwrite step ${i + 1} action drift`);
    assert.equal(status, i === 3 ? "failed" : "passed");
  }
  return {
    name:"overwrite-corrupt-new-at-boot",
    jobId,
    code:job.code,
    step:4,
    selector:"#status",
    expected:def.expected[0],
    actual:trace.storage.localStorage,
    evidence:relative(file)
  };
}

async function main() {
  const fixtureHash = inventory(fixture).sha;
  const project = path.join(home, "save-migration");
  fs.cpSync(fixture, project, {recursive:true});
  write(path.join(project, "publish.config.json"),
    { adapt:{ replay:positiveSteps, seed:{ localStorage:positiveLocal } } });
  const copyHash = inventory(project).sha;
  const { tree, profile } = source(project);
  assert.equal(tree.sha, source(fixture).tree.sha);
  assert.equal(profile.ready, true);
  const job = await build(project, platforms, {mode:"off"});
  assert.equal(job.baseline?.status, "passed", job.error || job.baseline?.reason);
  assert.equal(job.profile.sourceTreeSha256, tree.sha);
  const baselineDir = path.join(record("jobs", job.jobId), "baseline");
  const baselineTrace = read(path.join(baselineDir, "replay.json"));
  checkReplay(baselineTrace, { platformId:"source", payloadTreeSha256:tree.sha, checks:{ browser:job.baseline } },
    positiveSteps);
  auditStorage(baselineTrace, positiveExpected, "baseline");
  assert.deepEqual(baselineTrace.seed, { localStorage:positiveLocal });
  const positive = await verify(job);

  const scenarioRows = [];
  for (const def of scenarios) {
    const row = await scenario(def);
    scenarioRows.push(row);
    console.log(def.name, row.loads.join(","), row.evidence.target);
  }

  const broken = path.join(home, "broken");
  fs.cpSync(fixture, broken, {recursive:true});
  write(path.join(broken, "publish.config.json"),
    { adapt:{ replay:positiveSteps, seed:{ localStorage:positiveLocal } } });
  const file = path.join(broken, "index.html");
  const html = fs.readFileSync(file, "utf8");
  const eol = html.includes("\r\n") ? "\r\n" : "\n";
  const marker = markerFor(eol);
  assert.equal(html.split(marker).length, 2, "Fixture marker missing or duplicated");
  fs.writeFileSync(file, html.replace(marker, [
    '      // Keep the legacy key until the next boot reads the new save back.',
    '      localStorage.removeItem(oldKey);',
    '      localStorage.setItem(newKey, \'{"version":2\');'
  ].join(eol)));
  const brokenJob = await build(broken, ["itch-io"], {mode:"off"});
  const rejected = checkRejected(brokenJob.jobId);
  console.log(rejected.name, rejected.code, rejected.selector, rejected.evidence);

  const overwrite = path.join(home, "broken-overwrite");
  fs.cpSync(fixture, overwrite, {recursive:true});
  const corrupt = scenarios.find(s => s.name === "double-write-corrupt-new");
  write(path.join(overwrite, "publish.config.json"),
    { adapt:{ replay:corrupt.steps, seed:{ localStorage:corrupt.local } } });
  const overwriteFile = path.join(overwrite, "index.html");
  const overwriteHtml = fs.readFileSync(overwriteFile, "utf8");
  const bootBranch = '      depth = legacy.depth; pearls = legacy.pearls; canMigrate = true;\n' +
    '      label = "新存档损坏，已回退旧版";';
  const bootEol = overwriteHtml.includes("\r\n") ? "\r\n" : "\n";
  const bootMarker = bootBranch.replaceAll("\n", bootEol);
  assert.equal(overwriteHtml.split(bootMarker).length, 2, "Fixture boot branch missing or duplicated");
  fs.writeFileSync(overwriteFile, overwriteHtml.replace(bootMarker,
    '      depth = legacy.depth; pearls = legacy.pearls; canMigrate = true;' + bootEol +
    '      localStorage.setItem(newKey, JSON.stringify({ version:2, depth, pearls }));' + bootEol +
    '      label = "新存档损坏，已回退旧版";'));
  const overwriteJob = await build(overwrite, ["itch-io"], {mode:"off"});
  const rejectedOverwrite = checkOverwriteRejected(overwriteJob.jobId);
  console.log(rejectedOverwrite.name, rejectedOverwrite.code, rejectedOverwrite.selector,
    rejectedOverwrite.evidence);

  const rejectedRows = [rejected, rejectedOverwrite];
  const integrity = inventory(fixture).sha === fixtureHash && inventory(project).sha === copyHash;
  const summary = { integrity, total:platforms.length, passed:positive.rows.length,
    scenarios:scenarioRows.length, rejected:rejectedRows.length };
  write(path.join(home, "report.json"), {
    version:6, summary, fixtureHash, copyHash, steps:positiveSteps,
    seed:{ localStorage:positiveLocal }, expected:positiveExpected,
    baseline:relative(path.join(baselineDir, "replay.json")),
    scenarios:scenarioRows, rejected:rejectedRows, ...positive
  });
  console.log(summary);
  assert.ok(integrity, "Source or build input changed");
}

async function recheck() {
  const report = previous;
  const frozen = { 1:4, 2:6, 3:8, 4:9 };
  assert.ok([1, 2, 3, 4, 5, 6].includes(report.version), "Unsupported migration report version");
  // Frozen reports keep the scenario set they were generated with.
  const expectedScenarios = scenarios.slice(0, frozen[report.version] ?? scenarios.length);
  const rejectedRows = Array.isArray(report.rejected) ? report.rejected : [report.rejected];
  assert.deepEqual(report.steps, positiveSteps);
  assert.deepEqual(report.seed, { localStorage:positiveLocal });
  assert.deepEqual(report.expected, positiveExpected);
  assert.deepEqual(report.summary, { integrity:true, total:platforms.length,
    passed:platforms.length, scenarios:expectedScenarios.length,
    rejected:report.version <= 4 ? 1 : rejectedRows.length });
  assert.deepEqual(report.rows.map(r => r.platform), platforms);
  assert.ok(report.rows.every(r => r.passed === true));
  assert.equal(inventory(fixture).sha, report.fixtureHash, "Fixture changed");
  const project = path.join(home, "save-migration");
  assert.equal(inventory(project).sha, report.copyHash, "Build input changed");

  assert.equal(report.scenarios.length, expectedScenarios.length);
  assert.equal(new Set(report.scenarios.map(row => row.jobId)).size, expectedScenarios.length);
  for (const [i, def] of expectedScenarios.entries()) {
    const original = report.scenarios[i];
    const actual = checkScenario(def, { jobId:original.jobId });
    if (report.version >= 6 && sdk[def.platform])
      Object.assign(actual, await verifyScenario(def, { jobId:original.jobId }));
    assert.deepEqual(normalize(actual), normalize(original), `Scenario trace drift for ${def.name}`);
  }
  for (const original of rejectedRows) {
    const check = original.name === "overwrite-corrupt-new-at-boot" ? checkOverwriteRejected : checkRejected;
    const actual = check(original.jobId);
    assert.deepEqual(normalize(actual), normalize(original), `Rejected trace drift for ${original.name}`);
  }

  const job = read(path.join(record("jobs", report.jobId), "job.json"));
  for (const key of ["jobId", "releaseId", "releaseDigest"]) assert.equal(job[key], report[key]);
  assert.equal(job.profile.sourceTreeSha256, report.sourceTreeSha256);
  const tree = source(project).tree;
  const baselineDir = path.join(record("jobs", job.jobId), "baseline");
  const baseline = read(path.join(baselineDir, "replay.json"));
  checkReplay(baseline, { platformId:"source", payloadTreeSha256:tree.sha, checks:{ browser:job.baseline } },
    positiveSteps);
  auditStorage(baseline, positiveExpected, "baseline");
  assert.deepEqual(baseline.seed, { localStorage:positiveLocal });

  const result = await verify(job, report);
  assert.notEqual(result.verificationId, report.verificationId);
  const file = path.join(home, `migration-${process.platform}-${result.verificationId}.json`);
  write(file, { os:process.platform, node:process.version, ...result });
  console.log(file);
}

if (args.length) await recheck();
else await main();

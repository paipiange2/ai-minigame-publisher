// node scripts/check-idb-upgrade.mjs [--verify runs/idb-upgrade-…] — outside the corpus.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkReplay, checkVerification } from "./audit100.mjs";
import { loadIdentityError } from "../.agents/skills/easygame/scripts/adapt/load-identity.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { digest, inventory, read, record, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const platforms = ["itch-io","taptap-play","bilibili-toy","youtube-playables","crazygames","telegram-miniapp"];
const sdk = {
  "youtube-playables":"https://www.youtube.com/game_api/v1",
  "telegram-miniapp":"https://telegram.org/js/telegram-web-app.js"
};
const legacy = [{key:"slot",value:{meters:24,bag:["pearl","coral"]}}];
const seed = {indexedDB:{voyage:{version:1,stores:{legacy}}}};
const check = (text,action={}) => ({expect:"output",text,...action});
const click = (click,text) => check(text,{click,requireChange:true});
const replay = [
  check("v1:24/2"),click("#abort","AbortError"),check("v1:24/2",{reopen:true}),
  click("#upgrade","升级完成"),check("v2:24/2",{reload:true}),
  click("#break","已写入坏档"),check("损坏",{reopen:true}),check("损坏",{reload:true}),
  click("#restore","已恢复"),check("v2:24/2",{reopen:true})
];

// Each load ends just before the next navigation, or after step ten.
const slot = {key:"slot",value:{depth:24,shells:2}};
const broken = {key:"slot",value:{depth:null}};
const snapshot = current => ({
  localStorage:{},sessionStorage:{},indexedDBVersions:{voyage:current ? 2 : 1},
  indexedDB:{voyage:current ? {legacy,current} : {legacy}}
});
const restored = snapshot([{...broken,key:"damaged"},slot]);
const expected = [snapshot(),snapshot([slot]),snapshot([broken]),snapshot([broken]),restored,restored];

function auditStorage(dir,trace) {
  assert.deepEqual(trace.seed,seed,`${dir}: original seed drift`);
  assert.equal(trace.storageError,undefined);
  assert.deepEqual(trace.steps.slice(1).map(s=>s.before),replay.slice(0,-1).map(s=>s.text));
  assert.equal(trace.loads.length,expected.length);
  for (const [i,load] of trace.loads.entries()) {
    const at = `${dir}: load ${load.step}, tab ${load.tab}`;
    assert.equal(load.storageError,undefined,at);
    assert.deepEqual(load.storage,expected[i],`${at}: storage drift`);
    assert.ok(fs.statSync(path.join(dir,load.screenshot)).size>0,at);
  }
  assert.deepEqual(trace.storage,restored,`${dir}: final storage drift`);
}

function audit(dir,target) {
  const trace = read(path.join(dir,"replay.json"));
  assert.equal(target.checks.browser.boot,true);
  assert.equal(target.checks.browser.status,"passed");
  checkReplay(trace,target,replay);
  auditStorage(dir,trace);
  const url = sdk[target.platformId];
  if (!url) return;

  const offlineDir = path.join(dir,"sdk-offline");
  const offline = read(path.join(offlineDir,"replay.json"));
  assert.equal(offline.offline,true);
  for (const key of ["platformId","browser","viewport","embedded","status","payloadTreeSha256"])
    assert.deepEqual(offline[key],trace[key],`${offlineDir}: ${key} drift`);
  // The first pre-read may precede the asynchronous IndexedDB boot.
  const settled = t => t.steps.map(({before,...step})=>step);
  assert.deepEqual(settled(offline),settled(trace));
  const navigation = t => t.loads.map(l=>[l.step,l.tab,l.navigationType,l.screenshot,l.resourceStart,l.resourceEnd]);
  assert.deepEqual(navigation(offline),navigation(trace));
  assert.deepEqual(offline.events,expected.map(()=>"ready"));
  for (const [i,load] of offline.loads.entries()) {
    assert.equal(loadIdentityError(offline.loads,i,offline.embedded),undefined);
    assert.deepEqual(load.events,["ready"]);
  }
  // checkReplay already verified one mocked SDK request per main load.
  assert.deepEqual(offline.resources,trace.resources.map(r=>r.file===url ? {...r,status:"simulated_failure"} : r));
  auditStorage(offlineDir,offline);
}

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length===2 && args[0]==="--verify" && args[1]),
  "node scripts/check-idb-upgrade.mjs [--verify <idb-upgrade-dir>]");
const root = fileURLToPath(new URL("../",import.meta.url));
const runs = path.join(root,"runs");
if (!args.length) fs.mkdirSync(runs,{recursive:true});
const home = args.length ? path.resolve(args[1]) : fs.mkdtempSync(path.join(runs,"idb-upgrade-"));
process.env.EASYGAME_ADAPT_HOME = home;
console.log(home);
const previous = args.length ? read(path.join(home,"report.json")) : null;
const version = previous ? previous.version : 2;
assert.ok([1,2].includes(version));
if (version===2) {
  // Check commits as soon as the UI acknowledges them, including states
  // that could be silently overwritten before the next page boundary.
  const legacySlot={database:"voyage",store:"legacy",...legacy[0]};
  const current=row=>({database:"voyage",store:"current",...row});
  const clean={database:"voyage",store:"current",key:"damaged",absent:true};
  for (const [i,step] of replay.entries()) {
    step.expectStorage=[{database:"voyage",version:i<3?1:2},legacySlot];
    if (i>=3) step.expectStorage.push(current(i>=5 && i<8?broken:slot),
      i>=8?current({...broken,key:"damaged"}):clean);
  }
}
let jobId;
if (args.length) {
  assert.match(previous.jobId,/^job_[\da-f-]{36}$/);
  jobId = previous.jobId;
} else {
  const fixture = path.join(root,"tests/fixtures/idb-upgrade");
  const game = path.join(home,"voyage");
  const original = inventory(fixture).sha;
  fs.cpSync(fixture,game,{recursive:true});
  write(path.join(game,"publish.config.json"),{adapt:{seed,replay}});
  const before = inventory(game).sha;
  const built = await build(game,platforms,{mode:"off"});
  jobId = built.jobId;
  assert.equal(inventory(game).sha,before);
  assert.equal(inventory(fixture).sha,original);
  assert.equal(built.profile.sourceTreeSha256,original);
}

const source = record("jobs",jobId);
const job = read(path.join(source,"job.json"));
assert.equal(job.jobId,jobId);
assert.equal(job.baseline?.status,"passed",job.error || job.baseline?.reason);
const {releaseId,releaseDigest} = job;
const sourceTreeSha256 = job.profile.sourceTreeSha256;
audit(path.join(source,"baseline"),{platformId:"source",payloadTreeSha256:sourceTreeSha256,
  checks:{browser:job.baseline}});
assert.deepEqual(job.targets.map(t=>t.platformId),platforms);
for (const target of job.targets) {
  assert.equal(target.strategy,"rules",target.reason);
  assert.ok(["verified","candidate"].includes(target.outcome),`${target.platformId}: ${target.reason}`);
  audit(path.join(source,"targets",target.platformId,"evidence"),target);
}
const frozen = record("releases",releaseId);
const release = read(path.join(frozen,"release.json"));
assert.equal(digest(release),releaseDigest);
assert.equal(release.sourceTreeSha256,sourceTreeSha256);
assert.deepEqual(release.verification.seed,seed);
assert.deepEqual(release.verification.replay,replay);
assert.deepEqual(release.platforms,platforms);
assert.deepEqual(release.targets,job.targets);
const rows = job.targets.map(({platformId:platform,archiveSha256,payloadTreeSha256,outcome,checks})=>{
  const dir = path.join(frozen,platform);
  assert.equal(digest(fs.readFileSync(path.join(dir,"game.zip"))),archiveSha256);
  assert.equal(inventory(path.join(dir,"payload")).sha,payloadTreeSha256);
  return {platform,archiveSha256,payloadTreeSha256,outcome,official:checks.official};
});
const report = {version,jobId,releaseId,releaseDigest,sourceTreeSha256,seed,replay,rows};

// Resolve evidence relative to the copied run, never the original machine's absolute paths.
function auditVerification(id) {
  assert.match(id,/^verify_[\da-f-]{36}$/);
  const dir = path.join(home,"verifications",releaseId,id);
  const v = read(path.join(dir,"verification.json"));
  assert.equal(v.replaySource,"release");
  assert.equal(v.replayDigest,digest({adapt:{replay,seed},
    platforms:{"taptap-play":{screenOrientation:release.verification.orientation}}}));
  assert.deepEqual(v.targets.map(t=>t.platformId),platforms);
  for (const target of job.targets) {
    const verified = checkVerification(v,id,job,target);
    const evidence = path.join(dir,target.platformId);
    assert.deepEqual(read(path.join(evidence,"result.json")),verified);
    audit(evidence,verified);
  }
}

if (previous) {
  const {verificationId,...original} = previous;
  assert.deepEqual(report,original);
  auditVerification(verificationId);
}
const {verificationId} = await verifyRelease(releaseId,platforms);
assert.notEqual(verificationId,previous?.verificationId);
auditVerification(verificationId);
const file = path.join(home,previous ? `idb-upgrade-${process.platform}-${verificationId}.json` : "report.json");
write(file,{...report,verificationId});
for (const row of rows) console.log(row.platform,row.outcome);
console.log(file);

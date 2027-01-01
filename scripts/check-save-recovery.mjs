// A disposable localStorage game; no model, platform login or real user data.
import assert from "node:assert/strict";
import { loadIdentityError } from "../.agents/skills/easygame/scripts/adapt/load-identity.mjs";
import fs from "node:fs";
import path from "node:path";
import { checkReplay, checkVerification } from "./audit100.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { digest, inventory, read, record, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const platforms=["itch-io","taptap-play","bilibili-toy","youtube-playables","crazygames","telegram-miniapp"];
const legacy='{ "version":1, "data":{"meters":24,"bag":6} }';
const seed={localStorage:{voyage:legacy}};
const fresh='{"version":3,"data":{"depth":24,"inventory":{"shells":6}}}';
const damaged='{"version":3,"data":';
const migrated={voyage:fresh,"voyage.bak":legacy};
const interrupted={...migrated,voyage:damaged};
const recovered={...migrated,"voyage.corrupt":damaged};
const newer={...recovered,voyage:'{"version":3,"data":{"depth":58,"inventory":{"shells":9}}}'};
const both={...recovered,voyage:'{"version":3,"data":{"depth":-1}}',"voyage.bak":"invalid"};
// Snapshots are captured before leaving each page and after the final step.
const expected=[seed.localStorage,migrated,interrupted,interrupted,recovered,{...recovered,voyage:damaged},newer,both,both,both];
const status=(text,action={})=>({expect:"#status",text,...action});
const click=(button,text)=>status(text,{click:"#"+button,requireChange:true});
const replay=[
  status("可升级 · 24 米 · 6 枚"),status("可升级 · 24 米 · 6 枚",{reload:true}),click("apply","已写入"),
  status("继续 · 24 米 · 6 枚",{reload:true}),click("damage","写入中断"),
  status("可恢复 · 24 米 · 6 枚",{reopen:true}),status("可恢复 · 24 米 · 6 枚",{reload:true}),click("apply","已写入"),
  status("继续 · 24 米 · 6 枚",{reopen:true}),click("damage","写入中断"),
  status("可恢复 · 24 米 · 6 枚",{reload:true}),click("race","外部进度已更新"),click("apply","未写入"),
  status("继续 · 58 米 · 9 枚",{reopen:true}),click("both","双档损坏"),
  status("存档受保护",{reload:true}),click("apply","未写入"),status("存档受保护",{reopen:true})
];

function audit(dir,target) {
  const trace=read(path.join(dir,"replay.json"));
  checkReplay(trace,target,replay);
  function snapshots(t) {
    assert.deepEqual(t.seed,seed);
    assert.equal(t.storageError,undefined);
    t.loads.forEach((_,i)=>assert.equal(loadIdentityError(t.loads,i,t.embedded),undefined));
    const all=expected.map(localStorage=>({localStorage,indexedDB:{},sessionStorage:{}}));
    assert.deepEqual(t.loads.map(l=>l.storage),all);
    assert.deepEqual(t.storage,all.at(-1));
  }
  snapshots(trace);
  if(["youtube-playables","telegram-miniapp"].includes(target.platformId)) {
    const offline=read(path.join(dir,"sdk-offline/replay.json"));
    assert.equal(offline.offline,true);
    for(const k of ["platformId","payloadTreeSha256","status"]) assert.equal(offline[k],trace[k]);
    assert.equal(offline.resources.filter(r=>r.status==="simulated_failure").length,expected.length);
    assert.deepEqual(offline.steps.map(s=>[s.status,s.actual]),replay.map(s=>["passed",s.text]));
    const loads=t=>t.loads.map(l=>[l.step,l.tab,l.navigationType]);
    assert.deepEqual(loads(offline),loads(trace));
    snapshots(offline);
  }
}

const args=process.argv.slice(2);
assert.ok(!args.length || (args.length===2 && args[0]==="--verify" && args[1]));
fs.mkdirSync("runs",{recursive:true});
const home=args.length?path.resolve(args[1]):fs.mkdtempSync(path.resolve("runs/recovery-"));
process.env.EASYGAME_ADAPT_HOME=home;
console.log(home);
const previous=args.length?read(path.join(home,"report.json")):null;
let job;
if(previous) {
  assert.match(previous.jobId,/^job_[\da-f-]{36}$/);
  job=read(path.join(record("jobs",previous.jobId),"job.json"));
} else {
  const game=path.join(home,"voyage");
  fs.cpSync("tests/fixtures/save-recovery",game,{recursive:true});
  fs.copyFileSync(".agents/skills/easygame/scripts/adapt/save-store.mjs",path.join(game,"save-store.mjs"));
  write(path.join(game,"publish.config.json"),{adapt:{seed,replay}});
  const before=inventory(game).sha;
  job=await build(game,platforms,{mode:"off"});
  assert.equal(inventory(game).sha,before);
}
assert.equal(job.baseline?.status,"passed",job.error || job.baseline?.reason);
const {jobId,releaseId,releaseDigest}=job;
const source=record("jobs",jobId);
audit(path.join(source,"baseline"),{platformId:"source",payloadTreeSha256:job.profile.sourceTreeSha256,
  checks:{browser:job.baseline}});
const release=read(path.join(record("releases",releaseId),"release.json"));
assert.equal(digest(release),releaseDigest);
assert.deepEqual(release.verification.seed,seed);
assert.deepEqual(release.verification.replay,replay);
assert.deepEqual(job.targets.map(t=>t.platformId),platforms);
const v=await verifyRelease(releaseId,platforms);
assert.equal(v.replaySource,"release");
assert.deepEqual(v.targets.map(t=>t.platformId),platforms);
const rows=job.targets.map(t=>{
  const platform=t.platformId;
  assert.equal(t.strategy,"rules",t.reason);
  audit(path.join(source,"targets",platform,"evidence"),t);
  const target=checkVerification(v,v.verificationId,job,t);
  audit(target.evidence,target);
  console.log(platform,target.outcome);
  return {platform,archiveSha256:target.archiveSha256,outcome:target.outcome,official:target.checks.official};
});
const result={version:1,jobId,releaseId,releaseDigest,seed,replay,rows};
if(previous) {
  const {verificationId,...frozen}=previous;
  assert.notEqual(verificationId,v.verificationId);
  assert.deepEqual(result,frozen);
}
const file=previous?`recovery-${process.platform}-${v.verificationId}.json`:"report.json";
write(path.join(home,file),{...result,verificationId:v.verificationId});
console.log(file);

// node scripts/check-save-recovery.mjs [--indexed | --ordered | --slots | --import | --verify runs/recovery-…]
import { importScenario } from "./import-scenario.mjs";
import { slotScenario } from "./slot-scenario.mjs";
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
const initial={voyage:legacy};
const records=state=>Object.keys(state).sort().map(key=>({key,value:state[key]}));
const fresh='{"version":3,"data":{"depth":24,"inventory":{"shells":6}}}';
const damaged='{"version":3,"data":';
const migrated={voyage:fresh,"voyage.bak":legacy};
const interrupted={...migrated,voyage:damaged};
const recovered={...migrated,"voyage.corrupt":damaged};
const newer={...recovered,voyage:'{"version":3,"data":{"depth":58,"inventory":{"shells":9}}}'};
const both={...recovered,voyage:'{"version":3,"data":{"depth":-1}}',"voyage.bak":"invalid"};
// Snapshots are captured before leaving each page and after the final step.
const status=(text,action={})=>({expect:"#status",text,...action});
const click=(button,text)=>status(text,{click:"#"+button,requireChange:true});
let replay=[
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
    const all=expected.map(state=>indexed?
      {localStorage:{},sessionStorage:{},indexedDBVersions:{harbor:1},indexedDB:{harbor:{slots:records(state)}}}:
      {localStorage:state,indexedDB:{},sessionStorage:{}});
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
    assert.deepEqual(offline.steps.map(s=>s.observedStorage),replay.map(s=>s.expectStorage));
    const loads=t=>t.loads.map(l=>[l.step,l.tab,l.navigationType]);
    assert.deepEqual(loads(offline),loads(trace));
    snapshots(offline);
  }
}

const args=process.argv.slice(2);
const verify=args[0]==="--verify";
assert.ok(!args.length || (args.length===1 && ["--indexed","--ordered","--slots","--import"].includes(args[0])) || (args.length===2 && verify && args[1]));
fs.mkdirSync("runs",{recursive:true});
const home=verify?path.resolve(args[1]):fs.mkdtempSync(path.resolve("runs/recovery-"));
process.env.EASYGAME_ADAPT_HOME=home;
console.log(home);
const previous=verify?read(path.join(home,"report.json")):null;
const version=previous?previous.version:args[0]==="--import"?6:args[0]==="--slots"?5:args[0]==="--ordered"?4:2;
assert.ok([1,2,3,4,5,6].includes(version));
const slots=version===6?importScenario(status,click):version===5?slotScenario(status,click):null;
const ordered=version>=3;
const indexed=ordered || (verify?previous.backend==="indexedDB":args[0]==="--indexed");
const seed=indexed?{indexedDB:{harbor:{version:1,stores:{slots:records(slots?.initial??initial)}}}}:{localStorage:initial};
// The second interruption must leave the first damaged copy intact.
const again={...recovered,voyage:damaged};
let states=[initial,initial,migrated,migrated,interrupted,interrupted,
  interrupted,recovered,recovered,again,again,newer,newer,newer,both,both,both,both];
const keys=slots?.keys??["voyage","voyage.bak","voyage.corrupt"];
if(slots) {
  ({replay,states}=slots);
} else if(ordered) {
  keys.push("voyage.rev");
  const slot=(depth,shells)=>JSON.stringify({version:2,data:{depth,shells}});
  const rev=(state,n)=>({...state,"voyage.rev":String(n),...(version>=4?{"voyage.schema":"2"}:{})});
  const first=rev({voyage:slot(24,6),"voyage.bak":legacy},1);
  const fast=rev({voyage:slot(58,9),"voyage.bak":first.voyage},4);
  const peer=rev({voyage:slot(77,11),"voyage.bak":fast.voyage},7);
  const lost=rev({...peer,voyage:damaged},8);
  const fixed=rev({...peer,voyage:fast.voyage,"voyage.corrupt":damaged},9);
  const sequence=[
    [status("可升级 · 24 米"),initial],[click("apply","已写入"),first],
    [status("继续 · 24 米",{reload:true}),first],
    [click("slow","旧请求等待中"),rev(first,2)],[click("fast","新进度已写入"),fast],
    [click("finish","旧结果已拒绝"),fast],[status("继续 · 58 米",{reopen:true}),fast],
    [click("slow","旧请求等待中"),rev(fast,5)],[click("peer","外部进度已写入"),peer],
    [click("finish","旧结果已拒绝"),peer],[status("继续 · 77 米",{reload:true}),peer],
    [click("slow","旧请求等待中"),rev(peer,8)],[status("继续 · 77 米",{reopen:true}),rev(peer,8)],
    [click("damage","写入中断"),lost],[status("可恢复 · 58 米",{reopen:true}),lost],
    [click("apply","已写入"),fixed],[status("继续 · 58 米",{reopen:true}),fixed]
  ];
  if(version>=4) {
    keys.push("voyage.schema");
    const cleared=rev({},11);
    const restarted=rev({voyage:fast.voyage},13);
    const reset=rev({},15);
    sequence.push(
      [click("slow","旧请求等待中"),rev(fixed,10)],[click("clear","已清档"),cleared],
      [click("finish","旧结果已拒绝"),cleared],[status("新航程",{reopen:true}),cleared],
      [click("legacy","旧版已拦截"),cleared],[click("fast","新进度已写入"),restarted],
      [status("继续 · 58 米",{reload:true}),restarted],[click("slow","旧请求等待中"),rev(restarted,14)],
      [click("peerClear","外部已清档"),reset],[click("finish","旧结果已拒绝"),reset],
      [status("新航程",{reopen:true}),reset],[click("legacy","旧版已拦截"),reset]
    );
  }
  replay=sequence.map(([step])=>step);
  states=sequence.map(([,state])=>state);
}
const expected=states.filter((_,i)=>i===states.length-1 || replay[i+1].reload || replay[i+1].reopen);
if(version>=2) {
  assert.equal(states.length,replay.length);
  for(const [i,state] of states.entries()) {
    replay[i].expectStorage=keys.map(key=>({
      ...(indexed?{database:"harbor",store:"slots",key}:{localStorage:key}),
      ...(Object.hasOwn(state,key)?{value:state[key]}:{absent:true})
    }));
    if(indexed) replay[i].expectStorage.unshift({database:"harbor",version:1});
  }
}
let job;
if(previous) {
  assert.match(previous.jobId,/^job_[\da-f-]{36}$/);
  job=read(path.join(record("jobs",previous.jobId),"job.json"));
} else {
  const game=path.join(home,"voyage");
  fs.mkdirSync(game);
  const fixture="tests/fixtures/save-recovery";
  fs.copyFileSync(path.join(fixture,version===6?"import.html":slots?"slots.html":ordered?"ordered.html":"index.html"),path.join(game,"index.html"));
  fs.copyFileSync(path.join(fixture,indexed?"indexed.mjs":"local.mjs"),path.join(game,"driver.mjs"));
  for(const module of indexed?["save-store.mjs","idb-save-store.mjs"]:["save-store.mjs"])
    fs.copyFileSync(path.join(".agents/skills/easygame/scripts/adapt",module),path.join(game,module));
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
const result={version,jobId,releaseId,releaseDigest,seed,replay,rows};
if(indexed) result.backend="indexedDB";
if(previous) {
  const {verificationId,...frozen}=previous;
  assert.notEqual(verificationId,v.verificationId);
  assert.deepEqual(result,frozen);
}
const file=previous?`recovery-${process.platform}-${v.verificationId}.json`:"report.json";
write(path.join(home,file),{...result,verificationId:v.verificationId});
console.log(file);

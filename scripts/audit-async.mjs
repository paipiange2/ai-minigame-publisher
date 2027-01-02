// Read-only comparison. Pass three Windows run directories followed by the
// directory containing the matching Linux verification trees.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { checkReplay, checkVerification } from "./audit100.mjs";
import { repairReport } from "../.agents/skills/easygame/scripts/adapt/repair-report.mjs";
import { digest, inside, read } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const [asyncDir,reefDir,savesDir,linuxDir]=process.argv.slice(2);
assert.ok(linuxDir,"node scripts/audit-async.mjs <async-ai> <reef-resume> <saves> <linux>");
const ai=read(path.join(asyncDir,"report.json"));
const reef=read(path.join(reefDir,"report.json"));
const saves=read(path.join(savesDir,"report.json"));
const platforms=["itch-io","taptap-play","bilibili-toy","youtube-playables","crazygames","telegram-miniapp"];
const groups=[
  ["delayed-layout",["itch-io"],["await"]],
  ["detached-painter",["taptap-play"],["bind"]],
  ["two-stage",["telegram-miniapp"],["await","bind"]],
  ["parallel-layers",["bilibili-toy"],["awaitAll"]],
  ["late-paint",["youtube-playables"],["await"]]
];
if(ai.cases.length>=7) groups.push(
  ["inline-mapper",["crazygames"],["awaitAll"]],
  ["fan-out-painter",["telegram-miniapp"],["awaitAll","bind"]]
);
if(ai.cases.length>=9) groups.push(
  ["pending-levels",["itch-io"],["await"]],
  ["pending-route",["youtube-playables"],["await","bind"]]
);
if(ai.cases.length>=11) groups.push(
  ["resolved-levels",["bilibili-toy"],["await"]],
  ["resolved-route",["telegram-miniapp"],["await","bind"]]
);
if(ai.cases.length>=13) groups.push(
  ["local-levels",["taptap-play"],["await"]],
  ["local-route",["youtube-playables"],["await","bind"]]
);
if(ai.cases.length>=15) groups.push(
  ["awaited-levels",["crazygames"],["await"]],
  ["arrow-route",["telegram-miniapp"],["await","bind"]]
);
assert.equal(ai.cases.length,groups.length);
assert.deepEqual(ai.rows.map(r=>r.name),groups.map(g=>g[0]));
assert.equal(reef.sample,"three-reef");
assert.equal(saves.version,2);
const jobs=[],rows=[];
function audit(dir,report,name,expected,operations,steps) {
  const {jobId,releaseId,verificationId}=report;
  for (const id of [jobId,releaseId,verificationId]) assert.match(id,/^(job|rel|verify)_[a-f0-9-]{36}$/);
  const job=read(path.join(dir,"jobs",jobId,"job.json"));
  const releaseDir=path.join(dir,"releases",releaseId);
  const release=read(path.join(releaseDir,"release.json"));
  assert.equal(job.jobId,jobId);
  assert.equal(job.baseline.status,"passed");
  assert.equal(job.releaseId,releaseId);
  assert.equal(job.releaseDigest,digest(release));
  assert.deepEqual(release.verification.replay,steps);
  assert.deepEqual(job.targets.map(t=>t.platformId),expected);
  assert.deepEqual(job.targets,release.targets);
  const second=path.join(linuxDir,"verifications",releaseId);
  const ids=fs.readdirSync(second).filter(s=>/^verify_[a-f0-9-]{36}$/.test(s));
  assert.equal(ids.length,1,`${name}: expected one independent verification`);
  assert.notEqual(ids[0],verificationId);
  const dirs=[path.join(dir,"verifications",releaseId,verificationId),path.join(second,ids[0])];
  const verifications=dirs.map(d=>read(path.join(d,"verification.json")));
  if(operations) jobs.push(job);
  for(const [i,t] of job.targets.entries()) {
    const platform=t.platformId;
    const result=report.rows?.[i]??report;
    assert.equal(result.passed,true);
    assert.equal(result.zip??result.archiveSha256,t.archiveSha256);
    assert.equal(digest(fs.readFileSync(path.join(releaseDir,platform,"game.zip"))),t.archiveSha256);
    if(operations) {
      assert.equal(t.strategy,"repair");
      assert.deepEqual(t.attempts.map(a=>a.operation),operations);
      assert.ok(t.attempts.every(a=>a.source==="model" && a.calls===1 && !a.cached));
      assert.equal(t.attempts.at(-1).code,"PASSED");
    } else assert.equal(t.strategy,"rules");
    const offline=["youtube-playables","telegram-miniapp"].includes(platform);
    const observed=verifications.map((v,j)=>{
      assert.equal(v.replaySource,"release");
      const target=checkVerification(v,j?ids[0]:verificationId,job,t);
      const folder=path.join(dirs[j],platform);
      const trace=read(path.join(folder,"replay.json"));
      checkReplay(trace,target,steps);
      const values=trace.steps.map(s=>s.actual);
      if(offline) {
        const extra=read(path.join(folder,"sdk-offline/replay.json"));
        assert.equal(extra.offline,true);
        assert.equal(extra.status,"passed");
        assert.equal(extra.platformId,platform);
        assert.equal(extra.payloadTreeSha256,t.payloadTreeSha256);
        assert.deepEqual(extra.steps.map(({before,...s})=>s),trace.steps.map(({before,...s})=>s));
        assert.equal(extra.resources.filter(r=>r.status==="simulated_failure").length,trace.loads?.length??1);
      }
      return {values,events:trace.events,boots:trace.loads?.map(l=>[l.step,l.navigationType,l.tab])};
    });
    assert.deepEqual(observed[0],observed[1]);
    rows.push({name,platform,releaseId,verificationId,secondId:ids[0],zip:t.archiveSha256,
      steps:steps.length,reloads:steps.filter(s=>s.reload).length,reopens:steps.filter(s=>s.reopen).length,
      offline,outcome:t.outcome});
  }
}
for(const [i,g] of groups.entries()) audit(asyncDir,ai.rows[i],...g,ai.steps);
audit(reefDir,reef,"three-reef",["itch-io","youtube-playables"],["await","bind"],reef.steps);
audit(savesDir,saves,"save-game",platforms,null,saves.steps);
assert.deepEqual(saves.negatives.map(n=>[n.store,n.step,n.expected,n.actual]),
  [["localStorage",8,"12","0"],["IndexedDB",9,"3","0"],["sessionStorage",11,"12","0"]]);
for(const n of saves.negatives) {
  const trace=read(inside(savesDir,n.evidence.replaceAll("\\","/")));
  assert.equal(trace.error.code,"REPLAY_ASSERTION_FAILED");
  assert.equal(trace.error.location.step,n.step);
  assert.equal(trace.steps.at(-1).actual,n.actual);
  assert.equal(trace.steps.at(-1).text,n.expected);
  assert.equal(trace.steps.at(-1).status,"failed");
}
const sum=key=>rows.reduce((n,r)=>n+r[key],0);
console.log(JSON.stringify({matched:rows.length,steps:sum("steps"),reloads:sum("reloads"),reopens:sum("reopens"),
  offlineSteps:rows.filter(r=>r.offline).reduce((n,r)=>n+r.steps,0),rejected:saves.negatives.length,
  realLocalModel:repairReport(jobs).total,rows},null,2));

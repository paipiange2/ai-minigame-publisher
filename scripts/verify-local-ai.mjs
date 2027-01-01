// Recheck the exact same local-model releases on another machine, without
// running inference, rebuilding games, or depending on original project paths.
import assert from "node:assert/strict";
import path from "node:path";
import { read, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { checkReplay } from "./audit100.mjs";

assert.ok(process.argv[2],"node scripts/verify-local-ai.mjs <AI directory> [--engines]");
const engines=process.argv[3]==="--engines";
const root=path.resolve(process.argv[2]);
process.env.EASYGAME_ADAPT_HOME=root;
const cases=read(path.join(root,"report.json")).results;
const expected=new Map(engines?[
  ["three-reef","itch-io"],["phaser-prism","taptap-play"],["phaser-ballast","telegram-miniapp"]
]:[
  ["portable","youtube-playables"],["relay","youtube-playables"],["async","youtube-playables"],
  ["runtime","itch-io"],["imported","itch-io"]
]);
assert.equal(cases.length,expected.size);
const results=[];
for(const row of cases) {
  const {sample,platform,releaseId}=row;
  assert.ok(expected.has(sample) && expected.get(sample)===platform && row.passed===true,sample);
  expected.delete(sample);
  const verification=await verifyRelease(releaseId,[platform]);
  assert.equal(verification.jobId,row.jobId);
  assert.equal(verification.replaySource,"release");
  const [target]=verification.targets;
  assert.equal(target.archiveSha256,row.zip);
  const original=read(path.join(root,"releases",releaseId,"release.json"));
  assert.equal(target.outcome,original.targets[0].outcome,target.reason);
  if (!engines) assert.equal(target.outcome,row.outcome);
  assert.equal(target.checks.browser.status,"passed");
  const trace=read(path.join(target.evidence,"replay.json"));
  checkReplay(trace,target,original.verification.replay);
  if (engines) {
    assert.deepEqual(trace.steps.map(s=>s.actual),row.interaction);
    assert.equal(row.rounds,2);
    assert.equal(trace.steps.length,row.steps);
    const attempts=original.targets[0].attempts;
    assert.ok(attempts.every(a=>a.source==="model" && a.calls===1));
    assert.deepEqual(attempts.map(a=>a.replayStep),sample==="phaser-ballast"?[3,4]:[3]);
    assert.equal(attempts.at(-1).code,"PASSED");
  }
  if (platform==="youtube-playables") assert.deepEqual(trace.events,["ready","frame","interactive"]);
  results.push({sample,platform,releaseId,archiveSha256:target.archiveSha256,
    verificationId:verification.verificationId,browser:trace.browser,passed:true});
  console.log(sample,platform,target.outcome,trace.browser);
}
write(path.join(root,`replay-${process.platform}.json`),{os:process.platform,node:process.version,results});

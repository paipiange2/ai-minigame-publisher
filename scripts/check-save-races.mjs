// Run independently on Windows and Linux. Inject only into a private copy.
// Keep the same project identity and verify the last good ZIP after failures.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { read,write,inventory,digest } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { checkReplay,checkVerification } from "./audit100.mjs";

const root=fileURLToPath(new URL("../",import.meta.url));
const fixture=path.join(root,"tests/fixtures/save-game");
fs.mkdirSync(path.join(root,"runs"),{recursive:true});
const home=fs.mkdtempSync(path.join(root,"runs/save-races-"));
process.env.EASYGAME_ADAPT_HOME=home;
console.log(home);
const original=inventory(fixture).sha;
const game=path.join(home,"dive");
fs.cpSync(fixture,game,{recursive:true});
const file=path.join(game,"index.html"),html=fs.readFileSync(file,"utf8");
const state=(text,depth,pearls,action={})=>[
  {...action,expect:"#status",text,timeoutMs:1400,stableMs:80},
  {expect:"#depth",text:String(depth),timeoutMs:500},
  {expect:"#pearls",text:String(pearls),timeoutMs:500}
];
const steps=[
  ...state("新航程",0,0),
  ...state("已保存",12,3,{click:"#reef",requireChange:true}),
  ...state("满载而归",29,8,{click:"#cave",requireChange:true}),
  ...state("继续航程",29,8,{reopen:true}),
  ...state("已清空",0,0,{click:"#clear",requireChange:true}),
  ...state("新航程",0,0,{reload:true})
];
write(path.join(game,"publish.config.json"),{adapt:{replay:steps}});
const platforms=["itch-io"];
const result=await build(game,platforms,{mode:"off"});
assert.equal(result.status,"completed",result.error);
const archive=path.join(result.releaseDir,platforms[0],"game.zip");
const zip=digest(fs.readFileSync(archive));
const frozen=inventory(result.releaseDir).sha;
const save='await bag("readwrite", store => store.put(pearls, "pearls"));';
const clear='await bag("readwrite", store => store.delete("pearls"));';
const commit='tx.oncomplete = () => resolve(request.result);';
function inject(marker,replacement) {
  assert.equal(html.split(marker).length,2);
  return html.replace(marker,()=>replacement);
}

// Explicit order, independent of scheduler speed. The old writer captures 3,
// waits for the current transaction to commit 8, and then overwrites it.
const stale=inject(save,`if (count===5) {
        const old=pearls-count;
        let resume;
        const gate=new Promise(resolve=>{ resume=resolve; });
        const pending=gate.then(()=>bag("readwrite", store=>store.put(old,"pearls")));
        ${save}
        resume();
        await pending;
      } else ${save}`);
// The UI has already cleared its variables. A pending save can resurrect
// progress unless it is cancelled before deleting the stored state.
const resurrect=inject(clear,`const old=pearls;
      const deleted=bag("readwrite",store=>store.delete("pearls"));
      await deleted.then(()=>bag("readwrite",store=>store.put(old,"pearls")));`);
// Request success does not mean transaction success. Force a real rollback
// after the put, while the defective implementation has already resolved.
const rollback=inject(commit,`if (mode==="readwrite" && pearls===8) {
          request.onsuccess=()=>{ resolve(request.result); tx.abort(); };
        } else ${commit}`);
const cases=[
  ["old-write-after-new",stale,12,"3"],
  ["write-after-clear",resurrect,16,"继续航程"],
  ["request-before-commit",rollback,12,"3"]
];
const failures=[];
for(const [name,code,step,actual] of cases) {
  fs.writeFileSync(file,code);
  const before=inventory(game).sha;
  const job=await build(game,platforms,{mode:"off"});
  assert.equal(inventory(game).sha,before);
  assert.equal(job.status,"failed",name);
  assert.equal(job.code,"REPLAY_ASSERTION_FAILED",job.error);
  assert.ok(!job.releaseId && job.targets.every(t=>t.outcome==="blocked"));
  const evidence=`jobs/${job.jobId}/baseline/replay.json`;
  const trace=read(path.join(home,evidence));
  assert.equal(trace.error.location.step,step);
  assert.equal(trace.steps.length,step);
  assert.ok(trace.steps.slice(0,-1).every((s,i)=>s.status==="passed" && s.actual===steps[i].text));
  assert.deepEqual([trace.steps.at(-1).status,trace.steps.at(-1).actual],["failed",actual]);
  assert.equal(inventory(result.releaseDir).sha,frozen);
  const row={name,step,expected:steps[step-1].text,actual,evidence};
  failures.push(row);
  console.log(row);
}
const verification=await verifyRelease(result.releaseId,platforms);
const target=checkVerification(verification,verification.verificationId,result,result.targets[0]);
checkReplay(read(path.join(target.evidence,"replay.json")),target,steps);
assert.equal(target.archiveSha256,zip);
assert.equal(inventory(result.releaseDir).sha,frozen);
assert.equal(inventory(fixture).sha,original);
write(path.join(home,"report.json"),{failures,steps,zip,releaseId:result.releaseId,jobId:result.jobId,
  verificationId:verification.verificationId,preserved:true});
console.log("Replayed original after three rejected builds",zip);

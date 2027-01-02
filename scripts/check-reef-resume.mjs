// Inject two faults that only surface on separate saved-game navigations.
// The source lock, engine library, board rules and expected move outcomes
// are retained. Only the temporary copy gains a move log and restore flow.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fingerprint } from "./compat.mjs";
import { checkReplay, checkVerification } from "./audit100.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { inventory, read, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";

const spec=read("tests/compat/three.json").samples.find(s=>s.id==="three-reef");
const platforms=["itch-io","youtube-playables"];
const verify=process.argv[2]==="--verify";
assert.ok(!process.argv[2] || (verify && process.argv[3]));
const home=verify?path.resolve(process.argv[3]):fs.mkdtempSync(path.resolve("runs/reef-resume-"));
process.env.EASYGAME_ADAPT_HOME=home;
console.log(home);
const game=path.join(home,spec.id);
const file=path.join(home,"report.json");

function instrument(html) {
  function change(before,after) {
    assert.equal(html.split(before).length,2,before);
    html=html.replace(before,()=>after);
  }
  change("function mount(game) {",`async function mount(game) {
  "use strict";`);
  change("canvas.addEventListener('click', e => {",`let moves=[];
  function play(x,y) {`);
  change("const r = canvas.getBoundingClientRect();","");
  change("x:2*(e.clientX-r.left)/r.width-1,y:1-2*(e.clientY-r.top)/r.height","x,y");
  // Persist the selected column rather than a device-dependent click point.
  change(`      hit.object.userData.action();`,`      moves.push(Math.round(x/.52));
      hit.object.userData.action();`);
  change(`  });
  function reset() {`,`  }
  canvas.addEventListener('click', e=>{
    const r=canvas.getBoundingClientRect();
    play(2*(e.clientX-r.left)/r.width-1,1-2*(e.clientY-r.top)/r.height);
    localStorage.setItem("reef",JSON.stringify(moves));
  });
  function reset() {
    moves=[];
    localStorage.removeItem("reef");`);
  change(`  reset();
  document.dispatchEvent`, `  const saved=localStorage.getItem("reef");
  draw=game(api);
  render();
  async function decodeMoves() {
    await new Promise(resolve=>setTimeout(resolve,60));
    return [...JSON.parse(saved)];
  }
  const adapted=document.querySelector("meta[name=easygame-target]");
  if (saved && adapted) {
    const decoded = decodeMoves();
    const path = decoded.map(column=>[column*.52,-.576]);
    if (path.length>=4) {
      const player = {
        moves:path,
        restore() { this.moves.forEach(([x,y])=>play(x,y)); }
      };
      const restore = player.restore;
      restore();
    } else path.forEach(([x,y])=>play(x,y));
  } else if (saved) {
    (await decodeMoves()).forEach(column=>play(column*.52,-.576));
  }
  document.dispatchEvent`);
  return html;
}

function configure(round) {
  const load=i=>({[i===4 || i===0?"reopen":"reload"]:true,expect:"output",text:round[i].text,timeoutMs:1800,stableMs:160});
  const move=i=>({...round[i],timeoutMs:2000,requireChange:true,stableMs:110});
  assert.equal(round.length,8);
  const steps=[round[0],move(1),move(2),load(2),move(3),move(4),load(4),move(5),move(6),
    load(6),move(7),load(0),move(1),move(2),move(3),move(4),move(5),move(6),move(7)];
  const columns=[0,1,-1,0,1,-1];
  let count=0;
  return steps.map(step=>{
    if(step.click==="canvas") count++;
    if(step.click==="#reset") count=0;
    const expected=count?{value:JSON.stringify(columns.slice(0,count))}:{absent:true};
    return {...step,expectStorage:[{localStorage:"reef",...expected}]};
  });
}

async function create() {
  assert.equal(fingerprint(spec.dir),spec.sha256);
  fs.cpSync(spec.dir,game,{recursive:true});
  const index=path.join(game,"index.html");
  fs.writeFileSync(index,instrument(fs.readFileSync(index,"utf8")));
  const configFile=path.join(game,"publish.config.json"),config=read(configFile);
  const steps=config.adapt.replay=configure(config.adapt.replay);
  write(configFile,config);
  const before=inventory(game).sha;
  const port=Number(process.env.EASYGAME_LOCAL_PORT||18473);
  assert.ok(Number.isInteger(port) && port>0 && port<65536);
  const settings={baseUrl:`http://127.0.0.1:${port}/v1`,model:process.env.EASYGAME_AI_MODEL||"Qwen2.5-Coder-1.5B-Instruct",
    authorized:true,format:"compact",mode:"repair"};
  const job=await build(game,platforms,settings);
  assert.equal(inventory(game).sha,before);
  assert.equal(fingerprint(spec.dir),spec.sha256);
  console.log(job.jobId,job.targets.map(t=>[t.platformId,t.outcome,t.code,t.reason]));
  assert.equal(job.baseline.status,"passed");
  assert.equal(job.ai.engine,"three");
  const report={version:2,sample:spec.id,source:spec.sha256,jobId:job.jobId,releaseId:job.releaseId,steps,
    model:settings.model,usage:job.ai.usage,rows:[]};
  write(file,report);
  return report;
}

const report=verify?read(file):await create();
assert.ok(report.version===undefined || report.version===2);
const extended=report.version===2;
assert.equal(report.source,spec.sha256);
assert.match(report.jobId,/^[\w-]+$/);
const job=read(path.join(home,"jobs",report.jobId,"job.json"));
assert.equal(job.releaseId,report.releaseId);
assert.deepEqual(job.targets.map(t=>t.platformId),platforms);
if (verify) assert.deepEqual(report.rows.map(r=>r.platform),platforms);
for(const t of job.targets) {
  assert.equal(t.strategy,"repair",t.reason);
  assert.deepEqual(t.attempts.map(a=>[a.source,a.operation,a.replayStep,a.advancedTo,a.code]),
    [["model","await",4,7,"PAGE_ERROR"],["model","bind",7,undefined,"PASSED"]]);
  for (const [folder,step,prop] of [["",4,"slice"],["attempt-1",7,"moves"]]) {
    const trace=read(path.join(home,"jobs",job.jobId,"targets",t.platformId,folder,"evidence/replay.json"));
    assert.equal(trace.error.code,"PAGE_ERROR");
    assert.ok(trace.error.message.endsWith(extended && step===4?"decoded.map is not a function":`(reading '${prop}')`));
    assert.equal(trace.steps.length,step);
    const reopen=extended && step===7;
    assert.equal(trace.steps.at(-1)[reopen?"reopen":"reload"],true);
    assert.equal(trace.steps.at(-1).status,"failed");
    assert.equal(trace.loads.at(-1).navigationType,reopen?"navigate":"reload");
    if(extended) for(const s of trace.steps.slice(0,-1))
      assert.deepEqual(s.observedStorage,report.steps[s.step-1].expectStorage);
  }
  if(!verify) {
    const payload=path.join(job.releaseDir,t.platformId,"payload");
    assert.deepEqual(fs.readFileSync(path.join(game,"three.min.js")),fs.readFileSync(path.join(payload,"three.min.js")));
    const expected=fs.readFileSync(path.join(game,"index.html"),"utf8").split("<script>")[1]
      .replace("decoded = decodeMoves();","decoded = await decodeMoves();")
      .replace("restore = player.restore;","restore = player.restore.bind(player);");
    assert.ok(fs.readFileSync(path.join(payload,"index.html"),"utf8").includes(expected));
  }
}
const v=await verifyRelease(job.releaseId,platforms);
const rows=job.targets.map((t,i)=>{
  const target=checkVerification(v,v.verificationId,job,t);
  const trace=read(path.join(target.evidence,"replay.json"));
  checkReplay(trace,target,report.steps);
  assert.deepEqual(trace.loads.map(l=>l.step),[0,4,7,10,12]);
  for(const s of trace.steps.filter(s=>s.reload || s.reopen)) assert.equal(s.before,s.actual);
  if(extended) assert.deepEqual(trace.loads.map(l=>l.tab),[1,1,2,2,3]);
  if(t.platformId==="youtube-playables") {
    const offline=read(path.join(target.evidence,"sdk-offline/replay.json"));
    assert.equal(offline.offline,true);
    assert.equal(offline.status,"passed");
    assert.deepEqual(offline.steps.map(s=>s.actual),trace.steps.map(s=>s.actual));
    if(extended) assert.deepEqual(offline.steps.map(s=>s.observedStorage),report.steps.map(s=>s.expectStorage));
    assert.deepEqual(offline.loads.map(l=>l.events),Array.from({length:5},()=>["ready"]));
  }
  const row={platform:t.platformId,outcome:target.outcome,steps:trace.steps.length,
    reloads:trace.steps.filter(s=>s.reload).length,...(extended?{reopens:trace.steps.filter(s=>s.reopen).length}:{}),
    zip:target.archiveSha256,passed:true};
  if(verify) assert.deepEqual(row,report.rows[i]);
  return row;
});
console.log(rows);
write(verify?path.join(home,`reef-${process.platform}-${v.verificationId}.json`):file,
  {...report,rows,verificationId:v.verificationId});

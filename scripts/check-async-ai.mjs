// Real loopback inference on injected faults. --verify replays the frozen
// archives in a new browser without running inference or trusting old traces.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { inventory, read, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { checkReplay, checkVerification } from "./audit100.mjs";

const cases=[
  {name:"delayed-layout",platform:"itch-io",operations:["await"]},
  {name:"detached-painter",platform:"taptap-play",operations:["bind"]},
  {name:"two-stage",platform:"telegram-miniapp",operations:["await","bind"],inline:true},
  {name:"parallel-layers",platform:"bilibili-toy",operations:["awaitAll"],batch:true},
  {name:"late-paint",platform:"youtube-playables",operations:["await"],late:true},
  {name:"inline-mapper",platform:"crazygames",operations:["awaitAll"],batch:"inline"},
  {name:"fan-out-painter",platform:"telegram-miniapp",operations:["awaitAll","bind"],batch:"calls"},
  {name:"pending-levels",platform:"itch-io",operations:["await"],arrayMethod:"map"},
  {name:"pending-route",platform:"youtube-playables",operations:["await","bind"],arrayMethod:"join",inline:true},
  {name:"resolved-levels",platform:"bilibili-toy",operations:["await"],arrayMethod:"map",resolved:true},
  {name:"resolved-route",platform:"telegram-miniapp",operations:["await","bind"],arrayMethod:"join",resolved:true,inline:true},
  {name:"local-levels",platform:"taptap-play",operations:["await"],arrayMethod:"map",local:true},
  {name:"local-route",platform:"youtube-playables",operations:["await","bind"],arrayMethod:"join",local:true,inline:true},
  {name:"awaited-levels",platform:"crazygames",operations:["await"],arrayMethod:"map",resolved:"await"},
  {name:"arrow-route",platform:"telegram-miniapp",operations:["await","bind"],arrayMethod:"join",resolved:"arrow",inline:true}
];
const state=text=>({expect:"#state",text,timeoutMs:900,stableMs:100});
const click=(id,text)=>({click:"#"+id,...state(text),requireChange:true});
const steps=[state("Ready"),click("load","A-B"),click("paint","Map:A-B"),click("reset","Ready"),
  click("load","C-D"),click("paint","Map:C-D"),click("reset","Ready")];
const port=Number(process.env.EASYGAME_LOCAL_PORT||18473);
assert.ok(Number.isInteger(port) && port>0 && port<65536);
const settings={baseUrl:`http://127.0.0.1:${port}/v1`,model:process.env.EASYGAME_AI_MODEL||"Qwen2.5-Coder-1.5B-Instruct",
  authorized:true,format:"compact",mode:"repair"};
const verify=process.argv[2]==="--verify";
assert.ok(!process.argv[2] || (verify && process.argv[3]));
fs.mkdirSync("runs",{recursive:true});
const home=verify?path.resolve(process.argv[3]):fs.mkdtempSync(path.resolve("runs/async-ai-"));
process.env.EASYGAME_ADAPT_HOME=home;
console.log(home);

function sample({operations,inline,batch,late,arrayMethod,resolved,local},fixed=false) {
  const wait=ms=>resolved?"Promise.resolve()":`new Promise(resolve=>setTimeout(resolve,${ms}))`;
  const tasks=batch==="inline"?"[0,1,2].map(async id => loadLayer(id))":
    batch==="calls"?"[loadLayer(0), loadLayer(1), loadLayer(2)]":"[0,1,2].map(loadLayer)";
  const getLayers=`const layers = ${fixed?`await Promise.all(${tasks})`:tasks};
    state.textContent = layers[0].tiles.join("-");`;
  // Layer 0 waits for layer 1, then finishes before 2. Awaiting only the
  // accessed element, or running serially, cannot produce the desired text.
  const concurrent=`let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const finished=[];
  async function loadLayer(id) {
    if(id===0) await gate;
    if(id===2) await new Promise(resolve=>setTimeout(resolve,70));
    finished.push(id);
    if(id===1) release();
    return {get tiles() {
      if(id!==0 || finished.join("")!=="102") throw new Error("Layer order");
      return index++ % 2 ? ["C","D"] : ["A","B"];
    }};
  }
  if (adapted) {
    ${getLayers}
  } else {
    const loaded = await Promise.all([0,1,2].map(loadLayer));
    state.textContent = loaded[0].tiles.join("-");
  }`;
  const single=`if (adapted) {
    const layout = ${fixed || !operations.includes("await")?"await ":""}getLayout();
    state.textContent = layout.tiles.join("-");
  } else state.textContent = (await getLayout()).tiles.join("-");`;
  const levels='[round ? "C" : "A", round ? "D" : "B"]';
  const result=resolved?`${resolved==="await"?"await ":""}Promise.resolve(${levels})`:levels;
  const loader=resolved==="arrow"?`const loadLevels = async round => ${result};`:`async function loadLevels(round) {
    await ${wait(45)};
    ${local?`const items = ${levels};\n    return items;`:`return ${result};`}
  }`;
  const route=`${loader}
  if (adapted) {
    const levels = ${fixed?"await ":""}loadLevels(index++ % 2);
    state.textContent = levels.${arrayMethod==="map"?'map(letter => letter.trim()).':""}join("-");
  } else state.textContent = (await loadLevels(index++ % 2)).join("-");`;
  const code=`"use strict";
const adapted = document.querySelector("meta[name=easygame-target]");
const state = document.querySelector("#state");
let index=0;
async function getLayout() {
  await ${wait(45)};
  const tiles = index++ % 2 ? ["C","D"] : ["A","B"];
  return {tiles};
}
document.querySelector("#load").onclick=async () => {
  ${late?`state.textContent = index % 2 ? "C-D" : "A-B";
  await new Promise(resolve=>setTimeout(resolve,40));
  `:""}${arrayMethod?route:batch?concurrent:single}
};
document.querySelector("#paint").onclick=async () => {
  await ${wait(35)};
  const painter = {
    prefix:"Map:",
    paint(text) { return this.prefix + text; }
  };
  if (adapted) {
    const apply = painter.paint${fixed || !operations.includes("bind")?".bind(painter)":""};
    state.textContent = apply(state.textContent);
  } else state.textContent = "Map:" + state.textContent;
};
document.querySelector("#reset").onclick=()=>{ state.textContent="Ready"; };
document.dispatchEvent(new Event("easygame:ready"));`;
  const html=`<!doctype html><html><head><meta charset="utf-8"><title>Map</title></head>
<body><h1 id="state">Ready</h1><button id="load">Load</button>
<button id="paint">Paint</button><button id="reset">Reset</button>
${inline?`<script>\n${code}\n</script>`:`<script src="main.js"></script>`}</body></html>`;
  return {code,html};
}
async function run(c,row) {
  const {name,platform,operations,inline}=c;
  const game=path.join(home,name);
  let job;
  if (!verify) {
    fs.mkdirSync(game);
    const {code,html}=sample(c);
    fs.writeFileSync(path.join(game,"index.html"),html);
    if(!inline) fs.writeFileSync(path.join(game,"main.js"),code);
    write(path.join(game,"publish.config.json"),{title:"Map",adapt:{replay:steps}});
    const before=inventory(game).sha;
    job=await build(game,[platform],settings);
    assert.equal(inventory(game).sha,before);
    Object.assign(row,{jobId:job.jobId,releaseId:job.releaseId,usage:job.ai.usage});
  } else {
    assert.equal(row.passed,true);
    assert.match(row.jobId,/^[\w-]+$/);
    job=read(path.join(home,"jobs",row.jobId,"job.json"));
    assert.equal(job.releaseId,row.releaseId);
  }
  const [t]=job.targets;
  assert.equal(job.baseline.status,"passed");
  assert.equal(t.platformId,platform);
  assert.equal(t.strategy,"repair",`${t.code} ${t.reason}`);
  assert.equal(t.attempts.length,operations.length);
  for (const [i,operation] of operations.entries()) {
    const a=t.attempts[i];
    const step=operation==="bind"?3:2;
    const failure=read(path.join(home,"jobs",job.jobId,"targets",platform,i?`attempt-${i}`:"","evidence/replay.json"));
    assert.equal(failure.error.code,"PAGE_ERROR");
    const reason=c.arrayMethod && operation==="await" ? `levels.${c.arrayMethod} is not a function` :
      `Cannot read properties of undefined (reading '${operation==="bind"?"prefix":"join"}')`;
    assert.ok(failure.error.message.endsWith(`TypeError: ${reason}`),failure.error.message);
    assert.equal(failure.steps.length,step);
    assert.equal(failure.steps.at(-1).status,"failed");
    if(c.late) {
      assert.equal(failure.error.location.step,step);
      assert.equal(failure.steps.at(-1).actual,steps[step-1].text);
    }
    assert.deepEqual([a.source,a.operation,a.calls,a.replayStep],["model",operation,1,step]);
    assert.equal(a.code,i===operations.length-1?"PASSED":"PAGE_ERROR");
    if(i<operations.length-1) assert.equal(a.advancedTo,step+1);
  }
  const file=path.join(home,"releases",job.releaseId,platform,"payload",inline?"index.html":"main.js");
  const fixed=fs.readFileSync(file,"utf8");
  assert.ok(inline?fixed.includes(sample(c,true).code):fixed===sample(c,true).code);
  const v=await verifyRelease(job.releaseId,[platform]);
  const target=checkVerification(v,v.verificationId,job,t);
  if(verify) assert.equal(target.archiveSha256,row.zip);
  const audit=file=>checkReplay(read(path.join(file,"replay.json")),target,steps);
  audit(target.evidence);
  if(["telegram-miniapp","youtube-playables"].includes(platform)) {
    const offline=read(path.join(target.evidence,"sdk-offline/replay.json"));
    assert.equal(offline.offline,true);
    assert.equal(offline.status,"passed");
    assert.deepEqual(offline.steps.map(s=>s.actual),steps.map(s=>s.text));
  }
  return {verificationId:v.verificationId,zip:t.archiveSha256,passed:true,steps:steps.length};
}
const file=path.join(home,"report.json");
const report=verify?read(file):{model:settings.model,cases,steps,rows:[]};
// Older reports predate the parallel-layer, late-paint and fan-out challenges.
const active=verify && [3,4,5,7,9,11,13].includes(report.cases.length)?cases.slice(0,report.cases.length):cases;
assert.deepEqual(report.cases,active);
assert.deepEqual(report.steps,steps);
if(verify) assert.equal(report.rows.length,active.length);
for(const [i,c] of active.entries()) {
  const row=verify?report.rows[i]:{name:c.name,passed:false};
  assert.equal(row.name,c.name);
  try {
    const result=await run(c,row);
    console.log(c.name,result);
    if(!verify) Object.assign(row,result);
  } catch(err) {
    console.error(c.name,err.message);
    row.error=err.message.slice(0,300);
    process.exitCode=1;
  }
  if(!verify) {
    report.rows.push(row);
    write(file,report);
    if(row.usage?.stopped) break;
  }
}

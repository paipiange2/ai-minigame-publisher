// Real, opt-in local inference. Never use a project-provided endpoint.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { repairReport } from "../.agents/skills/easygame/scripts/adapt/repair-report.mjs";
import { inventory } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";

const port=Number(process.env.EASYGAME_LOCAL_PORT||18473);
assert.ok(Number.isInteger(port) && port>0 && port<65536);
const model=process.env.EASYGAME_AI_MODEL||"Qwen2.5-Coder-1.5B-Instruct";
const settings={model,baseUrl:`http://127.0.0.1:${port}/v1`,format:"compact",authorized:true};
fs.mkdirSync("runs",{recursive:true});
const home=fs.mkdtempSync(path.resolve("runs/ai-"));
process.env.EASYGAME_ADAPT_HOME=home;
console.log(home);
const broken=path.join(home,"runtime");
fs.cpSync("tests/fixtures/portable",broken,{recursive:true});
fs.appendFileSync(path.join(broken,"src/main.js"),`
function applyLayout(node) { node.classList.add("compact"); }
if (document.querySelector('meta[name="easygame-target"]')) {
  applyLayout();
}
`);
// Independent assertion, outside the editable JS excerpt. A null guard alone
// must not pass when the intended compact layout wasn't actually activated.
const html=path.join(broken,"index.html");
fs.writeFileSync(html,fs.readFileSync(html,"utf8").replace("</head>",`<script src="./verify.js"></script></head>`));
fs.writeFileSync(path.join(broken,"verify.js"),`window.addEventListener("load",()=>{
  if(document.querySelector('meta[name="easygame-target"]') && !document.body.classList.contains("compact"))
    throw Error("compact layout missing");
});`);
const imported=path.join(home,"imported");
fs.cpSync(broken,imported,{recursive:true});
const main=path.join(imported,"src/main.js");
fs.writeFileSync(main,fs.readFileSync(main,"utf8").replace(
  'function applyLayout(node) { node.classList.add("compact"); }',
  'import { applyLayout } from "./layout.js";'));
fs.writeFileSync(path.join(imported,"src/layout.js"),
  'export function applyLayout(node) { node.classList.add("compact"); }\n');

const asyncGame=path.join(home,"async");
fs.cpSync("tests/fixtures/portable",asyncGame,{recursive:true});
const entry=path.join(asyncGame,"src/main.js");
const [imports,...body]=fs.readFileSync(entry,"utf8").split("\n");
fs.writeFileSync(entry,`${imports}
async function init() {
  await new Promise(resolve => setTimeout(resolve, 40));
${body.join("\n")}
}
init();
`);
fs.copyFileSync(html,path.join(asyncGame,"index.html"));
fs.writeFileSync(path.join(asyncGame,"verify.js"),`document.addEventListener("easygame:ready",()=>{
  for (const id of ["star","restart"]) {
    if(typeof document.getElementById(id).onclick!=="function") throw Error("early ready: "+id);
  }
});`);
const jobs=[],results=[];
for(const [sample,project,platform,mode] of [
  ["portable","tests/fixtures/portable","youtube-playables","migrate"],
  ["relay","tests/fixtures/replay-h5","youtube-playables","migrate"],
  ["runtime",broken,"itch-io","repair"],
  ["async",asyncGame,"youtube-playables","migrate"],
  ["imported",imported,"itch-io","repair"]
]) {
  const before=inventory(project).sha;
  const job=await build(project,[platform],{...settings,mode});
  jobs.push(job);
  const t=job.targets[0];
  const verified=job.releaseId?await verifyRelease(job.releaseId,[platform]):null;
  const replay=verified?.targets[0]?.checks?.browser;
  if (verified && ["runtime","imported","async"].includes(sample)) {
    const payload=path.join(job.releaseDir,platform,"payload");
    for (const file of sample==="imported"?["verify.js","src/layout.js"]:["verify.js"]) {
      assert.deepEqual(fs.readFileSync(path.join(payload,file)),fs.readFileSync(path.join(project,file)));
    }
  }
  const passed=t.strategy===mode && t.attempts?.at(-1)?.code==="PASSED" &&
    t.attempts.some(a=>a.source==="model" && a.calls>0) &&
    replay?.status==="passed" && (mode!=="migrate" || replay.events.filter(e=>e==="ready").length===1);
  assert.equal(inventory(project).sha,before);
  results.push({sample,platform,mode,passed:!!passed,jobId:job.jobId,releaseId:job.releaseId,
    outcome:t.outcome,code:t.code,source:before,zip:t.archiveSha256,interaction:replay?.interaction});
  console.log(sample,t.outcome,t.code||"",passed,t.attempts?.at(-1)?.diff?.slice(-270));
  if(!passed) process.exitCode=1;
  fs.writeFileSync(path.join(home,"report.json"),JSON.stringify({model,results,metrics:repairReport(jobs)},null,2));
  if(job.ai.usage?.stopped) break;
}

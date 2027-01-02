import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { policy, sourceScope, excerpts } from "../.agents/skills/easygame/scripts/adapt/model.mjs";
import { source, inventory } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { attemptTarget } from "../.agents/skills/easygame/scripts/adapt/repair.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { openBrowser } from "../.agents/skills/easygame/scripts/adapt/validate.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { createStudioServer } from "../.agents/skills/easygame/scripts/studio.mjs";

const fixture=fileURLToPath(new URL("./fixtures/portable/",import.meta.url));
const youtube="youtube-playables";
const ready='document.dispatchEvent(new Event("easygame:ready"));';
const anchor='document.querySelector("#restart").onclick = () => counter.value = 0;';
function proposal(task,before=anchor,after=before+"\n"+ready) {
  const {file,baseSha256}=task.sources[0];
  return {schemaVersion:1,taskId:task.taskId,issue:task.issue,reason:"bind input first",
    expectedChecks:["start","restart"],edits:[{file,baseSha256,before,after}]};
}
async function mock(t,answer) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"eg-ai-"));
  const input=path.join(root,"source");
  fs.cpSync(fixture,input,{recursive:true});
  const requests=[];
  const server=http.createServer(async (req,res)=>{
    let text="";
    for await (const chunk of req) text+=chunk;
    const body=JSON.parse(text),task=JSON.parse(body.messages[1].content);
    requests.push(task);
    const reply=answer(task,requests.length);
    if (typeof reply==="number") {res.writeHead(reply);res.end();return;}
    if (reply===null) return;
    const content=typeof reply==="string"?reply:JSON.stringify(reply);
    res.end(JSON.stringify({usage:{total_tokens:510},choices:[{message:{content}}]}));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const prev=process.env.EASYGAME_ADAPT_HOME;
  process.env.EASYGAME_ADAPT_HOME=path.join(root,"store");
  t.after(()=>{
    if (prev===undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME=prev;
    server.closeAllConnections();server.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  const settings={mode:"migrate",model:"local-replay",baseUrl:`http://127.0.0.1:${server.address().port}/v1`,apiKey:"internal-secret",authorized:true};
  const ai={...policy("migrate"),files:sourceScope(source(input)),usage:{calls:0,tokens:0}};
  const options={job:{jobId:"mock",ai,baseline:{status:"passed"}},t:{platformId:youtube},out:path.join(root,"attempts"),
    input,settings,config:{},checkCancel(){},notify(){},validate:async dir=>{
      fs.mkdirSync(dir,{recursive:true});
      throw Object.assign(new Error("ready hook missing"),{code:"READY_HOOK_MISSING"});
    }};
  return {input,requests,settings,options,ai};
}

for (const [name,reply,limits,code,count] of [
  ["invalid JSON",()=>"```",{},"INVALID_JSON",1],
  ["unavailable",()=>503,{},"MODEL_OFFLINE",1],
  ["timeout",()=>null,{timeout:100},"MODEL_TIMEOUT",1],
  ["quota",()=>429,{},"MODEL_QUOTA",1],
  ["budget",()=>500,{tokens:256},"AI_BUDGET",0],
  ["duplicate patch",task=>proposal(task),{},"REPAIR_EXHAUSTED",2],
  ["same error", (task,i)=>proposal(task,anchor,`${anchor}\n${ready} // ${i}`),{},"REPAIR_EXHAUSTED",2],
  ["batch calls",task=>proposal(task),{calls:1},"AI_BUDGET",1],
  ["unrelated script",task=>proposal(task,"secret()","break()"),{},"PATCH_RANGE",1]
]) {
  test(`stop safely: ${name}`,async t=>{
    const {options,ai,input,requests}=await mock(t,reply);
    const initial=inventory(input);
    Object.assign(ai,limits);
    await assert.rejects(attemptTarget(options),{code});
    assert.equal(ai.usage.calls,count);
    if (name!=="timeout") assert.equal(requests.length,count);
    assert.deepEqual(inventory(input),initial);
    assert.ok(!JSON.stringify(options.t).includes("internal-secret"));
    assert.ok(requests.every(task=>task.sources.every(s=>s.file==="src/main.js")));
  });
}

test("a compact abstention is not a provider outage and does not stop the batch",async t=>{
  const {options,settings,ai}=await mock(t,()=>({insertAfter:"skip"}));
  settings.format="compact";
  await assert.rejects(attemptTarget(options),{code:"PATCH_RANGE"});
  assert.equal(ai.usage.calls,1);
  assert.equal(ai.usage.stopped,undefined);
});

test("a late save rejection and corrupt reopened JSON cannot be patched away or block a healthy sibling",async t=>{
  if(!await browserAvailable(t)) return;
  const {input,settings,requests}=await mock(t,()=>({replacement:"return;"}));
  fs.appendFileSync(path.join(input,"src/main.js"),`
const target=document.querySelector("meta[name=easygame-target]")?.content;
const stored=localStorage.getItem("progress");
if(stored!==null) counter.value=JSON.parse(stored).value;
document.querySelector("#star").addEventListener("click",async ()=>{
  await new Promise(resolve=>setTimeout(resolve,45));
  if(target==="itch-io") throw new Error("Could not commit progress");
  const data=target==="taptap-play"?"{":JSON.stringify({value:counter.value});
  localStorage.setItem("progress",data);
});`);
  const configFile=path.join(input,"publish.config.json");
  const config=JSON.parse(fs.readFileSync(configFile));
  config.adapt.replay[0].stableMs=190;
  config.adapt.replay.splice(1,0,{reopen:true,expect:"#score",text:"1",timeoutMs:800});
  fs.writeFileSync(configFile,JSON.stringify(config));
  const original=inventory(input).sha;
  const job=await build(input,["itch-io","taptap-play","bilibili-toy"],{...settings,mode:"repair",format:"compact"});
  assert.equal(job.baseline.status,"passed");
  assert.equal(job.status,"partial");
  assert.equal(job.ai.usage.calls,0);
  assert.deepEqual(requests,[]);
  for(const [platform,step,reason] of [["itch-io",1,/Could not commit progress/],["taptap-play",2,/SyntaxError/]]) {
    const target=job.targets.find(t=>t.platformId===platform);
    assert.equal(target.code,"PAGE_ERROR",target.reason);
    assert.match(target.reason,reason);
    assert.equal(target.location.step,step);
    assert.ok(!fs.existsSync(path.join(job.releaseDir,platform)));
  }
  const release=JSON.parse(fs.readFileSync(path.join(job.releaseDir,"release.json")));
  assert.deepEqual(release.targets.map(t=>t.platformId),["bilibili-toy"]);
  const verified=await verifyRelease(job.releaseId,["bilibili-toy"]);
  assert.equal(verified.targets[0].checks.browser.status,"passed");
  assert.equal(inventory(input).sha,original);
});

test("no baseline, no consent, no safe code: no request leaves the process", async t=>{
  const {input,requests,options,settings,ai}=await mock(t,()=>500);
  options.job.baseline.status="not_run";
  await assert.rejects(attemptTarget(options),{code:"BASELINE_REQUIRED"});
  const job=await build(input,[youtube],{...settings,authorized:false});
  assert.equal(job.code,"AI_CONSENT");
  assert.deepEqual(ai.files,["src/main.js"]);
  fs.appendFileSync(path.join(input,"src/main.js"),'\nconst apiKey="private"');
  assert.throws(()=>excerpts(input,ai.files),{code:"NO_SAFE_CONTEXT"});
  assert.equal(requests.length,0);
});

async function browserAvailable(t) {
  const browser=await openBrowser();
  if (browser) {await browser.close();return true;}
  if(process.env.EASYGAME_REQUIRE_BROWSER) assert.fail("Chromium required");
  t.skip("no Chromium");return false;
}

test("migrate: only patched YouTube ZIP signals readiness; reverify frozen build after source changes",async t=>{
  if(!await browserAvailable(t)) return;
  const {input,settings,requests}=await mock(t,task=>proposal(task));
  const initial=inventory(input);
  const job=await build(input,[youtube,"itch-io"],settings);
  const [yt,itch]=job.targets;
  assert.equal(yt.outcome,"candidate",JSON.stringify(yt));
  assert.equal(itch.outcome,"verified",JSON.stringify(itch));
  assert.deepEqual(yt.checks.browser.events,["ready","frame","interactive"]);
  assert.equal(yt.attempts[0].code,"PASSED");
  assert.match(yt.attempts[0].diff,/easygame:ready/);
  assert.equal(job.ai.usage.tokens,510);
  assert.deepEqual(inventory(input),initial);
  assert.equal(requests.length,1);
  assert.ok(!JSON.stringify(job).includes(settings.apiKey));
  const script=id=>fs.readFileSync(path.join(job.releaseDir,id,"payload/src/main.js"),"utf8");
  assert.ok(script(youtube).includes(ready));
  assert.ok(!script("itch-io").includes(ready));
  const cached=await build(input,[youtube,"itch-io"],settings);
  assert.equal(cached.targets[0].attempts[0].cached,true);
  assert.equal(cached.targets[0].checks.browser.status,"passed");
  assert.equal(cached.ai.usage.calls,0);
  assert.equal(requests.length,1);
  const cacheDir=path.join(process.env.EASYGAME_ADAPT_HOME,"patches");
  fs.writeFileSync(path.join(cacheDir,fs.readdirSync(cacheDir)[0]),"not JSON");
  const repaired=await build(input,[youtube,"itch-io"],settings);
  assert.equal(repaired.ai.usage.calls,1);
  assert.equal(repaired.targets[0].attempts[0].cached,false);
  fs.writeFileSync(path.join(input,"publish.config.json"),'{"adapt":{"replay":[]}}');
  const check=await verifyRelease(job.releaseId,[youtube]);
  assert.equal(check.targets[0].checks?.browser.status,"passed",JSON.stringify(check));
  assert.equal(requests.length,2);
});

test("Studio reviews the model scope, authorizes one worker, then reopens and verifies a historical release", async t=>{
  if (!await browserAvailable(t)) return;
  const {input,settings,requests}=await mock(t,task=>proposal(task));
  const workspaceDir=path.dirname(input),settingsPath=path.join(workspaceDir,"model.json");
  fs.writeFileSync(settingsPath,JSON.stringify({...settings,enabled:true}));
  async function studio() {
    const server=createStudioServer({workspaceDir,settingsPath,credentialsPath:path.join(workspaceDir,"none")});
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    t.after(()=>{server.closeAllConnections();server.close();});
    return async (endpoint,body)=>{
      const url=`http://127.0.0.1:${server.address().port}/api/${endpoint.startsWith("publish")?"":"adapt/"}${endpoint}`;
      const res=await fetch(url,body ? {method:"POST",body:JSON.stringify(body),headers:{"Content-Type":"application/json"}}:{});
      const text=await res.text();
      assert.ok(!text.includes(settings.apiKey));
      return JSON.parse(text);
    };
  }
  const api=await studio();
  const spec={projectName:"source",platforms:[youtube,"itch-io"],aiMode:"migrate"};
  const plan=await api("plan",spec);
  assert.deepEqual(plan.ai?.files,["src/main.js"],JSON.stringify(plan));
  const start={planId:plan.planId,requestId:"approved",allowSource:true};
  assert.equal((await api("jobs",{...start,allowSource:false})).code,"AI_CONSENT");
  assert.equal(requests.length,0);
  const first=await api("jobs",start);
  assert.ok(first.jobId,JSON.stringify(first));
  assert.equal((await api("jobs",start)).jobId,first.jobId);
  assert.equal((await api("jobs",{...start,requestId:"other"})).code,"PLAN_STALE");
  let job;
  for(let n=0;n<150;n++) {
    job=await api("jobs/"+first.jobId);
    if(!["queued","running"].includes(job.status)) break;
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  assert.equal(job.targets[0].outcome,"candidate",JSON.stringify(job));
  assert.equal(requests.length,1);
  const candidate={projectName:"source",platforms:[youtube],releaseId:job.releaseId};
  assert.equal((await api("publish/prepare",candidate)).ok,false);
  const chosen={...candidate,platforms:["itch-io"]};
  const preview=await api("publish/prepare",chosen);
  assert.ok(preview.confirmationToken,JSON.stringify(preview));
  assert.equal(preview.details.platforms[0].sha256,job.targets[1].archiveSha256);
  assert.equal(preview.scope,undefined);
  assert.equal((await api("publish",{...chosen,action:"submit",confirmationToken:"invalid"})).ok,false);
  const again=await studio();
  assert.equal((await again("jobs/"+first.jobId)).code,"NOT_FOUND");
  fs.appendFileSync(path.join(input,"src/main.js"),"\n// changed");
  const stale=await api("publish",{...chosen,action:"submit",confirmationToken:preview.confirmationToken});
  assert.equal(stale.code,"RELEASE_STALE");
  const past=await again("history?projectName=source");
  assert.equal(past.items[0].stale,true);
  const old=await again("jobs/"+first.jobId);
  const verification=await again(`releases/${old.releaseId}/verify`,{platforms:[youtube]});
  assert.equal(verification.targets[0].checks.browser.status,"passed");
  assert.equal(requests.length,1);
});

test("repair: locate a target-only runtime failure and replay from the final ZIP",async t=>{
  if(!await browserAvailable(t)) return;
  const {input,settings,requests}=await mock(t,task=>proposal(task,"applyLayout();","applyLayout(document.body);"));
  fs.appendFileSync(path.join(input,"src/main.js"),`\nfunction applyLayout(node){node.classList.add("compact");}\nif (document.querySelector('meta[name="easygame-target"]')) {applyLayout();}\n`);
  const job=await build(input,["itch-io"],{...settings,mode:"repair"});
  assert.equal(job.targets[0].outcome,"verified",JSON.stringify(job.targets[0]));
  assert.equal(requests[0].location.file,"src/main.js");
  assert.equal(job.targets[0].strategy,"repair");
  assert.equal(requests.length,1);
});

test("chained repair: only advance after a passed input, never seal or cache a partial repair",async t=>{
  if(!await browserAvailable(t)) return;
  const {input,settings,requests}=await mock(t,task=>({
    binding:task.context[0].lines.some(s=>s.startsWith("[1]") && s.includes("launhc"))?"launch":"reset"
  }));
  const file=path.join(input,"src/main.js");
  fs.appendFileSync(file,`
const adapted=!!document.querySelector("meta[name=easygame-target]");
const star=document.querySelector("#star"), again=document.querySelector("#restart");
const launch=star.onclick, reset=again.onclick;
star.onclick=()=>{
  const activate = adapted ? launhc : launch;
  activate();
};
again.onclick=()=>{
  const restart = adapted ? restt : reset;
  restart();
};
`);
  const configFile=path.join(input,"publish.config.json");
  const config=JSON.parse(fs.readFileSync(configFile));
  for (const step of config.adapt.replay) Object.assign(step,{timeoutMs:350,requireChange:true});
  fs.writeFileSync(configFile,JSON.stringify(config));
  const original=inventory(input).sha;
  const run=calls=>build(input,["itch-io"],{...settings,format:"compact",mode:"repair",calls});
  const short=await run(1);
  assert.equal(short.targets[0].code,"AI_BUDGET");
  assert.ok(!short.releaseId);
  assert.equal(short.targets[0].attempts[0].advancedTo,2);
  const full=await run(2);
  const [target]=full.targets;
  assert.equal(target.outcome,"verified",target.reason);
  assert.deepEqual(target.attempts.map(a=>[a.source,a.replayStep,a.code]),
    [["recorded",1,"PAGE_ERROR"],["recorded",2,"PASSED"]]);
  assert.match(target.attempts[1].diff,/launhc/);
  assert.match(target.attempts[1].diff,/restt/);
  assert.equal(requests.length,3);
  assert.equal(inventory(input).sha,original);
});

test("compact refuses unrelated method errors and mismatched array diagnostics before model use",async t=>{
  const {input,settings,options,requests,ai}=await mock(t,()=>500);
  settings.format="compact";
  const file="src/main.js",line="  return levels.map(String);";
  fs.writeFileSync(path.join(input,file),`async function load(){return [1];}
async function show(){
  const levels = load();
${line}
}`);
  const column=line.indexOf("map")+1;
  for(const [method,at=column] of [["levels.filter"],["levels.join"],["others.map"],["levels.map",column-1],
    ["obj.levels.map"],["map"],["levels.map()"]]) {
    options.validate=async ()=>{
      throw Object.assign(new Error(`TypeError: ${method} is not a function`),
        {code:"PAGE_ERROR",location:{file,line:4,column:at}});
    };
    await assert.rejects(attemptTarget(options),{code:"NO_SAFE_CONTEXT"},method);
  }
  fs.appendFileSync(path.join(input,file),"\nasync function other(){\n  const levels = load();\n}");
  assert.throws(()=>excerpts(input,[file],{file,line:4,column,receiver:"levels",property:"map"},true),
    {code:"NO_SAFE_CONTEXT"});
  assert.equal(ai.usage.calls,0);
  assert.deepEqual(requests,[]);
});

test("compact chains map and join failures by awaiting only the two local array producers",async t=>{
  if(!await browserAvailable(t)) return;
  const {input,settings,requests}=await mock(t,()=>({operation:"await"}));
  const file=path.join(input,"src/main.js");
  fs.appendFileSync(file,`
async function loadLevels() { await Promise.resolve(); return [1]; }
const loadReset = async () => [0];
if(document.querySelector("meta[name=easygame-target]")) {
  document.querySelector("#star").onclick=async () => {
    const levels = loadLevels();
    counter.value = levels.map(String).join("");
  };
  document.querySelector("#restart").onclick=async () => {
    const levels = loadReset();
    counter.value = levels.join("");
  };
}`);
  const original=fs.readFileSync(file,"utf8");
  const job=await build(input,["itch-io"],{...settings,format:"compact",mode:"repair",calls:2});
  const [target]=job.targets;
  assert.equal(target.outcome,"verified",JSON.stringify(target));
  assert.deepEqual(requests.map(r=>r.detail),["levels.map is not a function","levels.join is not a function"]);
  assert.deepEqual(target.attempts.map(a=>[a.operation,a.replayStep,a.code]),
    [["await",1,"PAGE_ERROR"],["await",2,"PASSED"]]);
  assert.equal(target.attempts[0].advancedTo,2);
  assert.equal(fs.readFileSync(path.join(job.releaseDir,"itch-io","payload/src/main.js"),"utf8"),
    original.replace("= loadLevels();","= await loadLevels();").replace("= loadReset();","= await loadReset();"));
  assert.equal(fs.readFileSync(file,"utf8"),original);
});

test("native quota failures never request a rewrite or expose the failing slot in diagnostics",async t=>{
  if(!await browserAvailable(t)) return;
  const {input,settings,requests}=await mock(t,()=>500);
  fs.appendFileSync(path.join(input,"src/main.js"),`
const target = document.querySelector("meta[name=easygame-target]")?.content;
if(target) {
  const write = () => localStorage.setItem("private-slot-082", "x".repeat(8*1024*1024));
  document.querySelector("#star").onclick=target==="itch-io" ? write : async () => {
    await Promise.resolve();
    write();
  };
}`);
  const job=await build(input,["itch-io","taptap-play"],{...settings,mode:"repair"});
  assert.equal(job.baseline.status,"passed");
  assert.equal(job.targets.length,2);
  for(const target of job.targets) {
    assert.equal(target.code,"BROWSER_QUOTA_EXCEEDED",target.reason);
    assert.equal(target.location.step,1);
    assert.ok(!target.reason.includes("private-slot"));
    const trace=JSON.parse(fs.readFileSync(path.join(process.env.EASYGAME_ADAPT_HOME,"jobs",job.jobId,
      "targets",target.platformId,"evidence","replay.json")));
    assert.equal(trace.error.code,target.code);
    assert.equal(trace.steps[0].status,"failed");
    assert.ok(!JSON.stringify(trace).includes("private-slot"));
  }
  assert.deepEqual(requests,[]);
  assert.ok(!job.releaseId);
});

test("an await repair that restores the score but loses the save cannot be cached or sealed",async t=>{
  if(!await browserAvailable(t)) return;
  const {input,settings,requests}=await mock(t,()=>({operation:"await"}));
  fs.appendFileSync(path.join(input,"src/main.js"),`
async function loadLevels() { return [1]; }
if(document.querySelector("meta[name=easygame-target]")) {
  document.querySelector("#star").onclick=async () => {
    const levels = loadLevels();
    counter.value = levels.join("");
  };
} else {
  document.querySelector("#star").addEventListener("click",()=>{
    localStorage.setItem("slot",localStorage.getItem("profile"));
  });
}`);
  const config=path.join(input,"publish.config.json");
  const cfg=JSON.parse(fs.readFileSync(config));
  const value="private-profile-726";
  cfg.adapt.seed={localStorage:{profile:value}};
  cfg.adapt.replay[0].expectStorage=[{localStorage:"slot",value}];
  fs.writeFileSync(config,JSON.stringify(cfg));
  const before=inventory(input).sha;
  const job=await build(input,["itch-io"],{...settings,format:"compact",mode:"repair"});
  const [target]=job.targets;
  assert.equal(job.baseline.status,"passed");
  assert.equal(target.code,"STORAGE_ASSERTION_FAILED",JSON.stringify(target));
  assert.deepEqual(target.attempts.map(a=>[a.operation,a.code]),[["await","STORAGE_ASSERTION_FAILED"]]);
  assert.equal(requests.length,1);
  assert.ok(!JSON.stringify(requests).includes(value));
  assert.ok(!job.releaseId);
  const root=process.env.EASYGAME_ADAPT_HOME;
  const cache=path.join(root,"patches");
  assert.deepEqual(fs.existsSync(cache)?fs.readdirSync(cache):[],[]);
  const trace=JSON.parse(fs.readFileSync(path.join(root,"jobs",job.jobId,
    "targets","itch-io","attempt-1","evidence","replay.json")));
  assert.equal(trace.steps[0].actual,"1");
  assert.deepEqual(trace.steps[0].observedStorage,[{localStorage:"slot",absent:true}]);
  assert.equal(inventory(input).sha,before);
});

for(const producer of ["loadPalette()", "[0,1].map(loadPalette)", "[0,1].map(async i=>loadPalette(i))",
  "[loadPalette(0), loadPalette(1)]"])
test(`a delayed rejection in ${producer} remains a failure and is never retried or sealed`,async t=>{
  if(!await browserAvailable(t)) return;
  const batch=producer.startsWith("[");
  const operation=batch?"awaitAll":"await";
  const {input,settings,requests}=await mock(t,()=>({operation}));
  fs.appendFileSync(path.join(input,"src/main.js"),`
async function loadPalette(layer) {
  if (layer===0) return {colors:["1"]};
  await new Promise(resolve=>setTimeout(resolve,65));
  throw new Error("Palette unavailable");
}
if(document.querySelector("meta[name=easygame-target]")) {
  document.querySelector("#star").onclick=async () => {
    const palette = ${producer};
    counter.value = palette${batch?"[0]":""}.colors.join("");
  };
}`);
  const config=path.join(input,"publish.config.json");
  const cfg=JSON.parse(fs.readFileSync(config));
  cfg.adapt.replay[0].timeoutMs=450;
  fs.writeFileSync(config,JSON.stringify(cfg));
  const before=inventory(input).sha;
  const job=await build(input,["itch-io"],{...settings,format:"compact",mode:"repair"});
  const [target]=job.targets;
  assert.equal(job.baseline.status,"passed");
  assert.equal(target.code,"REPAIR_EXHAUSTED",target.reason);
  assert.equal(requests.length,1);
  assert.equal(target.attempts[0].code,"PAGE_ERROR");
  assert.equal(target.attempts[0].operation,operation);
  assert.ok(!job.releaseId);
  const trace=JSON.parse(fs.readFileSync(path.join(process.env.EASYGAME_ADAPT_HOME,"jobs",job.jobId,
    "targets","itch-io","attempt-1","evidence","replay.json")));
  assert.match(trace.error.message,/Palette unavailable/);
  assert.equal(inventory(input).sha,before);
});

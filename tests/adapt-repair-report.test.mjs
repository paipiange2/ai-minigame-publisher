import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { engineHint, excerpts, policy, sourceScope } from "../.agents/skills/easygame/scripts/adapt/model.mjs";
import { source } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { attemptTarget } from "../.agents/skills/easygame/scripts/adapt/repair.mjs";
import { repairReport } from "../.agents/skills/easygame/scripts/adapt/repair-report.mjs";

const cli=fileURLToPath(new URL("../.agents/skills/easygame/scripts/adapt/repair-report.mjs",import.meta.url));
const input=fileURLToPath(new URL("./fixtures/portable",import.meta.url));
const issue="READY_HOOK_MISSING";
const platformId="youtube-playables";

test("operation costs count the intermediate fix separately from the final verified target",()=>{
  const a={source:"model",calls:1,tokens:45,issue:"PAGE_ERROR"};
  const report=repairReport({targets:[{platformId,attempts:[
    {...a,operation:"awaitAll",code:"PAGE_ERROR",replayStep:2,advancedTo:5},
    {...a,operation:"bind",code:"PASSED",replayStep:5}
  ]},{platformId,attempts:[{...a,operation:"untrusted_key",code:"PAGE_ERROR",replayStep:4,advancedTo:4}]}]});
  assert.equal(report.total.finalPassed,1);
  assert.equal(report.byOperation.awaitAll.passed,0);
  assert.equal(report.bySource.model.byOperation.awaitAll.advanced,1);
  assert.equal(report.byOperation.bind.passed,1);
  assert.equal(report.byOperation.unknown.advanced,0);
  assert.equal(Object.values(report.byOperation).reduce((n,a)=>n+a.tokens,0),report.total.tokens);
  assert.ok(!JSON.stringify(report).includes("untrusted_key"));
});

function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"eg-report-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test("engine grouping requires a referenced runtime and matching application usage",t=>{
  const dir=temp(t);
  fs.writeFileSync(path.join(dir,"phaser.min.js"),"");
  fs.writeFileSync(path.join(dir,"three.min.js"),"");
  function detect(tags,code) {
    fs.writeFileSync(path.join(dir,"index.html"),tags.map(s=>`<script src="./${s}.min.js"></script>`).join("")+
      `<script>${code}</script>`);
    return engineHint(source(dir));
  }
  assert.equal(detect(["phaser"],"render()"),"unknown");
  assert.equal(detect(["three"],"new THREE.Scene()"),"three");
  assert.equal(detect(["three","phaser"],"new Phaser.Game()"),"unknown");
  const engine=detect(["phaser"],"new Phaser.Game({})");
  const report=repairReport({ai:{engine},targets:[{attempts:[{code:"NO_SAFE_CONTEXT",calls:0}]}]});
  assert.equal(report.byEngine.phaser.entered,1);
  assert.equal(report.byFinalResult.NO_SAFE_CONTEXT.calls,0);
});

test("model excerpts ignore non-executable script blocks",t=>{
  const dir=temp(t);
  fs.writeFileSync(path.join(dir,"game.js"),"render();");
  fs.writeFileSync(path.join(dir,"three.min.js"),"");
  fs.writeFileSync(path.join(dir,"index.html"),
    `<script type="text/template"><button onclick="render()">secret</button></script>` +
    `<script src=./game.js></script>`);
  assert.deepEqual(sourceScope(source(dir)), ["game.js"]);
  fs.writeFileSync(path.join(dir,"game data.js"),"render();");
  fs.writeFileSync(path.join(dir,"index.html"),`<script src="./game%20data.js"></script>`);
  assert.deepEqual(sourceScope(source(dir)), ["game data.js"]);
  fs.writeFileSync(path.join(dir,"index.html"),
    `<script src="./three.min.js"></script>` +
    `<script type="x-shader/x-vertex">new Phaser.Game()</script>` +
    `<script type="text/template"><button onclick="render()">secret</button></script>` +
    `<script type="module">new THREE.Scene(); render();</script>`);
  assert.equal(engineHint(source(dir)),"three");
  const snippets=excerpts(dir,["index.html"]);
  assert.equal(snippets.length,1);
  assert.match(snippets[0].snippet,/new THREE\.Scene/);
  assert.ok(!snippets[0].snippet.includes("secret"));
  fs.writeFileSync(path.join(dir,"index.html"),
    `<!-- <script>new Phaser.Game(); secret()</script> -->` +
    `<div data-note="<script>new Phaser.Game(); secret()</script>"></div>` +
    `<script src="./three.min.js"></script>` +
    `<script>\nnew THREE.Scene();\nrender();\n</script>`);
  assert.equal(engineHint(source(dir)),"three");
  const commented=excerpts(dir,["index.html"]);
  assert.equal(commented.length,1);
  assert.equal(commented[0].startLine,1);
  assert.match(commented[0].snippet,/new THREE\.Scene/);
  assert.ok(!commented[0].snippet.includes("secret"));
});

test("attemptTarget measures recorded retries, revalidated cache, budget refusal and unreported usage",async t=>{
  const root=temp(t), prev=process.env.EASYGAME_ADAPT_HOME;
  process.env.EASYGAME_ADAPT_HOME=root;
  t.after(()=>{
    if (prev===undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME=prev;
  });
  let requests=0;
  t.mock.method(globalThis,"fetch",async (_,options)=>{
    requests++;
    if (requests===3) return new Response("",{status:429});
    const task=JSON.parse(JSON.parse(options.body).messages[1].content);
    const {file,baseSha256}=task.sources[0];
    const before='document.querySelector("#restart").onclick = () => counter.value = 0;';
    const after=before+`\ndocument.dispatchEvent(new Event("easygame:ready")); // ${requests}`;
    const content=JSON.stringify({schemaVersion:1,taskId:task.taskId,issue,reason:"ready",
      expectedChecks:["start"],edits:[{file,baseSha256,before,after}]});
    return Response.json({usage:{total_tokens:32},choices:[{message:{content}}]});
  });
  function setup(jobId,planId) {
    const ai={...policy("migrate"),files:["src/main.js"],usage:{calls:0,tokens:0}};
    const out=path.join(root,jobId);
    fs.mkdirSync(out);
    const target={platformId};
    return {job:{jobId,planId,ai,targets:[target],baseline:{status:"passed"}},t:target,input,out,
      settings:{model:"local-replay",baseUrl:"http://127.0.0.1:1"},config:{},checkCancel(){},notify(){},
      async validate(dir,patched) {
        if (!patched) throw Object.assign(new Error("missing"),{code:issue});
        return {result:{status:requests===1?"failed":"passed"}};
      }};
  }
  const run=setup("initial","plan"), hit=setup("cached","plan");
  await attemptTarget(run);
  await attemptTarget(hit);
  assert.equal(requests,2);
  const budget=setup("budget"), quota=setup("quota");
  budget.job.ai.tokens=1;
  await assert.rejects(attemptTarget(budget),{code:"AI_BUDGET"});
  await assert.rejects(attemptTarget(quota),{code:"MODEL_QUOTA"});
  const jobs=[run,hit,budget,quota].map(o=>o.job);
  const attempts=jobs.flatMap(j=>j.targets[0].attempts);
  assert.ok(attempts.every(a=>a.issue===issue && Number.isFinite(a.durationMs) && a.durationMs>=0));
  assert.deepEqual(attempts.map(a=>[a.code,a.source,a.cached,a.calls,a.tokens]),[
    ["REGRESSION","recorded",false,1,32],["PASSED","recorded",false,1,32],
    ["PASSED","cache",true,0,0],["AI_BUDGET","not_called",false,0,0],
    ["MODEL_QUOTA","recorded",false,1,null]
  ]);
  assert.ok(quota.job.ai.usage.tokens>0);
  const report=repairReport(jobs);
  assert.equal(report.total.calls,requests);
  assert.equal(report.total.tokens,64);
  assert.equal(report.total.missingTokenAttempts,1);
  assert.equal(report.bySource.recorded.firstPassed,0);
  assert.equal(report.bySource.recorded.finalPassed,1);
  assert.equal(report.bySource.model,undefined);
});

test("target rates, source-specific fallback, nearest-rank attempt and full repair latency",()=>{
  const model={source:"model",calls:1,tokens:20,issue,code:"PASSED",durationMs:30};
  const cached={round:0,issue,code:"REGRESSION",durationMs:10};
  const recorded={model:"local-replay",issue:"PAGE_ERROR",code:"MODEL_TIMEOUT",durationMs:90,reserved:1000};
  const report=repairReport([{profile:{engine:"Phaser"},targets:[
    {platformId,outcome:"candidate",attempts:[cached,model]},
    {platformId:"itch-io",attempts:[recorded]},
    {platformId,attempts:[{...model,durationMs:20}]},
    {platformId,restoredFrom:"previous",attempts:[model]},
    {platformId,outcome:"verified"}
  ]}]);
  const {total,byPlatform,bySource,byIssue,byEngine,byFirstResult,byFinalResult}=report;
  assert.equal(total.entered,3);
  assert.equal(total.firstPassRate,1/3);
  assert.equal(total.finalPassRate,2/3);
  assert.equal(total.calls,3);
  assert.equal(total.tokens,40);
  assert.deepEqual(total.durationMs,{samples:4,p50:20,p95:90});
  assert.deepEqual(total.repairDurationMs,{samples:3,p50:40,p95:90});
  assert.equal(byPlatform[platformId].finalPassed,2);
  assert.equal(bySource.cache.finalPassed,0);
  assert.equal(bySource.model.firstPassed,2);
  assert.equal(bySource.model.calls,2);
  assert.equal(bySource.model.byPlatform[platformId].firstPassRate,1);
  assert.equal(bySource.model.byIssue.PAGE_ERROR,undefined);
  assert.equal(bySource.recorded.calls,1);
  assert.equal(byIssue.PAGE_ERROR.finalPassRate,0);
  assert.equal(byEngine.phaser.entered,3);
  assert.equal(byFirstResult.REGRESSION.finalPassed,1);
  assert.equal(byFinalResult.PASSED.entered,2);
  assert.equal(report.restored,1);
  assert.equal(report.notAttempted,1);
});

test("empty and incomplete historical records never fabricate passes, latency or live calls",()=>{
  const empty=repairReport([null,{}, {targets:[{},null,{attempts:[]}]}]);
  assert.equal(empty.total.finalPassRate,null);
  assert.equal(empty.total.calls,0);
  const report=repairReport({targets:[{attempts:[null,{durationMs:-1,tokens:-1}]},
    {attempts:[{inputSha256:"old",reserved:1024,code:"INVALID_JSON"}]}]});
  assert.equal(report.total.entered,2);
  assert.equal(report.total.finalPassed,0);
  assert.equal(report.bySource.unknown.calls,1);
  assert.equal(report.total.unknownCallAttempts,1);
  assert.equal(report.total.tokens,0);
  assert.deepEqual(report.total.durationMs,{samples:0,p50:null,p95:null});
  assert.equal(report.bySource.model,undefined);
});

test("read-only CLI aggregates multiple files without leaking source, keys, paths or parser excerpts",t=>{
  const root=temp(t);
  const secret="sk-private-secret";
  const file=path.join(root,"job.json"), next=path.join(root,secret+".json");
  const json=JSON.stringify({project:secret,profile:{engine:secret},targets:[{platformId:secret,reason:secret,
    attempts:[{model:secret,issue:secret,code:secret,diff:secret,source:secret,tokens:10}]}]});
  fs.writeFileSync(file,"\uFEFF"+json);
  fs.writeFileSync(next,json);
  const run=()=>spawnSync(process.execPath,[cli,file,next],{encoding:"utf8"});
  const ok=run();
  assert.equal(ok.status,0,ok.stderr);
  assert.equal(JSON.parse(ok.stdout).total.entered,2);
  assert.equal(fs.readFileSync(file,"utf8"),"\uFEFF"+json);
  fs.writeFileSync(next,secret);
  const bad=run();
  assert.equal(bad.status,1);
  for (const result of [ok,bad]) assert.ok(!(result.stdout+result.stderr).includes(secret));
});

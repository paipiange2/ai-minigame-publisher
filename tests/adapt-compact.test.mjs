import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { compactRequest } from "../.agents/skills/easygame/scripts/adapt/compact.mjs";

const file="src/game.js",baseSha256="a".repeat(64);
const task={taskId:"bound-job",issue:"READY_HOOK_MISSING",platform:"youtube-playables",
  sources:[{file,baseSha256,startLine:1,snippet:"bind();\nrender();"}]};

test("compact selection cannot change the file, task or anchor; ready follows synchronous initialization",async()=>{
  const request=compactRequest(task);
  for(const reply of [{insertAfter:"0"},{insertAfter:"skip"},{insertAfter:"1",file:"private.js"},{insertAfter:1}])
    assert.throws(()=>request.decode(reply),/就绪|改写/);
  const patch=request.decode({insertAfter:"1"});
  assert.equal(patch.taskId,task.taskId);
  const [edit]=patch.edits;
  assert.equal(edit.baseSha256,baseSha256);
  assert.equal(edit.file,file);
  const events=[];
  runInNewContext(task.sources[0].snippet.replace(edit.before,edit.after),{
    Event,bind:()=>events.push("bind"),render:()=>events.push("render"),document:{dispatchEvent:e=>events.push(e.type)}
  });
  await Promise.resolve();
  assert.deepEqual(events,["bind","render","easygame:ready"]);
});

test("compact repair can correct a missing DOM argument only at the observed call site",()=>{
  const runtime={...task,issue:"PAGE_ERROR",location:{file,line:4,callerLine:6},
    detail:"Cannot read properties of undefined (reading 'classList')",
    sources:[{file,baseSha256,startLine:4,snippet:"function layout(el) { el.classList.add('fit'); }\nstart();\n  layout();"}]};
  const request=compactRequest(runtime);
  const [edit]=request.decode({replacement:"layout(document.body);"}).edits;
  assert.equal(edit.before,"  layout();");
  assert.throws(()=>request.decode({replacement:"layout(document.body);\nother();"}),{code:"PATCH_RANGE"});
  assert.throws(()=>request.decode({replacement:" "}),{code:"PATCH_RANGE"});
  assert.throws(()=>compactRequest({...runtime,location:{file:"unseen.js",line:4}}),{code:"NO_SAFE_CONTEXT"});
});

test("compact waits for successful async startup and rejects ambiguous timing",async()=>{
  const requestFor=(snippet,extra={})=>compactRequest({...task,
    sources:[{file,baseSha256,startLine:1,snippet,...extra}]});
  const code="async function init() {\n  await load();\n  bind();\n}\ninit();";
  const [edit]=requestFor(code).decode({insertAfter:"1"}).edits;
  const events=[];
  let finish;
  const play=()=>runInNewContext(code.replace(edit.before,edit.after),{
    Event,bind:()=>events.push("bind"),load:()=>new Promise(resolve=>{finish=resolve}),
    document:{dispatchEvent:e=>events.push(e.type)}
  });
  const running=play();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,[]);
  finish();
  await running;
  assert.deepEqual(events,["bind","easygame:ready"]);
  const failed=play();
  finish(Promise.reject(new Error("load failed")));
  await assert.rejects(failed,/load failed/);
  assert.deepEqual(events,["bind","easygame:ready"]);
  for(const bad of [code+"\nrender();","setTimeout(bind, 10);","load().then(bind);",
    "import { init } from './boot.js';\ninit();",code.replace("bind();","setTimeout(bind, 10);"),
    "if (visible) {\nrender();\n}","async function init() { setTimeout(bind,20); }\ninit();"])
    assert.throws(()=>requestFor(bad),{code:"NO_SAFE_CONTEXT"});
  assert.throws(()=>requestFor("init();",{partial:true}),{code:"NO_SAFE_CONTEXT"});
});

test("compact places ready after module top-level await without guessing",()=>{
  const requestFor=snippet=>compactRequest({...task,
    sources:[{file,baseSha256,startLine:1,snippet}]});
  for (const [code, before] of [
    ["await init();","await init();"],
    ["const data = await load();\nrender(data);","render(data);"]
  ]) {
    const [edit]=requestFor(code).decode({insertAfter:"1"}).edits;
    assert.equal(edit.before,before);
    assert.ok(edit.after.startsWith(before+"\n"));
    assert.match(edit.after,/easygame:ready/);
  }
  for (const bad of [
    "async function init() { await load(); }\nrender();",
    "await init()",
    "await (async () => {\n  render();\n})();"
  ]) assert.throws(()=>requestFor(bad),{code:"NO_SAFE_CONTEXT"});
});

test("cross-module patch only supplies a DOM argument to the observed imported binding",()=>{
  const runtime={...task,issue:"PAGE_ERROR",location:{file,line:2,importedCall:"src/ui.js"},
    sources:[{file,baseSha256,startLine:1,snippet:"import { layout as fit } from './ui.js';\nfit();"}]};
  const request=compactRequest(runtime);
  const [edit]=request.decode({replacement:"fit(document.body);"}).edits;
  assert.equal(edit.file,file);
  assert.equal(edit.before,"fit();");
  for(const replacement of ["fit?.();","fit(document.body); score++;","layout(document.body);"])
    assert.throws(()=>request.decode({replacement}),{code:"PATCH_RANGE"});
  assert.throws(()=>compactRequest({...runtime,location:{file,line:2,importedCall:"src/other.js"}}),
    {code:"NO_SAFE_CONTEXT"});
});

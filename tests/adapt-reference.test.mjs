import test from "node:test";
import assert from "node:assert/strict";
import { referenceContext } from "../.agents/skills/easygame/scripts/adapt/reference.mjs";
import { originalLocation } from "../.agents/skills/easygame/scripts/adapt/repair.mjs";
import { compactRequest } from "../.agents/skills/easygame/scripts/adapt/compact.mjs";

function context(code,snippet=code) {
  return referenceContext({code,line:1,column:code.indexOf("peices")+1,missing:"peices",snippet});
}

test("repair respects lexical scope, excerpt limits and read-only references",()=>{
  const code="const pieces=[]; function play() { return peices.length; }";
  assert.deepEqual(context(code).choices,["pieces"]);
  assert.throws(()=>context(code,"return peices.length;"),{code:"NO_SAFE_CONTEXT"});
  for(const source of [
    "function other(){ const pieces=[]; } function play(){ return peices.length; }",
    "function play(){ const pieces=[]; peices = []; }",
    "function play(){ return peices.length; let pieces; }",
    "const pieces=[]; const peices=[]; play(peices);",
    "function play(){ const pieces=[]; return peicesUnknown.length; }"
  ]) assert.throws(()=>context(source),{code:"NO_SAFE_CONTEXT"});
});

test("a compact reference fix changes one token even if the same spelling occurs twice",()=>{
  const code="const pieces=[]; use(peices, 'peices');";
  const reference=context(code);
  const req=compactRequest({taskId:"case",issue:"PAGE_ERROR",location:{file:"main.js",line:1,missing:"peices"},
    sources:[{file:"main.js",snippet:code,startLine:1,reference}]});
  assert.equal(req.decode({binding:"pieces"}).edits[0].after,"const pieces=[]; use(pieces, 'peices');");
  for(const reply of [{binding:""},{binding:"window"},{binding:"pieces; skip()"},{replacement:"use(pieces);"}])
    assert.throws(()=>req.decode(reply),/局部变量|单行改写/);
});

test("map the actual inline script and caller through one adapter injection, never the injected lines",()=>{
  const html="<head><script>init();\r\nload();</script>";
  const injected=html.replace("<head>","<head><style>\nbody{}\n</style>");
  const location={file:"index.html",line:3,column:17,callerLine:4,callerColumn:1};
  assert.deepEqual(originalLocation(location,html,injected),{...location,line:1,column:15,callerLine:2});
  assert.throws(()=>originalLocation({...location,line:2,column:1},html,injected),{code:"NO_SAFE_CONTEXT"});
  assert.throws(()=>originalLocation(location,html,injected.replace("load","boot")),{code:"NO_SAFE_CONTEXT"});
});

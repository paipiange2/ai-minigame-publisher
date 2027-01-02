import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { excerpts } from "../.agents/skills/easygame/scripts/adapt/model.mjs";
import { typeContext } from "../.agents/skills/easygame/scripts/adapt/type-context.mjs";
import { compactRequest } from "../.agents/skills/easygame/scripts/adapt/compact.mjs";

const layout=`async function load() { return {tiles:[1]}; }
async function show() {
  const layout = load();
  return layout.tiles.join("-");
}`;
const painter=`function show() {
  const panel = {title:"Map", paint() { return this.title; }};
  const apply = panel.paint;
  return apply();
}`;
function locate(code,property="join",override={}) {
  const lines=code.split("\n");
  const n=lines.findIndex(s=>s.includes("."+property));
  return typeContext({code,line:n+1,column:lines[n].indexOf("."+property)+2,property,
    callerLine:4,callerColumn:10,first:1,last:lines.length,...override});
}

test("a pending layout is repaired at the producer, never by bypassing its consumer",()=>{
  const fix=locate(layout);
  const request=compactRequest({issue:"PAGE_ERROR",location:{file:"game.js",line:4,property:"join"},
    sources:[{file:"game.js",startLine:1,snippet:layout,fix}]});
  const [edit]=request.decode({operation:"await"}).edits;
  assert.equal(edit.before,"  const layout = load();");
  assert.equal(edit.after,"  const layout = await load();");
  for(const operation of ["skip","bind"])
    assert.throws(()=>request.decode({operation}),{code:"PATCH_RANGE"});
  assert.throws(()=>request.decode({operation:"await",replacement:"return []"}),{code:"PATCH_SCHEMA"});
});

test("skip ambiguous, already awaited, concurrent or out-of-scope loaders",()=>{
  for(const code of [
    layout.replace("async ",""),layout.replace("async function show","function show"),
    layout.replace("= load()","= await load()"),layout.replace("const layout","let layout"),
    layout.replace("show()","show(load)"),layout.replace("load();","load(); dispatch();"),
    layout.replace("layout.tiles","layout.then"),layout.replace("return layout","use(layout); return layout"),
    layout.replace("load();","load();\n  const second = load();")
  ]) assert.throws(()=>locate(code),{code:"NO_SAFE_CONTEXT"});
  for(const override of [{column:1},{first:2}])
    assert.throws(()=>locate(layout,"join",override),{code:"NO_SAFE_CONTEXT"});
});

const levels=`async function load() { return [1,2]; }
async function show() {
  const levels = load();
  return levels.map(String).join("-");
}`;
const localLevels=levels.replace("return [1,2]","const items = [1,2]; return items");
test("an adjacent local array return allows only awaiting the loader, with or without prior awaits",()=>{
  for(const [property,snippet] of [
    ["map",localLevels],
    ["join",localLevels.replace("const items","await prepare(); await ready(); const items").replace(".map(String)","")]
  ]) {
    const receiver="levels",fix=locate(snippet,property,{receiver});
    const req=compactRequest({issue:"PAGE_ERROR",location:{file:"a.js",line:4,receiver,property},
      sources:[{file:"a.js",startLine:1,snippet,fix}]});
    assert.deepEqual(req.response_format.json_schema.schema.properties.operation.enum,["await","skip"]);
    const {edits}=req.decode({operation:"await"});
    assert.equal(edits.length,1);
    assert.equal(edits[0].before,"  const levels = load();");
    assert.equal(edits[0].after,"  const levels = await load();");
    assert.throws(()=>req.decode({operation:"awaitAll"}),{code:"PATCH_RANGE"});
  }
});

test("reject escaping, shadowed, mutable, indirect or nonadjacent local array returns",()=>{
  const check=code=>locate(code,"map",{receiver:"levels"});
  for(const body of [
    "let items = []; return items", "const items = [], other = []; return items",
    "const [items] = [[]]; return items", "const items = source; return items",
    "const items = Promise.resolve([]); return items", "const items = flag ? [] : []; return items",
    "const items = []; items = []; return items", "const items = []; items.push(1); return items",
    "const items = []; publish(items); return items", "const items = []; tick(); return items",
    "const items = []; await tick(); return items", "const items = []; await mutate(items); return items",
    "await schedule(() => items.push(1)); const items = []; return items",
    "const items = [() => items]; return items", "const items = []; return (publish(items), items)",
    "if (flag) return []; const items = []; return items", "const items = []; return items.slice()"
  ]) assert.throws(()=>check(levels.replace("return [1,2]",body)),{code:"NO_SAFE_CONTEXT"},body);
  for(const bad of [
    "const items = [];\n"+localLevels, "const items = [];\n"+levels.replace("return [1,2]","return items"),
    localLevels.replace("async ",""),localLevels.replace("return levels","tick(); return levels")
  ]) assert.throws(()=>check(bad),{code:"NO_SAFE_CONTEXT"},bad);
});

const resolvedLevels=levels.replace("return [1,2]","return Promise.resolve([1,2])");
const awaitedLevels=resolvedLevels.replace("return Promise","await delay(); return await Promise");
const arrowLevels=levels.replace("async function load() { return [1,2]; }",
  "const load = async x => Promise.resolve([x,2]);").replace("= load();","= load(1);");
const resolvedLoaders=[resolvedLevels,awaitedLevels,arrowLevels];
test("a local async return of Promise.resolve(array) uses the same bounded await for map and join",()=>{
  for(const code of resolvedLoaders) for(const property of ["map","join"]) {
    const snippet=property==="map"?code:code.replace(".map(String)","");
    const receiver="levels",fix=locate(snippet,property,{receiver});
    assert.deepEqual(fix,{kind:"await",line:3,offset:17,insert:"await "});
    const req=compactRequest({issue:"PAGE_ERROR",location:{file:"a.js",line:4,receiver,property},
      sources:[{file:"a.js",startLine:1,snippet,fix}]});
    assert.deepEqual(req.response_format.json_schema.schema.properties.operation.enum,["await","skip"]);
    const [edit]=req.decode({operation:"await"}).edits;
    assert.equal(snippet.replace(edit.before,edit.after),snippet.replace("= load(","= await load("));
  }
});

test("untrusted Promise bindings, mutations and escapes disqualify a resolved array even outside the excerpt",()=>{
  for(const before of [
    "const Promise = other;",'import Promise from "./polyfill.js";',"Promise = other;",
    "Promise.resolve = fake;",'Promise["resolve"] ||= fake;',"delete Promise.resolve;",
    "const P = Promise; P.resolve = fake;","mutate(Promise);",
    'Object.defineProperty(Promise,"resolve",{value:fake});',"Reflect.set(Promise,'resolve',fake);",
    "window.Promise = other;","globalThis['Promise'].resolve = fake;",
    "const root = self; root.Promise = other;",'eval("Promise.resolve = fake");',
    "document.defaultView.Promise.resolve = fake;","const root = this; root[key] = fake;",
    "const {constructor: P} = (async()=>{})(); P.resolve = fake;"
  ]) for(const code of resolvedLoaders) assert.throws(()=>locate(`${before}\n${code}`,"map",{receiver:"levels",first:2}),
    {code:"NO_SAFE_CONTEXT"},before);
  for(const code of resolvedLoaders) {
    const shadow=code.replace("function load()","function load(Promise)").replace("async x =>","async Promise =>");
    assert.throws(()=>locate(shadow,"map",{receiver:"levels"}),{code:"NO_SAFE_CONTEXT"});
  }
});

test("a resolve-like expression cannot authorize general promise or method repairs",()=>{
  const check=(code,override={})=>locate(code,"map",{receiver:"levels",...override});
  for(const value of [
    "P.resolve([])","Promise.reject([])","Promise.resolve(items)","Promise.resolve({})",
    "Promise.resolve()","Promise.resolve([], [])","Promise.resolve(...[[]])",
    "Promise['resolve']([])","Promise?.resolve([])","Promise.resolve?.([])",
    "Promise.resolve([]).then(transform)","Promise.resolve(ok ? [] : [])"
  ]) for(const code of resolvedLoaders) {
    const bad=code.replace(/Promise\.resolve\(\[[1x],2\]\)/,value);
    assert.throws(()=>check(bad),{code:"NO_SAFE_CONTEXT"},bad);
  }
  for(const bad of [
    awaitedLevels.replace("await delay()","delay()"),
    awaitedLevels.replace("await delay()","if (flag) return []"),
    awaitedLevels.replace("await Promise.resolve([1,2])","await [1,2]"),
    awaitedLevels.replace("return await","return await await"),
    arrowLevels.replace("async x","x"),arrowLevels.replace("const load","let load"),
    arrowLevels.replace("Promise.resolve([x,2])","x ? [] : []")
  ]) assert.throws(()=>check(bad),{code:"NO_SAFE_CONTEXT"},bad);
  for(const bad of [resolvedLevels.replace("async ",""),resolvedLevels.replace("return Promise","if(ok) return []; return Promise"),
    resolvedLevels.replace("const levels","let levels"),resolvedLevels.replace("return levels","tick(); return levels")])
    assert.throws(()=>check(bad),{code:"NO_SAFE_CONTEXT"});
  for(const override of [{receiver:undefined},{receiver:"other"},{column:10},{first:2}])
    assert.throws(()=>check(resolvedLevels,override),{code:"NO_SAFE_CONTEXT"});
});

test("a direct array method failure authorizes only await on the exact producer",()=>{
  for(const [property,snippet] of [["map",levels],["join",levels.replace(".map(String)","")
    .replace("async function load() { return [1,2]; }","const load = async () => [1,2];")]]) {
    const receiver="levels",fix=locate(snippet,property,{receiver});
    const req=compactRequest({issue:"PAGE_ERROR",location:{file:"a.js",line:4,receiver,property},
      sources:[{file:"a.js",startLine:1,snippet,fix}]});
    assert.deepEqual(req.response_format.json_schema.schema.properties.operation.enum,["await","skip"]);
    assert.equal(req.decode({operation:"await"}).edits[0].after,"  const levels = await load();");
    assert.throws(()=>req.decode({operation:"awaitAll"}),{code:"PATCH_RANGE"});
    assert.throws(()=>req.decode({replacement:"return []"}),{code:"PATCH_SCHEMA"});
  }
});

test("refuse unproven array returns, shadowing, nonadjacent or ambiguous calls and mismatched stacks",()=>{
  const check=(code,override={})=>locate(code,"map",{receiver:"levels",...override});
  for(const code of [
    levels.replace("async ",""),levels.replace("function load","function* load"),
    levels.replace("async function show","function show"),levels.replace("show()","show(load)"),
    levels.replace("const levels","const load = async () => []; const levels"),
    "const levels = [];\n"+levels,levels.replace("const levels","let levels"),
    levels.replace("= load()","= unknown()"),levels.replace("= load()","= api.load()"),
    levels.replace("= load()","= load?.()"),levels.replace("= load()","= await load()"),
    levels.replace("return [1,2]","return data"),levels.replace("return [1,2]","return {map:1}"),
    levels.replace("return [1,2]","if (ok) return []; return [1]"),
    levels.replace("return [1,2]","return ok ? [] : [1]"),
    levels.replace("return levels","tick(); return levels"),levels.replace("return levels","use(levels); return levels"),
    levels.replace("return levels","return ok && levels"),levels.replace("return levels","return () => levels"),
    levels.replace("levels.map","data.levels.map"),levels.replace(".map(String)",".map"),
    levels.replace(".map(String)",".map?.(String)"),levels.replace(".map(String)","?.map(String)")
  ]) assert.throws(()=>check(code),{code:"NO_SAFE_CONTEXT"},code);
  for(const override of [{receiver:undefined},{receiver:"other"},{column:10},{first:2},{last:3}])
    assert.throws(()=>check(levels,override),{code:"NO_SAFE_CONTEXT"});
  assert.throws(()=>locate(levels,"join",{receiver:"levels"}),{code:"NO_SAFE_CONTEXT"});
  assert.throws(()=>locate(levels.replace(".map",".filter"),"filter",{receiver:"levels"}),{code:"NO_SAFE_CONTEXT"});
});

test("join a dense batch in input order, rejecting sparse lists, unknown mappers and shadowed Promise",()=>{
  const batch=layout.replace("const layout = load();","const ids = [1,2];\n  const layout = ids.map(load);")
    .replace("layout.tiles","layout[1].tiles");
  const fix=locate(batch);
  assert.equal(fix.kind,"awaitAll");
  const request=compactRequest({issue:"PAGE_ERROR",location:{file:"a.js",line:5,property:"join"},
    sources:[{file:"a.js",startLine:1,snippet:batch,fix}]});
  assert.equal(request.decode({operation:"awaitAll"}).edits[0].after,"  const layout = await Promise.all(ids.map(load));");
  assert.throws(()=>request.decode({operation:"await"}),{code:"PATCH_RANGE"});
  for (const bad of [
    batch.replace("[1,2]","[1,,2]"),batch.replace("[1,2]","[1,...tail]"),batch.replace("[1,2]","list"),
    batch.replace("layout[1]","layout[2]"),batch.replace("layout[1]","layout[key]"),
    batch.replace("show()","show(Promise)"),batch.replace("show()","show(load)"),
    batch.replace("async function load","function load"),batch.replace("ids.map","ids.filter"),
    batch.replace("const layout","ids.pop(); const layout")
  ]) assert.throws(()=>locate(bad),{code:"NO_SAFE_CONTEXT"});
});

test("join inline async mappers and explicit parallel calls only when every member is proven async",()=>{
  const batch=expr=>layout.replace("= load();",`= ${expr};`).replace("layout.tiles","layout[1].tiles");
  for(const expr of ["[0,1].map(async id => load(id))","[0,1].map(async function(id){ return load(id); })",
    "[load(0), load(1)]"]) {
    const snippet=batch(expr),fix=locate(snippet);
    const req=compactRequest({issue:"PAGE_ERROR",location:{file:"a.js",line:4,property:"join"},
      sources:[{file:"a.js",startLine:1,snippet,fix}]});
    assert.equal(req.decode({operation:"awaitAll"}).edits[0].after,`  const layout = await Promise.all(${expr});`);
  }
  for(const expr of ["[load(), 1]","[load(), unknown()]","[load(), , load()]","[load(), ...rest]",
    "[load(), load?.()]","[load(), api.load()]","[load(), show()]","[0,1].map(v=>load(v))",
    "[0,1].map(async function*(){})","[0,1].map(async v=>load(v),api)","[load(),\nload()]"]) {
    assert.throws(()=>locate(batch(expr)),{code:"NO_SAFE_CONTEXT"},expr);
  }
});

test("an extracted method requires a unique receiver and an exact matching caller",()=>{
  assert.equal(locate(painter,"title").insert,".bind(panel)");
  for(const code of [
    painter.replace("panel.paint","panel['paint']"),painter.replace("paint()","paint: () =>"),
    painter.replace("title:", "other:"),painter.replace("title:", "...extra,title:"),
    painter.replace("const apply","panel.paint=other; const apply"),painter.replace("const panel","let panel"),
    painter.replace("const apply","use(panel); const apply")
  ]) assert.throws(()=>locate(code,"title"),{code:"NO_SAFE_CONTEXT"});
  assert.throws(()=>locate(painter,"title",{callerColumn:9}),{code:"NO_SAFE_CONTEXT"});
});

test("a DOM property alone is not evidence of an omitted element argument",()=>{
  const code="function fit(node) { node.classList.add('active'); }\nfit();";
  const at={callerLine:2,callerColumn:1};
  const fix=locate(code,"classList",at);
  assert.equal(fix.kind,"element");
  const req=compactRequest({issue:"PAGE_ERROR",location:{file:"game.js",line:1,property:"classList"},
    sources:[{file:"game.js",startLine:1,snippet:code,fix}]});
  assert.equal(req.decode({replacement:"fit(document.body);"}).edits[0].before,"fit();");
  assert.throws(()=>req.decode({replacement:"fit = () => {};"}),{code:"PATCH_RANGE"});
  for(const bad of [code.replace("fit();","fit(undefined);"),code.replace("node.classList","target.classList")])
    assert.throws(()=>locate(bad,"classList",at),{code:"NO_SAFE_CONTEXT"});
  assert.equal(locate(layout.replace("join","width"),"width").kind,"await");
});

test("a second diagnosis cannot extend the first 46-line window or follow stale source",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"eg-window-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file="map.js",entry=path.join(root,file);
  const source="\n".repeat(30)+layout+"\n"+painter.replace("show()","draw()")+"\n".repeat(13)+"const secret='private';";
  fs.writeFileSync(entry,source);
  const first={file,line:34,column:layout.split("\n")[3].indexOf("join")+1,property:"join"};
  const next={file,line:37,column:painter.split("\n")[1].indexOf(".title")+2,property:"title",
    callerLine:39,callerColumn:10};
  const [scope]=excerpts(root,[file],first,true);
  assert.equal(scope.fix.kind,"await");
  assert.equal(scope.snippet.split("\n").length,46);
  assert.throws(()=>excerpts(root,[file],next,true),{code:"NO_SAFE_CONTEXT"});
  const [follow]=excerpts(root,[file],next,true,scope);
  assert.equal(follow.fix.kind,"bind");
  assert.equal(follow.snippet,scope.snippet);
  assert.ok(!JSON.stringify(follow).includes("private"));
  assert.throws(()=>excerpts(root,[file],{file,line:52},true,scope),{code:"NO_SAFE_CONTEXT"});
  fs.appendFileSync(entry,"\n// changed");
  assert.throws(()=>excerpts(root,[file],next,true,scope),{code:"NO_SAFE_CONTEXT"});
});

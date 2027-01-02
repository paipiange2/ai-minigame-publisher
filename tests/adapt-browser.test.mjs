import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { checkAssets, openBrowser, replay } from "../.agents/skills/easygame/scripts/adapt/validate.mjs";
import { read, record } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const fixture = fileURLToPath(new URL("./fixtures/portable/", import.meta.url));
const relay = fileURLToPath(new URL("./fixtures/replay-h5/", import.meta.url));
const demo = fileURLToPath(new URL("../examples/demo-h5/", import.meta.url));
const four = ["itch-io","taptap-play","bilibili-toy","youtube-playables"];

const browser = await openBrowser();
test.after(async () => browser?.close());
const browserTest = (name, run) => test(name, async t => {
  if (browser) return run(t);
  assert.notEqual(process.env.EASYGAME_REQUIRE_BROWSER, "1", "Install playwright-core and Chromium");
  t.skip("Optional playwright-core or Chromium missing");
});

function setup(t, input = fixture) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adapt-browser-"));
  const previous = process.env.EASYGAME_ADAPT_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.EASYGAME_ADAPT_HOME;
    else process.env.EASYGAME_ADAPT_HOME = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const project = path.join(tmp, "game");
  fs.cpSync(input, project, { recursive: true });
  process.env.EASYGAME_ADAPT_HOME = path.join(tmp, "store");
  return { tmp, project, evidence:path.join(tmp,"evidence") };
}

function evidenceFor(job, target) {
  const dir = path.join(record("jobs",job.jobId),"targets",target.platformId,"evidence");
  const trace = read(path.join(dir,"replay.json"));
  assert.equal(trace.status,"passed");
  assert.equal(trace.payloadTreeSha256,target.payloadTreeSha256);
  assert.ok(trace.steps.every(s=>s.status === "passed" && s.actual === s.text));
  for (const file of ["start.png","compact.png"]) assert.ok(fs.statSync(path.join(dir,file)).size);
  return trace;
}

browserTest("CrazyGames SDK: lifecycle follows real clicks, offline fallback works and missing pause is rejected",async t=>{
  const {project}=setup(t);
  const states=["start","pause","resume","end"];
  const html=`<!doctype html><title>Trail</title><button>ready</button><script>
    const moves=["start","pause","resume","end"];
    const button=document.querySelector("button");
    button.onclick=()=>{
      const state=moves.shift();button.textContent=state;
      document.dispatchEvent(new Event("easygame:"+state));
    };
    document.dispatchEvent(new Event("easygame:ready"));
    </script>`;
  const entry=path.join(project,"index.html");
  fs.writeFileSync(entry,html);
  const cfg={platforms:{crazygames:{mode:"sdk"}},adapt:{replay:states.map(state=>({
    click:"button",expect:"button",text:state,lifecycle:state}))}};
  fs.writeFileSync(path.join(project,"publish.config.json"),JSON.stringify(cfg));
  const job=await build(project,["crazygames"]);
  const target=job.targets[0];
  assert.equal(target.outcome,"candidate",JSON.stringify(job));
  const trace=evidenceFor(job,target);
  assert.equal(trace.environment,"mock-sdk");
  assert.deepEqual(trace.events.filter(e=>e.startsWith("cg:")),["cg:init","cg:loadingStart","cg:loadingStop",
    "cg:gameplayStart","cg:gameplayStop","cg:gameplayStart","cg:gameplayStop"]);
  const offline=read(path.join(record("jobs",job.jobId),"targets","crazygames","evidence","sdk-offline","replay.json"));
  assert.equal(offline.status,"passed");
  assert.ok(offline.resources.some(r=>r.status==="simulated_failure"));
  fs.writeFileSync(entry,html.replace('document.dispatchEvent(new Event("easygame:"+state))','if(state!=="pause") document.dispatchEvent(new Event("easygame:"+state))'));
  const failed=await build(project,["crazygames"]);
  assert.equal(failed.targets[0].code,"SDK_LIFECYCLE_MISMATCH");
  assert.equal(failed.targets[0].location.step,2);
  assert.ok(!failed.releaseId);
  delete cfg.adapt.replay[1].lifecycle;
  fs.writeFileSync(path.join(project,"publish.config.json"),JSON.stringify(cfg));
  const blocked=await build(project,["crazygames"]);
  assert.equal(blocked.targets[0].code,"LIFECYCLE_REQUIRED");
});

browserTest("Chromium scores and restarts from the sealed package; SDK checks stay local", async t => {
  const { tmp, project } = setup(t);
  // The planner detects a ready hook in HTML. Dispatch only after module initialization.
  const entry = path.join(project, "index.html");
  const html = fs.readFileSync(entry, "utf8");
  fs.writeFileSync(entry, html.replace("</body>", `<script type="module">
    import "./src/main.js";
    document.dispatchEvent(new Event("easygame:ready"));
  </script></body>`));
  const job = await build(project, ["itch-io", "youtube-playables", "telegram-miniapp"]);
  assert.equal(job.status, "partial", job.error || JSON.stringify(job.targets));
  assert.equal(job.baseline.status, "passed");
  const [itch, youtube, telegram] = job.targets;
  assert.equal(itch.checks?.browser.embedded,true,itch.reason);
  assert.equal(itch.outcome, "verified", itch.reason);
  for (const target of [youtube, telegram]) {
    assert.equal(target.outcome, "candidate", target.reason);
    assert.equal(target.checks.official, "not_run");
    assert.equal(target.checks.browser.status, "passed");
  }
  assert.deepEqual(youtube.checks.browser.events, ["ready", "frame", "interactive"]);
  assert.equal(telegram.checks.browser.events.filter(e => e === "telegram").length, 1);
  assert.equal(evidenceFor(job,youtube).environment,"mock-sdk");

  const payload = path.join(job.releaseDir, "itch-io", "payload");
  const result = await replay(browser, payload, { adapt: { replay: [
    { click: "#star", expect: "#score", text: "1" },
    { click: "#star", expect: "#score", text: "2" },
    { click: "#restart", expect: "#score", text: "0" }
  ] } }, path.join(tmp, "replay"));
  assert.equal(result.status, "passed");
  assert.equal(result.title, "点亮星星");
  assert.equal(result.interaction, "完成 3 步点击与断言");
});

browserTest("trusted swipe uses touch coordinates and ends contact inside a scaled iframe",async t=>{
  const {project,evidence}=setup(t);
  fs.writeFileSync(path.join(project,"index.html"),`<!doctype html><title>滑动</title>
    <style>canvas{display:block;margin:72px auto 0;width:190px;height:96px;touch-action:none;background:#167}</style>
    <canvas width="760" height="384"></canvas><output>0</output><span></span><script>
    const c=document.querySelector("canvas"),o=document.querySelector("output");
    const orientation=()=>document.querySelector("span").textContent=innerWidth>innerHeight?"wide":"tall";
    window.addEventListener("resize",orientation);orientation();
    let contact, moved=false;
    c.onpointerdown=e=>{ if(e.pointerType==='touch' && e.isTrusted && e.offsetX<50) contact=e.pointerId };
    c.onpointermove=e=>{ if(e.isTrusted && e.pointerId===contact && e.offsetX>135) moved=true };
    c.onpointerup=e=>{ if(e.isTrusted && moved && e.pointerId===contact) o.value=+o.value+1; moved=false;contact=null };
    </script>`);
  const step={swipe:"canvas",position:{x:.15,y:.5},to:{x:.85,y:.5},expect:"output",text:"1",requireChange:true};
  const run=replaySteps=>replay(browser,project,{adapt:{replay:replaySteps}},evidence,"itch-io");
  const rotate={resize:{width:844,height:390},expect:"span",text:"wide"};
  const result=await run([{expect:"span",text:"tall"},step,rotate,{...step,text:"2"},
    {resize:{width:360,height:780},expect:"span",text:"tall"},{...step,text:"3"}]);
  assert.equal(result.status,"passed");
  await assert.rejects(run([rotate]),{code:"REPLAY_NO_EFFECT"});
  await assert.rejects(run([{...rotate,resize:{width:9000,height:512}}]),{code:"INVALID_REPLAY"});
  for(const to of [undefined,{x:1,y:0},step.position])
    await assert.rejects(run([{...step,to}]),{code:"INVALID_REPLAY"});
});

browserTest("unmarked H5: six targets, trusted tap/drag/key, relative assets and timer from unpacked packages", async t => {
  const { project } = setup(t,relay);
  const job = await build(project,[...four,"crazygames","telegram-miniapp"]);
  assert.equal(job.status,"partial",job.error || JSON.stringify(job.targets));
  assert.equal(job.baseline.status,"passed");
  assert.equal(job.targets.length,6);
  for (const target of job.targets) {
    if (target.platformId === "youtube-playables") {
      assert.equal(target.outcome,"blocked");
      assert.equal(target.code,"READY_HOOK_MISSING");
      continue;
    }
    assert.equal(target.outcome,four.includes(target.platformId) ? "verified" : "candidate",target.reason);
    const trace = evidenceFor(job,target);
    assert.deepEqual(trace.steps.map(s=>s.actual),["3","1","2","3","0","0","3","2"]);
    const served = trace.resources.filter(r=>r.status==="served").map(r=>r.file);
    assert.deepEqual([...new Set(served)].sort(),
      ["assets/star.png","audio/hit.ogg","css/ui.css","index.html","src/main.js","src/rules.js"]);
    if (target.platformId === "telegram-miniapp") assert.deepEqual(trace.events,["telegram"]);
  }
});

browserTest("23 second demo: miss, score, settlement, locked score, consecutive restarts across four packages", async t => {
  const { project } = setup(t,demo);
  const entry = path.join(project,"index.html");
  fs.writeFileSync(entry,fs.readFileSync(entry,"utf8").replace(/"roundSeconds":\d+/, '"roundSeconds":23'));
  const job = await build(project,four);
  assert.equal(job.baseline?.interaction,"命中、计分、重开 23 秒",job.error);
  assert.equal(job.targets.length,4);
  for (const target of job.targets) {
    assert.equal(target.checks?.browser?.status,"passed",target.reason);
    const trace = evidenceFor(job,target);
    assert.deepEqual(trace.steps.map(s=>s.actual),["0","23","0","1","0","1","0","23","0","23","22"]);
    if (target.platformId === "youtube-playables") {
      assert.deepEqual(trace.events,["ready","frame","interactive"]);
      assert.equal(target.checks.official,"not_run");
      const offline = read(path.join(record("jobs",job.jobId),"targets",target.platformId,"evidence","sdk-offline","replay.json"));
      assert.equal(offline.status,"passed");
      assert.equal(offline.payloadTreeSha256,trace.payloadTreeSha256);
      assert.ok(offline.resources.some(r=>r.status === "simulated_failure"));
      assert.deepEqual(offline.events,["ready"]);
      assert.deepEqual(offline.steps.map(s=>s.actual),trace.steps.map(s=>s.actual));
    }
  }
});

browserTest("TapTap landscape is replayed horizontally; YouTube sees a ready hook in a standalone script", async t=>{
  const {project}=setup(t);
  const file=path.join(project,"publish.config.json");
  const config={...read(file),platforms:{"taptap-play":{screenOrientation:0}}};
  fs.writeFileSync(file,JSON.stringify(config));
  fs.appendFileSync(path.join(project,"src/main.js"),`\ndocument.dispatchEvent(new Event("easygame:ready"));\n`);
  const job=await build(project,["taptap-play","youtube-playables"]);
  const [tap,yt]=job.targets;
  assert.equal(tap.outcome,"verified",tap.reason);
  assert.deepEqual(tap.checks.browser.viewport,{width:844,height:390});
  assert.deepEqual(yt.checks?.browser.events,["ready","frame","interactive"],yt.reason);
});

test("static diagnostic locates the referring stylesheet and exact line", t => {
  const { project } = setup(t,relay);
  fs.unlinkSync(path.join(project,"assets/star.png"));
  assert.throws(()=>checkAssets(project), {
    code:"MISSING_RESOURCE", location:{ file:"css/ui.css", line:5, ref:"../assets/star.png" }
  });
});

async function failure(paths, code, config = {}, platform = "source") {
  const { project, evidence } = paths;
  await assert.rejects(replay(browser,project,config,evidence,platform), err => {
    assert.equal(err.code,code,err.message);
    assert.equal(err.platformId,platform);
    assert.equal(err.phase,"validating");
    const trace = read(path.join(evidence,"replay.json"));
    assert.equal(trace.status,"failed");
    assert.deepEqual(trace.error,{ code, location:err.location, message:err.message });
    return true;
  });
  if (code !== "INVALID_REPLAY") assert.ok(fs.statSync(path.join(evidence,"failed.png")).size);
  return read(path.join(evidence,"replay.json"));
}

const saveGame = `<!doctype html><button>save</button><output>0</output><span></span><script>
  const boot = Number(sessionStorage.boot || 0) + 1;
  sessionStorage.boot = boot;
  document.title = document.querySelector("span").textContent = "boot " + boot;
  const score = document.querySelector("output");
  score.value = localStorage.score || "0";
  document.querySelector("button").onclick = () => {
    localStorage.score = score.value = Number(score.value) + 1;
  };
  document.dispatchEvent(new Event("easygame:ready"));
</script>`;
const save = { click:"button", expect:"output", text:"1", requireChange:true };
const restore = { reload:true, expect:"output", text:"1", stableMs:60 };
const saves = [save,restore,{expect:"span",text:"boot 2"},{...save,text:"2"},{...restore,text:"2"}];

function checkLoads(dir, embedded) {
  const trace = read(path.join(dir,"replay.json"));
  assert.equal(trace.status,"passed");
  assert.equal(trace.embedded,embedded);
  assert.deepEqual(trace.steps.map(s=>[s.before,s.actual]),[["0","1"],["1","1"],["boot 2","boot 2"],["1","2"],["2","2"]]);
  assert.deepEqual(trace.loads.map(l=>[l.step,l.navigationType,l.screenshot]),
    [[0,"navigate","start.png"],[2,"reload","reload-2.png"],[5,"reload","reload-5.png"]]);
  assert.deepEqual(trace.steps.filter(s=>s.reload).map(s=>s.matched),["1","2"]);
  let next = 0;
  const identities = new Set();
  for (const load of trace.loads) {
    assert.ok(load.timeOrigin > 0 && load.gameTimeOrigin > 0);
    assert.equal(load.documentId!==load.gameDocumentId,embedded);
    for(const id of embedded?[load.documentId,load.gameDocumentId]:[load.documentId]) {
      assert.match(id,/^[a-f0-9]{32}$/);
      assert.ok(!identities.has(id));
      identities.add(id);
    }
    assert.ok(fs.statSync(path.join(dir,load.screenshot)).size);
    assert.equal(load.resourceStart,next);
    next = load.resourceEnd;
    const resources = trace.resources.slice(load.resourceStart,next);
    assert.equal(resources.filter(r=>r.file==="index.html" && r.status==="served").length,1);
  }
  assert.equal(next,trace.resources.length);
  assert.deepEqual(trace.loads.flatMap(l=>l.events),trace.events);
  return trace;
}

browserTest("reload preserves local and session storage and rebinds the game after each host reload",async t=>{
  const {project,evidence} = setup(t);
  fs.writeFileSync(path.join(project,"index.html"),saveGame);
  const result = await replay(browser,project,{adapt:{replay:saves}},evidence,"itch-io");
  assert.equal(result.title,"boot 3");
  checkLoads(evidence,true);
});

browserTest("seed restores legacy localStorage and IndexedDB before boot and records read-back snapshots", async t => {
  const { project, evidence } = setup(t);
  fs.writeFileSync(path.join(project, "index.html"), `<!doctype html><output id="out"></output><output id="idb"></output><button>save</button><script>
    const saved = localStorage.getItem("saved");
    document.querySelector("#out").textContent = saved ? "new:" + saved : "legacy:" + localStorage.getItem("legacy");
    const open = indexedDB.open("legacy-db", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("bag");
    open.onsuccess = () => {
      const get = open.result.transaction("bag").objectStore("bag").get("pearls");
      get.onsuccess = () => {
        document.querySelector("#idb").textContent = String(get.result);
        document.dispatchEvent(new Event("easygame:ready"));
      };
    };
    document.querySelector("button").onclick = () => {
      const value = Number(localStorage.getItem("saved") || 0) + 1;
      localStorage.setItem("saved", String(value));
      document.querySelector("#out").textContent = "new:" + value;
    };
  </script>`);
  const seed = { localStorage:{ legacy:"v1" },
    indexedDB:{ "legacy-db":{ version:1, stores:{ bag:[{ key:"pearls", value:3 }] } } } };
  const steps = [
    { expect:"#out", text:"legacy:v1" },
    { expect:"#idb", text:"3" },
    { click:"button", expect:"#out", text:"new:1", requireChange:true },
    { reload:true, expect:"#out", text:"new:1" },
    { expect:"#idb", text:"3" }
  ];
  const result = await replay(browser, project, { adapt:{ seed, replay:steps } }, evidence, "itch-io");
  assert.equal(result.status, "passed");
  const trace = read(path.join(evidence, "replay.json"));
  assert.deepEqual(trace.seed, seed);
  assert.deepEqual(trace.loads.map(l => l.step), [0, 4]);
  const state = { localStorage:{ legacy:"v1", saved:"1" }, sessionStorage:{}, indexedDBVersions:{"legacy-db":1},
    indexedDB:{ "legacy-db":{ bag:[{ key:"pearls", value:3 }] } } };
  assert.deepEqual(trace.loads[0].storage, state);
  assert.deepEqual(trace.loads[1].storage, state);
  assert.deepEqual(trace.storage, state);
});

browserTest("IndexedDB upgrade rollback, retry and recovery preserve the old slot across tabs", async t => {
  const {project,evidence}=setup(t,fileURLToPath(new URL("./fixtures/idb-upgrade/",import.meta.url)));
  const legacy=[{key:"slot",value:{meters:24,bag:["pearl","coral"]}}];
  const seed={indexedDB:{voyage:{version:1,stores:{legacy}}}};
  const check=(text,action={})=>({expect:"output",text,...action});
  const click=(click,text)=>check(text,{click,requireChange:true});
  const steps=[
    check("v1:24/2"),click("#abort","AbortError"),check("v1:24/2",{reopen:true}),
    click("#upgrade","升级完成"),check("v2:24/2",{reload:true}),
    click("#break","已写入坏档"),check("损坏",{reopen:true}),check("损坏",{reload:true}),
    click("#restore","已恢复"),check("v2:24/2",{reopen:true})
  ];
  const result=await replay(browser,project,{adapt:{seed,replay:steps}},evidence,"itch-io");
  assert.equal(result.status,"passed");
  const trace=read(path.join(evidence,"replay.json"));
  const slot={key:"slot",value:{depth:24,shells:2}};
  const broken={key:"slot",value:{depth:null}};
  const restored={legacy,current:[{...broken,key:"damaged"},slot]};
  assert.deepEqual(trace.loads.map(l=>l.tab),[1,2,2,3,3,4]);
  assert.deepEqual(trace.loads.map(l=>l.storage.indexedDB.voyage),[
    {legacy},{legacy,current:[slot]},{legacy,current:[broken]},{legacy,current:[broken]},restored,restored
  ]);
  assert.deepEqual(trace.loads.map(l=>l.storage.indexedDBVersions.voyage),[1,2,2,2,2,2]);
  assert.deepEqual(trace.storage,{localStorage:{},sessionStorage:{},indexedDBVersions:{voyage:2},indexedDB:{voyage:restored}});
});

browserTest("snapshotting never recreates a deleted database or reports a replacement as the seeded version", async t => {
  const {project,evidence}=setup(t);
  const seed={indexedDB:{voyage:{version:1,stores:{legacy:[{key:"slot",value:24}]}}}};
  for(const replace of [false,true]) {
    // Force the race after databases() has captured its list, before open().
    fs.writeFileSync(path.join(project,"index.html"),`<!doctype html><title>Log</title>
      <button onclick="this.textContent='done'">start</button><script>
      const list=indexedDB.databases.bind(indexedDB);
      indexedDB.databases=async ()=>{
        const stale=await list();
        await new Promise((resolve,reject)=>{
          const change=${replace?'indexedDB.open("voyage",2)':'indexedDB.deleteDatabase("voyage")'};
          change.onsuccess=()=>{change.result?.close();resolve();};
          change.onerror=()=>reject(change.error);
        });
        return stale;
      };
      document.dispatchEvent(new Event("easygame:ready"));
      </script>`);
    const dir=path.join(evidence,String(replace));
    const steps=[{click:"button",expect:"button",text:"done",requireChange:true}];
    const config={adapt:{seed,replay:steps}};
    await assert.rejects(replay(browser,project,config,dir,"itch-io"),err=>err.code==="STORAGE_SNAPSHOT_FAILED");
    const trace=read(path.join(dir,"replay.json"));
    assert.equal(trace.status,"failed");
    assert.equal(trace.error.code,"STORAGE_SNAPSHOT_FAILED");
    assert.equal(trace.steps[0].status,"passed");
    assert.equal(trace.storage,undefined);
    assert.match(trace.storageError,replace?/version changed/:/abort/i);
    // A failed final snapshot without navigation replay must block sealing.
    fs.writeFileSync(path.join(project,"publish.config.json"),JSON.stringify(config));
    const job=await build(project,["itch-io"]);
    assert.equal(job.status,"failed");
    assert.equal(job.code,"STORAGE_SNAPSHOT_FAILED");
    assert.equal(job.releaseId,undefined);
    assert.equal(job.targets[0].outcome,"blocked");
  }
});

browserTest("a final snapshot failure keeps an earlier interaction error as primary", async t => {
  const {project,evidence}=setup(t);
  const seed={indexedDB:{voyage:{version:1,stores:{legacy:[{key:"slot",value:24}]}}}};
  fs.writeFileSync(path.join(project,"index.html"),`<!doctype html><title>Log</title>
    <button onclick="this.textContent='done'">start</button><script>
    const list=indexedDB.databases.bind(indexedDB);
    indexedDB.databases=async ()=>{
      const stale=await list();
      await new Promise((resolve,reject)=>{
        const change=indexedDB.deleteDatabase("voyage");
        change.onsuccess=()=>resolve();
        change.onerror=()=>reject(change.error);
      });
      return stale;
    };
    document.dispatchEvent(new Event("easygame:ready"));
    </script>`);
  const steps=[{click:"button",expect:"button",text:"wrong",requireChange:true}];
  await assert.rejects(replay(browser,project,{adapt:{seed,replay:steps}},evidence,"itch-io"),
    err=>err.code==="REPLAY_ASSERTION_FAILED");
  const trace=read(path.join(evidence,"replay.json"));
  assert.equal(trace.status,"failed");
  assert.equal(trace.error.code,"REPLAY_ASSERTION_FAILED");
  assert.equal(trace.storage,undefined);
  assert.match(trace.storageError,/abort/i);
});

browserTest("a failed pre-navigation snapshot cannot be retried away or seal a broken target",async t=>{
  const {project}=setup(t);
  fs.writeFileSync(path.join(project,"index.html"),`<!doctype html><title>Slot</title>
    <button onclick="localStorage.slot=this.textContent='saved'">start</button><script>
    const platform=document.querySelector("meta[name=easygame-target]")?.content;
    const restored=localStorage.slot==="saved";
    if(restored) document.querySelector("button").textContent="saved";
    const list=indexedDB.databases.bind(indexedDB);
    let calls=0;
    indexedDB.databases=async ()=>{
      if(++calls>1) throw new Error("duplicate snapshot");
      if(platform==="itch-io" && !restored) throw new Error("pre-navigation loss");
      if(platform==="youtube-playables" && !window.ytgame && restored) throw new Error("offline loss");
      return list();
    };
    document.dispatchEvent(new Event("easygame:ready"));
    </script>`);
  const seed={localStorage:{slot:"old"}};
  const steps=[{click:"button",expect:"button",text:"saved",requireChange:true},
    {reopen:true,expect:"button",text:"saved"}];
  fs.writeFileSync(path.join(project,"publish.config.json"),JSON.stringify({adapt:{seed,replay:steps}}));
  const job=await build(project,["itch-io","youtube-playables","taptap-play"],{mode:"off"});
  assert.equal(job.baseline.status,"passed");
  assert.equal(job.status,"partial");
  const [itch,youtube,tap]=job.targets;
  const evidence=(target,folder="")=>read(path.join(record("jobs",job.jobId),"targets",target.platformId,
    "evidence",folder,"replay.json"));
  for(const target of [itch,youtube]) {
    assert.equal(target.code,"STORAGE_SNAPSHOT_FAILED",target.reason);
    assert.equal(fs.existsSync(path.join(job.releaseDir,target.platformId)),false);
  }
  assert.equal(itch.location.step,2);
  const before=evidence(itch);
  assert.equal(before.loads.length,1);
  assert.equal(before.loads[0].storageError,before.storageError);
  assert.match(before.storageError,/pre-navigation loss/);
  assert.equal(before.storage,undefined);
  assert.deepEqual(before.steps.map(s=>s.status),["passed","failed"]);
  assert.equal(evidence(youtube).status,"passed");
  const offline=evidence(youtube,"sdk-offline");
  assert.equal(offline.loads.length,2);
  assert.match(offline.loads[1].storageError,/offline loss/);
  assert.equal(offline.storage,undefined);
  assert.deepEqual(offline.loads[0].storage.localStorage,{slot:"saved"});
  const success=evidence(tap);
  assert.deepEqual(success.storage,success.loads.at(-1).storage);
  assert.deepEqual(success.storage.localStorage,{slot:"saved"});
  assert.deepEqual(read(path.join(job.releaseDir,"release.json")).targets.map(t=>t.platformId),["taptap-play"]);
});

browserTest("a never-settled IndexedDB snapshot times out on the host before reload",async t=>{
  const {project,evidence}=setup(t);
  fs.writeFileSync(path.join(project,"index.html"),`<!doctype html><title>Pending</title>
    <button onclick="this.textContent='saved'">start</button>
    <script>indexedDB.databases=()=>new Promise(()=>{});</script>`);
  const config={adapt:{seed:{localStorage:{slot:"old"}},replay:[
    {click:"button",expect:"button",text:"saved"},{reload:true,expect:"button",text:"start"}]}};
  await assert.rejects(replay(browser,project,config,evidence,"itch-io"),
    {code:"STORAGE_SNAPSHOT_FAILED",message:/超时/});
  const trace=read(path.join(evidence,"replay.json"));
  assert.equal(trace.error.location.step,2);
  assert.equal(trace.loads.length,1);
  assert.match(trace.storageError,/超时/);
});

test("a required storage check cannot degrade to an untested candidate without Chromium",async()=>{
  const step={click:"button",expect:"button",text:"done"};
  for(const adapt of [{seed:{localStorage:{slot:"1"}},replay:[step]},
    {replay:[{...step,expectStorage:[{localStorage:"slot",value:"1"}]}]}])
    await assert.rejects(replay(null,fixture,{adapt}),{code:"STORAGE_SNAPSHOT_FAILED"});
});

browserTest("a save acknowledgement cannot hide missing progress; frozen checks outlive the project config",async t=>{
  const {project}=setup(t);
  fs.writeFileSync(path.join(project,"index.html"),`<!doctype html><title>Saved</title>
    <button>save</button><script>
    indexedDB.databases=()=>{throw new Error("unrelated DB locked")};
    document.querySelector("button").onclick=function(){
      this.textContent="done";
      localStorage.debug="unrelated";
      if(document.querySelector('meta[name=easygame-target]')?.content!=="itch-io") localStorage.slot="24";
    };
    document.dispatchEvent(new Event("easygame:ready"));
    </script>`);
  const expectStorage=[{localStorage:"slot",value:"24"},{localStorage:"stale",absent:true}];
  const steps=[{click:"button",expect:"button",text:"done",expectStorage}];
  const config=path.join(project,"publish.config.json");
  fs.writeFileSync(config,JSON.stringify({adapt:{replay:steps}}));
  const job=await build(project,["itch-io","taptap-play"],{mode:"off"});
  assert.equal(job.status,"partial");
  const [lost,kept]=job.targets;
  assert.equal(lost.code,"STORAGE_ASSERTION_FAILED",lost.reason);
  assert.equal(lost.location.path,"adapt.replay[0].expectStorage[0]");
  const trace=read(path.join(record("jobs",job.jobId),"targets","itch-io","evidence","replay.json"));
  assert.equal(trace.steps[0].actual,"done");
  assert.equal(trace.steps[0].status,"failed");
  assert.deepEqual(trace.steps[0].observedStorage[0],{localStorage:"slot",absent:true});
  assert.equal(kept.outcome,"verified");
  assert.ok(!fs.existsSync(path.join(job.releaseDir,"itch-io")));
  fs.writeFileSync(config,"{}");
  const verification=await verifyRelease(job.releaseId,["taptap-play"]);
  assert.equal(verification.replaySource,"release");
  assert.equal(verification.targets[0].outcome,"verified");
  const checked=read(path.join(verification.targets[0].evidence,"replay.json"));
  assert.deepEqual(checked.steps[0].observedStorage,expectStorage);
  assert.equal(checked.storage,undefined);
});

browserTest("typed storage checks distinguish absent records, absent stores and null",async t=>{
  const paths=setup(t);
  fs.writeFileSync(path.join(paths.project,"index.html"),
    `<!doctype html><title>Slots</title><button onclick="this.textContent='done'">save</button>`);
  const seed={indexedDB:{voyage:{version:2,stores:{bag:[{key:1,value:null},{key:"1",value:2}]}}}};
  const slot={database:"voyage",store:"bag",key:1};
  const step={click:"button",expect:"button",text:"done"};
  const cfg=expectStorage=>({adapt:{seed,replay:[{...step,expectStorage}]}});
  for(const invalid of [[],[{...slot,absent:true,value:null}],[{...slot,absent:false}],
    [{...slot,value:1},{...slot,value:2}],[{database:"voyage",version:0}],[{localStorage:"slot",value:24}]]){
    const trace=await failure(paths,"INVALID_REPLAY",cfg(invalid));
    assert.equal(trace.steps.length,0);
  }
  const matches=[{...slot,value:null},{...slot,key:"1",value:2},{...slot,key:2,absent:true}];
  await replay(browser,paths.project,cfg(matches),paths.evidence);
  for(const [expected,actual] of [
    [{...slot,absent:true},{...slot,value:null}],
    [{...slot,store:"gone",absent:true},{database:"voyage",store:"gone",missingStore:true}],
    [{database:"voyage",version:3},{database:"voyage",version:2}]
  ]) {
    const trace=await failure(paths,"STORAGE_ASSERTION_FAILED",cfg([expected]));
    assert.deepEqual(trace.steps[0].observedStorage,[actual]);
  }
});

browserTest("lossy IndexedDB snapshots fail closed without losing the replay evidence",async t=>{
  const paths=setup(t);
  fs.writeFileSync(path.join(paths.project,"index.html"),`<!doctype html><title>Archive</title>
    <button>save</button><script>
    document.querySelector("button").onclick=function(){
      const open=indexedDB.open("voyage",1);
      open.onupgradeneeded=()=>open.result.createObjectStore("bag");
      open.onsuccess=()=>{
        const tx=open.result.transaction("bag","readwrite");
        const bag=tx.objectStore("bag");
        const cycle={}; cycle.self=cycle;
        for(const [key,value] of Object.entries({cycle,large:12n,map:new Map([["depth",1]]),
          bad:{depth:NaN},valid:{depth:24}})) bag.put(value,key);
        tx.oncomplete=()=>{open.result.close();this.textContent="done"};
      };
    };
    </script>`);
  const cfg=(key,value)=>({adapt:{replay:[{click:"button",expect:"button",text:"done",
    expectStorage:[{database:"voyage",store:"bag",key,value}]}]}});
  await replay(browser,paths.project,cfg("valid",{depth:24}),paths.evidence);
  for(const [key,value] of [["map",{}],["bad",{depth:null}],["cycle",{}],["large",12]]) {
    const trace=await failure(paths,"STORAGE_SNAPSHOT_FAILED",cfg(key,value));
    assert.equal(trace.steps[0].actual,"done");
    assert.match(trace.storageError,/IndexedDB .*JSON/);
    assert.equal(trace.steps[0].observedStorage,undefined);
  }
  const seeded=cfg("valid",{depth:24});
  seeded.adapt.seed={localStorage:{old:"24"}};
  const trace=await failure(paths,"STORAGE_SNAPSHOT_FAILED",seeded);
  assert.equal(trace.steps[0].status,"passed");
  assert.equal(trace.storage,undefined);
});

browserTest("a full origin during seeding reports quota before boot, not a malformed save",async t=>{
  const {project,evidence}=setup(t);
  const fullBrowser={
    version:()=>browser.version(),
    async newContext(options) {
      const ctx=await browser.newContext(options);
      await ctx.addInitScript(()=>{
        if(location.pathname!=="/__easygame-seed") return;
        const chunk="x".repeat(64*1024);
        for(let i=0;i<256;i++) {
          try { localStorage.setItem(`filler-${i}`,chunk); }
          catch(error) {
            if(error.name!=="QuotaExceededError") throw error;
            break;
          }
        }
      });
      return ctx;
    }
  };
  const config=read(path.join(project,"publish.config.json"));
  config.adapt.seed={localStorage:{"private-seed-key":"a".repeat(96*1024)}};
  await assert.rejects(replay(fullBrowser,project,config,evidence),{code:"BROWSER_QUOTA_EXCEEDED"});
  const trace=read(path.join(evidence,"replay.json"));
  assert.equal(trace.error.location.path,"adapt.seed");
  assert.ok(!trace.error.message.includes("private-seed-key"));
  assert.equal(trace.steps.length,0);
});

browserTest("seed rejects invalid storage payloads and requires replay steps", async t => {
  const paths = setup(t);
  const step = { expect:"output", text:"1" };
  for (const [seed, field] of [
    ["not-object", "seed"],
    [{ sessionStorage:{ a:"x" } }, "seed"],
    [{ localStorage:{} }, "localStorage"],
    [{ localStorage:{ key:1 } }, "localStorage"],
    [{ indexedDB:{ "db":{ version:0, stores:{ bag:[] } } } }, "version"],
    [{ indexedDB:{ "db":{ version:1, stores:{ bag:[{ key:true, value:1 }] } } } }, "key"],
    [{ indexedDB:{ "db":{ version:1, stores:{ bag:[{ key:"pearls", value:1 }, { key:"pearls", value:2 }] } } } }, "重复 key"]
  ]) {
    const trace = await failure(paths, "INVALID_REPLAY", { adapt:{ seed, replay:[step] } });
    assert.equal(trace.error.location.path, "adapt.seed");
    assert.ok(trace.error.message.includes(field), trace.error.message);
    assert.deepEqual(trace.steps, []);
    assert.deepEqual(trace.resources, []);
  }
  const orphan = await failure(paths, "INVALID_REPLAY", { adapt:{ seed:{ localStorage:{ a:"x" } } } });
  assert.match(orphan.error.message, /一起使用/);
});

browserTest("seed keeps prototype-like database and store names as own entries", async t => {
  const { project, evidence } = setup(t);
  fs.writeFileSync(path.join(project, "index.html"), `<!doctype html><output id="out"></output><button>go</button><script>
    const out = document.querySelector("#out");
    document.querySelector("button").onclick = () => { out.textContent = "done"; };
    const open = indexedDB.open("__proto__", 2);
    open.onupgradeneeded = () => open.result.createObjectStore("__proto__");
    open.onsuccess = () => {
      const get = open.result.transaction("__proto__").objectStore("__proto__").get("x");
      get.onsuccess = () => {
        out.textContent = String(get.result);
        document.dispatchEvent(new Event("easygame:ready"));
      };
    };
  </script>`);
  const seed = { indexedDB:{ ["__proto__"]:{ version:2, stores:{ ["__proto__"]:[{ key:"x", value:7 }] } } } };
  const steps = [{ expect:"#out", text:"7" }, { click:"button", expect:"#out", text:"done", requireChange:true }];
  const result = await replay(browser, project, { adapt:{ seed, replay:steps } }, evidence, "itch-io");
  assert.equal(result.status, "passed");
  const trace = read(path.join(evidence, "replay.json"));
  assert.deepEqual(trace.storage.indexedDB, { ["__proto__"]:{ ["__proto__"]:[{ key:"x", value:7 }] } });
  assert.deepEqual(trace.storage.indexedDBVersions,{["__proto__"]:2});
});

browserTest("seed preserves nested prototype-like keys inside IndexedDB record values", async t => {
  const { project, evidence } = setup(t);
  fs.writeFileSync(path.join(project, "index.html"), `<!doctype html><output id="out"></output><button>go</button><script>
    const out = document.querySelector("#out");
    document.querySelector("button").onclick = () => { out.textContent = "done"; };
    const open = indexedDB.open("legacy-db", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("bag");
    open.onsuccess = () => {
      const get = open.result.transaction("bag").objectStore("bag").get("save");
      get.onsuccess = () => {
        const value = get.result;
        out.textContent = [
          Object.hasOwn(value, "__proto__"),
          value["__proto__"].mode,
          Object.hasOwn(value.nested[0], "__proto__"),
          value.nested[0]["__proto__"]
        ].join(":");
        document.dispatchEvent(new Event("easygame:ready"));
      };
    };
  </script>`);
  const value = JSON.parse('{"version":1,"__proto__":{"mode":"legacy"},"nested":[{"__proto__":"kept","ok":true}]}');
  const seed = { indexedDB:{ "legacy-db":{ version:1, stores:{ bag:[{ key:"save", value }] } } } };
  const steps = [
    { expect:"#out", text:"true:legacy:true:kept" },
    { click:"button", expect:"#out", text:"done", requireChange:true }
  ];
  const result = await replay(browser, project, { adapt:{ seed, replay:steps } }, evidence, "itch-io");
  assert.equal(result.status, "passed");
  const trace = read(path.join(evidence, "replay.json"));
  assert.deepEqual(trace.seed, seed);
  assert.deepEqual(trace.storage.indexedDB["legacy-db"].bag, [{ key:"save", value }]);
});

browserTest("reopen drops the tab session, keeps durable saves and accepts input in the new iframe",async t=>{
  const {project,evidence}=setup(t);
  fs.writeFileSync(path.join(project,"index.html"),saveGame);
  const steps=[save,restore,{expect:"span",text:"boot 2"},
    {reopen:true,expect:"span",text:"boot 1"},{expect:"output",text:"1"},
    {...save,text:"2"}, {...restore,text:"2"},{expect:"span",text:"boot 2"}];
  const result=await replay(browser,project,{adapt:{replay:steps}},evidence,"itch-io");
  assert.equal(result.status,"passed");
  assert.equal(result.title,"boot 2");
  const trace=read(path.join(evidence,"replay.json"));
  assert.deepEqual(trace.loads.map(l=>[l.step,l.tab,l.navigationType]),
    [[0,1,"navigate"],[2,1,"reload"],[4,2,"navigate"],[7,2,"reload"]]);
  assert.ok(fs.statSync(path.join(evidence,"reopen-4.png")).size);
});

browserTest("reopened pages retain error listeners, and a fresh tab never counts as input",async t=>{
  const paths=setup(t);
  const file=path.join(paths.project,"index.html");
  fs.writeFileSync(file,saveGame);
  const step={reopen:true,expect:"span",text:"boot 1"};
  for (const bad of [{...step,reopen:0},{...step,reload:true},{...step,requireChange:true}])
    await failure(paths,"INVALID_REPLAY",{adapt:{replay:[bad]}});
  await failure(paths,"REPLAY_NO_EFFECT",{adapt:{replay:[step]}});
  fs.writeFileSync(file,saveGame.replace("score.value = localStorage",`
    if(localStorage.score && boot===1) throw new Error("reopened data failed");
    score.value = localStorage`));
  const trace=await failure(paths,"PAGE_ERROR",{adapt:{replay:[save,restore,step]}},"itch-io");
  assert.match(trace.error.message,/reopened data failed/);
  assert.equal(trace.error.location.step,3);
});

browserTest("reload checks every YouTube and Telegram boot in separate online and offline contexts",async t=>{
  const {project} = setup(t);
  fs.writeFileSync(path.join(project,"index.html"),saveGame);
  fs.writeFileSync(path.join(project,"publish.config.json"),JSON.stringify({adapt:{replay:saves}}));
  const job = await build(project,["youtube-playables","telegram-miniapp"]);
  assert.equal(job.baseline?.status,"passed",job.error);
  assert.equal(job.targets.length,2);
  for (const target of job.targets) {
    assert.equal(target.checks?.browser?.status,"passed",target.reason);
    const dir = path.join(record("jobs",job.jobId),"targets",target.platformId,"evidence");
    for (const offline of [false,true]) {
      const trace = checkLoads(offline ? path.join(dir,"sdk-offline") : dir,false);
      assert.equal(trace.offline,offline);
      for (const load of trace.loads) {
        const sdk = target.platformId==="youtube-playables" ? ["frame","interactive"] : ["telegram"];
        assert.deepEqual(load.events,offline ? ["ready"] : ["ready",...sdk]);
        const resources = trace.resources.slice(load.resourceStart,load.resourceEnd);
        assert.equal(resources.filter(r=>r.status===(offline?"simulated_failure":"mocked")).length,1);
      }
    }
  }
});

browserTest("reload rejects invalid actions and virtual time before input; a new boot is not input",async t=>{
  const paths = setup(t);
  fs.writeFileSync(path.join(paths.project,"index.html"),saveGame);
  const boot = {reload:true,expect:"span",text:"boot 2"};
  const tick = {advanceMs:10,expect:"span",text:"boot 1"};
  for (const [steps,field] of [
    ...[false,"true",1,null].map(reload=>[[{...boot,reload}],"reload"]),
    [[{...save,reload:true}],"动作"],
    [[{...boot,requireChange:true}],"requireChange"],
    [[{...boot,lifecycle:"start"}],"生命周期"],
    [[boot,tick],"advanceMs"],[[tick,boot],"advanceMs"]
  ]) {
    const trace = await failure(paths,"INVALID_REPLAY",{adapt:{replay:steps}});
    assert.ok(trace.error.message.includes(field),trace.error.message);
    assert.deepEqual(trace.steps,[]);
    assert.deepEqual(trace.resources,[]);
  }
  const noInput = await failure(paths,"REPLAY_NO_EFFECT",{adapt:{replay:[boot]}});
  assert.deepEqual([noInput.steps[0].before,noInput.steps[0].actual],["boot 1","boot 2"]);
  fs.appendFileSync(path.join(paths.project,"index.html"),'<script data-easygame-crazy="v3"></script>');
  const sdk = await failure(paths,"INVALID_REPLAY",{adapt:{replay:[save,restore]}},"crazygames");
  assert.match(sdk.error.message,/reload.*CrazyGames/);
  assert.deepEqual(sdk.steps,[]);
});

browserTest("reload rejects lost saves, invisible results and errors from the new game frame",async t=>{
  const paths = setup(t);
  for (const [script,code,actual] of [
    ["score.value = '0'", "REPLAY_ASSERTION_FAILED","0"],
    ["score.style.opacity = 0", "REPLAY_ASSERTION_FAILED",null],
    ["score.innerHTML = '<span hidden>1</span>'; score.style.padding = '4px'", "REPLAY_ASSERTION_FAILED",""],
    ["score.style.position = 'fixed'; score.style.left = '-500px'", "REPLAY_ASSERTION_FAILED",null],
    ["throw new Error('restore failed')", "PAGE_ERROR"],
    ["document.body.appendChild(new Image()).src = 'src/score.js'", "RESOURCE_ERROR"],
    ["fetch('https://other.invalid/save')", "NETWORK_BLOCKED"]
  ]) {
    fs.writeFileSync(path.join(paths.project,"index.html"),saveGame+`<script>if (boot === 2) { ${script} }</script>`);
    const trace = await failure(paths,code,{adapt:{replay:[save,{...restore,timeoutMs:150}]}},"itch-io");
    assert.equal(trace.steps[1].before,"1");
    assert.equal(trace.loads[1].step,2);
    assert.equal(trace.loads[1].navigationType,"reload");
    assert.equal(trace.loads[1].resourceEnd,trace.resources.length);
    assert.equal(trace.error.location.step,2);
    assert.deepEqual(trace.steps.map(s=>s.status),["passed","failed"]);
    if (code==="REPLAY_ASSERTION_FAILED") {
      assert.equal(trace.steps[1].actual,actual);
    }
  }
});

browserTest("reload cannot borrow SDK readiness across boots or hide an offline-only failure",async t=>{
  const paths = setup(t);
  const sdk = '<script src="https://www.youtube.com/game_api/v1"></script>';
  const html = sdk+saveGame.replace('document.dispatchEvent(new Event("easygame:ready"));',`
    document.dispatchEvent(new Event("easygame:ready"));
    if (window.ytgame) { ytgame.game.firstFrameReady(); ytgame.game.gameReady(); }`);
  const config = {adapt:{replay:saves}};
  const entry = path.join(paths.project,"index.html");
  fs.writeFileSync(entry,html.replace("if (window.ytgame)", "if (boot !== 2 && window.ytgame)"));
  const trace = await failure(paths,"SDK_READY_MISMATCH",config,"youtube-playables");
  assert.equal(trace.error.location.step,2);
  assert.deepEqual(trace.loads.map(l=>l.events),[["ready","frame","interactive"],["ready"]]);
  fs.writeFileSync(entry,html+`<script>
    if (boot === 2 && !window.ytgame) setTimeout(() => { throw new Error("offline restore") }, 30);
  </script>`);
  await assert.rejects(replay(browser,paths.project,config,paths.evidence,"youtube-playables"),
    {code:"PAGE_ERROR",message:/SDK 加载失败时.*offline restore/});
  assert.equal(read(path.join(paths.evidence,"replay.json")).status,"passed");
  const offline = read(path.join(paths.evidence,"sdk-offline","replay.json"));
  assert.equal(offline.status,"failed");
  assert.equal(offline.loads.at(-1).step,2);
  assert.equal(offline.error.location.step,2);
  assert.deepEqual(offline.steps.map(s=>s.status),["passed","failed"]);
});

browserTest("no actions: first frame alone cannot certify playability", async t => {
  const { project,evidence } = setup(t);
  const result = await replay(browser,project,{},evidence);
  assert.equal(result.boot,true);
  assert.equal(result.status,"not_run");
  assert.equal(result.interaction,null);
  assert.equal((await replay(null,project,{},evidence)).status,"not_run");
});

for (const [code, step, selector] of [
  ["INVALID_REPLAY", { clik:"#star" }, "#score"],
  ["INVALID_REPLAY", { click:"#star", position:{ x:1, y:0 } }, "#score"],
  ["REPLAY_ACTION_FAILED", { click:"#absent" }, "#absent"],
  ["REPLAY_NO_EFFECT", { click:"#restart", text:"0" }, "#score"],
  ["REPLAY_ASSERTION_FAILED", { click:"#restart" }, "#score"]
]) {
  browserTest(`${code} (${Object.keys(step).join(",")}) retains configuration, step and selector`, async t => {
    const paths = setup(t);
    const trace = await failure(paths,code,{ adapt:{ replay:[{ expect:"#score", text:"1", timeoutMs:500, ...step }] } });
    assert.deepEqual(trace.error.location,{ file:"publish.config.json", path:"adapt.replay[0]", step:1, selector });
    if (code === "REPLAY_ASSERTION_FAILED") assert.equal(trace.steps[0].actual,"0");
  });
}

browserTest("requireChange checks this input even after a successful score; unchanged assertions stay opt-in", async t => {
  const paths = setup(t);
  const score = { click:"#star", expect:"#score", text:"1", requireChange:true, stableMs:1 };
  const reset = { click:"#restart", expect:"#score", text:"0" };
  const config = { adapt:{ replay:[score,reset,{ ...reset, requireChange:false, stableMs:80 }] } };
  const result = await replay(browser,paths.project,config,paths.evidence,"itch-io");
  assert.equal(result.status,"passed");
  const { steps } = read(path.join(paths.evidence,"replay.json"));
  assert.deepEqual(steps.map(s=>[s.before,s.actual,s.status]),[["0","1","passed"],["1","0","passed"],["0","0","passed"]]);

  const trace = await failure(paths,"REPLAY_NO_EFFECT",{ adapt:{ replay:[score,reset,{ ...reset, requireChange:true }] } });
  assert.deepEqual(trace.error.location,{ file:"publish.config.json", path:"adapt.replay[2]", step:3, selector:"#score" });
  assert.deepEqual(trace.steps.at(-1),{ step:3, ...reset, requireChange:true, before:"0", actual:"0", status:"failed" });
});

browserTest("stableMs rejects a temporary score regression even when the score recovers", async t => {
  const paths = setup(t);
  fs.appendFileSync(path.join(paths.project,"src/main.js"),`
    document.querySelector("#star").addEventListener("click", () => {
      setTimeout(() => counter.value = 0, 100);
      setTimeout(() => counter.value = 1, 150);
    });`);
  const step = { click:"#star", expect:"#score", text:"1", requireChange:true, stableMs:300 };
  const trace = await failure(paths,"REPLAY_ASSERTION_FAILED",{ adapt:{ replay:[step] } });
  assert.deepEqual(trace.steps[0],{ step:1, ...step, before:"0", matched:"1", actual:"0", status:"failed" });
  assert.match(trace.error.message,/稳定.*300/);
});

browserTest("stableMs keeps the matching score and original async stack on the failing input", async t => {
  const paths = setup(t);
  fs.writeFileSync(path.join(paths.project,"src/main.js"),`function paint() {
  missingScore();
}
function later() {
  paint();
}
document.querySelector("#star").onclick = () => {
  document.querySelector("#score").value = 1;
  setTimeout(later, 100);
};
document.querySelector("#restart").onclick = () => document.dispatchEvent(new Event("easygame:ready"));`);
  const step = { click:"#star", expect:"#score", text:"1", stableMs:300 };
  const trace = await failure(paths,"PAGE_ERROR",{adapt:{replay:[
    {expect:"#score",text:"0"},step,{click:"#restart",expect:"#score",text:"1"}
  ]}},"itch-io");
  assert.deepEqual(trace.error.location,{file:"src/main.js",line:2,column:3,callerLine:5,callerColumn:3,step:2});
  assert.match(trace.error.message,/ReferenceError: missingScore is not defined$/);
  assert.deepEqual(trace.steps.map(s=>s.status),["passed","failed"]);
  assert.deepEqual(trace.steps[1],{step:2,...step,before:"0",matched:"1",actual:"1",status:"failed"});
  assert.deepEqual(trace.events,[]);
});

browserTest("stableMs accepts a decoded image but stops before restart on a resource error", async t => {
  const paths = setup(t);
  const script = path.join(paths.project,"src/main.js");
  const original = fs.readFileSync(script,"utf8");
  const step = { click:"#star", expect:"#score", text:"1", stableMs:300 };
  const config = {adapt:{replay:[step,{click:"#restart",expect:"#score",text:"0"}]}};
  const load = file => fs.writeFileSync(script,original+`
    document.querySelector("#star").addEventListener("click", () => setTimeout(() => {
      const img = document.body.appendChild(new Image());
      img.onload = () => document.dispatchEvent(new Event("easygame:ready"));
      img.src = "${file}";
    }, 80));`);
  load("assets/star.svg");
  const result = await replay(browser,paths.project,config,paths.evidence);
  assert.equal(result.status,"passed");
  assert.deepEqual(result.events,["ready"]);
  load("src/score.js");
  const trace = await failure(paths,"RESOURCE_ERROR",config);
  assert.deepEqual(trace.error.location,{file:"src/score.js",step:1});
  assert.deepEqual(trace.steps,[{step:1,...step,before:"0",matched:"1",actual:"1",status:"failed"}]);
});

browserTest("a page error during the pre-input read cannot advance replay or dispatch the next click", async t => {
  const paths = setup(t);
  // Deliver the error deterministically between inputs, without racing a wall clock timer.
  fs.appendFileSync(path.join(paths.project,"src/main.js"),`
    const restart = document.querySelector("#restart");
    Object.defineProperty(restart,"textContent",{get() {
      window.reportError(new Error("pending update"));
      return "ready";
    }});
    restart.onclick = () => document.dispatchEvent(new Event("easygame:ready"));`);
  const next = {click:"#restart",expect:"#restart",text:"ready"};
  for (const prior of [[],[{click:"#star",expect:"#score",text:"1"}]]) {
    const trace = await failure(paths,"PAGE_ERROR",{adapt:{replay:[...prior,next]}});
    assert.match(trace.error.message,/pending update/);
    assert.deepEqual(trace.events,[]);
    assert.equal(trace.error.location.step,prior.length || undefined);
    assert.deepEqual(trace.steps.map(s=>[s.step,s.status]),prior.length ? [[1,"failed"]] : []);
  }
});

browserTest("stableMs on a settled score catches a late second point after DOM replacement", async t => {
  const paths = setup(t);
  fs.appendFileSync(path.join(paths.project,"src/main.js"),`
    document.querySelector("#restart").onclick = () => {
      setTimeout(() => counter.outerHTML = '<output id="score">2</output>', 100);
      setTimeout(() => document.querySelector("#score").replaceWith(counter), 160);
    };`);
  const score = { click:"#star", expect:"#score", text:"1" };
  const settle = { ...score, click:"#restart", stableMs:250 };
  const trace = await failure(paths,"REPLAY_ASSERTION_FAILED",{ adapt:{ replay:[score,settle] } });
  assert.deepEqual(trace.error.location,{ file:"publish.config.json", path:"adapt.replay[1]", step:2, selector:"#score" });
  assert.deepEqual(trace.steps[1],{ step:2, ...settle, before:"1", matched:"1", actual:"2", status:"failed" });
});

browserTest("invalid deep assertions and stableMs anywhere on a virtual clock fail before input", async t => {
  const paths = setup(t);
  const score = { click:"#star", expect:"#score", text:"1" };
  const tick = { advanceMs:50, expect:"#score", text:"1" };
  for (const [steps,index,field] of [
    [[{ ...score, requireChange:"true" }],0,"requireChange"],
    [[{ expect:"#score", text:"0", requireChange:true }],0,"requireChange"],
    [[{ ...tick, requireChange:true }],0,"requireChange"],
    ...[0,1001,1.5,"50"].map(stableMs=>[[{ ...score, stableMs }],0,"stableMs"]),
    [[{ ...score, stableMs:1000 },tick],0,"advanceMs"],
    [[tick,{ ...score, stableMs:1 }],1,"advanceMs"],
    [[{ ...tick, stableMs:10 }],0,"advanceMs"]
  ]) {
    const trace = await failure(paths,"INVALID_REPLAY",{ adapt:{ replay:steps } });
    assert.equal(trace.error.location.path,`adapt.replay[${index}]`);
    assert.ok(trace.error.message.includes(field),trace.error.message);
    assert.deepEqual(trace.steps,[]);
  }
});

browserTest("real double interval after restart fails the exact virtual second", async t => {
  const paths = setup(t,demo);
  const entry = path.join(paths.project,"index.html");
  fs.writeFileSync(entry,fs.readFileSync(entry,"utf8").replace("clearInterval(timerId);",""));
  const trace = await failure(paths,"TIMER_MISMATCH");
  assert.equal(trace.error.location.selector,"#time");
  const last = trace.steps.at(-1);
  assert.equal(last.advanceMs,1000);
  assert.equal(+last.actual,+last.before - 2);
});

for (const [code, html, file] of [
  ["BLANK_SCREEN", `<main style="opacity:0">看不见的内容</main>`, "index.html"],
  ["MISSING_RESOURCE", `<p>游戏</p><script>new Image().src="missing" + ".png"</script>`, "missing.png"],
  ["RESOURCE_ERROR", `<p>游戏</p><img src="src/score.js">`, "src/score.js"],
  ["NETWORK_BLOCKED", `<p>游戏</p><img src="https://other.invalid/star.png?secret=omit">`, "https://other.invalid/star.png"],
  ["PAGE_ERROR", `<p>游戏</p><script src="src/main.js"></script>`, "src/main.js"],
  ["READY_HOOK_MISSING", `<p>游戏</p><script>if(false) document.dispatchEvent(new Event("easygame:ready"))</script>`, "index.html"],
  ["SDK_READY_MISMATCH", `<p>游戏</p><script src="https://www.youtube.com/game_api/v1"></script>
    <script>document.dispatchEvent(new Event("easygame:ready"));
    ytgame.game.firstFrameReady(); ytgame.game.gameReady(); ytgame.game.gameReady();</script>`, "index.html"]
]) {
  browserTest(`${code} pinpoints ${file} in Chromium`, async t => {
    const paths = setup(t);
    fs.writeFileSync(path.join(paths.project,"index.html"),`<!doctype html><body>${html}`);
    if (code === "PAGE_ERROR") fs.writeFileSync(path.join(paths.project,file),'\nthrow new Error("oops");');
    const sdk = ["READY_HOOK_MISSING","SDK_READY_MISMATCH"].includes(code);
    const trace = await failure(paths,code,{},sdk ? "youtube-playables" : "source");
    assert.equal(trace.error.location.file,file);
    if (code === "PAGE_ERROR") assert.equal(trace.error.location.line,2);
    if (code === "SDK_READY_MISMATCH") assert.deepEqual(trace.events,["ready","frame","interactive","interactive"]);
  });
}

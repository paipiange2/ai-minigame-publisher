import test from "node:test";
import assert from "node:assert/strict";
import { checkReports, checkReplay, checkRow, checkVerification } from "../scripts/audit100.mjs";
import { digest } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";

const checks = { assets:"passed", zip:"passed", official:"not_run",
  browser:{ boot:true, status:"passed", browser:"149", events:["ready"] } };
const target = { platformId:"youtube-playables", outcome:"candidate", official:"SDK",
  archiveSha256:"zip", payloadTreeSha256:"tree", checks, checksDigest:digest(checks) };

test("matching rows cannot hide merged counter or lock drift", () => {
  const merged = { lock:{version:"frozen"}, sources:[], rows:[], summary:{total:600},
    byPlatform:{youtube:{interaction:98}}, byCategory:{audio:{verified:30}} };
  checkReports(merged,merged,[]);
  for(const key of ["lock","summary","byPlatform","byCategory"])
    assert.throws(()=>checkReports({...merged,[key]:{}},merged,[]),new RegExp(key+" drift"));
});

test("candidate cannot be counted as verified or linked to another payload", () => {
  const row = { platform:target.platformId, outcome:"candidate", official:"not_run", browser:"149",
    baseline:"passed", changed:false, built:true, boot:true, interaction:true, verified:false,
    archiveSha256:"zip", payloadTreeSha256:"tree" };
  checkRow(row,target);
  assert.throws(()=>checkRow({...row,verified:true},target),/verified drift/);
  assert.throws(()=>checkRow({...row,payloadTreeSha256:"other"},target),assert.AssertionError);
});

test("passed replay must demonstrate the frozen interaction and its assertion", () => {
  const step = { click:"#start", expect:"#score", text:"1" };
  const record = { ...step, step:1, status:"passed", before:"0", actual:"1" };
  const replay = steps => checkReplay({ ...checks.browser, platformId:target.platformId,
    payloadTreeSha256:"tree", offline:false, steps },target,[step]);
  replay([record]);
  assert.throws(()=>replay([]),/Empty replay/);
  assert.throws(()=>replay([{...record,click:"#other"}]),/step 1 drift/);
  assert.throws(()=>replay([{...record,actual:"0"}]),/assertion 1 failed/);
  assert.throws(()=>replay([{...record,before:"1"}]),/no observed input effect/);
});

const reloadSteps = [
  {tap:"button",expect:"output",text:"12"},
  {reload:true,expect:"output",text:"12",stableMs:50},
  {expect:"h1",text:"Round"},
  {reload:true,expect:"h1",text:"Round"}
];

function replayTrace(platformId="itch-io") {
  const embedded=platformId==="itch-io";
  const youtube=platformId==="youtube-playables", telegram=platformId==="telegram-miniapp";
  const sdk=youtube?"https://www.youtube.com/game_api/v1":telegram?"https://telegram.org/js/telegram-web-app.js":null;
  const resources=[];
  const loads=[0,2,4].map((step,i)=>{
    const resourceStart=resources.length;
    resources.push({file:"index.html",status:"served"});
    if(sdk) resources.push({file:sdk,status:"mocked"});
    if(i!==1) resources.push({file:"board.js",status:"served"});
    return {step,resourceStart,resourceEnd:resources.length,navigationType:i?"reload":"navigate",
      timeOrigin:100*i+1,gameTimeOrigin:100*i+(embedded?5:1),
      screenshot:i?`reload-${step}.png`:"start.png",
      events:youtube?["ready","frame","interactive"]:telegram?["ready","telegram"]:["ready"]};
  });
  const steps=reloadSteps.map((s,i)=>({...s,step:i+1,status:"passed",before:i?s.text:"0",
    actual:s.text,...(s.stableMs?{matched:s.text}:{})}));
  return {...checks.browser,platformId,embedded,offline:false,payloadTreeSha256:"tree",
    steps,loads,resources,events:loads.flatMap(l=>l.events)};
}

// Match the supplied aggregate even in negative cases: the per-load audit must stand on its own.
function auditTrace(trace,steps=reloadSteps) {
  const browser={...checks.browser,embedded:trace.embedded,events:trace.events};
  checkReplay(trace,{...target,platformId:trace.platformId,checks:{browser}},steps);
}

test("reload accepts unchanged assertions, variable asset counts and platform-specific boots", () => {
  for(const id of ["source","itch-io","taptap-play","bilibili-toy","crazygames","youtube-playables","telegram-miniapp"])
    auditTrace(replayTrace(id));
  auditTrace(replayTrace(),null);
});

test("a host clock rollback needs independent fresh documents, never just a negative delta",()=>{
  const trace=replayTrace();
  Object.assign(trace.loads[2],{timeOrigin:50,gameTimeOrigin:54});
  assert.throws(()=>auditTrace(trace),/timeOrigin/);
  trace.loads.forEach((l,i)=>Object.assign(l,{documentId:String(2*i).repeat(32),gameDocumentId:String(2*i+1).repeat(32)}));
  auditTrace(trace);
  for(const bad of [{documentId:trace.loads[0].documentId},{gameDocumentId:trace.loads[1].gameDocumentId},
    {documentId:undefined},{gameDocumentId:"stale"},{gameTimeOrigin:205},{timeOrigin:101,gameTimeOrigin:105}]) {
    const copy=structuredClone(trace);
    Object.assign(copy.loads[2],bad);
    assert.throws(()=>auditTrace(copy),/document|timeOrigin/);
  }
});

test("a matching DOM score cannot replace a missing or stale storage observation",()=>{
  const trace=replayTrace(),steps=structuredClone(reloadSteps);
  const expected=[{localStorage:"depth",value:"12"}];
  steps[1].expectStorage=expected;
  trace.steps[1].expectStorage=expected;
  assert.throws(()=>auditTrace(trace,steps),/storage drift/);
  trace.steps[1].observedStorage=[{localStorage:"depth",value:"0"}];
  assert.throws(()=>auditTrace(trace,steps),/storage drift/);
  trace.steps[1].observedStorage=structuredClone(expected);
  auditTrace(trace,steps);
});

test("a refresh or reused tab cannot satisfy the reopen contract",()=>{
  const trace=replayTrace();
  delete trace.steps[1].reload;
  trace.steps[1].reopen=true;
  trace.loads.forEach((load,i)=>load.tab=i?2:1);
  assert.throws(()=>auditTrace(trace,null),/navigation/);
  Object.assign(trace.loads[1],{navigationType:"navigate",screenshot:"reopen-2.png"});
  auditTrace(trace,null);
  trace.loads[1].tab=1;
  assert.throws(()=>auditTrace(trace,null),/stale tab/);
  trace.loads[1].tab=2;
  trace.steps[1].reload=true;
  assert.throws(()=>auditTrace(trace,null),/Conflicting reload/);
});

test("reload rejects invalid actions even without a separate frozen plan", () => {
  for(const [mutate,reason] of [
    [t=>t.steps[1].reload="true",/Invalid reload/],
    [t=>t.steps[1].click="button",/Conflicting reload/],
    [t=>t.steps[2].advanceMs=10,/Incompatible reload/],
    [t=>t.crazy=true,/Incompatible reload/]
  ]) {
    const trace=replayTrace("crazygames");
    mutate(trace);
    assert.throws(()=>auditTrace(trace,null),reason);
  }
});

test("reload requires exactly the scheduled navigations and fresh host and game documents", () => {
  for(const [mutate,reason] of [
    [t=>delete t.loads,/Missing replay loads/],
    [t=>t.loads.shift(),/load steps/],
    [t=>t.loads.push(t.loads[2]),/load steps/],
    [t=>t.loads[1].step=3,/load steps/],
    [t=>t.loads[0].navigationType="reload",/navigation/],
    [t=>t.loads[1].navigationType="navigate",/navigation/],
    [t=>t.loads[2].timeOrigin=t.loads[1].timeOrigin,/timeOrigin/],
    [t=>t.loads[2].gameTimeOrigin=t.loads[1].gameTimeOrigin,/gameTimeOrigin/],
    [t=>t.loads[0].gameTimeOrigin=t.loads[0].timeOrigin,/game document/],
    [t=>t.loads[0].timeOrigin=0,/timeOrigin/],
    [t=>t.loads[2].gameTimeOrigin=Infinity,/gameTimeOrigin/],
    [t=>t.loads[1].timeOrigin="101",/timeOrigin/],
    [t=>t.embedded=false,/embedding/],
    [t=>t.loads[2].screenshot="reload-2.png",/screenshot/]
  ]) {
    const trace=replayTrace();
    mutate(trace);
    assert.throws(()=>auditTrace(trace),reason);
  }
  const flat=replayTrace("source");
  flat.loads[1].gameTimeOrigin++;
  assert.throws(()=>auditTrace(flat),/game document/);
  delete flat.loads;
  assert.throws(()=>auditTrace(flat,null),/Missing replay loads/);
});

test("reload resource ranges partition all requests with exactly one served entry each", () => {
  for(const [mutate,reason] of [
    [t=>delete t.resources,/Missing replay resources/],
    [t=>t.loads[1].resourceStart--,/overlap/],
    [t=>t.loads[2].resourceStart++,/gap/],
    [t=>t.loads[1].resourceEnd=t.loads[1].resourceStart,/resource end/],
    [t=>t.loads[1].resourceEnd-=0.5,/resource end/],
    [t=>t.loads[2].resourceEnd++,/resource end/],
    [t=>t.loads[2].resourceEnd--,/Unclaimed/],
    [t=>t.resources[2].file="board.js",/index.html/],
    [t=>t.resources[1].file="index.html",/index.html/],
    [t=>t.resources[2].status="blocked",/resource status/],
    [t=>t.resources[1].status="mocked",/resource status/]
  ]) {
    const trace=replayTrace();
    mutate(trace);
    assert.throws(()=>auditTrace(trace),reason);
  }
});

test("reload cannot borrow events or SDK requests from a different boot", () => {
  for(const id of ["source","youtube-playables","telegram-miniapp"]) {
    const trace=replayTrace(id);
    trace.loads[0].events.push(...trace.loads[1].events.splice(0));
    assert.deepEqual(trace.loads.flatMap(l=>l.events),trace.events);
    assert.throws(()=>auditTrace(trace),/unexpected events/);
    const truncated=replayTrace(id);
    truncated.events.pop();
    assert.throws(()=>auditTrace(truncated),/load events drift/);
  }
  for(const id of ["youtube-playables","telegram-miniapp"]) {
    const trace=replayTrace(id);
    trace.loads[1].events.reverse();
    trace.events=trace.loads.flatMap(l=>l.events);
    assert.throws(()=>auditTrace(trace),/unexpected events/);
    const first=trace.loads[0].resourceStart+1, second=trace.loads[1].resourceStart+1;
    for(const [mutate,reason] of [
      [t=>t.resources[first+1]={...t.resources[first]},/SDK load count/],
      [t=>t.resources[second]={file:"board.js",status:"served"},/SDK load count/],
      [t=>t.resources[second].file="wrong-sdk.js",/resource status/],
      [t=>t.resources[second].status="simulated_failure",/resource status/]
    ]) {
      const bad=replayTrace(id);
      mutate(bad);
      assert.throws(()=>auditTrace(bad),reason);
    }
  }
});

test("reload is neither an input effect nor a substitute for a frozen action", () => {
  const trace=replayTrace();
  trace.steps[0].before="12";
  trace.steps[1].before="0";
  assert.throws(()=>auditTrace(trace),/no observed input effect/);
  const forged=replayTrace();
  delete forged.steps[1].reload;
  assert.throws(()=>auditTrace(forged),/step 2 drift/);
  delete forged.steps[3].reload;
  assert.throws(()=>auditTrace(forged,null),/Unexpected loads/);
});

test("successful AI replay cannot stand in for another job or ZIP", () => {
  const job = { jobId:"job", releaseId:"release", releaseDigest:"digest", profile:{sourceTreeSha256:"src"} };
  const report = { ...job, verificationId:"id", sourceTreeSha256:"src", targets:[target] };
  const verify = changes => checkVerification({...report,...changes},"id",job,target);
  verify({});
  assert.throws(()=>verify({jobId:"other"}),/jobId drift/);
  assert.throws(()=>verify({targets:[{...target,archiveSha256:"other"}]}),/archiveSha256 drift/);
});

// Join only matching frozen releases; never overwrite the first-pass score.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { loadIdentityError } from "../.agents/skills/easygame/scripts/adapt/load-identity.mjs";
import { fileURLToPath } from "node:url";
import { digest, inventory, read, source } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { combine } from "./compat100.mjs";
import { lock, score } from "./compat.mjs";

export function checkReports(base,merged,groups) {
  for(const key of ["lock","rows","summary","byPlatform","byCategory"])
    assert.deepEqual(base[key],merged[key],`Merged ${key} drift`);
  assert.deepEqual(base.sources.map(({path,...meta})=>meta),merged.sources,"Source metadata drift");
  for(const group of groups) {
    assert.deepEqual(group.summary,score(group.rows),`${group.lock.version} summary drift`);
    const byPlatform=Object.fromEntries(lock.platforms.map(p=>[p,score(group.rows.filter(r=>r.platform===p))]));
    assert.deepEqual(group.byPlatform,byPlatform,`${group.lock.version} byPlatform drift`);
  }
}

const reloadSdks = new Map([
  ["youtube-playables",{file:"https://www.youtube.com/game_api/v1",events:["ready","frame","interactive"]}],
  ["telegram-miniapp",{file:"https://telegram.org/js/telegram-web-app.js",events:["ready","telegram"]}]
]);

function checkLoads(trace,steps) {
  const {loads,resources,platformId,embedded}=trace;
  const expected=[0];
  for(const [i,step] of steps.entries()) {
    if(!Object.hasOwn(step,"reload") && !Object.hasOwn(step,"reopen")) continue;
    const action=Object.hasOwn(step,"reload")?"reload":"reopen";
    assert.equal(step[action],true,`Invalid ${action} at step ${i+1}`);
    assert.ok(!(Object.hasOwn(step,"reload") && Object.hasOwn(step,"reopen")),"Conflicting reload and reopen");
    assert.ok(!step.requireChange && !["click","tap","press","drag","swipe","resize","lifecycle"]
      .some(key=>Object.hasOwn(step,key)),`Conflicting reload action at step ${i+1}`);
    expected.push(i+1);
  }
  if(expected.length===1) {
    assert.equal(loads,undefined,"Unexpected loads without reload");
    return;
  }
  assert.ok(!trace.crazy && !steps.some(s=>Object.hasOwn(s,"advanceMs")),"Incompatible reload mode");
  assert.ok(Array.isArray(loads),"Missing replay loads");
  assert.deepEqual(loads.map(l=>l?.step),expected,"Replay load steps drift");
  assert.equal(embedded,platformId==="itch-io","Replay embedding drift");
  assert.ok(Array.isArray(resources),"Missing replay resources");
  const sdk=reloadSdks.get(platformId);
  const trackTabs=steps.some(s=>s.reopen);
  let start=0,tab=1;
  for(const [i,load] of loads.entries()) {
    const {step,resourceEnd:end}=load;
    const at=`${platformId} load at step ${step}`;
    const reopen=i && steps[step-1].reopen;
    if(reopen) tab++;
    if(trackTabs) assert.equal(load.tab,tab,`${at}: stale tab`);
    assert.equal(load.navigationType,i && !reopen?"reload":"navigate",`${at}: wrong navigation type`);
    const problem=loadIdentityError(loads,i,embedded);
    assert.ok(!problem,`${at}: ${problem}`);
    assert.equal(load.screenshot,i?`${reopen?"reopen":"reload"}-${step}.png`:"start.png",`${at}: wrong screenshot`);
    const expectedEvents=sdk?.events??(trace.events.length?["ready"]:[]);
    assert.deepEqual(load.events,expectedEvents,`${at}: unexpected events`);

    // Each navigation owns one contiguous range, starting with the game document.
    assert.equal(load.resourceStart,start,`${at}: resource gap or overlap`);
    assert.ok(Number.isInteger(end) && end>start && end<=resources.length,`${at}: invalid resource end`);
    const files=resources.slice(start,end);
    assert.ok(files[0]?.file==="index.html" && files.filter(r=>r?.file==="index.html").length===1,
      `${at}: missing or duplicate index.html`);
    assert.ok(files.every(r=>typeof r?.file==="string" && r.file &&
      r.status===(r.file===sdk?.file?"mocked":"served")),`${at}: unexpected resource status`);
    if(sdk) assert.equal(files.filter(r=>r.file===sdk.file).length,1,`${at}: wrong SDK load count`);
    start=end;
  }
  assert.equal(start,resources.length,"Unclaimed replay resources");
  assert.deepEqual(trace.events,loads.flatMap(l=>l.events),"Replay load events drift");
}

export function checkReplay(evidence,target,steps) {
  const browser=target.checks.browser;
  assert.equal(evidence.platformId,target.platformId);
  assert.equal(evidence.status,"passed");
  assert.equal(evidence.offline,false);
  assert.equal(evidence.payloadTreeSha256,target.payloadTreeSha256);
  for(const key of ["browser","viewport","embedded","events"]) assert.deepEqual(evidence[key],browser[key]);
  assert.ok(Array.isArray(evidence.steps));
  checkLoads(evidence,steps??evidence.steps);
  // The built-in slime game records state transitions and self-tests instead of DOM steps.
  if(!steps && browser.interaction?.initial) {
    const {initial,state,tests,restart}=browser.interaction;
    assert.equal(evidence.steps.length,0);
    assert.ok(restart===true && state.running===true && state.volume>initial.volume && state.remaining<initial.remaining);
    assert.equal(Object.keys(tests).length,3);
    assert.ok(Object.values(tests).every(t=>t.pass===true));
    return;
  }
  assert.ok(evidence.steps.length>0,"Empty replay");
  if(steps) assert.equal(evidence.steps.length,steps.length,"Replay length drift");
  for(const [i,{step,status,before,actual,events,matched,observedStorage,...action}] of evidence.steps.entries()) {
    assert.equal(step,i+1);
    assert.equal(status,"passed");
    if(steps) assert.deepEqual(action,steps[i],`Replay step ${step} drift`);
    assert.deepEqual(observedStorage,action.expectStorage,`Replay storage drift at step ${step}`);
    assert.equal(typeof action.text,"string");
    assert.equal(actual,action.text,`Replay assertion ${step} failed`);
    if(action.requireChange) assert.notEqual(before,actual,`Replay step ${step} had no effect`);
    if(action.stableMs) assert.equal(matched,actual,`Replay step ${step} did not stabilize`);
  }
  assert.ok(evidence.steps.some(s=>(s.click||s.tap||s.press||s.drag||s.swipe) &&
    Object.hasOwn(s,"before") && s.before!==s.actual),"Replay has no observed input effect");
}

function frozenJob(dir,row,spec,platforms) {
  const job=read(path.join(dir,"jobs",row.jobId,"job.json"));
  const release=read(path.join(dir,"releases",row.releaseId,"release.json"));
  assert.equal(job.jobId,row.jobId);
  assert.equal(job.releaseId,row.releaseId);
  assert.equal(job.baseline.status,"passed");
  assert.equal(job.baseline.boot,true);
  assert.equal(job.releaseDigest,digest(release),"Release digest drift");
  assert.equal(release.jobId,job.jobId);
  assert.equal(release.releaseId,job.releaseId);
  assert.equal(release.projectId,digest(job.project));
  assert.equal(release.sourceTreeSha256,job.profile.sourceTreeSha256);
  assert.deepEqual(release.platforms,platforms);
  assert.deepEqual(job.targets.map(t=>t.platformId),platforms);
  assert.deepEqual(release.targets,job.targets.filter(t=>["candidate","verified"].includes(t.outcome)));
  const src=source(spec.dir);
  assert.equal(job.project,src.root,`Wrong project: ${spec.id}`);
  assert.deepEqual(release.verification.replay,src.config.adapt?.replay??null);
  return {job,steps:release.verification.replay};
}

function checkTarget(target) {
  const {checks}=target;
  assert.equal(digest(checks),target.checksDigest);
  assert.equal(checks.assets,"passed");
  assert.equal(checks.zip,"passed");
  assert.equal(checks.browser.boot,true);
  assert.equal(checks.browser.status,"passed");
  assert.equal(checks.official,target.official?"not_run":"not_applicable");
  assert.equal(target.outcome,target.official?"candidate":"verified");
}

export function checkRow(row,target) {
  assert.equal(target.platformId,row.platform);
  assert.equal(target.outcome,row.outcome);
  assert.equal(target.code,row.code);
  assert.equal(target.adapterVersion,row.rule);
  assert.equal(row.changed,false);
  assert.equal(row.baseline,"passed");
  const passed=target.outcome!=="blocked";
  if(passed) checkTarget(target);
  for(const key of ["built","boot","interaction"]) assert.equal(row[key],passed,`${key} drift`);
  assert.equal(row.verified,target.outcome==="verified","verified drift");
  assert.equal(row.official,target.checks?.official);
  assert.equal(row.browser,target.checks?.browser?.browser);
  assert.equal(row.archiveSha256,target.archiveSha256);
  assert.equal(row.payloadTreeSha256,target.payloadTreeSha256);
}

export function checkVerification(verification,id,job,target) {
  assert.equal(verification.verificationId,id);
  for(const key of ["releaseId","jobId","releaseDigest"]) assert.equal(verification[key],job[key],`Verification ${key} drift`);
  assert.equal(verification.sourceTreeSha256,job.profile.sourceTreeSha256);
  const matches=verification.targets.filter(t=>t.platformId===target.platformId);
  assert.equal(matches.length,1);
  const [verified]=matches;
  for(const key of ["archiveSha256","payloadTreeSha256","outcome"]) assert.equal(verified[key],target[key],`Verification ${key} drift`);
  checkTarget({...verified,official:target.official});
  return verified;
}

function check(dir,job,target,trace,steps,replayed=target) {
  const folder=path.join(dir,"releases",job.releaseId,target.platformId);
  assert.deepEqual(read(path.join(folder,"manifest.json")),{...target,sourceTreeSha256:job.profile.sourceTreeSha256});
  assert.equal(digest(fs.readFileSync(path.join(folder,"game.zip"))),target.archiveSha256);
  assert.equal(inventory(path.join(folder,"payload")).sha,target.payloadTreeSha256);
  const evidence=read(trace);
  checkReplay(evidence,replayed,steps);
  return evidence;
}

function main(aiRoot,flag) {
assert.ok(aiRoot && (!flag||flag==="--check"),"node scripts/audit100.mjs runs/ai-… [--check]");
const ai=read(path.join(aiRoot,"report.json"));
const base=read("runs/compat100-report.json");
const matrices=[lock,...["crisp","dom","three","phaser","assets"].map(k=>read(`tests/compat/${k}.json`))];
const groups=base.sources.map(s=>read(s.path));
const merged=combine(matrices,groups);
checkReports(base,merged,groups);
const {rows,summary}=merged;
const report=[],labels=new Map(),jobs=new Map();
for(const row of rows) {
  const {sample,platform}=row;
  const index=matrices.findIndex(g=>g.samples.some(s=>s.id===sample));
  const spec=matrices[index].samples.find(s=>s.id===sample);
  const home=path.dirname(base.sources[index].path);
  if(!jobs.has(sample)) jobs.set(sample,frozenJob(home,row,spec,lock.platforms));
  const {job,steps}=jobs.get(sample);
  assert.equal(job.jobId,row.jobId);
  assert.equal(job.releaseId,row.releaseId);
  const target=job.targets.find(t=>t.platformId===platform);
  labels.set(sample,spec.title||job.profile.title);
  checkRow(row,target);
  let trace;
  if(row.interaction) {
    trace=path.join(home,"jobs",row.jobId,"targets",platform,"evidence","replay.json");
    check(home,job,target,trace,steps);
  } else {
    const matches=ai.results.filter(a=>a.sample===sample && a.platform===platform);
    assert.equal(matches.length,1,`Missing or duplicate AI result: ${sample} ${platform}`);
    const [result]=matches;
    assert.ok(result.passed===true && result.mode==="migrate" && row.scope==="explore" && row.code==="READY_HOOK_MISSING");
    assert.equal(result.source,inventory(spec.dir).sha);
    const {job:updated}=frozenJob(aiRoot,result,spec,[platform]);
    assert.equal(updated.profile.sourceTreeSha256,job.profile.sourceTreeSha256);
    const [t]=updated.targets;
    checkTarget(t);
    assert.equal(t.outcome,result.outcome);
    assert.equal(t.archiveSha256,result.zip);
    assert.equal(t.attempts.at(-1).source,"model");
    assert.equal(t.attempts.at(-1).code,"PASSED");
    const checks=path.join(aiRoot,"verifications",result.releaseId);
    const id=fs.readdirSync(checks).find(id=>{
      const file=path.join(checks,id,"verification.json");
      return fs.existsSync(file)&&read(file).targets.some(v=>v.platformId===platform&&v.checks?.browser?.status==="passed");
    });
    assert.ok(id,`Missing verification: ${sample} ${platform}`);
    const dir=path.join(checks,id);
    const verified=checkVerification(read(path.join(dir,"verification.json")),id,updated,t);
    assert.deepEqual(read(path.join(dir,platform,"result.json")),verified);
    trace=path.join(dir,platform,"replay.json");
    const evidence=check(aiRoot,updated,t,trace,steps,verified);
    assert.equal(evidence.events.filter(e=>e==="ready").length,1);
  }
  report.push({sample,platform,status:row.verified?"V":row.interaction?"C":"AI",trace});
}
const counts=Object.fromEntries(["V","C","AI"].map(k=>[k,report.filter(r=>r.status===k).length]));
const first=counts.V+counts.C;
console.log({...counts,firstPass:first,total:summary.total});
if(flag==="--check") return;
const esc=s=>String(s).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const records=matrices.flatMap(g=>g.samples).map(s=>{
  const links=report.filter(r=>r.sample===s.id).map(r=>{
    const href=path.relative("runs",r.trace).split(path.sep).map(encodeURIComponent).join("/");
    return `<td><a class="${r.status}" href="${href}">${r.status}</a></td>`;
  });
  return `<tr><th>${esc(labels.get(s.id))}<small>${esc(s.id)}</small></th><td>${esc(s.category)}</td>${links.join("")}</tr>`;
});
fs.writeFileSync("runs/compat100.html",`<!doctype html><html lang="zh"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>EasyGame · 六端回放</title>
<style>body{font:16px system-ui;color:#172c39;background:#f2f6f8;margin:4vw}
table{border-collapse:collapse;width:100%;background:white}td,th{padding:10px;text-align:left;border-bottom:1px solid #dce7eb}
thead{position:sticky;top:0;color:white;background:#18364e}a{font-weight:700;padding:5px;color:#135280}
.V{color:#057550}.AI{color:#aa4200}small{display:block;color:#597181}input{font:inherit;padding:10px;margin-bottom:12px}</style>
<h1>EasyGame · ${records.length} 款 × 六平台</h1>
<p>首轮本地交互 ${first}/${summary.total}，AI 补齐 ${counts.AI} 项。点击状态查看对应包的浏览器回放记录。</p>
<p>V ${counts.V} · 当前规则通过　C ${counts.C} · 待平台验证　AI ${counts.AI} · 模型改写后复验通过，仍待平台验证。均非上架证明。</p>
<input type="search" placeholder="搜索游戏、类别或 AI" aria-label="筛选游戏" oninput="for(const r of document.querySelectorAll('tbody tr'))r.hidden=!r.textContent.toLowerCase().includes(this.value.toLowerCase())">
<table><thead><tr><th>游戏</th><th>主类</th><th>itch.io</th><th>TapTap</th><th>B 站</th><th>YouTube</th><th>CrazyGames</th><th>Telegram</th></tr></thead><tbody>${records.join("")}</tbody></table></html>`);
}
if(process.argv[1]===fileURLToPath(import.meta.url)) main(...process.argv.slice(2));

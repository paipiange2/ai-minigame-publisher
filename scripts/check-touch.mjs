// node scripts/check-touch.mjs — independent of the corpus score.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkReplay, checkVerification } from './audit100.mjs';
import { build } from '../.agents/skills/easygame/scripts/adapt/pipeline.mjs';
import { verifyRelease } from '../.agents/skills/easygame/scripts/adapt/release.mjs';
import { inventory, read, source, write } from '../.agents/skills/easygame/scripts/adapt/snapshot.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.env.EASYGAME_LOCAL_PORT || 18473);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const model = process.env.EASYGAME_AI_MODEL || 'Qwen2.5-Coder-1.5B-Instruct';
const groups = [
  {name:'rules', platforms:['itch-io','taptap-play','bilibili-toy','crazygames','telegram-miniapp'], options:{mode:'off'}},
  {name:'migrate', platforms:['youtube-playables'], options:{mode:'migrate',model,
    baseUrl:`http://127.0.0.1:${port}/v1`,format:'compact',authorized:true}}
];
const position = {x:0.2,y:0.5}, to = {x:0.8,y:0.5};
const score = text => ({expect:'#score',text});
const time = text => ({expect:'#time',text});
const advance = (advanceMs,text) => ({advanceMs,...time(text)});
const swipe = {swipe:'canvas',position,to};
const press = {press:'canvas',key:'ArrowRight'};
const restart = {click:'button',...score('0'),requireChange:true};
const steps = [
  time('3'), score('0'),
  {...swipe,...score('2'),requireChange:true},
  {resize:{width:844,height:390},...score('2')},
  {...press,...score('3'),requireChange:true},
  advance(3000,'0'), {...swipe,...score('3')}, {...press,...score('3')},
  restart, time('3'),
  {tap:'canvas',position,...score('1'),requireChange:true},
  {resize:{width:360,height:800},...score('1')},
  {drag:'canvas',position,to,...score('2'),requireChange:true},
  {...press,...score('3'),requireChange:true}, advance(1000,'2'),
  // Restart mid-countdown twice to expose leaked intervals.
  restart, time('3'), advance(1000,'2'),
  {click:'button',...time('3'),requireChange:true}, score('0'),
  advance(1000,'2'), advance(1000,'1'), advance(1000,'0'),
  // A full board masks a missing timeout guard. Test an empty board too.
  {...swipe,...score('0')}, advance(1000,'0'), score('0'),
  {click:'button',...time('3'),requireChange:true},
  {...swipe,...score('2'),requireChange:true}, advance(1000,'2')
];
const replayOnly=process.argv[2]==="--verify";
assert.ok(!process.argv[2] || (replayOnly && process.argv[3]),"node scripts/check-touch.mjs [--verify <touch-dir>]");
fs.mkdirSync(path.join(root,'runs'),{recursive:true});
const home = replayOnly?path.resolve(process.argv[3]):fs.mkdtempSync(path.join(root,'runs/touch-'));
process.env.EASYGAME_ADAPT_HOME = home;
console.log(home);

function audit(file,target) {
  const trace = read(file);
  assert.equal(target.checks.browser.status,'passed');
  checkReplay(trace,target,steps);
  const state = {'#score':'0','#time':'3'};
  for (const s of trace.steps) {
    assert.equal(s.before,state[s.expect],`Unexpected starting value at step ${s.step}`);
    state[s.expect] = s.actual;
    if (s.click) Object.assign(state,{'#score':'0','#time':'3'});
  }
  if (target.platformId === 'youtube-playables')
    assert.equal(trace.events.filter(e => e === 'ready').length,1);
  return trace.steps.length;
}

async function run({name,platforms,options},project,tree) {
  const group = {name,platforms,rows:platforms.map(platform => ({platform,passed:false}))};
  try {
    const job = await build(project,platforms,options);
    const dir = path.join(home,'jobs',job.jobId);
    Object.assign(group,{jobId:job.jobId,releaseId:job.releaseId,usage:job.ai?.usage,
      baseline:path.join(dir,'baseline/replay.json')});
    assert.equal(job.baseline?.status,'passed',job.error?.message || job.baseline?.reason);
    group.baselineSteps = audit(group.baseline,{platformId:'source',payloadTreeSha256:tree.sha,checks:{browser:job.baseline}});
    assert.deepEqual(job.targets.map(t=>t.platformId).sort(),[...platforms].sort());
    const available = job.targets.filter(t=>['candidate','verified'].includes(t.outcome)).map(t=>t.platformId);
    const verification = available.length ? await verifyRelease(job.releaseId,available) : null;
    group.verificationId = verification?.verificationId;
    for (const row of group.rows) {
      const t = job.targets.find(t=>t.platformId===row.platform);
      Object.assign(row,{outcome:t.outcome,code:t.code,strategy:t.strategy,archiveSha256:t.archiveSha256,
        payloadTreeSha256:t.payloadTreeSha256,official:t.checks?.official,
        buildEvidence:path.join(dir,'targets',row.platform,'evidence/replay.json')});
      try {
        assert.ok(available.includes(row.platform),t.reason || t.code);
        row.evidence = path.join(verification.evidenceDir,row.platform,'replay.json');
        assert.equal(t.strategy,name);
        if (name === 'migrate') {
          assert.ok(t.attempts.some(a=>a.source==='model' && a.calls>0));
          assert.equal(t.attempts.at(-1).code,'PASSED');
          row.buildEvidence=path.join(dir,'targets',row.platform,`attempt-${t.attempts.at(-1).round}`,'evidence/replay.json');
        }
        row.buildSteps = audit(row.buildEvidence,t);
        const verified = checkVerification(verification,group.verificationId,job,t);
        row.steps = audit(row.evidence,verified);
        row.passed = true;
      } catch (error) { row.error = error.message; }
    }
  } catch (error) { group.error = error.message; }
  return group;
}
async function recheck() {
  const report=read(path.join(home,"report.json"));
  assert.deepEqual(report.steps,steps);
  assert.equal(report.groups.length,groups.length);
  assert.equal(report.summary.integrity,true);
  const results=[];
  for(const [i,group] of report.groups.entries()) {
    const {name,platforms}=groups[i];
    assert.equal(group.name,name);
    assert.deepEqual(group.rows.map(r=>r.platform),platforms);
    const verification=await verifyRelease(group.releaseId,platforms);
    assert.equal(verification.jobId,group.jobId);
    assert.equal(verification.replaySource,"release");
    const job=read(path.join(home,"jobs",verification.jobId,"job.json"));
    for(const row of group.rows) {
      assert.equal(row.passed,true);
      const target=job.targets.find(t=>t.platformId===row.platform);
      assert.equal(target.strategy,name);
      if(name==="migrate") assert.equal(target.attempts.at(-1).source,"model");
      const verified=checkVerification(verification,verification.verificationId,job,target);
      assert.equal(verified.archiveSha256,row.archiveSha256);
      const count=audit(path.join(verified.evidence,"replay.json"),verified);
      results.push({platform:row.platform,steps:count,releaseId:group.releaseId,
        verificationId:verification.verificationId,archiveSha256:row.archiveSha256});
      console.log(row.platform,count,verified.outcome);
    }
  }
  write(path.join(home,`touch-${process.platform}.json`),{os:process.platform,node:process.version,results});
}

async function main() {
const original = path.join(root,'tests/fixtures/replay-h5');
const originalHash = inventory(original).sha;
const project = path.join(home,'replay-h5');
fs.cpSync(original,project,{recursive:true});
const file = path.join(project,'publish.config.json');
const config = read(file);
config.adapt.replay = steps;
write(file,config);
const copyHash = inventory(project).sha;
const {tree,profile} = source(project);
assert.equal(tree.sha,source(original).tree.sha);
assert.equal(profile.ready,false);
const results = await Promise.all(groups.map(group=>run(group,project,tree)));
const rows = results.flatMap(g=>g.rows);
const integrity = inventory(original).sha===originalHash && inventory(project).sha===copyHash;
const summary = {integrity,total:rows.length,passed:rows.filter(r=>r.passed).length};
write(path.join(home,'report.json'),{summary,originalHash,copyHash,model,steps,groups:results});
console.log(summary);
for (const group of results) {
  if (group.error) console.error(group.name,group.error);
  for (const row of group.rows) if (row.error) console.error(row.platform,row.error);
}
if (!integrity || summary.passed!==6) process.exitCode = 1;
}

if(replayOnly) await recheck();
else await main();

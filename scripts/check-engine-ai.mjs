// Separate challenge set. Do not change the 100-game corpus or its denominator.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fingerprint } from "./compat.mjs";
import { build } from "../.agents/skills/easygame/scripts/adapt/pipeline.mjs";
import { repairReport } from "../.agents/skills/easygame/scripts/adapt/repair-report.mjs";
import { verifyRelease } from "../.agents/skills/easygame/scripts/adapt/release.mjs";
import { inventory, read, write } from "../.agents/skills/easygame/scripts/adapt/snapshot.mjs";
import { checkReplay } from "./audit100.mjs";

const cases=[
  {engine:"three",sample:"three-reef",platform:"itch-io",binding:"pieces",typo:"peices",
    listener:"canvas.addEventListener('click', e => {",line:"const hit = ray.intersectObjects(pieces.children,false)[0];"},
  {engine:"phaser",sample:"phaser-prism",platform:"taptap-play",binding:"round",typo:"roudn",
    listener:"scene.input.on('pointerdown', p => {",line:"round.play(p.x,p.y);"},
  {engine:"phaser",sample:"phaser-ballast",platform:"telegram-miniapp",binding:"round",typo:"roudn",chain:true,
    listener:"scene.input.on('pointerdown', p => {",line:"round.play(p.x,p.y);"}
];
const port=Number(process.env.EASYGAME_LOCAL_PORT||18473);
assert.ok(Number.isInteger(port) && port>0 && port<65536);
const settings={model:process.env.EASYGAME_AI_MODEL||"Qwen2.5-Coder-1.5B-Instruct",
  baseUrl:`http://127.0.0.1:${port}/v1`,format:"compact",authorized:true,mode:"repair"};
const home=fs.mkdtempSync(path.resolve("runs/engine-ai-"));
process.env.EASYGAME_ADAPT_HOME=home;
console.log(home);
const jobs=[],results=[];
for(const c of cases) {
  const {engine,sample,platform,binding,typo,line,listener}=c;
  const spec=read(`tests/compat/${engine}.json`).samples.find(s=>s.id===sample);
  assert.equal(fingerprint(spec.dir),spec.sha256);
  const game=path.join(home,sample);
  fs.cpSync(spec.dir,game,{recursive:true});
  const entry=path.join(game,"index.html"),configFile=path.join(game,"publish.config.json");
  const original=fs.readFileSync(entry,"utf8");
  for (const needle of [listener,line]) assert.equal(original.split(needle).length,2,needle);
  const html=original.replace(listener,`let previousInput=0;\n    ${listener}`).replace(line,
    `const adapted = document.querySelector('meta[name=easygame-target]');
        const current = previousInput && adapted ? ${typo} : ${binding};
        previousInput++;
        ${line.replace(binding,"current")}`);
  const injected=c.chain?html.replace(/current\.play\(p.x,p.y\);\s*paint\(\);/,
    `current.play(p.x,p.y);
        const refresh = previousInput > 2 && adapted ? paitn : paint;
        refresh();`):html;
  if(c.chain) assert.notEqual(injected,html);
  fs.writeFileSync(entry,injected);
  const config=read(configFile);
  const round=config.adapt.replay;
  assert.ok(round.length>=5 && round.at(-1).text===round[0].text);
  const steps=config.adapt.replay=[...round,...round.slice(1)];
  for(const step of steps) {
    step.timeoutMs=1800;
    if (step.click) step.requireChange=true;
    if (step.click && [round.at(-1),round.at(-2)].includes(step)) step.stableMs=120;
  }
  write(configFile,config);
  const before=inventory(game).sha;
  const job=await build(game,[platform],settings);
  jobs.push(job);
  const t=job.targets[0];
  const result={sample,engine,platform,jobId:job.jobId,releaseId:job.releaseId,passed:false};
  results.push(result);
  try {
    assert.equal(job.baseline.status,"passed");
    assert.equal(job.ai.engine,engine);
    const evidence=path.join(home,"jobs",job.jobId,"targets",platform,"evidence","replay.json");
    const failed=read(evidence);
    assert.equal(failed.error.code,"PAGE_ERROR");
    assert.ok(failed.error.message.includes(`${typo} is not defined`),failed.error.message);
    assert.equal(failed.steps[1].status,"passed");
    assert.equal(failed.steps[2].status,"failed");
    assert.equal(t.strategy,"repair",`${t.code} ${t.reason}`);
    assert.equal(t.attempts.at(-1).source,"model");
    assert.equal(t.attempts.at(-1).code,"PASSED");
    if (c.chain) {
      assert.deepEqual(t.attempts.map(a=>a.replayStep),[3,4]);
      assert.equal(t.attempts[0].advancedTo,4);
      assert.equal(t.attempts[0].code,"PAGE_ERROR");
    }
    result.repairedSteps=t.attempts.map(a=>a.replayStep);
    const payload=path.join(job.releaseDir,platform,"payload");
    const fixed=fs.readFileSync(path.join(payload,"index.html"),"utf8");
    const expected=injected.slice(injected.indexOf(listener),injected.indexOf("</script>",injected.indexOf(listener)))
      .replace(typo,binding).replace("paitn","paint");
    assert.ok(fixed.includes(expected));
    assert.deepEqual(fs.readFileSync(path.join(payload,`${engine}.min.js`)),fs.readFileSync(path.join(game,`${engine}.min.js`)));
    const verification=await verifyRelease(job.releaseId,[platform]);
    const [target]=verification.targets;
    assert.equal(target.archiveSha256,t.archiveSha256);
    assert.equal(target.checks.browser.status,"passed");
    const trace=read(path.join(target.evidence,"replay.json"));
    checkReplay(trace,target,steps);
    Object.assign(result,{passed:true,steps:trace.steps.length,rounds:2,verificationId:verification.verificationId,
      zip:t.archiveSha256,interaction:trace.steps.map(s=>s.actual)});
  } catch (err) {
    result.error=err.message.slice(0,240);
    process.exitCode=1;
  }
  assert.equal(inventory(game).sha,before);
  assert.equal(fingerprint(spec.dir),spec.sha256);
  console.log(sample,result.passed,t.code||"",result.error||"",t.attempts?.at(-1)?.diff?.slice(-260));
  write(path.join(home,"report.json"),{model:settings.model,expected:cases.length,results,metrics:repairReport(jobs)});
  if(job.ai.usage.stopped) break;
}

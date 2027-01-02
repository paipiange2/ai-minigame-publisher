import fs from "node:fs";
import path from "node:path";
import { digest, fail, read, store, write } from "./snapshot.mjs";
import { complete, excerpts } from "./model.mjs";
import { applyPatch } from "./patch.mjs";
import { isRecorded } from "./repair-report.mjs";

const ready="READY_HOOK_MISSING";
const runtime=new Set(["BROWSER_ERROR","PAGE_ERROR","RUNTIME_ERROR","JS_ERROR","BROWSER_RUNTIME","BROWSER_EXCEPTION"]);
const repeatable=new Set([ready,"REGRESSION","REPLAY_ASSERTION_FAILED","REPLAY_NO_EFFECT",
  "REPLAY_ACTION_FAILED","SDK_READY_MISMATCH","SDK_LIFECYCLE_MISMATCH",...runtime]);

function cachedPatch(filename,key) {
  try {
    const stat=fs.lstatSync(filename);
    if (!stat.isFile() || stat.size>128*1024) return;
    const record=read(filename);
    if (record.hash===digest([key,record.patch])) return record.patch;
  } catch { /* Missing or damaged caches cannot be used as verification evidence. */ }
}

function issueFor(err,mode) {
  if (mode==="migrate" && err.code===ready) return ready;
  if (runtime.has(err.code) && err.location?.file && Number.isInteger(err.location.line)) return err.code;
}

// A new failure is progress only when the previously failing input and all
// earlier assertions actually passed. The same frame on a different tick
// isn't sufficient. Only chain independent bounded edits in one excerpt.
function failedStep(dir) {
  const file=path.join(dir,"evidence","replay.json");
  if (!fs.existsSync(file)) return 0;
  const {steps,error}=read(file);
  if (error?.code!=="PAGE_ERROR" || !Array.isArray(steps) || steps.at(-1)?.status!=="failed" ||
      !steps.slice(0,-1).every(s=>s.status==="passed" && s.actual===s.text)) return 0;
  return steps.length;
}

function typeFault(message,frame) {
  if (frame.callerFile) return;
  const call=message.match(/(?:^|：)TypeError: ([a-zA-Z_$][\w$]{0,63})\.(map|join) is not a function$/);
  if (call) return {file:frame.file,line:frame.line,column:frame.column,receiver:call[1],property:call[2]};
  const property=message.match(/TypeError: Cannot read properties of undefined \(reading '([a-zA-Z_$][\w$]{0,63})'\)$/)?.[1];
  if (!property) return;
  return {file:frame.file,line:frame.line,column:frame.column,property,
    callerLine:frame.callerLine,callerColumn:frame.callerColumn};
}

function typeDetail({receiver,property}) {
  if (receiver) return `${receiver}.${property} is not a function`;
  if (property) return `Cannot read properties of undefined (reading '${property}')`;
}

function nextFault(err,input,dest,location,edits,scope,previousStep) {
  const frame=err.location;
  const missing=err.message.match(/ReferenceError: ([a-zA-Z_$][\w$]{2,63}) is not defined$/)?.[1];
  if (!previousStep || err.code!=="PAGE_ERROR" || frame?.file!==location.file || frame.callerFile) return;
  const step=failedStep(dest);
  if (step<=previousStep) return;
  let pos=frame;
  if (frame.file==="index.html") {
    let html=fs.readFileSync(path.join(input,frame.file),"utf8");
    for(const e of edits) html=html.replace(e.before,()=>e.after);
    pos=originalLocation(frame,html,fs.readFileSync(path.join(dest,"work",frame.file),"utf8"));
  }
  const raw=scope.snippet.split("\n")[pos.line-scope.startLine];
  if (!raw || edits.some(e=>e.before===raw)) return;
  const target=missing?{file:pos.file,line:pos.line,column:pos.column,missing}:typeFault(err.message,pos);
  if (!target) return;
  // Keep follow-ups within the initially disclosed span, even when the
  // second diagnostic is close to the edge of the snippet.
  const [source]=excerpts(input,[target.file],target,true,scope);
  if(source.fix) {
    const row=scope.snippet.split("\n")[source.fix.line-scope.startLine];
    if (!row || edits.some(e=>e.before===row)) return;
  }
  return {step,target,source};
}

// Standard H5 adapters insert a head fragment, sometimes including newlines.
// Only project coordinates back when removing exactly one insertion restores
// the complete input. Generated code and legacy rewrites are not repair sites.
export function originalLocation(location,source,output) {
  const name="index.html";
  const caller=location.callerFile??location.file;
  if (location.file!==name && caller!==name) return location;
  const before=source.replace(/\r\n?/g,"\n"),after=output.replace(/\r\n?/g,"\n");
  if (before===after) return location;
  const delta=after.length-before.length;
  let start=0;
  while(start<before.length && before[start]===after[start]) start++;
  const reject=()=>fail("NO_SAFE_CONTEXT","无法将平台注入位置安全映射到原始脚本");
  if (delta<=0 || before.slice(start)!==after.slice(start+delta)) reject();
  const lines=after.split("\n");
  function position(line,column) {
    if (!Number.isInteger(line) || line<1 || line>lines.length ||
        !Number.isInteger(column) || column<1 || column>lines[line-1].length+1) reject();
    const offset=lines.slice(0,line-1).reduce((n,s)=>n+s.length+1,0)+column-1;
    if (offset<start) return {line,column};
    if (offset<start+delta) reject();
    const left=before.slice(0,offset-delta);
    return {line:left.split("\n").length,column:left.length-left.lastIndexOf("\n")};
  }
  const result={...location};
  if (location.file===name) Object.assign(result,position(location.line,location.column));
  if (caller===name && location.callerLine) {
    const mapped=position(location.callerLine,location.callerColumn);
    result.callerLine=mapped.line;
    result.callerColumn=mapped.column;
  }
  return result;
}

// Each attempt starts from the pristine snapshot. Only the winning directory
// is handed to the release writer; even a partially applied edit is disposable.
export async function attemptTarget({job,t,out,input,checkCancel,settings,validate,notify,config}) {
  const {ai}=job;
  try { return await validate(out); }
  catch (original) {
    const issue=issueFor(original,ai?.mode);
    if (!ai || ai.mode==="off" || !issue) throw original;
    if (job.baseline?.status!=="passed") fail("BASELINE_REQUIRED","自动改写需要原版通过交互回放");
    if (ai.usage.stopped) fail(ai.usage.stopped,"本批已暂停模型调用");
    const attempts=t.attempts=[];
    const patches=new Set(), failures=new Map();
    let frame=issue!==ready && original.location;
    if (frame && [frame.file,frame.callerFile].includes("index.html")) {
      frame=originalLocation(frame,fs.readFileSync(path.join(input,"index.html"),"utf8"),
        fs.readFileSync(path.join(out,"work","index.html"),"utf8"));
    }
    let location=frame ? {file:frame.file,line:frame.line,callerLine:frame.callerLine}:undefined;
    let errorType=original.message.match(/\b(?:Reference|Syntax|Type|Range)Error\b/)?.[0];
    let detail=original.message.match(/Cannot read properties of (?:undefined|null) \(reading '(?:classList|style|dataset|width|height|value|textContent|getContext|addEventListener)'\)/)?.[0];
    // A rejected save or a parser error is not permission to replace the
    // throwing line. Keep the original evidence, including the replay step.
    if (location && settings.format==="compact" && !["ReferenceError","TypeError"].includes(errorType))
      throw original;
    if (location && settings.format==="compact" && errorType==="ReferenceError") {
      const missing=original.message.match(/ReferenceError: ([a-zA-Z_$][\w$]{2,63}) is not defined$/)?.[1];
      if (!missing || !ai.files.includes(location.file)) fail("NO_SAFE_CONTEXT","无法确定未定义的入口变量");
      location={file:location.file,line:location.line,column:frame.column,missing};
    } else if (location && frame.callerFile) {
      // A frame in a different module must never be interpreted as a line in
      // the failing module. Do not transmit the imported source or its stack.
      delete location.callerLine;
      if (settings.format==="compact") {
        const {callerFile,callerLine}=frame;
        if (!ai.files.includes(callerFile) || !detail?.includes("undefined") || errorType!=="TypeError")
          fail("NO_SAFE_CONTEXT","跨模块错误无法定位到可修复的入口调用");
        location={file:callerFile,line:callerLine,importedCall:frame.file};
      }
    } else if (location && settings.format==="compact" && errorType==="TypeError") {
      location=typeFault(original.message,frame);
      if (!location) fail("NO_SAFE_CONTEXT","无法安全定位此类型错误");
      detail=typeDetail(location);
    }
    let sources=excerpts(input,ai.files,location,settings.format==="compact");
    const initial=sources[0];
    let previousStep=location?.missing || location?.property ? failedStep(out) : 0;
    let retained=[];
    const files=[...new Set(sources.map(s=>s.file))];
    const key=digest([settings.format==="compact"?"compact-v6":"patch-v2",job.planId,t.platformId,issue,location,errorType,detail,sources,settings.baseUrl,settings.model]);
    const file=path.join(store(),"patches",key+".json");
    const cached=job.planId && cachedPatch(file,key);
    for (let round=cached?0:1;round<=ai.attempts;round++) {
      checkCancel();
      const taskId=`${job.jobId}:${t.platformId}:${round}`;
      const task={taskId,issue,platform:t.platformId,version:t.adapterVersion,location,errorType,detail,sources,
        prior:attempts.map(a=>({code:a.code,fingerprint:a.fingerprint})),
        reproduction:{baseline:"passed",actions:config.adapt?.replay?.map(s=>Object.keys(s)) || ["start","play","restart"]},
        expectation:"Preserve the original interactions and title. Platform callbacks must occur once."};
      const started=performance.now(), callsBefore=ai.usage.calls;
      const entry={round,taskId,issue,cached:round===0,
        source:round===0?"cache":isRecorded(settings)?"recorded":"model"};
      if (sources[0].fix) entry.operation=sources[0].fix.kind;
      else if (location?.missing) entry.operation="binding";
      else if (location?.importedCall) entry.operation="element";
      else if (issue===ready) entry.operation="ready";
      attempts.push(entry);
      const dest=path.join(out,`attempt-${round}`);
      let patch;
      try {
        notify("repairing");
        patch=round===0 ? {...cached,taskId} : await complete(settings,ai,ai.usage,task,entry,checkCancel);
        checkCancel();
        if (!Array.isArray(patch?.edits)) fail("PATCH_SCHEMA","模型补丁缺少编辑列表");
        if (retained.length) patch={...patch,edits:[...retained,...patch.edits]};
        if (previousStep) entry.replayStep=previousStep;
        entry.patchSha256=digest(patch.edits.map(e=>[e?.file,e?.before,e?.after]));
        if (patches.has(entry.patchSha256)) fail("REPAIR_EXHAUSTED","模型重复返回相同改动");
        patches.add(entry.patchSha256);
        for (const e of patch.edits) {
          if (!sources.some(s=>s.file===e?.file && typeof e.before==="string" && s.snippet.includes(e.before))) {
            fail("PATCH_RANGE","补丁超出已发送的范围");
          }
        }
        fs.mkdirSync(dest);
        const work=path.join(dest,"work");
        fs.cpSync(input,work,{recursive:true});
        const edit=applyPatch(work,patch,{taskId,issue,files});
        entry.diff=edit.diff;
        entry.parser=edit.parser;
        if (issue===ready && !patch.edits.some(e=>e.after.includes("easygame:ready"))) {
          fail(ready,"缺少必要的就绪事件");
        }
        const result=await validate(dest,true);
        if (result.result.status!=="passed") fail("REGRESSION","修改后缺少有效的交互证据");
        entry.code="PASSED";
        write(path.join(dest,"patch.json"),patch);
        if (round && job.planId && !retained.length) {
          try { write(file,{patch,hash:digest([key,patch])}); } catch { entry.cacheWrite="failed"; }
        }
        t.strategy=issue===ready?"migrate":"repair";
        t.blockers=[];
        t.readiness="ready";
        return result;
      } catch (err) {
        entry.code=err.code || "REPAIR_FAILED";
        entry.fingerprint=digest([t.platformId,entry.code,err.location,err.message.replace(/\d+/g,"#").slice(0,300)]);
        if (["MODEL_QUOTA","MODEL_OFFLINE","MODEL_TIMEOUT","AI_BUDGET"].includes(err.code)) ai.usage.stopped=err.code;
        if (err.code==="CANCELLED") throw err;
        if (round===0 && (repeatable.has(err.code)||err.code?.startsWith("PATCH_"))) continue;
        if (ai.usage.stopped || !repeatable.has(err.code)) throw err;
        if (previousStep && entry.diff && round<ai.attempts && err.code==="PAGE_ERROR") {
          const next=nextFault(err,input,dest,location,patch.edits,initial,previousStep);
          if (next) {
            retained=patch.edits;
            entry.advancedTo=next.step;
            previousStep=next.step;
            location=next.target;
            errorType=location.missing?"ReferenceError":"TypeError";
            detail=typeDetail(location);
            sources=[next.source];
            continue;
          }
        }
        // Retrying the same one-choice operation cannot cure a rejected
        // loader, a new error in the same step, or a failed assertion.
        if (["bind","await","awaitAll"].includes(entry.operation) && entry.diff) fail("REPAIR_EXHAUSTED","修复后回放未通过，已保留失败证据");
        const n=(failures.get(entry.fingerprint)||0)+1;
        failures.set(entry.fingerprint,n);
        if (n>=2 || round===ai.attempts) fail("REPAIR_EXHAUSTED","自动修复未通过回放，保留原版与上次可用版本");
      } finally {
        // Includes patch application and replay. A budget reservation isn't provider usage.
        entry.durationMs=Math.round(performance.now()-started);
        entry.calls=ai.usage.calls-callsBefore;
        entry.tokens??=entry.calls ? null : 0;
        if (!entry.cached && !entry.calls) entry.source="not_called";
      }
    }
  }
}

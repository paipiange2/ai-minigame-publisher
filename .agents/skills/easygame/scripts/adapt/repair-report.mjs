import { pathToFileURL } from "node:url";
import { read } from "./snapshot.mjs";

// Only public vocabulary may become a group key. Never copy diagnostics, model
// names, diffs, file names, or arbitrary job metadata into the report.
const platforms=["itch-io","taptap-play","bilibili-toy","youtube-playables","crazygames","telegram-miniapp"];
const engines=["vanilla","three","three.js","threejs","phaser","cocos","pixi","pixi.js","unity"];
const operations=["await","awaitAll","bind","binding","element","ready"];
const issues=["READY_HOOK_MISSING","BROWSER_ERROR","PAGE_ERROR","RUNTIME_ERROR","JS_ERROR",
  "BROWSER_RUNTIME","BROWSER_EXCEPTION"];
const results=[...issues,"PASSED","REGRESSION","REPLAY_ASSERTION_FAILED","REPLAY_NO_EFFECT",
  "REPLAY_ACTION_FAILED","SDK_READY_MISMATCH","SDK_LIFECYCLE_MISMATCH","REPAIR_EXHAUSTED",
  "REPAIR_FAILED","MODEL_QUOTA","MODEL_OFFLINE","MODEL_TIMEOUT","MODEL_RESPONSE_LIMIT",
  "INVALID_JSON","AI_BUDGET","BAD_PROVIDER","CANCELLED","NO_SAFE_CONTEXT","PATCH_CONTEXT","PATCH_FILE",
  "PATCH_HTML","PATCH_LIMIT","PATCH_MATCH","PATCH_OVERLAP","PATCH_RANGE","PATCH_REVIEW",
  "PATCH_SCHEMA","PATCH_SCOPE","PATCH_STALE","PATCH_SYNTAX","BLANK_SCREEN","MISSING_RESOURCE",
  "RESOURCE_ERROR","NETWORK_BLOCKED","TIMER_MISMATCH","FRAME_MISSING","STORAGE_SNAPSHOT_FAILED","STORAGE_ASSERTION_FAILED",
  "BROWSER_QUOTA_EXCEEDED"];
const label=(value,allowed)=>allowed.includes(value)?value:"unknown";
const count=n=>Number.isSafeInteger(n) && n>=0;

// The existing test provider identifies itself as local-replay. Loopback alone
// is not evidence of a simulation: real local models also use it.
export function isRecorded(value) {
  return value.recorded===true || ["mock","recorded","replay","simulated"].includes(value.source) ||
    (typeof value.model==="string" && /(?:^|[-_/.])(?:mock|recorded|replay|simulated)(?:$|[-_/.])/i.test(value.model));
}

function normalize(a) {
  const cached=a.cached===true || a.round===0;
  const source=cached?"cache":a.calls===0 || a.source==="not_called"?"not_called":
    isRecorded(a)?"recorded":a.source==="model"?"model":"unknown";
  // Old complete() sets inputSha256/reserved only after passing the call gate.
  const calls=cached || source==="not_called"?0:count(a.calls)?a.calls:
    a.inputSha256 || a.reserved>0 || a.tokens>0 || a.model ? 1 : null;
  return {source,calls,code:label(a.code,results),operation:label(a.operation,operations),
    advanced:a.code==="PAGE_ERROR" && count(a.replayStep) && a.replayStep>0 &&
      count(a.advancedTo) && a.advancedTo>a.replayStep,
    tokens:calls===0?0:count(a.tokens)?a.tokens:null,
    durationMs:Number.isFinite(a.durationMs) && a.durationMs>=0?a.durationMs:null};
}

function distribution(values) {
  const sorted=values.filter(v=>v!==null).sort((a,b)=>a-b);
  const percentile=p=>sorted[Math.ceil(sorted.length*p/100)-1]??null;
  return {samples:sorted.length,p50:percentile(50),p95:percentile(95)};
}

function summarize(rows) {
  const attempts=rows.flatMap(r=>r.attempts);
  const firstPassed=rows.filter(r=>r.attempts[0].code==="PASSED").length;
  const finalPassed=rows.filter(r=>r.attempts.at(-1).code==="PASSED").length;
  const rate=n=>rows.length?n/rows.length:null;
  return {
    entered:rows.length,firstPassed,finalPassed,firstPassRate:rate(firstPassed),finalPassRate:rate(finalPassed),
    attempts:attempts.length,calls:attempts.reduce((n,a)=>n+(a.calls??0),0),
    unknownCallAttempts:attempts.filter(a=>a.calls===null).length,
    tokens:attempts.reduce((n,a)=>n+(a.tokens??0),0),
    missingTokenAttempts:attempts.filter(a=>a.tokens===null).length,
    durationMs:distribution(attempts.map(a=>a.durationMs)),
    repairDurationMs:distribution(rows.map(({attempts})=>attempts.some(a=>a.durationMs===null)
      ? null : attempts.reduce((n,a)=>n+a.durationMs,0)))
  };
}

function group(rows,key,aggregate=summarize) {
  const groups=new Map();
  for (const row of rows) {
    const id=key(row);
    if (!groups.has(id)) groups.set(id,[]);
    groups.get(id).push(row);
  }
  return Object.fromEntries(Array.from(groups,([id,items])=>[id,aggregate(items)]));
}

function breakdown(rows) {
  // Count operations per attempt. Advancing to a later failing step must
  // never be confused with a successful end-to-end verification.
  const byOperation=group(rows.flatMap(r=>r.attempts),a=>a.operation,attempts=>({
    attempts:attempts.length,advanced:attempts.filter(a=>a.advanced).length,
    passed:attempts.filter(a=>a.code==="PASSED").length,
    calls:attempts.reduce((n,a)=>n+(a.calls??0),0),tokens:attempts.reduce((n,a)=>n+(a.tokens??0),0),
    missingTokenAttempts:attempts.filter(a=>a.tokens===null).length
  }));
  return {byPlatform:group(rows,r=>r.platform),byIssue:group(rows,r=>r.issue),
    byOperation,byEngine:group(rows,r=>r.engine),byFirstResult:group(rows,r=>r.attempts[0].code),
    byFinalResult:group(rows,r=>r.attempts.at(-1).code)};
}

// One denominator per job target, including failures and interrupted attempts.
// Source cohorts count a target once per source: a rejected cache followed by
// model success contributes a cache failure and a first-round model success.
export function repairReport(jobs) {
  const rows=[], cohorts=[];
  let restored=0,notAttempted=0;
  for (const job of Array.isArray(jobs)?jobs:[jobs]) {
    if (!Array.isArray(job?.targets)) continue;
    for (const t of job.targets) {
      if (t?.restoredFrom) { restored++; continue; }
      const entries=Array.isArray(t?.attempts)?t.attempts.filter(a=>a && typeof a==="object" && !Array.isArray(a)):[];
      if (!entries.length) { notAttempted++; continue; }
      const attempts=entries.map(normalize);
      const engine=job.ai?.engine??job.profile?.engine;
      const row={platform:label(t.platformId,platforms),issue:label(entries[0].issue,issues),
        engine:label(typeof engine==="string"?engine.toLowerCase():null,engines),attempts};
      rows.push(row);
      for (const source of new Set(attempts.map(a=>a.source))) {
        cohorts.push({...row,source,attempts:attempts.filter(a=>a.source===source)});
      }
    }
  }
  return {schemaVersion:1,notAttempted,restored,total:summarize(rows),...breakdown(rows),
    bySource:group(cohorts,r=>r.source,items=>({...summarize(items),...breakdown(items)}))};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const files=process.argv.slice(2);
  if (!files.length || files.includes("--help")) {
    console.error("Usage: node repair-report.mjs job.json [other/job.json ...]");
    if (!files.length) process.exitCode=2;
  } else {
    try {
      const jobs=files.map(file=>read(file));
      console.log(JSON.stringify(repairReport(jobs),null,2));
    } catch {
      // JSON parse errors can contain fragments of the original file.
      console.error("无法读取任务，请检查 job.json 文件及 JSON 格式。");
      process.exitCode=1;
    }
  }
}

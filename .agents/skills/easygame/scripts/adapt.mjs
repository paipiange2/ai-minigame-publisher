#!/usr/bin/env node
import { parseArgs } from "node:util";
import { plan } from "./adapt/plan.mjs";
import { jobStatus, cancel } from "./adapt/jobs.mjs";
import { build, runJob, resumeJob } from "./adapt/pipeline.mjs";
import { fail } from "./adapt/snapshot.mjs";
import { policy, settingsFromEnv, sourceScope } from "./adapt/model.mjs";
import { verifyRelease } from "./adapt/release.mjs";
import { pruneAdaptStore } from "./adapt/gc.mjs";

async function main() {
  const {positionals:[command,input],values} = parseArgs({allowPositionals:true,options:{
    platforms:{type:"string"},json:{type:"boolean"},ai:{type:"string",default:"off"},
    "allow-source":{type:"boolean"},"max-calls":{type:"string"},"max-tokens":{type:"string"},
    "max-attempts":{type:"string"},"timeout-ms":{type:"string"},
    "keep-releases":{type:"string"},"max-age-days":{type:"string"},
    "clear-cache":{type:"boolean"},apply:{type:"boolean"}
  }});
  if (command==="gc") {
    return pruneAdaptStore({
      keepReleases: values["keep-releases"] !== undefined ? Number(values["keep-releases"]) : 10,
      maxAgeDays: values["max-age-days"] !== undefined ? Number(values["max-age-days"]) : 7,
      clearCache: Boolean(values["clear-cache"]),
      apply: Boolean(values.apply)
    });
  }
  const ai=policy(values.ai,{calls:values["max-calls"],tokens:values["max-tokens"],
    attempts:values["max-attempts"],timeout:values["timeout-ms"]});
  const options={...ai,...settingsFromEnv(),authorized:values["allow-source"]};
  const selected=values.platforms?.split(",");
  if (command==="plan") {
    const {src,report}=plan(input,selected);
    const includeImports = ai.mode === "migrate" && report.targets.some(t => ["wechat-minigame", "douyin-xiaozhan"].includes(t.platformId));
    if (ai.mode!=="off") report.ai={...ai,files:sourceScope(src, includeImports)};
    return report;
  }
  if (command==="build") return build(input,selected,options);
  if (command==="status") return jobStatus(input);
  if (command==="worker") {
    let data="";
    for await (const chunk of process.stdin.setEncoding("utf8")) data+=chunk;
    return runJob(input,JSON.parse(data||"{}"));
  }
  if (command==="cancel") {cancel(input,selected); return jobStatus(input);}
  if (command==="verify") return verifyRelease(input,selected);
  if (command==="resume") return resumeJob(input,options);
  if (command==="retry") {
    const prev=jobStatus(input);
    if (prev.status==="running") fail("ALREADY_STARTED","任务仍在执行");
    const targets = selected || prev.targets.filter(t=>!["verified","candidate"].includes(t.outcome)).map(t=>t.platformId);
    if (!targets.length || targets.some(id=>!prev.targets.some(t=>t.platformId===id))) fail("BAD_PLATFORM","没有可重试的目标");
    if (plan(prev.project,prev.targets.map(t=>t.platformId)).report.planId!==prev.planId) fail("PLAN_STALE","原始工程已变化，请重新构建");
    return build(prev.project,targets,options);
  }
  fail("USAGE","adapt.mjs plan|build <工程> [--platforms id,id] [--ai off|repair|migrate --allow-source] | status|cancel|retry|resume <jobId> | verify <releaseId> | gc [--keep-releases 10] [--max-age-days 7] [--clear-cache] [--apply]");
}
try {
  const result = await main();
  console.log(JSON.stringify(result,null,2));
  process.exitCode = ({partial:3,failed:5,cancelled:130})[result.status] ?? 0;
} catch(err) {
  console.log(JSON.stringify({ok:false,code:err.code,error:err.message}));
  process.exitCode=2;
}

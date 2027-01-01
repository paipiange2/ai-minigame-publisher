import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { record, write, read, fail, store } from "./snapshot.mjs";

export function createJob(project, report, ai) {
  const jobId = "job_" + randomUUID();
  const dir = record("jobs",jobId);
  const job = {jobId, createdAt:new Date().toISOString(), project:fs.realpathSync(project), status:"queued", seq:0, ...report, ai,
    targets:report.targets.map(t=>({...t, phase:"planned", outcome:"pending"}))};
  write(path.join(dir,"job.json"),job);
  return job;
}
export function jobStatus(id) {
  const dir=record("jobs",id);
  const job=read(path.join(dir,"job.json"));
  if (job.status==="running") {
    const worker=path.join(dir,"worker");
    const pid=fs.existsSync(worker)?Number(fs.readFileSync(worker,"utf8")):0;
    let alive=Number.isSafeInteger(pid) && pid>0;
    if (alive) {
      try { process.kill(pid,0); } catch(err) { if(err.code==="ESRCH") alive=false; }
    }
    if (!alive) {
      job.status="interrupted";
      job.error="本地进程已结束，可从最近一次完整检查点恢复。";
    }
  }
  return job;
}

export function recentJobs(project) {
  const root=path.join(store(),"jobs");
  if (!fs.existsSync(root)) return [];
  const real=fs.realpathSync(project);
  const items=[];
  for (const entry of fs.readdirSync(root,{withFileTypes:true})) {
    if (!entry.isDirectory() || !/^job_[a-f0-9-]{36}$/.test(entry.name)) continue;
    try {
      const file=path.join(root,entry.name,"job.json");
      const stat=fs.lstatSync(file);
      if (!stat.isFile()) continue;
      const j=jobStatus(entry.name);
      if (j.project!==real || j.jobId!==entry.name) continue;
      items.push({jobId:j.jobId,releaseId:j.releaseId,status:j.status,planId:j.planId,
        platforms:j.targets.map(t=>t.platformId),at:stat.mtime.toISOString()});
    } catch { /* Skip incomplete or damaged metadata, never mount its release. */ }
  }
  return items.sort((a,b)=>b.at.localeCompare(a.at)).slice(0,20);
}
export function cancel(id, platforms) {
  const job = jobStatus(id);
  const selected = platforms ?? job.targets.map(t=>t.platformId);
  if (!Array.isArray(selected) || selected.some(p=>!job.targets.some(t=>t.platformId===p))) fail("BAD_PLATFORM","无效的取消目标");
  for (const p of selected) write(path.join(record("jobs",id),p+".cancel"),true);
}
export function progress(job, target, phase) {
  const dir = record("jobs",job.jobId);
  if (target) target.phase = phase;
  const entry = {seq:++job.seq, at:new Date().toISOString(), platformId:target?.platformId, phase, outcome:target?.outcome,
    elapsedMs:Date.now()-Date.parse(job.createdAt),attempt:target?.attempts?.at(-1)?.round,sha256:target?.archiveSha256};
  fs.appendFileSync(path.join(dir,"events.ndjson"),JSON.stringify(entry)+"\n");
  write(path.join(dir,"job.json"),job);
}

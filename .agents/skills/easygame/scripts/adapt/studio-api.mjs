import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { plan, ids } from "./plan.mjs";
import { createJob, jobStatus, progress, cancel, recentJobs } from "./jobs.mjs";
import { record, read, digest, inventory, fail } from "./snapshot.mjs";
import { policy, provider, sourceScope } from "./model.mjs";
import { verifyRelease } from "./release.mjs";
import { pruneAdaptStore } from "./gc.mjs";

const worker = fileURLToPath(new URL("../adapt.mjs", import.meta.url));
const active = job => ["queued", "running"].includes(job.status);

function launch(job, settings={}) {
  function onExit() {
    const current = jobStatus(job.jobId);
    if (!active(current)) return;
    current.status = "interrupted";
    current.error = "适配进程意外退出，请重试。";
    for (const t of current.targets) {
      if (t.outcome === "pending" || t.phase !== "finished") {
        Object.assign(t, { phase: "finished", outcome: "failed", reason: current.error });
      }
    }
    progress(current, null, "interrupted");
  }
  try {
    const child = spawn(process.execPath, [worker, "worker", job.jobId, "--json"], {
      stdio: ["pipe","ignore","ignore"], windowsHide: true, timeout: 15 * 60_000
    });
    child.stdin.on("error",()=>{});
    child.stdin.end(JSON.stringify(settings));
    child.once("error", () => {}); // close also fires after a spawn error
    child.once("close", () => {
      try { onExit(); } catch (err) { console.error("Studio worker:", err.message); }
    });
  } catch { onExit(); }
}

// Capabilities belong to this Studio workspace, never to arbitrary IDs on disk.
export function createAdaptApi({ project, previewOrigin, readRequestBody, sendJson, modelSettings, resolveServedFile }) {
  const plans = new Map(), requests = new Map(), jobs = new Set(), releases = new Map();
  function owned(id) {
    if (!jobs.has(id)) fail("NOT_FOUND", "找不到当前工作区的任务");
    return jobStatus(id);
  }
  function release(id) {
    const expected = releases.get(id);
    if (!expected) fail("NOT_FOUND", "找不到当前工作区的版本");
    const data = read(path.join(record("releases", id), "release.json"));
    if (digest(data) !== expected) fail("CHANGED", "版本清单已变化");
    return data;
  }
  function target(id, platform) {
    const t = release(id).targets.find(t => t.platformId === platform);
    if (!t || !ids.includes(platform)) fail("NOT_FOUND", "此平台没有产物");
    return t;
  }
  function preview(id, platform, name) {
    const t = target(id, platform);
    if (name.split(/[\\/]/).some(s => !s || s.startsWith(".") || s.includes(":"))) return null;
    const root = path.join(record("releases", id), platform, "payload");
    if (fs.realpathSync(root) !== root || fs.realpathSync(path.join(root, name)) !== path.join(root, name)) return null;
    if (name === "index.html" && inventory(root).sha !== t.payloadTreeSha256) return null;
    return resolveServedFile(root, name);
  }
  async function handle(req, res, url) {
    const send = (status, data) => sendJson(res, status, { ok: status < 400, ...data });
    const route = url.pathname.slice("/api/adapt/".length);
    const post = req.method === "POST";
    const body = post ? JSON.parse(await readRequestBody(req, 65536) || "{}") : {};
    const jobRoute = route.match(/^jobs\/([^/]+)(?:\/(cancel|retry|resume))?$/);
    const relRoute = route.match(/^releases\/([^/]+)(?:\/(verify|targets\/([^/]+)\/download))?$/);
    try {
      if (req.method==="GET" && route==="history") {
        const name=url.searchParams.get("projectName");
        if (!name||path.isAbsolute(name)) fail("BAD_PROJECT","无效工程");
        const dir=project(name),items=recentJobs(dir);
        const current=new Map();
        for (const item of items) {
          jobs.add(item.jobId);
          const key=item.platforms.join(",");
          if (!current.has(key)) {
            try { current.set(key,plan(dir,item.platforms).report.planId); }
            catch { current.set(key,null); }
          }
          item.stale=current.get(key)!==item.planId;
        }
        return send(200,{items});
      }
      if (post && route === "gc") {
        const result = pruneAdaptStore({
          keepReleases: body.keepReleases ?? 10,
          maxAgeDays: body.maxAgeDays ?? 7,
          clearCache: body.clearCache === true,
          apply: body.confirm === true
        });
        return send(200, result);
      }
      if (post && route === "plan") {
        if (!body.projectName || path.isAbsolute(body.projectName)) fail("BAD_PROJECT", "请先选择工作区内的项目");
        const dir = project(body.projectName);
        const { report,src } = plan(dir, body.platforms);
        const ai=policy(body.aiMode, {calls:body.maxCalls,tokens:body.maxTokens});
        let binding;
        if (ai.mode!=="off") {
          const settings=modelSettings();
          const {origin,model,address}=provider(settings);
          const includeImports = ai.mode === "migrate" && report.targets.some(t => ["wechat-minigame", "douyin-xiaozhan"].includes(t.platformId));
          report.ai={...ai,origin,model,format:settings.format==="compact"?"compact":"patch",files:sourceScope(src, includeImports)};
          binding=digest([address,model,settings.format]);
          report.planId=digest([report.planId,report.ai,binding]);
        }
        const expiresAt = Date.now() + 10 * 60_000;
        if (plans.size >= 128) plans.delete(plans.keys().next().value);
        plans.set(report.planId, { dir, platforms: report.targets.map(t => t.platformId), expiresAt, ai,binding,scope:report.ai });
        return send(200, { ...report, expiresAt });
      }
      if (post && jobRoute?.[2] === "cancel") {
        const job = owned(jobRoute[1]);
        const platforms = body.platforms ?? job.targets.filter(t => t.phase !== "finished").map(t => t.platformId);
        cancel(job.jobId, platforms);
        return send(202, { jobId: job.jobId, platforms });
      }
      if (post && relRoute?.[2] === "verify") {
        const rel=release(relRoute[1]);
        return send(200,await verifyRelease(rel.releaseId,body.platforms));
      }
      if (post && (route === "jobs" || ["retry","resume"].includes(jobRoute?.[2]))) {
        const key = JSON.stringify([route, body.requestId,body.planId,body.platforms]);
        if (body.requestId && requests.has(key)) {
          const { jobId, status } = owned(requests.get(key));
          return send(202, { jobId, status });
        }
        let entry = plans.get(body.planId), expected = body.planId, subset,resumeFrom;
        if (route !== "jobs") {
          const old = owned(jobRoute[1]);
          if (active(old)) fail("ALREADY_STARTED","任务仍在执行");
          entry = { dir: old.project, platforms: old.targets.map(t => t.platformId) };
          expected = old.planId;
          const allowed = old.targets;
          if (jobRoute[2]==="resume") {
            if (old.releaseId) fail("ALREADY_SEALED","请仅重试失败端");
            resumeFrom=old.jobId;
            subset=entry.platforms;
          } else subset = body.platforms ?? allowed.filter(t => !["candidate","verified"].includes(t.outcome)).map(t => t.platformId);
          if (!Array.isArray(subset) || subset.some(p => !allowed.some(t => t.platformId === p))) fail("BAD_PLATFORM", "无效的重试目标");
        }
        if (!entry || entry.expiresAt < Date.now()) fail("PLAN_STALE", "请重新生成计划");
        const { report } = plan(entry.dir, entry.platforms);
        let settings;
        if (entry.binding) {
          if (body.allowSource!==true) fail("AI_CONSENT","请先授权发送本次计划内的脚本片段");
          settings={...modelSettings(),authorized:true};
          const {address,model}=provider(settings);
          if (entry.binding!==digest([address,model,settings.format])) fail("PLAN_STALE","模型配置已变化，请重新查看计划");
        }
        const actual=entry.binding?digest([report.planId,entry.scope,entry.binding]):report.planId;
        if (actual !== expected) fail("PLAN_STALE", "工程已变化，请重新生成计划");
        const next=subset ? plan(entry.dir, subset).report : report;
        const job = createJob(entry.dir, {...next,resumeFrom},entry.ai);
        if (entry.binding) plans.delete(body.planId);
        jobs.add(job.jobId);
        if (body.requestId) requests.set(key, job.jobId);
        launch(job,settings);
        return send(202, { jobId: job.jobId, status: job.status });
      }
      if (req.method === "GET" && jobRoute && !jobRoute[2]) {
        const job = owned(jobRoute[1]);
        const after = Number(url.searchParams.get("after"));
        const file = path.join(record("jobs", job.jobId), "events.ndjson");
        const events = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").slice(0, -1)
          .map(line => JSON.parse(line)).filter(e => e.seq > after && e.seq <= job.seq) : [];
        if (job.releaseId) releases.set(job.releaseId, job.releaseDigest);
        return send(200, { ...job, events, lastSeq: job.seq });
      }
      if (req.method === "GET" && relRoute && !relRoute[2]) {
        const data = release(relRoute[1]);
        const origin = await previewOrigin();
        const targets = data.targets.map(t => ({
          ...t,
          previewUrl: ["douyin-xiaozhan", "wechat-minigame"].includes(t.platformId) ? null : `${origin}/releases/${data.releaseId}/${t.platformId}/index.html`,
          downloadUrl: `/api/adapt/releases/${data.releaseId}/targets/${t.platformId}/download`
        }));
        return send(200, { ...data, targets });
      }
      if (req.method === "GET" && relRoute?.[3]) {
        const [, id, , platform] = relRoute;
        const t = target(id, platform);
        const file = resolveServedFile(record("releases", id), `${platform}/game.zip`);
        if (!file) fail("NOT_FOUND", "找不到归档");
        const bytes = await fs.promises.readFile(file);
        if (digest(bytes) !== t.archiveSha256) fail("CHANGED", "归档摘要不匹配，请重新构建");
        res.writeHead(200, { "Content-Type": "application/zip", "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff", "Content-Disposition": `attachment; filename="${platform}.zip"` });
        return res.end(bytes);
      }
      return send(404, { error: "未知适配操作" });
    } catch (err) {
      const status = err.code === "NOT_FOUND" ? 404 : ["PLAN_STALE", "CHANGED"].includes(err.code) ? 409 : 400;
      return send(status, { code: err.code, error: err.message });
    }
  }
  return { handle, preview, release };
}

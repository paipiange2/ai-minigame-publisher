import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createZipFromDir } from "../publish.mjs";
import { plan, transform } from "./plan.mjs";
import { progress, createJob, jobStatus } from "./jobs.mjs";
import { snapshot, record, read, write, inventory, digest, fail, move } from "./snapshot.mjs";
import { checkAssets, unpackCandidate, openBrowser, replay } from "./validate.mjs";
import { attemptTarget } from "./repair.mjs";
import { engineHint, policy, sourceScope } from "./model.mjs";
import { buildAndValidateDouyin, checkDouyinPackageStructure, findDouyinCli, unpackDouyinZip, verifyDouyinZip } from "./douyin.mjs";
import { buildAndValidateWechat, findWechatCli, unpackWechatZip, verifyWechatPayload } from "./wechat.mjs";
import { auditXiaohongshuPayload, packXiaohongshuWork, transformXiaohongshu } from "./xiaohongshu.mjs";
import { canAiMigrateDedicated, migrateCanvas2dForDedicated } from "./migrate-canvas2d.mjs";

const DEDICATED_PLATFORMS = new Set(["douyin-xiaozhan", "wechat-minigame"]);
const NON_H5_KINDS = new Set(["douyin-xiaozhan-standard", "wechat-minigame-standard", "ambiguous-minigame"]);

function checkBaseline(baseline, current) {
  if (baseline.status !== "passed") return;
  if (current.status !== "passed" || baseline.title !== current.title) fail("REGRESSION","目标标题或玩法与原版不符");
  const fields = s => {
    const init = s.interaction.initial;
    return init ? [init.volume,init.remaining,init.rivals.length,init.objects,init.assetsReady] : s.interaction;
  };
  if (digest(fields(baseline)) !== digest(fields(current))) fail("REGRESSION","目标初始状态与原版不符");
}

function checkpoint(job,platform) {
  if (!job.resumeFrom) return;
  const previous=jobStatus(job.resumeFrom);
  const row=previous.targets.find(t=>t.platformId===platform);
  if (!previous.stagingId || row?.phase!=="finished" || !["verified","candidate"].includes(row.outcome)) return;
  if (job.planId!==previous.planId || previous.project!==job.project) fail("PLAN_STALE","原任务的适配计划已改变");
  const root=path.join(record("releases",previous.stagingId),platform);
  const manifest=read(path.join(root,"manifest.json"));
  const zip=path.join(root,"game.zip");
  if (digest(manifest)!==digest({...row,sourceTreeSha256:job.profile.sourceTreeSha256}) ||
      digest(fs.readFileSync(zip))!==row.archiveSha256 || inventory(path.join(root,"payload")).sha!==row.payloadTreeSha256) {
    fail("CHECKPOINT_CHANGED","检查点已变化，请从源码重新构建");
  }
  return {row,zip};
}

export function resumeJob(id,options={}) {
  const previous=jobStatus(id);
  if (previous.status==="running") fail("ALREADY_STARTED","任务仍在执行");
  if (previous.releaseId) fail("ALREADY_SEALED","任务已有冻结版本，请用 retry 单独重试失败目标");
  const {report}=plan(previous.project,previous.targets.map(t=>t.platformId));
  if (report.planId!==previous.planId) fail("PLAN_STALE","原始工程已变化，请重新构建");
  const next=createJob(previous.project,{...report,resumeFrom:id},policy(options.mode,options));
  return runJob(next.jobId,options);
}
export async function runJob(id,settings={}) {
  const job = jobStatus(id);
  if (job.status !== "queued") fail("ALREADY_STARTED","任务已启动");
  const dir = record("jobs",id);
  fs.writeFileSync(path.join(dir,"worker"),String(process.pid),{flag:"wx"});
  job.status="running";
  progress(job,null,"snapshot");
  let browser;
  try {
    const {src,report} = plan(job.project,job.targets.map(t=>t.platformId));
    if (job.planId !== report.planId) fail("PLAN_STALE","工程已变化，请重新生成计划");
    if (job.ai && job.ai.mode!=="off") {
      if (!settings.authorized) fail("AI_CONSENT","请明确允许发送已列出的代码片段");
      const includeImports = job.ai.mode === "migrate" && job.targets.some(t => DEDICATED_PLATFORMS.has(t.platformId));
      job.ai={...policy(job.ai.mode,job.ai),files:sourceScope(src, includeImports),engine:engineHint(src),usage:{calls:0,tokens:0}};
    }
    const input = snapshot(src);
    write(path.join(dir,"profile.json"),src.profile);
    write(path.join(dir,"plan.json"),report);
    const isNonH5 = NON_H5_KINDS.has(src.profile.kind);
    const needH5Baseline = !isNonH5 &&
      job.targets.some(t => !DEDICATED_PLATFORMS.has(t.platformId));
    if (!isNonH5) checkAssets(input);
    if (needH5Baseline) {
      browser = await openBrowser();
      progress(job,null,"baseline");
      job.baseline = await replay(browser,input,src.config,path.join(dir,"baseline"));
    } else {
      progress(job,null,"baseline");
      const onlyWechat = job.targets.every(t => t.platformId === "wechat-minigame");
      job.baseline = onlyWechat
        ? { status: "not_applicable", environment: "wechat-vm", reason: "微信小游戏专用迁移由本地 wx 运行时模拟、残留 DOM 扫描与可选微信开发者工具 CLI 验收" }
        : { status: "not_applicable", environment: "dedicated", reason: "专用小游戏迁移目标由各自平台运行时/CLI 独立验收" };
    }
    const releaseId = "rel_" + randomUUID(), releaseDir = record("releases",releaseId);
    let douyinActions;
    job.stagingId=releaseId;
    for (const t of job.targets) {
      const platform = t.platformId;
      const checkCancel = () => {
        if (fs.existsSync(path.join(dir,platform+".cancel"))) fail("CANCELLED","用户已取消");
      };
      try {
        checkCancel();
        const out = path.join(dir,"targets",platform);
        const prefixDir = platform === "taptap-play" ? "game" : "";
        const notify=phase=>progress(job,t,phase);
        const validate=async (dest,patched=false)=>{
          if (platform === "douyin-xiaozhan") {
            const built = canAiMigrateDedicated(job, t, platform)
              ? await migrateCanvas2dForDedicated({ job, t, out: dest, input, src, settings, notify, checkCancel, platform })
              : buildAndValidateDouyin({ input, dest, target: t, src, notify, checkCancel });
            douyinActions = built.douyinActions;
            return built;
          }
          if (platform === "wechat-minigame") {
            return canAiMigrateDedicated(job, t, platform)
              ? migrateCanvas2dForDedicated({ job, t, out: dest, input, src, settings, notify, checkCancel, platform })
              : buildAndValidateWechat({ input, dest, target: t, src, notify, checkCancel });
          }
          if (platform === "xiaohongshu-widget") {
            notify("transforming");
            const work = path.join(dest, "work"), sealed = path.join(dest, "candidate");
            const change = transformXiaohongshu({ input, work, target: t });
            const external = checkAssets(work);
            checkCancel();
            notify("building");
            const zip = path.join(sealed, "game.zip");
            const artifact = packXiaohongshuWork(work, zip);
            const payload = path.join(sealed, "payload");
            const tree = inventory(work);
            unpackCandidate(zip, payload, tree.sha, "");
            const xhsAudit = auditXiaohongshuPayload(payload, artifact.zipBytes);
            checkCancel();
            notify("validating");
            const result = await replay(browser, payload, src.config, path.join(dest, "evidence"), platform);
            checkBaseline(job.baseline, result);
            result.xhsAudit = xhsAudit;
            return { sealed, change, external, artifact, tree, result };
          }
          notify("transforming");
          const work = path.join(dest,"work"), sealed = path.join(dest,"candidate");
          if (!patched) fs.cpSync(input,work,{recursive:true});
          const change=transform(work,patched ? {...t,blockers:[]} : t);
          const external = checkAssets(work);
          checkCancel();
          notify("building");
          const zip = path.join(sealed,"game.zip");
          const artifact = createZipFromDir(work,zip,{prefixDir,reproducible:true});
          const payload = path.join(sealed,"payload");
          const tree = inventory(work);
          unpackCandidate(zip,payload,tree.sha,prefixDir ? `${prefixDir}/` : "");
          checkCancel();
          notify("validating");
          const result = await replay(browser,payload,src.config,path.join(dest,"evidence"),platform);
          checkBaseline(job.baseline,result);
          return {sealed,change,external,artifact,tree,result};
        };
        const restore=async ({row,zip})=>{
          notify("recovering");
          const sealed=path.join(out,"candidate"), payload=path.join(sealed,"payload");
          fs.mkdirSync(sealed,{recursive:true});
          const archive=path.join(sealed,"game.zip");
          fs.copyFileSync(zip,archive);
          const bytes=fs.readFileSync(archive);
          if (digest(bytes)!==row.archiveSha256) fail("CHECKPOINT_CHANGED","恢复过程中 ZIP 已变化");
          if (platform === "douyin-xiaozhan") {
            const tree = unpackDouyinZip(archive, payload, row.payloadTreeSha256);
            checkDouyinPackageStructure(payload);
            const result = verifyDouyinZip({ zipPath: archive, evidenceDir: path.join(out, "evidence"),
              actions: src.config.adapt?.douyin?.actions ?? null, cli: findDouyinCli(), checkCancel });
            Object.assign(t, { restoredFrom: job.resumeFrom, strategy: row.strategy, blockers: [], readiness: "ready" });
            return { sealed, change: row.changes[0], external: { ok: true, external: [] },
              artifact: { sha256: row.archiveSha256, zipBytes: bytes.length }, tree, result };
          }
          if (platform === "wechat-minigame") {
            const tree = unpackWechatZip(archive, payload, row.payloadTreeSha256);
            const result = verifyWechatPayload({ payloadDir: payload, evidenceDir: path.join(out, "evidence"),
              mode: t.mode, roundSeconds: t.roundSeconds, cli: findWechatCli(), checkCancel });
            Object.assign(t, { restoredFrom: job.resumeFrom, strategy: row.strategy, blockers: [], readiness: "ready" });
            return { sealed, change: row.changes[0], external: { ok: true, external: [] },
              artifact: { sha256: row.archiveSha256, zipBytes: bytes.length }, tree, result };
          }
          unpackCandidate(archive,payload,row.payloadTreeSha256,prefixDir?prefixDir+"/":"");
          const external=checkAssets(payload);
          const xhsAudit = platform === "xiaohongshu-widget" ? auditXiaohongshuPayload(payload, bytes.length) : null;
          const result=await replay(browser,payload,src.config,path.join(out,"evidence"),platform);
          checkBaseline(job.baseline,result);
          if (xhsAudit) result.xhsAudit = xhsAudit;
          if (row.checks.browser.status==="passed" && result.status!=="passed") fail("REGRESSION","无法重现已通过的交互验证");
          Object.assign(t,{restoredFrom:job.resumeFrom,strategy:row.strategy,attempts:row.attempts,
            blockers:[],readiness:"ready"});
          return {sealed,change:row.changes[0],external,artifact:{sha256:row.archiveSha256,zipBytes:bytes.length},
            tree:inventory(payload),result};
        };
        const completed=checkpoint(job,platform);
        const {sealed,change,external,artifact,tree,result}=completed ? await restore(completed) :
          (DEDICATED_PLATFORMS.has(platform) || platform === "xiaohongshu-widget") ? await validate(out, false) :
          await attemptTarget({job,t,out,input,settings,notify,checkCancel,validate,config:src.config});
        checkCancel();
        t.changes=[change];
        t.archiveRoot = prefixDir || ".";
        const officialStatus = platform === "douyin-xiaozhan" ? "cli_simulator_passed"
          : platform === "wechat-minigame" ? (result.officialStatus || "not_run")
          : (t.official ? "not_run" : "not_applicable");
        t.checks = {assets:"passed", zip:"passed", external, browser:result, official:officialStatus};
        t.outcome = result.status==="passed" && !t.official ? "verified" : "candidate";
        t.reason = [result.reason,t.official].filter(Boolean).join("；");
        t.payloadTreeSha256 = tree.sha;
        t.archiveSha256 = artifact.sha256;
        t.zipBytes = artifact.zipBytes;
        t.checksDigest = digest(t.checks);
        t.kind = platform==="bilibili-toy"?"directory":"zip";
        t.path = `${platform}/game.zip`;
        progress(job,t,"sealing");
        fs.writeFileSync(path.join(sealed,"UPLOAD_CHECKLIST.md"),`# ${t.name}\n\n${t.guide}\n\n${t.portalUrl}\n\n${t.reason || "已通过本地交互验证"}\n`);
        write(path.join(sealed,"manifest.json"),{...t,phase:"finished",sourceTreeSha256:src.tree.sha});
        fs.mkdirSync(releaseDir,{recursive:true});
        move(sealed,path.join(releaseDir,platform));
      } catch(err) {
        t.outcome=err.code==="CANCELLED"?"cancelled":t.blockers.length?"blocked":"failed";
        if (err.location) t.location=err.location;
        t.code=err.code||"BUILD_ERROR"; t.reason=err.message;
      }
      progress(job,t,"finished");
    }
    const targets = job.targets.filter(t=>["verified","candidate"].includes(t.outcome));
    if (targets.length) {
      const verification = {replay:src.config.adapt?.replay??null};
      if (src.config.adapt?.seed !== undefined) verification.seed = src.config.adapt.seed;
      if (douyinActions !== undefined) verification.douyinActions = douyinActions;
      verification.orientation = src.config.platforms?.["taptap-play"]?.screenOrientation;
      const release = {schemaVersion:1,releaseId,jobId:id,projectId:src.projectId,sourceTreeSha256:src.tree.sha,
        verification,createdAt:new Date().toISOString(),planDigest:report.planId,platforms:report.targets.map(t=>t.platformId),targets};
      write(path.join(releaseDir,"release.json"),release);
      job.releaseId=releaseId;
      job.releaseDir=releaseDir;
      job.releaseDigest=digest(release);
      delete job.stagingId;
    }
    job.status=job.targets.every(t=>t.outcome==="verified")?"completed":targets.length?"partial":
      job.targets.every(t=>t.outcome==="cancelled")?"cancelled":"failed";
  } catch(err) {
    job.status="failed"; job.error=err.message; job.code=err.code||"BASELINE_FAILED";
    for(const t of job.targets.filter(t=>t.outcome==="pending")) Object.assign(t,{phase:"finished",outcome:"blocked",reason:err.message});
  } finally {
    await browser?.close().catch(()=>{});
    progress(job,null,job.status);
  }
  return job;
}
export function build(project,platforms,options={}) {
  const ai=policy(options.mode,options);
  const job=createJob(project,plan(project,platforms).report,ai);
  return runJob(job.jobId,options);
}

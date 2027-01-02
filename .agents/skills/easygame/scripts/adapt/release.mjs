import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { ids as supported, plan } from "./plan.mjs";
import { digest, fail, inside, inventory, read, record, store, write } from "./snapshot.mjs";
import { checkAssets, openBrowser, replay, unpackCandidate } from "./validate.mjs";
import { issueScope, destinationFor } from "./delivery.mjs";
import { checkDouyinPackageStructure, findDouyinCli, unpackDouyinZip, verifyDouyinZip } from "./douyin.mjs";
import { checkWechatPackageBudget, findWechatCli, scanWechatResidualDom, unpackWechatZip, verifyWechatPayload } from "./wechat.mjs";
import { auditXiaohongshuPayload } from "./xiaohongshu.mjs";
export { confirmRelease, claimSubmission } from "./delivery.mjs";

function check(condition, reason) {
  if (!condition) fail("RELEASE_STALE", `${reason}，请重新构建或核对冻结版本。`);
}

function sealedPath(root, ...parts) {
  let file = root;
  for (const part of parts) {
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    check(stat && !stat.isSymbolicLink(), `冻结文件缺失或为链接：${part}`);
  }
  return file;
}

function prepareTarget(dir, target, sourceTreeSha256, unpackDir) {
  const { platformId, archiveSha256, payloadTreeSha256, checks, checksDigest, outcome } = target;
  const base = sealedPath(dir, platformId);
  const manifestPath = sealedPath(base, "manifest.json");
  const zipPath = sealedPath(base, "game.zip");
  const payloadDir = sealedPath(base, "payload");
  const archiveRoot = platformId === "taptap-play" ? "game" : ".";
  check(target.kind === (platformId === "bilibili-toy" ? "directory" : "zip") &&
    target.archiveRoot === archiveRoot && target.path === `${platformId}/game.zip` &&
    digest(read(manifestPath)) === digest({ ...target, sourceTreeSha256 }), `${platformId} 清单不匹配`);
  const expectedOfficial = platformId === "douyin-xiaozhan" ? "cli_simulator_passed"
    : platformId === "wechat-minigame" ? (["not_run", "devtools_cli_passed"].includes(checks.browser?.officialStatus) ? checks.browser.officialStatus : "not_run")
    : (target.official ? "not_run" : "not_applicable");
  check(target.phase === "finished" && digest(checks) === checksDigest &&
    checks.assets === "passed" && checks.zip === "passed" && ["passed", "not_run"].includes(checks.browser?.status) &&
    checks.official === expectedOfficial &&
    (outcome === "candidate" || (outcome === "verified" && checks.browser.status === "passed" && !target.official)),
    `${platformId} 验证结果不匹配`);
  check(fs.statSync(zipPath).size === target.zipBytes && digest(fs.readFileSync(zipPath)) === archiveSha256,
    `${platformId} ZIP 摘要不匹配`);
  const tree = inventory(payloadDir);
  check(tree.sha === payloadTreeSha256, `${platformId} payload 摘要不匹配`);
  if (platformId === "douyin-xiaozhan") {
    unpackDouyinZip(zipPath, unpackDir, payloadTreeSha256);
    checkDouyinPackageStructure(unpackDir);
  } else if (platformId === "wechat-minigame") {
    unpackWechatZip(zipPath, unpackDir, payloadTreeSha256);
    checkWechatPackageBudget(unpackDir);
    check(scanWechatResidualDom(unpackDir).length === 0, `${platformId} 存在残留浏览器 DOM API`);
  } else {
    unpackCandidate(zipPath, unpackDir, payloadTreeSha256, archiveRoot === "." ? "" : `${archiveRoot}/`);
    const root = target.kind === "directory" ? payloadDir : unpackDir;
    check(digest(checkAssets(root)) === digest(checks.external), `${platformId} 资源检查结果不匹配`);
    if (platformId === "xiaohongshu-widget") {
      auditXiaohongshuPayload(root, target.zipBytes);
    }
  }
  return {
    platformId, outcome, checksDigest, archiveSha256, payloadTreeSha256,
    adapterVersion: target.adapterVersion, official: checks.official,
    verification: checks.browser.status, environment: checks.browser.environment,
    manifestPath, guidePath: sealedPath(base, "UPLOAD_CHECKLIST.md"),
    artifact: { kind: target.kind, zipPath, payloadDir, sha256: archiveSha256, payloadTreeSha256,
      zipBytes: target.zipBytes, rawBytes: tree.size, fileCount: tree.files.length },
    nextAction: target.reason || target.guide
  };
}

function frozenRelease(releaseId, selected) {
  if (typeof releaseId !== "string" || !releaseId.startsWith("rel_")) fail("BAD_ID", "请指定 --release rel_<id>");
  record("releases", releaseId);
  const dir = sealedPath(store(), "releases", releaseId);
  const release = read(sealedPath(dir, "release.json"));
  const { jobId, projectId, planDigest, sourceTreeSha256, platforms, targets } = release;
  check(release.schemaVersion === 1 && release.releaseId === releaseId && jobId?.startsWith("job_") &&
    Array.isArray(platforms) && platforms.every(id => supported.includes(id)) &&
    new Set(platforms).size === platforms.length && Array.isArray(targets), "版本编号或平台不匹配");
  record("jobs", jobId);
  const job = read(sealedPath(store(), "jobs", jobId, "job.json"));
  check(job.jobId === jobId && job.releaseId === releaseId && job.releaseDigest === digest(release) &&
    ["completed", "partial"].includes(job.status) && job.planId === planDigest &&
    job.profile.sourceTreeSha256 === sourceTreeSha256 && digest(job.project) === projectId &&
    digest(job.targets.map(t => t.platformId)) === digest(platforms) &&
    digest(job.targets.filter(t => ["candidate", "verified"].includes(t.outcome))) === digest(targets),
    "构建任务或版本摘要不匹配");

  const ids = selected ?? targets.map(t => t.platformId);
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) fail("BAD_PLATFORM", "请选择冻结版本内的平台");
  const chosen = ids.map(id => {
    const target = targets.find(t => t.platformId === id);
    if (!platforms.includes(id) || !target) fail("BAD_PLATFORM", `冻结版本不含平台 ${id}`);
    return target;
  });
  return { dir, release, job, chosen };
}

function mediaDigest(project, name) {
  check(typeof name === "string" && !path.isAbsolute(name) && !/[:\0]/.test(name) &&
    !name.split(/[\\/]/).includes(".."), "封面路径无效");
  const file = inside(project, name);
  sealedPath(project, ...path.relative(project, file).split(path.sep));
  check(fs.statSync(file).isFile(), "封面必须是工程内文件");
  return { name, sha256: digest(fs.readFileSync(file)) };
}

export function prepareRelease(project, releaseId, selected, config, inspection, preview = false) {
  const { dir, release, job, chosen } = frozenRelease(releaseId, selected);
  const { projectId, jobId, sourceTreeSha256, planDigest, platforms } = release;
  // Recompute the original full plan even when publishing only a subset.
  const { src, report } = plan(project, platforms);
  check(job.project === src.root && projectId === src.projectId && src.tree.sha === sourceTreeSha256, "工程或源码已变化");
  check(report.planId === planDigest && digest(config) === digest(src.config), "配置或适配计划已变化");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-check-"));
  let prepared;
  try {
    prepared = chosen.map(t => prepareTarget(dir, t, sourceTreeSha256, path.join(tmp, t.platformId)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const media = [config.cover];
  const destinations = chosen.map(({platformId: id}) => {
    const cfg = config.platforms?.[id] || {};
    media.push(cfg.poster, cfg.icon);
    return destinationFor(id, cfg, preview);
  });
  const metadata = { title: config.title || inspection.inferredTitle, summary: config.summary || inspection.inferredSummary,
    version: config.version || "1.0.0", cover: config.cover,
    media: [...new Set(media.filter(Boolean))].map(name => mediaDigest(src.root, name)) };
  const targets = prepared.map(t => ({
    platformId: t.platformId, kind: t.artifact.kind, archiveSha256: t.archiveSha256,
    payloadTreeSha256: t.payloadTreeSha256, checksDigest: t.checksDigest, outcome: t.outcome,
    adapterVersion: t.adapterVersion, official: t.official
  }));
  const checkPolicy = { validatorSha256: digest(fs.readFileSync(new URL("./validate.mjs", import.meta.url))),
    replayDigest: digest(config.adapt?.replay ?? null), required: ["assets", "zip", "browser"] };
  const details = { projectId, releaseId, jobId, sourceTreeSha256, planDigest, releaseDigest: job.releaseDigest,
    checkPolicy, metadata, destinations, targets };
  const scopeDigest = digest(details);
  return { ...details, scopeDigest, ...issueScope(scopeDigest), prepared };
}

// Older manifests did not persist replay steps. Only use them as test inputs;
// never serve project files or replace the frozen verification record.
function replaySettings(release, job) {
  const frozen = release.verification?.replay;
  if (release.verification && Object.hasOwn(release.verification,"replay")) {
    const adapt = frozen ? {replay:frozen} : undefined;
    if (adapt && release.verification.seed !== undefined) adapt.seed = release.verification.seed;
    return { source: "release", config: {adapt,
      platforms:{"taptap-play":{screenOrientation:release.verification.orientation}}} };
  }
  const file = path.join(job.project, "publish.config.json");
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    try {
      const adapt = read(file).adapt;
      if (adapt?.replay) {
        const frozenAdapt = {replay:adapt.replay};
        if (adapt.seed !== undefined) frozenAdapt.seed = adapt.seed;
        return { source: "project-config", config: { adapt: frozenAdapt } };
      }
    } catch { /* A historical release can still run without the original project. */ }
  }
  return { source: "builtin", config: {} };
}

function compareBaseline(baseline, result) {
  if (baseline?.status !== "passed" || result.status !== "passed") return;
  const comparable = ({ title, interaction }) => {
    const init = interaction?.initial;
    return [title, init ? [init.volume, init.remaining, init.rivals.length, init.objects, init.assetsReady] : interaction];
  };
  if (digest(comparable(baseline)) !== digest(comparable(result))) fail("REGRESSION", "目标标题或玩法与原版不符");
}

/** Recheck an existing release. No build, new release, job mutation or submission. */
export async function verifyRelease(releaseId, platforms) {
  const { dir, release, job, chosen } = frozenRelease(releaseId, platforms);
  const verificationId = `verify_${randomUUID()}`;
  const evidenceDir = path.join(store(), "verifications", releaseId, verificationId);
  const settings = replaySettings(release, job);
  const targets = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eg-verify-"));
  let browser;
  try {
    for (const target of chosen) {
      const { platformId, kind, archiveSha256, payloadTreeSha256 } = target;
      const evidence = path.join(evidenceDir, platformId);
      const row = { platformId, phase: "finished", kind, archiveSha256, payloadTreeSha256, evidence };
      try {
        const unpackDir = path.join(tmp, platformId);
        const prepared = prepareTarget(dir, target, release.sourceTreeSha256, unpackDir);
        if (platformId === "douyin-xiaozhan") {
          const result = verifyDouyinZip({
            zipPath: prepared.artifact.zipPath,
            evidenceDir: evidence,
            actions: release.verification?.douyinActions ?? null,
            cli: findDouyinCli()
          });
          check(digest(fs.readFileSync(prepared.artifact.zipPath)) === archiveSha256, "复验期间产物发生变化");
          row.checks = { assets: "passed", zip: "passed", external: target.checks.external,
            browser: result, official: "cli_simulator_passed" };
          row.checksDigest = digest(row.checks);
          row.outcome = "candidate";
          row.reason = [result.reason, target.official].filter(Boolean).join("；");
        } else if (platformId === "wechat-minigame") {
          const result = verifyWechatPayload({
            payloadDir: unpackDir,
            evidenceDir: evidence,
            mode: target.mode,
            roundSeconds: target.roundSeconds,
            cli: findWechatCli()
          });
          check(inventory(unpackDir).sha === payloadTreeSha256 &&
            digest(fs.readFileSync(prepared.artifact.zipPath)) === archiveSha256, "复验期间产物发生变化");
          row.checks = { assets: "passed", zip: "passed", external: target.checks.external,
            browser: result, official: result.officialStatus || "not_run" };
          row.checksDigest = digest(row.checks);
          row.outcome = "candidate";
          row.reason = [result.reason, target.official].filter(Boolean).join("；");
        } else {
          const root = kind === "directory" ? prepared.artifact.payloadDir : unpackDir;
          if (browser === undefined) browser = await openBrowser();
          const result = await replay(browser, root, settings.config, evidence, platformId);
          compareBaseline(job.baseline, result);
          check(inventory(root).sha === payloadTreeSha256 &&
            digest(fs.readFileSync(prepared.artifact.zipPath)) === archiveSha256, "复验期间产物发生变化");
          if (result.environment === "browser" && ["youtube-playables", "telegram-miniapp"].includes(platformId))
            result.environment = "mock-sdk";
          if (platformId === "xiaohongshu-widget") {
            result.xhsAudit = auditXiaohongshuPayload(root, target.zipBytes);
          }
          row.checks = { assets: "passed", zip: "passed", external: target.checks.external,
            browser: result, official: target.official ? "not_run" : "not_applicable" };
          row.checksDigest = digest(row.checks);
          row.outcome = result.status === "passed" && !target.official ? "verified" : "candidate";
          row.reason = [result.reason, target.official].filter(Boolean).join("；");
        }
      } catch (err) {
        Object.assign(row, { outcome: "failed", code: err.code || "VERIFY_ERROR", reason: err.message });
      }
      targets.push(row);
      write(path.join(evidence, "result.json"), row);
    }
  } finally {
    await browser?.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const status = targets.every(t => t.outcome === "verified") ? "completed" :
    targets.every(t => t.outcome === "failed") ? "failed" : "partial";
  const report = { verificationId, releaseId, jobId: job.jobId, releaseDigest: job.releaseDigest,
    sourceTreeSha256: release.sourceTreeSha256, status, targets, evidenceDir,
    replaySource: settings.source, replayDigest: digest(settings.config), verifiedAt: new Date().toISOString() };
  write(path.join(evidenceDir, "verification.json"), report);
  return report;
}

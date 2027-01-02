import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { digest, fail, move, store, write } from "./snapshot.mjs";

const ttl = 5 * 60_000;

// CLI review digests are not Studio credentials. Planning remains read-only;
// only a confirmation attempt writes a single-use marker, never the scope itself.
export function issueScope(scopeDigest) {
  const expiresAt = Date.now() + ttl;
  const nonce = randomBytes(16).toString("hex");
  const scope = `${expiresAt}.${nonce}.${digest([expiresAt, nonce, scopeDigest])}`;
  return { scope, expiresAt };
}

function reserve(dir, code, message) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try { fs.mkdirSync(dir); } catch (err) {
    if (err.code === "EEXIST") fail(code, message);
    throw err;
  }
}

export function confirmRelease(resolveRelease, scope) {
  if (typeof scope !== "string" || !/^\d{13}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(scope))
    fail("SCOPE_MISMATCH", "正式提交需要本次 plan 返回的 --scope");
  const [expiry, nonce, expected] = scope.split(".");
  const expiresAt = Number(expiry);
  if (expiresAt <= Date.now() || expiresAt > Date.now() + ttl)
    fail("SCOPE_EXPIRED", "确认已过期，请重新核对发布计划");
  reserve(path.join(store(), "confirmations", digest(nonce)), "SCOPE_REPLAY", "本次确认已使用，请重新核对发布计划");
  let release;
  try {
    release = typeof resolveRelease === "function" ? resolveRelease() : resolveRelease;
  } catch (err) {
    if (["BAD_ID", "BAD_PLATFORM", "RELEASE_STALE"].includes(err.code)) throw err;
    fail("RELEASE_STALE", `无法复核冻结版本：${err.message}`);
  }
  if (digest([expiresAt, nonce, release.scopeDigest]) !== expected)
    fail("RELEASE_STALE", "目标、元信息或产物已变化，请重新核对发布计划");
  if (release.prepared.some(t => t.outcome !== "verified"))
    fail("NOT_VERIFIED", "仅 verified 目标允许正式提交");
  validateDestinations(release.destinations);
  if (Date.now() >= expiresAt) fail("SCOPE_EXPIRED", "确认已过期，请重新核对发布计划");
  return release;
}

export function validateDestinations(destinations) {
  for (const {platformId, mode, toyId} of destinations) {
    if (platformId !== "bilibili-toy") continue;
    if (mode === "create" && toyId == null) continue;
    if (mode === "update" && (typeof toyId === "string" || Number.isSafeInteger(toyId))
        && /^[1-9]\d*$/.test(String(toyId))) continue;
    fail("BAD_DESTINATION", "请在 publish.config.json 的 platforms.bilibili-toy 中指定 mode：更新用 update 和有效的数字 toyId；新建用 create 并移除 toyId。修改后重新构建。");
  }
}

export function destinationFor(platformId, cfg, preview) {
  const destination = { platformId, account: cfg.account };
  const action = preview ? "upload_preview" : "submit";
  if (platformId === "itch-io") {
    const raw = String(cfg.target || "").trim();
    const [target, channel = String(cfg.channel || "html5").trim()] = raw.split(":");
    const spec = raw.includes(":") ? raw : `${raw}:${channel}`;
    if (raw && !/^[^:/\s]+\/[^:/\s]+:[^:/\s]+$/.test(spec))
      fail("BAD_DESTINATION", "itch.io 目标应为 username/game-slug:channel");
    return { ...destination, target, channel, action: preview ? "local" : "update_live_channel" };
  }
  if (platformId === "taptap-play") return { ...destination, action,
    devId: String(cfg.devId || "").trim(), appId: String(cfg.appId || "").trim(),
    expectedH5VersionId:cfg.expectedH5VersionId==null?null:String(cfg.expectedH5VersionId),
    ...(preview?{}:{schedule:"immediate",bind:"main"}),
    screenOrientation: [0, 1].includes(cfg.screenOrientation) ? cfg.screenOrientation : undefined };
  if (platformId === "bilibili-toy") return { ...destination, action, toyId: cfg.toyId,
    mode: cfg.mode ?? "unconfigured", category: cfg.category || "GAME",
    visibility: cfg.visibility, theme: cfg.theme, poster: cfg.poster, icon: cfg.icon,
    watermark: cfg.watermark === true, activity: cfg.activity };
  if (platformId === "douyin-xiaozhan") return { ...destination,
    action: preview ? "upload_draft" : "open_publish_page",
    taskId: cfg.taskId == null ? undefined : String(cfg.taskId),
    pcMode: cfg.pcMode === true, firstScreen: cfg.firstScreen };
  if (platformId === "wechat-minigame") return { ...destination,
    action: "devtools_handoff",
    wxAppId: String(cfg.wxAppId || cfg.appId || "touristappid").trim() };
  if (platformId === "xiaohongshu-widget") return { ...destination,
    action: preview ? "redapp_preview" : "redapp_submit",
    appName: cfg.appName, category: cfg.category, icon: cfg.icon, cover: cfg.cover };
  if (platformId === "taptap-maker") return { ...destination,
    action: preview ? "upload_mini_app_preview" : "submit_mini_app",
    devId: String(cfg.devId || "").trim(), appId: String(cfg.appId || "").trim(),
    versionName: cfg.versionName };
  if (platformId === "google-playground") return { ...destination,
    action: "portal_handoff",
    gcpProject: cfg.gcpProject, cloudRunService: cfg.cloudRunService };
  return { ...destination, action: "handoff" };
}

// Never infer submission or publication from a zero exit code. Keep only
// identifiers from the response, not CLI output that may contain credentials.
export function remoteReceipt(command, step) {
  const { exitCode, error, stdout, stderr } = command;
  let json;
  try { json = JSON.parse(stdout); } catch { /* non-JSON CLI */ }
  const data = json?.data ?? json;
  const state = data?.result?.status ?? data?.status ?? json?.status;
  const taskId = data?.result?.audit_id ?? data?.h5VersionId ?? data?.taskId ?? data?.task_id ?? data?.id ?? data?.build_id ?? data?.audit_id;
  const receipt = { step, exitCode, taskId: ["string", "number"].includes(typeof taskId) ? taskId : undefined };
  const text = `${stdout}\n${stderr}`;
  let status = "unknown";
  if (exitCode < 0 || error || /timed?\s*out|超时|ECONNRESET/i.test(text)) status = "unknown";
  else if (state === "needs_auth" || (step?.startsWith("douyin-") && exitCode === 4) || (exitCode && /未登录|unauthorized|not logged in/i.test(text))) status = "needs_auth";
  else if (step === "douyin-publish" && (exitCode === 7 || (exitCode === 0 && (data?.url || json?.url)))) status = "awaiting_user";
  else if (state === "rejected") status = "rejected";
  else if (state === "failed" || json?.success === false || json?.ok === false) status = "failed";
  else if (exitCode === 0) {
    if (["reviewing","auditing"].includes(state)) status="submitted";
    else if (["published","online"].includes(state)) status="live";
    else if (["live", "submitted", "uploaded", "awaiting_user"].includes(state)) status = state;
    else if (state === "draft" || data?.preview_url) status = "uploaded";
    else if (step === "douyin-upload" && (data?.task_id || json?.task_id || data?.version || json?.version)) status = "uploaded";
    else if (step === "upload-h5-package" && /^\d+$/.test(String(data?.h5VersionId))) status = "uploaded";
    else if (step === "audit:submit" && data?.audit_id) status = "submitted";
    else if (step === "push" && /Build \d+ (?:is now processing|uploaded)/i.test(stdout)) status = "uploaded";
  }
  return { ...receipt, status };
}

export function deliveryResult(result) {
  if (!result.steps && !result.commandResult) return result;
  const remote = result.steps?.map(s => remoteReceipt(s, s.step)) ??
    [remoteReceipt(result.commandResult, result.platformId === "itch-io" ? "push" : "toy")];
  const { status } = remote.at(-1);
  // The upload is durable even if the second command fails. Re-running the
  // batch would upload twice, and audit:submit has no immutable package selector.
  if (remote.length >= 2 && remote.at(-2).status === "uploaded" && ["failed", "rejected", "needs_auth"].includes(status)) {
    const isDouyin = result.platformId === "douyin-xiaozhan";
    return { status: "uploaded", code: isDouyin ? "PUBLISH_PAGE_FAILED" : "AUDIT_FAILED", remote, warnings: result.warnings,
      nextAction: isDouyin ? "草稿包已上传，打开抖音小站发布页失败。请直接查看草稿任务后在网页投稿。"
        : "包体已上传，提审失败。请在 TapTap 后台核对包体后单独提审。" };
  }
  return { status, remote, warnings: result.warnings,
    nextAction: status === "unknown" ? "远端结果不明，请先核对平台回执，勿重复提交。" : result.nextAction };
}

// Keep the intent even on interruption. Only definite non-delivery can unlock a retry.
export function claimSubmission(release, prepared) {
  const destination = release.destinations.find(d => d.platformId === prepared.platformId);
  const { platformId, action, account, devId, appId, toyId, mode, target, channel } = destination;
  const sha256 = prepared.artifact.kind === "directory" ? prepared.payloadTreeSha256 : prepared.archiveSha256;
  const id = digest([release.releaseId, platformId, { account, devId, appId, toyId, mode, target, channel }, action, sha256]);
  const dir = path.join(store(), "submissions", id);
  reserve(dir, "ALREADY_SUBMITTED", "该版本已提交或结果待核对，请检查发布台账");
  const attemptId = randomUUID();
  write(path.join(dir, "intent.json"), { attemptId, releaseId: release.releaseId, jobId: release.jobId,
    scopeDigest: release.scopeDigest, destination, kind: prepared.artifact.kind, sha256, at: new Date().toISOString() });
  return result => {
    const receipt = { attemptId, status: result.status, code: result.code, at: new Date().toISOString(), remote: result.remote };
    write(path.join(dir, "receipt.json"), receipt);
    if (["needs_config", "needs_cli", "needs_auth", "rejected", "failed"].includes(result.status))
      move(dir, `${dir}-${attemptId}`);
    return receipt;
  };
}

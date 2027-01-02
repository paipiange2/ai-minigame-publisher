import fs from "node:fs";
import path from "node:path";
import { jobStatus } from "./jobs.mjs";
import { fail, read, store } from "./snapshot.mjs";

const JOB_ID_RE = /^job_[a-f0-9-]{36}$/;
const REL_ID_RE = /^rel_[a-f0-9-]{36}$/;
const SHA_RE = /^[a-f0-9]{64}$/;

function dirBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try { total += fs.statSync(full).size; } catch { /* ignore transient */ }
      }
    }
  }
  return total;
}

function listDirs(parent, nameRe = null) {
  if (!fs.existsSync(parent)) return [];
  const out = [];
  for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
    if (nameRe && !nameRe.test(ent.name)) continue;
    const full = path.join(parent, ent.name);
    try {
      const stat = fs.lstatSync(full);
      out.push({ name: ent.name, path: full, mtimeMs: stat.mtimeMs });
    } catch { /* ignore vanishing */ }
  }
  return out;
}

export function pruneAdaptStore({
  keepReleases = 10,
  maxAgeDays = 7,
  clearCache = false,
  apply = false,
  nowMs = Date.now()
} = {}) {
  const keep = Number(keepReleases);
  const days = Number(maxAgeDays);
  if (!Number.isSafeInteger(keep) || keep < 0 || keep > 1000) {
    fail("BAD_GC_OPTIONS", "keepReleases 必须为 0 至 1000 的整数");
  }
  if (!Number.isFinite(days) || days < 0 || days > 3650) {
    fail("BAD_GC_OPTIONS", "maxAgeDays 必须为 0 至 3650 之间的数值");
  }

  const root = store();
  const maxAgeMs = days * 24 * 60 * 60 * 1000;
  const cutoffMs = nowMs - maxAgeMs;

  const pinnedReleases = new Set();
  const pinnedJobs = new Set();
  const pinnedSnapshots = new Set();
  const activeJobs = new Set();
  const ledgerReleases = new Set();

  // 1. Pin everything referenced by durable submission ledgers (NEVER prune submissions/ or confirmations/)
  for (const sub of listDirs(path.join(root, "submissions"))) {
    const intentPath = path.join(sub.path, "intent.json");
    if (!fs.existsSync(intentPath)) continue;
    try {
      const intent = read(intentPath);
      if (typeof intent?.releaseId === "string" && REL_ID_RE.test(intent.releaseId)) {
        pinnedReleases.add(intent.releaseId);
        ledgerReleases.add(intent.releaseId);
      }
      if (typeof intent?.jobId === "string" && JOB_ID_RE.test(intent.jobId)) {
        pinnedJobs.add(intent.jobId);
      }
    } catch { /* ignore corrupt intent */ }
  }

  // 2. Scan jobs & pin active/resumable/recent jobs
  const jobDirs = listDirs(path.join(root, "jobs"), JOB_ID_RE);
  const jobMeta = new Map();
  for (const jd of jobDirs) {
    let data = null;
    try { data = jobStatus(jd.name); } catch { /* incomplete job */ }
    jobMeta.set(jd.name, { ...jd, data });
    if (!data) continue;

    if (["queued", "running"].includes(data.status)) {
      activeJobs.add(jd.name);
      pinnedJobs.add(jd.name);
      if (data.releaseId && REL_ID_RE.test(data.releaseId)) pinnedReleases.add(data.releaseId);
      if (data.stagingId && REL_ID_RE.test(data.stagingId)) pinnedReleases.add(data.stagingId);
      if (data.resumeFrom && JOB_ID_RE.test(data.resumeFrom)) pinnedJobs.add(data.resumeFrom);
      if (data.profile?.sourceTreeSha256) pinnedSnapshots.add(data.profile.sourceTreeSha256);
    } else if (data.status === "interrupted" && !data.releaseId && jd.mtimeMs >= cutoffMs) {
      pinnedJobs.add(jd.name);
      if (data.stagingId && REL_ID_RE.test(data.stagingId)) pinnedReleases.add(data.stagingId);
      if (data.profile?.sourceTreeSha256) pinnedSnapshots.add(data.profile.sourceTreeSha256);
    }
  }

  // 3. Scan releases; keep newest `keepReleases` per projectId + recent + already pinned
  const relDirs = listDirs(path.join(root, "releases"), REL_ID_RE);
  const relMeta = new Map();
  const byProject = new Map();
  for (const rd of relDirs) {
    const manifestPath = path.join(rd.path, "release.json");
    let data = null;
    if (fs.existsSync(manifestPath)) {
      try { data = read(manifestPath); } catch { /* broken release.json */ }
    }
    relMeta.set(rd.name, { ...rd, data, isSealed: Boolean(data?.releaseId === rd.name) });
    if (data?.releaseId === rd.name) {
      const pid = String(data.projectId || "unknown");
      if (!byProject.has(pid)) byProject.set(pid, []);
      byProject.get(pid).push({ name: rd.name, mtimeMs: rd.mtimeMs, data });
    }
  }

  for (const list of byProject.values()) {
    list.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (i < keep || (maxAgeMs > 0 && item.mtimeMs >= cutoffMs)) {
        pinnedReleases.add(item.name);
      }
    }
  }

  // 4. Transitive pinning: every kept release pins its backing jobId and snapshot so verifyRelease() never breaks
  for (const relId of [...pinnedReleases]) {
    const rm = relMeta.get(relId);
    if (!rm?.data) continue;
    if (typeof rm.data.jobId === "string" && JOB_ID_RE.test(rm.data.jobId)) {
      pinnedJobs.add(rm.data.jobId);
    }
    if (typeof rm.data.sourceTreeSha256 === "string" && SHA_RE.test(rm.data.sourceTreeSha256)) {
      pinnedSnapshots.add(rm.data.sourceTreeSha256);
    }
  }

  // Keep recent non-active jobs (within maxAgeMs) and pin their references
  if (maxAgeMs > 0) {
    for (const [jobId, jm] of jobMeta.entries()) {
      if (jm.mtimeMs >= cutoffMs) pinnedJobs.add(jobId);
    }
  }
  for (const jobId of [...pinnedJobs]) {
    const jm = jobMeta.get(jobId);
    if (!jm?.data) continue;
    if (jm.data.releaseId && REL_ID_RE.test(jm.data.releaseId)) pinnedReleases.add(jm.data.releaseId);
    if (jm.data.profile?.sourceTreeSha256) pinnedSnapshots.add(jm.data.profile.sourceTreeSha256);
  }

  // 5. Collect reclaimable targets
  const candidates = [];

  for (const [relId, rm] of relMeta.entries()) {
    if (pinnedReleases.has(relId)) continue;
    candidates.push({
      bucket: "releases",
      id: relId,
      path: rm.path,
      reason: rm.isSealed ? "exceeds-retention" : "orphaned-staging",
      bytes: dirBytes(rm.path)
    });
  }

  for (const [jobId, jm] of jobMeta.entries()) {
    if (pinnedJobs.has(jobId)) continue;
    candidates.push({
      bucket: "jobs",
      id: jobId,
      path: jm.path,
      reason: "unreferenced-job",
      bytes: dirBytes(jm.path)
    });
  }

  for (const snap of listDirs(path.join(root, "snapshots"), SHA_RE)) {
    if (pinnedSnapshots.has(snap.name)) continue;
    if (maxAgeMs > 0 && snap.mtimeMs >= cutoffMs) continue;
    candidates.push({
      bucket: "snapshots",
      id: snap.name,
      path: snap.path,
      reason: "unreferenced-snapshot",
      bytes: dirBytes(snap.path)
    });
  }

  for (const ver of listDirs(path.join(root, "verifications"), REL_ID_RE)) {
    if (pinnedReleases.has(ver.name)) continue;
    candidates.push({
      bucket: "verifications",
      id: ver.name,
      path: ver.path,
      reason: "orphaned-verification",
      bytes: dirBytes(ver.path)
    });
  }

  if (clearCache) {
    const cacheRoot = path.join(root, "cache");
    if (fs.existsSync(cacheRoot)) {
      for (const ent of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(cacheRoot, ent.name);
        const bytes = ent.isDirectory() ? dirBytes(full) : (fs.statSync(full).size || 0);
        candidates.push({
          bucket: "cache",
          id: ent.name,
          path: full,
          reason: "clear-cache",
          bytes
        });
      }
    }
  }

  const deleted = [];
  if (apply) {
    for (const item of candidates) {
      fs.rmSync(item.path, { recursive: true, force: true });
      deleted.push({ bucket: item.bucket, id: item.id, reason: item.reason, bytes: item.bytes });
    }
  }

  const byBucket = { releases: 0, jobs: 0, snapshots: 0, verifications: 0, cache: 0 };
  let totalBytes = 0;
  for (const item of candidates) {
    byBucket[item.bucket] = (byBucket[item.bucket] || 0) + 1;
    totalBytes += item.bytes;
  }

  return {
    ok: true,
    applied: Boolean(apply),
    storeDir: root,
    options: { keepReleases: keep, maxAgeDays: days, clearCache: Boolean(clearCache) },
    protected: {
      activeJobs: activeJobs.size,
      ledgerReleases: ledgerReleases.size,
      pinnedReleases: pinnedReleases.size,
      pinnedJobs: pinnedJobs.size,
      pinnedSnapshots: pinnedSnapshots.size
    },
    reclaimableCount: candidates.length,
    reclaimableBytes: totalBytes,
    reclaimedBytes: apply ? totalBytes : 0,
    byBucket,
    items: candidates.map(({ bucket, id, reason, bytes }) => ({ bucket, id, reason, bytes })),
    deleted
  };
}

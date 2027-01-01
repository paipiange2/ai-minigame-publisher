import path from "node:path";
import { digest, write } from "./snapshot.mjs";
import { remoteReceipt } from "./delivery.mjs";

// H5 upload creates a version; it does not necessarily replace the draft's
// main slot. The submit command acts on the app, not on a ZIP or version ID.
export function prepareTapAudit({upload,run,dir,expected,scope,recheck,scheduleFile}) {
  const receipt=remoteReceipt(upload,"upload-h5-package");
  function stop(code, reason) {
    return {status:"uploaded",code,reason,remote:[receipt],
      nextAction:"请在 TapTap 后台核对主包和审核资料。已保留上传回执，请勿重复上传。"};
  }
  let version;
  try { version=String(JSON.parse(upload.stdout).data?.h5VersionId); } catch { /* fail closed */ }
  if (!/^[1-9]\d*$/.test(version)) return stop("BIND_REQUIRED","上传回执没有 H5 版本 ID");
  function query(action,args=[]) {
    const cmd=run(["app",action,...scope,...args,"--json"]);
    if (cmd.exitCode!==0 || cmd.error) return null;
    try {
      const reply=JSON.parse(cmd.stdout);
      return reply.ok===true && reply.data?.status==="completed" ? reply.data.result : null;
    } catch { return null; }
  }
  const main=data=>data?.package_slots?.main;
  const bound=data=>main(data)?.expected?.kind==="h5" && main(data).expected.h5_version_id===version &&
    data.current_bindings?.some(b=>b.slot==="main" && b.package_id===version);
  const current=query("list-packages");
  if (!current?.list?.some(p=>p.package_id===version && p.type==="h5" && p.status==="ready"))
    return stop("BIND_REQUIRED","新 H5 包尚不可绑定");
  if (!bound(current)) {
    const slot=main(current), previous=slot?.expected;
    const matches=expected==null ? previous?.kind==="none" :
      previous?.kind==="h5" && previous.h5_version_id===String(expected);
    if (!slot?.available || !matches) return stop("BIND_CONFLICT","当前主包与计划中的旧版本不符，未更换主包");
    const change={slot:"main",expected:previous,package:{id:version,type:"h5"}};
    write(path.join(dir,"bind-main.json"),change);
    recheck();
    const result=query("select-package",["--data","@bind-main.json","--idempotency-key",digest([scope,change]),"--yes"]);
    if (result?.package_id!==version || !bound(query("list-packages")))
      return stop("BIND_UNCONFIRMED","未能回读确认新主包");
  }
  const snapshot=query("prepare-review-snapshot");
  if (snapshot?.status!=="ready" || !snapshot.version_id) return stop("REVIEW_REQUIRED","未取得有效审核快照");
  const precheck=query("precheck-review",["--data",scheduleFile]);
  const passed=precheck?.preaudit_status ? precheck.preaudit_status==="passed" : precheck?.preaudit_passed===true;
  if (!passed || precheck.version_id!==snapshot.version_id || precheck.blockers?.length ||
      precheck.warnings?.length || snapshot.warnings?.length) {
    return {...stop("REVIEW_REQUIRED","审核资料有变更、阻塞、警告或未通过预审"),
      precheck:{versionId:snapshot.version_id,verdict:precheck?.preaudit_status??"unknown",
        blockers:precheck?.blockers?.length??0,warnings:(precheck?.warnings?.length??0)+(snapshot.warnings?.length??0)}};
  }
  recheck();
  const last=query("prepare-review-snapshot");
  if (!bound(query("list-packages")) || digest(last)!==digest(snapshot))
    return stop("BIND_CONFLICT","预检后主包或资料已变化，停止提审");
  return null;
}

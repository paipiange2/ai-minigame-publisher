import fs from 'node:fs';
import path from 'node:path';
import { validateXiaohongshuImage } from './publish.mjs';
import { checkAssets } from './adapt/validate.mjs';
import { source, snapshot } from './adapt/snapshot.mjs';

// Rank delivery paths by the work actually remaining, not by platform popularity.
export function preflight(inspection, config, platforms, doctor) {
  const i = inspection, signals = i.signals;
  let assetError, external = [], readyEvent = false;
  if (i.webRoot) {
    try {
      const src = source(i.projectDir);
      readyEvent = src.profile.ready;
      external = checkAssets(snapshot(src));
    } catch (err) { assetError = err.message; }
  }
  const rows = platforms.map(p => {
    const id = p.id, cfg = config.platforms?.[id] || {};
    const env = doctor.platforms.find(d=>d.id === id);
    const compatible = p.acceptedProjectKinds.includes(i.detectedKind);
    const blockers = [], warnings = [], fixes = [];
    const need = (condition, issue, fix) => {
      if (condition) { blockers.push(issue); fixes.push(fix); }
    };
    const handoff = p.tier === 'C';
    const manual = handoff || p.tier === 'B' || (id === 'meta-horizon' && i.detectedKind !== 'meta-apk');
    const route = handoff ? '源码交接' : manual ? '打包交接' : '官方工具';
    if (!compatible) {
      need(true,'工程类型不匹配',`请准备 ${p.acceptedProjectKinds.join(' / ')} 工程。`);
    } else {
      if (!handoff) need(assetError,assetError,'修复引用、入口或文件名后重新体检。');
      if (!manual) {
        if (env.readiness === 'needs_cli') need(true,`缺少 ${env.uploadCli?.name || '官方 CLI'}`,
          env.autoInstallSupported ? '在发布页勾选此平台并安装缺失工具。' : env.installHint || '请安装官方工具。');
        if (Object.values(env.envStatus).includes('missing')) need(true,'缺少平台密钥','在发布页配置对应平台凭证。');
        if (env.readiness === 'needs_auth') need(true,'尚未登录','在发布页完成官方授权。');
        else if (env.auth?.loggedIn !== true && env.readiness==='ready') warnings.push('未核实登录态，请在发布页刷新授权。');
      }
      if (p.maxBundleSizeMB && i.totalSizeMB > p.maxBundleSizeMB) warnings.push(`未压缩体积超过 ${p.maxBundleSizeMB} MiB，压缩后复核。`);
      if (external.length || signals.externalUrlCount) warnings.push('检测到外部地址，请将依赖资源本地化并验证离线启动。');
      if (id.startsWith('taptap-')) need(!cfg.devId || !cfg.appId,'缺少 devId / appId','填写 TapTap 开发者 ID 和应用 ID。');
      if (id==='roblox-build') need(!cfg.universeId || !cfg.placeId,'缺少目标体验或场景','填写 universeId 和 placeId。');
      if (id==='itch-io') need(!cfg.target,'尚未指定推送频道','配置 target，或手动上传 ZIP。');
      if (id==='bilibili-toy') {
        need(i.indexHtmlBytes > 1048576,'入口超过 1 MiB','将内联代码和大资源拆分到独立文件。');
        need(cfg.mode==='update' && !cfg.toyId,'更新缺少 toyId','填写要更新的作品 ID。');
      }
      if (id==='douyin-xiaozhan') need(i.detectedKind==='h5-web' && !signals.hasFeedDetailSplit,'尚未拆分 Feed 与详情页','先使用抖音适配工具完成拆页。');
      if (id==='youtube-playables') {
        if (!signals.hasYtGameSdk) warnings.push(readyEvent ? '在六端适配中注入 YouTube SDK。' : '接入 SDK，或在首帧可交互后发出 easygame:ready 再适配。');
        warnings.push('交付前运行官方 SDK Test Suite。');
      }
      if (id==='telegram-miniapp' && !/^https:\/\//.test(cfg.webAppUrl || '')) warnings.push('需部署 HTTPS 地址并在 Telegram 客户端验证。');
      if (id==='wechat-minigame' && i.totalSizeMB > 4) warnings.push('请核对 4 MiB 主包限制并按需分包。');
      if (id==='xiaohongshu-widget') {
        for (const [label,value] of [['标题',cfg.appName || config.title || i.inferredTitle],['短简介',cfg.slogan || config.summary || i.inferredSummary]]) {
          const text = String(value || '').trim();
          need(!text || text.length>14,`${label}需 1–14 字符`,'在素材中心编辑并应用中文短文案。');
        }
        need(!/^([1-9]\d*|0)\.([1-9]\d*|0)\.([1-9]\d*|0)$/.test(config.version || '1.0.0'),'版本号格式错误','使用三段整数，例如 1.0.0。');
        need(!cfg.category && !cfg.categories?.length,'缺少类目','从小红书官方类目中选一项填入 category。');
        const icon = cfg.icon || (fs.existsSync(path.join(i.projectDir,'icon.png'))?'icon.png':'icon.jpg');
        for (const [role,name,file] of [['icon','图标',icon],['cover','封面',cfg.cover || config.cover || i.coverCandidate]]) {
          const full = file && path.resolve(i.projectDir,file);
          const check = full && fs.statSync(full,{throwIfNoEntry:false})?.isFile() && validateXiaohongshuImage(full,role);
          need(!check?.ok,`${name}：${check?.errors?.join('；') || '缺失'}`,'生成并应用 1:1 图标、3:4 封面。');
        }
        if (i.totalBytes>30*1024**2) warnings.push('工程超过 30 MiB，请用 xhs audit 复核实际包体积。');
        warnings.push('送审前需核对分级并扫码真机试玩。');
      }
    }
    const status = !compatible ? 'incompatible' : blockers.length ? 'blocked' : manual ? 'handoff' : 'candidate';
    return {id,name:p.name,route,status,blockers,warnings,fixes:[...new Set(fixes)]};
  });
  const rank = {candidate:0,handoff:1,blocked:2,incompatible:3};
  rows.sort((a,b)=>rank[a.status]-rank[b.status] || Number(a.route==='源码交接')-Number(b.route==='源码交接') ||
    a.blockers.length-b.blockers.length || a.warnings.length-b.warnings.length);
  return {kind:i.detectedKind, sizeMB:i.totalSizeMB, checkedAt:doctor.checkedAt, authChecked:doctor.authChecked,
    counts:Object.fromEntries(Object.keys(rank).map(key=>[key,rows.filter(r=>r.status===key).length])),
    recommended:rows.filter(r=>!r.blockers.length).slice(0,3).map(r=>r.id),rows};
}

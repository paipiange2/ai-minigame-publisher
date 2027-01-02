import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { createRequire } from 'node:module';

export const VERSION = '3.3.0';

// One mutually exclusive bucket per destination. Preserve the original adapter
// status separately: e.g. a package may already have uploaded before a blocker.
export function resultBucket(r) {
  if (r.outcomeUnknown || r.status === 'unknown' || r.code === 'OUTCOME_UNKNOWN') return 'unknown';
  if (r.previewConfirmationRequired) return 'awaitingPreview';
  if (['AUDIT_FAILED','BIND_REQUIRED','BIND_CONFLICT','BIND_UNCONFIRMED','REVIEW_REQUIRED','RELEASE_STALE'].includes(r.code)) return 'blocked';
  const buckets = { submitted:'submitted', live:'live', uploaded:'uploaded', packaged:'packaged',
    manual_handoff:'manualHandoff', awaiting_user:'manualHandoff', ready:'ready', pack_ready:'packReady', handoff_ready:'handoffReady',
    failed:'failed', rejected:'failed' };
  return Object.hasOwn(buckets, r.status) ? buckets[r.status] : 'blocked';
}

export function summarize(results) {
  const counts = { total:results.length, live:0, submitted:0, uploaded:0, packaged:0, manualHandoff:0,
    ready:0, packReady:0, handoffReady:0, awaitingPreview:0, blocked:0, failed:0, unknown:0 };
  for (const r of results) counts[resultBucket(r)]++;
  return { ...counts, precheckBlocked:results.filter(r => r.status === 'precheck_blocked').length,
    pending: counts.blocked + counts.awaitingPreview + counts.ready + counts.packReady + counts.handoffReady + counts.packaged + counts.manualHandoff };
}

const require = createRequire(import.meta.url);
const dir = path.dirname(require.resolve('./publish.mjs'));
const deps = ['acorn@8.15.0','eslint-scope@8.4.0','playwright-core@1.61.1'];
const installArgs = ['install','--prefix',dir,'--no-save','--no-package-lock','--ignore-scripts','--no-audit','--no-fund',...deps];

export async function repairEnvironment() {
  const missing = (await environmentChecks()).filter(c=>!c.ok);
  const options = {cwd:dir,windowsHide:true,timeout:300000};
  if (missing.some(c=>deps.some(spec=>spec.startsWith(c.name+'@')))) {
    if (process.platform === 'win32') {
      const npm = path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
      await promisify(execFile)(process.execPath,[npm,...installArgs],options);
    } else await promisify(execFile)('npm',installArgs,options);
  }
  if (missing.some(c=>c.name === 'Chromium')) {
    const cli = path.join(path.dirname(require.resolve('playwright-core/package.json')), 'cli.js');
    await promisify(execFile)(process.execPath,[cli,'install','chromium','--only-shell'],options);
  }
}

export async function environmentChecks() {
  const checks = [{ name:'Node.js', ok:Number(process.versions.node.split('.')[0]) >= 18,
    detail:process.version, fix:'请安装 Node.js 22 或 24 并重启工作台。' }];
  const install = `npm install --prefix "${dir}" --no-save --no-package-lock --ignore-scripts ${deps.join(' ')}`;
  for (const name of ['acorn','eslint-scope','playwright-core']) {
    let ok = false;
    try { await import(name); ok = true; } catch { /* Optional on the basic publishing path. */ }
    checks.push({ name, ok, detail:ok ? '可加载' : '可选依赖缺失或无法加载', fix:install });
  }
  try {
    const {stdout} = await promisify(execFile)('ffmpeg',['-version'],{windowsHide:true,timeout:5000});
    checks.push({name:'FFmpeg',ok:true,detail:stdout.split(' ').slice(0,3).join(' ')});
  } catch {
    checks.push({name:'FFmpeg',ok:false,detail:'仅录屏转码需要',fix:'安装支持 libx264 的 FFmpeg 后加入 PATH，重启工作台。'});
  }
  let browser;
  try {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ chromiumSandbox:true, timeout:15000 });
    checks.push({ name:'Chromium', ok:true, detail:browser.version() });
  } catch {
    let cli = path.join(dir,'node_modules','playwright-core','cli.js');
    try { cli = path.join(path.dirname(require.resolve('playwright-core/package.json')), 'cli.js'); } catch {}
    checks.push({ name:'Chromium', ok:false, detail:'无法启动，请检查浏览器安装、沙箱及系统依赖', fix:`node "${cli}" install chromium --only-shell` });
  } finally { await browser?.close(); }
  return checks;
}

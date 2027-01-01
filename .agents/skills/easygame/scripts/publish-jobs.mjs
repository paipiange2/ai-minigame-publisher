import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./publish.mjs',import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();

export function retryCandidates(results) {
  return results.filter(r => r.bucket === 'failed' && !r.outcomeUnknown &&
    !r.remote?.some(step => step.status !== 'failed' && step.status !== 'rejected') &&
    !r.steps?.some(step => step.fileId || (step.exitCode === 0 && /upload|submit|publish$|create-mini/.test(step.step)))
  ).map(r => r.platformId);
}

// Never serve an arbitrary path returned by a CLI or embedded in a project.
export function xhsPreview(dir) {
  const root = path.join(dir,'dist-publish','xiaohongshu-widget');
  try {
    const session = JSON.parse(fs.readFileSync(path.join(root,'xhs-session.json'),'utf8'));
    const review = session.previewReview;
    if (review?.status !== 'awaiting_user' || !review.pkgSha256) return null;
    const file = review.qrCodePath;
    if (!file || !/^preview-qr-[a-f0-9]{8}-\d+\.png$/.test(path.basename(file)) ||
        path.dirname(fs.realpathSync(file)) !== path.join(fs.realpathSync(dir),'dist-publish','xiaohongshu-widget') ||
        fs.statSync(file).size > 2*1024*1024) return null;
    const bytes = fs.readFileSync(file);
    return { id:digest(JSON.stringify([session.context,review,digest(bytes)])), sha:review.pkgSha256,
      qr:`data:image/png;base64,${bytes.toString('base64')}` };
  } catch { return null; }
}

function run(args,env,progress) {
  return new Promise(resolve => {
    const child = fork(cli,args,{silent:true,windowsHide:true,execArgv:[],env,timeout:900000});
    let output = '', size = 0;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk => { size += chunk.length; if (size <= 32*1024*1024) output += chunk; });
    child.stderr.resume();
    child.on('message', progress);
    child.on('error', () => resolve(null));
    child.on('close', () => {
      try { resolve(JSON.parse(output)); } catch { resolve(null); }
    });
  });
}

// Persist only the task index, never credentials, confirmation tokens or CLI output.
export function createPublishJobs(settingsPath) {
  const root = path.join(path.dirname(settingsPath),'publish-jobs');
  const active = new Map(), recent = new Map();
  const key = dir => digest(fs.realpathSync(dir));
  const file = dir => path.join(root,`${key(dir)}.json`);
  function list(dir) {
    let tasks = [];
    try { tasks = JSON.parse(fs.readFileSync(file(dir),'utf8')); } catch { /* first run */ }
    return tasks.map(t => {
      if (t.state !== 'running') return t;
      const current = active.get(key(dir));
      if (current?.id === t.id) return current;
      return {...t, state:'unknown', error:'任务中断，请先核对平台回执。', retry:[]};
    });
  }
  function save(dir,tasks) {
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    const name = file(dir), temp = `${name}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp,JSON.stringify(tasks),{mode:0o600});
    fs.renameSync(temp,name);
  }
  function start(dir,meta,args,env,launchpadUrl) {
    const id = randomUUID(), project = key(dir);
    if (active.has(project)) throw new Error('该项目已有发布任务，请等待结束。');
    const task = {id,...meta,startedAt:now(),state:'running',done:[],retry:[]};
    const tasks = [task,...list(dir).slice(0,29)];
    save(dir,tasks);
    active.set(project,task);
    const result = run(args,env,({current,done}) => Object.assign(task,{current,done})).then(report => {
      if (!report?.results) {
        task.state = 'unknown';
        task.error = report?.error || '未取得明确结果，请核对平台回执，不要重复提交。';
        return {ok:false,error:task.error};
      }
      task.done = report.results.map(r => [r.platformId,r.bucket]);
      task.summary = report.summary;
      task.retry = retryCandidates(report.results);
      task.state = report.summary.unknown ? 'unknown' : report.summary.failed ? 'failed' : report.summary.pending ? 'pending' : 'done';
      for (const r of report.results) {
        if (r.platformId === 'xiaohongshu-widget' && r.status === 'uploaded') {
          const preview = xhsPreview(dir);
          if (preview && preview.sha === r.artifact?.sha256) {
            task.previewId = preview.id;
            r.qrDataUrl = preview.qr;
          }
        }
      }
      return {ok:report.ok,report,launchpadUrl};
    }).catch(() => {
      task.state = 'unknown'; task.error = '任务异常中断，请核对平台回执。';
      return {ok:false,error:task.error};
    }).then(data => {
      task.finishedAt = now(); task.current = null;
      active.delete(project);
      try { save(dir,tasks); } catch { task.error = '任务索引保存失败，请查看本地发布报告。'; }
      recent.set(project,{id,data,task});
      if (recent.size > 12) recent.delete(recent.keys().next().value);
      return data;
    });
    return {id,result};
  }
  return {start,list,busy:dir => active.has(key(dir)),get busyAny(){return active.size > 0;},
    result(dir,id) { const match = recent.get(key(dir)); return match?.id === id ? match.data : undefined; }};
}

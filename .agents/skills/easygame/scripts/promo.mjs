import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { inspectProject, loadProjectConfig, createZipFromDir, publishDigest, runDoctor } from './publish.mjs';
import { VERSION } from './publish-health.mjs';
import { digest, fail, inside, read, write } from './adapt/snapshot.mjs';
import { openBrowser } from './adapt/validate.mjs';
import { draftText, languages, localizedText, keyArt, validateText } from './promo-ai.mjs';
import { preflight } from './promo-check.mjs';
import { capture } from './promo-capture.mjs';
import { renderArt, recommendedFiles } from './promo-art.mjs';

function choices(input,allowed) {
  const items=[...new Set(String(input).split(',').map(v=>v.trim()))];
  if (items.some(v=>!allowed.includes(v))) fail('INVALID_OPTIONS',`可选值：${allowed.join(', ')}`);
  return items;
}
function existingCover(i,config) {
  const file=config.cover || i.coverCandidate;
  if (!file || !/\.(png|jpe?g|webp)$/i.test(file)) return;
  // Avoid embedding the previous poster (including its old title) in a new one.
  if (/^dist-publish[\\/]promo[\\/]/i.test(file)) return;
  const full=path.resolve(i.projectDir,file);
  if (!fs.statSync(full,{throwIfNoEntry:false})?.isFile() || fs.statSync(full).size>16*1024**2) return;
  inside(fs.realpathSync(i.projectDir),fs.realpathSync(full));
  return fs.readFileSync(full);
}

export function kitDirectory(project,id,create=false) {
  if (!/^[a-f0-9-]{36}$/.test(id)) fail('BAD_ID','素材编号无效。');
  let dir=fs.realpathSync(project);
  for (const name of ['dist-publish','promo',id]) {
    dir=path.join(dir,name);
    if (create && !fs.existsSync(dir)) fs.mkdirSync(dir);
    if (!fs.lstatSync(dir).isDirectory()) fail('BAD_DIR','素材目录不可使用链接。');
  }
  return dir;
}
export function kitFile(project,id,file) {
  if (!/^(?:(?:icon|cover|square|banner|story|screen-\d+)\.png|gameplay\.(?:mp4|gif)|copy\.json|report\.json|materials\.zip)$/.test(file)) fail('BAD_FILE','未知素材。');
  const dir=kitDirectory(project,id);
  const full=path.join(dir,file);
  if (!fs.lstatSync(full).isFile()) fail('BAD_FILE','素材文件不可用。');
  return full;
}

export async function generate(project,registry,platforms,options={},settings,config=loadProjectConfig(project).data) {
  const parts=choices(options.parts ?? 'check,copy,art,video',['check','copy','art','video']);
  const locales=choices(options.languages ?? 'zh-CN,en',languages);
  const seconds=Number(options.seconds ?? 6);
  if (!Number.isInteger(seconds) || seconds<3 || seconds>20) fail('INVALID_DURATION','录屏时长应为 3–20 秒。');
  const ai=options.ai ?? 'off';
  if (!['off','copy','image','both'].includes(ai)) fail('BAD_AI','AI 模式应为 off、copy、image 或 both。');
  const aiCopy=['both','copy'].includes(ai), aiImage=['both','image'].includes(ai);
  if ((aiCopy && !parts.includes('copy')) || (aiImage && !parts.includes('art'))) fail('BAD_AI','请勾选对应的文案或图片任务。');
  if (aiImage && !String(options.imageModel || '').trim()) fail('NO_MODEL','请指定图片模型名称。');
  const i=inspectProject(project,config);
  const meta={title:String(config.title || i.inferredTitle || path.basename(project)).slice(0,80),
    summary:String(config.summary || i.inferredSummary || '').slice(0,600)};
  const report={ok:true,version:VERSION,title:meta.title,parts,warnings:[],platforms:platforms.map(p=>p.id)};
  if (parts.includes('check')) {
    report.check=preflight(i,config,platforms,runDoctor(registry,platforms,{
      checkAuth:options.auth===true,configuredKeys:options.configuredKeys
    }));
    if (parts.length===1) return report;
  }
  const input=await publishDigest(project,loadProjectConfig(project).data);
  const id=randomUUID(), output=kitDirectory(project,id,true);
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'easygame-promo-'));
  const fallback=draftText(meta,locales);
  let browser;
  try {
    if (parts.includes('copy')) {
      report.copy=fallback;report.copySource='template';
      if (aiCopy) {
        try { report.copy=await localizedText(settings,meta,locales);report.copySource='ai'; }
        catch (err) { report.warnings.push(`AI 文案不可用，已使用本地草稿。${aiMessage(err)}`); }
      }
      write(path.join(output,'copy.json'),report.copy);
    }
    if (parts.includes('art') || parts.includes('video')) {
      browser=await openBrowser().catch(()=>null);
      if (!browser) report.warnings.push('Chromium 无法启动，暂未生成图片及录屏。请在发布页执行环境自检并安装或修复 Chromium。');
    }
    if (browser) {
      let image;
      if (aiImage) {
        try { image=await keyArt(settings,options.imageModel,meta,String(options.style || '').slice(0,400)); }
        catch (err) { report.warnings.push(`AI 生图不可用，改用本地素材。${aiMessage(err)}`); }
      }
      const takeScreens=async()=>{
        try { report.media=await capture(browser,project,temp,output,parts.includes('video')?seconds:0,report.warnings); }
        catch (err) { report.warnings.push(`试玩未完成：${err.message.slice(0,300)}`); }
      };
      if (parts.includes('video')) await takeScreens();
      if (parts.includes('art')) {
        const text=(report.copy || fallback)[locales[0]];
        for (const kind of ['ai','cover','screenshot']) {
          if (kind==='screenshot' && !parts.includes('video')) await takeScreens();
          const bytes=kind==='ai' ? image : kind==='cover' ? existingCover(i,config) :
            report.media?.screenshots.length && fs.readFileSync(path.join(output,'screen-1.png'));
          if (!bytes) continue;
          try { report.art=await renderArt(browser,output,bytes,text);report.artSource=kind;break; }
          catch { report.warnings.push(`无法处理${kind==='ai'?'生成图片':'本地图片'}，请检查图片格式与尺寸。`); }
        }
        if (report.art) report.assetsByPlatform=Object.fromEntries(platforms.map(p=>[p.id,recommendedFiles(p.id)]));
        else report.warnings.push('未取得可用图片，请配置有效封面或修复游戏启动问题。');
      }
    }
    if (input!==await publishDigest(project,loadProjectConfig(project).data)) fail('SOURCE_CHANGED','工程在生成期间已变化，请重新生成。');
    report.partial=Boolean((aiImage && report.artSource!=='ai') || (aiCopy && report.copySource!=='ai') ||
      (parts.includes('video') && !report.media?.video?.length) || (parts.includes('art') && !report.art));
    report.id=id;report.inputDigest=input;
    report.files=Object.fromEntries(fs.readdirSync(output).map(file=>[file,digest(fs.readFileSync(path.join(output,file)))]));
    write(path.join(output,'report.json'),report);
    createZipFromDir(output,path.join(output,'materials.zip'),{reproducible:true});
    return {...report,output};
  } finally {
    await browser?.close();
    fs.rmSync(temp,{recursive:true,force:true});
  }
}
function aiMessage(err) {
  return ['AI_DISABLED','AI_URL','AI_HTTP','BAD_COPY','BAD_IMAGE','AI_SIZE'].includes(err.code)?err.message:'请检查模型连接和返回格式。';
}

export async function applyKit(project,{id,locale,copy,art}) {
  const report=read(kitFile(project,id,'report.json'));
  const config=loadProjectConfig(project).data;
  if (report.inputDigest!==await publishDigest(project,config)) fail('STALE','工程已变化，请重新生成素材。');
  if (!locale && !art) fail('NO_CHANGE','请选择要应用的文案或素材。');
  const next=structuredClone(config);
  next.platforms ||= {};
  const xhs=report.platforms.includes('xiaohongshu-widget');
  if (locale) {
    if (!languages.includes(locale) || !report.copy?.[locale]) fail('BAD_LOCALE','该语言没有草稿。');
    const row=validateText(copy || report.copy[locale]);
    Object.assign(next,{title:row.title,summary:row.summary,tags:row.tags,category:row.category});
    if (xhs && locale==='zh-CN') {
      if (row.title.length>14 || row.slogan.length>14) fail('BAD_XHS','小红书标题和短简介最多 14 字符，请编辑后应用。');
      Object.assign(next.platforms['xiaohongshu-widget'] ||= {},{appName:row.title,slogan:row.slogan});
    }
  }
  if (art) {
    if (!report.art) fail('NO_ART','该任务未生成图片。');
    for (const name of ['cover.png','icon.png','banner.png']) {
      if (digest(fs.readFileSync(kitFile(project,id,name)))!==report.files[name]) fail('ART_CHANGED','图片已变化，请重新生成。');
    }
    const base=`dist-publish/promo/${id}/`;
    next.cover=base+'cover.png';
    if (xhs) Object.assign(next.platforms['xiaohongshu-widget'] ||= {},{icon:base+'icon.png',cover:next.cover});
    if (report.platforms.includes('bilibili-toy')) Object.assign(next.platforms['bilibili-toy'] ||= {},{icon:base+'icon.png',poster:base+'banner.png'});
  }
  const backup=path.join(project,'.studio-backup');
  if (!fs.existsSync(backup)) fs.mkdirSync(backup);
  if (!fs.lstatSync(backup).isDirectory()) fail('BAD_DIR','备份目录不可使用链接。');
  write(path.join(backup,`promo-${id}.json`),config);
  write(path.join(project,'publish.config.json'),next);
  return {ok:true,backup:`.studio-backup/promo-${id}.json`};
}

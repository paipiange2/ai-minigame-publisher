import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { replay } from './adapt/validate.mjs';
import { snapshot, source } from './adapt/snapshot.mjs';

const exec = promisify(execFile);
const ffmpeg = (cwd,args) => exec('ffmpeg',['-nostdin','-loglevel','error','-y',...args],
  {cwd,timeout:60000,windowsHide:true,maxBuffer:256*1024});

// Capture the composited page (including WebGL) on a real-time clock. Rebind
// after reopen, and take a sample after each assertion, even with virtual time.
function recorder(dir,seconds) {
  let currentPage, timer, startTime, inFlight, step=0;
  const frames=[];
  const clicks=[];
  const stop = () => clearInterval(timer);
  async function frame() {
    if (inFlight) return inFlight;
    const ms = Date.now()-startTime;
    if (ms > seconds*1000 || frames.length>=seconds*24) { stop(); return; }
    const page=currentPage();
    if (page.isClosed()) return;
    const file=`f${frames.length}.png`;
    inFlight=page.screenshot({scale:'css',timeout:2500}).then(bytes=>{
      fs.writeFileSync(path.join(dir,file),bytes);
      frames.push({file,ms});
    }).finally(()=>{ inFlight=null; });
    return inFlight;
  }
  return {frames,clicks,stop,
    async frame(pacedSteps) {
      // A timer sample can have started before the action being asserted.
      await inFlight;
      await frame();
      if (pacedSteps) {
        const deadline=startTime+(++step)*seconds*1000/(pacedSteps+1);
        if (deadline>Date.now()) await delay(deadline-Date.now());
      }
    },
    async start(getPage) {
      currentPage=getPage;
      startTime=Date.now();
      await frame();
      timer=setInterval(()=>frame().catch(()=>{}),80);
    },
    async finish(verified) {
      // With no declared replay, try only visible game controls inside the
      // network-isolated context. Never count this as verified gameplay.
      if (!verified) {
        const page=currentPage();
        for (let i=0;i<4 && Date.now()-startTime<seconds*1000-500;i++) {
          await delay(350);
          const play=page.getByRole('button',{name:/开始|再来|试玩|start|play|restart|開始/i}).first();
          const target=await play.isVisible()?play:page.locator('canvas:visible').first();
          const box=await target.boundingBox({timeout:250}).catch(()=>null);
          if (!box) break;
          await target.click({timeout:500,position:{x:box.width*[.5,.38,.67,.5][i],y:box.height*.52}})
            .then(()=>clicks.push(i+1)).catch(()=>{});
        }
      }
      await delay(Math.max(0,seconds*1000-(Date.now()-startTime)));
      stop();
      await inFlight;
    }
  };
}

async function encode(dir,output,frames,seconds) {
  output=path.resolve(output);
  if (frames.length<2) throw Error('有效录屏帧不足');
  const entries=frames.map(({file,ms},i)=>`file ${file}\nduration ${Math.max(.01,((frames[i+1]?.ms ?? seconds*1000)-ms)/1000)}`);
  fs.writeFileSync(path.join(dir,'frames.txt'),entries.join('\n')+`\nfile ${frames.at(-1).file}\n`);
  const input=['-f','concat','-safe','1','-i','frames.txt'];
  const mp4=path.join(output,'gameplay.mp4');
  const scale='scale=540:960:force_original_aspect_ratio=decrease,pad=540:960:(ow-iw)/2:(oh-ih)/2:color=0x101828,setsar=1';
  await ffmpeg(dir,[...input,'-vf',`${scale},fps=20`,'-threads','2','-c:v','libx264','-crf','19','-pix_fmt','yuv420p','-movflags','+faststart','-an',mp4]);
  await ffmpeg(dir,['-i',mp4,'-filter_complex','fps=9,scale=270:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer','-loop','0',path.join(output,'gameplay.gif')]);
}

export async function capture(browser,project,work,output,seconds,warnings) {
  const src=source(project), root=snapshot(src);
  const camera=seconds ? recorder(work,seconds) : null;
  const result=await replay(browser,root,src.config,work,'source',camera);
  const files=['start.png','playing.png','settled.png'].filter(name=>fs.existsSync(path.join(work,name)));
  const frames=camera?.frames || [];
  if (frames.length) files.push(frames[Math.floor(frames.length*.5)].file,frames.at(-1).file);
  const screenshots=[];
  for (const name of files) {
    const bytes=fs.readFileSync(path.join(work,name));
    if (screenshots.some(prev=>bytes.equals(fs.readFileSync(path.join(output,prev))))) continue;
    const dest=`screen-${screenshots.length+1}.png`;
    fs.writeFileSync(path.join(output,dest),bytes);
    screenshots.push(dest);
  }
  const media={screenshots,frames:frames.length,seconds,verified:result.status==='passed',
    mode:result.interaction?'replay':camera?.clicks.length?'explore':'first-frame',video:[],sourceHash:src.tree.sha};
  if (!media.verified) warnings.push('未配置可验证的试玩脚本，仅采集首屏或探索性输入。建议配置 adapt.replay。');
  if (camera) {
    try {
      await encode(work,output,frames,seconds);
      media.video=['gameplay.mp4','gameplay.gif'];
    } catch(err) {
      for (const file of ['gameplay.mp4','gameplay.gif']) fs.rmSync(path.join(output,file),{force:true});
      warnings.push(err.code==='ENOENT'?'未找到 FFmpeg，请安装后将 ffmpeg 加入 PATH，截图已保留。':'录屏编码失败，请检查 FFmpeg 的 libx264 与 GIF 支持。');
    }
  }
  return media;
}

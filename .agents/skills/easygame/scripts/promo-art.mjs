import fs from 'node:fs';
import path from 'node:path';
import { validateXiaohongshuImage } from './publish.mjs';

// Shared export sizes are suggestions, not claims of official approval.
export const formats = [
  ['icon',512,512],['cover',900,1200],['square',1080,1080],['banner',1280,720],['story',1080,1920]
];
const presets = {
  'xiaohongshu-widget':['icon','cover'], 'bilibili-toy':['icon','banner'],
  'youtube-playables':['square','banner'], 'telegram-miniapp':['icon','story'],
  'douyin-xiaozhan':['icon','cover','story'], 'douyin-interest-card':['square','story'],
  'itch-io':['banner','square'], 'crazygames':['banner','square']
};
export function recommendedFiles(id) {
  return (presets[id] || ['icon','square','banner']).map(k=>k+'.png');
}

export async function renderArt(browser, output, bytes, copy) {
  const page=await browser.newPage();
  try {
    await page.route('**/*',route=>route.abort());
    await page.evaluate(async base64=>{
      const image=new Image();
      image.src='data:'+'image/png;'+'base64,'+base64;
      await image.decode();
      window.art=image;
    },bytes.toString('base64'));
    const cards=[];
    for (const [kind,width,height] of formats) {
      const encoded=await page.evaluate(({kind,w,h,title,slogan})=>{
        const img=window.art, canvas=document.createElement('canvas');
        canvas.width=w; canvas.height=h;
        const ctx=canvas.getContext('2d');
        function crop(x,y,width,height,zoom=1) {
          const scale=Math.max(width/img.width,height/img.height)*zoom;
          const sw=width/scale,sh=height/scale;
          ctx.drawImage(img,(img.width-sw)/2,(img.height-sh)/2,sw,sh,x,y,width,height);
        }
        if (kind==='icon') {
          crop(0,0,w,h);
        } else {
          const wide=w>h, unit=Math.min(w,h);
          ctx.filter=`blur(${Math.ceil(unit*.035)}px) saturate(150%)`;
          crop(-80,-80,w+160,h+160);
          ctx.filter='none';
          const fade=ctx.createLinearGradient(0,0,wide?w:0,wide?0:h);
          fade.addColorStop(0,wide?'rgba(5,12,32,.96)':'rgba(5,12,32,.24)');
          fade.addColorStop(1,wide?'rgba(7,17,38,.38)':'rgba(5,12,32,.98)');
          ctx.fillStyle=fade;ctx.fillRect(0,0,w,h);
          const area=wide?{x:w*.54,y:h*.08,w:w*.4,h:h*.84}:{x:w*.07,y:h*.055,w:w*.86,h:h*.61};
          const factor=Math.min(area.w/img.width,area.h/img.height);
          const iw=img.width*factor,ih=img.height*factor;
          const ix=area.x+(area.w-iw)/2, iy=area.y+(area.h-ih)/2;
          ctx.save();ctx.beginPath();ctx.roundRect(ix,iy,iw,ih,unit*.038);
          ctx.shadowColor='#0009';ctx.shadowBlur=unit*.045;ctx.shadowOffsetY=unit*.018;
          ctx.fillStyle='#122240';ctx.fill();ctx.shadowColor='transparent';ctx.clip();
          ctx.drawImage(img,ix,iy,iw,ih);ctx.restore();
          const x=wide?w*.065:w/2, max=wide?w*.43:w*.89;
          ctx.textAlign=wide?'left':'center';ctx.textBaseline='middle';
          const font='"Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
          const fit=(text,size,weight)=>{
            ctx.font=`${weight} ${size}px ${font}`;
            while(ctx.measureText(text).width>max && size>unit*.034) ctx.font=`${weight} ${--size}px ${font}`;
          };
          ctx.fillStyle='#fff';fit(title,Math.round(unit*.098),900);
          ctx.fillText(title,x,wide?h*.435:h*.776,max);
          ctx.fillStyle='#8af8de';fit(slogan,Math.round(unit*.043),700);
          ctx.fillText(slogan,x,wide?h*.615:h*.895,max);
        }
        return canvas.toDataURL('image/png').split(',')[1];
      },{kind,w:width,h:height,title:copy.title,slogan:copy.slogan});
      const file=kind+'.png';
      fs.writeFileSync(path.join(output,file),Buffer.from(encoded,'base64'));
      if (kind==='icon'||kind==='cover') {
        const checked=validateXiaohongshuImage(path.join(output,file),kind);
        if (!checked.ok) throw Error(checked.errors.join('；'));
      }
      cards.push({file,width,height});
    }
    return cards;
  } finally { await page.close(); }
}

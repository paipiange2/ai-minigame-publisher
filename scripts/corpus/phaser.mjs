import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Replay coordinates use the scene's logical pixels, independent of CSS scale.
const games = [
  ['prism','折光灯塔',0x6be6fc,mirrors,'点击镜片切换斜向。八次内把金色光束引入右侧光环。',
    '转镜 0 / 8',[140,340,'转镜 1 / 8'],[140,100,'转镜 2 / 8'],[260,100,'转镜 3 / 8'],[260,280,'光路接通']],
  ['floes','浮冰邮路',0x93ebff,floes,'点击小球的上下左右方向，滑到障碍前才停。集齐三颗晶石再回港。',
    '晶石 0/3 · 余 14 滑',[170,70,'晶石 1/3 · 余 13 滑'],[170,350,'晶石 1/3 · 余 12 滑']],
  ['ballast','云港吊架',0xf5a882,ballast,'按队列放满四块配重，使两侧重量乘距离之和相等。点已放的块可撤回至该步。',
    '力矩 0 · 已放 0/4',[252,222,'力矩 5 · 已放 1/4'],[44,222,'力矩 -4 · 已放 2/4'],[304,222,'力矩 4 · 已放 3/4'],[96,222,'平稳起吊']],
  ['tide','染潮群岛',0x65dcca,tide,'点下方色盘给左上角海域换色，吞并上下左右相邻的同色岛。十次内连成一片。',
    '海域 3/36 · 余 10 次',[155,389,'海域 5/36 · 余 9 次']],
  ['nectar','蜜露调配',0x77dbca,nectar,'先点源杯再点目标杯，倒到满或空。十次内把八份蜜露均分成两杯。',
    '8 : 0 : 0 · 选源杯',[80,205,'8 : 0 : 0 · 选目标'],[200,250,'3 : 5 : 0 · 选源杯'],[200,250,'3 : 5 : 0 · 选目标'],[320,270,'3 : 2 : 3 · 选源杯']],
  ['wires','夜班收线员',0xb59aff,wires,'从金色站点出发，点击亮起的邻站收回电线。走过的线会消失，收完所有线才算通关。',
    '站点 A · 余 10 线',[330,365,'站点 B · 余 9 线'],[330,155,'站点 C · 余 8 线']],
  ['pairs','十一号档案',0xffa9cb,pairs,'翻开两张数字牌，和为 11 即消除。不匹配的牌在下次翻牌时盖回。十次内清空。',
    '配对 0/6 · 余 10 试',[65,100,'配对 0/6 · 3'],[65,220,'配对 1/6 · 余 9 试']],
  ['siege','落星炮台',0x99d6ff,siege,'点炮台右上方发射，点得越远初速越快。瞄准靶心上方抵消重力，七发内击落三靶。',
    '命中 0/3 · 余弹 7',[340,210,'命中 1/3 · 余弹 6']],
  ['sentry','风谷哨站',0x9bed92,sentry,'点击任一路射击最近敌机，数字为装甲。每炮后敌机前进一格，红箭头预告增援。守住三层护盾。',
    '护盾 3 · 敌机 2 · 待援 9',[200,270,'护盾 3 · 敌机 2 · 待援 8'],[320,210,'护盾 3 · 敌机 3 · 待援 7']],
  ['depot','月面货仓',0xecacff,depot,'点击白球相邻的上下左右格移动。一次只能推一箱，灰墙不可穿过。将两箱推上金点。',
    '位置 2,3 · 入库 0/2',[148,168,'位置 3,3 · 入库 0/2'],[200,168,'位置 4,3 · 入库 0/2'],[252,168,'位置 5,3 · 入库 1/2']]
];

export async function generate(root) {
  const result=[];
  for(const [slug,title,color,factory,rules,initial,...moves] of games) {
    const id='phaser-'+slug, dir=path.join(root,id);
    await mkdir(dir,{recursive:true});
    for(const name of ['phaser.min.js','phaser.LICENSE'])
      await copyFile(new URL('../../runs/eg-vendor/'+name,import.meta.url),path.join(dir,name));
    const replay=[
      {expect:'#state',text:initial},
      ...moves.map(([x,y,text])=>({click:'#board canvas',position:{x:x/400,y:y/440},expect:'#state',text})),
      {click:'#restart',expect:'#state',text:initial}
    ];
    const html=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#091122;color:#eff4ff;font:16px system-ui,sans-serif;display:grid;min-height:100svh;place-items:center;--accent:#${color.toString(16)}}
main{width:min(92vw,440px);padding:14px 0}
header{display:flex;align-items:center;justify-content:space-between}
h1{font-size:25px;letter-spacing:2px;margin:0}
button{border:0;border-radius:12px;background:var(--accent);color:#10192c;padding:10px 18px;font:bold 16px system-ui;cursor:pointer}
p{line-height:1.65;color:#b5c5df;font-size:15px;min-height:3.3em}
#board{width:100%;aspect-ratio:10/11;overflow:hidden;border-radius:20px;touch-action:none;cursor:pointer}
#state{margin:14px 0;text-align:center;font-weight:bold;color:var(--accent);padding:10px;border:1px solid #334564;border-radius:12px}
#state.done{background:var(--accent);color:#10192c}
</style></head>
<body><main><header><h1>${title}</h1><button id="restart">重开</button></header>
<p>${rules}</p><div id="board"></div><div role="status" id="state"></div></main>
<script src="phaser.min.js"></script>
<script>(${boot})(${factory},${color});</script></body></html>`;
    await writeFile(path.join(dir,'index.html'),html);
    await writeFile(path.join(dir,'publish.config.json'),JSON.stringify({title,summary:rules,adapt:{replay}},null,2)+'\n');
    result.push({id,category:'phaser',title});
  }
  return result;
}

// Each factory closes over one round only. Export just that factory with its scene.
function boot(factory, accent) {
  const ink = 0x10192c, white = 0xf4f6ff, tile = 0x273753;
  const gold = 0xffcc69, red = 0xff7887, mint = 0x67edc5;
  const status = document.querySelector('#state');
  function create() {
    const scene = this;
    const g = scene.add.graphics();
    const labels = [];
    const box = (x,y,w,h,c=tile,r=10) => g.fillStyle(c).fillRoundedRect(x-w/2,y-h/2,w,h,r);
    const dot = (x,y,r,c=accent) => g.fillStyle(c).fillCircle(x,y,r);
    const line = (x,y,a,b,c=white,w=4) => g.lineStyle(w,c).lineBetween(x,y,a,b);
    function text(x,y,value,size=20,color=white) {
      const label = scene.add.text(x,y,String(value),{
        fontFamily:'Arial, sans-serif', fontSize:size+'px', fontStyle:'bold',
        color:'#'+color.toString(16).padStart(6,'0')
      }).setOrigin(.5);
      labels.push(label);
    }
    const near = (x,y,a,b,r=28) => Math.hypot(x-a,y-b)<=r;
    let round, finished;
    function paint() {
      g.clear();
      for (const label of labels.splice(0)) label.destroy();
      const [message,result] = round.draw();
      finished = !!result;
      const value = result || message;
      if (status.textContent!==value) status.textContent = value;
      status.classList.toggle('done',finished);
    }
    function reset() {
      round = factory({box,dot,line,text,near,accent,ink,white,tile,gold,red,mint});
      paint();
    }
    reset();
    scene.input.on('pointerdown', p => {
      if (!finished) {
        round.play(p.x,p.y);
        paint();
      }
    });
    scene.events.on('update',(_,dt) => {
      if (!finished && round.step?.(dt)) paint();
    });
    document.querySelector('#restart').onclick = reset;
    scene.game.events.once(Phaser.Core.Events.POST_RENDER, () => {
      document.dispatchEvent(new Event('easygame:ready'));
    });
  }
  new Phaser.Game({
    type:Phaser.CANVAS, parent:'board', width:400, height:440,
    backgroundColor:ink, banner:false, audio:{noAudio:true},
    scale:{mode:Phaser.Scale.FIT, autoCenter:Phaser.Scale.CENTER_BOTH},
    scene:{create}
  });
}

function mirrors({box,dot,line,text,near,accent,gold,red,ink}) {
  // Horizontal rays turn vertically at each diagonal, and vice versa.
  const prisms = [[140,340,1],[140,100,1],[260,100,-1],[260,280,-1],
    [80,160,1],[320,160,-1],[200,220,1]];
  let moves=0;
  return {
    play(x,y) {
      const p=prisms.find(([a,b])=>near(x,y,a,b));
      if (p) { p[2]*=-1; moves++; }
    },
    draw() {
      for(let x=80;x<=320;x+=60)
        for(let y=100;y<=340;y+=60) box(x,y,54,54);
      text(200,37,'折射阵列    /    目标在右侧',17);
      dot(26,340,16,gold);
      dot(375,280,19,accent);
      dot(375,280,11,ink);
      let x=26,y=340,dx=1,dy=0,hit=false;
      for(let i=0;i<25;i++) {
        const next=prisms.filter(([a,b])=>dx ? b===y && (a-x)*dx>0 : a===x && (b-y)*dy>0)
          .sort(([a,b],[u,v])=>(a-u)*dx+(b-v)*dy)[0];
        const [a,b,s]=next || [dx ? 200+175*dx : x,dy ? 220+170*dy : y];
        line(x,y,a,b,gold,5);
        if (!next) { hit=a===375 && b===280; dot(a,b,7,hit?accent:red); break; }
        [x,y,dx,dy]=[a,b,dy*s,dx*s];
      }
      for(const [a,b,s] of prisms) line(a-16,b-s*16,a+16,b+s*16,accent,8);
      text(200,410,'光源  →  镜片  →  接收环',16,gold);
      return [`转镜 ${moves} / 8`,hit?'光路接通':moves>=8?'能量耗尽':''];
    }
  };
}

function floes({box,dot,text,accent,ink,gold,mint}) {
  const map=['...#..','.#....','...#..','..#...','....#.','.#....'];
  const gems=new Set([2,17,30]);
  let p=0, left=14;
  return {
    play(x,y) {
      const dx=x-(50+60*(p%6)),dy=y-(70+60*Math.floor(p/6));
      const d=Math.abs(dx)>Math.abs(dy)?Math.sign(dx):6*Math.sign(dy);
      const from=p;
      while(d) {
        const q=p+d;
        if(Math.abs(q%6-p%6)>1 || map[Math.floor(q/6)]?.[q%6]!=='.') break;
        gems.delete(q);
        p=q;
      }
      if(from!==p) left--;
    },
    draw() {
      for(let i=0;i<36;i++) {
        const x=50+i%6*60,y=70+Math.floor(i/6)*60;
        const wall=map[Math.floor(i/6)][i%6]==='#';
        box(x,y,55,55,wall?0x53647b:0x183957);
        if(wall) text(x,y,'×',26,ink);
        if(gems.has(i)) text(x,y,'◆',29,gold);
        if(i===35) text(x,y,'港',21,mint);
        if(i===p) { dot(x,y,19,accent); dot(x+6,y-5,5,ink); }
      }
      return [`晶石 ${3-gems.size}/3 · 余 ${left} 滑`,!gems.size&&p===35?'满载归港':!left?'冰面消融':''];
    }
  };
}

function tide({box,dot,text,near,ink}) {
  const colors=[0x65dcca,0xfca25f,0xce97fe,0x7aaafa];
  const cells=Array.from('001322012013221330301221230110312203',Number);
  let turns=10;
  function region(){
    const owned=new Set([0]);
    for(const i of owned) for(const j of [i-6,i+6,i-1,i+1])
      if(Math.abs(i%6-j%6)<=1 && cells[j]===cells[0]) owned.add(j);
    return owned;
  }
  return {
    play(x,y){
      const c=colors.findIndex((_,i)=>near(x,y,65+90*i,389,35));
      if(c<0 || c===cells[0]) return;
      for(const i of region()) cells[i]=c;
      turns--;
    },
    draw(){
      const owned=region();
      cells.forEach((c,i)=>{
        const x=65+i%6*54,y=46+Math.floor(i/6)*54;
        box(x,y,50,50,colors[c]);
        if(owned.has(i)) dot(x,y,6,ink);
      });
      colors.forEach((c,i)=>dot(65+90*i,389,28,c));
      text(65+90*cells[0],389,'✓',22,ink);
      return [`海域 ${owned.size}/36 · 余 ${turns} 次`,owned.size===36?'潮汐合流':!turns?'潮水退去':''];
    }
  };
}

function nectar({box,text,accent,ink,gold}) {
  const cap=[8,5,3], v=[8,0,0];
  let src=-1,n=0;
  return {
    play(x,y){
      const i=Math.floor((x-20)/120);
      if(i<0||i>2||y<60||y>385) return;
      if(src<0){ if(v[i])src=i; return; }
      const amount=Math.min(v[src],cap[i]-v[i]);
      if(i!==src && amount){v[src]-=amount; v[i]+=amount; n++;}
      src=-1;
    },
    draw(){
      text(200,38,'目标   4 : 4 : 0',22,gold);
      cap.forEach((c,i)=>{
        const x=80+i*120;
        box(x,330-c*15,96,c*30+12,i===src?gold:undefined);
        box(x,330-c*15,84,c*30,ink);
        if(v[i])box(x,330-v[i]*15,82,v[i]*30,accent);
        text(x,365,v[i]+' / '+c,21);
        if(src===i)text(x,402,'倒出',16,gold);
      });
      return [`${v.join(' : ')} · ${src<0?'选源杯':'选目标'}`,v[0]===4&&v[1]===4?'均分完成':n===10?'倾倒次数用尽':''];
    }
  };
}

function wires({dot,line,text,near,accent,ink,gold,tile}){
  const points=[[70,365],[330,365],[330,155],[70,155],[200,50],[200,260]];
  const edges=['01','12','23','03','24','34','05','15','25','35'];
  let at=0;
  const legal=i=>edges.indexOf(''+Math.min(i,at)+Math.max(i,at));
  return {
    play(x,y){
      const i=points.findIndex(([a,b])=>near(x,y,a,b,33)),e=legal(i);
      if(e>=0){edges.splice(e,1);at=i;}
    },
    draw(){
      for(const [a,b] of edges)line(...points[a],...points[b],tile,12);
      points.forEach(([x,y],i)=>{
        dot(x,y,25,i===at?gold:legal(i)>=0?accent:tile);
        text(x,y,'ABCDEF'[i],21,ink);
      });
      return [`站点 ${'ABCDEF'[at]} · 余 ${edges.length} 线`,!edges.length?'全线回收':!edges.some(e=>e.includes(at))?'路线中断':''];
    }
  };
}

function pairs({box,text,accent,gold,ink}){
  const cards=[3,7,1,5,8,6,2,10,4,9,11,0], open=[],gone=new Set();
  let tries=10;
  return {
    play(x,y){
      const col=Math.floor((x-20)/90),row=Math.floor((y-40)/120),i=row*4+col;
      if(col<0||col>3||row<0||row>2||gone.has(i))return;
      if(open.length===2)open.length=0;
      if(open.includes(i))return;
      open.push(i);
      if(open.length===2){
        tries--;
        if(cards[open[0]]+cards[i]===11){open.forEach(j=>gone.add(j));open.length=0;}
      }
    },
    draw(){
      cards.forEach((v,i)=>{
        const x=65+i%4*90,y=100+Math.floor(i/4)*120;
        box(x,y,78,106,gone.has(i)?ink:open.includes(i)?gold:undefined);
        text(x,y,gone.has(i)?'✓':open.includes(i)?v:'?',30,open.includes(i)?ink:accent);
      });
      return [`配对 ${gone.size/2}/6 · ${open.map(i=>cards[i]).join(' + ')||'余 '+tries+' 试'}`,gone.size===12?'全部配齐':!tries?'机会用完':''];
    }
  };
}

function siege({box,dot,line,text,accent,gold,red}){
  const targets=[[340,310],[290,195],[355,125]];
  let shot,ammo=7;
  return {
    play(x,y){
      if(shot||x<=55||y>=360)return;
      shot={vx:x-40,vy:y-360,t:0,x:40,y:360};
      ammo--;
    },
    step(dt){
      if(!shot)return false;
      const s=shot;
      s.t+=Math.min(dt,40)/1000;
      s.x=40+s.vx*s.t;
      s.y=360+s.vy*s.t+100*s.t*s.t;
      const [a,b]=targets[0];
      if(Math.hypot(a-s.x,b-s.y)<31){targets.shift();shot=null;}
      else if(s.x>410||s.y>400)shot=null;
      return true;
    },
    draw(){
      line(20,393,380,393);
      box(40,370,52,45,accent);
      if(targets.length){
        const [x,y]=targets[0];
        dot(x,y,26,red);dot(x,y,16);dot(x,y,7,gold);
      }
      if(shot)dot(shot.x,shot.y,8,gold);
      text(200,416,'重力 ↓   100',15);
      return [`命中 ${3-targets.length}/3 · 余弹 ${ammo}`,!targets.length?'靶场清空':!ammo&&!shot?'弹药耗尽':''];
    }
  };
}

function sentry({box,dot,text,accent,red,gold,ink}){
  const waves=[1,0,2,1,2,0,0,1,2];
  const bugs=[[1,2,1],[2,4,2]];
  let turn=0,hp=3;
  return {
    play(x){
      const lane=Math.floor((x-20)/120);
      if(lane<0||lane>2)return;
      const target=bugs.find(b=>b[0]===lane);
      if(target)target[2]--;
      for(let i=bugs.length-1;i>=0;i--){
        const b=bugs[i];
        if(b[2]===0)bugs.splice(i,1);
        else if(--b[1]===0){hp--;bugs.splice(i,1);}
      }
      if(turn<waves.length)bugs.push([waves[turn],5,turn%3===0?2:1]);
      turn++;
    },
    draw(){
      for(let i=0;i<3;i++){
        const x=80+i*120;
        box(x,210,108,305);
        if(waves[turn]===i)text(x,32,'▼',25,red);
        text(x,393,'▲',36,accent);
      }
      for(const [l,d,h] of bugs){
        dot(80+l*120,390-d*60,23,h===2?red:gold);
        text(80+l*120,390-d*60,h,20,ink);
      }
      return [`护盾 ${hp} · 敌机 ${bugs.length} · 待援 ${Math.max(0,waves.length-turn)}`,hp<=0?'防线失守':!bugs.length&&turn>=waves.length?'空域安全':''];
    }
  };
}

function depot({box,dot,text,accent,gold,ink}){
  let p=15;
  const crates=new Set([16,25]),walls=[10,24,30],goals=[19,11];
  const free=i=>i>=0&&i<49&&!walls.includes(i)&&!crates.has(i);
  return {
    play(x,y){
      const col=Math.floor((x-18)/52),row=Math.floor((y-38)/52);
      if(Math.abs(col-p%7)+Math.abs(row-Math.floor(p/7))!==1||col<0||col>6)return;
      const q=row*7+col,r=q+q-p;
      if(crates.has(q)&&free(r)&&Math.abs(r%7-col)<=1){crates.delete(q);crates.add(r);}
      if(free(q))p=q;
    },
    draw(){
      for(let i=0;i<49;i++){
        const x=44+i%7*52,y=64+Math.floor(i/7)*52;
        box(x,y,48,48,walls.includes(i)?0x566580:undefined);
        if(goals.includes(i))dot(x,y,18,gold);
        if(crates.has(i)){box(x,y,37,37,goals.includes(i)?gold:accent);text(x,y,'×',26,ink);}
        if(p===i)dot(x,y,14,0xffffff);
      }
      return [`位置 ${p%7+1},${Math.floor(p/7)+1} · 入库 ${goals.filter(i=>crates.has(i)).length}/2`,goals.every(i=>crates.has(i))?'装卸完成':''];
    }
  };
}

function ballast({box,dot,line,text,near,accent,gold,ink}) {
  const arms=[-3,-2,-1,1,2,3], loads=[5,3,4,2], placed=[];
  return {
    play(x,y) {
      const i=arms.findIndex(a=>near(x,y,200+52*a,222,32));
      if(i<0) return;
      if(placed.includes(i)) placed.splice(placed.indexOf(i));
      else placed.push(i);
    },
    draw() {
      const moment=placed.reduce((m,i,k)=>m+arms[i]*loads[k],0);
      const tilt=Math.max(-38,Math.min(38,moment*3));
      line(31,117-tilt,369,117+tilt,gold,9);
      dot(200,117,13);
      line(200,126,200,158,accent,8);
      text(200,42,moment===0?'水平':(moment<0?'左沉 ':'右沉 ')+Math.abs(moment),22,gold);
      arms.forEach((a,i)=>{
        const x=200+52*a,k=placed.indexOf(i);
        box(x,222,46,54,k<0?undefined:accent);
        text(x,222,k<0?'·':loads[k],24,ink);
        text(x,271,Math.abs(a),16);
      });
      text(200,320,'配重队列',16);
      loads.forEach((v,i)=>{
        box(101+i*66,372,51,52,i===placed.length?gold:undefined);
        text(101+i*66,372,i<placed.length?'–':v,22,i===placed.length?ink:undefined);
      });
      return [`力矩 ${moment} · 已放 ${placed.length}/4`,placed.length===4?(moment?'吊架倾覆':'平稳起吊'):''];
    }
  };
}

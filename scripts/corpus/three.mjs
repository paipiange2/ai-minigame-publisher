import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const vendor = fileURLToPath(new URL('../../runs/eg-vendor/', import.meta.url));

// Each project receives only this renderer and its own game factory.
function mount(game) {
  const T = window.THREE;
  const canvas = document.querySelector('canvas');
  const status = document.querySelector('output');
  const camera = new T.OrthographicCamera(-5, 5, 5, -5, .1, 60);
  camera.position.set(0, 16, 12);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const scene = new T.Scene(), pieces = new T.Group();
  const key = new T.DirectionalLight(0xfff4dd, 2.1);
  key.position.set(-4, 9, 5);
  scene.add(pieces, key, new T.HemisphereLight(0xffffff, 0x849aca, 1.8));
  const options = { alpha: true, antialias: true };
  const context = canvas.getContext('webgl2', options) || canvas.getContext('webgl', options);
  const renderer = context && new T.WebGLRenderer({ canvas, context, ...options });
  const pen = !renderer && canvas.getContext('2d');
  const cube = new T.BoxGeometry(), orb = new T.IcosahedronGeometry(1, 1);
  const drum = new T.CylinderGeometry(1, 1, 1, 24);
  const paints = new Map();
  function mesh(shape, x, z, y, w, h, d, color, action) {
    if (!paints.has(color)) paints.set(color, new T.MeshLambertMaterial({ color, flatShading:true }));
    const m = new T.Mesh(shape, paints.get(color));
    m.position.set(x, y, z);
    m.scale.set(w, h, d);
    m.userData.action = action;
    pieces.add(m);
    return m;
  }
  const api = {
    box: (x,z,y,w,h,d,c,a) => mesh(cube,x,z,y,w,h,d,c,a),
    ball: (x,z,y,r,c,a) => mesh(orb,x,z,y,r,r,r,c,a),
    disc: (x,z,y,r,h,c,a) => mesh(drum,x,z,y,r,h,r,c,a),
    grid(n, spacing, visit) {
      for (let i=0;i<n*n;i++) visit(i, (i%n-(n-1)/2)*spacing, (Math.floor(i/n)-(n-1)/2)*spacing);
    },
    blue:0x55baff, gold:0xffc459, red:0xff596e, green:0x44e7bb,
    tile:0x365277, dark:0x192c49, white:0xf1f7ff, violet:0xac84ff
  };

  // Sandboxed Chromium can disable both GL contexts. Project the same Three
  // meshes and shade their front faces; picking still uses the 3D raycaster.
  function software() {
    const faces = [], light = key.position.clone().normalize();
    for (const m of pieces.children) {
      const g = m.geometry, p = g.attributes.position;
      const vertices = Array.from({length:p.count}, (_,i) =>
        new T.Vector3().fromBufferAttribute(p,i).applyMatrix4(m.matrixWorld));
      const at = i => vertices[g.index ? g.index.getX(i) : i];
      for (let i=0;i<(g.index?.count ?? p.count);i+=3) {
        const a=at(i), b=at(i+1), c=at(i+2);
        const normal = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
        if (normal.dot(camera.position)<=0) continue;
        const color = m.material.color.clone().multiplyScalar(.48+.65*Math.max(0,normal.dot(light)));
        const pts = [a,b,c].map(v=>v.clone().project(camera));
        faces.push({pts, color:color.getStyle(), depth:pts[0].z+pts[1].z+pts[2].z});
      }
    }
    pen.clearRect(0,0,800,800);
    for (const {pts,color} of faces.sort((a,b)=>b.depth-a.depth)) {
      pen.beginPath();
      for (const v of pts) pen.lineTo((1+v.x)*400,(1-v.y)*400);
      pen.closePath();
      pen.strokeStyle = pen.fillStyle = color;
      pen.fill();
      pen.stroke();
    }
  }
  let draw;
  function render() {
    pieces.clear();
    status.textContent = draw();
    scene.updateMatrixWorld(true);
    if (renderer) renderer.render(scene,camera);
    else software();
  }
  const ray = new T.Raycaster();
  canvas.addEventListener('click', e => {
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera({x:2*(e.clientX-r.left)/r.width-1,y:1-2*(e.clientY-r.top)/r.height},camera);
    const hit = ray.intersectObjects(pieces.children,false)[0];
    if (hit?.object.userData.action) {
      hit.object.userData.action();
      render();
    }
  });
  function reset() {
    draw = game(api);
    render();
  }
  document.querySelector('#reset').addEventListener('click',reset);
  reset();
  document.dispatchEvent(new Event('easygame:ready'));
}

function page(title, rules, game) {
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#091427;color:#f3f8ff;font:16px system-ui,sans-serif}
main{width:min(94vw,540px);text-align:center}header{display:flex;align-items:center;justify-content:space-between}
h1{font-size:25px;letter-spacing:2px}button{background:#223853;border:1px solid #486184;color:#fff;padding:10px 18px;border-radius:18px;font:inherit;cursor:pointer}
canvas{width:min(100%,max(190px,100dvh - 220px));height:auto;background:radial-gradient(ellipse at top,#264166,#101e36);border-radius:24px;cursor:pointer;touch-action:manipulation}
output{display:block;color:#69f3cf;margin-top:16px;font:bold 19px system-ui}p{color:#bfd1e8;line-height:1.6;margin:10px auto 20px;max-width:30em}
@media(max-height:480px) and (orientation:landscape){main{width:94vw;display:grid;grid-template-columns:48% 48%;gap:2%;align-items:center}canvas{grid-column:1;grid-row:1/4;width:min(100%,94dvh)}}
</style>
<main><header><h1>${title}</h1><button id="reset">重开</button></header>
<canvas width="800" height="800" aria-label="${title}棋盘"></canvas><output aria-live="polite"></output><p>${rules}</p></main>
<script src="./three.min.js"></script>
<script>(${mount})(${game});</script></html>`;
}

const games = [];

add('reef','珊瑚吞潮','点下方色柱改变左上角连通区域的颜色，六次内让整片礁石同色。',function({grid,disc,box,gold,red,blue}){
  const c=[gold,red,blue],a=[0,1,2,1,1,2,0,2,2,0,1,0,1,2,0,0];
  let left=6;
  return ()=>{
    const area=new Set([0]);
    for(const i of area)for(let j=0;j<16;j++)
      if(a[j]===a[0]&&Math.abs(i%4-j%4)+Math.abs((i>>2)-(j>>2))===1)area.add(j);
    grid(4,1.85,(i,x,z)=>box(x,z-1,0,1.76,area.has(i)?.95:.28,1.76,c[a[i]]));
    c.forEach((color,k)=>disc((k-1)*2.6,3.6,0,1,1,color,()=>{
      if(left&&area.size<16&&k!==a[0]){left--;area.forEach(i=>a[i]=k);}
    }));
    return area.size===16?'整海同色':left?'礁群 '+area.size+' · 余 '+left:'潮水退去';
  };
},'礁群 1 · 余 6',[0,3.6,0,'礁群 3 · 余 5'],[2.6,3.6,0,'礁群 6 · 余 4'],
  [-2.6,3.6,0,'礁群 8 · 余 3'],[0,3.6,0,'礁群 11 · 余 2'],[2.6,3.6,0,'礁群 13 · 余 1'],[-2.6,3.6,0,'整海同色']);

add('vault','矿井探灯','避开三枚暗雷，翻开所有安全格。金珠显示周围八格的雷数，空地自动展开。',function({grid,box,ball,blue,tile,gold,red}){
  const bombs=[2,8,14],open=new Set();
  let lost=false;
  const near=i=>Array.from({length:16},(_,j)=>j).filter(j=>Math.abs(i%4-j%4)<=1&&Math.abs((i>>2)-(j>>2))<=1);
  function dig(i){
    if(open.has(i)||lost||open.size===13)return;
    if(bombs.includes(i)){lost=true;return;}
    open.add(i);
    if(!near(i).some(j=>bombs.includes(j)))near(i).forEach(dig);
  }
  return ()=>{
    grid(4,2,(i,x,z)=>{
      const safe=open.has(i);
      box(x,z,0,1.9,safe?.2:.8,1.9,safe?tile:blue,()=>dig(i));
      if(safe)near(i).filter(j=>bombs.includes(j)).forEach((_,k)=>ball(x-.47+k*.47,z,.32,.21,gold));
      if(lost&&bombs.includes(i))ball(x,z,.9,.54,red);
    });
    return lost?'触雷':open.size===13?'安全撤离':'已探明 '+open.size+' / 13';
  };
},'已探明 0 / 13',[-1,-3,0,'已探明 1 / 13'],[1,-3,0,'触雷']);

add('mosaic','彩窗归位','点空位旁边的砖块移入空位。从上到下排成红、金、蓝三行，空位留在右下角。',function({grid,box,red,gold,blue,dark}){
  const a=[1,1,1,3,2,2,0,3,2],colors=[dark,red,gold,blue];
  return ()=>{
    const hole=a.indexOf(0),win=a.join('')==='111222330';
    grid(3,2.7,(i,x,z)=>box(x,z,0,2.5,a[i]?1:.1,2.5,colors[a[i]],()=>{
      if(!win&&Math.abs(i%3-hole%3)+Math.abs(Math.floor(i/3)-Math.floor(hole/3))===1){
        a[hole]=a[i];a[i]=0;
      }
    }));
    return win?'彩窗复原':'缺口 '+(hole+1);
  };
},'缺口 7',[-2.7,0,0,'缺口 4'],[0,0,0,'缺口 5'],[2.7,0,0,'缺口 6'],[2.7,2.7,0,'彩窗复原']);

add('orbit','轨道三连','两人轮流点空槽落球，横竖或斜线先连三枚的一方获胜。',function({grid,disc,ball,tile,red,blue}){
  const a=Array(9).fill(0);
  let side=1;
  return ()=>{
    const line=['012','345','678','036','147','258','048','246'].find(s=>a[s[0]]&&[...s].every(j=>a[j]===a[s[0]]));
    grid(3,2.8,(i,x,z)=>{
      disc(x,z,0,1.2,.5,tile,()=>{if(!line&&!a[i]){a[i]=side;side=3-side;}});
      if(a[i])ball(x,z,1,.8,a[i]===1?blue:red);
    });
    return line?(side===1?'红胜':'蓝胜'):!a.includes(0)?'平局':side===1?'蓝方落球':'红方落球';
  };
},'蓝方落球',[0,0,0,'红方落球'],[-2.8,0,0,'蓝方落球'],[-2.8,-2.8,0,'红方落球'],[2.8,0,0,'蓝方落球'],[2.8,2.8,0,'蓝胜']);

add('scale','浮岛配重','点砝码装卸。左边重量依次为 2、3、4，右边为 1、5、7。两侧各凑出 6。',function({box,disc,gold,green,tile,blue}){
  const active=new Set();
  return ()=>{
    const sum=[0,0];
    [2,3,4,1,5,7].forEach((v,i)=>{
      const x=i<3?-2.4:2.4,z=(i%3-1)*3,on=active.has(i);
      if(on)sum[+(i>=3)]+=v;
      const flip=()=>{if(!won)on?active.delete(i):active.add(i);};
      box(x,z,0,3,.3,2.4,on?green:tile,flip);
      for(let j=0;j<v;j++)disc(x,z,.34+j*.31,.87,.27,on?gold:blue,flip);
    });
    const won=sum.every(v=>v===6);
    return won?'双岛平衡':'载重 '+sum.join(' : ');
  };
},'载重 0 : 0',[-2.4,-3,.5,'载重 2 : 0'],[-2.4,3,.5,'载重 6 : 0'],[2.4,-3,.4,'载重 6 : 1'],[2.4,0,.7,'双岛平衡']);

add('glacier','冰川急停','点同行或同列的冰面滑到尽头，借红岩刹车，停在金色格。',function({grid,box,ball,red,blue,gold,white}){
  let p=20;
  const rocks=[3,9,11,17];
  return ()=>{
    grid(5,1.8,(i,x,z)=>{
      const move=()=>{
        if(p===12||p===i)return;
        const d=Math.sign(i-p)*(i%5===p%5?5:Math.floor(i/5)===Math.floor(p/5)?1:0);
        while(d&&p+d>=0&&p+d<25&&!rocks.includes(p+d)&&(Math.abs(d)===5||Math.abs(p%5-(p+d)%5)===1))p+=d;
      };
      box(x,z,0,1.68,.4,1.68,i===12?gold:blue,move);
      if(rocks.includes(i))box(x,z,.8,1.3,1.2,1.3,red);
      if(p===i)ball(x,z,.8,.6,white);
    });
    return p===12?'精准停靠':'冰位 '+(p+1);
  };
},'冰位 21',[-3.6,-3.6,0,'冰位 1'],[0,-3.6,0,'冰位 3'],[0,0,0,'精准停靠']);

add('hooves','星蹄远征','沿绿色落点走日字，踩过的石柱会沉没。无路可走时结算，挑战留下十五个足迹。',function({grid,disc,ball,tile,gold,green}){
  const seen=new Set([0]);
  let p=0;
  return ()=>{
    let exits=0;
    grid(4,2,(i,x,z)=>{
      if(i!==p&&seen.has(i))return;
      const ok=Math.abs((p%4-i%4)*((p>>2)-(i>>2)))===2;
      if(ok)exits++;
      disc(x,z,0,.85,.8,ok?green:tile,()=>{if(ok){seen.add(i);p=i;}});
      if(i===p)ball(x,z,1,.6,gold);
    });
    return (exits?'足迹 ':'终点 ')+seen.size+' · 柱 '+(p+1);
  };
},'足迹 1 · 柱 1',[1,-1,0,'足迹 2 · 柱 7'],[3,3,0,'足迹 3 · 柱 16']);

add('embers','余烬争夺','点一排中的火种，取走它和右侧所有火种。机器总取最长排的一颗，拿到最后一颗获胜。',function({disc,ball,red,gold,tile}){
  const piles=[3,4,5];
  let end='';
  return ()=>{
    piles.forEach((n,i)=>{
      const z=(i-1)*2.7;
      for(let j=0;j<n;j++){
        const take=()=>{
          if(end)return;
          piles[i]=j;
          if(!piles.some(Boolean)){end='抢到余烬';return;}
          piles[piles.indexOf(Math.max(...piles))]--;
          if(!piles.some(Boolean))end='机器获胜';
        };
        disc(j*1.8-3.6,z,0,.8,.45,tile,take);
        ball(j*1.8-3.6,z,.76,.55,i===1?gold:red,take);
      }
    });
    return end||'余火 '+piles.join(' / ');
  };
},'余火 3 / 4 / 5',[0,2.7,.76,'余火 3 / 3 / 2'],[-3.6,-2.7,.76,'余火 0 / 2 / 2']);

add('sentinels','孤峰哨卫','点格放置或收回哨塔。四座塔的横、竖、斜线都不能重合。',function({grid,box,disc,gold,tile,red,green}){
  const towers=new Set();
  return ()=>{
    grid(4,2,(i,x,z)=>{
      const danger=[...towers].some(j=>i%4===j%4||i>>2===j>>2||Math.abs(i%4-j%4)===Math.abs((i>>2)-(j>>2)));
      const put=()=>{
        if(towers.size===4)return;
        if(towers.has(i))towers.delete(i);
        else if(!danger)towers.add(i);
      };
      box(x,z,0,1.88,.3,1.88,towers.has(i)?green:danger?red:tile,put);
      if(towers.has(i))disc(x,z,.86,.51,1.42,gold,put);
    });
    return towers.size===4?'山线安全':'哨塔 '+towers.size+' / 4';
  };
},'哨塔 0 / 4',[-1,-3,0,'哨塔 1 / 4'],[3,-1,0,'哨塔 2 / 4'],[-3,1,0,'哨塔 3 / 4'],[1,3,0,'山线安全']);

add('sluice','月泉分流','点源池再点接收池，直到倒空或装满。容量 8、5、3，平分八份泉水。',function({box,blue,gold,tile,white}){
  const v=[8,0,0],cap=[8,5,3];
  let src=-1;
  return ()=>{
    const win=v[0]===4&&v[1]===4;
    v.forEach((n,i)=>{
      const x=(i-1)*3;
      const pour=()=>{
        if(win)return;
        if(src===-1){if(n)src=i;return;}
        const d=Math.min(v[src],cap[i]-n);
        v[i]+=d;v[src]-=d;src=-1;
      };
      box(x,2,0,2.7,.4,2.5,i===src?gold:tile,pour);
      for(let j=0;j<cap[i];j++)box(x,2,.55+j*.73,j<n?2.1:.32,.64,j<n?1.8:.32,j<n?blue:white,pour);
    });
    return win?'平分成功':v.join(' : ')+(src<0?'':' · 源池 '+(src+1));
  };
},'8 : 0 : 0',[-3,2,2,'8 : 0 : 0 · 源池 1'],[0,2,1,'3 : 5 : 0']);

add('shoal','浅滩换岸','点击小球向前走或跳过一球。蓝向右，金向左，两队交换位置。',function({disc,ball,blue,gold,tile,green}){
  const line=[1,1,1,0,-1,-1,-1];
  return ()=>{
    const gap=line.indexOf(0),win=line.join('')==='-1-1-10111';
    let choices=0;
    line.forEach((d,i)=>{
      const x=(i-3)*1.35,ok=[1,2].includes((gap-i)*d);
      if(ok)choices++;
      const hop=()=>{if(ok&&!win){line[gap]=d;line[i]=0;}};
      disc(x,0,0,.65,.4,ok?green:tile,hop);
      if(d)ball(x,0,.74,.54,d>0?blue:gold,hop);
    });
    return win?'换岸成功':choices?'空位 '+(gap+1):'浅滩堵塞';
  };
},'空位 4',[-1.35,0,.74,'空位 3'],[1.35,0,.74,'空位 5']);
function add(slug, title, rules, game, initial, ...moves) {
  // World-space targets on the fixed orthographic view, independent of DPR.
  const replay = [{expect:'output',text:initial}];
  for (const [x,z,y,text] of moves) {
    replay.push({click:'canvas',position:{x:.5+x/10,y:.5+.08*z-.06*y},expect:'output',text});
  }
  replay.push({click:'#reset',expect:'output',text:initial});
  games.push({slug,title,rules,game,replay});
}

export async function generate(root) {
  const result = [];
  for (const {slug,title,rules,game,replay} of games) {
    const id = 'three-' + slug, dir = path.join(root,id);
    await mkdir(dir,{recursive:true});
    for (const file of ['three.min.js','three.LICENSE']) {
      await copyFile(path.join(vendor,file),path.join(dir,file));
    }
    const config = {title,summary:rules,version:'1.0.0',adapt:{replay}};
    await writeFile(path.join(dir,'index.html'),page(title,rules,game));
    await writeFile(path.join(dir,'publish.config.json'),JSON.stringify(config,null,2)+'\n');
    result.push({id,category:'three',title});
  }
  return result;
}

add('aurora','极光灯阵','点灯柱，自己和上下左右同时翻转。让九盏灯全部熄灭。',function({grid,disc,ball,gold,tile,dark}){
  const on=[1,0,0,0,1,0,0,0,1];
  return ()=>{
    const n=on.filter(Boolean).length;
    grid(3,2.6,(i,x,z)=>{
      const flip=()=>{
        if(n) on.forEach((v,j)=>{
          if(Math.abs(i%3-j%3)+Math.abs(Math.floor(i/3)-Math.floor(j/3))<=1) on[j]=1-v;
        });
      };
      disc(x,z,0,1,.38,tile,flip);
      ball(x,z,.52,.68,on[i]?gold:dark,flip);
    });
    return n?'亮灯 '+n+' / 9':'夜幕降临';
  };
},'亮灯 3 / 9',[0,0,.52,'亮灯 6 / 9'],[-2.6,-2.6,.52,'亮灯 3 / 9'],[2.6,2.6,.52,'夜幕降临']);

add('spire','云顶迁塔','点柱取顶层，再点目标柱。小盘才能压大盘，把整塔移到右柱。',function({disc,box,gold,red,blue,green,tile,white}){
  const posts=[[3,2,1],[],[]];
  let from=-1;
  return ()=>{
    const win=posts[2].length===3;
    posts.forEach((p,i)=>{
      const x=(i-1)*3.1;
      const pick=()=>{
        if(win)return;
        if(from<0){ if(p.length)from=i; return; }
        if(!p.length||p.at(-1)>posts[from].at(-1)) p.push(posts[from].pop());
        from=-1;
      };
      box(x,1,-.25,2.94,.5,3,from===i?gold:tile,pick);
      disc(x,1,2,.16,4,white,pick);
      p.forEach((d,k)=>disc(x,1,.4+k*.82+(from===i&&k===p.length-1?.7:0),.36+d*.33,.76,[0,green,blue,red][d],pick));
    });
    return win?'抵达云顶':from>=0?'取盘 '+posts[from].at(-1):'塔层 '+posts.map(p=>p.length).join(' · ');
  };
},'塔层 3 · 0 · 0',[-3.1,1,2,'取盘 1'],[3.1,1,0,'塔层 2 · 0 · 1']);

add('relics','遗迹翻晶','点开两座石匣，配对同色晶石。失配后点下一座继续。',function({grid,box,ball,red,blue,gold,green,tile,dark}){
  const gems=[red,blue,green,gold,0,blue,gold,red,green], done=new Set();
  let open=[];
  return ()=>{
    grid(3,2.6,(i,x,z)=>{
      if(!gems[i])return;
      const reveal=()=>{
        if(done.has(i))return;
        if(open.length===2)open=[];
        if(open.includes(i))return;
        open.push(i);
        if(open.length===2&&gems[open[0]]===gems[i]){open.forEach(j=>done.add(j));open=[];}
      };
      box(x,z,0,2,.35,2,done.has(i)?dark:tile,reveal);
      if(open.includes(i)||done.has(i))ball(x,z,.78,.65,gems[i],reveal);
      else box(x,z,.5,1.65,.7,1.65,blue,reveal);
    });
    return done.size===8?'遗迹复原':'配对 '+done.size/2+' / 4 · '+['待翻','已翻一枚','失配'][open.length];
  };
},'配对 0 / 4 · 待翻',[-2.6,-2.6,.5,'配对 0 / 4 · 已翻一枚'],[0,2.6,.5,'配对 1 / 4 · 待翻']);

add('freight','港湾推运','点白球相邻的格子行走或推箱。绕过红礁，把两个木箱推上绿台。',function({grid,box,ball,tile,green,red,gold,white}){
  let man=16;
  const crates=[11,13], goals=[6,8], rocks=[2,12,22];
  const clear=i=>i>=0&&i<25&&!rocks.includes(i)&&!crates.includes(i);
  return ()=>{
    const placed=crates.filter(i=>goals.includes(i)).length;
    grid(5,1.75,(i,x,z)=>{
      const walk=()=>{
        const d=i-man;
        if(placed===2||rocks.includes(i)||!(Math.abs(d)===5||Math.abs(d)===1&&Math.floor(man/5)===Math.floor(i/5)))return;
        if(crates.includes(i)){
          if(!clear(i+d)||Math.abs(d)===1&&Math.floor(i/5)!==Math.floor((i+d)/5))return;
          crates[crates.indexOf(i)]=i+d;
        }
        man=i;
      };
      box(x,z,-.2,1.65,.4,1.65,goals.includes(i)?green:tile,walk);
      if(i===man)ball(x,z,.53,.53,white);
      if(rocks.includes(i)||crates.includes(i))box(x,z,.55,1.24,1.1,1.24,rocks.includes(i)?red:gold,walk);
    });
    return placed===2?'全部入港':'入港 '+placed+' / 2 · 站位 '+(man+1);
  };
},'入港 0 / 2 · 站位 17',[-1.75,0,.55,'入港 1 / 2 · 站位 12'],[-1.75,1.75,0,'入港 1 / 2 · 站位 17']);

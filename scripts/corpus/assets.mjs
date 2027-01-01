import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

// Each rule runs once on a fresh level and again for each chosen tile.
// Tiles are [label, appearance, disabled]. Only the selected rule ships.
function ridge(s, i) {
  if (i != null) {
    s.at = i;
    s.fuel--;
    if (s.map[i] === "钥匙") s.key = true;
  }
  const near = j => Math.abs(j % 4 - s.at % 4) + Math.abs((j >> 2) - (s.at >> 2)) === 1;
  const won = s.key && s.map[s.at] === "索道";
  return {
    status: won ? "索道已启动" : !s.fuel ? "燃料耗尽" : `燃料 ${s.fuel} · ${s.key ? "已取钥匙" : "寻找钥匙"}`,
    end: won || !s.fuel,
    tiles: s.map.map((name,j) => {
      const blocked = !near(j) || name === "岩壁" || (name === "索道" && !s.key);
      const label = name === "钥匙" && s.key ? "" : name;
      return j === s.at ? ["我","on",true] : [label || "·", blocked ? "dim" : "next", blocked];
    })
  };
}

function duel(s, i) {
  if (i != null) {
    const [,hit,guard,charge] = s.cards[i];
    s.used.push(i);
    s.enemy -= hit * (s.power && hit ? 2 : 1);
    if (hit) s.power = false;
    if (charge) s.power = true;
    if (s.enemy > 0) s.hp -= Math.max(0, s.attacks[s.used.length-1] - guard);
  }
  const won = s.enemy <= 0, lost = s.hp <= 0 || s.used.length === s.cards.length;
  return {
    status: won ? "石兽已击退" : lost ? "防线失守" : `我 ${s.hp} · 敌 ${s.enemy} · 来袭 ${s.attacks[s.used.length]}${s.power ? " · 蓄力" : ""}`,
    end: won || lost,
    tiles: s.cards.map(([name,hit],j) => s.used.includes(j) ? ["已用","dim",true] : [name, hit ? "hot" : "next"])
  };
}

function sonar(s, i) {
  if (i != null) {
    const d = Math.abs(i%5 - s.chest%5) + Math.abs(Math.floor(i/5) - Math.floor(s.chest/5));
    s.probes[i] = d;
    s.air--;
  }
  const won = s.probes[s.chest] === 0;
  return {
    status: won ? "沉箱已打捞" : !s.air ? "氧气耗尽" : `剩余 ${s.air} 潜 · ${i == null ? "等待探测" : "距离 " + s.probes[i]}`,
    end: won || !s.air,
    tiles: Array.from({length:25}, (_,j) => j in s.probes
      ? [s.probes[j] || "宝",j === s.chest ? "hot" : "on",true] : ["≈",""])
  };
}

function thread(s, i) {
  const route = s.route;
  if (i != null) {
    if (route.at(-2) === i) route.pop();
    else route.push(i);
  }
  const tip = route.at(-1), won = route.length === s.nodes.length;
  return {
    status: won ? "星线已闭合" : `星线 ${route.length} / ${s.nodes.length} · 下一颗 ${s.nodes[tip] === "日" ? "月" : "日"}`,
    end: won,
    tiles: s.nodes.map((label,j) => {
      if (route.includes(j)) return [route.indexOf(j)+1, j === tip ? "hot" : "on", route.at(-2) !== j];
      const near = Math.abs(j%3 - tip%3) <= 1 && Math.abs(Math.floor(j/3) - Math.floor(tip/3)) <= 1;
      const valid = near && label !== s.nodes[tip] && (j !== s.last || route.length === s.nodes.length-1);
      return [j === s.last ? "终·"+label : label, valid ? "next" : "", !valid];
    })
  };
}

function barge(s, i) {
  if (i != null) {
    if (i < s.cargo.length) s.bank[i] ^= 1;
    s.boat ^= 1;
  }
  const lost = s.conflicts.some(([a,b]) => s.bank[a] === s.bank[b] && s.bank[a] !== s.boat);
  const won = s.bank.every(Boolean);
  const side = ["西","东"];
  return {
    status: lost ? "留岸货物受损" : won ? "全员抵达东岸" : `船在${side[s.boat]}岸 · 东岸 ${s.bank.reduce((a,b)=>a+b,0)} 件`,
    end: lost || won,
    tiles: [...s.cargo.map((name,j) => [name+" · "+side[s.bank[j]], s.bank[j] ? "on" : "", s.bank[j] !== s.boat]),
      ["空船过河","next"]]
  };
}

function lamps(s, i) {
  if (i != null) {
    s.moves--;
    s.lit = s.lit.map((v,j) => Math.abs(i%3-j%3)+Math.abs(Math.floor(i/3)-Math.floor(j/3)) <= 1 ? 1-v : v);
  }
  const n = s.lit.filter(Boolean).length;
  return {
    status: !n ? "夜幕降临" : !s.moves ? "晨钟已响" : `亮灯 ${n} · 余 ${s.moves} 步`,
    end: !n || !s.moves,
    tiles: s.lit.map(v => v ? ["亮","hot"] : ["暗",""])
  };
}

function measure(s, i) {
  const [a,b] = s.volume, [x,y] = s.capacity;
  const ab = Math.min(a,y-b), ba = Math.min(b,x-a);
  const options = [
    ["注满甲",x,b],["注满乙",a,y],["倒空甲",0,b],["倒空乙",a,0],
    ["甲 → 乙",a-ab,b+ab],["乙 → 甲",a+ba,b-ba]
  ];
  if (i != null) {
    s.volume = options[i].slice(1);
    s.moves--;
    return measure(s);
  }
  const won = a === s.target;
  return {
    status: won ? "配比达标" : !s.moves ? "错过花期" : `甲 ${a}/${x} · 乙 ${b}/${y} · 余 ${s.moves} 步`,
    end: won || !s.moves,
    tiles: options.map(([name,u,v],j) => [name,j >= 4 ? "next" : "",u === a && v === b])
  };
}

function jump(s, i) {
  const row = s.row;
  if (i != null) {
    row[row.indexOf(0)] = row[i];
    row[i] = 0;
  }
  const gap = row.indexOf(0);
  const tiles = row.map((dir,j) => {
    const distance = dir * (gap-j);
    return [dir === 1 ? "▶" : dir ? "◀" : "·",dir === 1 ? "hot" : dir ? "on" : "", distance < 1 || distance > 2];
  });
  const won = row.every((v,j) => v === s.goal[j]), stuck = tiles.every(t=>t[2]);
  return {
    status: won ? "两队顺利换岸" : stuck ? "前路封死" : `空石在第 ${gap+1} 格`,
    end: won || stuck, tiles
  };
}

function mirrors(s, i) {
  if (i != null) s.grid[i] *= -1;
  let x = 0, y = 1, dx = 1, dy = 0;
  const beam = new Set();
  while (x >= 0 && x < 3 && y >= 0 && y < 3) {
    const j = y*3+x, tilt = s.grid[j];
    beam.add(j);
    if (tilt) [dx,dy] = [tilt*dy,tilt*dx];
    x += dx;
    y += dy;
  }
  const won = x === 3 && y === 1;
  const out = x < 0 ? "西" : x > 2 ? "东" : y < 0 ? "北" : "南";
  return {
    status: won ? "东塔收到光束" : `光束向${out} · 经过 ${beam.size} 格`,
    end: won,
    tiles: s.grid.map((m,j) => [m ? (m === 1 ? "╲" : "╱") : j === 3 ? "→" : "·",beam.has(j) ? "hot" : "",!m])
  };
}

const games = [
  {
    slug:"ridge", title:"风脊索道", color:"#94ebbc", cols:4, rule:ridge,
    tip:"点上下左右相邻的浅框格移动，每步耗一格燃料。绕开岩壁，先取钥匙，再赶到索道。",
    level:{at:0,fuel:7,key:false,map:["","","岩壁","","岩壁","钥匙","","","","","", "","岩壁","","岩壁","索道"]},
    initial:"燃料 7 · 寻找钥匙",
    play:[[1,"燃料 6 · 寻找钥匙"],[5,"燃料 5 · 已取钥匙"],[6,"燃料 4 · 已取钥匙"],[10,"燃料 3 · 已取钥匙"],[11,"燃料 2 · 已取钥匙"],[15,"索道已启动"]]
  },
  {
    slug:"duel", title:"石兽山门", color:"#ffa78b", cols:3, rule:duel,
    tip:"每张牌只能出一次。出牌后承受来袭伤害，盾只挡当轮，蓄力让下一张攻击翻倍。抢先击倒石兽。",
    level:{hp:5,enemy:8,attacks:[4,1,2,5,3,1],used:[],cards:[["斩 3",3,0],["盾 4",0,4],["刺 2",2,0],["蓄力",0,0,true],["盾 1",0,1],["刺 1",1,0]]},
    initial:"我 5 · 敌 8 · 来袭 4",
    play:[[1,"我 5 · 敌 8 · 来袭 1"],[3,"我 4 · 敌 8 · 来袭 2 · 蓄力"],[0,"我 2 · 敌 2 · 来袭 5"],[2,"石兽已击退"]]
  },
  {
    slug:"sonar", title:"蓝湾潜探", color:"#86dafa", cols:5, rule:sonar,
    tip:"点击海面下潜。数字是到沉箱的横向格数与纵向格数之和。用五次机会定位沉箱。",
    level:{chest:18,probes:{},air:5},
    initial:"剩余 5 潜 · 等待探测",
    play:[[0,"剩余 4 潜 · 距离 6"],[24,"剩余 3 潜 · 距离 2"],[8,"剩余 2 潜 · 距离 2"],[18,"沉箱已打捞"]]
  },
  {
    slug:"thread", title:"日月星织", color:"#d3b0ff", cols:3, rule:thread,
    tip:"从 1（日）起交替点选相邻的月与日，可走斜线。每格只走一次，最后抵达终点。点前一格回退。",
    level:{nodes:"日月日月日月日月日".split(""),route:[0],last:8},
    initial:"星线 1 / 9 · 下一颗 月",
    play:[1,2,5,4,3,6,7,8].map((j,k)=>[j,k===7?"星线已闭合":`星线 ${k+2} / 9 · 下一颗 ${k%2?"月":"日"}`])
  },
  {
    slug:"barge", title:"苇河摆渡", color:"#ffda83", cols:2, rule:barge,
    tip:"点击同岸货物带它过河，或空船折返。船离开后，山猫会吃雏鸟，雏鸟会吃谷粒。把三件货都送到东岸。",
    level:{bank:[0,0,0],boat:0,conflicts:[[0,1],[1,2]],cargo:["山猫","雏鸟","谷粒"]},
    initial:"船在西岸 · 东岸 0 件",
    play:[[1,"船在东岸 · 东岸 1 件"],[3,"船在西岸 · 东岸 1 件"],[0,"船在东岸 · 东岸 2 件"],[1,"船在西岸 · 东岸 1 件"],[2,"船在东岸 · 东岸 2 件"],[3,"船在西岸 · 东岸 2 件"],[1,"全员抵达东岸"]]
  },
  {
    slug:"lamps", title:"守夜灯阵", color:"#ffe087", cols:3, rule:lamps,
    tip:"晨钟前熄灭全部灯。点击任意灯，会同时反转它和上、下、左、右邻灯的明暗。",
    level:{moves:4,lit:[1,0,0,0,0,1,1,0,1]},
    initial:"亮灯 4 · 余 4 步",
    play:[[0,"亮灯 5 · 余 3 步"],[4,"亮灯 4 · 余 2 步"],[7,"夜幕降临"]]
  },
  {
    slug:"measure", title:"露水花房", color:"#66edd8", cols:2, rule:measure,
    tip:"让甲壶恰好装 4 升。可注满、倒空，或在两壶间倒水，直到来源壶空或目标壶满。",
    level:{volume:[0,0],capacity:[5,3],target:4,moves:7},
    initial:"甲 0/5 · 乙 0/3 · 余 7 步",
    play:[[0,"甲 5/5 · 乙 0/3 · 余 6 步"],[4,"甲 2/5 · 乙 3/3 · 余 5 步"],[3,"甲 2/5 · 乙 0/3 · 余 4 步"],[4,"甲 0/5 · 乙 2/3 · 余 3 步"],[0,"甲 5/5 · 乙 2/3 · 余 2 步"],[4,"配比达标"]]
  },
  {
    slug:"jump", title:"溪石换岸", color:"#a0e8f6", cols:5, rule:jump,
    tip:"点箭头沿朝向前进一步，或跳过一人落到空石。不能后退。两队交换位置，空石回到中央。",
    level:{row:[1,1,0,-1,-1],goal:[-1,-1,0,1,1]},
    initial:"空石在第 3 格",
    play:[1,3,4,2,0,1,3,2].map((j,k)=>[j,k===7?"两队顺利换岸":`空石在第 ${j+1} 格`])
  },
  {
    slug:"mirrors", title:"折光塔台", color:"#ffa2c7", cols:3, rule:mirrors,
    tip:"光从左侧中央射入，金色格是光路。点击斜镜切换方向，让光从右侧中央射出。",
    level:{grid:[0,1,-1,0,1,-1,0,0,0]},
    initial:"光束向南 · 经过 3 格",
    play:[[4,"光束向西 · 经过 4 格"],[1,"光束向北 · 经过 4 格"],[2,"光束向南 · 经过 6 格"],[5,"东塔收到光束"]]
  }
];

function mount(level, rule) {
  const board = document.querySelector("#board");
  const status = document.querySelector("#status");
  let state;
  function draw(i) {
    const view = rule(state,i);
    status.textContent = view.status;
    board.replaceChildren(...view.tiles.map(([label,style,disabled],j) => {
      const tile = document.createElement("button");
      tile.id = "tile-"+j;
      tile.textContent = label;
      tile.className = style;
      tile.disabled = Boolean(disabled || view.end);
      tile.onclick = () => draw(j);
      return tile;
    }));
  }
  function reset() {
    state = structuredClone(level);
    draw();
  }
  document.querySelector("#restart").onclick = reset;
  reset();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.dispatchEvent(new Event('easygame:ready'));
  }));
}

const css = `
@import "./theme/colors.css";
*{box-sizing:border-box}
body{margin:0;background:#101a2c url("../art/patterns/sky.svg");color:white;font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100svh}
main{width:min(94vw,440px);padding:18px;margin:14px auto;border:1px solid #42516c;background:#17243b;border-radius:24px;box-shadow:0 20px 60px #0005}
header{display:flex;align-items:center;gap:12px}
h1{font-size:24px;margin:0;letter-spacing:2px}
small{color:var(--ink);letter-spacing:3px;font:bold 12px monospace}
p{line-height:1.7;color:#d4e0ef;font-size:15px}
#status{border-top:1px solid #41506a;padding:16px 0;font-weight:bold;color:var(--ink);text-align:center}
#board{display:grid;grid-template-columns:repeat(var(--cols),1fr);gap:7px}
button{font:700 clamp(14px,4vw,18px) system-ui;border:1px solid #536880;border-radius:13px;background:#263955 url("../art/patterns/corner.svg") right bottom no-repeat;color:white;cursor:pointer;touch-action:manipulation;padding:0;min-width:0;height:clamp(50px,calc(74vw / var(--cols)),94px)}
button:disabled{cursor:default}
button:enabled:hover,button:focus-visible{outline:2px solid white}
button:enabled:active{transform:scale(.96)}
.on,.hot{background-color:var(--ink);color:#162338}
.hot{background-color:#ffc16d}
.next{border-color:var(--ink);color:var(--ink)}
.dim{background-color:#101a2c;color:#99abc8}
#restart{width:100%;background:transparent;height:46px;margin-top:20px}
`;

const main = `import rule from "./rules/game.js";
import {mount} from "./ui/board.js";
const response = await fetch(new URL("../data/levels/start.json", import.meta.url));
if (!response.ok) throw Error("关卡加载失败");
const level = await response.json();
await document.querySelector("img").decode();
mount(level,rule);
`;

function svg(size, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">${body}</svg>`;
}

function html({title,slug,tip}) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><link rel="stylesheet" href="./styles/play.css"></head>
<body><main>
<header><img width="56" height="56" src="./art/badge.svg" alt="">
<div><small>${slug.toUpperCase()} / 01</small><h1>${title}</h1></div></header>
<p>${tip}</p><div id="status" role="status"></div>
<section id="board" aria-label="游戏区"></section>
<button id="restart">↻　重开</button></main>
<script type="module" src="./js/main.js"></script></body></html>`;
}

export async function generate(root) {
  return Promise.all(games.map(async game => {
    const {slug,title,color,cols,rule,level,initial,play} = game;
    const id = "assets-"+slug;
    const replay = [
      {expect:"#status",text:initial},
      ...play.map(([i,text])=>({click:"#tile-"+i,expect:"#status",text})),
      {click:"#restart",expect:"#status",text:initial}
    ];
    const files = {
      "index.html":html(game),
      "publish.config.json":JSON.stringify({title,adapt:{replay}},null,2),
      "styles/play.css":css,
      "styles/theme/colors.css":`:root{--ink:${color};--cols:${cols}}`,
      "js/main.js":main,
      "js/ui/board.js":`export ${mount}`,
      "js/rules/game.js":`export default ${rule}`,
      "data/levels/start.json":JSON.stringify(level,null,2),
      "art/badge.svg":svg(64,`<circle cx="32" cy="32" r="30" fill="${color}"/><path fill="#162338" d="M32 5L39 25 59 32 39 39 32 59 25 39 5 32 25 25Z"/><circle cx="32" cy="32" r="6" fill="${color}"/>`),
      "art/patterns/sky.svg":svg(84,`<path stroke="${color}" opacity=".22" d="M9 12h6m-3-3v6M44 48h2"/>`),
      "art/patterns/corner.svg":svg(22,`<path stroke="white" stroke-width="5" opacity=".16" fill="none" d="M4 46Q46 46 46 4"/>`)
    };
    await Promise.all(Object.entries(files).map(async ([name,content])=>{
      const dest = path.join(root,id,name);
      await mkdir(path.dirname(dest),{recursive:true});
      await writeFile(dest,content+"\n");
    }));
    return {id,category:"assets",title};
  }));
}

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Each factory is embedded in its own page. The replay fixtures stay outside it.
function mount(create, columns, limit) {
  const board = document.querySelector('#board');
  const info = document.querySelector('#info');
  const status = document.querySelector('#status');
  const meter = document.querySelector('#meter');
  board.style.gridTemplateColumns = `repeat(${columns}, minmax(0,1fr))`;
  let play, moves;
  function render({ cells, enabled, note, win, loss, marked = [] }) {
    const lost = loss || (limit && moves >= limit);
    status.textContent = win ? '挑战成功' : lost ? '挑战失败' : '进行中';
    status.className = win ? 'win' : lost ? 'loss' : '';
    info.textContent = loss || note;
    meter.textContent = limit ? `余 ${limit - moves} 步` : `第 ${moves} 步`;
    board.replaceChildren(...cells.map((text, i) => {
      const button = document.createElement('button');
      button.textContent = text;
      button.id = 'b' + i;
      button.classList.toggle('marked', marked.includes(i));
      button.disabled = Boolean(win || lost || (enabled && !enabled.includes(i)));
      button.onclick = () => {
        moves++;
        render(play(i));
      };
      return button;
    }));
  }
  function reset() {
    moves = 0;
    play = create();
    render(play(-1));
  }
  document.querySelector('#reset').onclick = reset;
  reset();
  document.dispatchEvent(new Event('easygame:ready'));
}

function page(game, number) {
  const { title, guide, create, columns, limit } = game;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100svh;display:grid;place-items:center;padding:16px;
  font:16px/1.65 system-ui,sans-serif;color:#202d39;background:#e5eae8;
  background-image:radial-gradient(#bdc9c7 1px,transparent 1px);background-size:16px 16px}
main{width:min(100%,430px);padding:clamp(15px,5vw,26px);background:#fffdf5;
  box-shadow:0 10px 32px #16394519;border-radius:18px;border:1px solid #cbd2cb}
header,footer{display:flex;align-items:center;justify-content:space-between;gap:6px}
header{font:bold 14px monospace;letter-spacing:1px;color:#446463}
h1{margin:14px 0 4px;font-size:28px;letter-spacing:2px}
p{margin:0 0 18px;font-size:15px;color:#45525f}
#board{display:grid;gap:7px;padding:10px;border-radius:14px;background:#203545}
button{font:700 clamp(15px,4.4vw,19px)/1.35 system-ui,sans-serif;border:0;
  padding:6px 2px;min-height:clamp(44px,14vw,65px);border-radius:9px;
  background:#e9faf8;color:#123f48;cursor:pointer;white-space:pre-line;
  box-shadow:inset 0 -3px #0002;touch-action:manipulation}
button:disabled{background:#384e60;color:#e2e9ee;cursor:default;box-shadow:none}
button.marked{background:#ffd17b;color:#472b16}
button:enabled:hover{background:#84e6cf}
button:enabled:active{transform:translateY(2px)}
#info{margin:14px 0;font-size:15px;white-space:pre-line;font-weight:600}
footer{border-top:1px dashed #b3bfbd;padding-top:12px}
#reset{background:#cde9df;padding:8px 16px;font-size:15px;min-height:44px}
.win{color:#057447}.loss{color:#b43821}
</style></head><body><main>
<header><span>思维手帖 / ${String(number).padStart(2, '0')}</span><span id="meter"></span></header>
<h1>${title}</h1><p>${guide}${limit ? ` 限 ${limit} 步。` : ''}</p>
<div id="board"></div><div id="info" aria-live="polite"></div>
<footer><strong id="status" role="status"></strong><button id="reset">↻ 重开</button></footer>
</main><script>(${mount})(${create}, ${columns}, ${limit});</script></body></html>`;
}

// [button, expected visible text, optional other cell]. No target means the readout.
const games = [];
function game(slug, title, guide, columns, limit, create, defeat, victory) {
  const check = text => ({ expect: '#status', text });
  const reset = { click: '#reset', ...check('进行中') };
  const clicks = route => route.map(([i, text, target]) => ({
    click: '#b' + i, expect: target == null ? '#info' : '#b' + target, text
  }));
  const replay = [check('进行中'), ...clicks(defeat), check('挑战失败'), reset,
    ...clicks(victory), check('挑战成功'), reset, { expect: '#meter', text: limit ? `余 ${limit} 步` : '第 0 步' }];
  games.push({ id: 'dom-' + slug, title, guide, columns, limit, create, replay });
}

game('lanterns', '暮巷熄灯', '点灯笼翻转自身和上下左右的明暗。让全巷的亮灯都变暗。', 3, 4,
  function lanterns() {
    const lamps = [1,0,0,0,1,0,0,0,1];
    return i => {
      if (i >= 0) lamps.forEach((v, j) => {
        if (Math.abs(i%3-j%3) + Math.abs(Math.floor(i/3)-Math.floor(j/3)) <= 1) lamps[j] = 1-v;
      });
      const marked = lamps.flatMap((v,j) => v ? [j] : []);
      return { cells: lamps.map(v => v ? '亮' : '暗'), marked,
        note: `亮灯 ${marked.length} 盏`, win: !marked.length };
    };
  },
  [[0,'暗',0],[0,'亮',0],[0,'暗',0],[0,'亮灯 3 盏']],
  [[0,'亮',1],[4,'暗',1],[8,'亮灯 0 盏']]);

game('lookouts', '雪岭哨塔', '在空地建四座塔。同一行、列或斜线都不能有两座塔。叉号表示被封锁的地块，无地可建即失败。', 4, 0,
  function lookouts() {
    const towers = [];
    return i => {
      if (i >= 0) towers.push(i);
      const enabled = [];
      const cells = Array.from({length:16}, (_,j) => {
        if (towers.includes(j)) return '塔';
        if (towers.some(t => {
          const x = Math.abs(t%4-j%4), y = Math.abs((t>>2)-(j>>2));
          return !x || !y || x === y;
        })) return '×';
        enabled.push(j);
        return '＋';
      });
      return { cells, enabled, marked:towers, note:`可建地块 ${enabled.length}`,
        win:towers.length === 4, loss:!enabled.length && towers.length < 4 && '没有安全地块' };
    };
  },
  [[0,'×',5],[6,'塔',6],[13,'没有安全地块']],
  [[1,'×',6],[7,'塔',7],[8,'塔',8],[14,'塔',14]]);

game('courier', '马蹄邮路', '从左上角出发，点浅色格跳日字（横二竖一或横一竖二）。不重复地走遍所有格，走入死路就失败。', 4, 0,
  function courier() {
    const route = [0];
    return i => {
      if (i >= 0) route.push(i);
      const at = route.at(-1), enabled = [];
      const cells = Array.from({length:12}, (_,j) => {
        if (j === at) return '马';
        if (route.includes(j)) return route.indexOf(j)+1;
        if (Math.abs((at%4-j%4)*((at>>2)-(j>>2))) === 2) enabled.push(j);
        return '·';
      });
      return { cells, enabled, marked:[at], note:`还有 ${12-route.length} 站`,
        win:route.length === 12, loss:!enabled.length && route.length < 12 && '前方无路' };
    };
  },
  [[9,'马',9],[7,'马',7],[1,'马',1],[8,'马',8],[6,'前方无路']],
  [6,8,1,7,9,2,4,10,3,5,11].map(i => [i,'马',i]));

game('typeset', '铅字归位', '点空位旁的铅字滑入空位，只能横竖移动。按从左到右、从上到下排成 1 至 8，空位留在右下。', 3, 6,
  function typeset() {
    const cells = [1,2,3,7,4,6,5,8,'·'];
    return i => {
      const gap = cells.indexOf('·');
      if (i >= 0) [cells[gap],cells[i]] = [cells[i],'·'];
      const hole = cells.indexOf('·');
      const enabled = cells.flatMap((_,j) =>
        Math.abs(hole%3-j%3)+Math.abs(Math.floor(hole/3)-Math.floor(j/3)) === 1 ? [j] : []);
      const correct = cells.filter((v,j) => v === j+1).length;
      return { cells, enabled, note:`已归位 ${correct} 枚`, win:correct === 8 };
    };
  },
  [5,8,5,8,5,8].map(i => [i,'·',i]),
  [[7,'8',8],[6,'5',7],[3,'7',6],[4,'4',3],[7,'5',4],[8,'8',7]]);

game('springs', '山泉分量', '甲壶装 5 升，乙壶装 3 升。点按钮装满、倒空或互倒，互倒直到源壶空或目标满。让甲恰有 4 升。', 2, 6,
  function springs() {
    let a = 0, b = 0;
    return i => {
      const ab = Math.min(a,3-b), ba = Math.min(b,5-a);
      if (i === 0) a = 5;
      if (i === 1) b = 3;
      if (i === 2) a = 0;
      if (i === 3) b = 0;
      if (i === 4) { a -= ab; b += ab; }
      if (i === 5) { a += ba; b -= ba; }
      return { cells:['装满甲','装满乙','倒空甲','倒空乙','甲 → 乙','乙 → 甲'],
        enabled:[5-a,3-b,a,b,a*(3-b),b*(5-a)].flatMap((v,j) => v ? [j] : []),
        note:`甲 ${a} 升 · 乙 ${b} 升`, win:a === 4 };
    };
  },
  [1,3,1,3,1,3].map(i => [i,`甲 0 升 · 乙 ${i === 1 ? 3 : 0} 升`]),
  [[0,5,0],[4,2,3],[3,2,0],[4,0,2],[0,5,2],[4,4,3]].map(([i,a,b]) => [i,`甲 ${a} 升 · 乙 ${b} 升`]));

game('ferry', '芦苇渡口', '把狐、鹅、谷全运到东岸。点同岸乘客带它过河，也可独划。无人看管时，狐会吃鹅，鹅会吃谷。', 2, 0,
  function ferry() {
    const bank = [0,0,0,0];
    return i => {
      if (i >= 0) {
        bank[3] ^= 1;
        if (i !== 3) bank[i] ^= 1;
      }
      const [fox,goose,grain,boat] = bank;
      return { cells:['狐','鹅','谷','独划'].map((s,j) => s+' · '+'西东'[bank[j]]),
        enabled:bank.flatMap((v,j) => v === boat ? [j] : []),
        note:`船在${'西东'[boat]}岸`, win:bank.every(Boolean),
        loss:goose !== boat && (fox === goose ? '狐吃掉了鹅' : grain === goose && '鹅吃掉了谷') };
    };
  },
  [[0,'鹅吃掉了谷']],
  [[1,'鹅 · 东',1],[3,'船在西岸'],[0,'狐 · 东',0],[1,'鹅 · 西',1],[2,'谷 · 东',2],[3,'船在西岸'],[1,'鹅 · 东',1]]);

game('cargo', '云港配载', '选三箱货装上飞艇，重量合计不能超过 10，收益至少 19。点货箱即装入，超重或装满仍未达标就失败。', 2, 0,
  function cargo() {
    const boxes = [[6,10],[2,3],[5,9],[4,8],[3,7],[1,2]];
    const marked = [];
    return i => {
      if (i >= 0) marked.push(i);
      const total = k => marked.reduce((sum,j) => sum+boxes[j][k],0);
      const w = total(0), p = total(1);
      return { cells:boxes.map(([a,b]) => `重 ${a} / 益 ${b}`), marked,
        enabled:boxes.flatMap((_,j) => marked.includes(j) ? [] : [j]),
        note:`重量 ${w} · 收益 ${p}`, win:w <= 10 && p >= 19 && marked.length === 3,
        loss:w > 10 ? '飞艇超重' : marked.length === 3 && p < 19 && '收益不足' };
    };
  },
  [[0,'重量 6 · 收益 10'],[2,'飞艇超重']],
  [[2,'重量 5 · 收益 9'],[3,'重量 9 · 收益 17'],[5,'重量 10 · 收益 19']]);

game('forge', '符文锻造', '从 3 出发，选四枚不同的符文依次运算，最终恰为 24。每枚只能使用一次，先乘还是先加由你决定。', 3, 4,
  function forge() {
    let value = 3;
    const marked = [], ops = [x=>x+5,x=>x*2,x=>x-4,x=>x*3,x=>x+1,x=>x-7];
    return i => {
      if (i >= 0) { value = ops[i](value); marked.push(i); }
      return { cells:['＋5','×2','−4','×3','＋1','−7'], marked,
        enabled:ops.flatMap((_,j) => marked.includes(j) ? [] : [j]),
        note:`炉心 ${value}`, win:marked.length === 4 && value === 24 };
    };
  },
  [[0,'炉心 8'],[1,'炉心 16'],[2,'炉心 12'],[3,'炉心 36']],
  [[0,'炉心 8'],[2,'炉心 4'],[1,'炉心 8'],[3,'炉心 24']]);

game('echo', '回声藏书馆', '每次翻开两张书签，数字相加为 10 即留在桌面。错配的书签在下一次点击时盖回。第三次错配前找齐四对。', 4, 0,
  function echo() {
    const values = [7,1,6,8,4,3,2,9], matched = [];
    let open = [], misses = 0;
    return i => {
      if (open.length === 2) open = [];
      if (i >= 0) open.push(i);
      if (open.length === 2) {
        if (values[open[0]]+values[open[1]] === 10) { matched.push(...open); open = []; }
        else misses++;
      }
      return { cells:values.map((v,j) => matched.includes(j) || open.includes(j) ? v : '？'),
        marked:matched, enabled:values.flatMap((_,j) => matched.includes(j) || (open.length === 1 && open[0] === j) ? [] : [j]),
        note:`配成 ${matched.length/2} 对 · 错配 ${misses} 次`, win:matched.length === 8, loss:misses >= 3 && '错配三次' };
    };
  },
  [[0,'7',0],[1,'配成 0 对 · 错配 1 次'],[2,'？',0],[3,'配成 0 对 · 错配 2 次'],[4,'4',4],[5,'错配三次']],
  [[0,'7',0],[5,'3',5],[1,'1',1],[7,'9',7],[2,'6',2],[4,'4',4],[3,'8',3],[6,'配成 4 对 · 错配 0 次']]);

game('shoal', '浅滩会车', '点箭头沿它的方向移入空格，能走一格或跳过一个邻居。让两队完全交换位置，不能倒退。', 5, 0,
  function shoal() {
    const cells = ['→','→','·','←','←'];
    return i => {
      if (i >= 0) { cells[cells.indexOf('·')] = cells[i]; cells[i] = '·'; }
      const enabled = cells.flatMap((v,j) => {
        const d = (cells.indexOf('·')-j)*(v === '→' ? 1 : -1);
        return d === 1 || d === 2 ? [j] : [];
      });
      const win = cells.join('') === '←←·→→';
      return { cells, enabled, note:`可移动 ${enabled.length} 艘`, win, loss:!win && !enabled.length && '航道堵塞' };
    };
  },
  [[1,'→',2],[0,'航道堵塞']],
  [1,3,4,2,0,1,3,2].map(i => [i,'·',i]));

game('bridges', '七桥巡夜', '从丙出发。每个按钮是一座双向桥，点亮着的桥走到另一端。每桥只走一次，走完七桥才能收工。', 2, 0,
  function bridges() {
    const edges = ['甲乙','乙丙','丙甲','丙丁','丁戊','戊丙','丙己'], marked = [];
    let at = '丙';
    return i => {
      if (i >= 0) { at = edges[i].replace(at,''); marked.push(i); }
      const enabled = edges.flatMap((e,j) => e.includes(at) && !marked.includes(j) ? [j] : []);
      return { cells:edges.map((e,j) => marked.includes(j) ? e+' ✓' : e[0]+' ↔ '+e[1]),
        enabled, marked, note:`站在${at}岸`, win:marked.length === 7,
        loss:!enabled.length && marked.length < 7 && '还有桥没走，已无路可走' };
    };
  },
  [[6,'还有桥没走，已无路可走']],
  [[2,'甲'],[0,'乙'],[1,'丙'],[3,'丁'],[4,'戊'],[5,'丙'],[6,'己']].map(([i,s]) => [i,`站在${s}岸`]));

game('pagoda', '迁塔入海', '陆、舟、岛三处，数字从下到上排列，越大越宽。点路线搬走最上一层，宽层不能压窄层。把整座塔移到岛上。', 2, 7,
  function pagoda() {
    const stacks = [[3,2,1],[],[]], places = '陆舟岛';
    const routes = [[0,1],[0,2],[1,0],[1,2],[2,0],[2,1]];
    return i => {
      if (i >= 0) {
        const [a,b] = routes[i];
        stacks[b].push(stacks[a].pop());
      }
      return { cells:routes.map(([a,b]) => places[a]+' → '+places[b]),
        enabled:routes.flatMap(([a,b],j) => stacks[a].at(-1) < (stacks[b].at(-1) ?? 4) ? [j] : []),
        note:stacks.map((s,j) => places[j]+(s.join('') || '空')).join(' · '), win:stacks[2].length === 3 };
    };
  },
  [0,2,0,2,0,2,0].map(i => [i,i === 0 ? '陆32 · 舟1 · 岛空' : '陆321 · 舟空 · 岛空']),
  [[1,'陆32 · 舟空 · 岛1'],[0,'陆3 · 舟2 · 岛1'],[5,'陆3 · 舟21 · 岛空'],[1,'陆空 · 舟21 · 岛3'],
    [2,'陆1 · 舟2 · 岛3'],[3,'陆1 · 舟空 · 岛32'],[1,'陆空 · 舟空 · 岛321']]);

game('delta', '三角洲拓荒', '金色领地从左上角出发。点外面的地块，把整片领地变成该地貌，并吞并上下左右连通的同类地块。占满全图获胜。', 3, 3,
  function delta() {
    const cells = [...'水林沙林沙火沙火火'], land = new Set([0]);
    return i => {
      if (i >= 0) for (const j of land) cells[j] = cells[i];
      for (const j of land) cells.forEach((v,k) => {
        const d = Math.abs(j%3-k%3) + Math.abs(Math.floor(j/3)-Math.floor(k/3));
        if (d === 1 && v === cells[0]) land.add(k);
      });
      return { cells, enabled:cells.flatMap((v,j) => v !== cells[0] ? [j] : []),
        marked:[...land], note:`${cells[0]}域 ${land.size} 格`, win:land.size === cells.length };
    };
  },
  [[8,'火域 1 格'],[2,'沙域 1 格'],[1,'林域 3 格']],
  [[1,'林域 3 格'],[4,'沙域 6 格'],[8,'火域 9 格']]);

game('cipher', '风物密函', '四字中取三个不同的字组成密语。依次点字，每满三字自动核对。正位表示字和位置都对，错位表示字对位置错。三轮内猜中。', 4, 9,
  function cipher() {
    const cells = [...'风花雪月'], secret = '月风雪', history = [];
    let guess = '', win = false;
    return i => {
      if (i >= 0) guess += cells[i];
      if (guess.length === 3) {
        const right = [...guess].filter((v,j) => v === secret[j]).length;
        const shifted = [...guess].filter(v => secret.includes(v)).length-right;
        history.push(`${guess}：正位 ${right} · 错位 ${shifted}`);
        win = right === 3;
        guess = '';
      }
      return { cells, enabled:cells.flatMap((v,j) => guess.includes(v) ? [] : [j]),
        note:[...history,guess.padEnd(3,'＿')].join('\n'), win };
    };
  },
  [...'012123230'].map((v,j) => {
    const lines = ['风花雪：正位 1 · 错位 1','花雪月：正位 0 · 错位 2','雪月风：正位 0 · 错位 3'];
    const n = Math.floor((j+1)/3);
    return [+v,[...lines.slice(0,n),'风花雪花雪月雪月风'.slice(n*3,j+1).padEnd(3,'＿')].join('\n')];
  }),
  [[0,'风＿＿'],[1,'风花＿'],[2,'风花雪：正位 1 · 错位 1\n＿＿＿'],
    [3,'风花雪：正位 1 · 错位 1\n月＿＿'],[0,'风花雪：正位 1 · 错位 1\n月风＿'],
    [2,'风花雪：正位 1 · 错位 1\n月风雪：正位 3 · 错位 0\n＿＿＿']]);

game('beads', '断线珠串', '从左往右看，点任意一串相连的同字珠（至少两颗）整串取走。余珠自动靠拢。想办法清空，别留下孤珠。', 7, 0,
  function beads() {
    const line = [...'星星月月星云云'];
    return i => {
      if (i >= 0) {
        let a = i, b = i;
        while (line[a-1] === line[i]) a--;
        while (line[b+1] === line[i]) b++;
        line.splice(a,b-a+1);
      }
      const enabled = line.flatMap((v,j) => v === line[j-1] || v === line[j+1] ? [j] : []);
      return { cells:[...line,...Array(7-line.length).fill('·')], enabled, note:line.join('') || '珠串已空',
        win:!line.length, loss:line.length && !enabled.length && '只剩孤珠' };
    };
  },
  [[0,'月月星云云'],[0,'星云云'],[1,'只剩孤珠']],
  [[2,'星星星云云'],[0,'云云'],[0,'珠串已空']]);

export async function generate(root) {
  if (!path.isAbsolute(root)) throw new TypeError('root 必须是绝对路径');
  return Promise.all(games.map(async (game, i) => {
    const { id, title, guide, replay } = game;
    const dir = path.join(root, id);
    await mkdir(dir, { recursive:true });
    const config = { title, summary:guide, version:'1.0.0', adapt:{ replay } };
    await writeFile(path.join(dir, 'index.html'), page(game, i+1));
    await writeFile(path.join(dir, 'publish.config.json'), JSON.stringify(config, null, 2)+'\n');
    return { id, category:'dom', title };
  }));
}

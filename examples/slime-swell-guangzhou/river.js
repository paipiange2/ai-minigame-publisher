// Coordinates use the map artwork's own projection, not survey coordinates.
export const WIDTH = 3360, HEIGHT = 1440;
export const START = {x: 392, y: 952};
export const landmarks = [
    ['海心桥', .039, .555],
    ['海心沙', .046, .439],
    ['广州塔', .186, .793],
    ['广州大剧院', .253, .315],
    ['广州西塔', .286, .192],
    ['花城广场', .315, .357],
    ['广州东塔', .373, .17],
    ['广东省博物馆', .375, .329],
    ['猎德大桥', .360, .55],
    ['广交会展馆', .506, .766],
    ['琶洲滨江公园', .596, .632],
    ['广州国际金融城', .744, .284],
    ['琶洲塔', .773, .693],
    ['琶洲大桥', .916, .515]
];
export function district(x, y) {
    const u = x / WIDTH;
    if (u < .40) return y > HEIGHT * .6 ? '广州塔' : '珠江新城';
    if (u > .64 && y < HEIGHT * .60) return '金融城';
    return y < HEIGHT * .43 ? '猎德' : '琶洲';
}

// Piecewise shoreline allows the river to narrow around Haixinsha.
const shores = [
    [0, .48, .64], [.075, .49, .62], [.095, .362, .63],
    [.19, .41, .622], [.40, .455, .604], [.60, .47, .617],
    [.80, .447, .64], [1, .40, .66]
];
export function water(x,y) {
    const u = x / WIDTH, v = y / HEIGHT;
    const i = Math.max(1,shores.findIndex(p => p[0] >= u));
    const a = shores[i-1], b = shores[i];
    const k = (u-a[0]) / (b[0]-a[0]);
    const edge = n => a[n]+k*(b[n]-a[n]);
    if (v > .69 && Math.abs(u - (.307 - .157*(v-.69))) < .012) return true;
    return v > edge(1) && v < edge(2) &&
        Math.abs(u - (.075 - (v-.48)*.42)) > .009 &&
        Math.abs(u - (.398 - (v-.44)*.29)) > .012 &&
        Math.abs(u - (.878 + (v-.40)*.27)) > .014;
}

export function makeRoute(points, width, height) {
    const stops = points.map(([name, u, v], i) => ({
        id: i + 1, name, x: Math.round(u * width), y: Math.round(v * height)
    }));
    const stamps = new Set();
    let last, until;
    function reset() { stamps.clear(); last = null; until = 0; }
    function visit(x, y, time) {
        for (const stop of stops) {
            if (stamps.has(stop.id) || Math.hypot(stop.x - x, stop.y - y) > 108) continue;
            stamps.add(stop.id);
            last = stop;
            until = time + 1.8;
        }
    }
    function nearest(x, y) {
        let best, distance = Infinity;
        for (const stop of stops) {
            if (stamps.has(stop.id)) continue;
            const d = Math.hypot(stop.x - x, stop.y - y);
            if (d < distance) { best = stop; distance = d; }
        }
        return best;
    }
    return { stops, stamps, reset, visit, nearest, recent: time => time < until ? last : null };
}

export function drawRiver({c, panel, text, circle, route, city, player, zoom, cx, cy, time, overview, ready}) {
    const {stamps, stops} = route;
    const count = `${stamps.size}/${stops.length}`;
    const near = route.nearest(player.x,player.y);
    const recent = route.recent(time);
    const pin = (x,y,stop,r) => {
        const done = stamps.has(stop.id);
        circle(x,y,r+1.5,'#fff9e4');
        circle(x,y,r,done ? '#00765b' : '#b54617');
        text(done ? '✓' : String(stop.id), x, y+3.5, 10, '#fffefa');
    };
    c.save();
    if (overview) {
        panel(9,55,342,552,'#092335fa');
        text('珠江漫游',28,90,20,'#fff4d8','left');
        text(`已到访 ${count}`,329,89,13,'#7cf1cf','right');
        c.drawImage(city,20,110,320,137);
        for (const s of stops) pin(20+s.x/WIDTH*320,110+s.y/HEIGHT*137,s,7);
        const x = 20+player.x/WIDTH*320, y = 110+player.y/HEIGHT*137;
        circle(x,y,6,'white');circle(x,y,4,'#00d6ad');
        text('珠江新城    →    琶洲    →    金融城',180,272,13,'#ffdd93');
        for (const s of stops) {
            const left = s.id <= 7 ? 36 : 196;
            const top = 301+((s.id-1)%7)*33;
            pin(left,top,s,10);
            text(s.name,left+18,top+4,12,stamps.has(s.id)?'#74efd0':'white','left');
        }
        text('靠近地标自动打卡 · 查看地图时暂停计时',180,536,12,'#bbdce7');
        panel(48,552,264,38,'#127e6f');
        text('轻触返回江边',180,578,15,'white');
    } else {
        const labels = [];
        for (const s of stops) {
            const x=180+(s.x-cx)*zoom, y=350+(s.y-cy)*zoom;
            if (x<14 || x>346 || y<145 || y>610 || (ready && y>445)) continue;
            if (!ready && Math.hypot(s.x-player.x,s.y-player.y)*zoom < 35) continue;
            pin(x,y,s,9);
            const w = s.name.length*11+14, tx = Math.min(352-w,Math.max(8,x-w/2));
            const ty = y-36;
            if (ty < 137 || labels.some(p=>Math.abs(p.ty-ty)<23 && p.tx<tx+w+5 && tx<p.tx+p.w+5)) continue;
            labels.push({tx,ty,w});
            panel(tx,ty,w,20,'#102933dc');text(s.name,tx+w/2,ty+14,11,'#fff3c6');
        }
        panel(13,99,334,36,'#0c283bed');
        text(district(player.x,player.y),25,121,12,'#89f4cf','left');
        const banner=recent ? `已打卡 · ${recent.name}` : ready ? '沿江向东  →' :
            near ? `${near.x > player.x ? '→':'←'} ${near.name}` : '全程打卡完成';
        text(banner,161,121,12,'#fff0be');
        panel(241,103,101,28,'#14695f');
        text(`地图 ${count}`,292,122,12,'white');
        panel(19,140,322,4,'#112d3f');
        for (const s of stops) circle(19+s.x/WIDTH*322,142,2,stamps.has(s.id)?'#8bfec4':'#fff6d6');
        circle(19+player.x/WIDTH*322,142,5,'#ffab4e');
    }
    c.restore();
}

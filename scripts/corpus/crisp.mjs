import fs from "node:fs";
import path from "node:path";

const titles = {
  canvas: "accelb aerialbar ballsbombs bamboo baroll breedc bsfish bwalls cardq castn catapult circlew colorroll count crossline descents divarr dlaser dmissile findastar floater floors5 forfour gpress",
  multi: "grenadier hitblowup hoppingp intow jujump kite ladderdrop liedown liftup lightdark mfield molen mortar mrider",
  audio: "notturn nsclimb numberball numberline pairsdrop photonline pinclimb portalj reflector"
};
const revision = "cfb39d2f988feb5918eb83697145b5a35adabf58";

// Instrument only the local test host. No writes to game state, synthetic
// inputs or mocked update functions. A user input must reach the live game.
const observe = `
(() => {
  const live = window.update;
  const phase = document.querySelector("#phase");
  let frames=0;
  window.update = function() {
    const pressed = input.isJustPressed;
    const result = live();
    if (!window.isReplaying) {
      if (++frames === 3) phase.textContent = "playing";
      if (frames > 3 && pressed) phase.textContent = "action";
    }
    return result;
  };
  window.addEventListener("load", () => {
    onLoad();
    function ready() {
      const screen = document.querySelector("canvas");
      if (!screen || !screen.width || !screen.height || !(window.ticks > 1)) return requestAnimationFrame(ready);
      phase.textContent = "title";
      document.dispatchEvent(new Event("easygame:ready"));
    }
    requestAnimationFrame(ready);
  });
})();`;
const audio = `
(() => {
  const start = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function(...args) {
    const result = start.apply(this,args);
    if (this.buffer?.length > 0) document.querySelector("#audio").textContent = "scheduled";
    return result;
  };
})();`;

export async function generate(root) {
  const read = name => fs.readFileSync(new URL("../../runs/"+name,import.meta.url),"utf8");
  const scripts = [1,2,0].map(i => read(`eg-lib-${i}.js`));
  const samples = [];
  for (const [category,names] of Object.entries(titles)) for (const slug of names.split(" ")) {
    const id = "aba-"+slug, dir = path.join(root,id);
    fs.mkdirSync(dir,{recursive:true});
    const write = (key,value) => fs.writeFileSync(path.join(dir,key),value);
    const source = read(`eg-vendor/aba-${slug}.js`);
    const title = source.match(/title\s*=\s*"([^"]+)"/)?.[1] || slug;
    const upstream = `https://github.com/abagames/crisp-game-lib-games/blob/${revision}/docs/${slug}/main.js`;
    write("NOTICE",upstream+"\n"+read("eg-vendor/aba.LICENSE"));
    const replay = [
      {expect:"#phase",text:"title"},
      {click:"canvas",expect:"#phase",text:"playing"},
      {click:"canvas",position:{x:.66,y:.47},expect:"#phase",text:"action"}
    ];
    if (category==="audio") replay.push({expect:"#audio",text:"scheduled"});
    write("publish.config.json",JSON.stringify({title,adapt:{replay}}));
    function script(code,name) {
      if (category==="canvas") return `<script>${code}\n</script>`;
      write(name,code);
      return `<script src="./${name}"></script>`;
    }
    if(category!=="canvas") fs.mkdirSync(path.join(dir,"lib"),{recursive:true});
    write("index.html",`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body><output hidden id="phase"></output><output hidden id="audio"></output>
<script>var module={};${category==="audio"?audio:""}</script>
${scripts.map((code,i)=>script(code,`lib/v${i}.js`)).join("\n")}
${script(source,"main.js")}
<script>${observe}</script></body></html>`);
    samples.push({id,title,category,upstream});
  }
  return samples;
}

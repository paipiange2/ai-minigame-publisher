import { fail } from "./snapshot.mjs";

export const crazySdk = "https://sdk.crazygames.com/crazygames-sdk-v3.js";
const gameplay = {start:"gameplayStart",pause:"gameplayStop",resume:"gameplayStart",end:"gameplayStop"};

export function crazyPlan(config) {
  const mode = config.platforms?.crazygames?.mode ?? "basic";
  if (mode === "basic") return {};
  if (mode !== "sdk") fail("BAD_MODE","CrazyGames 模式只能是 basic 或 sdk");
  const events = Array.isArray(config.adapt?.replay) ? config.adapt.replay.map(s=>s?.lifecycle).filter(Boolean) : [];
  const valid = /^start(,pause,resume)*,end(,start(,pause,resume)*,end)*$/.test(events.join(","));
  return {mode,official:"需在 CrazyGames 开发者后台验证 SDK v3 与生命周期",
    guide:"核对首次加载、开局、暂停、恢复、结束的实际事件；在预览环境复测。",
    steps:["copy-web-root","crazygames-sdk-v3","validate-zip","browser-replay","sdk-offline"],
    readiness:valid?"ready":"needs_input",blockers:valid?[]:["LIFECYCLE_REQUIRED"]};
}

// Queue signals while init is pending. No synthetic page-load, click or timeout
// can substitute for the game's own ready / gameplay transition events.
export function crazyBridge(html) {
  if (/crazygames-sdk-v\d|CrazyGames\s*\.\s*SDK/i.test(html))
    fail("SDK_CONFLICT","已有 CrazyGames SDK，请检查现有接入，避免重复初始化");
  return `<script src="${crazySdk}"></script><script data-easygame-crazy="v3">
(() => {
  const sdk=globalThis.CrazyGames?.SDK;
  if (!sdk) return;
  let chain=Promise.resolve().then(()=>sdk.init()).then(()=>sdk.game.loadingStart());
  chain.catch(()=>{});
  for (const [name,method] of Object.entries(${JSON.stringify({ready:"loadingStop",...gameplay})})) {
    document.addEventListener("easygame:"+name,()=>{
      chain=chain.then(()=>sdk.game[method]());
      chain.catch(()=>{});
    });
  }
})();
</script>`;
}

export const crazyMock = `window.CrazyGames={SDK:{
  init:async()=>{await window.__egRecord("cg:init")},
  game:Object.fromEntries(["loadingStart","loadingStop","gameplayStart","gameplayStop"]
    .map(method=>[method,()=>window.__egRecord("cg:"+method)]))
}}`;

export function checkCrazy(trace, steps) {
  const expected=["cg:init","cg:loadingStart","cg:loadingStop"];
  const check = (events,step) => {
    const actual=events.filter(s=>typeof s==="string" && s.startsWith("cg:"));
    if (actual.join()!==expected.join()) throw Object.assign(new Error(
      `CrazyGames 第 ${step} 步事件不符：期望 ${expected.join(" → ")}，实际 ${actual.join(" → ")||"无"}`),
      {code:"SDK_LIFECYCLE_MISMATCH",location:{file:"index.html",step}});
  };
  if (!steps?.length || !steps.some(s=>s.lifecycle==="start")) fail("LIFECYCLE_REQUIRED","需要带生命周期断言的回放");
  for (const [i,s] of steps.entries()) {
    if (s.lifecycle) expected.push("cg:"+gameplay[s.lifecycle]);
    check(trace.steps[i].events,i+1);
  }
  check(trace.events,steps.length);
}

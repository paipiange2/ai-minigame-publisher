import path from "node:path";
import fs from "node:fs";
import { digest, fail, source, read } from "./snapshot.mjs";
import { buildCanvasTarget, readCanvasRules } from "../canvas-targets.mjs";
import { crazyPlan, crazySdk, crazyBridge } from "./crazygames.mjs";
import { DOUYIN_ADAPTER_VERSION, douyinPlan } from "./douyin.mjs";
import { WECHAT_ADAPTER_VERSION, wechatPlan } from "./wechat.mjs";
import { XHS_ADAPTER_VERSION, xhsPlan } from "./xiaohongshu.mjs";

const youtube = "https://www.youtube.com/game_api/v1";
const telegram = "https://telegram.org/js/telegram-web-app.js";
const safeArea = `:root{--eg-top:env(safe-area-inset-top,0px);--eg-bottom:env(safe-area-inset-bottom,0px)}
body{box-sizing:border-box;padding-block:max(var(--eg-top),0px) max(var(--eg-bottom),0px)}
body>canvas:only-of-type{max-height:calc(100dvh - var(--eg-top) - var(--eg-bottom));object-fit:contain}`;
const adapters = {
  "itch-io": { css: "html{overscroll-behavior:contain}body>canvas:only-of-type{max-width:100%;max-height:100dvh}", guide: "在 itch.io 选择 HTML 游戏，上传 ZIP 并启用嵌入试玩。" },
  "taptap-play": { css: safeArea, guide: "核对开发者、H5 应用 ID 与屏幕方向，上传 ZIP。" },
  "bilibili-toy": { css: "html{overscroll-behavior:none}body>canvas:only-of-type{max-width:100%;max-height:100dvh}", guide: "在 B 站预览页核对封面、可见性和操作，再提交审核。" },
  "youtube-playables": { sdk: youtube, official: "需运行 Playables SDK Test Suite", guide: "https://developers.google.com/youtube/gaming/playables/test_suite" },
  "crazygames": { css: "html{overscroll-behavior:contain}canvas{touch-action:none}", official: "待开发者后台 Basic Launch 测试", guide: "基础模式，不启用广告与云存档。上传 ZIP 后在开发者后台测试。" },
  "telegram-miniapp": { sdk: telegram, css: safeArea, official: "待配置 HTTPS 站点并在 Telegram 中验证", guide: "将解压后的静态目录部署到 HTTPS 站点，通过 BotFather 绑定入口。" },
  "douyin-xiaozhan": { dedicated: "douyin-canvas2d", guide: "使用 douyin-interact-bridge-cli 完成校验、双 DPR 模拟器自检与草稿上传，真机验证后在网页确认投稿。" },
  "wechat-minigame": { dedicated: "wechat-canvas2d", guide: "解压后使用微信开发者工具导入工程，填入正式 AppID 完成真机预览与提审。" },
  "xiaohongshu-widget": { dedicated: "xhs-offline-csp", guide: "在本地无网严格 CSP 容器回放通过后，用 redapp preview 扫码完成真机体验确认再提审。" },
  "taptap-maker": { dedicated: "taptap-maker-h5", css: safeArea, official: "需用 taptap-cli upload-mini-app-package 独立上传并在 TapTap 开发者中心提审（不继承 Play 端结论）", guide: "核对 TapTap Maker 开发者 ID、应用 ID 与版本号，用独立 ZIP 上传，切勿复用 TapTap Play 审核结论。" },
  "google-playground": { dedicated: "google-playground-iframe", css: "html{overscroll-behavior:contain}body>canvas:only-of-type{max-width:100%;max-height:100dvh}", official: "待上传 Google Playground / AI Studio 或部署 Cloud Run 后验证", guide: "将通过离线沙箱 iframe 复验的 ZIP 上传 Google Playground / AI Studio，或部署到 Cloud Run。" }
};
export const defaultIds = Object.keys(adapters).filter(id => !adapters[id].dedicated);
export const ids = Object.keys(adapters);
const registry = read(new URL("../../resources/platforms.json", import.meta.url)).platforms;
export function plan(project, platforms = defaultIds) {
  if (!Array.isArray(platforms) || !platforms.length || platforms.some(p => !ids.includes(p))) fail("BAD_PLATFORM", "请选择有效的 V3 目标平台");
  const src = source(project);
  const targets = [...new Set(platforms)].map(platformId => {
    const a = adapters[platformId], spec = registry.find(p => p.id === platformId);
    if (platformId === "douyin-xiaozhan") {
      return {
        platformId, name: spec.name, portalUrl: spec.portalUrl, guide: a.guide,
        strategy: "rules", adapterVersion: DOUYIN_ADAPTER_VERSION,
        ...douyinPlan(src)
      };
    }
    if (platformId === "wechat-minigame") {
      return {
        platformId, name: spec.name, portalUrl: spec.portalUrl, guide: a.guide,
        strategy: "rules", adapterVersion: WECHAT_ADAPTER_VERSION,
        ...wechatPlan(src)
      };
    }
    if (platformId === "xiaohongshu-widget") {
      return {
        platformId, name: spec.name, portalUrl: spec.portalUrl, guide: a.guide,
        strategy: "rules", adapterVersion: XHS_ADAPTER_VERSION,
        ...xhsPlan(src)
      };
    }
    if (["douyin-xiaozhan-standard", "wechat-minigame-standard", "ambiguous-minigame"].includes(src.profile.kind)) {
      return {
        platformId, name: spec.name, portalUrl: spec.portalUrl, guide: a.guide,
        strategy: "rules", adapterVersion: "3.0.0", readiness: "blocked",
        steps: ["copy-web-root"], official: a.official,
        blockers: [src.profile.kind === "ambiguous-minigame" ? "AMBIGUOUS_HOST" : "H5_ENTRY_REQUIRED"]
      };
    }
    const missing = a.sdk === youtube && !src.profile.ready;
    return { platformId, name: spec.name, portalUrl: spec.portalUrl, guide: a.guide,
      strategy: "rules", adapterVersion: "3.0.0", readiness: missing ? "needs_input" : "ready",
      steps: ["copy-web-root", a.sdk ? "sdk" : "layout", "validate-zip", "browser-replay"],
      official: a.official, blockers: missing ? ["READY_HOOK_MISSING"] : [],
      ...(platformId==="crazygames" ? crazyPlan(src.config) : {}) };
  });
  const planId = digest([src.projectId, src.profile, src.config, targets, adapters]);
  return { src, report: { planId, profile: src.profile, targets } };
}
export function transform(work, target) {
  const id = target.platformId, adapter = adapters[id];
  const file = path.join(work, "index.html");
  let html = fs.readFileSync(file, "utf8");
  if (target.blockers.length) fail(target.blockers[0], target.blockers[0]==="LIFECYCLE_REQUIRED" ?
    "请在 adapt.replay 标注 start、暂停与恢复（如有）以及 end" : "缺少已验证的 easygame:ready 首帧可操作事件");
  if (!/<head(?:\s[^>]*)?>/i.test(html)) {
    // An omitted HTML5 head is legal. Introduce only its opening tag so that
    // existing title, styles and scripts retain their original parse order.
    html=html.replace(/^(\uFEFF?\s*(?:<!doctype\b[^>]*>\s*)?(?:<html\b[^>]*>\s*)?)/i,"$1<head>");
  }
  if (/name=["']easygame-target["']/i.test(html)) fail("ALREADY_ADAPTED", "请使用原始源码重新构建");
  const demo = html.includes('id="easygame-rules"') && html.includes('id="stage"') && readCanvasRules(html);
  const legacy = demo && buildCanvasTarget(id, { html, rules: demo });
  if (legacy) html = legacy.html;
  else {
    let inject = `<meta name="easygame-target" content="${id}">`;
    if (adapter.css) inject += `<style data-easygame-layout>${adapter.css}</style>`;
    if (id==="crazygames" && target.mode==="sdk") inject+=crazyBridge(html);
    if (adapter.sdk) {
      const existing = html.includes(adapter.sdk);
      if (!existing) inject += `<script src="${adapter.sdk}"></script>`;
      if (adapter.sdk === youtube) {
        if (!existing && !/ytgame\s*\./.test(html)) {
          inject += `<script>document.addEventListener("easygame:ready",()=>{const g=globalThis.ytgame?.game;if(g){g.firstFrameReady();g.gameReady()}},{once:true});</script>`;
        } else if (!existing || !html.includes("firstFrameReady") || !html.includes("gameReady")) fail("SDK_CONFLICT", "已有 YouTube SDK 接入不完整");
      } else if (!existing) {
        const event = html.includes("easygame:ready") ? "easygame:ready" : "DOMContentLoaded";
        inject += `<script>document.addEventListener("${event}",()=>{globalThis.Telegram?.WebApp?.ready()},{once:true});</script>`;
      }
    }
    html = html.replace(/<head(?:\s[^>]*)?>/i, head => head + inject);
  }
  if (id === "bilibili-toy" && Buffer.byteLength(html) > 1048576) fail("ENTRY_LIMIT", "B 站入口超过 1 MiB");
  fs.writeFileSync(file, html);
  return { file: "index.html", bytes: Buffer.byteLength(html), sdk: id==="crazygames" && target.mode==="sdk"?crazySdk:adapter.sdk, demo: !!demo };
}

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const RULES_BLOCK = /(<script type="application\/json" id="easygame-rules">)([\s\S]*?)(<\/script>)/;
const YOUTUBE_SDK_URL = "https://www.youtube.com/game_api/v1";
const READY_EVENT = "easygame:ready";
const targets = {
  "itch-io": {
    presentation: "embedded-html5",
    css: "body { padding: 8px; } #stage { max-width: 100%; max-height: calc(100dvh - 120px); }"
  },
  "taptap-play": {
    presentation: "mobile-safe-area",
    css: "body { min-height: 100dvh; padding: max(8px, env(safe-area-inset-top)) max(8px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom)) max(8px, env(safe-area-inset-left)); } #stage { max-width: 100%; max-height: calc(100dvh - 120px - env(safe-area-inset-top) - env(safe-area-inset-bottom)); }"
  },
  "bilibili-toy": {
    presentation: "compact-toy",
    css: "body { padding: 8px; } #stage { max-width: 100%; max-height: calc(100dvh - 100px); } .hud { gap: 12px; margin-bottom: 6px; } #restart { margin-top: 8px; }"
  },
  "youtube-playables": {
    presentation: "youtube-embedded",
    css: "body { min-height: 100dvh; padding: 8px; } #stage { max-width: 100%; max-height: calc(100dvh - 112px); }",
    sdk: { url: YOUTUBE_SDK_URL, readyCallbacks: ["ytgame.game.firstFrameReady", "ytgame.game.gameReady"] }
  }
};

export const CANVAS_TARGET_IDS = Object.freeze(Object.keys(targets));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function validateRoundSeconds(value) {
  if (!Number.isInteger(value) || value < 5 || value > 180) {
    throw new Error("每局时长必须是 5 到 180 之间的整数（秒）。");
  }
}

export function readCanvasRules(html) {
  const match = html.match(RULES_BLOCK);
  if (!match) return null;
  const rules = JSON.parse(match[2]);
  validateRoundSeconds(rules?.roundSeconds);
  return { roundSeconds: rules.roundSeconds };
}

export function updateCanvasRules(html, roundSeconds) {
  const rules = readCanvasRules(html);
  if (!rules) throw new Error("此项目未声明可编辑的 Canvas 玩法。");
  validateRoundSeconds(roundSeconds);
  return html.replace(RULES_BLOCK, (_, open, body, close) =>
    `${open}${JSON.stringify({ ...JSON.parse(body), roundSeconds })}${close}`
  );
}

export function readCanvasRelease(inspection) {
  // V1 edits a standalone source page. A generated dist/ entry stays on the generic packaging path.
  if (!inspection.webRoot || inspection.webRoot !== inspection.projectDir) return null;
  const html = fs.readFileSync(path.join(inspection.webRoot, "index.html"), "utf8");
  const rules = readCanvasRules(html);
  return rules ? { html, rules, sourceSha256: sha256(html) } : null;
}

export function buildCanvasTarget(platformId, release) {
  if (!release || !CANVAS_TARGET_IDS.includes(platformId)) return null;
  const { presentation, css, sdk } = targets[platformId];
  if (!/<\/head>/i.test(release.html)) throw new Error("Canvas 源码缺少 </head>，无法插入平台样式。");
  let html = release.html.replace(/<\/head>/i, (match) =>
    `<meta name="easygame-target" content="${platformId}">\n<style data-easygame-presentation="${presentation}">${css}</style>\n${match}`
  );
  if (sdk) {
    if (!html.includes(READY_EVENT)) throw new Error(`Canvas 源码缺少 ${READY_EVENT} 初始化信号，无法接入 YouTube Playables 就绪回调。`);
    // The sample dispatches this once, after drawing its first frame and wiring input.
    html = html.replace(/<script\b/i, (firstScript) => `<script src="${sdk.url}"></script>
<script>
document.addEventListener("${READY_EVENT}", () => {
  const game = globalThis.ytgame?.game;
  if (game) {
    game.firstFrameReady();
    game.gameReady();
  }
}, { once: true });
</script>
${firstScript}`);
  }
  if (platformId === "bilibili-toy" && Buffer.byteLength(html) > 1024 * 1024) {
    throw new Error("Bilibili Toy 构建的 index.html 超过 1 MiB，无法生成可发布的适配包。");
  }
  return {
    html,
    metadata: { platformId, presentation, sourceSha256: release.sourceSha256, entrySha256: sha256(html), rules: release.rules, ...(sdk && { sdk }) }
  };
}

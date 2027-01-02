/**
 * EasyGame Project Doctor — Declarative P0 Compatibility Rules (18 Platforms)
 * Strictly read-only, zero external dependencies.
 */

const STRICT_OFFLINE_PLATFORMS = new Set([
  "xiaohongshu-widget",
  "youtube-playables",
  "douyin-xiaozhan",
  "wechat-minigame"
]);

const MAX_OCCURRENCES_PER_RULE = 20;

const SEVERITY_WEIGHT = { error: 4, warning: 2, info: 0.5 };
const EFFORT_COST = { low: 1, medium: 2.5, high: 5 };
const EFFORT_RANK = { low: 1, medium: 2, high: 3 };

function allH5Platforms(allPlatforms) {
  return allPlatforms
    .filter((p) => p.acceptedProjectKinds.includes("h5-web"))
    .map((p) => p.id);
}

function capFindings(items) {
  if (items.length <= MAX_OCCURRENCES_PER_RULE) return items;
  return items.slice(0, MAX_OCCURRENCES_PER_RULE).map((item, idx) =>
    idx === 0 ? { ...item, totalOccurrences: items.length, truncated: true } : item
  );
}

function makeFinding(base, override = {}) {
  return {
    id: base.id,
    title: base.title,
    severity: base.severity,
    category: base.category,
    confidence: base.confidence || "confirmed",
    platforms: base.platforms || [],
    file: null,
    line: null,
    evidence: null,
    suggestedFix: null,
    effort: base.effort || "low",
    autoFixable: Boolean(base.autoFixable),
    autoFixBy: base.autoFixBy || null,
    fixMethod: base.fixMethod || "开发者修改游戏工程",
    advice: base.advice,
    ...override
  };
}

function mapHits(hits, base, toOverride) {
  return capFindings(hits.map((hit) => makeFinding(base, toOverride(hit))));
}

function formatMiB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

export const PROJECT_DOCTOR_RULES = [
  // ---- Structure ----
  {
    id: "PROJECT_ENTRY_UNRECOGNIZED",
    title: "未识别到可发布游戏入口",
    severity: "error",
    category: "structure",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "先构建或指定入口目录",
    globalWhenUnknown: true,
    evaluate(facts, ctx) {
      if (facts.detectedKind !== "unknown") return [];
      const hints = [];
      if (facts.repoHints.hasPackageJson && facts.repoHints.hasBuildScript) {
        hints.push("检测到 package.json 含 build 脚本，请先执行构建生成 dist/index.html");
      } else if (facts.repoHints.hasSrcDir) {
        hints.push("检测到 src/ 源码目录但缺少构建产物 index.html");
      }
      if (facts.discoveredSubprojects.length > 0) {
        hints.push(`在子目录中发现 ${facts.discoveredSubprojects.length} 个可发布工程，可对具体子目录运行 doctor --project`);
      }
      return [
        makeFinding(this, {
          platforms: ctx.selectedIds,
          file: facts.repoHints.hasPackageJson ? "package.json" : ".",
          advice:
            hints.length > 0
              ? `${hints.join("；")}。若产物位于自定义目录，请在 publish.config.json 中设置 entryDir。`
              : "未检测到 index.html、dist/index.html、.rbxl、.apk、game.js 或 .dycard/project.json。请先生成构建产物或检查目录是否正确。"
        })
      ];
    }
  },
  {
    id: "ENTRY_SUBDIR_UNCONFIGURED",
    title: "入口位于 dist/ 子目录但未显式配置 entryDir",
    severity: "info",
    category: "structure",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者补充 publish.config.json",
    evaluate(facts, ctx) {
      if (facts.detectedKind !== "h5-web") return [];
      if (facts.entryFile !== "dist/index.html" || facts.hasConfiguredEntryDir) return [];
      return [
        makeFinding(this, {
          platforms: ctx.h5Ids,
          file: "publish.config.json",
          suggestedFix: '{ "entryDir": "dist" }',
          advice: "EasyGame 已自动按 dist/ 识别和统计发布产物；建议在 publish.config.json 中显式设置 entryDir: \"dist\"，便于团队与 CI 保持一致。"
        })
      ];
    }
  },
  {
    id: "MULTI_HTML_PAGES",
    title: "检测到多个 HTML 页面",
    severity: "warning",
    category: "structure",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者合并为单页入口",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web" || facts.htmlFiles.length <= 1) return [];
      return [
        makeFinding(this, {
          platforms: ["xiaohongshu-widget"],
          file: facts.htmlFiles[1],
          evidence: `共 ${facts.htmlFiles.length} 个 HTML 文件：${facts.htmlFiles.slice(0, 5).join(", ")}`,
          advice: "小红书小工具离线容器建议单页应用（仅保留根目录 index.html）。请将多页面切换合并为同页面视图或确认额外 HTML 不参与运行时跳转。"
        })
      ];
    }
  },

  // ---- Assets ----
  {
    id: "MISSING_RESOURCE",
    title: "静态资源引用缺失或大小写不匹配",
    severity: "error",
    category: "assets",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者修复资源路径或补齐文件",
    evaluate(facts, ctx) {
      const results = [];
      if (facts.assets.missing.length > 0) {
        results.push(
          ...mapHits(facts.assets.missing, this, (hit) => {
            const extra = hit.caseMismatchActual
              ? `实际文件名大小写为 "${hit.caseMismatchActual}"，在 Linux/CDN/小游戏容器中会 404`
              : hit.isRootAbsolute
                ? "使用根绝对路径且发布目录内未找到对应文件，请确认文件存在并改为相对路径"
                : "请检查相对路径、文件名大小写、URL 编码或构建产物是否漏拷贝该资源";
            const suggestedFix = hit.caseMismatchActual
              ? hit.evidence?.replace(hit.ref, hit.suggestedRef || hit.caseMismatchActual) || hit.suggestedRef
              : null;
            return {
              platforms: ctx.h5Ids,
              file: hit.displayFile,
              line: hit.line,
              evidence: hit.evidence,
              suggestedFix,
              advice: `引用 "${hit.ref}" 在发布目录 ${facts.relativePackageRoot}/ 内找不到对应文件。${extra}。`
            };
          })
        );
      }
      const douyinVirtual = facts.assets.douyinVirtualSdk || [];
      if (douyinVirtual.length > 0) {
        const nonDouyinH5 = ctx.h5Ids.filter((id) => id !== "douyin-xiaozhan");
        if (nonDouyinH5.length > 0) {
          results.push(
            ...mapHits(douyinVirtual, this, (hit) => ({
              platforms: nonDouyinH5,
              file: hit.displayFile,
              line: hit.line,
              evidence: hit.evidence,
              advice: `引用 "${hit.ref}" 为抖音小站CLI编译期注入的虚拟 SDK，磁盘目录内不存在该文件；发布到非抖音 H5 平台前请移除或改为独立兼容实现。`
            }))
          );
        }
      }
      return results;
    }
  },
  {
    id: "RESOURCE_ROOT_ABSOLUTE",
    title: "静态资源使用了站点根绝对路径",
    severity: "error",
    category: "assets",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者修改源码或构建脚本 base 路径",
    evaluate(facts, ctx) {
      if (facts.assets.rootAbsolute.length === 0) return [];
      return mapHits(facts.assets.rootAbsolute, this, (hit) => ({
        platforms: ctx.h5Ids,
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        suggestedFix: hit.suggestedCode || hit.suggestedRef,
        advice: `使用站点根路径 "${hit.ref}" 引用资源；在子目录部署（itch.io / TapTap）或离线容器（YouTube / 小红书 / 抖音）中可能加载失败。建议改为相对路径 "${hit.suggestedRef}"。`
      }));
    }
  },

  // ---- Network / URLs ----
  {
    id: "EXTERNAL_RESOURCE_URL",
    title: "检测到外部资源 URL 引用",
    severity: "warning",
    category: "network",
    confidence: "high",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者将外部资源本地化打包",
    evaluate(facts, ctx) {
      if (facts.urls.resource.length === 0) return [];
      const strictTargets = ctx.h5Ids.filter((id) => STRICT_OFFLINE_PLATFORMS.has(id));
      const relaxedTargets = ctx.h5Ids.filter((id) => !STRICT_OFFLINE_PLATFORMS.has(id));
      const findings = [];
      if (strictTargets.length > 0) {
        findings.push(
          ...mapHits(facts.urls.resource, this, (hit) => ({
            severity: "error",
            platforms: strictTargets,
            file: hit.displayFile,
            line: hit.line,
            evidence: hit.evidence || hit.url,
            advice: `检测到外部资源引用 "${hit.url}"。YouTube Playables、小红书、抖音小站和微信小游戏等离线/受限容器通常会拦截或拒绝外链资源，请下载并改为相对路径随包发布。`
          }))
        );
      }
      if (relaxedTargets.length > 0) {
        findings.push(
          ...mapHits(facts.urls.resource, this, (hit) => ({
            severity: "warning",
            platforms: relaxedTargets,
            file: hit.displayFile,
            line: hit.line,
            evidence: hit.evidence || hit.url,
            advice: `检测到外部资源引用 "${hit.url}"。部分 Web 门户可能因 CORS、CSP 或离线环境导致加载失败，建议优先改为本地相对路径。`
          }))
        );
      }
      return findings;
    }
  },
  {
    id: "OUTBOUND_NAVIGATION_LINK",
    title: "检测到站外跳转链接",
    severity: "warning",
    category: "network",
    confidence: "medium",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者移除或按平台门控外跳逻辑",
    evaluate(facts, ctx) {
      if (facts.urls.outbound.length === 0) return [];
      const targets = ctx.h5Ids.filter((id) =>
        ["xiaohongshu-widget", "youtube-playables", "douyin-xiaozhan", "wechat-minigame", "bilibili-toy"].includes(id)
      );
      if (targets.length === 0) return [];
      return mapHits(facts.urls.outbound, this, (hit) => ({
        platforms: targets,
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence || hit.url,
        advice: `检测到站外跳转 "${hit.url}"。封闭小游戏/互动容器通常禁止跳出当前宿主或会拦截 window.open，建议移除外跳链接或仅在独立 Web 端展示。`
      }));
    }
  },
  {
    id: "DYNAMIC_NETWORK_API",
    title: "检测到动态联网 API 调用",
    severity: "warning",
    category: "network",
    confidence: "medium",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者替换为本地资源加载或平台 API",
    evaluate(facts, ctx) {
      if (facts.runtime.networkApis.length === 0) return [];
      const targets = ctx.h5Ids.filter((id) =>
        ["xiaohongshu-widget", "youtube-playables", "douyin-xiaozhan", "wechat-minigame"].includes(id)
      );
      if (targets.length === 0) return [];
      return mapHits(facts.runtime.networkApis, this, (hit) => ({
        platforms: targets,
        confidence: hit.isVendor ? "low" : "medium",
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: `检测到 ${hit.api} 调用${hit.isVendor ? "（位于第三方库/压缩文件，需确认运行时是否会执行）" : ""}。小红书离线容器禁止联网请求，YouTube / 抖音 / 微信亦限制外部域名或需提前配置白名单；静态分析无法确认实际请求目标，请结合运行验证确认。`
      }));
    }
  },

  // ---- Bundle & Entry Size Limits ----
  {
    id: "BILIBILI_ENTRY_HTML_OVER_1MB",
    title: "入口 index.html 超过 Bilibili Toy 1 MiB 限制",
    severity: "error",
    category: "size",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者拆分内联脚本/资源为独立文件",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web" || facts.indexHtmlBytes <= 1024 * 1024) return [];
      return [
        makeFinding(this, {
          platforms: ["bilibili-toy"],
          file: facts.displayEntryHtml,
          evidence: `index.html 体积 ${formatMiB(facts.indexHtmlBytes)} MiB（上限 1.00 MiB）`,
          advice: "Bilibili Toy 官方 toy CLI 要求解压后的入口 index.html 不超过 1 MiB。请将内联 JS/CSS/Base64 图片拆分为独立静态文件并压缩。"
        })
      ];
    }
  },
  {
    id: "XHS_SINGLE_FILE_OVER_10MB",
    title: "单文件超过小红书 10 MiB 硬性上限",
    severity: "error",
    category: "size",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者压缩或裁剪大文件",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web" || facts.size.largeFilesOver10MiB.length === 0) return [];
      return mapHits(facts.size.largeFilesOver10MiB, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        file: hit.displayFile,
        evidence: `文件体积 ${formatMiB(hit.bytes)} MiB（小红书单文件上限 10.00 MiB）`,
        advice: "请压缩图片/音频、拆分资源或移除未使用的文件，使单文件体积不超过 10 MiB。"
      }));
    }
  },
  {
    id: "XHS_BUNDLE_OVER_30MB",
    title: "解压后总体积超过小红书 30 MiB 硬性上限",
    severity: "error",
    category: "size",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者压缩或裁剪资源",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web" || facts.totalBytes <= 30 * 1024 * 1024) return [];
      return [
        makeFinding(this, {
          platforms: ["xiaohongshu-widget"],
          file: facts.relativePackageRoot,
          evidence: `原始总体积 ${formatMiB(facts.totalBytes)} MiB（小红书解压上限 30.00 MiB）`,
          advice: "小红书小工具要求解压后总体积不超过 30 MiB（ZIP ≤ 10 MiB，推荐 ≤ 2 MiB）。请优先压缩大纹理/音频并裁剪未使用的多语言或历史资源。"
        })
      ];
    }
  },
  {
    id: "XHS_TEXT_SIZE_HIGH",
    title: "HTML/CSS/JS/JSON 文本总体积偏大",
    severity: "warning",
    category: "size",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者精简或拆分静态文本资源",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web") return [];
      const overTotal = facts.size.textBytes > 5 * 1024 * 1024;
      if (!overTotal && facts.size.largeTextFilesOver2MiB.length === 0) return [];
      const findings = [];
      if (overTotal) {
        findings.push(
          makeFinding(this, {
            platforms: ["xiaohongshu-widget"],
            file: facts.relativePackageRoot,
            evidence: `文本文件总体积 ${formatMiB(facts.size.textBytes)} MiB（警告阈值 5.00 MiB）`,
            advice: "小红书容器对首屏文本解析与内存敏感，请避免在包内塞入大型 JSON 数据库、长 Base64 或未压缩脚本。"
          })
        );
      }
      for (const hit of facts.size.largeTextFilesOver2MiB.slice(0, 10)) {
        findings.push(
          makeFinding(this, {
            platforms: ["xiaohongshu-widget"],
            file: hit.displayFile,
            evidence: `文本文件体积 ${formatMiB(hit.bytes)} MiB（警告阈值 2.00 MiB）`,
            advice: "请检查该大体积文本文件的首屏解析与内存开销，必要时按需拆分或压缩。"
          })
        );
      }
      return findings;
    }
  },
  {
    id: "WECHAT_MAIN_PACKAGE_OVER_4MB",
    title: "包体超过微信小游戏 4 MiB 主包建议上限",
    severity: "warning",
    category: "size",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者启用分包或远程资源托管",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web" || facts.totalBytes <= 4 * 1024 * 1024) return [];
      return [
        makeFinding(this, {
          platforms: ["wechat-minigame"],
          file: facts.relativePackageRoot,
          evidence: `原始总体积 ${formatMiB(facts.totalBytes)} MiB（主包上限 4.00 MiB）`,
          advice: "微信小游戏主包上限为 4 MiB（启用分包后总上限 20 MiB）。建议压缩音视频资源、启用分包加载或迁移至 CDN。"
        })
      ];
    }
  },
  {
    id: "WECHAT_TOTAL_OVER_20MB",
    title: "包体超过微信小游戏 20 MiB 总包建议上限",
    severity: "error",
    category: "size",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者裁剪资源并迁移大文件至远程 CDN",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web" || facts.totalBytes <= 20 * 1024 * 1024) return [];
      return [
        makeFinding(this, {
          platforms: ["wechat-minigame"],
          file: facts.relativePackageRoot,
          evidence: `原始总体积 ${formatMiB(facts.totalBytes)} MiB（总包上限 20.00 MiB）`,
          advice: "微信小游戏主包+分包总体积上限通常为 20 MiB，请将大型资源改为远程托管并裁剪冗余文件。"
        })
      ];
    }
  },
  {
    id: "PLATFORM_BUNDLE_OVER_LIMIT",
    title: "工程体积超过平台建议上限",
    severity: "warning",
    category: "size",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者压缩或裁剪资源",
    evaluate(facts, ctx) {
      if (facts.detectedKind === "unknown") return [];
      const findings = [];
      for (const p of ctx.compatiblePlatforms) {
        if (!p.maxBundleSizeMB) continue;
        // Skip platforms covered by stricter dedicated rules above
        if (["xiaohongshu-widget", "wechat-minigame"].includes(p.id)) continue;
        if (facts.totalSizeMB > p.maxBundleSizeMB) {
          findings.push(
            makeFinding(this, {
              platforms: [p.id],
              file: facts.relativePackageRoot,
              evidence: `当前未压缩体积 ${facts.totalSizeMB} MB > ${p.name} 建议上限 ${p.maxBundleSizeMB} MB`,
              advice: `请压缩图片/音频或裁剪未使用资源，以控制 ${p.name} 交付包体积并改善首屏加载速度。`
            })
          );
        }
      }
      return findings;
    }
  },

  // ---- Xiaohongshu Container & CSP Rules ----
  {
    id: "XHS_IFRAME_UNSUPPORTED",
    title: "小红书容器禁止 iframe / object",
    severity: "error",
    category: "runtime",
    confidence: "confirmed",
    effort: "high",
    autoFixable: false,
    fixMethod: "开发者重构为同页面模块",
    evaluate(facts) {
      if (facts.html.iframes.length === 0) return [];
      return mapHits(facts.html.iframes, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: "小红书小工具容器禁止嵌入 iframe / object。请将 iframe 承载的游戏逻辑迁移至同页面模块，并隔离 DOM、样式与运行时状态。"
      }));
    }
  },
  {
    id: "XHS_WASM_UNSUPPORTED",
    title: "小红书容器禁止 WebAssembly",
    severity: "error",
    category: "runtime",
    confidence: "confirmed",
    effort: "high",
    autoFixable: false,
    fixMethod: "开发者替换为纯 JS 构建或移除 WASM 模块",
    evaluate(facts) {
      const findings = [];
      for (const file of facts.wasmFiles) {
        findings.push(
          makeFinding(this, {
            platforms: ["xiaohongshu-widget"],
            severity: "error",
            confidence: "confirmed",
            file: file.displayFile,
            evidence: `发现 .wasm 文件（${formatMiB(file.bytes)} MiB）`,
            advice: "小红书小工具容器 CSP 禁止加载与执行 WebAssembly。请改用纯 JS 实现/编译目标，或裁剪依赖 WASM 的模块。"
          })
        );
      }
      const codeFindings = mapHits(facts.runtime.wasmCodeHits, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        severity: hit.isVendor ? "warning" : "error",
        confidence: hit.isVendor ? "medium" : "high",
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: hit.isVendor
          ? "第三方库/压缩文件中检测到 WebAssembly 调用；若运行时实际触发会被小红书容器拦截，请确认该分支不会执行或替换库版本。"
          : "检测到 WebAssembly 调用，小红书容器 CSP 禁止执行 WASM。请改为纯 JS 方案。"
      }));
      return [...findings, ...codeFindings];
    }
  },
  {
    id: "XHS_DYNAMIC_CODE_EXEC",
    title: "检测到动态代码执行（eval / new Function）",
    severity: "error",
    category: "csp",
    confidence: "high",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者改写为静态代码逻辑",
    evaluate(facts) {
      if (facts.runtime.dynamicCodeExec.length === 0) return [];
      return mapHits(facts.runtime.dynamicCodeExec, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        severity: hit.isVendor ? "warning" : "error",
        confidence: hit.isVendor ? "medium" : "high",
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: hit.isVendor
          ? "第三方库中检测到 eval / new Function；若实际执行会被小红书 CSP 拦截，请在真机验证并必要时替换库版本。"
          : "小红书容器 CSP 禁止 eval 与 new Function。请改写为显式对象映射、解析器或预编译模板。"
      }));
    }
  },
  {
    id: "XHS_ES_MODULE_UNSUPPORTED",
    title: "小红书离线容器不支持 ES Module",
    severity: "error",
    category: "runtime",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "开发者使用打包器输出经典脚本（IIFE/UMD）",
    evaluate(facts) {
      const findings = [];
      findings.push(
        ...mapHits(facts.html.moduleScripts, this, (hit) => ({
          platforms: ["xiaohongshu-widget"],
          file: hit.displayFile,
          line: hit.line,
          evidence: hit.evidence,
          advice: "小红书离线 ZIP 容器不支持 <script type=\"module\"> 及相对 import。可用 `adapt.mjs build --platforms xiaohongshu-widget` 自动将静态相对 ES Module 打包为经典 IIFE 脚本并在无网严格 CSP 容器中复验，或使用 Vite/esbuild/Rollup 输出经典脚本。"
        }))
      );
      findings.push(
        ...mapHits(facts.runtime.esModuleSyntax, this, (hit) => ({
          platforms: ["xiaohongshu-widget"],
          file: hit.displayFile,
          line: hit.line,
          evidence: hit.evidence,
          advice: "检测到 JS 文件包含 ES Module import/export 语法，小红书离线容器要求经典脚本格式（IIFE/UMD）。"
        }))
      );
      return capFindings(findings);
    }
  },
  {
    id: "XHS_INLINE_EVENT_HANDLER",
    title: "检测到行内事件属性（CSP 风险）",
    severity: "warning",
    category: "csp",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者改用 addEventListener 绑定事件",
    evaluate(facts) {
      if (facts.html.inlineEventAttrs.length === 0) return [];
      return mapHits(facts.html.inlineEventAttrs, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: "小红书容器 CSP 会拦截 onclick= 等行内事件属性，请改为在外部 JS 中使用 addEventListener 绑定。"
      }));
    }
  },
  {
    id: "XHS_JAVASCRIPT_URI",
    title: "检测到 javascript: URI（CSP 拦截）",
    severity: "error",
    category: "csp",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者改为按钮事件处理",
    evaluate(facts) {
      if (facts.html.javascriptUris.length === 0) return [];
      return mapHits(facts.html.javascriptUris, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: "小红书容器 CSP 会拦截 javascript: URI，请改用 <button type=\"button\"> 与 addEventListener。"
      }));
    }
  },
  {
    id: "XHS_BASE_HREF_FORBIDDEN",
    title: "小红书容器禁止 <base href>",
    severity: "error",
    category: "csp",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者移除 <base href> 并使用相对路径",
    evaluate(facts) {
      if (facts.html.baseHrefs.length === 0) return [];
      return mapHits(facts.html.baseHrefs, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: "小红书真机容器禁止使用 <base href>，请移除该标签并将所有资源改为相对路径。"
      }));
    }
  },
  {
    id: "XHS_CUSTOM_CSP_META",
    title: "检测到自定义 Content-Security-Policy meta",
    severity: "warning",
    category: "csp",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者移除自建 CSP meta",
    evaluate(facts) {
      if (facts.html.customCspMetas.length === 0) return [];
      return mapHits(facts.html.customCspMetas, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: "小红书容器由平台统一管理安全策略，请移除 HTML 中自建的 CSP <meta> 标签以免与宿主策略冲突。"
      }));
    }
  },
  {
    id: "XHS_INLINE_CLASSIC_SCRIPT",
    title: "检测到内联经典 <script>",
    severity: "info",
    category: "csp",
    confidence: "confirmed",
    effort: "low",
    autoFixable: true,
    autoFixBy: "publish.mjs pack",
    fixMethod: "EasyGame 打包小红书包时自动外置（不改源码）",
    evaluate(facts) {
      if (facts.html.inlineClassicScripts.length === 0) return [];
      return mapHits(facts.html.inlineClassicScripts, this, (hit) => {
        if (hit.isEntryHtml) {
          return {
            platforms: ["xiaohongshu-widget"],
            severity: "info",
            autoFixable: true,
            autoFixBy: "publish.mjs pack",
            fixMethod: "EasyGame 打包时自动外置为独立 .js 文件",
            file: hit.displayFile,
            line: hit.line,
            evidence: hit.evidence,
            advice: "小红书容器禁止内联脚本，但 EasyGame 在 `pack` / `xhs audit` 阶段会自动将根目录 index.html 中的经典内联脚本外置为 xhs-inline-*.js（不修改源工程）。"
          };
        }
        return {
          platforms: ["xiaohongshu-widget"],
          severity: "warning",
          autoFixable: false,
          autoFixBy: null,
          fixMethod: "开发者手动外置子页面内联脚本",
          file: hit.displayFile,
          line: hit.line,
          evidence: hit.evidence,
          advice: "非根目录 index.html 的内联脚本不会被自动外置；请合并为单页或手动外置为独立 .js 文件。"
        };
      });
    }
  },
  {
    id: "XHS_RESTRICTED_WEB_API",
    title: "检测到小红书容器受限 Web API",
    severity: "warning",
    category: "runtime",
    confidence: "medium",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者添加特性检测或降级处理",
    evaluate(facts) {
      if (facts.runtime.xhsRestrictedApis.length === 0) return [];
      return mapHits(facts.runtime.xhsRestrictedApis, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        confidence: hit.isVendor ? "low" : "medium",
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: `检测到 ${hit.api}，在小红书离线容器中可能被拦截或无权限。建议增加存在性保护并准备降级交互，最后以真机预览结果为准。`
      }));
    }
  },
  {
    id: "XHS_WEB_WORKER_RISK",
    title: "检测到 Web Worker / Service Worker",
    severity: "warning",
    category: "runtime",
    confidence: "medium",
    effort: "high",
    autoFixable: false,
    fixMethod: "开发者提供主线程降级路径",
    evaluate(facts) {
      if (facts.runtime.workers.length === 0) return [];
      return mapHits(facts.runtime.workers, this, (hit) => ({
        platforms: ["xiaohongshu-widget"],
        confidence: hit.isVendor ? "low" : "medium",
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: `检测到 ${hit.api}，小红书离线容器通常限制 Worker / Service Worker。建议提供主线程同步/分帧降级路径，并在真机模拟器中核验。`
      }));
    }
  },
  {
    id: "XHS_UNSUPPORTED_FILE_EXT",
    title: "包内含非常规文件扩展名",
    severity: "warning",
    category: "assets",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者移除无关文件或转换格式",
    evaluate(facts) {
      if (facts.xhsUnsupportedExts.length === 0) return [];
      return [
        makeFinding(this, {
          platforms: ["xiaohongshu-widget"],
          file: facts.relativePackageRoot,
          evidence: `扩展名：${facts.xhsUnsupportedExts.join(", ")}`,
          advice: "请确认这些文件是否为小红书小工具允许的文件类型；建议在构建或 publish.config.json 的 exclude 中剔除无关文件。"
        })
      ];
    }
  },

  // ---- YouTube / CrazyGames / Telegram SDK Rules ----
  {
    id: "YOUTUBE_SDK_INCOMPLETE",
    title: "检测到不完整的 YouTube Playables SDK 接入",
    severity: "error",
    category: "sdk",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "开发者补齐 firstFrameReady 与 gameReady 调用",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web") return [];
      const hasAny = facts.sdks.youtubeHasSdkScript || facts.sdks.youtubeHasYtgame;
      if (!hasAny) return [];
      if (facts.sdks.youtubeHasFirstFrame && facts.sdks.youtubeHasGameReady) return [];
      const missing = [];
      if (!facts.sdks.youtubeHasFirstFrame) missing.push("firstFrameReady()");
      if (!facts.sdks.youtubeHasGameReady) missing.push("gameReady()");
      return [
        makeFinding(this, {
          platforms: ["youtube-playables"],
          file: facts.displayEntryHtml,
          advice: `已检测到 YouTube Playables SDK 痕迹，但缺少 ${missing.join("、")}。请补齐两处回调后再运行 adapt.mjs build 与官方 Playables SDK Test Suite。`
        })
      ];
    }
  },
  {
    id: "YOUTUBE_READY_MISSING",
    title: "缺少 YouTube 就绪信号（easygame:ready 或 ytgame SDK）",
    severity: "warning",
    category: "sdk",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "在首帧可交互后派发 easygame:ready 或接入 ytgame SDK",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web") return [];
      if (facts.readyHook) return [];
      if (facts.sdks.youtubeHasFirstFrame && facts.sdks.youtubeHasGameReady && facts.sdks.youtubeHasYtgame) return [];
      const hasIncomplete = facts.sdks.youtubeHasSdkScript || facts.sdks.youtubeHasYtgame;
      if (hasIncomplete) return [];
      return [
        makeFinding(this, {
          platforms: ["youtube-playables"],
          file: facts.displayEntryHtml,
          suggestedFix: 'document.dispatchEvent(new Event("easygame:ready"));',
          advice: "YouTube Playables 要求首帧绘制且可交互后调用 firstFrameReady()/gameReady()。使用 EasyGame V3 适配时，请在游戏可操作后派发 easygame:ready 事件，再运行 adapt.mjs build 自动注入 SDK。"
        })
      ];
    }
  },
  {
    id: "CRAZYGAMES_SDK_OPTIONAL",
    title: "未检测到 CrazyGames SDK（Basic Launch 可选）",
    severity: "info",
    category: "sdk",
    confidence: "confirmed",
    effort: "low",
    autoFixable: false,
    fixMethod: "可选接入 CrazyGames SDK v3",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web" || facts.sdks.crazygames) return [];
      return [
        makeFinding(this, {
          platforms: ["crazygames"],
          file: facts.displayEntryHtml,
          advice: "Basic Launch 可直接上传 ZIP 试玩；如需广告分成与云存档，建议接入 CrazyGames SDK v3 或使用 platforms.crazygames.mode=\"sdk\"。"
        })
      ];
    }
  },
  {
    id: "TELEGRAM_SDK_MISSING",
    title: "未检测到 Telegram WebApp SDK",
    severity: "info",
    category: "sdk",
    confidence: "confirmed",
    effort: "low",
    autoFixable: true,
    autoFixBy: "adapt.mjs build",
    fixMethod: "EasyGame V3 适配构建时自动注入（或手动引入）",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web" || facts.sdks.telegram) return [];
      return [
        makeFinding(this, {
          platforms: ["telegram-miniapp"],
          file: facts.displayEntryHtml,
          advice: "建议引入 telegram-web-app.js 并调用 Telegram.WebApp.ready()；使用 EasyGame V3 `adapt.mjs build --platforms telegram-miniapp` 可自动注入，仍需部署到 HTTPS 并在 Telegram 内验证。"
        })
      ];
    }
  },

  // ---- Douyin Xiaozhan ----
  {
    id: "DOUYIN_CLI_INJECTED_SDK",
    title: "douyin-interact-bridge-sdk.js 将由抖音小站CLI自动注入",
    severity: "info",
    category: "sdk",
    confidence: "confirmed",
    effort: "low",
    autoFixable: true,
    autoFixBy: "douyin-interact-bridge-cli check/pack",
    fixMethod: "抖音小站CLI在 check/pack 阶段自动编入 SDK",
    evaluate(facts) {
      const hits = facts.assets.douyinVirtualSdk || [];
      if (hits.length === 0) return [];
      return mapHits(hits, this, (hit) => ({
        platforms: ["douyin-xiaozhan"],
        file: hit.displayFile,
        line: hit.line,
        evidence: hit.evidence,
        advice: "douyin-interact-bridge-sdk.js 会由抖音小站CLI在 check/pack 阶段自动编入产物，无需作为硬性缺失阻断；仅在需要直接用浏览器打开源码时从官方模板拷入存根文件。"
      }));
    }
  },
  {
    id: "DOUYIN_SCENE_SPLIT_MISSING",
    title: "未检测到抖音小站 Feed / 详情拆页与 dy 桥接",
    severity: "warning",
    category: "structure",
    confidence: "confirmed",
    effort: "medium",
    autoFixable: false,
    fixMethod: "按 douyin-interact-bridge-skill 完成拆页适配",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web") return [];
      if (facts.hasFeedDetailSplit || facts.sdks.douyin) return [];
      return [
        makeFinding(this, {
          platforms: ["douyin-xiaozhan"],
          file: facts.displayEntryHtml,
          advice: "未检测到 scenes/feed.js + scenes/detail.js 拆页结构或 dy.deferFeedReady/onLifecycleChange 调用。若是支持的 Canvas 2D 工程，可用 `adapt.mjs build --platforms douyin-xiaozhan` 自动拆页迁移并执行官方 CLI 双 DPR 校验；否则请按 douyin-interact-bridge-skill 完成拆页适配。"
        })
      ];
    }
  },

  // ---- WeChat Mini Game ----
  {
    id: "WECHAT_RUNTIME_MIGRATION_REQUIRED",
    title: "H5 DOM 工程需要迁移至微信小游戏运行时",
    severity: "warning",
    category: "runtime",
    confidence: "confirmed",
    effort: "high",
    autoFixable: false,
    fixMethod: "开发者迁移至 game.js / wx API 运行时",
    evaluate(facts) {
      if (facts.detectedKind !== "h5-web") return [];
      if (facts.hasWechatGameJs || facts.sdks.wechat) return [];
      return [
        makeFinding(this, {
          platforms: ["wechat-minigame"],
          file: facts.displayEntryHtml,
          advice: "当前为标准 H5 Web 工程（缺少 game.js 与 project.config.json）。微信小游戏无完整浏览器 DOM 环境；若是支持的 Canvas 2D 工程，可用 `adapt.mjs build --platforms wechat-minigame` 生成标准微信小游戏工程并执行本地运行时校验，复杂 DOM/WebGL 工程需手动完成 wx API 运行时迁移。"
        })
      ];
    }
  },

  // ---- Metadata / Cover ----
  {
    id: "COVER_WEBP_ONLY",
    title: "默认封面为 WebP 格式",
    severity: "info",
    category: "metadata",
    confidence: "confirmed",
    effort: "low",
    autoFixable: true,
    autoFixBy: "studio",
    fixMethod: "使用 Studio 一键转换或另存为 cover.png",
    evaluate(facts, ctx) {
      if (!facts.hasWebpCover || facts.configCover) return [];
      const base = facts.coverCandidate ? facts.coverCandidate.split("/").pop().toLowerCase() : "";
      if (base !== "cover.webp") return [];
      const targets = ctx.compatiblePlatforms
        .map((p) => p.id)
        .filter((id) => ["douyin-xiaozhan", "taptap-play", "taptap-maker", "bilibili-toy", "xiaohongshu-widget"].includes(id));
      if (targets.length === 0) return [];
      return [
        makeFinding(this, {
          platforms: targets,
          file: facts.coverCandidate,
          advice: "检测到默认封面仅为 cover.webp；抖音小站、TapTap、Bilibili Toy 与小红书上传封面通常要求 PNG/JPG，建议另存一份 cover.png（或通过 Studio 自动转换）。"
        })
      ];
    }
  }
];

function classifyPlatformStatus(platform, facts, platFindings) {
  if (facts.detectedKind === "unknown") {
    return { status: "unknown", label: "缺少可识别入口" };
  }
  if (!platform.acceptedProjectKinds.includes(facts.detectedKind)) {
    return { status: "unsupported", label: "工程类型不兼容" };
  }
  const errors = platFindings.filter((f) => f.severity === "error");
  const warnings = platFindings.filter((f) => f.severity === "warning");
  const infos = platFindings.filter((f) => f.severity === "info");

  if (errors.length > 0) {
    const maxEffort = Math.max(...errors.map((f) => EFFORT_RANK[f.effort] || 1));
    if (maxEffort >= 3) return { status: "blocked", label: "需要架构改造" };
    if (maxEffort === 2) return { status: "blocked", label: "需要工程改造" };
    return { status: "blocked", label: "需修复阻断项" };
  }

  if (warnings.length > 0) {
    const ids = new Set(warnings.map((f) => f.id));
    if (ids.has("WECHAT_RUNTIME_MIGRATION_REQUIRED")) {
      return { status: "warning", label: "需要运行时迁移" };
    }
    if (ids.has("DOUYIN_SCENE_SPLIT_MISSING")) {
      return { status: "warning", label: "需要场景改造" };
    }
    if (ids.has("YOUTUBE_READY_MISSING")) {
      return { status: "warning", label: "需要适配" };
    }
    const maxEffort = Math.max(...warnings.map((f) => EFFORT_RANK[f.effort] || 1));
    return { status: "warning", label: maxEffort <= 1 ? "轻量调整" : "需要适配" };
  }

  if (infos.length > 0) {
    return { status: "pass", label: "轻量调整" };
  }
  return { status: "pass", label: "可直接打包 / 适配" };
}

function buildPriorities(findings) {
  const groups = new Map();
  for (const f of findings) {
    if (f.severity !== "error" && f.severity !== "warning") continue;
    let group = groups.get(f.id);
    if (!group) {
      group = {
        id: f.id,
        title: f.title,
        severity: f.severity,
        effort: f.effort,
        platforms: new Set(),
        count: 0,
        autoFixable: f.autoFixable,
        sampleFile: f.file,
        sampleLine: f.line
      };
      groups.set(f.id, group);
    }
    if (SEVERITY_WEIGHT[f.severity] > SEVERITY_WEIGHT[group.severity]) {
      group.severity = f.severity;
    }
    if (EFFORT_RANK[f.effort] > EFFORT_RANK[group.effort]) {
      group.effort = f.effort;
    }
    for (const p of f.platforms) group.platforms.add(p);
    group.count += f.totalOccurrences ? f.totalOccurrences : 1;
  }

  return Array.from(groups.values())
    .map((g) => {
      const platforms = Array.from(g.platforms);
      const score = (platforms.length * (SEVERITY_WEIGHT[g.severity] || 1)) / (EFFORT_COST[g.effort] || 1);
      return {
        id: g.id,
        title: g.title,
        severity: g.severity,
        effort: g.effort,
        autoFixable: g.autoFixable,
        affectedPlatforms: platforms,
        occurrences: g.count,
        sampleFile: g.sampleFile,
        sampleLine: g.sampleLine,
        score: Number(score.toFixed(2))
      };
    })
    .sort((a, b) => b.score - a.score || (SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity]) || a.id.localeCompare(b.id));
}

export function evaluateProjectRules(facts, selectedPlatforms, registry) {
  const allPlatforms = registry?.platforms || [];
  const selectedIds = selectedPlatforms.map((p) => p.id);
  const selectedIdSet = new Set(selectedIds);
  const h5Ids = allH5Platforms(allPlatforms);
  const compatiblePlatforms = allPlatforms.filter((p) => p.acceptedProjectKinds.includes(facts.detectedKind));
  const ctx = { selectedPlatforms, selectedIds, selectedIdSet, allPlatforms, h5Ids, compatiblePlatforms };

  const allFindings = [];
  for (const rule of PROJECT_DOCTOR_RULES) {
    const raw = rule.evaluate(facts, ctx);
    for (const finding of raw) {
      const filteredPlatforms = finding.platforms.filter((id) => selectedIdSet.has(id));
      if (filteredPlatforms.length === 0 && !rule.globalWhenUnknown) continue;
      allFindings.push({
        ...finding,
        platforms: filteredPlatforms.length > 0 ? filteredPlatforms : finding.platforms
      });
    }
  }

  // Sort findings: error -> warning -> info, then by affected platform count desc, then file/line
  allFindings.sort((a, b) => {
    const sevDiff = (SEVERITY_WEIGHT[b.severity] || 0) - (SEVERITY_WEIGHT[a.severity] || 0);
    if (sevDiff !== 0) return sevDiff;
    const platDiff = b.platforms.length - a.platforms.length;
    if (platDiff !== 0) return platDiff;
    return String(a.id).localeCompare(String(b.id)) || String(a.file || "").localeCompare(String(b.file || "")) || ((a.line || 0) - (b.line || 0));
  });

  const platforms = selectedPlatforms.map((platform) => {
    const platFindings = allFindings.filter((f) => f.platforms.includes(platform.id));
    const classified = classifyPlatformStatus(platform, facts, platFindings);
    const blockers = platFindings.filter((f) => f.severity === "error");
    const warnings = platFindings.filter((f) => f.severity === "warning");
    const infos = platFindings.filter((f) => f.severity === "info");
    return {
      id: platform.id,
      name: platform.name,
      tier: platform.tier,
      status: classified.status,
      label: classified.label,
      counts: {
        errors: blockers.length,
        warnings: warnings.length,
        infos: infos.length
      },
      findingIds: [...new Set(platFindings.map((f) => f.id))]
    };
  });

  const summary = {
    totalPlatforms: platforms.length,
    pass: platforms.filter((p) => p.status === "pass").length,
    warning: platforms.filter((p) => p.status === "warning").length,
    blocked: platforms.filter((p) => p.status === "blocked").length,
    unsupported: platforms.filter((p) => p.status === "unsupported").length,
    unknown: platforms.filter((p) => p.status === "unknown").length,
    findings: {
      errors: allFindings.filter((f) => f.severity === "error").length,
      warnings: allFindings.filter((f) => f.severity === "warning").length,
      infos: allFindings.filter((f) => f.severity === "info").length
    }
  };

  return {
    findings: allFindings,
    platforms,
    priorities: buildPriorities(allFindings),
    summary
  };
}

# Tier B 打包规范与 Tier C 交接包指南

对于没有公开第三方直发 CLI 的平台，编排器负责把“最耗时的校验、清理、压缩、元信息核对与差异化清单”一次性自动完成，并输出可直接上传或导入的标准化目录：

```text
<outDir>/
├── publish-report.json
└── <platformId>/
    ├── <game>-<platformId>.zip     # 已剔除 .git/node_modules/.env 等脏文件的标准 ZIP
    ├── manifest.json               # 平台专属元信息、SHA-256、体积与告警列表
    └── UPLOAD_CHECKLIST.md         # (Tier B) 或 HANDOFF_GUIDE.md (Tier C)
```

## Tier B：自动校验 + 标准 ZIP 打包平台

### 1. TapTap Play (`taptap-play`)
- 校验 `index.html` 位于 ZIP 根目录，检查总包体（建议 <= 30 MB）。
- 检查是否存在硬编码 `http://` 外链脚本或未离线化的 CDN 资源。
- 提示补充 3 秒试玩首屏引导与竖屏/横屏适配说明；若本机检测到 `taptap-cli` 且配置了 `appId`，可无缝衔接上传。

### 2. 小红书小工具 (`xiaohongshu-widget`) — 已升级为 Tier A（支持降级打包）
- 已接入官方 `redapp` CLI（`redskillhub-upload`）全流程管理与自动发布，详见 [cli-adapters.md](./cli-adapters.md#8-小红书小工具-xiaohongshu-widget)。
- 当本机暂未安装或未登录 `redapp` 时，编排器仍会按官方 `minitool-zip-builder` 规范自动过滤 `.map`/构建配置、自动外置 `index.html` 内联经典 `<script>` 以适配容器 CSP、检查 10 MiB ZIP / 30 MiB 解压上限与受限 Web API，并产出标准 ZIP + `UPLOAD_CHECKLIST.md` + `launchpad.html` 供创作者手动上传。

### 3. YouTube Playables Builder (`youtube-playables`)
- 校验 `index.html` 是否引用了官方 Playables SDK（如 `ytgame` / `firstFrameReady` / `gameReady`），若未检测到则显式输出 warning（不静默假装已接入）。
- 强制扫描 `http://` / `https://` 外部资源链接并列出告警（YouTube Playables 要求资源本地化、禁止未授权外网请求）。
- Studio 的单页 Canvas 示例会在游戏代码之前载入[官方 SDK](https://developers.google.com/youtube/gaming/playables/reference/getting_started)（无需将 SDK 文件打进 ZIP），并在游戏画好首帧且可交互时顺序调用两项就绪 API。提交前用 [Playables SDK Test Suite](https://developers.google.com/youtube/gaming/playables/test_suite) 验证。
- 检查总包体（建议首包/总包 <= 30 MB），产出合规 ZIP 供 Playables Developer Portal 上传。

### 4. Google Playground (`google-playground`)
- 打包零构建依赖的静态 Web ZIP，检测多语言/硬编码中文文本比例并给出全球化低语言依赖提示。
- 若用户希望先部署一个公网试玩链接，检测到本机装有 `gcloud` 时会在清单中附上标准 Cloud Run 部署参考命令。

## Tier C：云端工作台 / 内测协同交接平台

### 5. 腾讯游点灵 (`tencent-youdianling`)
- 导出干净源码包 + 素材文件清单 + 玩法核心循环摘要文档（`HANDOFF_GUIDE.md`），便于导入 CraftBuddy 网页工作台或提报平台赛事激励。

### 6. 网易星匣 (`netease-xingxia`)
- 导出源码与剧本/文本资产归档 + Git 仓库准备检查项 + 题材标签说明，便于内测创作者社群与产品协同对接。

### 7. Unity Spark (`unity-spark`)
- 导出核心玩法设计说明、资产清单与源码快照；若检测到本地 Unity 工程目录或 `unity` CLI 会记录版本信息，并附上在 Unity Spark 网页编辑器发布至 Unity Play / Google Playground 的操作清单。

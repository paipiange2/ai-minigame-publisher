---
name: easygame
display_name: 拍片哥EasyGame — AI 小游戏多平台一键发布与工作台
display_name_en: 拍片哥EasyGame — AI Mini-Game Multi-Platform Studio & Publisher
description: 开箱即用的 AI 小游戏多平台一键发布与本地可视化工作台技能（EasyGame v3.7.0，原 ai-minigame-publisher），覆盖全部 18 个主流平台，支持安全 ZIP/Git 工程导入、发布体检、只读代码适配体检与带 SHA-256 备份/回滚的一键修 P0（doctor --fix / --rollback）、可控多文件语义迁移与验证缓存（aiMode=migrate）、六语文案、配图与自动录屏，支持 11 端 V3 适配（六端 H5 + 抖音小站/微信小游戏/小红书小工具/TapTap Maker/Google Playground），内置 Studio 工作台（36 个精选 OpenGame 模板 + 动态拉取全部 400+ 目录、扫码/填 Key 登录、零大模型改皮试玩、可选可视化 AI 配置与一句话二创、支持勾选/全选一键上架）。当用户说“打开 EasyGame”“一键发布小游戏”“打开小游戏工作台”“看看 OpenGame 模板”“多平台发布”“选几个平台发布”“把 OpenGame 游戏发出去”时启用本技能。
description_zh: 内置本地 Studio 工作台（36 个精选 OpenGame 模板 + 动态拉取全部 400+ 目录、零大模型改皮与可选大模型二创），并把小游戏一键打包发布到 18 个国内外平台。
description_en: Built-in Local Studio (36 curated + 400+ dynamic OpenGame templates, no-LLM customization & optional LLM remix) plus multi-select / select-all publishing across 18 platforms.
examples_zh:
  - "一键发布我的小游戏"
  - "帮我选 Bilibili Toy、TapTap Play 和小红书小工具发布"
  - "先帮我把缺的官方发布 CLI 自动装好，再打包全部平台并打开一键发布台"
examples_en:
  - "Publish my mini-game to all supported platforms"
  - "Publish my game to Bilibili Toy, TapTap Play and Xiaohongshu only"
  - "Install the missing official CLIs, pack all platforms and open the launchpad"
version: 3.7.0
author: "paipiange2"
---

涉及 H5 六端自动适配、AI 修复、冻结版本复验或发布时，先读 [六端适配操作指南](references/adapt-v3.md)。默认只在本地运行；未获源码传输授权时使用 `--ai off`。区分本地 verified、待官方验证和平台实际上线。

# EasyGame — AI 小游戏多平台一键发布 Skill (`easygame`，原 `ai-minigame-publisher`)

本技能专为“**装完即用、一键发布或按需多选发布**”设计，内置零依赖 Node.js 编排器（仅需 Node 18+），把 **18 个平台**统一收口到一条闭环流水线里，并原生支持 **OpenGame**（`nexu-io/opengame`）模板自动识别：

- **Tier A（官方 CLI / Open Cloud API 全自动直发，9 个）**：TapTap Maker、TapTap Play、Bilibili Toy、抖音兴趣卡、抖音小站、小红书小工具（官方 `redapp` CLI）、Roblox Build、Meta Horizon（原生 APK 模式）、itch.io（官方 `butler` CLI / ZIP 回退）。
- **Tier B（自动体检打包标准 ZIP + 浏览器辅助 / 一键发布台，6 个）**：YouTube Playables Builder、Google Playground、CrazyGames、微信小游戏、Telegram Mini App、233 乐园。
- **Tier C（云端工作台交接包 + 浏览器辅助 / 一键发布台，3 个）**：腾讯游点灵、网易星匣、Unity Spark。

**默认小白快捷入口**：当用户刚安装完本技能、说“打开 EasyGame / 打开工作台 / 开始用”或未指定具体命令行参数时，优先在后台启动本地可视化工作台（`node <skill-dir>/scripts/publish.mjs studio`）并把 `http://127.0.0.1:4173` 发给用户，让用户直接点选模板、扫码/填 Key 登录、可视化配 AI 并一键发布。

**边界原则**：绝不绕过任何平台登录/验证码，绝不伪造未公开私有接口或抓取 Cookie；所有远端提审/上线动作必须经过一次明确的用户确认。

---

## 核心编排命令

[素材与体检](references/studio-v33.md)：默认本地生成，按需开启模型。体检推荐只表示本地准备度；区分试玩断言通过与探索性截图。

[工作台任务与重试](references/studio-v32.md)：查看每个平台的 `bucket` 和 `nextAction`，不要把 `ok` 当作全部发布成功。`unknown` 必须先核对官方回执；正式重试需再次确认。

```text
node <skill-dir>/scripts/publish.mjs <command> [args...]
```

| 子命令 | 用途 |
| :--- | :--- |
| `studio [--workspace <dir>] [--port 4173] [--no-open]` | **启动本地可视化工作台（`http://127.0.0.1:4173`）**：内置 36 个 OpenGame 精选模板 + 一键动态拉取全部 400+ 目录、零大模型基础改皮与 WebP→PNG 转换、可选配大模型一句话二创、18 平台单选/全选一键上架 |
| `list [--json]` | 列出全部 18 个平台及 9 组一键发布预设（含 `opengame-combo`、`indie-web`、`all`、`cli-auto`、`cn-h5`、`global`、`traffic-viral`、`monetize-ads`、`story-narrative`） |
| `preflight <projectDir> [--platforms a,b] [--auth] [--json]` | 检查平台兼容性、素材、工具与配置，给出推荐和修复建议 |
| `promo <projectDir> [--parts check,copy,art,video] [--languages zh-CN,en,ja,ko,es,fr] [--seconds 6] [--json]` | 生成独立的文案、图片和录屏包；可选 `--ai copy` 或 `--ai both --image-model 模型名` |
| `doctor [--platforms a,b \| --preset name] [--auth] [--environment] [--json]` | 体检本机官方 CLI、配套技能及环境变量是否就绪；加 `--auth` 可探测登录态，`--environment` 检查 Node、可选解析依赖并实际启动 Chromium |
| `doctor --project <projectDir> [--platforms a,b \| --preset name] [--prompt] [--json]` | 纯本地只读项目代码适配体检（零写盘、不依赖 CLI/登录）：在开发期诊断入口、缺失/根绝对路径资源、外链、体积、平台专项规则及资源裁剪建议，支持 `--prompt` 输出可直接交给 AI 执行的修复清单 |
| `setup [--platforms a,b \| --preset name] [--yes] [--json]` | **一键自动补装**缺失的官方 CLI（抖音小站、抖音兴趣卡、Bilibili Toy、TapTap CLI、小红书 `redapp` + 配套 Skill）；不带 `--yes` 只打印安装计划，加 `--yes` 自动安装并复检，并执行 TapTap CLI 的 `taptap-cli update --force` 同步官方 Agent Skills |
| `login [--platforms a,b \| --preset name] [--dry-run] [--json]` | **统一登录引导**：跳过已登录平台，按顺序为未登录平台拉起官方授权链接或登录命令（TapTap 使用 `auth login --no-wait --json` 返回授权链接与续登命令） |
| `scan <rootDir> [--depth 2] [--json]` | 递归扫描多项目父目录（如存放多个小游戏的文件夹），自动列出全部可发布子工程及兼容平台数 |
| `inspect <projectDir> [--json]` | 自动探测游戏工程类型（含 OpenGame `DESIGN.md`/`game.json`/`cover.webp`）、入口文件、包体大小、外链风险和兼容平台 |
| `plan <projectDir> (--platforms \| --preset) [--out dir] [--json]` | 只读预览发布计划 |
| `pack <projectDir> (--platforms \| --preset) [--out dir] [--open] [--json]` | 批量打包合规 ZIP + 交接包 + 生成可视化 `launchpad.html` 一键发布台 |
| `run <projectDir> (--platforms \| --preset) [--out dir] [--execute] [--confirm-submit] [--xhs-preview-confirmed] [--open] [--json]` | 统一发布入口（默认规划打包；`--execute` 上传草稿/预览与生成小红书真机预览二维码；`--confirm-submit` 正式提审/上线，小红书须真机扫码确认通过后追加 `--xhs-preview-confirmed`），自动写入 `publish-history.json` 台账 |
| `status <outDirOrProjectDir> [--live] [--json]` | 查看跨平台发布台账与最近一次产物/预览链接；加 `--live` 同步拉取各 CLI 实时登录状态 |
| `open <outDir>` | 在系统默认浏览器打开 `<outDir>/launchpad.html` 一键发布台 |
| `create-taptap-draft <projectDir> --dev-id <id> [--idempotency-key <key>] [--yes] [--json]` | 调用 `taptap-cli app create --data @file.json --idempotency-key <key>` 干跑或正式创建 TapTap 游戏草稿拿到新 `appId` |
| `xhs <audit\|whoami\|login\|config\|list\|status\|edit\|dev\|install-skills> [args...] [--json]` | **小红书小工具 Agent 管理与本地模拟器**：CSP 审计打包、登录、查配置/列表/审核状态与历史、局部编辑基础信息、启动 `redapp dev` 本地模拟器 |

---

## 开箱“一键发布”标准流程

当用户说“一键发布这个小游戏”或“帮我选几个平台发出去”时，按以下 5 步一气呵成推进，不要把配置负担推给用户：

### 第 1 步：零配置探测工程 + 诊断本机环境

立刻执行两条只读命令（若用户没给目录，默认当前工作区目录）：

```bash
node <skill-dir>/scripts/publish.mjs inspect "<projectDir>" --json
node <skill-dir>/scripts/publish.mjs doctor --json
```

如果工程目录下没有 `publish.config.json`，**不要停下来让用户手写 JSON**：`inspect` 会自动读取 OpenGame 的 `game.json` / `DESIGN.md` 或 HTML `<title>` 推导 `inferredTitle` / `inferredSummary`（并在检测到 `cover.webp` 时给出转 PNG 提示），在第 3 步统一确认即可。

### 第 2 步：确定目标平台（一键预设 / 按需多选）+ 自动补装缺失 CLI

1. 若用户说了“全部发布”→ 用 `--preset all`；说了“OpenGame 组合发布”→ 用 `--preset opengame-combo`；说了“独立 Web 出海”→ 用 `--preset indie-web`；说了“国内 H5 全发”→ 用 `--preset cn-h5`；说了“出海”→ 用 `--preset global`；点了具体平台名→ 映射到 `--platforms`。
2. 若用户未指定平台，列出与当前工程兼容的平台和推荐预设（详见 [references/platform-matrix.md](./references/platform-matrix.md)），让用户一次勾选确认。
3. 如果所选平台中存在 `status: "needs_cli"` 且 `autoInstallSupported: true` 的官方 CLI（如 `toy`、`taptap-cli`、`douyin-interact-bridge-cli`、`interest-card-cli`、`redapp`）：
   - 先用 `setup --platforms <ids> --json` 展示将执行的官方安装命令；
   - 征得用户一句同意后，立刻执行 `setup --platforms <ids> --yes --json` **自动装齐所有官方 CLI**，并提示用户完成对应平台的浏览器/扫码登录授权（如 `toy login`、`taptap-cli auth login --no-wait --json`、`douyin-interact-bridge-cli login --json`、`redapp login --agent`）；TapTap 与小红书的 `setup --yes` 还会同步各自官方 Agent Skills。

### 第 3 步：特殊平台深度适配委托

- 选了 `douyin-xiaozhan` 且当前工程不是标准抖音产物（`detectedKind !== "douyin-xiaozhan-standard"`）：先按随 CLI 自动安装的 `douyin-interact-bridge-skill` 完成 Feed/详情拆页与双 DPR 无头自检。
- 选了 `douyin-interest-card` 且工程根没有 `.dycard/project.json`：按随 CLI 自动安装的 `douyin-interest-card-cli` 走沙箱工程创建/拉取与审核流程，不要用普通 H5 ZIP 强塞。
- 选了 `taptap-maker` / `taptap-play`：先读取 `taptap-cli` 内置的官方 Agent Skills（`taptap-cli skills list` / `taptap-cli skills read <skill>`，或本机已通过 `taptap-cli update --force` 同步的 `~/.agents/skills/taptap-*`）；需要改资料、上传素材、补资质等复杂操作时按官方 `taptap-app-edit`、`taptap-materials`、`taptap-qualification` 等技能执行。上传与提审统一使用 canonical 命令：`upload-h5-package` / `upload-mini-app-package`（仅产物）→ `package-management +create-mini-app-version` → `app prepare-review-snapshot` → `app precheck-review`（有 blockers 不提交）→ `app submit-review`。
- 选了 `xiaohongshu-widget`：编排器会自动按 `minitool-zip-builder` 规范将 `index.html` 中的内联经典 `<script>` 外置为独立 `.js` 以满足容器 CSP、扫描受限 Web API 与小红书 SDK 调用（赞赏/AI 对话/排行榜）；正式送审前须核对 14 字内 `appName`/`slogan`、1:1 图标（≤5 MiB）、3:4 封面（≤10 MiB）与单选类目，且**必须先扫码真机预览通过**才能执行 `submit`。

### 第 4 步：执行一键打包、CLI 预览上传，以及单次总确认后正式提审

1. **先打通本地打包与草稿/预览上传（不正式送审）**：
   ```bash
   node <skill-dir>/scripts/publish.mjs run "<projectDir>" --platforms "<ids>" --out "<outDir>" --execute --json
   ```
   这一步会同步完成：
   - 233 乐园按核对清单交接官方 233 CLI。完成兼容性复核和用户确认后保存作品，提审单独确认。
   - 所有 Tier B / Tier C 平台的合规 ZIP 打包、清单生成和可视化 `<outDir>/launchpad.html` 一键发布台；
   - 所有已登录 Tier A 平台的预览/草稿上传（Bilibili Toy 生成预览链接、TapTap 上传包体、抖音小站上传草稿、抖音兴趣卡跑 `publish check`、小红书小工具通过 `redapp upload` + `preview --qr-out` 生成真机预览二维码并输出分级提醒、Roblox 上传 `Saved` 版本；`itch-io` 的 `butler push` 会直接更新线上频道，默认先停在 `ready` 等确认）。
2. **仅需一次总确认，即可正式送审全部 CLI 平台**：
   把本次将正式提交的平台名单、作品标题、简介、版本号和封面路径集中展示给用户确认（若包含小红书小工具，须同时把预览二维码与付费/高级能力分级提醒发给用户，收到用户明确“预览通过”反馈后追加 `--xhs-preview-confirmed`）；用户确认后执行：
   ```bash
   node <skill-dir>/scripts/publish.mjs run "<projectDir>" --platforms "<ids>" --out "<outDir>" --execute --confirm-submit --xhs-preview-confirmed --json
   ```

### 第 5 步：无 CLI 网页平台的最后一公里收口（浏览器辅助 / Launchpad）

对于没有公开上传 CLI 的网页平台（YouTube Playables、Google Playground、CrazyGames、微信小游戏、Telegram Mini App、腾讯游点灵、网易星匣、Unity Spark，以及未填 AppID 的 TapTap / 未填 target 的 itch.io / 未装 `redapp` 时的小红书降级包）：
1. **如果当前 Agent 具备浏览器操作能力（Browser 工具）且用户希望代填**：
   - 打开该平台 `portalUrl`，若未登录则请用户在浏览器里自行完成账号登录（绝不索要密码、绝不绕过验证码）；
   - 登录后自动填入标题、简介，上传 `<outDir>/<platformId>/` 里已打好的标准 ZIP 与封面图；
   - 在最终「发布 / 提交审核」按钮前暂停，交由用户确认后点击提交。
2. **如果当前 Agent 无浏览器工具，或用户选择自己点**：
   - 执行 `node <skill-dir>/scripts/publish.mjs open "<outDir>"` 打开本地 **`launchpad.html` 一键发布台**，每个平台自带“打开官方后台”直达按钮与“一键复制 ZIP 路径 / 标题 / 简介”按钮。

最后读取 `<outDir>/publish-report.json`，按平台逐条汇报真实结果（已提审、已上传草稿、已打包待网页点提交、缺登录/环境变量、不兼容及具体原因），绝不把打包成功写成已上线。

---

## 按需查阅的参考手册

- [references/platform-matrix.md](./references/platform-matrix.md)：18 平台分级矩阵与 9 组一键预设。
- [references/opengame-integration.md](./references/opengame-integration.md)：配合 OpenGame（3 分钟造 3D/H5 游戏 + 一键多端发布）端到端实战手册。
- [references/cli-adapters.md](./references/cli-adapters.md)：Tier A 官方 CLI/API（含 `butler`、`redapp`）实测参数与授权细节。
- [references/package-and-handoff.md](./references/package-and-handoff.md)：Tier B 打包体检项与 Tier C 工作台交接规范。
- [references/troubleshooting.md](./references/troubleshooting.md)：Windows BOM、`taptap-cli` 相对路径与 `@file.json`、`toy` 1MB 限制、抖音小站退出码等实战排障速查表。

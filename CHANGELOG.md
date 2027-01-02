# 更新日志与更名记录 (Changelog & Migration History)

> **重要说明**：本项目自 **v2.2.0** 起正式更名为 **`easygame`**（仓库地址：`https://github.com/paipiange2/easygame`，在线站：`https://paipiange2.github.io/easygame/`）。
> **`easygame` 为当前唯一持续维护的最新版本**；原项目名 `ai-minigame-publisher`（v1.0.0 ～ v2.1.0）的所有历史 Release、提交记录均完整保留。
>
> **老用户无痛升级说明**：
> 1. 之前装在 `~/.agents/skills/ai-minigame-publisher` 的旧版依然可继续本地运行；
> 2. 重新运行新版（或旧链接自动跳转后的）`install.ps1` / `install.sh` 时，脚本会自动安装 `easygame` 并清理旧目录 `ai-minigame-publisher`，避免双份冲突；
> 3. 启动 `easygame` 本地工作台时，会自动检测并继承旧目录 `~/.ai-minigame-publisher/` 中已保存的大模型配置与平台 Key/Token 到 `~/.easygame/`，已填凭证不会丢失。

---

## v3.7.0 · `doctor --rollback` SHA-256 校验回滚、多文件受控语义迁移与迁移复验缓存

- **带 SHA-256 校验的一键回滚（`doctor --rollback` + Studio「↩ 回滚修复」）**：扩展 `project-doctor-fix.mjs`，新增 `listDoctorBackups` 与 `rollbackDoctorFixes`；回滚前先逐文件核验 `.easygame-doctor-backup/<id>/backup-manifest.json` 内的 SHA-256 摘要，任一备份文件缺失或被篡改立即中止并保持原工程不动；支持精确恢复原文件并清理修复时新建的 `publish.config.json`。接入 CLI `publish.mjs doctor --project <dir> --backups / --rollback [backupId]` 与 Studio `GET /api/doctor/backups`、`POST /api/doctor/rollback` 及第 2 步「↩ 回滚修复」按钮。
- **扩展确定性 P0/工程修复覆盖**：`doctor --fix` 新增两项 100% 确定性安全修复——将空操作 `href="javascript:void(0)"` / `href="javascript:;"` 替换为 `href="#"`（消除 `XHS_JAVASCRIPT_URI` 阻断），以及为未配置 `entryDir` 的 `dist/index.html` 工程自动写入 `publish.config.json` 的 `"entryDir": "dist"`（消除 `ENTRY_SUBDIR_UNCONFIGURED` 并支持一键回滚删除）。
- **可控多文件语义迁移、授权范围闭包与验证缓存（§8.3）**：
  - 面向微信小游戏 / 抖音小站启用 `aiMode=migrate` 时，`sourceScope` 预先遍历入口脚本的本地相对 ESM 导入（上限 6 文件 / 24 KiB，复用敏感字段与黑名单过滤），在授权确认前完整披露将发送的全部文件；运行时 `collectSafeMigrationSources` 默认严格只读已授权列表，杜绝隐式读取未披露文件（普通 H5 目标继续保持最小单入口范围）。
  - 新增已验证迁移缓存（`store()/cache/migrate/`）：相同输入命中缓存时零模型调用，但**始终**重新执行静态安全扫描与完整微信无 DOM VM / 抖音官方 CLI 确定性校验。
  - 加固 `validateMigratedModuleCode` 静态拦截，追加阻断 `globalThis.document`、`window.location/open/top/parent`、`innerHTML/outerHTML/insertAdjacentHTML`、动态 `import()`、`importScripts`、`new Worker` 与 `WebAssembly`。
  - 更新 Studio「多平台适配 · 11 端验收」面板文案与 `AI 语义迁移就绪` 状态提示，并同步将 `doctor --fix` 干跑与新控件纳入 `scripts/check-install.mjs` 独立安装验收。
- **安全适配存储垃圾回收（§9.3，`adapt.mjs gc` + Studio `POST /api/adapt/gc`）**：新增 `adapt/gc.mjs`（`pruneAdaptStore`），默认只读干跑估算可回收空间；严格钉住运行中/排队任务、发布提交台账（`submissions/`）、每项目最近保留的冻结版本及其关联任务/快照与防重放目录，安全回收孤儿暂存、过期未引用任务/快照与可选缓存，保证保留的冻结版本在回收后依然通过 `verifyRelease`。

## v3.6.0 · Git 安全导入、doctor --fix 自动修复与可控语义迁移 aiMode=migrate

- **Git 仓库安全浅克隆导入（CLI + Studio）**：新增 `publish.mjs import-git <https://...>` 与 Studio 第 1 步「🔗 导入 Git」（`POST /api/projects/import-git`）；强制 `https://` 且禁内嵌凭证与参数注入，克隆时禁用 `core.hooksPath`、符号链接与子模块递归，克隆后立即移除 `.git` 元数据，支持 `--branch` / `--subdir` 并执行自动体积上限校验、工程识别与只读体检。
- **确定性备份保护修复（`doctor --fix` + Studio「🛠 一键修 P0」）**：新增 `project-doctor-fix.mjs`、`publish.mjs doctor --project <dir> --fix [--apply]` 与 `POST /api/doctor/fix`。默认干跑预览精确 diff，确认写入前自动备份原文件与 SHA-256 清单至 `.easygame-doctor-backup/`（已加入 `DEFAULT_EXCLUDES` 永不混入发布包），支持无损修复 HTML/CSS 根绝对路径、本地路径大小写不匹配、自定义 CSP `<meta>`、自引用 `<base href>` 与抖音横屏 Feed 主按钮冲突。
- **可控 Canvas 2D 语义迁移（`aiMode=migrate`）**：新增 `adapt/migrate-canvas2d.mjs`，在用户显式开启 `--ai migrate --allow-source` 且仅因单文件未拆离 DOM+Canvas 逻辑被微信/抖音阻断时，于受控预算和敏感字段过滤下将原玩法提取为无浏览器 DOM 依赖的 `createGame(host)` 模块；严禁修改原工程源码，静态拦截残留 DOM/`eval`/`fetch` 并支持带报错反馈的有限次重试，生成物必须通过真实微信 VM 运行时模拟或抖音官方 CLI 双 DPR 验收才可封存，冻结复验零模型调用。

## v3.5.0 · 小红书严格 CSP 迁移、安全 ZIP 导入与 11 端 V3 适配

- **安全 ZIP 工程导入（CLI + Studio）**：新增 `publish.mjs import <game.zip>` 与 Studio 第 1 步「📦 导入 ZIP」按钮（`POST /api/projects/import-zip`），解压前预扫 Central Directory 拦截 ZIP Slip、符号链接、超限文件数与体积炸弹（50 MiB 归档 / 100 MiB 解压 / 5,000 文件上限），自动剥离多余嵌套壳目录，导入后立即执行工程识别与只读代码适配体检。
- **小红书小工具无网严格 CSP 迁移（`xiaohongshu-widget`）**：支持静态多文件相对 ESM 自动打包为经典 IIFE 脚本、内联 `<script>` 与 HTML 行内事件（`onclick=` 等）自动外置、构建元数据清理与根绝对路径修复，并在无网严格 `script-src 'self'` CSP 响应头下通过真实 Chromium 交互回放与冻结复验（`examples/slime-swell-zh` 直接由 `blocked` 翻绿为 `pass`）。
- **TapTap Maker 与 Google Playground 独立 V3 适配（§7.4）**：`taptap-maker` 独立构建与复验（`archiveRoot: "."`，不继承 `taptap-play` 产物与结论）；`google-playground` 接入无网沙箱 `<iframe>` 离线容器回放与冻结复验；V3 目标扩展至 11 个（默认六端 H5 列表保持不变）。
- **平台专项深度诊断、AI 修复清单与 Studio 第 2 步实时代码体检面板**：合入 PR #13（感谢 @lai-bluejay），新增抖音/小红书/YouTube 深度专项规则、可裁剪资源去重估算、`doctor --project --prompt` AI 修复清单导出及 Studio 第 2 步实时代码体检卡片，并加固配置媒体路径目录边界校验。
- **CI 稳定性加固**：为 `validate.mjs` 瞬时无头 Chromium 截图协议错误增加有限重试，并为浏览器测试配置 `--test-concurrency=2` 与无浏览器环境守卫。

## v3.4.0 · 抖音/微信小游戏 Canvas 2D 专用迁移与只读代码体检

- **微信小游戏 Canvas 2D 专用迁移（`wechat-minigame`）**：按需启用（保留默认六端 H5 矩阵不变），支持标准微信小游戏直通、`examples/demo-h5` 规则直迁与多文件 `createGame(host)` 模块迁移（自动转换 ESM → CommonJS 并保留本地资源）；生成 `game.js`、`game.json`、`project.config.json`、`wx-host.js` 与 `shared/game-core.js`，将 DOM HUD 与重开按钮迁入 Canvas 绘制和命中测试；内置残留浏览器 DOM/Web API 扫描、4 MiB 主包 / 20 MiB 总包与 `subpackages` 分包门禁、隔离 Node VM `wx` 运行时模拟（验证首屏、点击、拖拽、倒计时结算、前后台 `onHide`/`onShow`、画布重开与跨重启 `wx.setStorageSync` 存档）及可选微信开发者工具 CLI 校验；DevTools 与真机结论诚实分列展示。
- **抖音小站 Canvas 2D 专用迁移（`douyin-xiaozhan`）**：基于官方 `douyin-interact-bridge-cli` 模板拆分为 `scenes/feed.js` 与 `scenes/detail.js`，内置 `host.storage` 云存档桥接与横屏 Feed 平台主按钮硬规，接入官方 `check`、`pack`、双 DPR `preview` 与详情冷启动自检，分离 `upload` 草稿上传与 `publish` 网页投稿（`awaiting_user`）。
- **只读项目代码级适配体检（`doctor --project` + Studio 面板）**：合入零依赖静态兼容性诊断引擎（感谢 @lai-bluejay，PR #12），并在 Studio「发布素材中心」新增 `GET /api/doctor/project` 与「代码适配体检」按钮，输出 `file:line` 精确定位、平台就绪度分级与修复建议，严格只读不修改原工程。
- **多槽存档与异步修复加固**：新增单档导入多槽（`previewImport`）、异步数组返回修复及宿主信号冲突识别（`AMBIGUOUS_HOST`）。

## v3.3.0 · 素材与体检

- 新增 [素材与体检](.agents/skills/easygame/references/studio-v33.md)，按工程类型、资源、工具及平台配置检查 18 个入口，给出修复建议和优先平台。
- 新增五种配图、试玩截图、MP4、GIF 和六语文案。默认本地处理，可分别启用 AI 文案与生图。
- 支持下载独立素材包，编辑并确认应用到发布配置。写入前检查工程变化并备份。
- `adapt.seed` 回放无重载步骤时，最终存档快照读取失败会以 `STORAGE_SNAPSHOT_FAILED` 阻止封存；已有交互错误保持为主错误。

## v3.2.0 · 发布任务中心

- 后台打包、上传和冻结版本提交，逐平台进度、版本记录和仅重试明确失败项。中断或回执不明需人工核对。
- 普通发布确认绑定工程、配置与素材摘要。小红书真机预览必须逐包确认，移除永久 `previewConfirmed` 配置。
- 统计已上线、已提交、已上传、待操作、失败和待核对。新增 `version`、`doctor --environment` 和适配依赖修复入口。
- [使用说明](.agents/skills/easygame/references/studio-v32.md)。六端适配的本地验收不等同于平台审核。

## v2.2.0 (`easygame`)
- **正式更名为 `easygame`**：统一 GitHub 仓库地址、在线站路径、Skill 标识名（`~/.agents/skills/easygame`）与 Release 安装包（`easygame-skill.zip`）。
- **无痛迁移机制**：安装脚本自动清理旧版 `ai-minigame-publisher` 目录；工作台自动继承 `~/.ai-minigame-publisher/` 中的本地凭证与 AI 配置至 `~/.easygame/`。
- **版本记录与更名提示**：新增 `CHANGELOG.md`，并在中英文 README 与在线站首页显著标注 `easygame` 为最新版本及历史变更脉络。

## v2.1.0 (原 `ai-minigame-publisher`)
- **小白可视化零门槛升级**：新增单平台扫码/网页授权轮询弹窗、可视化平台 Key/Token 本机凭证库（Roblox / itch.io / Meta / TapTap）、TapTap 开发者 ID 一键自动读取。
- **可视化 AI 配置独立大页**：内置 7 家主流大模型服务商卡片一键选 + 实测连通性按钮（`POST /api/llm/test`）。
- **双击启动器**：新增 Windows `start-studio.bat` 与 macOS `start-studio.command`，并支持在界面内切换任意本地小游戏文件夹。

## v2.0.0 (原 `ai-minigame-publisher`)
- **本地可视化工作台（`publish.mjs studio`）**：内置 36 个实测核验的 OpenGame 精选模板 + 动态拉取全部 400+ OpenGame 模板目录，按需只下载选中的单个游戏。
- **零模型改皮 + 可选大模型二创**：不配任何 API Key 即可改标题/简介/配色/封面（内置浏览器端 `cover.webp` → `cover.png` 无损转换与原版备份还原）；可选配任意 OpenAI 兼容接口一句话改游戏。
- **多选 / 预设 / 一键全选发布**：统一集成 17 个平台的勾选、全选、打包预览与二次确认正式提交。

## v1.3.0 (原 `ai-minigame-publisher`)
- **OpenGame 原生自动识别**：`inspect` 自动识别 `DESIGN.md`、`game.json`、`cover.webp`、`sdk.js`，自动推导标题简介并提示封面格式兼容。
- **平台矩阵从 13 扩展到 17 个**：新增 `itch-io`（官方 `butler` CLI + ZIP 回退）、`crazygames`、`wechat-minigame`、`telegram-miniapp`，新增 `opengame-combo` 与 `indie-web` 预设。

## v1.2.0 (原 `ai-minigame-publisher`)
- **在线交互站新增本地拖拽体检**：纯浏览器端本地分析小游戏目录并自动匹配兼容平台，上线内置示例小游戏试玩页（`/demo/`）。
- **自动 Release 流水线与增强编排**：新增 `login`、`status`、`scan`、`create-taptap-draft` 子命令与跨平台 CI 自动化测试。

## v1.0.0 ～ v1.1.0 (原 `ai-minigame-publisher`)
- 开源首个 13 平台零依赖 AI 小游戏多平台一键发布 Skill，支持官方 CLI 自动补装、二次确认提审门禁、离线 `launchpad.html` 一键发布台与双语文档。

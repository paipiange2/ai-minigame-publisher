# EasyGame V3 开发与验收记录

依据 [技术方案 §14](easygame-v3-technical-design.md)。工作目录为仓库根目录，构建前设置 `EASYGAME_ADAPT_HOME` 到仓库 `runs/adapt` 的绝对路径，避免系统盘空间不足。不要把构建缓存放在游戏目录内。

## 2027-01-02 · v3.7.0 `doctor --rollback` SHA-256 校验回滚、多文件受控语义迁移与迁移复验缓存

- **带 SHA-256 校验的一键回滚（`doctor --rollback`）与新增确定性修复**：扩展 [project-doctor-fix.mjs](../.agents/skills/easygame/scripts/project-doctor-fix.mjs)，新增 `listDoctorBackups` 与 `rollbackDoctorFixes`——回滚前先逐项校验 `.easygame-doctor-backup/<id>/backup-manifest.json` 内的 SHA-256 摘要，任一备份文件缺失或被篡改即中止且不触碰项目文件；支持恢复原文件并自动删除修复阶段新建的 `publish.config.json`。新增两项确定性安全修复：空操作 `href="javascript:void(0)"` / `href="javascript:;"` 替换为 `href="#"`（消除 `XHS_JAVASCRIPT_URI`），以及为未配置 `entryDir` 的 `dist/index.html` 工程自动写入 `"entryDir": "dist"`（消除 `ENTRY_SUBDIR_UNCONFIGURED` 并支持精确回滚删除）。接入 CLI `publish.mjs doctor --project <dir> --backups / --rollback [backupId]`、Studio `GET /api/doctor/backups`、`POST /api/doctor/rollback` 及第 2 步「↩ 回滚修复」按钮。
- **可控多文件语义迁移、授权闭包不变量与已验证迁移缓存（§8.3）**：
  - 在 [model.mjs](../.agents/skills/easygame/scripts/adapt/model.mjs) 扩展 `sourceScope(src, includeImports)`，仅当 `aiMode === "migrate"` 且目标包含微信小游戏或抖音小站时，于计划/授权阶段预先遍历入口脚本的本地相对 ESM 导入（上限 6 文件 / 24 KiB，复用敏感字段与黑名单过滤），向用户完整披露全部可发送文件（普通 H5 目标继续保持最小单入口范围）。运行时 [migrate-canvas2d.mjs](../.agents/skills/easygame/scripts/adapt/migrate-canvas2d.mjs) 默认严格只读已授权 `ai.files`，杜绝隐式读取未披露文件。
  - 新增已验证迁移缓存（`store()/cache/migrate/`）：相同源摘要命中缓存时零模型调用，但仍强制重新执行静态安全校验与完整微信无 DOM VM / 抖音官方 CLI 确定性校验。
  - 加固 `validateMigratedModuleCode` 静态拦截，追加阻断 `globalThis.document`、`window.location/open/top/parent`、`innerHTML/outerHTML/insertAdjacentHTML`、动态 `import()`、`importScripts`、`new Worker` 与 `WebAssembly`。
  - 同步更新 [studio-ui.html](../.agents/skills/easygame/resources/studio-ui.html)「多平台适配 · 11 端验收」标题与 `AI 语义迁移就绪` 状态展示，并在 [check-install.mjs](../scripts/check-install.mjs) 追加 v3.5–v3.7 新控件及 `doctor --project game --fix` 干跑验收。
- **安全适配存储垃圾回收（§9.3，`adapt.mjs gc`）**：新增 [gc.mjs](../.agents/skills/easygame/scripts/adapt/gc.mjs)（`pruneAdaptStore`）并接入 CLI `adapt.mjs gc` 与 Studio `POST /api/adapt/gc`。默认干跑估算可回收字节；严格钉住运行中任务、发布提交台账（`submissions/`）、每项目保留的冻结版本及其关联任务/快照与防重放记录，安全清理孤儿暂存目录、过期未引用任务/快照、孤儿复验记录与可选缓存；保留版本在 GC 后依然通过冻结 `verifyRelease`。
- **双系统验收**：扩充 [tests/doctor-fix.test.mjs](../tests/doctor-fix.test.mjs)（3/3，覆盖回滚、SHA-256 篡改中止、`dist/index.html` 新建与回滚删除、CLI 与 Studio 端到端）、[tests/adapt-migrate-canvas2d.test.mjs](../tests/adapt-migrate-canvas2d.test.mjs)（4/4，覆盖加固安全扫描、授权闭包不变量、微信 VM 迁移重试与缓存 0 调用复验、抖音小站多文件 mock CLI 迁移与冻结零 AI 复验）并新增 [tests/adapt-gc.test.mjs](../tests/adapt-gc.test.mjs)（2/2，接入 CI）。版本与文档同步至 `v3.7.0`。Windows 11（Node v24.22.2，真实 Chromium）与 Ubuntu 24.04 WSL（`nobody`，Node v22.14.0）双系统全量回归各 **288/288**（0 失败、0 跳过），双系统独立安装 `node scripts/check-install.mjs`（校验 `v3.7.0`）全部退出码 0（`WIN_V37_FINAL_EXITS=0,0`、`WSL_V37_FINAL_EXITS=0,0`）。
- **边界说明**：本轮 `aiMode=migrate` 验收均基于本地 mock OpenAI 服务、微信无 DOM VM 沙箱与 mock 抖音 CLI，未调用真实云端付费大模型、未接入微信开发者工具真机编译，亦未执行平台线上提审（相关目标保持 `outcome: "candidate"` 与 `deviceValidation: "not_verified"`）。

## 2027-01-02 · v3.6.0 安全 Git 导入、带备份 `doctor --fix` 一键修 P0 与受控语义迁移 `aiMode=migrate`

- **安全 Git 仓库导入**：扩展 [import-project.mjs](../.agents/skills/easygame/scripts/import-project.mjs)，新增 `validateGitRepoUrl`（默认仅允许 `https://`，拒绝内嵌凭证、查询串、锚点与参数注入，本地 `file://` 仅作为隔离测试显式 opt-in）、`validateGitRef` 与 `importGitRepo`（浅克隆禁用 `core.hooksPath`、`core.symlinks=false`、`submodule.recurse=false`、`GIT_TERMINAL_PROMPT=0`，导入后立即剥离 `.git`，支持 `subdir` 子目录提取、自动去壳、文件数与体积上限拦截及 `inspectProject` + 只读 `diagnoseProject`）；接入 CLI `publish.mjs import-git <https://...>`、Studio `POST /api/projects/import-git` 与第 1 步「🔗 导入 Git」按钮。
- **确定性带备份 `doctor --fix`（一键修 P0）**：新增 [project-doctor-fix.mjs](../.agents/skills/easygame/scripts/project-doctor-fix.mjs)，`planDoctorFixes` 严格只读预检（默认 dry-run），`applyDoctorFixes` 在应用修复前先将目标文件原文与 SHA-256 `backup-manifest.json` 写入 `.easygame-doctor-backup/<timestamp>/`（同步在 [publish.mjs](../.agents/skills/easygame/scripts/publish.mjs) 的 `DEFAULT_EXCLUDES` 中排除该目录，防止污染体检或打包）。确定性覆盖 5 类高置信度 P0 规则：HTML/CSS 根绝对路径（`RESOURCE_ROOT_ABSOLUTE`）、缺失资源大小写不一致（`MISSING_RESOURCE`）、小红书自定义 CSP `<meta>`（`XHS_CUSTOM_CSP_META`）、自指 `<base href>`（`XHS_BASE_HREF_FORBIDDEN`）与抖音横屏 Feed 主按钮冲突（`DOUYIN_LANDSCAPE_FEED_BUTTON_CONFLICT`）；接入 CLI `publish.mjs doctor --project <dir> --fix [--apply] [--json]`、Studio `POST /api/doctor/fix` 与第 2 步「🛠 一键修 P0」按钮。
- **受控语义迁移 `aiMode=migrate`（Canvas 2D → `createGame(host)`）**：新增 [migrate-canvas2d.mjs](../.agents/skills/easygame/scripts/adapt/migrate-canvas2d.mjs) 并接入 [pipeline.mjs](../.agents/skills/easygame/scripts/adapt/pipeline.mjs)，面向因 `WECHAT_MANUAL_MIGRATION_REQUIRED` 或 `DOUYIN_MANUAL_MIGRATION_REQUIRED` 被阻断的独立 DOM + Canvas 2D 游戏。复用全局同意/预算/敏感内容脱敏守卫，严格零修改源目录；静态扫描拦截一切 `document`/`window`/`eval`/`fetch`/`localStorage` 残留与语法错误，携带精确错误反馈在预算内有限重试，且产物必须通过确定性微信无 DOM VM 沙箱（或抖音官方 CLI 双 DPR 校验）后才允许封存；冻结包 `verifyRelease` 全程零 AI 调用。
- **版本同步与双系统验收**：版本号统一升级至 `v3.6.0`（[SKILL.md](../.agents/skills/easygame/SKILL.md)、[publish-health.mjs](../.agents/skills/easygame/scripts/publish-health.mjs)、[CHANGELOG.md](../CHANGELOG.md)、[README.md](../README.md)、[README.en.md](../README.en.md)、[docs/index.html](../docs/index.html)、[adapt-v3.md](../.agents/skills/easygame/references/adapt-v3.md)、[easygame-v3-technical-design.md](easygame-v3-technical-design.md)）。扩充 [tests/import-project.test.mjs](../tests/import-project.test.mjs)（6/6），新增 [tests/doctor-fix.test.mjs](../tests/doctor-fix.test.mjs)（2/2）与 [tests/adapt-migrate-canvas2d.test.mjs](../tests/adapt-migrate-canvas2d.test.mjs)（2/2，mock OpenAI HTTP 服务端验证首轮违规 DOM 拦截、二轮纠偏通过微信 VM 校验、源码零修改及冻结包零 AI 复验）并接入 [.github/workflows/ci.yml](../.github/workflows/ci.yml)。Windows（Node v24.22.2，含真实 Chromium `EASYGAME_REQUIRE_BROWSER=1`）与 Ubuntu 24.04 WSL（`nobody`，Node v22.14.0）双系统全量回归各 **283/283**（0 失败、0 跳过），双系统独立安装 `node scripts/check-install.mjs`（校验 `v3.6.0`）均退出码 0。
- **边界说明**：`aiMode=migrate` 本轮验收基于本地 mock OpenAI 接口与微信无 DOM VM 沙箱，未调用真实云端付费大模型、未连接微信开发者工具真机编译，亦未执行平台官方提审；相关目标仍诚实保持 `outcome: "candidate"` 与 `deviceValidation: "not_verified"`。

## 2027-01-02 · v3.5.0 安全 ZIP 工程导入与 TapTap Maker / Google Playground 独立 V3 适配

- **安全 ZIP 工程导入（§1）**：新增零依赖 [import-project.mjs](../.agents/skills/easygame/scripts/import-project.mjs)，接入 CLI `publish.mjs import <game.zip> [--workspace <dir>] [--name <folder>] [--overwrite] [--json]` 与 Studio 第 1 步「📦 导入 ZIP」入口（`POST /api/projects/import-zip`，仅对该路由放行非简单类型的 `application/zip` 二进制流并兼容 JSON `zipBase64`，保持全局 CSRF 守卫不变）。解压前预扫 Central Directory 拦截 ZIP Slip、Unix 符号链接、文件数超限（5,000）与体积炸弹（50 MiB 归档 / 100 MiB 解压），自动剥离最多 3 层外层壳目录，拒绝未授权覆盖同名工程，导入后立即执行 `inspectProject` 与只读 `diagnoseProject`。
- **§7.4 独立目标扩展（V3 扩展至 11 端，默认六端不变）**：
  - `taptap-maker`：注册为独立 opt-in 目标（`archiveRoot: "."`、`environment: "taptap-maker-browser"`、`independentFromPlay: true`），与 `taptap-play`（`archiveRoot: "game"`）产出独立 ZIP 与校验摘要，绝不继承 Play 端结论；交付目标记录 `upload_mini_app_preview` / `submit_mini_app`。
  - `google-playground`：注册为独立 opt-in 目标，在 [validate.mjs](../.agents/skills/easygame/scripts/adapt/validate.mjs) 无网沙箱 `<iframe>`（`embedded: true`、`sandboxedIframe: true`、`environment: "google-playground-iframe"`）中执行完整交互、双视口与冻结复验。
- **PR #13 合入与安全加固**：已逐行审计并 squash 合入 PR #13（`4bf66cb`，`@lai-bluejay`，补齐平台专项深度诊断、`--prompt` AI 修复清单与 Studio 第 2 步实时代码体检面板），并顺手在 [project-doctor.mjs](../.agents/skills/easygame/scripts/project-doctor.mjs) 新增 `resolveInsideProject` 目录边界校验，防止恶意 `publish.config.json` 配置的 `cover`/`icon` 越界探测宿主机文件。
- **版本同步与双系统验收**：版本号统一升级至 `v3.5.0`（[SKILL.md](../.agents/skills/easygame/SKILL.md)、[publish-health.mjs](../.agents/skills/easygame/scripts/publish-health.mjs)、[CHANGELOG.md](../CHANGELOG.md)、[README.md](../README.md)、[README.en.md](../README.en.md)、[docs/index.html](../docs/index.html)）。新增 [tests/import-project.test.mjs](../tests/import-project.test.mjs)（4/4）与 [tests/adapt-phase2.test.mjs](../tests/adapt-phase2.test.mjs)（4/4，带无浏览器守卫）并接入 CI。合入 PR #13 后的 Windows（Node v24.22.2）与 Ubuntu 24.04 WSL（`nobody`，Node v22.14.0）双系统全量回归各 **277/277**（0 失败、0 跳过），双系统 `check-install.mjs`（校验 `v3.5.0`）全部退出码 0。
- **边界说明**：`taptap-maker` 与 `google-playground` 的真实官方后台上传/审核与真机体验未执行，均诚实记为 `outcome: "candidate"` 与 `deviceValidation: "not_verified"`；原百款矩阵中 300 个待官方验证候选项不变。

## 2027-01-02 · 小红书小工具严格 CSP 离线容器迁移与 Linux CI 截图重试加固

- **Linux CI 截图抖动加固**：针对远端 `adapt-browser (ubuntu-latest)` 在 `BLANK_SCREEN` 中偶发的 `Protocol error (Page.captureScreenshot): Unable to capture screenshot`，在 [validate.mjs](../.agents/skills/easygame/scripts/adapt/validate.mjs) 的 `captureFrame` 现有 5 秒截止循环内增加对瞬时截图协议错误的有限重试（不掩盖任何页面错误），并在 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 为浏览器测试命令加上 `--test-concurrency=2`。
- **小红书小工具 V3 专用迁移与无网严格 CSP 容器复验（`xiaohongshu-widget`）**：新增 [xiaohongshu.mjs](../.agents/skills/easygame/scripts/adapt/xiaohongshu.mjs) 并接入 `plan.mjs`（按需 opt-in，保留默认六端 H5 列表不变）、`pipeline.mjs`、`release.mjs`、`delivery.mjs`、`publish.mjs`（预览模式支持直推冻结 ZIP，正式提审维持真机扫码确认门禁）、`studio-ui.html`、`project-doctor-rules.mjs` 与 CI。
  - **静态改写与打包**：实现静态相对 ESM → 经典 IIFE 打包器（同步加固 [wechat.mjs](../.agents/skills/easygame/scripts/adapt/wechat.mjs) `convertEsmToCommonJs` 支持同分号多导出与混合导入），清理不再引用的裸 ESM 源文件；外置内联经典 `<script>` 与 HTML 行内事件（`onclick=` 等外置为 `addEventListener` 独立脚本）；移除自定义 CSP `<meta>`、过滤 `.map`/`tsconfig.json` 等构建元数据、改写本地根绝对路径；硬阻断 `<iframe>/<object>`、`<base href>`、`javascript:` URI、WASM、`eval/new Function`、外链脚本/样式、动态 `import()` 与超限包体（单文件 10 MiB / 解压 30 MiB / ZIP 10 MiB）。
  - **无网严格 CSP 真实 Chromium 回放**：[validate.mjs](../.agents/skills/easygame/scripts/adapt/validate.mjs) 对 `xiaohongshu-widget` 的 HTML 响应强制注入 `script-src 'self'` 严格 CSP 响应头并监听 `securitypolicyviolation`（触发即以 `XHS_CSP_VIOLATION` 阻断），拦截全部外网与 WebSocket，并通过 `checkBaseline` 核对玩法不退化；本地复验记为 `environment: "xhs-offline-csp"`、`cspEnforced: true`、`outcome: "candidate"`、`deviceValidation: "not_verified"`。
- **双系统验收**：新增 [tests/adapt-xiaohongshu.test.mjs](../tests/adapt-xiaohongshu.test.mjs)（6/6，含严格 CSP 负例验证）与 [scripts/check-xiaohongshu.mjs](../scripts/check-xiaohongshu.mjs)。真实多文件 ESM 模板 `examples/slime-swell-zh` 经迁移后 `project-doctor` 评估由 **`blocked` 翻绿为 `pass`**，并在无网严格 CSP Chromium 中通过完整交互与冻结复验。Windows（Node v24.22.2）与 Ubuntu 24.04 WSL（`nobody`，Node v22.14.0）双系统全量各 **265/265**（0 失败、0 跳过），独立安装与 `node scripts/check-xiaohongshu.mjs --verify` 全过，且两系统产出的 `demo-h5-23s`（`c43af6ceb3daed30`）与 `slime-swell-zh-esm`（`450dd191a2fd4869`）ZIP 摘要逐字节一致。
- **边界说明**：小红书真机预览与官方 `redapp` 提审未执行（保持 `outcome: "candidate"` 与 `deviceValidation: "not_verified"`）。

## 2027-01-02 · v3.4.0 微信小游戏 Canvas 2D 专用迁移与 Studio 只读代码体检

- **Phase 0（Studio 只读代码体检接线与 v3.4.0 版本同步）**：将 PR #12 合入的零依赖静态诊断引擎 `diagnoseProject` 接入 Studio（`GET /api/doctor/project`，严格通过 `resolveProjectByName` 限制在当前工作区目录内，纯只读不修改原工程），在 Studio「发布素材中心」新增「代码适配体检」按钮与 `file:line` 诊断面板；更新 [project-doctor-rules.mjs](../.agents/skills/easygame/scripts/project-doctor-rules.mjs) 中 `DOUYIN_SCENE_SPLIT_MISSING` 与 `WECHAT_RUNTIME_MIGRATION_REQUIRED` 的建议，引导受支持的 Canvas 2D 工程直接使用 `adapt.mjs build --platforms douyin-xiaozhan` / `wechat-minigame`；全仓版本同步升级至 `v3.4.0`（[SKILL.md](../.agents/skills/easygame/SKILL.md)、[publish-health.mjs](../.agents/skills/easygame/scripts/publish-health.mjs)、[CHANGELOG.md](../CHANGELOG.md)、[README.md](../README.md)、[README.en.md](../README.en.md)、[docs/index.html](../docs/index.html)）。
- **Phase 1（微信小游戏 `wechat-minigame` Canvas 2D 专用迁移，§7.3 / V3.3 里程碑）**：新增 [wechat.mjs](../.agents/skills/easygame/scripts/adapt/wechat.mjs) 并接入 `snapshot.mjs`、`plan.mjs`（显式 opt-in，保留默认六端 H5 列表不变）、`pipeline.mjs`、`release.mjs`、`studio-api.mjs`、`delivery.mjs`、`studio-ui.html`、`platforms.json` 与 `.github/workflows/ci.yml`。
  - **宿主歧义与准入**：在 `snapshot.mjs` 区分 `wechat-minigame-standard`、`douyin-xiaozhan-standard` 与同时出现 `wx` 与 `dy/tt` 信号的冲突工程（`AMBIGUOUS_HOST`）；阻断纯 DOM（`WECHAT_CANVAS_REQUIRED`）、WebGL/Three.js（`WECHAT_WEBGL_UNSUPPORTED`）、未拆离 DOM 的 Canvas 工程（`WECHAT_MANUAL_MIGRATION_REQUIRED`）与非法模块路径（`WECHAT_INVALID_GAME_MODULE`）。
  - **工程生成与分包门禁**：支持标准微信工程直通、`examples/demo-h5`（保留 `roundSeconds`、将 DOM HUD 与重开按钮迁入 Canvas 绘制与命中测试）及多文件 `createGame(host)` Canvas 2D 模块（自动转换 ESM → CommonJS 并保留静态资源）；生成 `game.js`、`game.json`、`project.config.json`、`wx-host.js`（映射 `wx.createCanvas`、`wx.onTouch*`、`wx.onShow`/`wx.onHide`、`wx.createInnerAudioContext`、`wx.getStorageSync`/`setStorageSync`）与 `shared/game-core.js`；分别统计主包（4 MiB 上限，`WECHAT_MAIN_OVER_4MB`）与总包（20 MiB 上限，`WECHAT_TOTAL_OVER_20MB`）并支持 `subpackages` 分包声明。
  - **运行时模拟、残留扫描与冻结复验**：内置静态残留浏览器 API 扫描（零容忍 `document.*` / `window.addEventListener` / `localStorage` 等，违者报 `WECHAT_RESIDUAL_DOM`）与无 DOM 隔离 Node VM `wx` 运行时模拟，实测首屏绘制、点击、拖拽、倒计时结算、前后台 `onHide`/`onShow` 暂停恢复、画布重开无重复循环与跨重启 `wx.setStorageSync` 存档；支持可选微信开发者工具 CLI 探测（`EASYGAME_WECHAT_CLI` 或标准安装路径），未安装时诚实记为 `checks.official: "not_run"`，安装并通过时记为 `devtools_cli_passed`，真机结论均单独记为 `deviceValidation: "not_verified"` 且产物保持 `candidate`。
- **双系统验收**：新增覆盖点击、拖拽、计时、存档四类能力的夹具 [tests/fixtures/wechat-canvas2d/](../tests/fixtures/wechat-canvas2d/)、8 例单测 [tests/adapt-wechat.test.mjs](../tests/adapt-wechat.test.mjs)、Studio 接口单测（[tests/project-doctor.test.mjs](../tests/project-doctor.test.mjs) 9/9）与端到端脚本 [scripts/check-wechat.mjs](../scripts/check-wechat.mjs)。Windows（Node v24.22.2）与 Ubuntu 24.04 WSL（非 root `nobody`，Node v22.14.0）全量回归各 **259/259**（0 失败、0 跳过），双系统独立安装 `node scripts/check-install.mjs`（校验 `v3.4.0`）与 `node scripts/check-wechat.mjs --verify` 三组端到端（`demo-h5-23s`、`wechat-canvas2d-benchmark`、`standard-wechat-passthrough`）全部通过。
- **边界说明**：本机未安装微信开发者工具，真实微信开发者工具编译与微信真机验证尚未执行（均诚实标记为 `official: "not_run"`、`deviceValidation: "not_verified"`、`outcome: "candidate"`）；原百款矩阵中 300 个待官方环境验证的候选项不变。

## 2027-01-02 · 抖音小站 Canvas 2D 专用迁移与官方 CLI 双 DPR 验收

- [抖音小站适配器](../.agents/skills/easygame/scripts/adapt/douyin.mjs)将 `douyin-xiaozhan` 接入 V3 计划、构建、封存、复验、Studio 与交付链路（保留默认六端 H5 列表与 Studio 默认勾选不变，按需显式勾选或传 `--platforms douyin-xiaozhan` 启用）。准入阶段阻断纯 DOM、WebGL/Three.js、`<input>/<textarea>` 自由文本输入、缺少 `createGame` 导出的模块与未拆离页面逻辑，并提示 `.webp` 素材转码；支持已有抖音标准产物/双场景工程直检、`examples/demo-h5` 规则直迁与多文件 `createGame(host)` Canvas 2D 模块迁移（夹具见 [douyin-canvas2d](../tests/fixtures/douyin-canvas2d/)）。基于当前官方 `douyin-interact-bridge-cli template --engine canvas` 模板文件生成 `openplay.json`、`main.js`、`shared/game-core.js`、`scenes/feed.js` 与 `scenes/detail.js`，内置 `host.storage` 云存档桥接（纯 JSON 克隆兼容 `douyin-portable-js-v1`，不使用缺失的 `structuredClone`），横屏 Feed 强制 `customDetailEntryButton: false`；`publish.mjs` / `delivery.mjs` 允许已过官方双 DPR 模拟器自检的冻结 ZIP 直传草稿（`uploaded`），打开网页投稿（退出码 7）记为 `awaiting_user` 而非 `submitted`。Studio 界面隐藏无 HTML 入口的 iframe 试玩链并展示官方 CLI 版本、双 DPR 错位与真机状态。详见[接入说明](../.agents/skills/easygame/references/adapt-v3.md)。
- [真实官方 CLI 端到端验收](../runs/douyin-8Ia6Ms/report.json)（Windows 本机 `douyin-interact-bridge-cli 1.3.4`，SDK `3.2.0`，`node scripts/check-douyin.mjs`）：5 组样本（`demo-h5` 改 23 秒竖屏自绘入口、多文件 `createGame`《拾光星海》含 `host.storage` 云存档、`demo-h5` 横屏平台主按钮、官方模板 `standard-project` 原样直通、`demo-h5` 5 秒倒计时结算与画布内重开）全部通过官方 `check`（0 错）、`pack`、双 DPR Feed `preview`（4 组交互样本均 `actions: passed`、`roundTrip: passed`，全部 5 组 `dprLayoutMismatch: false`）、`--scene detail` 独立冷启动与 `verifyRelease` 原包复验；人工复核 Feed/详情/冷启动及 5 秒结算与重开实拍图（`得分 1 · 剩余 0s · 最高 1` → 点击画布内「重新开始」回到 `得分 0 · 剩余 5s · 最高 1`）确认中文字体、安全区居中、状态继承与无黑边铺满。`verify` 复现命令：`node scripts/check-douyin.mjs --verify runs/douyin-8Ia6Ms`。
- 离线单测 [tests/adapt-douyin.test.mjs](../tests/adapt-douyin.test.mjs)（8/8，已接入 CI）覆盖准入阻断、模块导出校验、`.webp` 告警、横屏主按钮硬规、源码只读性、冻结复验不重建、校验/DPR 失败阻断、`publish.mjs` 冻结 ZIP 草稿直传零重打与 `upload` / `awaiting_user` 回执分离。双系统全量回归见本轮日志（[Windows](../runs/eg-douyin-win-2.log) 与 [Ubuntu 24.04 WSL](../runs/eg-douyin-linux-2/suite.log) 各 **240/240**，零跳过；[Windows](../runs/eg-douyin-install-2.log) / [Ubuntu](../runs/eg-douyin-linux-2/install.log) 独立安装通过）。
- 边界说明：本次官方工具证据为本机 `douyin-interact-bridge-cli 1.3.4` 静态/运行时检查与双 DPR Headless 模拟器，所有目标保持 `candidate` 且 `deviceValidation: "not_verified"`；真机体验与网页投稿未执行，原百款矩阵中 300 个待官方验证候选项不变。

## 2027-01-02 · 单档导入多槽与异步数组箭头/await 返回修复

- [多槽接口](../.agents/skills/easygame/scripts/adapt/idb-save-store.mjs) `createIndexedSaveSlot` 新增 `previewImport({ key })` 与 `previewImport({ key, storage })`，支持将同仓库或 `localStorage` 旧版无校验单档导入全新多槽。对源档只读并校验五键；目标槽任一键存在（含清档遗留 `.rev`/`.schema`）即返回 `occupied`。提交前在同一读写事务复核源档与目标槽键，重复提交返回 `false`，事务中止可重试，不删除旧档。详见[接入说明](../.agents/skills/easygame/references/adapt-v3.md)。
- [六端单档导入多槽回放](../runs/recovery-J9K0DV/report.json)每端 16 步，覆盖空档、四种受保护旧档（未来版本、非法数据、已校验档、保留槽键）、预览后源档五键变化、预览后目标五键占用、甲档正常导入、重复提交、重开拒绝重导、乙档从旧备份恢复导入及甲档清档后拒绝重导；Node 独立计算预期字节。[双系统核验](../runs/eg-import-storage-audit.json)主流程 96 步、36 次加载、5,376 条存档断言，YouTube / Telegram SDK 离线另有 32 步、12 次加载、1,792 条断言，两系统各 48 次加载快照逐一匹配，最终态 `甲新建·已占用 / 乙继续36·已占用`。`node scripts/check-save-recovery.mjs --import` 与真实配额导入重试（[6/6](../runs/eg-import-quota.log)）已接入 CI 配置。
- [本轮真实模型回放](../runs/async-ai-n9Nh5Y/report.json)：Qwen2.5-Coder-1.5B-Instruct 15 个注入案例，首轮 9/15，最终 15/15，21 次调用、10,615 tokens。新增 CrazyGames `return await Promise.resolve([...])` 与 Telegram 局部 `const` 异步箭头函数返回 `Promise.resolve([...])` 后接 `this` 丢失。[跨系统审计](../runs/eg-import-cross-audit.json)另计入《珊瑚吞潮》两端和六端存档样本，共核对 23 个目标、323 步主回放、22 次刷新、22 次重开与 128 步离线回放，3 个负例被拦截（合并模型统计 17/17，25 次调用、13,129 tokens）。Ubuntu 首次批量复验中 `fan-out-painter` 在 900ms 窗口内出现一次瞬时超时，单独重验 `async-ai-n9Nh5Y` 全部 15/15 通过（冻结包 SHA-256 一致）。这些是定向样本，不代表通用修复率。
- [Windows](../runs/eg-import-win.log) 与 [Ubuntu 24.04 WSL](../runs/eg-import-linux/suite.log) 全量各 **232/232**，零跳过；[Windows](../runs/eg-import-install.log) / [Ubuntu](../runs/eg-import-linux/install.log) 独立安装通过；Ubuntu 同步复验本轮导入包、15 例 AI 包、双槽包、29 步有序包、IndexedDB 恢复包、《珊瑚吞潮》及六端存档包。[预览安装包](../runs/EasyGame-import-preview.zip) 已逐字节核对全部 52 个文件（含 24 个适配脚本与说明），SHA-256 `ef72523c1976825219aa5500c15b9e9f9651e5fa8936914d4bc632de8908e4da`。[本轮证据包](../runs/EasyGame-import-evidence.zip) 含 15 个 AI 目标和 6 个导入目标，已核对 21 个游戏 ZIP 哈希及双系统回放记录，SHA-256 `19078c285ca73a6c45813f204ac28a4d7054dda51ce475d4d7b0aef98d15e471`。解压后运行 `node scripts/check-save-recovery.mjs --verify <目录>/recovery-J9K0DV` 和 `node scripts/check-async-ai.mjs --verify <目录>/async-ai-n9Nh5Y`。
- 本轮为本地 Chromium 与本机小模型复验，未提交平台审核，百款矩阵中 300 个待官方环境验证的候选项不变。

## 2027-01-02 · 多槽隔离、存档校验与局部数组异步修复

- [多槽接口](../.agents/skills/easygame/scripts/adapt/idb-save-store.mjs) `createIndexedSaveSlot` 将命名空间和槽名分别编码，`海港.bak` 与 `海港` 的备份键不重叠。主档和备份的 SHA-256 摘要绑定主键、版本及数据。发现合法数值发生变化或主档来自另一槽时，仅读取本槽可验证的备份，确认后保留损坏原文。双损坏返回 `blocked`。该校验用于发现意外损坏，不防主动重算；旧版无校验存档仍使用原接口。详见[接入说明](../.agents/skills/easygame/references/adapt-v3.md)。
- [六端双槽回放](../runs/recovery-w8C85Z/report.json)每端 20 步，包含旧版升级、交错写入、48 米变为 99 米、跨槽错写、两次恢复、单槽清除及另一槽双损坏。Node 独立计算预期内容；[双系统核验](../runs/eg-slots-storage-audit.json)主流程 120 步、1,320 条存档断言，SDK 离线另有 40 步、440 条断言。两系统 80 次加载的快照逐一匹配。清除甲档后乙档仍可读取 72 米。`node scripts/check-save-recovery.mjs --slots` 已接入 CI 配置。
- [本轮真实模型回放](../runs/async-ai-h2iQD3/report.json)：Qwen2.5-Coder-1.5B-Instruct 13 个注入案例，首轮 8/13，最终 13/13，18 次调用、9,182 tokens。新增 TapTap `map` 和 YouTube `join` 后接 `this` 丢失。只在局部数组常量紧邻 `return` 且不会逃逸时允许补 `await`。[跨系统审计](../runs/eg-slots-cross-audit.json)另计入历史的《珊瑚吞潮》两端和六端存档样本，共核对 21 个目标、309 步和 121 步离线回放，3 个负例被拦截。这些是定向样本，不代表通用修复率。
- [Windows](../runs/eg-slots-win.log) 与 [Ubuntu 24.04 WSL](../runs/eg-slots-linux/suite.log) 全量各 **224/224**，零跳过；[Windows](../runs/eg-slots-install.log) / [Ubuntu](../runs/eg-slots-linux/install.log) 独立安装通过。[预览安装包](../runs/EasyGame-multislot-preview.zip) 已核对 23 个适配文件，SHA-256 `948e960aed8d8d136472cdf87f7709995d70fb2da7d482252d7223490324abd1`。[本轮证据包](../runs/EasyGame-multislot-evidence.zip) 含 13 个 AI 和 6 个双槽目标，已核对 19 个 ZIP 哈希及双系统回放记录。解压后运行 `node scripts/check-save-recovery.mjs --verify <目录>/recovery-w8C85Z` 和 `node scripts/check-async-ai.mjs --verify <目录>/async-ai-h2iQD3`。
- 本轮为本地 Chromium 复验，未改变百款矩阵中 300 个待官方环境验证的候选项。下一步优先验证单档导入多槽时的中断、重复导入和并发占用。

## 2027-01-02 · 清档防回写、跨版本冲突与存储配额

- [有序存档](../.agents/skills/easygame/scripts/adapt/idb-save-store.mjs)提供 `await session.clear()`。清档时原子复核五键，只删除本档主档、备份、损坏原文；保留递增的 `.rev` 和最后提交的格式版本 `.schema`。清档后须重新 `load()`。休眠标签里的旧请求、已打开的旧版会话及重新进入的低版本客户端均不能覆盖新状态。仅申请序号不提升格式版本。旧格式没有 `.schema` 时仍按原存档读取。保护范围为所有写入方均接入该有序协议的存档，详见[接入指南](../.agents/skills/easygame/references/adapt-v3.md)。
- [六端 29 步](../runs/recovery-Gz31K1/report.json)：从迁移、乱序写回、外部保存、坏档恢复，扩展到本页清档后迟到结果、旧版重新进入、重新开局、第二连接清档及再次关页重开。[跨系统逐步比对](../runs/eg-reset-cross-audit.json)核对相同 ZIP 的 174 步、1,044 条存档断言与 60 次加载快照；YouTube / Telegram SDK 离线另有 58 步、348 条断言和 20 次加载。最终只剩 `voyage.rev="15"`、`voyage.schema="2"`。以上按样本计数，两套系统不重复累加。
- [真实配额测试](../tests/adapt-save-quota.test.mjs)在隔离的 Chromium 页面写满 localStorage，验证归档和主档写入两处失败；另用 CDP 将测试源的 IndexedDB 配额限制在 256 KiB，实际触发迁移、恢复、普通保存事务拒绝，均核对原值及释放空间后同预览或凭据重试成功。未捕获的同步、异步或初始化配额错误报 `BROWSER_QUOTA_EXCEEDED`，保留步骤或 `adapt.seed` 位置，错误消息不含存档键名。验证失败时不调用修复模型、不封存。真实配额测试已加入 CI 配置。
- [专项 17/17](../runs/eg-reset-focus.log)，[Windows](../runs/eg-reset-win.log) 和 [Ubuntu 24.04 WSL](../runs/eg-reset-linux/suite.log) 各 **216/216**，零跳过；[Windows](../runs/eg-reset-install.log) / [Ubuntu](../runs/eg-reset-linux/install.log) 独立安装通过。Ubuntu 也复验了旧 17 步有序包、两套 18 步恢复包、原生 IndexedDB 升级包。均为本地 Chromium 回放，未提交平台审核，百款矩阵的 300 个候选项仍待官方环境验证。
- [预览安装包](../runs/EasyGame-save-reset-preview.zip) 已逐字节核对 23 个适配文件，SHA-256 `5368ee68afc8a476dc48d6535406c450d9604e024e47445cd45772237921793b`。[双系统证据包](../runs/EasyGame-save-reset-evidence.zip) 含六端游戏 ZIP、构建与回放记录、比对结果及测试日志。解压后运行 `node scripts/check-save-recovery.mjs --verify <目录>/recovery-Gz31K1`；重新构建用 `node scripts/check-save-recovery.mjs --ordered`。

## 2027-01-02 · 异步保存顺序、关页回滚与 Promise 数组修复

- [IndexedDB 存档模块](../.agents/skills/easygame/scripts/adapt/idb-save-store.mjs)新增可选 `ordered:true`。`load()` 得到可写会话后，在启动异步任务前先 `await session.beginSave()`；结果返回时 `await ticket.commit(data)`。主档、备份、损坏原文和 `.rev` 在同一事务内核对，旧请求不能覆盖后发请求。序号单独持久化，即使另一标签写回相同字节也能识别。所有写入方需使用同一协议；不会自动接管现有游戏的任意存档代码。见[接入说明](../.agents/skills/easygame/references/adapt-v3.md)。
- [有序保存六端报告](../runs/recovery-0WNZZX/report.json)：`node scripts/check-save-recovery.mjs --ordered`，复验加 `--verify runs/recovery-0WNZZX` 代替 `--ordered`。每端 17 步、85 条存档断言，共 102 步、510 条断言，另测 YouTube 和 Telegram 离线。先从旧版升级至 24 米，先后拒绝两次迟到的 12 米结果，保留 58 米与外部更新的 77 米；在等待时关页后正常继续，主档损坏后恢复 58 米备份并保存损坏原文。CI 已接入。
- [Chromium 专项](../runs/eg-order-focus.log)：在迁移和坏档恢复的两次 `put` 都成功、事务仍有未完成请求时关闭真实标签页。观察页确认三键完整回滚，新标签重新提交成功。另测跨页同值覆盖、拒绝非 JSON 结果、重复提交、序号损坏或耗尽，以及序号写入后事务中止和重试。
- [本轮本机 Qwen2.5-Coder-1.5B-Instruct](../runs/async-ai-NnMnej/report.json)：11 个注入样本首次 7/11、最终 11/11，15 次调用、7,644 tokens。新增 B 站 `map` 和 Telegram `join` 后接 `this` 丢失。只扩大到可定位的 `async` 函数直接 `return Promise.resolve([…])`；检查当前脚本中的遮蔽、改写和别名，模型仅能选 `await` 或跳过。[跨系统审计](../runs/eg-order-cross-audit.json)另计入上轮《珊瑚吞潮》两个目标和六端存档历史样本，合计 19 个目标、295 步、114 步离线、3 个拦截负例。合并模型统计为 13/13，非新增 13 个案例。
- [Windows](../runs/eg-order-win.log) 与 [Ubuntu 24.04 WSL](../runs/eg-order-linux/suite.log) 全量各 203/203，零跳过；[Windows](../runs/eg-order-install.log) / [Ubuntu](../runs/eg-order-linux/install.log) 独立安装通过。Ubuntu 复验本轮冻结包、两套旧版恢复包与《珊瑚吞潮》。[预览安装包](../runs/EasyGame-ordered-preview.zip) 的 23 个适配文件与工作区逐字节一致，SHA-256 `e91d1266b80530a8464e4b33c0a7b912bcd2815757cc4eb7cd573cb8e94fa0bc`。[本轮证据包](../runs/EasyGame-ordered-evidence.zip) 含 11 个 AI 样本和 6 个有序存档目标，已逐一核对游戏 ZIP 哈希。解压后可分别执行 `node scripts/check-async-ai.mjs --verify <目录>/async-ai-NnMnej`、`node scripts/check-save-recovery.mjs --verify <目录>/recovery-0WNZZX`。
- 本轮仅在本地验证，未变更百款矩阵及 300 个待官方验证的候选项。后续优先覆盖主动清档后旧请求复活、存储空间不足和跨版本写入冲突。

## 2027-01-02 · 逐步存档验收、IndexedDB 原子恢复与异步数组修复

- **AI 修复**：针对 `levels.map/join is not a function`，只在错误列、局部绑定、同一作用域的异步数组生产者与使用点均能定位时允许补 `await`。在《珊瑚吞潮》临时副本中，第 4 步刷新后漏等数组，第 7 步重开后丢失 `this`，连续修复后两端各通过 19 步，另测 YouTube SDK 离线。原游戏未改动。[9 个注入案例](../runs/async-ai-UwJbxu/report.json)与[两端游戏回放](../runs/reef-resume-l3QpP1/report.json)使用本地 Qwen2.5-Coder-1.5B-Instruct，首次 6/11，最终 11/11，16 次调用、8,694 tokens；这是已知故障样本，不代表通用修复率。
- **独立核验**：[跨系统审计](../runs/eg-atomic-audit.json)将上述 11 个目标与[六端跨重载存档](../runs/saves-qaKIgN/report.json)匹配，共 17 个目标、281 步、22 次刷新、22 次关页重开，另有 107 步 SDK 离线回放和 3 个被拦截的负例。Windows 运行模型，Ubuntu 对相同冻结包回放。另用模拟模型验证修复后分数正确但进度漏存：仅调用一次，不发送存档值、不缓存补丁、不封存。
- **防止假通过**：[回放配置](../.agents/skills/easygame/references/adapt-v3.md)支持每步 `expectStorage`，由宿主核对指定原文、缺失键、数据库版本和记录的 JSON 值，冻结后复验沿用相同断言。读取超时或循环引用、BigInt、Map、NaN 等无法无损生成证据时按 `STORAGE_SNAPSHOT_FAILED` 拦截；值不符报 `STORAGE_ASSERTION_FAILED` 并定位断言。原有交互错误优先保留。
- **存档恢复**：[IndexedDB 模块](../.agents/skills/easygame/scripts/adapt/idb-save-store.mjs)支持现有独立键仓库中的 JSON 字符串，先预览，再在一个读写事务中核对主档、备份与损坏原文并提交，事务中止可重试；localStorage 仍为尽力回滚。[localStorage](../runs/recovery-1AS8IX/report.json)和 [IndexedDB](../runs/recovery-nnePE1/report.json)各 18 步，[原生数据库升级](../runs/idb-upgrade-qDrBGH/report.json)10 步，覆盖删除旧仓库后回滚、重试升级、并发写入与坏档恢复。三组各 6 端，共 276 个主流程步骤、960 条存档断言，单独计数。
- **复现**：`node scripts/check-save-recovery.mjs`，加 `--indexed` 切换后端；`node scripts/check-save-recovery.mjs --verify runs/recovery-nnePE1` 自动识别已封存的后端。`node scripts/check-idb-upgrade.mjs --verify runs/idb-upgrade-qDrBGH` 需保留 `report.json`、`jobs`、`releases`、`verifications`。CI 已接入新增场景。

- **最终验收**：[Windows](../runs/eg-wire-win.log) 与 [Ubuntu 24.04 WSL](../runs/eg-wire-linux/suite.log) 各 194/194，零跳过；[Windows 独立安装](../runs/eg-wire-install.log)与 [Linux 独立安装](../runs/eg-wire-linux/install.log)均通过。Ubuntu 再次复验三组存档与《珊瑚吞潮》[冻结包](../runs/eg-wire-linux/)。[技能预览包](../runs/EasyGame-save-recovery-preview.zip) SHA-256 `8c492b1443ce24fe597466345384d2c43930eeb112b7f6159da7212df1deca16`，关键模块及说明共 10 个文件与源码逐字节一致。[存档专项证据包](../runs/EasyGame-save-evidence.zip) 已核对 18 份游戏 ZIP 的 SHA-256，解压到独立目录后用上面的 `--verify` 命令指向对应子目录。CI 归档也已补齐复验依赖，未运行远程工作流。
- **范围**：以上均为本地 Chromium 验收，未登录真实平台或提交审核。专项不计入百款 × 六端的分母，原矩阵中 300 个 candidate 仍待官方环境验证。下一批优先覆盖异步写入乱序、跨标签旧请求回写与迁移期间关页中断。

## 2027-01-02 · 封存门禁与 V3.2 / V3.3 双系统复验

- 修补 v3.1 遗留的封存门禁：`adapt.seed` 回放没有 reload/reopen 步骤时，最终快照是存档保留的唯一证据。此前 `finally` 中读取失败只写入 `trace.storageError`、结果仍为 `passed`；现改为成功路径在封存前读取最终快照，失败记录 `storageError` 并抛出 `STORAGE_SNAPSHOT_FAILED`，基线或目标均不封存。交互已失败时保留原错误码（如 `REPLAY_ASSERTION_FAILED`）为 trace 主错误，同时保留 `storageError` 诊断。[repair-report.mjs](../.agents/skills/easygame/scripts/adapt/repair-report.mjs) 词表同步加入该码。
- [tests/adapt-browser.test.mjs](../tests/adapt-browser.test.mjs) 更新两例注入（枚举后删库、版本被替换）：直接回放以 `STORAGE_SNAPSHOT_FAILED` 拒绝，`steps[0]` 交互仍为 passed、`trace.storage` 保持空；`build` 任务 `failed`、无 `releaseId`、目标 `blocked`。新增交互错误优先案例：断言失败叠加最终快照失败，主错误仍为 `REPLAY_ASSERTION_FAILED`。
- Windows 全量 `node --test --test-concurrency=2 tests/*.test.mjs` [175 通过、1 项既有跳过](../runs/v33-gate-win-suite.log)；Ubuntu 24.04 WSL（非 root 用户、Node 22.14.0、同版本 Chromium）同批 [175 通过、1 项既有跳过](../runs/eg-v33-linux/suite.log)，含 ffmpeg 真实编码路径。双系统[独立安装](../runs/v33-gate-install-win.log) / [Linux](../runs/eg-v33-linux/install.log) 均通过。Linux 另外通过 `check-saves` 6/6（3 负例被拦截）、`check-save-races` 3 负例拦截后原包可回放、`check-save-migration` 6 端 + 9 场景 + 2 负例、`check-save-recovery` 6/6、`compat` 22/22 构建启动交互（12 verified、10 待官方）；记录在 [runs/eg-v33-linux](../runs/eg-v33-linux/)。Windows 复核 `check-saves` 6/6、`check-save-races`、`check-save-migration` 6 端 + 9 场景 + 2 负例结果一致（[saves](../runs/v33-win-saves.log)、[races](../runs/v33-win-races.log)、[migration](../runs/v33-win-migration.log)）。
- 本批同时补齐 v3.2 发布任务中心、v3.3 素材与体检的验收说明与在线站介绍（[docs/index.html](index.html)、[CHANGELOG](../CHANGELOG.md)、[README](../README.md) / [README.en](../README.en.md)），版本 `3.3.0` 统一提交。仍为本地浏览器测试，不代表平台审核；百款矩阵 300 个 candidate 仍待官方环境验证。
- 补齐遗留项：技术方案[标题状态](easygame-v3-technical-design.md)改为「部分实现（截至 2027-01，最新发布 v3.3.0）」并单列未实现范围（官方/真机验证、§7.3 两条迁移、§7.4 其余九目标、§14.4 百款验收）；在线站新增 v3.3 素材与体检、v3.2 发布任务中心实拍截图（`studio-5-promo-check.png`、`studio-6-task-center.png`）并刷新版本公告；工作台 `esc()` 不再吞掉 `0`，工程小于 0.01 MiB 显示 `<0.01 MiB`。CI Windows 适配作业安装 FFmpeg，`tests/promo.test.mjs` 缺 FFmpeg 时输出 `t.diagnostic` 而不静默跳过；Windows 本地全量 [175 通过、1 项既有跳过](../runs/v34-win-suite.log)，含真实 MP4/GIF 帧解码。

## 2027-01-01 · IndexedDB 事务回滚与跨标签恢复

- [Windows](../runs/eg-idb-final-win.log) / [Ubuntu](../runs/eg-idb-final-linux/suite.log) 专项各 9/9。真实 Chromium iframe 中 v1→v2 写入成功后删除旧仓库并主动 abort，重开仍为 v1；重试升级、模拟坏档、刷新、从旧仓库恢复、再次重开，六份快照核对版本 `[1,2,2,2,2,2]`、旧数据、损坏原文与新进度。四类延迟拒绝使用录制模拟模型，均只请求一次，未封存失败补丁。
- 快照新增 `indexedDBVersions`，同库各仓库共用只读事务。另在 Windows 注入枚举后删库及版本变化，两例均记录 `storageError`，未回传虚假快照。当时无导航回放的最终快照失败仅记录诊断，已在 [2027-01-02](#2027-01-02--封存门禁与-v32--v33-双系统复验) 阻止封存并覆盖交互错误优先场景，双系统及六端冻结包复验通过。此批未计入百款分母。
- [最新预览包](../runs/EasyGame-V3.1-idb-recovery-preview.zip) SHA-256 `bf89659d5ae9eaddc042dda1820ad743a7f88b73d28d5bd89c4ea724c65c0035`，[独立安装通过](../runs/eg-idb-install.log)。

## 2027-01-01 · 异步并发修复、存档恢复模块与重载身份验证

- [本机 Qwen 实测](../runs/async-ai-uyuL1w/report.json) 7/7，通过 9 次模型调用、4,662 tokens 修复 7 个注入案例。新增内联 `async` 映射、数组中的多路异步调用，以及同一局先 `awaitAll` 后 `bind`。逐步检查错误栈、并发顺序、精确补丁及冻结包。`node scripts/check-async-ai.mjs --verify runs/async-ai-uyuL1w` 可离线复验。与既有 Three.js 两端及存档六端合并的[跨系统审计](../runs/eg-identity-audit.json)共 15 个目标，267 步、26 次刷新、18 次关页重开和 100 步额外 SDK 离线回放；其中 9 个模型修复目标首轮 5 个通过、最终 9 个通过。Linux 仅复验 Windows 冻结包，未重复调用模型。
- 新增 [save-store.mjs](../.agents/skills/easygame/scripts/adapt/save-store.mjs) 和[接入示例](../.agents/skills/easygame/references/adapt-v3.md)。游戏提供版本映射和校验器；先只读预览、确认后提交，保留 `.bak` 和 `.corrupt`，检测过期写入、写入失败与 JSON 损失；双档不可用时不初始化默认进度。12 项单测 + [六端独立回放](../runs/recovery-Rw6rq1/report.json) 每端 18 步、5 次刷新、4 次关页重开，分别验证 v1→v2→v3、坏档恢复、过期预览不能覆盖更新进度、双档损坏拒写，并核对每页结束时的完整存储。命令 `node scripts/check-save-recovery.mjs --verify runs/recovery-Rw6rq1`。[Windows 复验](../runs/recovery-Rw6rq1/recovery-win32-verify_0327af46-022a-460c-b1a6-6d81c0de7cb7.json) 与 [Ubuntu 复验](../runs/eg-identity-linux/save-recovery.log) 均 6/6，含 YouTube / Telegram 模拟 SDK 离线分支。此模块为可选的 localStorage 接入；跨写入方检查不能代替数据库事务。
- 首次 [Linux 礁群复验](../runs/eg-recovery-linux/reef-resume.log) 第 10 步发现顶层及 iframe 的时间原点同时倒退约 3.4 秒。新回放逐文档记录独立随机 ID，校验新旧文档、嵌入关系和导航类型。仅两边时钟同时回退且身份均更新时允许回退，原始时间仍保留，无 ID 旧记录仍须严格递增。增加合成回退与复用文档反例；同包[复验通过](../runs/eg-identity-linux/reef-resume.log)，未刻意修改系统时钟。
- [Windows 全量](../runs/eg-identity-win.log) 171/171，[Ubuntu 专项](../runs/eg-identity-linux/suite.log) 93/93，零跳过；[Windows](../runs/eg-identity-install.log) 和 [Ubuntu](../runs/eg-identity-linux/install.log) 独立安装通过。[预览包](../runs/EasyGame-V3.1-recovery-identity-preview.zip) SHA-256 `09e0d361b9e309634a879602aab53d99375afa1f6f1b37195816bdba094aaf10`。新增样本均独立于百款六端；仅本地 Chromium，未做真实账号、云存档或官方平台验证。
- 下一步：继续测试异步批次的延迟拒绝和错误隔离；为 IndexedDB 旧库升级、事务中断与备份恢复增加跨重开证据。

## 2027-01-01 · 旧版迁移扩展到 SDK 离线目标分支

- [灯塔拾贝迁移报告 v6](../runs/migration-mqI0Mr/report.json)：六端 24 步迁移全部通过；9 类独立场景覆盖版本不兼容、旧档损坏、双写中断、双档损坏、新档损坏且旧版不兼容、关页重开验证迁移，以及 YouTube / Telegram 目标端的损坏旧档与双写中断。两例 SDK 场景除审计构建期正常 SDK 与 `sdk-offline` 离线回放外，还对冻结版本重新执行 `verifyRelease`，核对 `release.verification.seed`、复验证据和离线恢复分支。两例破坏原档的负例（先删旧键再写坏新档、启动时覆盖损坏新档）均被 `REPLAY_ASSERTION_FAILED` 拦截。
- 报告 v6 兼容旧 v1–v5 冻结报告复核；`node scripts/check-save-migration.mjs --verify runs/migration-mqI0Mr` 复核 6 端 + 9 场景 + 2 负例及两份 SDK 冻结复验通过，v5 报告 `runs/migration-pvrU8a` 仍可复核。本轮同时加固 `adapt.seed` 对 `__proto__` 名称嵌套值的跨边界读写、原子记录与补丁提交/交付记录的 Windows 瞬时重命名重试、AI 摘录只发送可执行内联脚本、模块顶层 `await` 的就绪事件定位；入口脚本、资源引用与 `<title>/<canvas>` 检测统一忽略 HTML 注释、模板内容和不可执行脚本，并支持无引号属性、百分号编码与 CSS 注释。
- `node --test --test-concurrency=2 tests/*.test.mjs`（强制浏览器）142 通过、1 项既有跳过；测试夹具在 `.gitattributes` 固定 LF，避免 Windows `core.autocrlf` 导致跨系统夹具哈希漂移。仍为本地浏览器测试，SDK 为模拟注入与离线分支，未连接真实账号或云端存档；该夹具不计入原 100×6 分母。
- 下一轮重点：继续扩展复杂异步故障的确定性定位与真实本机模型复验，并在本机模型服务可用时复跑相关修复样本。工作区含大量既有未提交文件，勿清理或重置。

## 2026-12-31 · 旧版存档迁移的读档验证

- 回放配置新增 `adapt.seed`，在首次启动前向同源写入旧版 localStorage / IndexedDB；`replay.json` 记录 `seed`、每次加载的 `loads[].storage` 与最终 `trace.storage`，并随 `release.verification.seed` 冻结，`verify` 复现相同初始存档。
- [灯塔拾贝六端迁移](../runs/migration-N1MIiT/report.json)：六端各 24 步、4 次刷新，从 `lighthouse.save.v1` 迁移到 v2；点击迁移只写新档，下一次启动读回有效新档后才删除旧键并显示“迁移已验证”。`node scripts/check-save-migration.mjs --verify runs/migration-N1MIiT` 复核 6/6 与冻结证据一致。
- 四类独立场景（版本 99 不兼容、损坏旧档 JSON、双写中断已写新档、双写中断新档截断）均保留原存档字节；删除“先删旧键再写坏新档”的缺陷迁移在第 7 步 `#status` 被 `REPLAY_ASSERTION_FAILED` 拦截，不封存，用于证明检查能发现破坏原档的迁移。以上为本地浏览器测试，不涉及真实账号或云端存档。
- `node --test --test-concurrency=2 tests/*.test.mjs` 133 通过、1 项既有跳过；`check-save-migration` 已加入 CI adapt-browser 任务并上传报告、任务与复验证据。该夹具不计入原 100×6 分母。
- 下一轮重点：继续扩展复杂异步故障的确定性定位与真实本机模型复验，并把旧版迁移检查扩展到目标端 SDK 异常分支的复验。自动续跑每两小时检查，实际额度耗尽后等恢复，已取消周额度预留。工作区含大量既有未提交文件，勿清理或重置。

## 2026-12-31 · 写入拒绝、损坏 JSON 与部分成功

- [当前预览安装包](../runs/EasyGame-V3.1-save-guard-preview.zip) SHA-256 `54698018d47ec378e6418963933369c8323fc75d8178a2584a0c686b34bd9695`。上一轮双系统全套各 131/131；收紧 compact 未分类错误处理并补充混合故障后，[Windows](../runs/eg-save-guard-win.log) / [Ubuntu](../runs/eg-save-guard-linux/suite.log) 修复专项各 **28/28**，无跳过，[Windows](../runs/eg-save-guard-install.log) / [Ubuntu](../runs/eg-save-guard-linux/install.log) 独立安装和双端回放通过。
- `node --test --test-name-pattern="late save rejection" tests/adapt-repair.test.mjs`：同批 itch.io 在第 1 步文字命中后存档拒绝、TapTap 在第 2 步关页重开遇到损坏 JSON；保留 `PAGE_ERROR` 和步骤，两端均不封存，模型请求 0 次。B 站目标独立封存复验成功。这两项是识别并隔离，不是自动恢复存档。无真实发布。
- `scripts/check-saves.mjs --verify` 现须同时保留负例的 `jobs/`。Windows [旧版 21 步复核](../runs/eg-v1-recheck.log)、Ubuntu [新版 30 步复核](../runs/eg-recheck-linux/verify.log) 各 6/6；改写临时副本中 sessionStorage 的期望值后，原始失败记录不匹配，在回放前即拒绝。
- [原百款只读审计](../runs/eg-save-guard-audit100.log)：`node scripts/audit100.mjs runs/ai-DRZ85H --check` 通过，增加导航审核后既有证据仍为规则 598/600、AI 补 2，含 300 待平台验证。未重跑或覆盖历史矩阵。
- 下一轮重点：给用户可控的旧版存档迁移增加读档验证，用可复现的版本不兼容、损坏存档和双写中断案例测试原存档保留；继续扩展复杂异步故障的确定性定位与真实本机模型复验。自动续跑每两小时检查，实际额度耗尽后等恢复，已取消周额度预留。工作区含大量既有未提交文件，勿清理或重置。

## 2026-12-31 · 跨标签读档、异步存档竞态与双系统证据比对

- [该轮安装包](../runs/EasyGame-V3.1-reopen-preview.zip) SHA-256 `44ff41afc415fbc82672d4ee522c0537aaeb43952c20e7c484468be4f662f451`。[Windows](../runs/eg-tab-win.log) / [Ubuntu WSL](../runs/eg-tab-linux/suite.log) 各 **131/131**，零跳过。[Windows 安装](../runs/eg-tab-install.log) / [Linux 安装](../runs/eg-tab-linux/install.log) 均通过。
- `reopen:true` 在同一上下文关闭旧标签并开新页，复用持久存储而非 sessionStorage。每次导航独立检查 SDK、可见数据、iframe、资源和截图。[六端 30 步存档](../runs/saves-qaKIgN/report.json) 含 3 次刷新与 3 次关页重开；未写 localStorage、未写 IndexedDB、误用 sessionStorage 分别在第 8、9、11 步被拦截。
- [逐包比对](../runs/eg-tab-comparison.json)：5 个异步修复 + 2 个 Three.js 读档修复 + 6 个持久存档，共 13 份 Windows 冻结 ZIP 在 Ubuntu 复验成功。每系统主回放 **253 步、26 次刷新、18 次重开**，另有 93 步 SDK 离线回放。复核命令见 [兼容性记录](easygame-compatibility.md)。独立挑战不计入原百款。
- `node scripts/check-save-races.mjs` 在同一临时工程连续注入旧写覆盖、清档后旧写复活、请求成功后事务回滚，分别在第 12、16、12 步拦截。旧包仍能完成 18 步回放，归档 SHA-256 一致。[Windows 记录](../runs/save-races-rU8G1q/report.json) · [Ubuntu 记录](../runs/eg-tab-linux/save-races-9Un5RG/report.json)。WSL 复制回挂载盘时无法保留 Linux 文件权限，已用 Windows 重新核对留存 JSON、每个失败步骤、ZIP 和复验记录。该测试加入 CI，与六端成功数分开。下一步：将三类故障检测扩展到目标端延迟拒绝及损坏存档恢复，避免把错误覆盖成默认存档。

## 2026-12-31 · 并发加载、异步错误归属与三类修复

- [最新安装包](../runs/EasyGame-V3.1-batch-preview.zip) SHA-256 `79f5b5c9ccedd5f532f360ebfbbfa9cb951c82bcfdd05641ecb89420b4c7451b`。强制浏览器和深度回放 [Windows](../runs/eg-batch-win.log) / [Ubuntu WSL](../runs/eg-batch-linux/suite.log) 各 **128/128**，零跳过；[Windows 安装](../runs/eg-batch-install.log) / [Linux 安装](../runs/eg-batch-linux/install.log) 通过。
- `runSteps` 在输入前后、稳定观察与重载后核对页面错误。文本命中后晚到的异常仍会阻断，保留脚本行列与失败步骤。compact 支持 `awaitAll`，对本地 `map` 并发读取补 `await Promise.all`；只等一个元素、串行执行或忽略其余拒绝均不能通过。Studio 显示修复类型，[渲染核验](../runs/eg-batch-studio.json)。
- [五类故障](../runs/async-ai-0JetZ7/report.json) + [Three.js 读档两端](../runs/reef-resume-lr3grX/report.json) 共 **7/7**，首轮 4 个，后续合并 3 个。全部为目标端注入故障、本机 Qwen 实际推理；[10 次调用、5234 Token，整目标修复耗时 P50 7.888 s / P95 24.54 s](../runs/eg-batch-metrics.json)。另加[六端存档](../runs/saves-GfY991/report.json)，合计 **13 个冻结包、每系统 199 步、26 次重载**（主回放，不重复计 SDK 离线）。[Ubuntu 同包复验](../runs/eg-batch-linux/) 未重复推理。独立挑战不修改原 100×6 成绩，不代表官方测试。
- 下一步：增强跨页关闭后持久化、损坏存档处理、异步错序覆盖及多轮失败保留旧版本。自动续跑仍启用，无 30% 预留。

## 2026-12-31 · Three.js 读档后连续故障

- [安装包](../runs/EasyGame-V3.1-resume-preview.zip) SHA-256 `adc668bcb5b3838a1081fa215058593ce95afb81d623d6b5b0a9de7d2f16b1f7`。[Windows](../runs/eg-resume-win.log) / [Ubuntu](../runs/eg-resume-linux/suite.log) 各 **122/122**，无跳过；[Windows 安装](../runs/eg-resume-install.log) 和 [Ubuntu 安装](../runs/eg-resume-linux/install.log) 通过。
- [珊瑚吞潮](../runs/reef-resume-lr3grX/report.json)：在锁定的 Three.js 副本加入保存点击位置与恢复回放，针对目标端读档分支注入两处缺陷。itch.io、YouTube 分别在第 4 步补 `await`、第 7 步补 `bind`，4 次真实 Qwen 调用、2435 Token。每端 19 步含 4 次重载，覆盖两次中途恢复、通关恢复、清空后恢复和完整第二局。[Linux 同包复验](../runs/eg-resume-linux/check-reef-resume.log)。复核：`node scripts/check-reef-resume.mjs --verify runs/reef-resume-lr3grX`。YouTube 仍待官方验证。
- 后续修复只复用首次授权的脚本片段与原摘要；漏传页面节点需匹配参数定义与调用栈。原有本机模型五例 [5/5](../runs/ai-8vSEZ8/report.json)，[Linux 冻结复验](../runs/eg-resume-linux/verify-local-ai.log)。存档回放加入双系统 CI，审计检查每次导航、资源分段、事件和 iframe 刷新。下一步：并发加载与晚到错误归因。

## 2026-12-31 · 异步修复、方法绑定与跨重载存档

- [已验证安装包](../runs/EasyGame-V3.1-async-preview.zip) SHA-256 `2ed2588cc90ef1b4ead5491ab53c5f2940992a735426b7ac3917f42d728f5d8d`。强制浏览器 + `EASYGAME_DEEP_RUN=runs/deep-dAFmPR`，Windows / Ubuntu WSL 各 **114/114**，零跳过。两边独立安装后 itch.io、TapTap 双端回放通过。[Windows 日志](../runs/eg-async-win.log) · [安装](../runs/eg-async-install.log) · [Linux](../runs/eg-async-linux/suite.log) · [安装](../runs/eg-async-linux/install.log)。
- compact v6：以调用栈和语法树约束 `await`、`bind`，同一片段内只在原步骤已通过、新步骤故障明确时合并补丁。[真实本地 Qwen 记录](../runs/async-ai-WwsQ8I/report.json)：3 组目标端注入故障，4 次调用，1747 Token。单项和连续两处故障均修复，3/3 冻结 ZIP 各 7 步；[Linux 复验](../runs/eg-async-linux/async-ai.log) 不调用模型。另有模拟响应 + 真实 Chromium 负例：加载最终拒绝不能交付。
- [拾珠潜航六端存档](../runs/saves-fmbwjJ/report.json) 全部通过，单端 21 步、3 次实际重载。独立丢失 localStorage / IndexedDB 各一次均被拦截，未封存。[Linux 复验](../runs/eg-async-linux/saves.log)。合计新增 9 个场景平台组合、每系统 147 步，另测 SDK 离线分支。原百款分母不变，非官方或真机验收。
- 复核：`node scripts/check-async-ai.mjs --verify runs/async-ai-WwsQ8I`、`node scripts/check-saves.mjs --verify runs/saves-fmbwjJ`。下一步：将异步模型修复和跨重载测试串在同一个复杂引擎样本，覆盖重载后的故障。续跑不预留周额度，实际耗尽后恢复继续。

## 2026-12-31 · 复杂游戏修复、深度交互、触屏与旋转

- [跨系统验收汇总](../runs/eg-complex-comparison.json)：18 个深度回放组合 + 3 个故障注入组合 + 6 个触控组合，按“场景、样本、平台”计 27 项，Windows / Ubuntu 每套 583 步（372 + 37 + 174）。逐项核对 ZIP 摘要，触控逐步记录两端一致。触控增量 Windows 31/31、Ubuntu 浏览器 25/25，安装验证均通过。该统计不代表 27 款新增游戏。
- [最新安装包](../runs/EasyGame-V3.1-touch-preview.zip) 包含下述全部复杂修复及触控功能，SHA-256 `09f0267bfb1a53fd3910f7bc5b4352adcab50b3af382a9af65288c8e9416e2c3`。[Windows 触控报告](../runs/touch-bAFbiK/report.json) · [Linux 同包复验](../runs/eg-touch-linux/touch-linux.json)。
- 新增 `swipe` 可信单指滑动和 `resize` 视口切换。仅调整窗口不计有效输入。接力六端每端 29 步，各系统 174 步；Windows 单次本机模型迁移 417 Token，其他五端使用规则。浏览器触控仿真非真机。增量回归见 `runs/eg-touch-win.log`、`runs/eg-touch-install.log`、`runs/eg-touch-linux/`。
- 后续重点：复杂游戏非拼写故障、存档跨重载测试、异步资源失败下的保守拒绝；已跑过的样本只在有新代码或新断言时重跑。周额度预留已取消，实际耗尽后等恢复再做。

- [已安装验证的预览包](../runs/EasyGame-V3.1-complex-preview.zip) · [三例真实模型记录](../runs/engine-ai-vZkJoI/report.json) · [六端深度回放](../runs/deep-dAFmPR/report.json) · [Linux 同包复验](../runs/eg-complex-linux/replay-linux.json)。这批是独立挑战集，未改动原百款锁、配置和统计分母。
- compact v5 将平台插入片段后的报错行列映射回原作；Acorn + eslint-scope 约束局部变量候选。新的错误必须在更晚的失败步骤、同一已授权片段的不同源码行，才合并上次补丁。每轮从原快照开始，预算不足不封存。Studio 显示修复步骤、进展、整局断言和差异。已用真实任务在 Chromium 中检查全通过和未完成展示。
- Windows 和 Ubuntu WSL 强制浏览器测试各 **104/104**，0 跳过（设置 `EASYGAME_DEEP_RUN`），独立安装后 itch.io、TapTap 双端回放通过。见 `runs/eg-complex-win.log`、`runs/eg-complex-install.log`、`runs/eg-complex-linux/{linux-suite,linux-install,deep,replay}.log`。Windows 构建的三款 AI 包在 Linux 重放，Linux 未二次推理。
- 续跑：用户取消预留线，有可用额度时继续。优先推进复杂游戏的 AI 修复与深度交互：下一步考虑非拼写故障、触控/拖动与输入切换、持久化和异步时序。只做有新增覆盖的工作，不能用模拟替代真实模型或把本地验证等同官方测评。禁止实际发布、付费、外传游戏工程。只剩官方环境等阻塞时暂停并说明。

## 历史检查点 · Windows 与 Ubuntu 百款六端，V3.1 五例复验

- [验收说明](easygame-compatibility.md) · [交互矩阵](../runs/compat100.html) · [跨系统比对](../runs/eg-linux-next/eg-ci-vzhfasrq/comparison.json) · [已安装验证的预览包](../runs/EasyGame-V3.1-preview-20261231.zip)。两端首轮均为 598/600，两个 YouTube 探索项用同一批冻结 AI 包补齐。只算 600 个组合，当前规则 verified 300，另 300 待官方验证。
- Windows 和 Ubuntu 24.04 WSL 强制 Chromium 各 **94/94**，零跳过；独立安装后 itch.io、TapTap 均通过。见 `runs/eg31-win-{suite,install}.log` 和 `runs/eg-linux-next/eg-ci-vzhfasrq/linux-{suite,install}.log`。Linux 在本地文件系统隔离副本执行，避免挂载盘写文件元数据 EPERM。
- `runs/ai-WWDakH/report.json` 为本机 Qwen 五例真实推理；`runs/eg-linux-next/eg-ci-vzhfasrq/frozen/` 是同五包的 Linux 回放，无二次推理。compact v4 约束异步启动、跨模块调用、补丁拒绝与断言。AI 分组特征在 Three.js 15/15、Phaser 10/10 正确识别，未测这些引擎的自动修复率。
- 百款审计已检查回放断言、汇总、任务、归档与复验对应关系。`node scripts/audit100.mjs runs/ai-WWDakH --check` 只读；不带 `--check` 更新 HTML。CI 加双系统和手动百款流程，本地已测，远端工作流未执行。
- 用户已取消周额度预留；继续有实质增量的工作。下一步优先做独立引擎故障注入、复杂异步拒绝及更深的输入后状态回归。不能把探索性用例追加到原分母。不要公开发布、付费、外传工程或重复跑无变化的全量。只剩官方环境或凭证时暂停并说明。

## 历史检查点 · Windows 百款六端与三例本地推理

见 [百款报告、样本边界与复跑方法](easygame-compatibility.md)。下方早期记录的 4 款、80 测试、仅模拟模型等数据均已由本轮更新。

- 100 个独立工程 × 六端，首轮 598/600 本地回放，两个 YouTube `READY_HOOK_MISSING` 经本机真实模型迁移后从冻结 ZIP 复验成功。最终 600/600 本地交互，300 verified、300 candidate 待官方验证。交付物和证据完整性已执行 `node scripts/audit100.mjs runs/ai-DRZ85H` 核查。`runs/compat100.html` 可筛选，首轮 `runs/compat100-report.json` 包含各分组路径。不要改分母或重复计数。
- `runs/ai-DRZ85H/report.json`：真实 Qwen2.5 Coder 1.5B，最终 3 次调用、856 Token。两项迁移加独立运行时故障修复，后者查验布局实际生效。代码支持 `EASYGAME_AI_FORMAT=compact`，默认关闭 AI。临时 llama-server 已停止，测试模型在 `runs/eg31-inference`，只允许回环接口；不向外发源码。
- 本轮 Windows 强制浏览器测试 86/86，安装后双端回放通过；`runs/eg100-suite.log`、`runs/eg100-install.log`、`runs/EasyGame-V3.1-preview.zip`。Ubuntu 仅早期 80 项和 4 款小集，不应宣称百款跨系统通过。

## 历史检查点 · 初版 V3.1 本地预览


[操作指南](../.agents/skills/easygame/references/adapt-v3.md) · [兼容性矩阵](easygame-compatibility.md) · [技术设计与验收目标](easygame-v3-technical-design.md#14-开发拆单指标与上线)

当前为预览版。六端均可构建和本地试玩广州版，AI 补丁链路使用本机模拟模型测试。已在 Windows 与 Ubuntu（WSL）实测，尚未达成 100 款冻结样本及各官方环境验证。此批次没有实际上传、提交审核或向外部模型发送源码。

| 第 14 章 | 本轮及已有的可运行能力 | 验收依据与边界 |
| --- | --- | --- |
| EG-01～04 | 原版基线、入口分析、资源快照、按端计划、独立适配目录、生成归档 | `tests/adapt.test.mjs`；需可运行的静态 H5 和可观察的交互结果 |
| EG-05 | Chromium 从交付包回放，跨源 iframe、触摸、拖拽、键盘、计时与重开、缺资源检测 | `tests/adapt-browser.test.mjs`；桌面模拟不代表真机 |
| EG-06 | 单端取消、恢复中断任务、选择重试、冻结目录和 ZIP、复验原包 | `verify` 不再重建；新版本封存回放配置，发布前另行复核工程和产物 |
| EG-07 | Studio 计划、历史、按端重试/复验、隔离试玩、下载、代码差异和发布核对 | 广州版工作台实测，只允许勾选 verified；核对页显示更新已有 B 站作品 |
| EG-08～09 | B 站入口限制、YouTube 就绪信号、CrazyGames 基础和 SDK 模式、Telegram 交接、TapTap 方向 | SDK 事件和断网使用模拟；YouTube、CrazyGames、Telegram 还需官方环境 |
| EG-10 | 基于原包的提交，五分钟单次确认、摘要复核、台账去重、不明结果保留；TapTap 主包冲突与预审阻断；B 站强制区分新建和更新 | `tests/adapt-delivery.test.mjs` 使用假 CLI；仅 V3 冻结流程，不能推算线上成功率 |
| EG-11 | CI 配置、解压安装、启动工作台、旧 CLI 与新两端演示、兼容性清单 | Windows 和 Ubuntu 实测。4/100 独立样本，22/24 组合承诺支持，22 个通过本地交互，12 个 verified |
| V3.1 | 可选 AST 检查、显式授权、局部脚本补丁、预算、缓存复验、失败回滚与差异审查 | `tests/adapt-patch.test.mjs`、`tests/adapt-repair.test.mjs`；范围为定位到行的目标运行时故障和 YouTube 就绪事件迁移。真实模型修复率、P50/P95 待测 |

## 本机复验

Windows / Node 24.22.2、Ubuntu 24.04（WSL 普通用户）/ Node 22.14.0。执行 `node --test --test-concurrency=2 tests/*.test.mjs`，各 80 项通过，0 跳过。`EASYGAME_REQUIRE_BROWSER=1` 下 `node scripts/check-install.mjs` 在独立用户目录安装，启动工作台，itch.io、TapTap 双端均 verified。Linux 无浏览器时另测了 `partial` 状态查询。`git diff --check` 通过。`runs/` 为本地证据，不随源码分发：

- `runs/eg31-suite.log`、`runs/eg31-install.log`、`runs/EasyGame-V3.1-preview.zip`：测试结果和这次安装过的技能包。
- `runs/eg31-linux-suite.log`、`runs/eg31-linux-browser.log`、`runs/eg31-linux.log`：Ubuntu 测试、强制回放安装、无浏览器安装记录。
- `runs/compat-j8KlEE/report.json`、`runs/eg31-linux-report.json`：`3.0-small-2` 逐组合数据；V3 固定 ZIP 条目日期和排序后，22 份 ZIP 及解压树摘要在这两个环境逐项一致。两个 YouTube 探索项无就绪事件，保留为阻塞。广州版与中文原版不重复计数。
- `runs/eg31-gz.log`、`runs/eg31-review.png`：广州版 1.2.0 任务 `job_65a69acc-9589-4a74-b7d2-a97359d70296`，冻结版本 `rel_419a310b-c87f-4bf2-9664-7373313ba8c7`。6 个回放通过，3 个 verified，3 个 candidate。B 站核对目标为原作品 `71861513771008`。这次只走到核对页。

```powershell
$env:EASYGAME_ADAPT_HOME = Join-Path $PWD 'runs/adapt'
node .agents/skills/easygame/scripts/adapt.mjs verify rel_419a310b-c87f-4bf2-9664-7373313ba8c7 --json
```

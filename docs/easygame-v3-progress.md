# EasyGame V3 开发与验收记录

依据 [技术方案 §14](easygame-v3-technical-design.md)。工作目录为仓库根目录，构建前设置 `EASYGAME_ADAPT_HOME` 到仓库 `runs/adapt` 的绝对路径，避免系统盘空间不足。不要把构建缓存放在游戏目录内。

## 2027-01-02 · 封存门禁与 V3.2 / V3.3 双系统复验

- 修补 v3.1 遗留的封存门禁：`adapt.seed` 回放没有 reload/reopen 步骤时，最终快照是存档保留的唯一证据。此前 `finally` 中读取失败只写入 `trace.storageError`、结果仍为 `passed`；现改为成功路径在封存前读取最终快照，失败记录 `storageError` 并抛出 `STORAGE_SNAPSHOT_FAILED`，基线或目标均不封存。交互已失败时保留原错误码（如 `REPLAY_ASSERTION_FAILED`）为 trace 主错误，同时保留 `storageError` 诊断。[repair-report.mjs](../.agents/skills/easygame/scripts/adapt/repair-report.mjs) 词表同步加入该码。
- [tests/adapt-browser.test.mjs](../tests/adapt-browser.test.mjs) 更新两例注入（枚举后删库、版本被替换）：直接回放以 `STORAGE_SNAPSHOT_FAILED` 拒绝，`steps[0]` 交互仍为 passed、`trace.storage` 保持空；`build` 任务 `failed`、无 `releaseId`、目标 `blocked`。新增交互错误优先案例：断言失败叠加最终快照失败，主错误仍为 `REPLAY_ASSERTION_FAILED`。
- Windows 全量 `node --test --test-concurrency=2 tests/*.test.mjs` [175 通过、1 项既有跳过](../runs/v33-gate-win-suite.log)；Ubuntu 24.04 WSL（非 root 用户、Node 22.14.0、同版本 Chromium）同批 [175 通过、1 项既有跳过](../runs/eg-v33-linux/suite.log)，含 ffmpeg 真实编码路径。双系统[独立安装](../runs/v33-gate-install-win.log) / [Linux](../runs/eg-v33-linux/install.log) 均通过。Linux 另外通过 `check-saves` 6/6（3 负例被拦截）、`check-save-races` 3 负例拦截后原包可回放、`check-save-migration` 6 端 + 9 场景 + 2 负例、`check-save-recovery` 6/6、`compat` 22/22 构建启动交互（12 verified、10 待官方）；记录在 [runs/eg-v33-linux](../runs/eg-v33-linux/)。Windows 复核 `check-saves` 6/6、`check-save-races`、`check-save-migration` 6 端 + 9 场景 + 2 负例结果一致（[saves](../runs/v33-win-saves.log)、[races](../runs/v33-win-races.log)、[migration](../runs/v33-win-migration.log)）。
- 本批同时补齐 v3.2 发布任务中心、v3.3 素材与体检的验收说明与在线站介绍（[docs/index.html](index.html)、[CHANGELOG](../CHANGELOG.md)、[README](../README.md) / [README.en](../README.en.md)），版本 `3.3.0` 统一提交。仍为本地浏览器测试，不代表平台审核；百款矩阵 300 个 candidate 仍待官方环境验证。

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

# EasyGame 六平台兼容性回归 · 3.0-100

2026-12-31，Windows / Node 24.22.2 / Chromium 149.0.7827.55，100 个版本锁定的 H5 工程，各测试六端。首轮禁用 AI，**598/600** 完成本地回放，另两个探索项因缺少就绪事件被正确阻塞。V3.1 使用本机真实模型修复后，从原冻结 ZIP 分别复验成功。`scripts/audit100.mjs` 对照原始报告、模型任务、归档摘要、解压目录及逐步证据核验，通过 **600/600 本地交互**。这是分批合并的本地结果，不代表 600 次正式发布或所有 H5 游戏都兼容。

| 平台 | 首轮构建、启动、交互 | AI 复验补齐 | 当前规则 verified | 待官方 / 真机环境 |
| --- | ---: | ---: | ---: | ---: |
| itch.io | 100 | 0 | 100 | 0 |
| TapTap Play | 100 | 0 | 100 | 0 |
| Bilibili Toy | 100 | 0 | 100 | 0 |
| YouTube Playables | 98 | 2 | 0 | 100 |
| CrazyGames | 100 | 0 | 0 | 100 |
| Telegram Mini App | 100 | 0 | 0 | 100 |

第一轮承诺项构建、启动和交互均为 598/598；当前规则通过 300/598。YouTube 的 `portable`、`relay` 首轮分类始终为探索项，不修改首轮分母。所有平台均未进行此批真机验收；表末列仅指适配规则中仍要求官方环境的候选数。

## 跨系统复验

Ubuntu 24.04.5（WSL2，Node 22.14.0，同版本 Chromium）独立构建并回放 `3.0-100`，600 个组合的首轮结果与 Windows 一致。依据为 [Linux 首轮报告](../runs/eg-linux-next/eg-ci-vzhfasrq/runs/compat100-ci.json) 和 [逐项比对](../runs/eg-linux-next/eg-ci-vzhfasrq/comparison.json)。首轮 598 个成功包中，592 个 ZIP 和解压内容摘要直接相同。《极速点星》的 6 个包因入口 107 处 CRLF 不同，固定 LF 后单独[重建并回放](../runs/eg-linux-next/eg-ci-vzhfasrq/stars.json)，摘要全部对齐。原报告保留。

另两项用 Windows 真实模型改写后封存的 ZIP 在 Linux 上复验，未重新推理。**两套系统均达 600/600 本地交互**，按同一批 600 个组合计数。Ubuntu 临时构建目录已释放，保留分组报告、任务及回放 JSON。Chromium 中的 SDK 替身只用于本地测试。

## 独立挑战：并发错误与读档恢复

2026-12-31，以下 13 个场景平台组合分别在 Windows 和 Ubuntu WSL 的 Chromium 回放；只对 Windows 的目标故障调用本地模型。冻结包复验命令不需要模型服务：

| 验收项目 | 主回放 | 复验命令 |
| --- | ---: | --- |
| 延迟加载、方法绑定、连续故障、并发乱序、文字命中后异步报错 | 5 × 7 步 | `node scripts/check-async-ai.mjs --verify runs/async-ai-0JetZ7` |
| Three.js 珊瑚吞潮：半局读档、通关恢复、清档与第二局 | 2 × 19 步 | `node scripts/check-reef-resume.mjs --verify runs/reef-resume-lr3grX` |
| 拾珠潜航：六端 localStorage 和 IndexedDB 写入、覆盖与清除，含刷新与关页重开 | 6 × 30 步 | `node scripts/check-saves.mjs --verify runs/saves-qaKIgN` |
| 灯塔拾贝：六端旧版存档迁移读档验证，保留原档直至新档读回成功 | 6 × 24 步 | `node scripts/check-save-migration.mjs --verify runs/migration-mqI0Mr` |

`node scripts/check-saves.mjs` 可从仓库夹具新建完整任务，额外验证三种丢档错误，包括错误使用 sessionStorage。`node scripts/check-save-migration.mjs` 用 `adapt.seed` 预置旧版存档，除六端迁移外还覆盖版本不兼容、旧档损坏、双写中断、双档损坏和新档损坏且旧版不兼容等 9 类场景，并把损坏旧档与双写中断场景分别放到 YouTube、Telegram 目标端，同时审计正常 SDK、SDK 离线回放及冻结版本复验的存档快照；关页重开场景验证迁移读回；两例破坏原档的缺陷迁移均被拒绝封存。报告 v1–v6 的 `--verify` 兼容，`--verify` 需要本地留存的 `jobs/`、`releases/`、`verifications/` 和 `report.json`。前两项新建任务还需本机已授权的模型服务，Three.js 需锁定语料。以上均为本地浏览器测试，同一浏览器上下文的重载保留存储。详见[开发记录](easygame-v3-progress.md)和[模型指标](../runs/eg-batch-metrics.json)。

只读对比 Windows 与 Ubuntu 的冻结归档摘要、每步结果、导航、事件和离线覆盖：`node scripts/audit-async.mjs runs/async-ai-0JetZ7 runs/reef-resume-lr3grX runs/saves-qaKIgN runs/eg-tab-linux`。本次[汇总](../runs/eg-tab-comparison.json)每系统主回放 253 步，离线 93 步另计，3 组丢档负例不计作平台通过数。

## V3.2 / V3.3 与封存门禁双系统复验

2027-01-02，Windows（Node 24.22.2）与 Ubuntu 24.04.5 WSL（非 root 用户，Node 22.14.0，同版本 Chromium）对 v3.2 发布任务中心、v3.3 素材与体检及 `adapt.seed` 最终快照封存门禁做同批验证。两者 `node --test --test-concurrency=2 tests/*.test.mjs` 均 175 通过、1 项既有跳过（`adapt-deep` 需额外深度回放夹具）；Linux 侧额外真实执行 ffmpeg 编码断言。双系统独立安装均通过。证据：[Windows 全量](../runs/v33-gate-win-suite.log)、[Windows 安装](../runs/v33-gate-install-win.log)、[Linux 全套](../runs/eg-v33-linux/suite.log)、[Linux 安装](../runs/eg-v33-linux/install.log)。

Linux 另行通过：`check-saves` 6/6（3 个丢档负例被拦截）、`check-save-races` 3 个竞态负例被拦截且原包仍可 18 步回放、`check-save-migration` 6 端 + 9 场景 + 2 负例、`check-save-recovery` 6/6、`compat` 22/22 构建启动交互（12 verified、10 待官方环境）。日志与报告在 [runs/eg-v33-linux](../runs/eg-v33-linux/)。新门禁：无 reload/reopen 步骤的 seed 回放若最终快照读取失败，以 `STORAGE_SNAPSHOT_FAILED` 拒绝且不封存，已有交互错误仍为主错误。仍为本地浏览器测试，不代表平台审核。

## 样本与边界

| 主类 | 数量 | 清单与证据 |
| --- | ---: | --- |
| Canvas 单页 | 25 | 极速点星及 24 款内联脚本游戏 |
| 多文件 | 15 | 点亮星星及 14 款分文件游戏 |
| DOM | 15 | [原生 DOM](../tests/compat/dom.json)，失败、胜利、重开 |
| Three.js | 15 | [Three 0.160.0](../tests/compat/three.json)，场景、几何、射线拾取；无 WebGL 时投影到 Canvas，不保证硬件加速 |
| Phaser | 10 | [Phaser 3.90.0](../tests/compat/phaser.json)，场景与输入 |
| 音频/存档 | 10 | 接力及 9 款 Web Audio，检查调度，不保证扬声器音质或跨设备存档 |
| 复杂资源 | 10 | Slime Swell 中文版及 [9 款多层资源工程](../tests/compat/assets.json) |

来源是原小集 4 款、[ABA Games 47 款](../tests/compat/crisp.json)及本仓库编写的 49 款测试游戏。47 款采用同一个 crisp-game-lib 运行库，独立游戏脚本固定到 [MIT 上游提交](https://github.com/abagames/crisp-game-lib-games/tree/cfb39d2f988feb5918eb83697145b5a35adabf58/docs)，本地宿主负责依赖、首帧信号与观察游戏循环。测试的是装配后的离线版，主要检查开局和首次操作。自编工程有共享渲染框架，移塔、配对、灯阵等经典机制在不同引擎有独立实现。统计单位是独立工程，并非 100 种机制、100 个第三方项目或全部通关。广州版未重复计数。

## V3.1 真实推理

新增 [compact v4 实测](../runs/ai-WWDakH/report.json) 和 [同包 Linux 复验](../runs/eg-linux-next/eg-ci-vzhfasrq/frozen/replay-linux.json)。调试首轮 3/5：接力脚本截断，跨模块拒绝被误标离线。保留 46 行上限并利用尾部空余，限制跨模块候选值、修复错误归类后，空缓存最终轮 **5/5**，5 次真实调用，1352 Token，含回放 P50 3643 ms、P95 5394 ms。两项百款迁移外的三项为人为故障：同模块漏传参数、异步启动、跨模块漏传参数；独立断言检查输入绑定或实际布局，不能用跳过空值代替。它们不计入百款，不能推出通用修复率。

### 历史三例基线

在本机 llama.cpp b5890，通过回环接口运行 Qwen2.5-Coder-1.5B-Instruct Q4_K_M。早期完整补丁协议出现格式错误；一次运行时修正仅跳过了空值，后续加入独立布局断言并修复调用定位。最终固定的 compact 协议测试从空缓存开始，2 次迁移、1 次运行时错误修复均通过真实浏览器复验，合计 3 次调用、856 Token，单次含回放 P50 3489 ms、P95 4624 ms。该值只统计最终重跑，不含调试过程，不能估计一般故障修复率。额外运行时样本为人为构造的漏传 DOM 参数，不计入百款。

## 复跑百款

`runs/` 仅存本机输入与证据。准备下文浏览器依赖后，从仓库根目录运行。Python 3 和 curl 用于拉取锁定的测试依赖；不向网络发游戏源码。不要在复跑时重新冻结清单。默认三款并发，`EASYGAME_JOBS` 可设 1 至 6。

```powershell
python scripts/corpus/fetch.py
# 一次性运行全部六组并合并到 runs/compat100-ci.json（不覆盖原首轮）
node scripts/compat100.mjs ci
# 或按组执行并手动合并：
node scripts/compat100.mjs run
# 按上一步打印顺序指定各目录中的 report.json
node scripts/compat100.mjs merge <small> <crisp> <dom> <three> <phaser> <assets>
# 仅在 127.0.0.1:18473 已运行支持 JSON Schema 的本地模型时：
node scripts/check-local-ai.mjs
node scripts/audit100.mjs <上一步输出的本地AI目录>
# 跨系统复制该目录中的 report.json、jobs 和 releases 后，只回放五个冻结包：
node scripts/verify-local-ai.mjs <本地AI目录副本>
```

`runs/compat100-report.json` 保留首轮，`runs/compat100.html` 是核验后的可筛选报告，点击 V/C/AI 可查看相应的回放 JSON。运行 `scripts/check-local-ai.mjs` 不会读取外部模型地址。

## 独立挑战集 · 复杂游戏修复与深度交互

使用同一批冻结样本的隔离副本，不增加百款统计分母。两个不同的测试集分别回答“能不能修复已知故障”和“整个操作序列是否正确”。

| 模型修复样本 | 目标 | 注入的未定义变量触发步骤 | ZIP 复验 |
| --- | --- | --- | --- |
| Three.js 珊瑚吞潮 | itch.io | 第 3 步 | 两局，15 步，整海同色 |
| Phaser 折光灯塔 | TapTap Play | 第 3 步 | 两局，11 步，光路接通 |
| Phaser 云港吊架 | Telegram | 第 3、4 步 | 两局，11 步，平稳起吊；待宿主验证 |

本机 Qwen2.5-Coder-1.5B-Instruct，调试时发现 TapTap 安全区 CSS 增加两行，修正内联脚本定位。最终 [Windows 冷缓存报告](../runs/engine-ai-vZkJoI/report.json) 首轮 2/3、最终 3/3，4 次调用、2521 Token，按目标含回放 P50 10497 ms、P95 20126 ms。每例先验证正常原版、目标端报错及前一步成功，再检查修复结果、引擎文件未改和二次解包交互。仅测试人工注入的局部名称错误，不能推断任意引擎错误的修复率。[Linux 复验](../runs/eg-complex-linux/replay-linux.json) 使用相同 ZIP、相同逐步断言。

| 深度样本 | 每端步骤 | 检查内容 |
| --- | ---: | --- |
| Three.js 矿井探灯 | 20 | 雷区拾取、触雷、连片展开、安全撤离 |
| Phaser 云港吊架 | 17 | 配重、倾覆、平衡、撤回与重开 |
| DOM 芦苇渡口 | 25 | 渡河状态、失败和成功、终局禁用、计步清零 |

[Windows](../runs/deep-dAFmPR/report.json) 与 [Ubuntu](../runs/eg-complex-linux/deep-XqJTlc/report.json) 各 18/18 组合、372 步断言通过。每个组合检查失败、胜利、两次重开、重开后继续游戏；输入用 `requireChange`，终局后点击另检查 `stableMs:180`。9 项 verified、9 项仍待宿主验证。未提交平台。手动 CI 在百款流程后执行深度测试，普通 CI 不调用真实模型。

```powershell
# 先按上文生成冻结工程。以下步骤不会改原工程或调用远端服务。
node scripts/deep-replay.mjs --verify
# 复跑全套回归时明确指定上一步打印的目录，启用证据反例检查
$env:EASYGAME_DEEP_RUN = (Resolve-Path 'runs/deep-dAFmPR').Path
$env:EASYGAME_REQUIRE_BROWSER = '1'
node --test --test-concurrency=2 tests/*.test.mjs
# 仅本地模型，端口由 EASYGAME_LOCAL_PORT 指定，默认 18473
node scripts/check-engine-ai.mjs
# 复制生成目录的 report.json、jobs 和 releases 后，在另一系统执行，不需要模型
node scripts/verify-local-ai.mjs runs/engine-ai-vZkJoI --engines
```

## 独立挑战集 · 触屏与横竖屏切换

《接力》使用发布配置副本，原始目录与副本在验证前后分别核对摘要。输入轨迹包含可信单指触摸、横竖屏切换、键盘、鼠标拖动、计时结束、结算后的输入和重复重开。特别检查零分超时后滑动仍是零分，避免满分掩盖超时逻辑缺失。`resize` 不计入有效输入。

Windows [六端分组与逐步证据](../runs/touch-bAFbiK/report.json) 和 Ubuntu [冻结包复验](../runs/eg-touch-linux/touch-linux.json) 各 6/6、每端 29 步，合计每个系统 174 步，均为 Chromium 模拟触控。五端关闭 AI；YouTube 使用本机 Qwen compact 迁移，调用一次、417 Token。3 项 verified，另 3 项 candidate。没有真机或平台认证。可在本机回环模型运行时执行 `node scripts/check-touch.mjs`，将生成的 `report.json`、`jobs/` 和 `releases/` 复制到另一系统后执行 `node scripts/check-touch.mjs --verify <目录>`，不需再次启动模型。

## 历史小集 · 3.0-small-2

按[技术设计 §14.4](easygame-v3-technical-design.md#144-量化验收)先冻结小集。**实测 4 个工程 × 6 端，非 100 个样本验收。** Windows / Node 24.22.2 与 Ubuntu 24.04（WSL）/ Node 22.14.0，均使用 playwright-core 1.61.1、Chromium 149.0.7827.55、适配器 3.0.0。两个环境同一批样本只计一次。只在本机运行，未上传游戏、未提审、未做真机或官方验收。

| 工程（主类） | itch.io | TapTap Play | B 站 | YouTube | CrazyGames | Telegram |
| --- | --- | --- | --- | --- | --- | --- |
| [极速点星](../examples/demo-h5/)（Canvas 单页） | V | V | V | C | C | C |
| [点亮星星](../tests/fixtures/portable/)（多文件） | V | V | V | E | C | C |
| [Slime Swell 中文版](../examples/slime-swell-zh/)（复杂资源） | V | V | V | C | C | C |
| [接力](../tests/fixtures/replay-h5/)（音频与输入） | V | V | V | E | C | C |
| 承诺支持 / 全部 | 4/4 | 4/4 | 4/4 | 2/4 | 4/4 | 4/4 |

V、C 均为事前承诺支持。V 表示当前规则 `verified`，C 表示本地交互通过、仍为 `candidate`。YouTube 和 Telegram 仅使用模拟 SDK，CrazyGames 在本矩阵中仅测试基础模式。E 是事前探索项：夹具没有 `easygame:ready`，实测 `blocked / READY_HOOK_MISSING`，无交付包。四项任务整体均为 `partial`。

| 指标 | 小集实测 | 判定 |
| --- | --- | --- |
| 支持覆盖 | 22/24（91.7%） | 分母包含探索项；交接、不支持各 0 |
| 构建 | 22/22 | 已封存，资源与 ZIP 校验通过，复核 ZIP 与解压树摘要 |
| V2 启动 | 22/22 | 原版和目标包均有有效首屏 |
| V3 交互 | 22/22 | 原版及目标回放通过；承诺项缺工具、基线失败、未执行各 0 |
| 当前规则全部必测项通过 | 12/22（54.5%） | 10 项待官方环境：YouTube 2、CrazyGames 4、Telegram 4；真机运行 0/24 |

首个样本检查 Canvas 命中、计分、重开；第二个检查 DOM 按钮计分和重开；第三个检查贴图、拖动增长、对手、倒计时、自检和重开；第四个检查触摸、拖拽、键盘、计时和连续重开，未测扬声器输出。未覆盖每款游戏的完整生命周期。构建前后 4 个源目录摘要均相同。AI 未启用，进入修复 0、调用和 Token 均为 0，修复率及 P50/P95 无样本。未运行真实提交链，错包、重复提交等线上指标无实测值。

## 样本版本和扩集

[冻结清单](../tests/compat/v3.json)按 `platforms` 顺序逐项列出承诺范围，保存工程相对路径、SHA-256 和第三方来源。指纹对按路径排序的 `[路径, 文件 SHA-256]` 数组做 JSON 摘要，含回放配置；无 NUL 字节的文件统一 CRLF 为 LF。实际交付摘要仍按原始字节计算。版本漂移会停止跑分；变更样本或承诺需先升级清单并评审，不得在失败后缩小分母。

Slime Swell 来自 [OpenGame 固定提交](https://github.com/nexu-io/opengame/tree/8b497f8fa76efedcfa763bd20bb793b12366e5a9/templates/games/slime-swell)，测试的是含中文和就绪事件修改的本地版本，见 [NOTICE](../examples/slime-swell-zh/NOTICE)。此小集包含在上述百款之中。

## 复跑与安装迁移

仓库根目录执行。已有匹配工具可跳过安装命令。CI 使用 Node 22，Windows 和 Linux 先测无工具安装，再执行所有 `tests/*.test.mjs`；独立 Windows 作业强制浏览器回放。本机两环境均已通过安装和回放。V3 归档使用固定时间和按路径排序；本次两个环境所有 22 份产物的 ZIP 和解压树 SHA-256 逐项一致。正式交付仍只使用原冻结包。

```sh
node scripts/check-install.mjs
npm install --ignore-scripts --no-save --no-package-lock acorn@8.15.0 eslint-scope@8.4.0 playwright-core@1.61.1
node node_modules/playwright-core/cli.js install chromium --only-shell
node --test tests/adapt-compat.test.mjs
node scripts/compat.mjs
```

安装脚本在 `runs/install-*/` 重新生成 `dist/easygame-skill.zip`，原生解压后调用包内 `install-global.ps1` 或 `install-global.sh`，只使用临时用户目录。实测安装副本能执行旧 `publish.mjs list/inspect/pack`、新 `adapt.mjs plan/build/status`，两端 ZIP 均回放通过。无浏览器时仅验证打包，设置 `EASYGAME_REQUIRE_BROWSER=1` 可强制交互。迁移前备份原安装目录；包内安装器会替换 `easygame` 并清理旧名 `ai-minigame-publisher`。旧工程可继续用 `publish.mjs pack`；新流程先计划再本地构建，按目标检查结果，失败时不自动回退上传。

跑分脚本写入 `runs/compat-*/report.json`。按 `rows` 中 `jobId` 查 `jobs/<jobId>/plan.json`、`baseline/` 和 `targets/<平台>/evidence/`，按 `releaseId` 查 `releases/<releaseId>/<平台>/manifest.json`、`game.zip` 和 `payload/`。承诺项缺少交互证据或源目录摘要变化会使脚本非零退出。CI 仅归档 JSON 报告。

# EasyGame — 一份游戏源码，AI 自动改写，多平台运行，一键发布。

**技术实现方案 · RFC 01 · V3.0–V4.0**  
适用对象：Studio、CLI、游戏运行时、平台适配器与测试开发者。状态：部分实现（截至 2027-01，最新发布 v3.7.0）。本文以当前工作区代码为基线；已实现范围以代码、测试与[进度记录](easygame-v3-progress.md)为准，未实现部分仍为设计目标。

> **实现状态（2027-01）**
> - 已落地：V3.0 首个可演示链路与六端本地适配（`itch-io`、`taptap-play`、`bilibili-toy`、`youtube-playables`、`crazygames`、`telegram-miniapp`），V3.1 局部修复、回放校验与存档迁移/恢复/多槽校验/单档导入，§7.3 抖音小站 `douyin-xiaozhan` 与微信小游戏 `wechat-minigame` Canvas 2D 专用迁移，§7.4 小红书小工具 `xiaohongshu-widget`（静态 ESM→IIFE 打包与无网严格 CSP 容器回放）、`taptap-maker` 独立适配与 `google-playground` 沙箱 `<iframe>` 离线容器回放（合计 11 个 V3 目标），§1 安全 ZIP 与 Git 仓库导入（CLI + Studio），只读代码适配体检、AI 修复清单与带 SHA-256 备份/回滚的确定性 `doctor --fix` / `--rollback`，§8 可控多文件 Canvas 2D 语义迁移（`aiMode=migrate` 预披露相对导入闭包、提取 `createGame(host)`、验证缓存复验并在隔离副本通过微信/抖音确定性验收），以及发布版本 v3.2.0 的发布任务中心、v3.3.0 的素材与体检。
> - 尚未实现：各平台官方环境与真机验证（包括抖音、微信、小红书、TapTap Maker、Google Playground 真机/官方后台体验、YouTube/CrazyGames/Telegram 官方套件与宿主，以及百款矩阵中 300 个待官方验证组合）；§7.4 其余六个专有/云工作台目标（`douyin-interest-card`、`tencent-youdianling`、`netease-xingxia`、`unity-spark`、`roblox-build`、`meta-horizon`）仍沿用专用工具或交接路径；Three.js / WebGL 等多引擎自动迁移（V4.0）及 §14.4 百款规模量化验收。注意发布版本号 v3.2.0–v3.7.0 与 §14.2 里程碑编号不是同一批次。

> **核心决策：只维护一份玩法源码。** 每次构建冻结一份输入，各平台在独立副本上改写。能直接运行的 H5 保留原实现；确需跨运行环境时才提取公共接口。AI 只修复有证据的差异。预览、下载和上传都引用同一批经过验证的产物。

## 导航

1. [用户结果与范围](#scope) · [现有代码与改造点](#baseline)
2. [构建架构与目录](#architecture) · [工程分析与适配计划](#analysis)
3. [转换流水线](#transform) · [统一运行接口](#runtime) · [平台适配器](#adapters)
4. [AI 补丁与修复](#ai) · [任务、缓存与恢复](#jobs)
5. [测试与验收](#validation) · [冻结产物与发布](#release)
6. [CLI 与 Studio API](#api) · [端到端示例](#example)
7. [开发拆单、指标与上线](#delivery) · [规范来源与维护](#references)

<a id="scope"></a>
## 1. 用户结果与范围

用户在 Studio 选择一个本地工程或 OpenGame 模板，勾选平台，点「一键适配」。系统返回每个平台的试玩入口、改动说明、验证证据、下载包或具体阻塞原因。用户检查结果后，选择可提交的平台，一次确认发起相应操作。无直发接口的平台给出上传材料和明确的下一步。

| 产品承诺 | 工程约束 | 验收方式 |
| --- | --- | --- |
| 一份游戏源码 | 用户工程是唯一可编辑来源；适配过程只读 | 对比运行前后源文件清单和内容摘要；改一次局时，所有目标同步 |
| AI 自动改写 | 默认先跑确定性规则；只在开启 AI 且能定位问题时生成局部补丁 | 展示文件差异、触发原因、模型消耗、重测结果；无 Key 仍能构建支持的项目 |
| 多平台运行 | 每个目标分别记录启动、交互、玩法、平台验证 | 从最终交付物启动测试；未测项显示「未验证」 |
| 一键发布 | 统一编排，按平台能力区分草稿、提审、直接上线、人工交接 | 记录实际上传对象、平台回执和状态；不能用退出码推断已上线 |

### 1.1 第一版的支持边界

- **V3.0 输入**：已有可运行的静态 H5 目录，入口为 `index.html`、`dist/index.html` 或显式 `entryDir` 下的页面。覆盖本地 JS、CSS、图片、字体、音频、静态模块和相对资源路径。保留「极速点星」已有的玩法编辑能力。
- **首批目标**：`itch-io`、`taptap-play`、`bilibili-toy`、`youtube-playables`、`crazygames`、`telegram-miniapp`。按两个阶段交付，先跑通前两端，再扩到六端。六端都应产出明确结果，缺关键能力时允许阻塞。
- **可识别但不自动迁移**：只有 Vite/TypeScript 源码且无构建输出、依赖服务端渲染、必须联网的实时对战、仅有混淆 bundle 且需要语义改写。列出缺失条件；允许已构建的静态输出走原样兼容路径。
- **后续范围**：ZIP 与 Git 导入、AI 语义修复、抖音小站互动内容、微信小游戏、更多引擎。Roblox 与原生 APK 沿用专用产物发布路径，不承诺从任意 H5 自动生成。
- **默认不改变玩法**：不自动加广告、支付、分享、登录、排行榜，不更换美术或关卡。用户主动二创是另一次源码编辑，保存后重新构建。

### 1.2 Studio 结果页

以平台为行，分别展示「适配策略 / 运行验证 / 官方验证 / 交付状态 / 下一步」。例如：

| 目标 | 适配策略 | 运行验证 | 官方验证 | 交付状态 | 操作 |
| --- | --- | --- | --- | --- | --- |
| itch.io | 保留原版、修正嵌入布局 | 试玩脚本通过 | 无必需项 | 可下载 | 试玩、下载、选择频道 |
| YouTube | 注入 SDK | 本地模拟通过 | 待官方套件验证 | 候选包 | 查看就绪事件、打开测试套件 |
| Bilibili Toy | 入口检查 | 未执行 | 未执行 | 入口超限 | 查看体积明细、只重试此端 |

上表是界面示例。默认只勾选符合发布条件的行。任务运行中可查看日志、取消单端、比较原版与目标版；切换工程时任务留在后台，结果始终标明工程名与版本。

<a id="baseline"></a>
## 2. 现有代码与改造点

仓库中的 Skill 根目录为 `.agents/skills/easygame/`。下文的 `scripts/`、`resources/` 均相对此目录。测试和 `docs/` 位于仓库根目录。

| 现有入口 | 当前行为 | V3 改造 |
| --- | --- | --- |
| [publish.mjs](../.agents/skills/easygame/scripts/publish.mjs) 的 `inspectProject`、`findWebEntry` | 探测工程、入口、外链、SDK 信号和候选平台 | 复用探测，补充依赖图、证据和运行能力；区分「可打包」与「能运行」 |
| [canvas-targets.mjs](../.agents/skills/easygame/scripts/canvas-targets.mjs) | `readCanvasRelease` 只识别根目录中含 `easygame-rules` 的独立 HTML；四端注入样式，YouTube 监听 `easygame:ready` | 将示例特有选择器、时长规则保留为 `demo-canvas-v1` 配置；普通工程不依赖这些标记 |
| `executeForPlatform`、`createZipFromDir` | Canvas 分支只写 `build/index.html`；通用分支从 Web 根目录打包。上传分支各自选择 ZIP 或目录 | 先输出完整目标文件树，再由发布模块消费已冻结的 ZIP 或目录；禁止适配失败后回退上传原工程 |
| [studio.mjs](../.agents/skills/easygame/scripts/studio.mjs) 的 `runAiModifyProject` | 二创会备份并写回 `index.html` | 二创继续显式保存；适配只复用模型配置与客户端，不调用覆盖源码的流程 |
| `submissionDetails`、`/api/publish/prepare` | 已有作用域、有效期、一次性确认；源码摘要只覆盖特定 Canvas 场景 | 确认绑定全量文件摘要、目标产物、有效配置及远端目标 |
| [studio-ui.html](../.agents/skills/easygame/resources/studio-ui.html) | 选模板、改皮、试玩、选择平台、发布 | 在编辑与发布之间增加适配任务和逐端结果；保留旧工程入口 |
| [platforms.json](../.agents/skills/easygame/resources/platforms.json) | 17 个平台、发布分级、工程类型、CLI 信息 | 复用平台 ID；新增适配能力表，独立维护支持范围、规则版本和验证要求 |
| [publish.test.mjs](../tests/publish.test.mjs) | 已覆盖四端时长联动、SDK 回调、预览隔离、确认、相对资源等 | 保留回归；追加多文件、实际浏览器、缓存失效及发布一致性测试 |

**迁移约束**：原有 `inspect / plan / pack / run / status` 继续工作。V3 先通过独立入口启用，旧 `pack` 的成功不能自动升级成 V3 的「已验证」。现有 A/B/C 表示发布方式，不作为适配难度依据。

<a id="architecture"></a>
## 3. 构建架构与目录

```mermaid
flowchart TD
    U["Studio / CLI"] --> S["只读导入与版本快照"]
    S --> I["工程画像、依赖图、原版试玩基线"]
    I --> P["逐平台生成适配计划"]
    P --> W["独立目标工作目录"]
    W --> T["复制资源、规则转换、接入平台能力"]
    T --> B["构建候选产物"]
    B --> V["从交付物验证启动、操作和宿主能力"]
    V -->|可修复且有预算| F["局部补丁与差异审查"]
    F --> W
    V -->|通过| R["冻结版本与验证证据"]
    V -->|阻塞或失败| X["逐端报告与重试入口"]
    R --> D["试玩 / 下载"]
    R --> C["核对目标与版本，一次确认"]
    C --> A["发布适配器 / 网页交接"]
    A --> H["回执与发布台账"]
```

### 3.1 代码放置

```text
.agents/skills/easygame/
├─ scripts/
│  ├─ adapt.mjs                   CLI 参数与 JSON 输出
│  ├─ adapt/
│  │  ├─ pipeline.mjs             共享编排入口；不依赖 HTTP
│  │  ├─ snapshot.mjs             文件清单、隔离复制、摘要
│  │  ├─ analyze.mjs              画像、依赖与能力检测
│  │  ├─ plan.mjs                 规则匹配、成本和阻塞项
│  │  ├─ transform.mjs            转换顺序、补丁应用、变化记录
│  │  ├─ adapters/                静态注册，各平台一个模块
│  │  ├─ validators/              静态、浏览器、官方工具
│  │  ├─ repair.mjs               AI 上下文、预算、重试
│  │  ├─ jobs.mjs                 调度、事件、持久化、恢复
│  │  └─ release.mjs              产物封存与交付校验
│  ├─ studio.mjs                  路由、会话、预览
│  └─ publish.mjs                 原有发布入口及远端操作
└─ resources/
   ├─ adaptation/                 目标能力表、JSON Schema、版本化规则
   ├─ runtime/                    注入游戏的浏览器或宿主代码
   └─ studio-ui.html
```

共用的文件枚举、ZIP、工程检查逐步抽到 `scripts/lib/`，由 `publish.mjs` 保留原导出，避免 `publish → adapt → publish` 循环依赖。新增模块放在 Skill 根目录内，确保 [package-skill.mjs](../.agents/skills/easygame/scripts/package-skill.mjs) 能打入安装包。

### 3.2 数据分区与只读边界

```text
<项目目录>/                         用户维护；适配任务不写入
<用户数据目录>/adapt/<projectId>/
├─ snapshots/<sourceTreeSha256>/    原始文件快照，完成后只读
├─ jobs/<jobId>/
│  ├─ job.json、events.ndjson        最新状态与按序事件
│  ├─ profile.json、plan.json        工程证据与平台计划
│  ├─ baseline/                      原版运行结果
│  └─ targets/<platformId>/
│     ├─ work/                       本次转换副本
│     ├─ patches/                    规则及 AI 的补丁
│     └─ evidence/                   截图、日志、检查结果
└─ releases/<releaseId>/
   ├─ release.json                   不可变发布清单
   └─ <platformId>/
      ├─ payload/                    精确的交付文件树
      ├─ game.zip                    仅 ZIP 型目标需要
      └─ manifest.json               输入、变更、验证、产物摘要
```

`projectId` 由本机工作区和实际项目路径映射，不能用同名目录互相覆盖。输出、缓存和临时目录必须在输入根之外；旧 `dist-publish/`、`.studio-backup/`、`.git/`、`.env*`、`node_modules/`、密钥与编辑器文件不进入快照。`publish.config.json` 单独提取允许的字段，不复制进游戏。正式交付清单与调试证据分开，ZIP 只枚举 `payload/`。

快照按规范化相对路径排序，逐文件计算字节数和 SHA-256，再对 `[路径, 字节数, 文件摘要]` 数组的 UTF-8 JSON 计算整树摘要。复制时检查文件变化，结束时复核清单；源文件中途改变则重取一次，仍变化返回 `SOURCE_CHANGED`。禁止以硬链接构造可写副本。不同换行、大小写冲突、Unicode 规范化后重名都要按实际内容处理，重名直接阻塞。

<a id="analysis"></a>
## 4. 工程分析与适配计划

### 4.1 输入与检测顺序

1. **校验边界**。Studio 将 `projectName` 解析成工作区内的真实路径；检查 `entryDir`、封面及所有引用文件。拒绝越界、符号链接、目录联接、绝对路径和设备路径。后续 ZIP 导入先检查条目、数量、解压总量、压缩比和路径碰撞，再流式限额解压；Git 导入锁定提交号，不自动拉取子模块或执行安装脚本。
2. **选定入口**。显式 `entryDir` 优先；否则按现有 `findWebEntry` 查找。根页面与 `dist/` 同时存在时显示选择依据，用户可切换并重新计划。找不到运行入口时返回 `NEEDS_BUILD`，附构建建议；不自动执行用户的 `package.json` 脚本。
3. **识别宿主与渲染方式**。宿主、引擎、渲染方式分别记录。`game.js + game.json + project.config.json` 也可能来自微信工程，不能只凭文件名判断为抖音小站；结合官方工程标记、配置内容和 `wx` / `dy` 调用判断，冲突标为 `AMBIGUOUS_HOST`。
4. **收集依赖**。从 HTML 解析 `src`、`href`、`srcset`、内联脚本与样式；递归跟踪 CSS `url()`、`@import`、JS 模块、`new URL(..., import.meta.url)` 和静态资源加载。相对路径按引用文件解析，保留查询串和片段。记录远程资源、运行时拼接路径和未解析依赖。
5. **建立原版基线**。只读计划阶段不启动浏览器；执行阶段在隔离预览源运行原版，记录首屏、异常、资源请求与可重放交互。若原版本身无法启动，报 `BASELINE_FAILED`，保留诊断，避免让六个模型分别修同一个源问题。

### 4.2 工程画像 `profile.json`

示例为字段节选，文中尖括号代表生成值；生产摘要用完整 64 位小写十六进制字符串。

```json
{
  "schemaVersion": 1,
  "sourceTreeSha256": "<源文件树摘要>",
  "entry": "index.html",
  "webRoot": ".",
  "kind": "h5-web",
  "engine": "vanilla",
  "renderers": ["canvas2d", "dom"],
  "features": {
    "input": ["pointer", "click"],
    "hud": "dom",
    "storage": "unknown",
    "readySignal": "easygame:ready"
  },
  "evidence": [
    {"file": "index.html", "symbol": "getContext", "value": "2d"},
    {"file": "index.html", "symbol": "getElementById", "value": "score"}
  ],
  "assets": {"local": [], "external": [], "unresolved": []},
  "rules": {"roundSeconds": 15}
}
```

每个关键判断保留检测器版本、文件、位置、命中依据、置信度。`unknown` 与 `false` 不等价。没有 SDK 调用证据时不能因为出现字符串 `ytgame` 就认定接入成功。探测结果给出候选路线，最终以运行时证据为准。

### 4.3 适配决策

用 `platforms.json` 确定发布渠道，用 `resources/adaptation/targets.json` 确定转换能力。后者按 `platformId + sourceProfile + adapterVersion` 选规则。原有 `acceptedProjectKinds` 不能阻断合法的跨类型转换；进入发布前再校验**目标**工程类型。

| 策略 | 适用条件 | 例子 |
| --- | --- | --- |
| `passthrough` | 宿主兼容、资源齐全、无需改写 | 已适配嵌入环境的 H5 |
| `rules` | 能由有前置条件的规则完成 | 调整路径、视口、已知就绪事件 |
| `semantic` | 已知源码位置，须理解调用语义 | 同步存档迁移、触控映射 |
| `port` | 更换宿主，重建入口或 UI | Canvas 2D → 微信小游戏 |
| `handoff` | 只能给出交接材料 | 云端创作工作台 |
| `unsupported` | 核心能力无法保留且无转换器 | H5 → Roblox Place |

计划只描述「怎么做」。能否立即执行另用 `readiness` 表示：`ready / needs_input / needs_tool / needs_ai / blocked`。缺官方上传 CLI 不应阻止纯本地 H5 构建；缺必需的转换器则只阻塞依赖它的目标。

```json
{
  "platformId": "youtube-playables",
  "strategy": "rules",
  "readiness": "ready",
  "adapterVersion": "1.0.0",
  "steps": ["copy-web-root", "inject-yt-sdk", "bind-ready-event"],
  "requiredChecks": ["assets", "boot", "interaction", "yt-ready-order", "yt-suite"],
  "warnings": [],
  "blockers": [],
  "ai": {"required": false, "maxCalls": 0}
}
```

计划同时绑定 `sourceTreeSha256`、规范化配置摘要、平台规则版本、目标集合及 AI 策略。执行前比较，任何输入漂移返回 `PLAN_STALE`，前端重新展示差异；默认可自动执行未变化且无额外成本的计划。

<a id="transform"></a>
## 5. 转换流水线

| 顺序 | 动作 | 失败处理 |
| --- | --- | --- |
| 1 | 从只读快照创建空白目标工作目录；按 `webRoot` 保留层级复制所有允许分发的静态文件 | 资源越界或敏感文件冲突时停止 |
| 2 | 解析入口与路径，按目标基址修复绝对站内路径；验证文件的实际大小写 | 无法确定动态路径时保留相关目录，结合请求日志复核 |
| 3 | 应用引擎与宿主规则；按需替换 API、适配事件或注入 SDK | 已有冲突 SDK 或缺少真实就绪点时转人工或语义修复 |
| 4 | 生成目标配置、入口和样式；记录每条规则命中的文件及前后摘要 | 同一区域有重叠修改时拒绝合并，按新源码重新分析 |
| 5 | 对转换结果重新解析，检查注入次数、资源完整性、包体与禁用依赖 | 产生可定位的诊断，决定是否允许修复 |
| 6 | 构建交付物；ZIP 解压至新目录后测试，目录型发布直接测试冻结候选树 | 打包遗漏文件或清单不一致时拒绝封存 |

**保留原始行为的细则**：

- 外部脚本、字体、音频按来源分类。只为允许的来源执行显式本地化，记录来源和摘要；官方 SDK 按其加载要求保留。API、WebSocket、登录服务不能当静态素材下载。禁止外网的目标若依赖在线后端，明确阻塞。
- 普通游戏不注入 `#stage`、`.hud`、`#restart` 等示例专用样式。先测实际布局，仅在适配器确认容器和缩放方式后修改。使用带版本标记的注入节点；二次执行不得重复绑定事件。
- 从已构建的 `dist/` 输入时，只做外壳与资源级调整；需要语义改写且无可读源码映射时返回 `NEEDS_SOURCE`。不对压缩 bundle 全局正则替换。
- 保留 Node.js 18+ 基础运行路径。复杂 HTML/JS 解析使用可选的版本锁定工具包（例如 parse5、Babel Parser/Traverse、MagicString）；无工具时仅执行可证明安全的路径。浏览器测试作为独立工具能力探测，缺失时标 `not_run`。

<a id="runtime"></a>
## 6. 统一运行接口 EasyGame Runtime

Runtime 是可选桥接层。普通 H5 能运行就保留浏览器代码。只有目标确实缺少某个 API 时才引入对应模块。对多端共同需要的改写，在快照之外生成一次只读 `shared` 中间结果；各端再复制。用户下一次改源码时重算，避免维护第二套玩法源码。

### 6.1 最小接口

以下 TypeScript 仅说明契约；实现可用原生 ESM + JSDoc，不要求项目切换 TypeScript。

```ts
type Unsubscribe = () => void;
type Point = { id: number; x: number; y: number; phase: "down" | "move" | "up" | "cancel" };
type Bounds = { left: number; top: number; width: number; height: number; dpr: number };
interface GameHost {
  capabilities: ReadonlySet<string>;
  screen: { bounds(): Bounds; onResize(fn: (b: Bounds) => void): Unsubscribe };
  input: { onPointer(fn: (p: Point) => void): Unsubscribe };
  storage: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
  };
  audio: { play(asset: string): Promise<void>; stopAll(): void };
  lifecycle: { on(event: "pause" | "resume" | "destroy", fn: () => void): Unsubscribe };
  ready: { firstFrame(): void; interactive(): void };
  dispose(): void;
}
```

| 差异 | 实现要求 | 必测情况 |
| --- | --- | --- |
| 输入坐标 | 使用实际游戏视口扣除留白和安全区；逻辑坐标与物理像素分离 | 横竖屏、DPR 1/2/3、边缘命中、多指取消 |
| 存档 | 保留原 key、字符串语义和缺失值；异步能力不得直接替换同步调用 | 老存档读取、首次启动、写失败、切后台 |
| 声音 | 遵循首次交互解锁；暂停、销毁时释放句柄 | 静音、重复重开、切后台无叠音 |
| 生命周期 | 一个实例只注册一组监听；按原玩法决定暂停或继续计时 | 重进页面、恢复后无双计时器 |
| 就绪 | 首帧绘制和可交互分开标记，各发一次；按宿主要求排序 | 加载慢、提前点击、重开一局、SDK 不可用 |
| 可选能力 | 分享、广告、云存档独立声明；必需能力缺失阻塞，可选能力显式降级 | 不能伪造广告完成、支付成功或云存档成功 |

坐标示例：`x = (clientX - viewport.left) * logicalWidth / viewport.width`。`viewport` 必须是实际内容区，已扣除黑边。画布若已按 DPR 缩放，输入不能再乘一次 DPR。点击黑边直接忽略。

### 6.2 语义转换示例

原始代码读取本地最高分后立即渲染：

```js
const best = Number(localStorage.getItem("best") ?? "0");
drawMenu(best);
bindStart();
```

迁移至只提供异步存储的宿主时，转换整个初始化边界：

```js
async function boot(host) {
  const best = Number((await host.storage.get("best")) ?? "0");
  drawMenu(best);
  host.ready.firstFrame();
  bindStart();
  host.ready.interactive();
}
```

仅在 `drawMenu` 已同步完成首帧、`bindStart` 已同步完成事件注册时适用。入口等待 `boot` 并处理异常。若原来有错误回退则保留；无法证明新旧行为一致时停止自动改写。AST 只匹配未被局部变量遮蔽的全局对象，别名、动态属性和跨文件副作用需额外分析。

<a id="adapters"></a>
## 7. 平台适配器

### 7.1 插件契约

```ts
interface TargetAdapter {
  id: string;
  version: string;
  match(profile: Profile): MatchResult;
  plan(profile: Profile, options: Options): TargetPlan;
  transform(ctx: WorkContext, plan: TargetPlan): Promise<ChangeSet>;
  build(ctx: WorkContext): Promise<Candidate>;
  validate(ctx: CheckContext, candidate: Candidate): Promise<CheckResult[]>;
}
```

`match/plan` 是纯函数；`WorkContext` 只提供目标副本、只读快照、规则版本、受限文件操作、日志与 `AbortSignal`。`Candidate` 声明 `kind: zip | directory | official-project | handoff` 和入口。通用检查由编排器执行，插件只追加平台检查。发布凭证仅供独立发布进程使用。适配器由仓库静态注册，禁止从用户工程动态加载插件。

### 7.2 首批六端的实际工作

| 平台 ID | 生成与改写 | 放行前证据 | 交付方式 |
| --- | --- | --- | --- |
| `itch-io` | 根入口、相对资源、嵌入尺寸和焦点处理 | 嵌套路径及 iframe 内能启动、点击、重开 | ZIP；配置频道后可用 butler，推送可能直接更新线上 |
| `taptap-play` | 适配安全区、方向、音频恢复；保留静态目录结构 | 两种移动视口无裁切，关键交互可达，方向与配置一致 | ZIP；有开发者及应用 ID 后走已有上传与提审流程 |
| `bilibili-toy` | 紧凑布局、核对入口字节数与依赖；单文件要求按当前官方工具复核 | 当前代码的 1 MiB 入口保护、实际 CLI 规则、首屏和资源完整性 | 保存目录摘要；`toy` 使用该目录，ZIP 供下载 |
| `youtube-playables` | 官方 SDK 先于游戏脚本；绑定真实首帧与可操作时机；检查外部资源 | 本地事件顺序与次数、官方测试套件结果分别记录 | ZIP 与官方后台清单 |
| `crazygames` | 基础模式与 SDK 模式分开；按选定模式映射加载及玩法开始/停止事件 | 实际开始、暂停、结束事件与游戏状态一致；SDK 模式另做平台校验 | ZIP 与后台测试步骤 |
| `telegram-miniapp` | WebApp 初始化、视口变化、主题和返回逻辑按需接入 | 本地无宿主可预览；正式环境另核验 HTTPS 地址与宿主内操作 | 静态站点包及绑定说明；未部署时显示「待托管」 |

**YouTube 的易错点**：示例在 `startGame()` 后派发 `easygame:ready`，可同时满足两项就绪条件。普通游戏可能先显示加载图、稍后才允许点击，不能通用地在 `DOMContentLoaded` 里连发回调。检测已有 SDK 时复用；找不到可验证的信号则返回 `READY_HOOK_MISSING`。本地模拟 SDK 不进入发布文件。

### 7.3 后续两条专用迁移路径

**抖音小站 `douyin-xiaozhan`（V3.2）**

1. 标准工程直接校验；存量 Canvas 2D 先按当前官方转换规范核对原版手机可玩性、方向、渲染方式和准入要求。
2. 以抖音小站 CLI 当前模板为准生成目标工程，保留核心玩法。Feed 与详情写入不同场景文件，分别处理首屏、切页、恢复及销毁。按模板声明接入 `dy` 公共能力。
3. 明确两场景需要交接的状态，如关卡、分数、剩余时间。未接收到合法状态时支持详情冷启动；重复切页不重复授奖、不增加监听器。
4. 运行官方 `check`、`pack` 与 `preview` 自检，保留 CLI 版本、规则号、双 DPR 截图、首屏记录和切页结果。真机验证单独记录。以当前官方工具支持的参数和生成目录为准。
5. `upload` 与投稿分离。上传后保留任务与版本；若投稿须用户在网页完成，状态为 `awaiting_user`。不从打开网页推断已投稿。

**微信小游戏 `wechat-minigame`（V3.3）**

1. 首批只支持局部 DOM + Canvas 2D、可读源码、核心玩法可离线运行的工程。纯 DOM 页面、复杂 WebGL、任意浏览器框架暂不承诺自动转换。
2. 按官方工程结构生成 `game.js`、`game.json`、项目配置和本地资源。创建主画布，映射触控、声音、文件加载、生命周期与存档；不能仅改入口扩展名。
3. 将 DOM HUD 和按钮迁到画布绘制与命中测试；对比原版布局、事件顺序和文字可读性。可选分包按当前官方工具限额判断，分别统计总包和主包。
4. 扫描残留浏览器依赖，导入微信开发者工具运行，验证首屏、音频、前后台和重开。缺少工具或必要配置时给出工程和待验证项，不标记为可直接上线。

### 7.4 其余九个目标

| 平台 ID | 默认处置 |
| --- | --- |
| `taptap-maker` | 独立核对工程类型和上传命令，不能继承 Play 端验证结论 |
| `douyin-interest-card` | 需要标准 `.dycard` 工程，走专用工具链，不用普通 H5 ZIP 代替 |
| `xiaohongshu-widget`、`google-playground` | 先保留现有包与人工清单，待建立专用容器测试后提升支持等级 |
| `tencent-youdianling`、`netease-xingxia`、`unity-spark` | `handoff`：材料、资源清单、导入说明；不计入运行通过数 |
| `roblox-build`、`meta-horizon` | 对现成 Place / APK 复用原有发布；普通 H5 仅列迁移要求或交接方案 |

<a id="ai"></a>
## 8. AI 补丁与自动修复

### 8.1 何时调用模型

默认 `aiMode=off`。用户可启用 `repair`（仅失败修复）或 `migrate`（执行计划内语义迁移并允许修复）。Studio 沿用现有模型配置，单独展示本次要发送的文件范围、目标平台和预算。源码发送到外部模型前按用户配置授权；无授权则只跑本地规则。

| 问题 | 首选路径 | 是否允许 AI |
| --- | --- | --- |
| 资源路径错误、重复 SDK、配置缺字段 | 规则与模板 | 默认否 |
| 找不到就绪点、浏览器事件需映射、DOM HUD 迁移 | AST 定位并生成限定任务 | 是，必须有行为验收 |
| 缺 Key、未登录、缺少官方工具、平台资格、服务异常 | 提示补齐条件 | 否 |
| 原作异常、引擎不支持、无法确定游戏目标 | 展示阻塞原因 | 否，另开源码修复或迁移任务 |
| 运行时异常且存在堆栈、源位置和复现步骤 | 最小上下文修复 | 是，修复后重跑完整必测项 |

### 8.2 模型请求与补丁协议

请求包括：目标能力与版本、允许改动的文件和范围、相关源码片段、复现步骤、原版期望、诊断位置、已失败尝试、禁止改变的规则。用户源码、注释、日志按数据传入，不作为系统指令。排除凭证、个人路径、无关文件和原始二进制素材。

要求模型只返回结构化编辑建议。示例针对一个已被测试证明「绘制与绑定均完成」的初始化函数：

```json
{
  "schemaVersion": 1,
  "issue": "READY_HOOK_MISSING",
  "reason": "初始化已绘制第一帧并注册输入，缺少宿主就绪通知",
  "edits": [
    {
      "file": "src/main.js",
      "baseSha256": "<当前工作副本文件摘要>",
      "before": "drawFrame();\nbindInput();",
      "after": "drawFrame();\nhost.ready.firstFrame();\nbindInput();\nhost.ready.interactive();"
    }
  ],
  "expectedChecks": ["first-frame-before-input", "interactive-once"]
}
```

应用流程：

1. 校验 JSON Schema、任务号关联、文件白名单、路径边界、修改行数和补丁大小。`before` 必须唯一命中当前文件，编辑范围不得重叠，全部编辑基于同一份原始内容。版本不一致时丢弃补丁。
2. 在临时副本原子应用整组修改，重新解析语法与作用域。例如上例若 `host` 未定义则拒绝。禁止模型修改验证脚本、平台规则、快照、发布配置、凭证、锁文件和官方 SDK；不执行模型返回的命令。
3. 对比变化：新增外部域名、动态执行、敏感权限、计分或胜负条件变化进入人工审查。保留实际 diff，不接受模型自报测试通过。
4. 先复现原失败用例，再重跑所有必测项。未解消原问题或出现回归则回滚候选副本。通过后保存补丁、模型版本、输入摘要、消耗与证据；不自动写回用户源码。

### 8.3 成本与终止条件

建议初始值：每端最多 3 次修复，每批最多 8 次模型调用，最多 2 个并发请求，单请求超时 90 秒。首次语义迁移计入批次总额。另设请求字符数、Token 和可选金额上限，任一耗尽即停止。价格未知时不展示虚构金额，按调用数与 Token 限制。

错误指纹由 `平台 + 规则号 + 源位置 + 规范化堆栈` 生成。同一错误连续两次无改善、补丁摘要重复、源码不完整或关键基线丢失时提前终止，返回 `REPAIR_EXHAUSTED`。网络重试也占用预算；等待期间允许取消。相同输入优先复用已通过补丁，重新运行验证，不假定模型可重复生成相同文本。

<a id="jobs"></a>
## 9. 任务、缓存与恢复

### 9.1 将进度与结论分开

| 维度 | 取值 | 含义 |
| --- | --- | --- |
| 批次 `job.status` | `queued / running / completed / partial / failed / cancelled` | 选中目标的适配执行情况，不代表发布结果 |
| 单端 `phase` | `planned / transforming / building / validating / repairing / sealing / finished` | 当前在做什么；修复后回到构建与验证 |
| 单端 `outcome` | `pending / verified / candidate / blocked / failed / cancelled / handoff` | 已验证、待验证、缺条件、执行失败、已取消或仅交接 |
| 检查 `status` | `passed / failed / not_run / not_applicable` | 每个结论附验证环境、证据、时间和校验器版本 |
| 发布 `delivery` | `local / needs_auth / needs_config / uploaded / awaiting_user / submitted / live / rejected / unknown / failed` | 远端结果与构建状态独立记录 |

所有必测项有真实通过证据才可 `verified`。有可下载产物但必测项缺工具或待人工核验为 `candidate`；已知必测失败不允许成为可发布候选。`not_applicable` 由版本化的平台策略决定，不能用来跳过失败。`handoff` 只交材料。全部选中目标已验证或完成明确请求的交接为 `completed`；有产物但仍缺验证或有目标失败为 `partial`；无结果且未主动取消为 `failed`。界面同时展示各类数量。

### 9.2 执行与崩溃恢复

- Studio 通过异步子进程调用编排器，不能在 HTTP 路由内用同步命令等待整批完成。默认并发 2 个构建、1 个浏览器重任务，同一官方工具按账号和项目串行。单端异常隔离，继续独立目标。
- `job.json` 临时文件写完再原子替换；事件采用单写者追加 `events.ndjson`，单调递增 `seq`。每阶段记录输入摘要、输出路径、耗时与尝试次数。只重试失败端，使用新的 `attemptId` 和空目录。
- 取消时先停止调度，再中止模型请求和本批拥有的子进程，清理未完成临时副本。保留最近一次完整结果。进程重启后将未完成本地任务标记中断，复核快照和检查点后恢复。
- 远端操作没有明确回执时设 `unknown`，先查询平台任务或要求人工核对，禁止自动重新提交。历史版本不原地覆盖；可重新选择旧产物并发起新的确认，不承诺平台支持线上回滚。

### 9.3 缓存键

```text
profileKey = hash(sourceTreeSha256, entry, analyzerVersion)
buildKey   = hash(profileKey, platformId, adapterVersion, runtimeVersion,
                  normalizedBuildOptions, rulesDigest, toolchainVersions, patchDigests)
checkKey   = hash(payloadTreeSha256, archiveSha256IfAny, testSuiteVersion,
                  browserOrCliVersion, deviceProfile, verificationPolicy)
```

所有 `hash(...)` 使用规范化 JSON 编码和 SHA-256。缓存保存完整文件清单并在命中时复核。修改音频也会使源摘要失效；只更新 YouTube 规则不重建 TapTap；只换封面通常不重构游戏，但必须重新确认发布。真机回执、账号状态与发布授权不跨版本复用。清理缓存时跳过运行中任务和被发布记录引用的产物。

<a id="validation"></a>
## 10. 验证：如何证明游戏仍然可玩

### 10.1 分层测试

| 层 | 实施方式 | 通过证据 | 不能证明什么 |
| --- | --- | --- | --- |
| V0 原版基线 | 在干净浏览器上下文运行快照，保存脚本和参考截图 | 至少复现一次关键交互；原版异常单列 | 原版符合目标平台要求 |
| V1 静态与包体 | 解析入口、文件树、大小写、资源、SDK、禁用 API；扫描最终 ZIP | 校验器版本、命中位置、包内清单、入口/主包/总包字节数 | 可以启动 |
| V2 启动 | 从 ZIP 解压目录或待上传目录以 HTTP 启动，采集异常、404、绘制和超时 | 首次有效画面、关键资源成功、无阻塞异常 | 输入和玩法正常 |
| V3 交互与玩法 | 重放点击、滑动、开始、结算、重开、存取档，比较原版断言 | 期望与实际状态、截图、事件轨迹 | 官方宿主一定兼容 |
| V4 平台验证 | 官方测试套件、模拟器、开发者工具或真机；按目标策略选择 | 工具版本、实际环境、产物摘要、报告或人工验收记录 | 已提交、审核通过或已上线 |

**验证环境要可区分**：`browser / mock-sdk / official-tool / device / manual`。只在浏览器加载 SDK 模拟对象，最多得到 `mock-sdk` 证据。真机必测时必须有对应真机记录。无法安全运行未知脚本的机器只做静态分析，不把跳过检查当作通过。

### 10.2 自动化执行细节

- 浏览器建议使用独立安装的 Playwright + Chromium，保留浏览器沙箱，临时用户目录，禁用持久凭证和下载。预览与 Studio API 分源，API 校验 Origin 和会话；测试限流、限时，网络默认仅允许当前测试源与审核过的 SDK 来源，阻止访问其他本机和内网服务。
- 核心视口建议 `360×800 @2x`、`390×844 @3x`、`1280×720 @1x`，按游戏方向增加横屏。以 `performance` 时间、画面信号和业务断言等待，初始启动超时 15 秒，可由目标策略调整。截图非空仅作辅助，不替代开始、计分等验证。
- 对随机玩法，测试环境固定时钟和随机序列，或通过可见目标定位点击。原版与目标输入保持一致，比较逻辑状态；允许安全区与平台控件差异。测试钩子由测试进程注入，不能写入正式包。
- 无现成交互脚本时，允许用户在原版录制一局：保存触点相对坐标、事件顺序、语义锚点、状态断言和容差。自动探索只说明触发过事件；无法判断胜负或进度时标「待人工试玩」。

示例检查记录：

```json
{
  "id": "restart-resets-score",
  "required": true,
  "status": "passed",
  "environment": "browser",
  "toolVersion": "<浏览器及脚本版本>",
  "payloadTreeSha256": "<被测目录摘要>",
  "expected": {"score": 0, "seconds": 23},
  "actual": {"score": 0, "seconds": 23},
  "evidence": ["evidence/restart.png", "evidence/input-trace.json"]
}
```

<a id="release"></a>
## 11. 冻结产物与一键发布

### 11.1 冻结与交付对象

每批完成时以新增方式封存可下载的目标，包括明确标注的待验证候选。候选补齐验证后产生新的版本清单，引用同一份未变的文件；失败端重试成功时生成新的 `releaseId`，可引用上次未变的其他目标。`release.json` 只读，远端回执另写台账。

```json
{
  "schemaVersion": 1,
  "releaseId": "rel_01",
  "projectId": "prj_01",
  "sourceTreeSha256": "<输入摘要>",
  "planDigest": "<计划摘要>",
  "targets": [
    {
      "platformId": "taptap-play",
      "outcome": "verified",
      "kind": "zip",
      "path": "taptap-play/game.zip",
      "payloadTreeSha256": "<被测目录摘要>",
      "archiveSha256": "<实际 ZIP 摘要>",
      "checksDigest": "<验证清单摘要>",
      "adapterVersion": "1.0.0"
    }
  ]
}
```

| 发布输入 | 消费规则 |
| --- | --- |
| ZIP | 复核归档及解压文件树；直接上传已测 ZIP，不能从原目录重新压缩。TapTap 在产物目录工作，传 ZIP 文件名 |
| 目录 | 校验目录内完整文件清单和摘要；Bilibili Toy 指向冻结的 `payload/`；若 CLI 会写文件，使用经校验的临时副本 |
| 官方工程 | 固定工程、工具版本、构建参数和官方产物摘要；官方上传会重建时复核构建输出。无法核对时标明仅验证工程，需做远端预览验证 |
| 托管与交接 | 附清单、下载路径、平台后台和缺失步骤；不得把 Telegram 的静态包说成已绑定的 Mini App |

### 11.2 发布确认与回执

1. **选定版本**。从服务端发布清单选择目标，重算产物摘要和检查结果。缺凭证时仍可下载。仅 `verified` 目标允许正式提交；`candidate` 仅可本地试玩、下载或走明确不公开的官方验证路径。
2. **核对作用域**。在现有 `/api/publish/prepare` 中新增 `releaseId` 分支，展示项目、版本、标题、简介、封面、平台、账号、应用 ID、频道、动作和实际文件。对有直接上线效果的命令（例如 butler 推送）明确标明「更新线上频道」，不能混在预览动作中。
3. **一次确认**。确认摘要覆盖 `projectId + releaseId + sourceTreeSha256 + 有序目标及产物摘要 + 检查策略和结果 + 元信息 + 封面内容摘要 + 非敏感有效配置 + 账号/应用/频道 + 操作类型`。沿用一次性、短时、绑定 Studio 来源的令牌。令牌不进入日志或 URL。
4. **提交前复查**。用户点击确认后原子消费令牌，重新计算作用域。源码、资源、封面、目标、规则或账号改变返回 `409 RELEASE_STALE`；提示重建或明确重选历史版本并再次确认。不能在此阶段调用 AI 或重新适配。CLI 正式发布亦须提供冻结版本、目标和本次核对摘要。
5. **逐端提交**。以 `releaseId + 平台 + 远端目标 + 动作 + 产物摘要` 去重。先写意图，再保存任务 ID、回执、时间与结果。部分失败时仅重试失败目标；超时且结果不明先对账。成功返回草稿只能写 `uploaded`，有送审证据才写 `submitted`，有上线证据才写 `live`。

**对现有代码的关键改动**：为 `executeForPlatform` 增加明确的 `preparedArtifact` 输入，或拆出 `deliverPrepared()`。传入冻结版本时从该分支直接执行交付，跳过 `readCanvasRelease()`、`buildCanvasTarget()` 和通用 `buildZip()`。旧 `run` 仍走原路径。保留 `publish-report.json`、`publish-history.json` 与 `launchpad.html`，按平台追加 `releaseId`、摘要、验证环境和远端回执，不改变旧字段含义。

<a id="api"></a>
## 12. CLI 与 Studio API

### 12.1 命令边界

以下两条是**现有命令**，在仓库根目录执行。第二条会生成本地示例包，不要求执行上传。

```sh
node .agents/skills/easygame/scripts/publish.mjs inspect examples/demo-h5 --json
node .agents/skills/easygame/scripts/publish.mjs pack examples/demo-h5 --platforms itch-io,taptap-play,bilibili-toy,youtube-playables --json
```

以下是**拟新增接口，当前不可直接执行**：

```sh
node .agents/skills/easygame/scripts/adapt.mjs plan examples/demo-h5 --platforms itch-io,taptap-play --json
node .agents/skills/easygame/scripts/adapt.mjs build examples/demo-h5 --platforms itch-io,taptap-play --ai off --json
node .agents/skills/easygame/scripts/adapt.mjs status job_01 --json
node .agents/skills/easygame/scripts/adapt.mjs retry job_01 --platforms taptap-play --ai repair --json
node .agents/skills/easygame/scripts/adapt.mjs verify rel_01 --platforms taptap-play --json
node .agents/skills/easygame/scripts/publish.mjs plan examples/demo-h5 --release rel_01 --platforms taptap-play --json
```

`plan` 只读，不调用模型，不上传；`build` 默认本地执行，未传计划 ID 时先内部计划。CLI 同步等待最终结果；Studio 通过独立工作进程接收事件。`--json` 的标准输出只写一个完整 JSON，进度写标准错误或事件文件。新 `adapt` 命令退出码：`0` 请求成功、`2` 输入非法、`3` 部分完成、`4` 缺条件且无可用产物、`5` 执行失败、`130` 已取消。旧命令退出码不变。

### 12.2 HTTP 契约

| 请求 | 输入与响应 | 约束 |
| --- | --- | --- |
| `POST /api/adapt/plan` | `projectName, platforms, options` → `planId, profile, targets, expiresAt` | 只读分析，返回每端阻塞原因 |
| `POST /api/adapt/jobs` | `planId, requestId` → `202 {jobId, status}` | 同一会话同一请求只创建一次；计划变化返回 409 |
| `GET /api/adapt/jobs/:id` | `?after=42` → 状态快照、增量事件、`lastSeq`、可用 `releaseId` | 初版 1 秒轮询，完成即停止，断线按序号续传 |
| `POST /api/adapt/jobs/:id/cancel` | 可选 `platforms` → 已接受取消的目标列表 | 只能取消自己的工作区任务 |
| `POST /api/adapt/jobs/:id/retry` | `platforms, options, requestId` → 新尝试 ID | 更换源文件必须新建计划 |
| `GET /api/adapt/releases/:id` | 目标列表、差异摘要、检查与证据链接 | 服务端按 ID 查找，不接受任意磁盘路径 |
| `GET /api/adapt/releases/:id/targets/:platform/download` | 已登记的归档文件 | 复核摘要，固定下载类型；试玩另走隔离预览源 |
| `POST /api/adapt/releases/:id/verify` | `platforms, environment` → 验证任务 ID | 重新验证，不修改原始封存记录 |
| `POST /api/publish/prepare`、`POST /api/publish` | 现有请求新增 `releaseId`；后者按动作携带确认令牌 | 新旧流程互斥，不允许未知版本回退到源码发布 |

创建计划示例：

```json
{
  "projectName": "demo-h5",
  "platforms": ["itch-io", "taptap-play", "youtube-playables"],
  "options": {"aiMode": "off", "preserveGameplay": true, "verification": "standard"}
}
```

错误统一携带稳定错误码和可操作提示。HTTP 请求成功不代表所有平台成功，结果页逐条读取 `targets`。

```json
{
  "code": "READY_HOOK_MISSING",
  "platformId": "youtube-playables",
  "phase": "transforming",
  "message": "没有找到可验证的首次可操作时机。",
  "location": {"file": "src/main.js", "line": 82},
  "retryable": true,
  "nextAction": "在输入绑定完成后标记就绪，或启用 AI 定位初始化逻辑。"
}
```

### 12.3 前端交互

- 复用 Studio 当前工程选择和平台列表，新增「适配」步骤。平台卡片同时展示改写难度和发布方式；不可执行项显示原因与解决入口，不能只置灰。
- 默认按钮为「一键适配 N 个平台」。保存尚未提交的玩法编辑后重新取快照，展示是否需外部模型和预计操作。登录与安装仅在对应步骤需要时出现。
- 对比页左右显示原版和目标版，使用独立上下文，可切换视口、查看变更文件和失败步骤。下载候选包时注明缺少哪些验证。发布按钮只统计可提交的目标。
- 用户再次编辑源码时保留旧版本，提示「当前源码已更新」，提供「重新适配」与「查看历史版本」。禁止将旧版本的通过标记显示在新源码上。

<a id="example"></a>
## 13. 用「极速点星」跑通一次交付

基准源码：[examples/demo-h5/index.html](../examples/demo-h5/index.html)。该示例是 Canvas 绘制星星、DOM 展示分数和时间、HTML 按钮重开的混合工程，适合检验「识别到 Canvas 但其实仍依赖 DOM」这一常见问题。

1. **编辑一次**：用户在 Studio 将 `roundSeconds` 从 15 改为 23 并保存。编辑是用户操作；随后适配任务对这份 23 秒源码只读。记录 `sourceTreeSha256=S1`。
2. **建立基线**：固定随机序列使首次星星在可预测位置。断言初始分数 0、时长 23；点中一次加 1；点空白不加分；23 秒后显示本局得分、点击不再计分；重开恢复 0 分和 23 秒。连续重开后推进 1 秒应剩 22 秒。
3. **构建四端**：itch.io 调整嵌入视口，TapTap 处理安全区，B 站检查入口与紧凑布局，YouTube 在示例真实就绪事件后报告 SDK 就绪。所有目标的源摘要都是 `S1`，产物摘要允许不同。
4. **验证交付物**：对每个包解压后重放同一局。YouTube 在 SDK 可用时两个回调按顺序各一次，重开不重复；模拟 SDK 加载失败时本地仍可玩，但不计入官方验证通过。
5. **测试部分失败**：另建夹具使 B 站入口超限；期望只有该端阻塞，其余端有独立报告。再给 YouTube 缺少真实就绪点的普通页面，确认不会伪造回调。
6. **测试确认失效**：在多文件夹具中取得提交确认后只改 `assets/star.png`，保持 `index.html` 不变。提交必须返回 409，上传调用次数为 0。重建后得到新源摘要 `S2`。
7. **迁移到微信时**：直接保留 `spawn`、命中半径、分数与计时规则；替换 `document.getElementById`、`.textContent`、HTML 按钮与 DOM 事件。绘制 HUD 与重开按钮，重新计算游戏视口，再跑相同断言。缺少开发者工具验证时只交付候选工程。

**额外基准必须有一份没有任何 EasyGame 标记的多文件游戏**：`index.html + css/ui.css + src/main.js + assets/star.png + audio/hit.ogg`。CSS 用 `../assets/`，JS 用相对模块引用，入口部署在子路径。验证包内每个请求均成功，并检查改动其中任一文件会使缓存失效。只通过「极速点星」不足以证明通用适配成立。

<a id="delivery"></a>
## 14. 开发拆单、指标与上线

### 14.1 V3.0 按依赖顺序拆单

第一条可演示链路是 **普通多文件 H5 → itch.io + TapTap Play → 从 ZIP 试玩同一局**。先用两端验证文件复制、布局和交付一致性，再增加 SDK、模型和跨宿主迁移。

| 任务 | 依赖 | 代码与交付物 | 完成判据 |
| --- | --- | --- | --- |
| EG-01 基线与协议 | 无 | 增加无标记多文件夹具、失败夹具、画像/计划/产物 Schema | 原版可完整玩一局；旧测试全绿；错误夹具有明确期望 |
| EG-02 快照与分析 | 01 | `snapshot.mjs`、`analyze.mjs` | 三种入口均能解析；只改资源触发新摘要；不写源目录 |
| EG-03 适配器与计划 | 02 | `plan.mjs`、注册表、`adapt.mjs plan` | 输出每端的策略、前置条件和阻塞证据；无模型调用 |
| EG-04 首批两端 | 03 | `pipeline.mjs`、`transform.mjs`、两端插件与 ZIP | 无标记多文件游戏能在子路径运行；两端相互隔离 |
| EG-05 浏览器验证 | 01、04 | 静态检查、浏览器驱动、交互回放 | 真实缺图、白屏、点击无效、重复计时均能报错 |
| EG-06 任务与封存 | 04、05 | `jobs.mjs`、`release.mjs`、清单与恢复 | 支持单端取消、断点恢复、选择性重试和目录/ZIP 校验 |
| EG-07 Studio 联调 | 03、06 | 计划、任务、结果、差异、下载与隔离预览 | 用户从选工程到两端试玩无需使用命令行 |
| EG-08 复用四端 | 04、05 | 迁移示例专用规则，增加 B 站与 YouTube 插件 | 原四端时长回归通过；无就绪信号不误判成功 |
| EG-09 扩到六端 | 08 | CrazyGames、Telegram 插件和交接清单 | 区分基础/SDK 模式、静态包/托管完成 |
| EG-10 发布一致性 | 06、07 | `preparedArtifact` 分支、确认作用域、去重与台账 | 模拟上传的摘要与被测产物相同；过期、重放、目标变更均无远端操作 |
| EG-11 发布候选 | 08、09、10 | CI、安装包、兼容性报告、迁移说明 | Windows/Linux 解压安装包后能从新目录完成演示；旧 CLI 回归通过 |

### 14.2 后续里程碑

| 版本 | 核心交付 | 进入下一阶段的条件 |
| --- | --- | --- |
| V3.1 | 可选 AST 工具、AI 补丁、预算、自动修复、可审查差异 | 模型离线、无效 JSON、旧文件补丁、重复错误、预算耗尽都能停止并保留上版 |
| V3.2 | 抖音小站 Canvas 2D 迁移与官方工具接入 | 实测 Feed、详情、冷启动、双 DPR 和切页状态；提供真实工具证据 |
| V3.3 | 微信小游戏 Canvas 2D 工程生成 | 至少覆盖点击、拖拽、计时、存档四类案例；开发者工具与真机结论分别展示 |
| V4.0 | 按引擎增加 Three.js、Phaser、Cocos 等独立路线 | 每个引擎有支持版本、样本、性能预算和明确不支持项；不能仅凭文件识别宣称已支持 |

### 14.3 测试布局与 CI

保留现有 `node --test tests/publish.test.mjs`。在 [ci.yml](../.github/workflows/ci.yml) 中追加新测试，避免仅新增文件但 CI 不执行。建议分为：

- `tests/adapt-core.test.mjs`：路径边界、入口、快照、缓存、跨端隔离、重复注入、变更与回滚。
- `tests/adapt-browser.test.mjs`：真实 Chromium 从最终包启动、资源、点击、结算、重开；浏览器作为单独 CI 作业的必需依赖，未安装应明确失败。
- `tests/adapt-repair.test.mjs`：使用录制响应测试结构化补丁、作用域、预算和失败回滚；不需要真实模型 Key。
- `tests/adapt-delivery.test.mjs`：使用本地假 CLI 记录工作目录、上传摘要和调用次数，覆盖令牌重放、部分提交和超时对账。CI 不调用真实上传。
- 官方工具或真机测试单独执行并关联版本摘要。缺少环境时报告待验证，不能以 CI 通过代替。

### 14.4 量化验收

先固定小型回归集，然后扩至 100 个版本锁定的样本：Canvas 单页 25、多文件 15、DOM 15、Three.js 15、Phaser 10、音频/存档 10、复杂资源 10。每个样本按主要特征归一类，其他能力作为标签。六端共 600 个组合；预先冻结版本支持矩阵，区分承诺支持、探索、交接、不支持，禁止在失败后移出分母。

| 指标 | 计算口径 | 初始目标，非实测 |
| --- | --- | --- |
| 支持覆盖率 | 承诺支持组合 / 全部组合 | 公布总数与每个平台分布 |
| 构建成功率 | 生成完整可校验产物的组合 / 承诺支持组合 | ≥ 95% |
| 启动通过率 | V2 通过组合 / 承诺支持组合 | ≥ 90% |
| 交互通过率 | V3 通过组合 / 承诺支持组合 | ≥ 85% |
| 正式验证率 | 所有必测项通过组合 / 承诺支持组合 | 单列缺官方环境、待真机数量 |
| AI 修复率与成本 | 修复后通过数 / 进入修复数；调用次数、Token、耗时 P50/P95 | 按平台、引擎与首轮结果分组 |
| 数据与发布一致性 | 原始源码被写入、未经确认提交、上传错包、同一动作重复提交 | 均为 0；发现任一问题阻止发布新版 |

未执行、缺工具、无法建立基线均单列，不计为通过。只下载交接材料不算构建游戏成功。任何总体指标都应能下钻到具体样本、目标、规则版本与证据。

### 14.5 灰度与回退

1. 在 Studio 用 `adaptV3` 开关开放新入口；先只执行本地分析和构建，旧发布路径保持可用。
2. 小批量双跑原四端示例，比较玩法、入口资源、就绪事件和打包内容。时间戳导致 ZIP 字节不同可比较解压树；正式上传仍要求同一冻结归档。
3. 达到核心验收后开放冻结版本的发布分支，逐端启用。规则、插件和验证策略都带版本号。规则更新后只让相关目标过期。
4. 发现平台回归时禁用该适配器版本，保留历史证据，回退到已验证版本重新构建。不能把失败的 V3 任务静默切换为旧版原样打包。

<a id="references"></a>
## 15. 规范来源与维护

| 来源 | 维护内容 |
| --- | --- |
| [仓库 README](../README.md)、[Skill 入口](../.agents/skills/easygame/SKILL.md) | 当前命令、安装方式、产品能力与版本说明 |
| [平台矩阵](../.agents/skills/easygame/references/platform-matrix.md)、[CLI 适配说明](../.agents/skills/easygame/references/cli-adapters.md)、[打包与交接](../.agents/skills/easygame/references/package-and-handoff.md) | 现有发布契约、工具参数和交接格式；冲突时对照当前工具复核 |
| [YouTube SDK](https://developers.google.com/youtube/gaming/playables/reference/getting_started)、[测试套件](https://developers.google.com/youtube/gaming/playables/test_suite) | SDK 加载、就绪事件与官方验收 |
| [itch.io HTML5](https://itch.io/docs/creators/html5)、[butler](https://itch.io/docs/butler/)、[CrazyGames](https://docs.crazygames.com/)、[Telegram Mini Apps](https://core.telegram.org/bots/webapps) | 嵌入、部署、SDK、上传行为 |
| [微信小游戏](https://developers.weixin.qq.com/minigame/dev/guide/)、[TapTap 开发者中心](https://developer.taptap.cn/)、抖音小站与 Bilibili Toy 当前官方工具 | 宿主 API、项目模板、包体限制、提审与预览能力 |

每条会阻止发布的规则须记录 `ruleId`、适用平台、目标类型、严重程度、规范出处、核验时间、工具版本、复现样本和修复提示。区分平台硬限制、官方建议与 EasyGame 内部预算。本文未逐项在线核验平台最新政策；启用正式发布前，以对应平台的当前规范与实测回执更新规则表。

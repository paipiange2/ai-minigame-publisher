# EasyGame V3.3 六端适配操作指南

适用于已有 `index.html` 的静态 H5。源码工程需要先完成自己的编译，在项目根目录 `publish.config.json` 中用 `entryDir` 指向构建目录。将游戏放在独立目录，缓存和输出放在外面。建议 Node 22 或 24。

## 一次本地试玩

PowerShell 在仓库根目录执行。独立安装时把 `$scripts` 指向安装目录的 `scripts`，把 `$game` 换成本地工程路径。可选依赖应安装在脚本所在目录或其上级，缺浏览器时无法得出已通过交互的结论。

```powershell
$scripts = '.agents/skills/easygame/scripts'
$game = 'examples/slime-swell-guangzhou'
$env:EASYGAME_ADAPT_HOME = Join-Path $PWD 'runs/adapt'
npm install --ignore-scripts --no-save --no-package-lock playwright-core@1.61.1 acorn@8.15.0 eslint-scope@8.4.0
node node_modules/playwright-core/cli.js install chromium --only-shell
node "$scripts/publish.mjs" studio --workspace examples
```

在工作台选工程，查看适配计划，先选本地规则构建。打开各平台结果试玩、下载或复验。重启后使用同一个缓存目录，在历史任务中找回产物。也可在相同环境的终端执行：

```powershell
node "$scripts/adapt.mjs" plan $game
$job = node "$scripts/adapt.mjs" build $game --ai off --json | ConvertFrom-Json
$job.targets | Format-Table platformId,outcome,reason
node "$scripts/adapt.mjs" status $job.jobId
node "$scripts/adapt.mjs" verify $job.releaseId --platforms itch-io,taptap-play
```

`build` 不传 `--platforms` 时运行六端。`partial`（退出码 3）时逐项读 `outcome`；`verified` 只表示当前规则通过，`candidate` 仍缺验证，`blocked` 需补输入。`verify` 从原交付物重跑，不重新打包，也不修改旧验收记录。证据在缓存的 `jobs/<jobId>`、`releases/<releaseId>`。改过源码、配置、封面后请重新构建。

| 平台 ID | 交付和边界 |
| --- | --- |
| itch-io | ZIP，子路径及跨源 iframe 试玩。`target` 为 `用户/游戏:频道`，推送可能直接更新线上频道。 |
| taptap-play | ZIP，`screenOrientation` 指定方向。正式流程需提供 `devId`、`appId`，替换已有主包还需 `expectedH5VersionId` 与后台一致。 |
| bilibili-toy | 交付 `payload/`，入口不超过 1 MiB。更新用 `{"mode":"update","toyId":"你的数字作品ID"}`，新建只用 `{"mode":"create"}`。复制广州示例请先替换原作品配置。 |
| youtube-playables | 要求游戏首帧绘制且能操作后执行一次 `document.dispatchEvent(new Event("easygame:ready"))`；还需官方 SDK Test Suite。 |
| crazygames | 默认 basic。`platforms.crazygames.mode` 设为 `sdk` 时发出 `easygame:ready` 和 `easygame:start/pause/resume/end` 对应的独立事件，在各回放步骤以 `lifecycle` 标注 `start`、可选的成对 `pause`/`resume`、`end`。需后台验证。 |
| telegram-miniapp | 静态包交接；需部署 HTTPS 并在 Telegram 内验证。 |

平台配置统一放在 `publish.config.json` 的 `platforms.<平台 ID>`。`adapt.replay` 描述一局真实操作和可观察结果，例如：

```json
{
  "adapt": {
    "replay": [
      {"click":"#play","expect":"#score","text":"0"},
      {"tap":"canvas","position":{"x":0.2,"y":0.5},"expect":"#score","text":"1"},
      {"drag":"canvas","position":{"x":0.2,"y":0.5},"to":{"x":0.8,"y":0.5},"expect":"#score","text":"2"},
      {"press":"canvas","key":"ArrowRight","expect":"#score","text":"3"},
      {"advanceMs":3000,"expect":"#time","text":"0"},
      {"click":"#reset","expect":"#score","text":"0"}
    ]
  }
}
```

按实际游戏改选择器、相对坐标和断言。计时器应在重开后再推进一次，检查是否多跑了一份。

`drag` 用鼠标，`swipe` 用 Chromium 单指触摸输入。`position`、`to` 是目标当前可见布局内的相对坐标（0 至小于 1），起点终点应不同。`resize` 可在同一局中切换视口，`width` 和 `height` 取 240–1920 的整数 CSS 像素。调整尺寸不算玩家操作；应在旋转后继续点击或滑动检查命中与状态。浏览器触控仿真不等于真机验证。

```json
[
  {"swipe":"canvas","position":{"x":0.2,"y":0.5},"to":{"x":0.8,"y":0.5},"expect":"#score","text":"2","requireChange":true},
  {"resize":{"width":844,"height":390},"expect":"#score","text":"2"},
  {"press":"canvas","key":"ArrowRight","expect":"#score","text":"3","requireChange":true}
]
```

需要检查每次点击确实生效时，在 click、tap、drag 或 press 步骤增加 `"requireChange":true`。例如上一关的点击已经改变分数，下一关按钮失效仍会单独报错。验证结算后锁定，先断言结算文本，再点击棋盘并设置 `"stableMs":180`，要求首次命中后文本继续保持 180 毫秒。允许 1–1000 毫秒；同一回放不能与虚拟时间 `advanceMs` 混用。`replay.json` 记录 `before`、`actual`，启用稳定性检查时还记录 `matched`。示例：

```json
[
  {"click":"#finish","expect":"#status","text":"过关","requireChange":true},
  {"click":"canvas","expect":"#status","text":"过关","stableMs":180},
  {"click":"#restart","expect":"#status","text":"进行中","requireChange":true}
]
```

### 读档、覆盖与清空

`reload:true` 会在当前浏览器上下文真正重载顶层页面，重新进入游戏 iframe。`reopen:true` 则关闭当前标签页，再在同一上下文创建无来源页的新标签，能区分只存在 `sessionStorage` 的进度和可跨标签恢复的 `localStorage` / IndexedDB 数据。先等保存操作完成，再检查读档后的可见数据。两种动作互斥，不算用户输入，不能与 `advanceMs` 或 CrazyGames SDK 生命周期混用。测试不证明跨设备、云存档或退出浏览器后的持久化。

```json
[
  {"click":"#reef","expect":"#status","text":"已保存","requireChange":true},
  {"reload":true,"expect":"#status","text":"继续航程"},
  {"reopen":true,"expect":"#status","text":"继续航程"},
  {"expect":"#depth","text":"12"},
  {"expect":"#pearls","text":"3","stableMs":100}
]
```

`replay.json` 中 `loads` 按每次页面加载记录导航类型、宿主和游戏时间起点、资源范围、事件与截图。YouTube、Telegram 会额外在全新上下文里模拟 SDK 加载失败，再跑完整回放。

启用重载或重开时，`loads[]` 的 `documentId` 和 `gameDocumentId` 分别标识顶层与游戏文档。每份文档初始化时生成独立随机值，非嵌入页两者相同。相同文档重复出现会拒绝；若主机校时使两份时间原点一起倒退，仍须通过身份、导航类型、资源和交互检查。无身份字段的旧记录继续要求时间严格递增。

### 旧版存档迁移与读档取证

`adapt.seed` 与 `adapt.replay` 一起使用，在首次进入游戏前向同源写入旧版存档，适合验证用户可控的迁移是否保留原存档。`localStorage` 是字符串键值表；`indexedDB` 每库声明整数 `version`（1–100）和对象仓库记录 `{key, value}`，键为字符串或有限数字。上限为 localStorage 128 项 / 256 KiB、IndexedDB 16 个库 / 512 条记录。示例：

```json
{
  "adapt": {
    "seed": {
      "localStorage": {"lighthouse.save.v1": "{\"version\":1,\"depth\":12,\"pearls\":3}"},
      "indexedDB": {"save-db": {"version": 1, "stores": {"bag": [{"key": "pearls", "value": 3}]}}}
    },
    "replay": [
      {"expect": "#status", "text": "发现旧版存档"},
      {"click": "#migrate", "expect": "#status", "text": "迁移完成，刷新后验证", "requireChange": true},
      {"reload": true, "expect": "#status", "text": "迁移已验证"},
      {"reload": true, "expect": "#status", "text": "继续航程"}
    ]
  }
}
```

配置 `seed` 后，`replay.json` 记录 `seed` 原样副本；每次加载完成时在 `loads[].storage` 写入 `{localStorage, sessionStorage, indexedDB}` 快照，回放结束写入最终 `trace.storage`（读取失败记 `storageError`，不掩盖原回放结果）。`seed` 的 IndexedDB 名称、仓库名与记录值中形如 `__proto__` 的自有属性会跨浏览器边界保留，同一仓库重复 key 会被拒绝。迁移应先写新存档，等下一次启动成功读出后再删除旧键；读档验证失败、旧版不兼容或旧存档损坏时应保留原字节，不能先删除旧键或将其覆盖成默认值。`seed` 随 `release.verification.seed` 冻结，`verify` 会复现相同的初始存档与快照。限定值只覆盖该平台本地浏览器存储的前置状态，不涉及真实账号或云端存档；`node scripts/check-save-migration.mjs` 用 9 类场景（含 YouTube / Telegram 目标端正常 SDK 与 SDK 离线回放、关页重开、双档损坏）和两例破坏原档的缺陷负例检查迁移与读档证据，SDK 场景还会对冻结版本重新执行 `verifyRelease` 并核对复验的离线回放。

有 IndexedDB 数据库时，存储快照额外记录 `indexedDBVersions`（库名 → 实际版本号）。同一库的各对象仓库在一个只读事务中读取。若枚举后数据库已删除，采集器会中止自动建库；若版本出现变化，采集失败，不能据此宣称迁移成功。

### 接入可选的本地存档迁移模块

将 `scripts/adapt/save-store.mjs` 复制到游戏目录，从 `<script type="module">` 导入。它只处理显式约定的 `{version, data}` JSON 字符串。游戏负责正常存档、字段含义及每一步转换。示例：

```js
import { createSaveStore } from "./save-store.mjs";
const saves = createSaveStore({
  storage: localStorage, key: "voyage", version: 3,
  migrations: {
    1: old => ({ depth: old.meters, shells: old.bag }),
    2: old => ({ depth: old.depth, inventory: { shells: old.shells } })
  },
  validate: data => [data?.depth, data?.inventory?.shells]
    .every(n => Number.isSafeInteger(n) && n >= 0)
});
const preview = saves.load();
if (preview.state === "migrated" || preview.state === "recovered") {
  document.querySelector("#apply").onclick = () => {
    try { if (preview.commit()) location.reload(); }
    catch { document.querySelector("#status").textContent = "写入失败，请重新读取存档"; }
  };
}
```

`load()` 只读。`ok` 可继续，`empty` 才表示主档和备份都不存在。`blocked` 时禁止游戏自动新建或覆盖进度，例如双档损坏、未来版本、缺迁移步骤或迁移校验失败。转换和校验函数须同步且无副作用，`validate` 必须返回 `true`。`commit()` 只提交预览时的快照，先把旧档原文存到 `.bak`；从备份恢复则保留备份并把损坏主档原文存到 `.corrupt`。每个后缀只保留一份，需预留键名。提交会检测存档变更并回读新值，localStorage 多键操作没有事务保证；有多个写入方时应由游戏统一协调。

`node scripts/check-save-recovery.mjs` 运行六端 18 步验收；用 `--verify runs/recovery-…` 复核同一冻结包。`loads[].storage` 对应**离开该页面前**（末页为最后输入后）的存储状态。示例在确认前刷新，以便分别检查预览和写入。

## AI 修复和任务恢复

`off` 为默认值。`repair` 处理能定位到脚本和行号的目标运行时错误；`migrate` 还可尝试补齐 YouTube 就绪事件。要求原游戏先通过交互回放。不会自动迁移任意引擎、重写整套 UI 或修复无法启动的基线。

CLI 使用 `EASYGAME_AI_BASE_URL`、`EASYGAME_AI_MODEL`、`EASYGAME_AI_KEY`，支持 OpenAI 兼容的 `/chat/completions`；远端要求 HTTPS 和密钥，本机回环地址可用 HTTP。Studio 使用本机模型设置。不要在游戏配置中放密钥。

支持 JSON Schema 的小模型可在启动 CLI 或 Studio 前设置 `$env:EASYGAME_AI_FORMAT = 'compact'`。程序绑定源文件、任务和摘要，仍需授权、补丁审查与真实回放。删除该环境变量恢复完整补丁协议。

- 就绪迁移需要 Acorn 能解析完整入口。除同步末句外，支持末句单独调用本地声明的 `async function init()`，由 `init().then(...)` 等待启动成功后通知宿主。分离定时器、复杂引擎加载等仍需人工确认，无法判定时返回 `NO_SAFE_CONTEXT`。
- 跨模块只尝试给已授权入口中可匹配静态导入的无参调用补传页面元素。不会扩大发送范围去读取被调用模块。应在回放中验证实际效果，例如布局是否生效。模型放弃修复或选择范围外的改动会拒绝补丁。
- 点击后出现 `ReferenceError` 且是局部变量拼写错误时，compact 使用 Acorn 与 eslint-scope 分析可见变量，模型只能选择当前片段中出现的相近名字。平台往入口插入样式或脚本后，工具先将行列映射回原始入口；无法确认位置则停止。不会自动创建全局变量。
- 对可精确定位的 `TypeError`，compact 可以反查紧邻的局部声明。异步函数里把本地异步加载结果当对象使用（例如 `const layout = load();` 后读 `layout.tiles.join()`），可补 `await`；把对象方法取出后单独调用导致 `this` 丢失，可在取出时补 `.bind(原对象)`。模型只能确认该操作或放弃。多处消费、来源不明等情形不走这两种自动改写。异步加载本身失败也必须阻止交付。
- `const layers = ids.map(loadLayer);` 后立即读取 `layers[0].tiles.join()` 时，若能证明 `ids` 是 2–64 个字符串或数字的稠密数组、索引有效、回调为本地异步函数且未遮蔽 `Promise`，可选 `awaitAll` 补成 `await Promise.all(ids.map(loadLayer))`。也支持内联 `async` 回调和逐项可证明为本地异步调用的 `[loadFloor(), loadSky()]`；跳过混合同步项、稀疏数组、未知调用和生成器。仍按原顺序启动并发请求。仅 `stableMs` 等观察窗口内的错误可被可靠捕获，异步保存后应明确等待“保存成功”状态。
- 对未分类的运行时拒绝、解析错误（例如损坏存档的 `JSON.parse`），compact 保留 `PAGE_ERROR`、原位置和失败步骤，不请求模型删除异常。单端故障不妨碍其他通过的目标独立封存，检查 `release.json` 的 `targets` 确认可用版本。
- 如果第一处修复让回放越过失败步骤，又在后面的步骤遇到同一片段另一行可定位的变量或类型错误，程序会在剩余预算内尝试合并修复。`attempts[].operation`、`replayStep` 与 `advancedTo` 可查看进度。每轮从原快照开始，整局通过才会封存。多处串联补丁不写单处修复缓存。
- 可用 `node "$scripts/adapt/repair-report.mjs" <任务目录>/job.json` 汇总调用、Token、首轮/最终通过和耗时分位；多个任务文件以空格分隔。缓存和模拟结果单列；引擎分组根据本地脚本和调用特征推断，无法确定时记为 `unknown`，不表示承诺支持。
- `byOperation` 按尝试次数统计。`advanced` 是越过失败步骤但遇到下一处错误，`passed` 是该次尝试通过完整回放；以 `total.finalPassed` 统计最终通过的目标数。`bySource.model.byOperation` 只包含真实模型来源的尝试。

```powershell
node "$scripts/adapt.mjs" plan $game --ai migrate --platforms youtube-playables
# 仅在核对模型、脚本范围并获准发送片段后执行：
node "$scripts/adapt.mjs" build $game --platforms youtube-playables --ai migrate --allow-source --max-calls 8 --max-attempts 3 --max-tokens 64000 --timeout-ms 90000
```

以上为预算上限，可调低。范围最多四个入口文件，仅取入口直接引用的 JS/MJS 或 HTML 内联脚本片段，最多 24000 字符。每次在副本应用补丁，重新跑校验；缓存命中也要复验。检查任务的 `ai.usage`、目标尝试记录及工作台差异。限流、断网、超时、预算耗尽时查看错误码，恢复后再重试。

- 单端取消：`node "$scripts/adapt.mjs" cancel $job.jobId --platforms itch-io`
- 恢复中断任务：`node "$scripts/adapt.mjs" resume $job.jobId`
- 重试失败端：`node "$scripts/adapt.mjs" retry $job.jobId`。需要模型时再次明确模式和授权；工程变更后改用 `build`。

## 核对冻结版本

```powershell
$ids = 'bilibili-toy'
$review = node "$scripts/publish.mjs" plan $game --release $job.releaseId --platforms $ids --json | ConvertFrom-Json
$review.metadata
$review.destinations
```

核对账号、作品 ID、可见性、摘要及动作。只有明确授权正式提交后才执行 `node "$scripts/publish.mjs" run $game --release $job.releaseId --platforms $ids --execute --confirm-submit --scope $review.scope`。确认限时五分钟、仅一次，平台顺序也必须一致。单独 `--execute` 在部分平台会真实上传预览；纯本地验收用 `plan` 和 `verify`。

`uploaded`、`submitted`、`live` 分别代表已上传、已提审、已上线。超时或 `unknown` 先核对平台和本地台账，避免重复操作。TapTap 上传成功但提审失败时请在后台核对已上传包，不要重新上传。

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

### 每一步核对真实存档

在 `adapt.replay` 的某一步添加 `expectStorage`。例如，在收到保存完成提示后核对主档、备份和数据库版本：

```json
{
  "click": "#save", "expect": "#status", "text": "已保存", "requireChange": true,
  "expectStorage": [
    {"localStorage": "depth", "value": "24"},
    {"localStorage": "obsolete", "absent": true},
    {"database": "voyage", "version": 2},
    {"database": "voyage", "store": "current", "key": "slot", "value": {"depth": 24, "shells": 2}},
    {"database": "voyage", "store": "current", "key": "damaged", "absent": true}
  ]
}
```

每步 1–64 个断言，最多 256 KiB。`localStorage` 按原始字符串比较；IndexedDB 按键类型及完整 JSON 结构比较，`1` 与 `"1"` 不同，`null` 与不存在不同。`absent:true` 要求对应记录不存在，缺库或缺仓库不算通过。游戏应在事务完成后才显示“已保存”。回放在可见断言通过后立即检查，不等待后续写入掩盖过早的成功提示。

无需 `seed` 即可断言；单步结果记录在 `steps[].observedStorage`。如已配置 `seed`，每次离开页面前还会采集整页快照，最后一页与最终记录共用同一次读取。读取失败或超过 5 秒报 `STORAGE_SNAPSHOT_FAILED`，内容不符报 `STORAGE_ASSERTION_FAILED` 并指明步骤和断言下标，均阻止该目标封存。没有浏览器时不能跳过存档验收。冻结包复验沿用原始断言。

单步只读取指定的键；整页快照检查全部记录。IndexedDB 支持的值比 JSON 更广，例如循环引用、BigInt、Map 和 NaN。检查范围内出现无法无损写入 JSON 证据的键或值时，按快照失败处理，不会把它们当成空对象、`null` 或缺档。游戏使用这类数据时，可单独写入可验证的 JSON 存档，并在不配置 `seed` 的回放中按键验收。

`node scripts/check-idb-upgrade.mjs` 验证六端 IndexedDB 升级回滚、重试、坏档隔离与恢复；用 `--verify runs/idb-upgrade-…` 复验同一批包。跨机器复核需一并保留 `report.json`、`jobs`、`releases`、`verifications`。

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

### IndexedDB 中原子提交迁移与恢复

同时复制 `scripts/adapt/idb-save-store.mjs` 和 `save-store.mjs` 到同一目录。游戏负责打开数据库，使用已有的、无 `keyPath` 的对象仓库。该接口只接受以字符串键保存的 `{version,data}` **JSON 字符串**，不覆盖已有的原生对象或其他值类型。这里的 `version` 是存档格式版本，与数据库自身版本无关。

```js
import { createIndexedSaveStore } from "./idb-save-store.mjs";
const slots = createIndexedSaveStore({
  db, store: "slots", key: "voyage", version: 2,
  migrations: { 1: old => ({ depth: old.meters }) },
  validate: save => Number.isSafeInteger(save?.depth) && save.depth >= 0
});
const preview = await slots.load();
if (["migrated", "recovered"].includes(preview.state)) {
  document.querySelector("#apply").onclick = async () => {
    try { if (await preview.commit()) location.reload(); }
    catch { document.querySelector("#status").textContent = "写入失败，请重新读取存档"; }
  };
}
```

预览结束即释放只读事务。确认后在同一读写事务中复核主档、`.bak`、`.corrupt` 三个键并写入，任一键变动都拒绝提交。仅事务完成后返回成功；若事务中止，主档和归档一起回滚。`node scripts/check-save-recovery.mjs --indexed` 用独立连接注入并发写入和坏档，在六端运行相同的 18 步验收；`--verify` 会根据报告选择后端。

### 防止异步旧结果覆盖新进度

所有写入端统一为 `createIndexedSaveStore` 设置 `ordered:true`，并预留 `voyage.rev`（保存序号）与 `voyage.schema`（最后提交的存档格式版本）。在用户触发保存时先调用 `beginSave()`，再等待关卡结算、压缩等异步结果。不要等异步操作结束才申请序号。一个游戏会话共用一次 `load()` 的结果；迁移或恢复完成后须重新读取。

```js
const session = await slots.load(); // 创建 slots 时传入 ordered:true
async function saveRound(round) {
  if (!session.beginSave) throw new Error("请先检查或恢复存档");
  const ticket = await session.beginSave();
  const data = await calculateProgress(round);
  return ticket.commit(data); // 仅事务完成后才可提示保存成功
}
```

只有 `ok` 或 `empty` 且没有未来版本备份时才提供 `beginSave`。每次申请只推进序号；写入时校验数据，原子更新主档、旧主档备份及序号。新申请成功后，先前未完成的请求失效，即便新请求后来失败也不会恢复旧请求的写入权限。关页遗留的序号不会锁住后续保存。重复提交同一张已成功的凭据返回 `false`。同页过期结果报 `Save superseded`；其他页面已更新则报 `Save changed`，应重新读取并让玩家核对进度，不能拿旧结果重新申请覆盖。如果写入方绕开模块或手动删除序号，无法保证识别内容完全相同的覆盖。

### 清档、跨版本与空间不足

玩家确认清档后，使用同一个可写会话的 `clear()`。不要用 `objectStore.clear()`，它会删除其他存档和防止迟到请求写回的序号。

```js
async function resetAfterConfirmation(session) {
  if (!session.clear) throw new Error("当前存档受保护，请先检查版本或备份");
  if (await session.clear()) location.reload(); // 新开局使用新会话
}
```

`clear()` 在同一事务中复核五个键，删除主档、备份、损坏原文，递增序号并记录当前格式版本；空档上也能取消在途保存。清档成功后旧凭据和会话失效，重复清档返回 `false`。若其他页面在此期间写入过，清档失败，必须重新读取并让玩家重新确认。操作中止会整体回滚。

旧包没有 `.schema` 时按原存档读取。仅申请保存序号不会提升格式版本；普通保存、迁移、恢复或清档成功才同步写入。读到更高版本或非法标记的客户端返回 `blocked`，即使主档为空也不会自动新建。不同客户端需共同使用支持这两个标记的模块；绕过模块的历史代码不能享受这项保护。

游戏应捕获 `QuotaExceededError`，告知玩家释放本地存储空间。不要自动删档，也不要在失败时显示成功。空间恢复且存档未变化时，可重试同一预览或保存凭据。未捕获的配额异常以及初始化存档时的配额错误会阻止回放，报 `BROWSER_QUOTA_EXCEEDED`，不向模型请求补丁。错误摘要不复制浏览器返回的键名；本地证据仍会保留显式配置的测试数据。

`node scripts/check-save-recovery.mjs --ordered` 运行六端 29 步：旧档升级、乱序完成、第二连接抢先保存、等待期间关页、坏档恢复、本页与跨连接清档、旧版拦截和重新开局。`--verify runs/recovery-…` 自动识别旧版 17 步和新版 29 步冻结包。`node --test tests/adapt-idb-store.test.mjs tests/adapt-save-quota.test.mjs` 在真实 Chromium 中验证双标签冲突、事务中途关页、配额不足及释放空间后重试。

### 多槽隔离和存档完整性校验

新建多存档游戏时，使用 `createIndexedSaveSlot`，为同一个游戏或用户档案设置稳定的 `namespace`，每条进度分配独立的 `slot`。两者区分大小写，均为 1–128 个 UTF-16 代码单元，组合编码后的主键最长 500。为该模块预留 `easygame:slot:` 键前缀。对象仓库仍须采用独立键，不设置 `keyPath`。

```js
import { createIndexedSaveSlot, saveSlotKey } from "./idb-save-store.mjs";
const namespace = "航海";
const voyage = slot => createIndexedSaveSlot({
  db, store: "slots", namespace, slot, version: 2,
  migrations: { 1: old => ({ depth: old.meters }) },
  validate: data => Number.isSafeInteger(data?.depth) && data.depth >= 0
});
const harbor = voyage("海港");
const expedition = voyage("海港.bak"); // 独立槽，不会碰到海港的备份键
const session = await harbor.load();
if (session.beginSave) {
  const ticket = await session.beginSave();
  await ticket.commit({ depth: 48 });
}
const physicalKey = saveSlotKey(namespace, "海港"); // 用于配置 expectStorage
```

每个槽都使用有序写入。主档和备份带有 SHA-256 校验值，覆盖物理主键、版本和数据。摘要由 Web Crypto 在事务外计算，提交前在事务内复核所有键。需要提供 `crypto.subtle` 的安全上下文；不可用时读取返回 `blocked`。校验可识别意外损坏、数值变动和跨槽误写，不提供防作弊或身份认证。

主档校验失败时只尝试本槽备份，`recovered` 需玩家确认再调用 `commit()`，损坏原文保存在 `.corrupt`。两份均无效时返回 `blocked`，禁止保存和清档。`migrations` 可升级本槽带校验值的旧版本；原先的无校验单档继续使用 `createIndexedSaveStore`，不能直接把原文复制到新键。若需将旧版无校验单档导入全新的多槽，可调用 `await slot.previewImport({ key })`（同仓库旧档）或 `await slot.previewImport({ key, storage })`（`localStorage` 旧档）：仅当目标槽五个键均为空时允许预览，对源档只读并校验五个键，返回 `ready`、`recovered`、`empty`、`occupied` 或 `blocked`；目标槽已有记录或清档留有 `.rev`/`.schema` 时均返回 `occupied`。提交前在同一读写事务内核对源档与目标槽键是否变化，已成功的预览重复调用 `commit()` 返回 `false`，事务中止可重试，重开验证成功前不删除旧档。

`node scripts/check-save-recovery.mjs --slots` 在六端运行 20 步双槽回放，`node scripts/check-save-recovery.mjs --import` 在六端运行 16 步单档导入多槽回放（覆盖空档、受保护旧档、预览后源档/目标五键变化、正常导入、重复提交、从旧备份导入与清档后拒绝重导），Node 独立计算期望的存档字节，逐步核对主档、备份、损坏原文、版本、序号和数据库版本。用 `--verify runs/recovery-…` 复验同一批包。

## AI 修复和任务恢复

`off` 为默认值。`repair` 处理能定位到脚本和行号的目标运行时错误；`migrate` 还可尝试补齐 YouTube 就绪事件。要求原游戏先通过交互回放。不会自动迁移任意引擎、重写整套 UI 或修复无法启动的基线。

CLI 使用 `EASYGAME_AI_BASE_URL`、`EASYGAME_AI_MODEL`、`EASYGAME_AI_KEY`，支持 OpenAI 兼容的 `/chat/completions`；远端要求 HTTPS 和密钥，本机回环地址可用 HTTP。Studio 使用本机模型设置。不要在游戏配置中放密钥。

支持 JSON Schema 的小模型可在启动 CLI 或 Studio 前设置 `$env:EASYGAME_AI_FORMAT = 'compact'`。程序绑定源文件、任务和摘要，仍需授权、补丁审查与真实回放。删除该环境变量恢复完整补丁协议。

- 就绪迁移需要 Acorn 能解析完整入口。除同步末句外，支持末句单独调用本地声明的 `async function init()`，由 `init().then(...)` 等待启动成功后通知宿主。分离定时器、复杂引擎加载等仍需人工确认，无法判定时返回 `NO_SAFE_CONTEXT`。
- 跨模块只尝试给已授权入口中可匹配静态导入的无参调用补传页面元素。不会扩大发送范围去读取被调用模块。应在回放中验证实际效果，例如布局是否生效。模型放弃修复或选择范围外的改动会拒绝补丁。
- 点击后出现 `ReferenceError` 且是局部变量拼写错误时，compact 使用 Acorn 与 eslint-scope 分析可见变量，模型只能选择当前片段中出现的相近名字。平台往入口插入样式或脚本后，工具先将行列映射回原始入口；无法确认位置则停止。不会自动创建全局变量。
- 对可精确定位的 `TypeError`，compact 可以反查紧邻的局部声明。异步函数里把本地异步加载结果当对象使用（例如 `const layout = load();` 后读 `layout.tiles.join()`），可补 `await`；把对象方法取出后单独调用导致 `this` 丢失，可在取出时补 `.bind(原对象)`。模型只能确认该操作或放弃。多处消费、来源不明等情形不走这两种自动改写。异步加载本身失败也必须阻止交付。
- `const layers = ids.map(loadLayer);` 后立即读取 `layers[0].tiles.join()` 时，若能证明 `ids` 是 2–64 个字符串或数字的稠密数组、索引有效、回调为本地异步函数且未遮蔽 `Promise`，可选 `awaitAll` 补成 `await Promise.all(ids.map(loadLayer))`。也支持内联 `async` 回调和逐项可证明为本地异步调用的 `[loadFloor(), loadSky()]`；跳过混合同步项、稀疏数组、未知调用和生成器。仍按原顺序启动并发请求。仅 `stableMs` 等观察窗口内的错误可被可靠捕获，异步保存后应明确等待“保存成功”状态。
- `levels.map is not a function` 或 `levels.join is not a function` 仅在能证明 `levels` 是一次性局部 `const`、本地 `async` 函数（含局部 `const` 异步箭头函数）明确返回数组、下一语句直接调用且错误栈行列匹配时，才允许模型选择给加载处补 `await` 或跳过。支持数组字面量、`const items = […]; return items;`、直接 `return Promise.resolve([…])`、`return await Promise.resolve([…])`，以及箭头函数体直接返回数组字面量或 `Promise.resolve([…])`。局部数组声明前可有直线执行的 `await`，声明和返回之间不能有其他语句，数组不能被其他位置读取或修改。若脚本存在 `Promise` 遮蔽、改写或无法排除的别名访问，拒绝 `Promise.resolve` 扩展。未知调用、同步返回与多分支不在此范围。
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

## 抖音小站 Canvas 2D 专用迁移（`douyin-xiaozhan`）

`douyin-xiaozhan` 为专用迁移目标，不在默认六端 H5 列表内，按需通过 `--platforms douyin-xiaozhan`（或组合其他平台）显式启用。构建前保持原工程只读；官方校验与双 DPR 模拟器自检均依赖本机 `douyin-interact-bridge-cli`（缺失时返回 `NEEDS_DOUYIN_CLI`，不伪造通过结果）。

- **支持与准入**：
  - 已有抖音小站标准产物（`game.js` + `game.json` + `project.config.json`）或双场景工程（`openplay.json` + `scenes/feed.js` + `scenes/detail.js`）：跳过源码改写，直接走官方 `check`、`pack` 与双 DPR `preview` 自检。
  - Canvas 2D 示例（含 `easygame-rules` 与 `<canvas id="stage">`，如 `examples/demo-h5`）与导出 `createGame(host)` 的多文件 Canvas 2D 模块（`adapt.douyin.gameModule` 或 `src/game.js`，会在 `plan` 阶段校验 `createGame` 导出并提示 `.webp` 素材转码）：基于当前 `douyin-interact-bridge-cli template --engine canvas` 模板文件生成 `openplay.json`、`main.js`、`shared/game-core.js`、`scenes/feed.js` 与 `scenes/detail.js`，单入口管理 `dy.deferFeedReady()`、`dy.onLifecycleChange`、`dy.watchSafeArea` 与 `dy.loadArchive/saveArchive`（同时向模块提供 `host.storage.load()/save()` 云存档桥接，采用纯 JSON 克隆兼容 `douyin-portable-js-v1` 运行时），切页保留分数/状态且支持详情页独立冷启动。
  - 纯 DOM（`DOUYIN_CANVAS_REQUIRED`）、WebGL/Three.js（`DOUYIN_WEBGL_UNSUPPORTED`）、含 `<input>/<textarea>`（`DOUYIN_TEXT_INPUT_FORBIDDEN`）或未拆离 DOM 依赖的 Canvas 页面（`DOUYIN_MANUAL_MIGRATION_REQUIRED`）会在 `plan` 阶段明确阻断。
- **横竖屏与主入口规则**：默认继承原画布方向，可通过 `platforms["douyin-xiaozhan"].orientation` / `feedOrientation` 覆盖。竖屏 Feed 默认自绘按钮（`customDetailEntryButton: true` + `dy.enterDetail()`，文案可配 `detailButtonText`）；横屏 Feed 强制 `customDetailEntryButton: false`（常驻平台主按钮，不调用 `dy.enterDetail()`）。
- **验证与发布边界**：`build` 与 `verify` 均对同一份封存 `game.zip` 执行官方 `check`、双 DPR Feed `preview`（含 `--actions` 切页与操作用例、校验 `dpr_layout_mismatch: false`）及 `--scene detail` 独立冷启动，保留 CLI 版本、规则号与双 DPR 截图证据。模拟器与真机尚未完全对齐，产物保持 `candidate` 且 `deviceValidation: "not_verified"`。`publish.mjs` 对 `douyin-xiaozhan` 分离 `upload` 草稿上传与 `publish` 网页投稿；打开网页投稿（CLI 退出码 7）记录为 `awaiting_user`，绝不推断为已投稿。
- **复现命令**：`node scripts/check-douyin.mjs`（需本机已安装 `douyin-interact-bridge-cli`），冻结复验用 `node scripts/check-douyin.mjs --verify runs/douyin-…`；无官方 CLI 环境可运行 `node --test tests/adapt-douyin.test.mjs`。

## 微信小游戏 Canvas 2D 专用迁移（`wechat-minigame`）

`wechat-minigame` 为专用迁移目标，不在默认六端 H5 列表内，按需通过 `--platforms wechat-minigame`（或在 Studio 勾选「微信小游戏」）显式启用。构建前保持原工程只读。

- **支持与准入**：
  - 已有标准微信小游戏工程（`game.js` + `game.json` + `project.config.json`，且识别为微信宿主，与抖音信号同时冲突时返回 `AMBIGUOUS_HOST`）：直接走残留 DOM 扫描、包体门禁与本地 `wx` 运行时模拟。
  - Canvas 2D 示例（含 `easygame-rules` 与 `<canvas id="stage">`，如 `examples/demo-h5`）与导出 `createGame(host)` 的多文件 Canvas 2D 模块（`adapt.wechat.gameModule` / `adapt.douyin.gameModule` / `src/game.js`，支持 ESM 自动转 CommonJS 并保留静态资源）：生成标准 `game.js`、`game.json`、`project.config.json`、`wx-host.js`（映射 `wx.createCanvas`、`wx.onTouch*`、`wx.onShow`/`wx.onHide`、`wx.createInnerAudioContext`、`wx.getStorageSync`/`setStorageSync`）与 `shared/game-core.js`，将 DOM HUD 和重开按钮迁入 Canvas 绘制与命中测试。
  - 纯 DOM（`WECHAT_CANVAS_REQUIRED`）、WebGL/Three.js（`WECHAT_WEBGL_UNSUPPORTED`）、未拆离 DOM 的 Canvas 工程（`WECHAT_MANUAL_MIGRATION_REQUIRED`）会在 `plan` 阶段阻断。
- **包体门禁与分包**：分别统计主包与总包，总包超过 20 MiB 返回 `WECHAT_TOTAL_OVER_20MB`，主包超过 4 MiB 返回 `WECHAT_MAIN_OVER_4MB`；可在 `adapt.wechat.subpackages`（或 `game.json`）声明分包目录以从主包计费中拆出。
- **验证与发布边界**：`build` 与 `verify` 均对同一份封存 `game.zip` 执行残留浏览器 DOM/Web API 扫描（零容忍 `document.*`/`window.addEventListener`/`localStorage` 等，违者报 `WECHAT_RESIDUAL_DOM`）、包体门禁、隔离 Node VM `wx` 运行时模拟（验证首屏绘制、点击、拖拽、倒计时结算、前后台暂停恢复、画布内重开无重复循环与跨重启 `wx.setStorageSync` 存档）以及可选微信开发者工具 CLI 校验（通过 `EASYGAME_WECHAT_CLI` 或标准安装路径探测）。缺少开发者工具 CLI 时 `checks.official` 诚实记为 `not_run`，有 CLI 通过时记为 `devtools_cli_passed`；无论是否有 CLI，真机结论均单独记录为 `deviceValidation: "not_verified"` 且产物保持 `candidate`，不冒充可直接上线。
- **复现命令**：`node scripts/check-wechat.mjs --verify` 与 `node --test tests/adapt-wechat.test.mjs`。

## 小红书小工具无网严格 CSP 容器迁移（`xiaohongshu-widget`）

`xiaohongshu-widget` 为专用迁移目标，不在默认六端 H5 列表内，按需通过 `--platforms xiaohongshu-widget`（或在 Studio 勾选「小红书小工具」）显式启用。构建前保持原工程只读。

- **准入阻断**：阻断非 H5 工程（`H5_ENTRY_REQUIRED`）、`<iframe>/<object>`（`XHS_IFRAME_UNSUPPORTED`）、`<base href>`（`XHS_BASE_HREF_FORBIDDEN`）、`javascript:` URI（`XHS_JAVASCRIPT_URI`）、WebAssembly（`XHS_WASM_UNSUPPORTED`）、`eval / new Function`（`XHS_DYNAMIC_CODE_EXEC`）、外链脚本或样式（`XHS_EXTERNAL_SCRIPT_FORBIDDEN`）、动态 `import()`（`XHS_DYNAMIC_IMPORT_UNSUPPORTED`）及超限包体（单文件 > 10 MiB / 解压 > 30 MiB / ZIP > 10 MiB）。
- **自动改写**：静态打包本地多文件 ES Module（`<script type="module">` 与相对 `import`/`export`）为经典 IIFE 脚本（`<script src="./xhs-bundle-N.js" defer>`）并清理不再引用的裸 ESM 源文件；外置内联经典 `<script>` 与 HTML 行内事件（`onclick=` 等转为 `addEventListener` 外部脚本）；移除自定义 CSP `<meta>` 与构建元数据（`.map`、`tsconfig.json` 等）；改写本地根绝对路径为相对路径。
- **验证与发布边界**：`build` 与 `verify` 均对同一份封存 `game.zip` 执行静态审计与无网严格 CSP Chromium 回放（响应头强制 `script-src 'self'`、拦截全部外网与 WebSocket、监听 `securitypolicyviolation` 并以 `XHS_CSP_VIOLATION` 阻断违规）。本地回放通过记为 `environment: "xhs-offline-csp"`、`outcome: "candidate"`、`deviceValidation: "not_verified"`；预览可复用冻结 ZIP 直推 `redapp preview`，正式提审仍须扫码真机确认（`--xhs-preview-confirmed`）。
- **复现命令**：`node scripts/check-xiaohongshu.mjs --verify` 与 `node --test tests/adapt-xiaohongshu.test.mjs`。

## TapTap Maker 与 Google Playground 独立适配（`taptap-maker` / `google-playground`）

- **`taptap-maker`**：按需 opt-in 独立目标，使用 `archiveRoot: "."` 与独立校验摘要，绝不继承 `taptap-play`（`archiveRoot: "game"`）的打包产物或验证结论；本地通过后记为 `candidate`（`independentFromPlay: true`），需使用 `taptap-cli upload-mini-app-package` 独立上传与提审。
- **`google-playground`**：按需 opt-in 独立目标，在无网沙箱 `<iframe>` 容器（`environment: "google-playground-iframe"`）中执行完整交互与双视口回放；本地通过后记为 `candidate`，待上传 Google Playground / AI Studio 或 Cloud Run 验证。
- **安全 ZIP / Git 工程导入**：支持 `node publish.mjs import <game.zip>`、`node publish.mjs import-git <https://...>`（禁用 git hooks 与符号链接并清除 `.git`）及 Studio 第 1 步一键导入。
- **确定性一键修 P0 与 SHA-256 校验回滚（`doctor --fix` / `--rollback`）**：运行 `node publish.mjs doctor --project <dir> --fix` 预览可无损修复的根绝对路径、路径大小写、自定义 CSP `<meta>`、自引用 `<base href>`、空 `javascript:void(0)` 链接、`dist/` 缺失 `entryDir` 与抖音横屏按钮冲突；追加 `--apply` 或在 Studio 确认后先写入 `.easygame-doctor-backup/`（含 SHA-256 清单）再修改，随时可用 `--backups` / `--rollback [backupId]` 或 Studio「↩ 回滚修复」先校验摘要再精确回滚。
- **可控多文件 Canvas 2D 语义迁移与验证缓存（`--ai migrate --allow-source`）**：当普通单文件或多文件相对 ESM 的 DOM+Canvas 2D 游戏因未拆离页面逻辑被微信/抖音阻断时，计划阶段预先披露全部可发送的相对导入脚本，在明确授权与预算内自动提取 `createGame(host)` 到隔离构建目录（原工程只读），强制拦截残留 DOM/`window.location`/`innerHTML`/`eval`/`fetch`/`Worker`/`WebAssembly`/动态 `import()` 并必须通过真实微信 VM 模拟或抖音官方 CLI 双 DPR 验收才封存与缓存；命中缓存时零模型调用但始终重新执行静态与运行时复验，冻结包 `verify` 零模型调用。
- **安全缓存与产物垃圾回收（`adapt.mjs gc`）**：运行 `node "$scripts/adapt.mjs" gc [--keep-releases 10] [--max-age-days 7] [--clear-cache] [--apply] --json`（默认只读干跑），自动跳过运行中任务、发布提交台账（`submissions/`）及保留冻结版本关联的任务与快照，安全清理孤儿暂存与过期缓存。

## 核对冻结版本

```powershell
$ids = 'bilibili-toy'
$review = node "$scripts/publish.mjs" plan $game --release $job.releaseId --platforms $ids --json | ConvertFrom-Json
$review.metadata
$review.destinations
```

核对账号、作品 ID、可见性、摘要及动作。只有明确授权正式提交后才执行 `node "$scripts/publish.mjs" run $game --release $job.releaseId --platforms $ids --execute --confirm-submit --scope $review.scope`。确认限时五分钟、仅一次，平台顺序也必须一致。单独 `--execute` 在部分平台会真实上传预览；纯本地验收用 `plan` 和 `verify`。

`uploaded`、`submitted`、`live` 分别代表已上传、已提审、已上线。超时或 `unknown` 先核对平台和本地台账，避免重复操作。TapTap 上传成功但提审失败时请在后台核对已上传包，不要重新上传。

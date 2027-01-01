# 18 平台能力矩阵与选型指南

所有平台元数据以 [../resources/platforms.json](../resources/platforms.json) 为准。

## 一、平台分级总览

| # | Platform ID | 平台名 | 分级 | 支持的工程类型 | 自动补装 CLI | 发布执行机制 |
| :- | :--- | :--- | :-: | :--- | :-: | :--- |
| 01 | `taptap-maker` | TapTap Maker | **A** | `h5-web`, `taptap-maker` | 支持 | `taptap-cli upload-mini-app-package` → `package-management +create-mini-app-version` → `app prepare-review-snapshot` → `precheck-review` → `submit-review` |
| 02 | `taptap-play` | TapTap Play | **A** | `h5-web`, `taptap-maker` | 支持 | `taptap-cli upload-h5-package` → `app prepare-review-snapshot` → `precheck-review` → `submit-review`（无 AppID 时降级标准 ZIP + Launchpad） |
| 03 | `bilibili-toy` | Bilibili Toy | **A** | `h5-web`, `bilibili-toy` | 支持 | `toy create/update <path> --json`（预览）→ `--yes`（送审） |
| 04 | `douyin-interest-card` | 抖音兴趣卡 | **A** | `douyin-interest-card` | 支持 | `interest-card-cli push/verify/publish check` → `publish submit` |
| 05 | `douyin-xiaozhan` | 抖音小站 | **A** | `h5-web`, `douyin-xiaozhan-standard`, `laya`, `cocos`, `godot` | 支持 | `douyin-interact-bridge-cli check/pack/upload` → `publish` |
| 06 | `xiaohongshu-widget` | 小红书小工具 | **A** | `h5-web` | 支持 | `redapp upload` → `preview --qr-out`（真机扫码）→ `submit`（另支持 `list`/`status`/`edit`/`dev` 管理） |
| 07 | `tencent-youdianling` | 腾讯游点灵 | **C** | `h5-web`, `godot`, `cocos`, `laya`, `unknown` | 无公开 CLI | 源码交接包 + 浏览器辅助/Launchpad 打开工作台 |
| 08 | `netease-xingxia` | 网易星匣 | **C** | `h5-web`, `unknown` | 无公开 CLI | 剧情/源码交接包 + 内测提报清单 |
| 09 | `google-playground` | Google Playground | **B** | `h5-web` | 可选 `gcloud` | 自动打静态 Web ZIP + 浏览器辅助上传 / Launchpad |
| 10 | `unity-spark` | Unity Spark | **C** | `unity`, `h5-web`, `unknown` | 无公开 CLI | 场景/资产交接包 + Launchpad 直达 Unity Play / Spark |
| 11 | `youtube-playables` | YouTube Playables Builder | **B** | `h5-web` | 无公开 CLI | 自动校验 `ytgame` SDK 与离线化，打合规 ZIP + 浏览器辅助上传 |
| 12 | `roblox-build` | Roblox Build | **A** | `roblox-place` | 内置无需安装 | 内置 Node HTTPS 直调 Roblox Open Cloud API |
| 13 | `meta-horizon` | Meta Horizon Create | **A** | `meta-apk`, `h5-web` | 手动下载官方包 | `.apk` 走 `ovr-platform-util`；H5 自动切换交接包 + Launchpad |
| 14 | `itch-io` | itch.io | **A** | `h5-web` | 手动下载 `butler` | 已配置 `target` 且安装 `butler` 时支持 `--confirm-submit` 直推；否则产出标准 HTML5 ZIP + Launchpad |
| 15 | `crazygames` | CrazyGames | **B** | `h5-web` | 无公开 CLI | 自动校验离线化与 CrazyGames SDK 信号，打合规 ZIP + Developer Portal |
| 16 | `wechat-minigame` | 微信小游戏 | **B** | `h5-web` | 可选 `miniprogram-ci` | 自动校验 4MB 主包 / 20MB 总包体告警，打干净资源包衔接微信开发者工具 |
| 17 | `telegram-miniapp` | Telegram Mini App | **B** | `h5-web` | 无公开 CLI | 自动校验 Telegram WebApp SDK 信号，产出静态 Web ZIP + `@BotFather` 绑定指引 |
| 18 | `233-leyuan` | 233 乐园 | **B** | `h5-web` | 官方 233 CLI（交接） | H5 ZIP + 兼容性复核、作品保存和提审指引 |

## 二、一键发布预设（`--preset`）

| Preset 名称 | 覆盖平台 | 适用场景 |
| :--- | :--- | :--- |
| `all` | 全部 18 个平台 | 一次打通全平台兼容检测、打包、CLI 直发与 Launchpad 汇总 |
| `opengame-combo` | Bilibili Toy、TapTap Play、抖音小站、YouTube Playables、itch.io、CrazyGames（6 个） | 配合 OpenGame 造完/换皮游戏后，一键发往国内+出海 6 大高流量变现平台 |
| `cli-auto` | 9 个 Tier A 平台（含 `xiaohongshu-widget`、`itch-io`） | 仅跑有官方 CLI 或 Open Cloud API 的全自动直发平台 |
| `cn-h5` | 抖音小站、Bilibili Toy、TapTap Maker、TapTap Play、小红书小工具、抖音兴趣卡、微信小游戏、233 乐园（8 个） | 单个 HTML5 / Canvas 2D / Three.js 游戏发国内多平台 |
| `global` | Google Playground、YouTube Playables、Unity Spark、Roblox Build、Meta Horizon、itch.io、CrazyGames、Telegram Mini App（8 个） | 海外发行与全球长线分发 |
| `indie-web` | itch.io、CrazyGames、YouTube Playables、Google Playground、Telegram Mini App（5 个） | 独立 H5 / Three.js Web 游戏全网出海 |
| `traffic-viral` | 抖音兴趣卡、抖音小站、小红书小工具、Bilibili Toy（4 个） | 测试题、社区梗、晒图强裂变涨粉 |
| `monetize-ads` | TapTap Maker、TapTap Play、YouTube Playables、CrazyGames（4 个） | 广告流水分成优先 |
| `story-narrative` | 网易星匣、抖音小站、Bilibili Toy（3 个） | 互动小说、文字冒险、恋爱/人生模拟 |

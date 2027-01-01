# Tier A 平台官方 CLI / Open API 适配器参考

以下命令行参数均已按实测本机 CLI 输出（`--help` / `--help-json`）与官方文档核验，严禁编造未列出的参数。

## 1. 抖音小站 (`douyin-xiaozhan`)

- **官方 CLI**：`douyin-interact-bridge-cli`（安装时自动联动安装官方 `douyin-interact-bridge-skill`）
- **一键安装**：`node <skill-dir>/scripts/publish.mjs setup --platforms douyin-xiaozhan --yes`
  - Windows：`irm https://creator.douyin.com/doubridge/interact_bridge_cli/install.ps1 | iex`
  - macOS / Linux：`curl -fsSL https://creator.douyin.com/doubridge/interact_bridge_cli/install.sh | bash`
- **登录授权**：`douyin-interact-bridge-cli login --json`（退出码 `4` 表示未登录或过期）。
- **执行链路**：
  1. `douyin-interact-bridge-cli check <dir> --json`
  2. `douyin-interact-bridge-cli pack <dir> --json`（PC 端用 `pack-pc`）
  3. `douyin-interact-bridge-cli upload <dir> [--title ...] [--cover ...] --json`（存在旧 `state.json` 时防静默覆盖）
  4. 仅用户二次确认后：`douyin-interact-bridge-cli publish <dir> --json`（退出码 `7` 代表成功拉起网页投稿页）。

## 2. 抖音兴趣卡 (`douyin-interest-card`)

- **官方 CLI**：`interest-card-cli`（安装时自动联动安装官方 `douyin-interest-card-cli`）
- **一键安装**：`node <skill-dir>/scripts/publish.mjs setup --platforms douyin-interest-card --yes`
  - 原始命令：`npx -y @open-dy/interest-card-cli@beta install --json`
- **登录授权**：`interest-card-cli login --platform creator --json`（把返回的 `data.userMessage` 完整发给用户点击确认）。
- **执行链路**（工程根须有 `.dycard/project.json`）：
  1. `interest-card-cli upgrade --check --json`
  2. `interest-card-cli push --message "<摘要>" --json`
  3. `interest-card-cli verify --json`
  4. `interest-card-cli publish check --json`
  5. 仅用户二次确认后：`interest-card-cli publish submit --type card --json`

## 3. Bilibili Toy (`bilibili-toy`)

- **官方 CLI**：`toy`（实测版本 `v0.9.0`，Windows 默认安装于 `%LOCALAPPDATA%\Programs\toy\toy.exe`）
- **一键安装**：`node <skill-dir>/scripts/publish.mjs setup --platforms bilibili-toy --yes`
  - Windows：`irm https://boss.hdslb.com/toy-cli/toy/install.ps1 | iex`
  - macOS / Linux：`curl -fsSL https://boss.hdslb.com/toy-cli/toy/install.sh | bash`
- **登录检查与授权**：`toy whoami --json` / `toy login`
- **执行链路**（实测参数）：
  - 入口 `index.html` 解压后须 `<= 1MB`，包内图片单边 `< 10000px`。
  - 预览上传（不送审）：`toy create <path> --category GAME [--title ...] [--poster ...] [--visibility link-only|public] --json`
  - 确认后正式送审：`toy create <path> --category GAME ... --yes --json`
  - 更新已有作品：`toy update [id] <path> ... [--yes] --json`

## 4. TapTap Maker (`taptap-maker`) 与 TapTap Play (`taptap-play`)

- **官方 CLI**：`taptap-cli`（`@taptap/cli`，内置并同步官方 Agent Skills：`taptap-cli`、`taptap-app-edit`、`taptap-materials`、`taptap-identity` 等）
- **一键安装与技能同步**：`node <skill-dir>/scripts/publish.mjs setup --platforms taptap-maker --yes`
  - 安装命令：`npm install -g @taptap/cli`
  - 配套技能：`companionSkill: taptap-cli`。`doctor` 会检测本机是否已有该技能；缺失时 `setup --yes` 自动执行 `taptap-cli update --force --json` 同步官方 Agent Skills（也可手动运行 `taptap-cli update --force`）。
  - 更复杂的资料修改、素材上传、资质办理等直接按官方技能执行：`taptap-cli skills list` / `taptap-cli skills read <skill>`。
- **登录与体检**（Agent 非阻塞登录）：
  - 发起授权：`taptap-cli auth login --no-wait --json`（`publish.mjs login` 会自动调用并输出 `verificationUrl` 与 `nextCommand`，不要在 Agent 中阻塞等待）。
  - 用户完成授权后，按返回的 `taptap-cli auth login --device-code <device_code> --expires-at-unix <expires_at> --interval-seconds <interval>` 续登；成功后只回复“登录成功”。
  - 体检：`taptap-cli doctor --json` / `taptap-cli overview --json`（`publish.mjs doctor --auth` 已封装）。
- **实测路径约束**：`upload-mini-app-package` 与 `upload-h5-package` 强制要求包文件路径位于**当前工作目录内**（禁止绝对路径或 `..` 越界），`publish.mjs` 会自动把 `cwd` 切到产物目录并传入相对文件名。
- **执行链路**（canonical 命令，幂等键由 `publish.mjs` 生成并写入报告 `steps`）：
  - `taptap-maker`（Tap 小游戏）：
    1. `taptap-cli upload-mini-app-package <zipName> --dev-id <devId> --app-id <appId> --yes --json`（只上传解析产物，不创建包体版本）
    2. `taptap-cli package-management +create-mini-app-version --dev-id <devId> --app-id <appId> --artifact-id <artifactId> --task-id <taskId> --version-name <x.y.z> --idempotency-key <key> --yes --json`（版本号取 `platforms.taptap-maker.versionName`，默认 `version` 或 `1.0.0`；返回开发版本 `package_id`）
  - `taptap-play`（H5）：`taptap-cli upload-h5-package <zipName> --dev-id <devId> --app-id <appId> [--screen-orientation 0|1] --yes --json`
  - 正式提审（仅二次确认后，按官方提审流程）：
    1. `taptap-cli app prepare-review-snapshot --dev-id <devId> --app-id <appId> --json`
    2. `taptap-cli app precheck-review --dev-id <devId> --app-id <appId> --data @review-release.json --json`（`review-release.json` 与提交使用同一份 `{"release_schedule":{"kind":"immediate"}}`）
    3. 预检 `blockers` 为空后：`taptap-cli app submit-review --dev-id <devId> --app-id <appId> --data @review-release.json --idempotency-key <key> --yes --json`
  - 预检存在 `blockers` 时报告状态为 `precheck_blocked`，不会调用 `app submit-review`；修改后重跑 `--execute --confirm-submit`。
  - 若尚未填写 `devId`/`appId`，编排器自动保留标准 ZIP 并在 `launchpad.html` 提供一键打开 TapTap 开发者中心上传。
  - 注意：`upload-mini-app-package` 只产生解析产物，需配合 `+create-mini-app-version` 才得到可绑定的开发版本；设为资料页主包体仍走 `taptap-cli app list-packages` → `app select-package`（官方 `taptap-app-edit` 技能）。

## 5. Roblox Build (`roblox-build`)

- **官方接口**：Roblox Open Cloud Place Publishing API（内置于 `publish.mjs`，无需安装额外 CLI）
  - `POST https://apis.roblox.com/universes/v1/{universeId}/places/{placeId}/versions?versionType={Saved|Published}`
  - Header：`x-api-key: $ROBLOX_API_KEY`，`Content-Type: application/octet-stream`
- **安全门禁**：`--execute` 默认 `versionType=Saved`；仅 `--execute --confirm-submit` 才传 `versionType=Published`。

## 6. Meta Horizon (`meta-horizon`)

- **原生 APK 模式**：`ovr-platform-util upload-gear-build --app_id $META_APP_ID --app_secret $META_APP_SECRET --apk <path> --channel <alpha|beta|rc|prod> --notes "<notes>"`
- **H5 / 创意原型模式**：自动切换为 Horizon Create 交接包 + `launchpad.html` 一键跳转工作台。

## 7. itch.io (`itch-io`)

- **官方 CLI**：`butler`（从 https://itch.io/docs/butler/ 安装）
- **登录授权**：`butler login` 或设置环境变量 `BUTLER_API_KEY`
- **配置字段**：在 `publish.config.json` 中填写 `platforms.itch-io.target`（如 `username/game-slug` 或 `username/game-slug:html5`）及可选 `channel`（默认 `html5`）。
- **安全门禁与回退**：
  - 未安装 `butler` 或未填写 `target` 时，自动打出标准 HTML5 ZIP 与 `UPLOAD_CHECKLIST.md`，通过 `launchpad.html` 一键打开 `https://itch.io/game/new` 上传。
  - 因为 `butler push` 会直接更新线上频道，`--execute` 默认停在 `ready` 状态；仅追加 `--confirm-submit` 后才执行 `butler push <zip> <user>/<game>:<channel> [--userversion <version>]`。

## 8. 小红书小工具 (`xiaohongshu-widget`)

- **官方 CLI**：`redapp`（由 npm 包 `redskillhub-upload@latest` 提供，实测 `1.0.7`；附带官方配套技能 `redapp-cli` 与 `minitool-zip-builder`）
- **一键安装**：`node <skill-dir>/scripts/publish.mjs setup --platforms xiaohongshu-widget --yes`
  - 原始命令：`npm install -g redskillhub-upload@latest --registry=https://registry.npmjs.org/`（安装后校验 `redapp --help --agent` 协议并自动同步 `redapp-cli` / `minitool-zip-builder` 配套技能）
- **登录授权与体检**：
  - `redapp login --agent`（设备码扫码授权，输出 `PROMPT:<json>` 含 `qrCodePath`、`authorizeH5Url`、`userCode`，凭证保存在 `~/.skillhub-upload`；beta 传 `--env beta` 隔离在 `~/.skillhub-upload/beta`）
  - `redapp whoami --agent` / `redapp login --cancel --agent`
- **参数约定与实测约束**：
  - 所有 Agent 调用均显式追加 `--agent`，按行解析 `RESULT_JSON:<json>`、`PROMPT:<json>`、`UPLOAD_PROGRESS:<number>`。
  - 查询/预览/送审/编辑须传 `--source <source>`（默认已确认联调来源 `thirdAgent`，可用 `REDAPP_SOURCE` 或 `platforms.xiaohongshu-widget.source` 覆盖）；**`upload` 和 `dev` 严禁传 `--source`**（strict 解析会报 `INVALID_ARGS`）。
  - 所有写入操作（`upload`、`preview`、`submit`、`edit`）均为两阶段：`--dry-run --agent` 获取 `plan.planHash` → `--confirm <planHash> --agent` 执行；`planHash` 绑定当前登录账号，因此必须先登录再 dry-run。
  - `preview --qr-out <path>` 拒绝覆盖已有文件，编排器自动生成唯一文件名。
  - **容器 CSP 与素材硬门槛**：ZIP ≤ 10 MiB（推荐 ≤ 2 MiB）、解压 ≤ 30 MiB、根目录直出 `index.html`、禁内联 `<script>`（编排器打包时自动外置经典内联脚本为 `./xhs-inline-*.js`，不改源目录）；`appName` 与 `slogan` 各 ≤ 14 UTF-16 字符（严禁静默截断）；图标 JPG/PNG ≤ 5 MiB 且 1:1；封面 JPG/PNG ≤ 10 MiB 且 3:4；类目单选。
- **执行链路（两段式 + 强制真机扫码门禁）**：
  1. `run --platforms xiaohongshu-widget --execute`：CSP 审计并打包 ZIP → `redapp config` 预检并输出付费/赞赏/AI 对话/排行榜分级提醒 → `redapp upload --type pkg` → `redapp preview --qr-out` 生成真机预览二维码，持久化 `xhs-session.json`（按 `sha256` 复用已上传素材）。
  2. 用户用小红书 App 扫码体验并明确确认“预览通过”后，执行 `run --platforms xiaohongshu-widget --execute --confirm-submit --xhs-preview-confirmed`：校验 14 字/1:1/3:4/类目 → 上传图标与封面 → `redapp submit --dry-run` → `--confirm <planHash>` 正式送审。
- **Agent 管理命令（`publish.mjs xhs`）**：
  - `xhs audit <projectDir> [--out <zip>]`：按 `minitool-zip-builder` 规范审计、自动外置内联脚本并打包 ZIP。
  - `xhs config` / `xhs list` / `xhs status --app-id <id> [--history]`：查询类目与能力配置、小工具列表、审核状态与历史版本。
  - `xhs edit --app-id <id> [--name ...] [--slogan ...] [--icon ...] [--cover ...] [--yes]`：局部编辑基础信息（默认 dry-run，加 `--yes` 提交审核）。
  - `xhs dev <projectDir> [--no-open]`：需要 Node 20+，自动整理无 `.git`/`node_modules` 且脚本外置的临时静态目录并拉起 `redapp dev` 本地模拟器。

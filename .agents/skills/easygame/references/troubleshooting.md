# 常见报错与实战排障手册

以下条目全部来自多平台实机与远程安装的真实踩坑记录，遇到报错直接按现象定位。

---

## 1. Windows PowerShell `irm ... | iex` 报 `$ErrorActionPreference` 不识别

- **根因**：PowerShell 5.1 对通过 `Invoke-Expression` 执行的远程脚本若包含 UTF-8 BOM（`EF BB BF`），会把 BOM 粘在第一个词元上。
- **处理**：本仓库自 `v1.1.0` 起已剥离所有 `.ps1`/`.sh` 的 BOM 并保持 `install.ps1` 纯 ASCII。若你刚拉取到旧 CDN 缓存，改用带最新 commit 哈希或稍等 3 分钟重跑即可。

## 2. 国内直连 GitHub 下载 `install.ps1` 或 ZIP 超时

- **处理**：
  - Windows PowerShell 先设置加速镜像前缀再执行：
    ```powershell
    $env:GITHUB_PROXY = "https://ghfast.top/"
    irm https://ghfast.top/https://raw.githubusercontent.com/paipiange2/easygame/main/install.ps1 | iex
    ```
  - 或者手动 `git clone https://github.com/paipiange2/easygame.git` 后直接本地运行 `.\install.ps1` / `bash ./install.sh`（完全离线）。

## 3. `taptap-cli` 报错：路径越出当前工作目录 / `--data invalid format`

- **实测约束 1**：`taptap-cli upload-h5-package` 和 `upload-mini-app-package` 强制要求 ZIP 路径位于**当前工作目录内**（禁止绝对路径或 `..`）。`publish.mjs` 会自动把 `cwd` 切到产物目录并传入相对文件名。
- **实测约束 2**：Windows `.cmd` 外壳会剥离内联 `--data '{"..."}'` 的双引号，导致 `invalid_argument`。请把 JSON 写入当前目录文件并传 `@relative.json`（`publish.mjs create-taptap-draft`、`app precheck-review` 与 `app submit-review` 已内置该写法）。
- **缺少 `appId`**：先运行 `taptap-cli overview` 查看开发者 `devId`，再跑 `node publish.mjs create-taptap-draft <dir> --dev-id <devId>`（canonical 命令 `taptap-cli app create` + `--idempotency-key`；加 `--yes` 正式创建草稿拿新 `appId`），切勿误把旧线上游戏的 `appId` 填进来覆盖线上版。
- **提审报错或被预检拦截**：`publish.mjs` 在 `--confirm-submit` 时会依次执行 `app prepare-review-snapshot` → `app precheck-review` → `app submit-review`。如果返回 `status: "precheck_blocked"`，请先处理 `precheck.blockers` / `warnings`，不要重复提交；`preaudit_status` 为 `rejected` 但 `blockers` 为空时仍可提交，但需展示内容预审风险。
- **登录/技能缺失**：`taptap-cli auth login --no-wait --json` 获取 `verification_url` 交付给用户，授权后再执行返回的 `--device-code` 续登命令；若 `doctor` 提示缺少 `taptap-cli` 配套技能，执行 `taptap-cli update --force --json` 同步官方 Agent Skills（或直接 `setup --platforms taptap-play --yes`）。
- **Tap 小游戏只上传不出现版本**：`upload-mini-app-package` 只产出解析产物（`miniAppArtifactId` + `taskId`，`artifact_only` 不是失败）；还需 `package-management +create-mini-app-version --artifact-id <id> --task-id <taskId> --version-name <x.y.z> --idempotency-key <key> --yes` 才创建开发版本，再按需 `app select-package` 绑定主包体。

## 4. Bilibili Toy (`toy`) 上传失败或预检拦截

- **入口位置参数**：`toy create` 必须带 `<path>`（目录/HTML/ZIP），不能省略；更新已有作品用 `toy update <toyId> <path>`。
- **1 MB 入口限制**：`toy` 本地预检要求 `index.html` 解压后 `<= 1 MB`，包内图片任一边 `< 10000 px`。把大图和内联 Base64 拆成独立资源文件即可通过。
- **两段式提审**：不带 `--yes` 只会生成 `preview_url` 供作者自测，不会影响线上版；确认无误后带 `--confirm-submit`（即 `--yes`）才会提交审核。

## 5. 抖音小站 (`douyin-interact-bridge-cli`) 退出码含义

| 退出码 | 真实含义 | 处理方式 |
| :-: | :--- | :--- |
| `3` | CLI 或随包 Skill 刚刚自动更新，原命令尚未执行 | 重新读取新版 Skill 或直接重跑原命令 |
| `4` | 未登录或登录已过期（30 天有效） | 运行 `node publish.mjs login --platforms douyin-xiaozhan` 在浏览器点授权，再跑 `auth wait --json` |
| `5` | 校验/容器规范不通过（例如未拆分 Feed 与详情页、使用外部未离线资源） | 按 `douyin-interact-bridge-skill` 完成 Feed/详情拆页和双 DPR 无头自检 |
| `7` | **并非报错**：表示已正常打开浏览器授权页或投稿页，等待用户确认 | 在浏览器点确认即可 |

## 6. 抖音兴趣卡 (`interest-card-cli`) 提示不兼容或 `CARD_PUBLISH_WEB_ONLY`

- 普通单文件 H5 目录不能直接当成抖音兴趣卡上传，兴趣卡工程根目录必须包含通过 `interest-card-cli pull` 或 `create --blank` 建立的 `.dycard/project.json`。
- 如果工程已升级为「个人页作品」（`cardType: "post"`），CLI 提交会返回 `CARD_PUBLISH_WEB_ONLY`，按返回里的 `projectUrl` 在创作者中心网页端发布即可。

## 7. YouTube Playables / 小红书 / 抖音的外链离线化告警

- `inspect` 或在线页提示「检测到外部 URL 引用」时，表示代码引用了外部 CDN（如 `cdn.jsdelivr.net`、`unpkg.com` 或外部图床）。YouTube Playables、小红书小工具与抖音小站均要求包内资源自包含，提审前请将脚本、字体、图片、音频全部下载进项目相对目录并用相对路径引用。
- YouTube Playables 正式提审还要求接入官方 `ytgame` SDK（至少调用 `ytgame.game.firstFrameReady()` 与 `ytgame.game.gameReady()`）。

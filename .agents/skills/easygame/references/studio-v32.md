# EasyGame 3.2 · 发布任务中心

在仓库根目录运行 `node .agents/skills/easygame/scripts/publish.mjs studio --workspace examples`。已安装的 Skill 可从自己的 `scripts` 目录运行 `node publish.mjs studio --workspace <游戏目录>`。

1. 在第 3 步点击「环境自检」。基础打包需要 Node 18+；推荐使用 Node 22 或 24。适配验收会尝试加载三个可选依赖并实际启动带沙箱的 Chromium。缺少依赖时，可确认安装到 Skill 的 scripts 目录，并按需下载浏览器。系统依赖、Node 与平台授权需自行处理。平台工具使用「一键安装所选缺失工具」。
2. 先上传预览，核对结果，再正式提交。普通任务校验工程文件、配置和素材摘要，修改后请重新预览。六端适配使用独立的冻结版本和回执机制。小红书在结果卡片及确认窗口显示真机二维码，须核对分级提醒、扫码试玩后勾选本次确认。CLI 用户在当前包已有预览且已验证时追加 `--xhs-preview-confirmed`，不能在项目配置中永久批准。
3. 任务在 Studio 的子进程中运行，网页可以刷新；请保持服务运行。同一服务中每个项目一次只能执行一个任务。任务中心按项目保留最近 30 次操作的时间、版本、平台与结果，索引存放在 `~/.easygame/publish-jobs`。详细报告见工程 `dist-publish/publish-report.json`，历史摘要见 `publish-history.json`。普通打包会更新同名输出，如需保留独立版本请使用冻结发布或另选输出目录。
4. 最新任务有明确失败项时，可点「仅重试失败平台」。已完成、缺配置、已有部分上传成果或结果不明的目标均不自动重发。涉及正式提交时需重新核对范围。任务中断或未取得明确回执，请先在官方后台核对。

## 命令与返回值

- `node publish.mjs version`：产品版本。平台注册表的 `schemaVersion` 是数据结构版本。
- `node publish.mjs doctor --environment --json`：运行环境检查；加 `--auth` 查询平台登录态。`environment[]` 包含结果、版本和修复建议。
- `plan/pack/run --json`：每项的 `status` 保留平台原始操作状态，`bucket` 用于汇总。`ok` 表示执行未出现错误；`complete` 表示没有待操作项或执行错误，上传预览完成仍不代表上线。`pending` 为待配置、就绪、待上传/交接与待扫码之和；`precheckBlocked` 是 `blocked` 的子集。两项都不要重复计入总数。
- 工作台的 `POST /api/publish` 传 `background:true` 返回 HTTP 202 和 `jobId`；通过 `GET /api/publish/jobs?projectName=...&id=...` 查询任务及最近结果。默认仍等待最终报告。重试带 `retryOf` 和最近任务返回的 `retry` 平台列表，正式提交先调用 `/api/publish/prepare` 取得一次性确认。

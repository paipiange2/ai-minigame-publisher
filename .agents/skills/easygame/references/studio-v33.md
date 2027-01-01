# EasyGame V3.3 · 素材与体检

先在工作台选一个本地游戏，再打开「素材与体检」。首次使用建议先点「仅体检 18 个平台」，查看每个平台的阻塞项、建议和交付方式。选择推荐平台会跳转到发布页，是否上传由你另行决定。

## 生成与应用

1. 勾选需要的任务和语言。默认处理全部平台；也可以只看发布页已选平台。多语言配图采用所选语言列表中的第一种，单独勾选一种语言即可生成对应海报。
2. 点「生成所选内容」。可单独下载图片、视频、文案，或下载包含 `report.json` 的 `materials.zip`。文件保存在项目的 `dist-publish/promo/<任务编号>/`，不混入游戏 ZIP。
3. 切换语言，核对标题、短简介、详细介绍、标签和分类。离线草稿沿用原标题，并使用本地模板；专业翻译可启用 AI 后再校对。短简介和中文标题用于小红书时各限 14 字符，官方类目仍需单独选择。
4. 勾选要应用的文案或配图并确认。写入 `publish.config.json` 前，原配置会保存到 `.studio-backup/promo-<任务编号>.json`。文案修改只应用当前语言；已下载的草稿和已排版的图片不会随之变化。工程变动后请重新生成。要回退时可将相应备份复制回 `publish.config.json`。

应用配图后，配置会直接引用该次输出目录的封面，以及选中小红书、哔哩哔哩时对应的图标和海报。**保留被引用的目录**，换电脑时一起复制。尺寸是建议稿，提交前仍以官方后台为准。

| 用途 | 文件 | 像素 |
| --- | --- | --- |
| 图标 | icon.png | 512 × 512 |
| 竖版封面 | cover.png | 900 × 1200 |
| 方图 | square.png | 1080 × 1080 |
| 横幅 | banner.png | 1280 × 720 |
| 竖版宣传图 | story.png | 1080 × 1920 |

## 试玩与环境

通过发布页的「环境自检」检查 Chromium。生成图片优先使用已选择的 AI 原画，其次为项目封面、游戏截图。试玩使用隔离浏览器；支持 [适配指南](adapt-v3.md) 中的 `adapt.replay`。只有交互断言通过才标记为验证通过。没有脚本时可能仅采集首屏或尝试可见的开始按钮、画布，不能据此判定游戏可通关。

静音 MP4 和循环 GIF 需要含 `libx264` 和 GIF 编码器的 FFmpeg。安装后将 `ffmpeg` 加入 PATH，重启工作台并执行 `ffmpeg -version` 检查。缺少 FFmpeg 时保留截图，缺少 Chromium 时可继续生成文案和体检结果。

## 命令行

以下在技能目录执行，将 `./game` 替换为实际项目路径。体检默认不登录；如需探测官方登录态，可加 `--auth`。推荐的最多三个平台按本地准备度排序，未核实授权、网页交接和源码交接均有标注。体检不代表平台审核结论。

```sh
node scripts/publish.mjs doctor --environment
node scripts/publish.mjs preflight ./game --json
node scripts/publish.mjs promo ./game --languages zh-CN,en,ja,ko,es,fr --seconds 6 --json
node scripts/publish.mjs promo ./game --parts check,copy --platforms crazygames,itch-io
node scripts/publish.mjs promo ./game --parts video --seconds 10
```

`--parts` 支持 `check,copy,art,video`，默认全选。录屏时长为 3–20 秒。`partial: true`（退出码 3）表示有请求的内容未生成或模型回退，请查看 `warnings`。仅体检时读取 `check.rows` 中的阻塞项，退出码 0 表示检查已执行。

默认关闭 AI。启用前在工作台 AI 配置页保存兼容接口。`--ai copy` 使用 `chat/completions`，`--ai image --image-model 模型名` 使用 `images/generations`，`--ai both --image-model 模型名` 同时使用。生图可加 `--style "复古像素，暖色"`。使用 HTTPS 或本机回环服务；图片接口需返回 `b64_json`。模型请求只包含生成指令、游戏标题、简介及所选语言或美术方向，不上传游戏源码和截图。调用可能产生服务商费用；接口不可用或格式校验失败时自动回退并显示原因。

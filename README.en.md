# 拍片哥EasyGame — AI Mini-Game Multi-Platform Studio & Publisher (formerly `ai-minigame-publisher`)

[简体中文](./README.md) | **English** | [Live Online Site](https://paipiange2.github.io/easygame/) | [Changelog](./CHANGELOG.md) | [Linux.do](https://linux.do/t/topic/3433653)

**V3.7.0** · [Studio media & preflight](.agents/skills/easygame/references/studio-v33.md) · [11-Target Adaptation, Controlled AI Migration & Safe ZIP/Git Import](.agents/skills/easygame/references/adapt-v3.md): safe ZIP & Git repo import (`publish.mjs import` / `import-git` & Studio), read-only code diagnostics & SHA-256 backup/rollback `doctor --fix` / `--rollback`, controlled multi-file `aiMode=migrate` Canvas 2D extraction with verified replay cache, 18-platform preflight, six-language drafts, artwork/gameplay capture, plus dedicated migration for `douyin-xiaozhan`, `wechat-minigame`, `xiaohongshu-widget`, `taptap-maker`, and `google-playground`. AI is opt-in. Images and screenshots require Chromium; silent MP4 and GIF also require FFmpeg.

The Studio now runs publishing in the background, keeps the last 30 tasks per project, and retries only definite failures. Run `publish.mjs doctor --environment` to check Node, optional dependencies and Chromium. Confirm each Xiaohongshu preview on a real phone. A submission receipt is not a live listing.

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node.js-18%2B-blue.svg)](#requirements--security)
[![Online](https://img.shields.io/badge/Online-GitHub%20Pages-0ea5e9.svg)](https://paipiange2.github.io/easygame/)
[![Community: Linux.do](https://img.shields.io/badge/Community-Linux.do-orange.svg)](https://linux.do/t/topic/3433653)

> **Migration Notice (`easygame` is the latest official version)**: Starting from **v2.2.0**, `ai-minigame-publisher` has been renamed to **`easygame`**. All historical releases (`v1.0.0` – `v2.1.0`) and commit records remain intact in [CHANGELOG.md](./CHANGELOG.md). Existing installations continue to work; re-running the installer automatically upgrades to `~/.agents/skills/easygame`, cleans up the legacy folder, and inherits saved local keys from `~/.ai-minigame-publisher/` into `~/.easygame/`.

An out-of-the-box, zero-dependency Agent Skill (compatible with Antigravity, Claude Code, Codex, Cursor, and other `~/.agents/skills/` agents) that lets you **browse 400+ OpenGame templates, customize with or without an LLM, and publish AI mini-games to 18 platforms** (select one, a preset, or select all) via the built-in **v3.7 Local Studio UI (`publish.mjs studio`)** or CLI.

It automatically detects your project type, installs missing official platform CLIs, validates and builds clean ZIP packages, uploads via official CLIs / Open Cloud APIs with a two-step confirmation gate, and generates an offline visual publish dashboard (`launchpad.html`) for web-only portals.

---

## 10-Second Install (Just Send One Sentence to Your AI Agent)

Copy and paste this sentence directly to your AI Agent (Antigravity, Claude Code, Codex, Cursor, etc.):

```text
Install the easygame skill from GitHub https://github.com/paipiange2/easygame (docs: https://paipiange2.github.io/easygame/) by running install.ps1 (Windows) or install.sh (macOS/Linux), then launch and open the EasyGame Visual Studio (http://127.0.0.1:4173) in the background so I can immediately pick a template, sign in, and publish.
```

### Or Install via Terminal

#### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/paipiange2/easygame/main/install.ps1 | iex
```

#### macOS / Linux
```bash
curl -fsSL https://raw.githubusercontent.com/paipiange2/easygame/main/install.sh | bash
```

> You can also `git clone https://github.com/paipiange2/easygame.git` and run `install.ps1` / `install.sh` offline.
> If GitHub download is slow in your region, set `GITHUB_PROXY` (or let the script auto-fallback to `git clone`).
> Installs into `~/.agents/skills/easygame` (and mirrors into `~/.claude/skills/easygame` when `~/.claude` exists), automatically cleaning up any legacy `ai-minigame-publisher` skill folder, and **automatically launches EasyGame Visual Studio (`http://127.0.0.1:4173`) in the background** (set `NO_OPEN_STUDIO=1` to skip auto-open).

---

## 3-Step Visual Walkthrough (Auto-Opens `http://127.0.0.1:4173` After Install)

No terminal memorization needed—just click through the local Visual Studio (or double-click `start-studio.bat` / `start-studio.command` anytime):

### Step 1: Pick a Free OpenGame Template (36 Curated + 400+ On Demand)
Browse 36 curated templates instantly or click **Load All 400+ Templates**, pull a single game in one click, or switch to any existing local game folder.

![Step 1: Pick an OpenGame Template](./docs/assets/studio-1-templates.png)

### Step 2: Rename, Convert Cover & Play Live (Works With Zero AI)
Edit title, description, theme color, convert `cover.webp` → `cover.png` in one click, and test live in the right-hand preview iframe.

![Step 2: Customize & Play Live Without Any LLM](./docs/assets/studio-2-customize.png)

### Step 3: Select Platforms (or Select All), Scan QR / Paste Key & Publish
Scan QR / authorize CLI platforms (Douyin, Xiaohongshu, Bilibili Toy, TapTap), paste API keys visually (Roblox, itch.io, Meta), or bundle clean ZIPs for web portals—then click **Pack & Upload Preview** or **Confirm & Submit Live**.

![Step 3: Select Platforms, QR/Key Login & One-Click Publish](./docs/assets/studio-3-publish.png)

### Optional: Visual AI Setup With 1-Click Connection Test
Pick from 7 preset providers (DeepSeek, SiliconFlow, Qwen, Doubao, OpenAI, OpenRouter, local Ollama) or choose **Custom API** to freely configure any OpenAI-compatible **Base URL, API Key, and Model** (with 1-click model list fetch and live connection test)—all stored strictly in local `~/.easygame/`, or keep AI off completely.

![Optional: Visual AI Setup](./docs/assets/studio-4-ai-config.png)

<details>
<summary>View Offline Launchpad Preview (launchpad.html)</summary>

![AI Mini-Game Publisher Launchpad Preview](./docs/assets/launchpad-preview.png)

</details>

---

## Zero-Config Usage with Your AI Agent

Open your AI Agent inside any mini-game project folder and simply ask:

- **"Publish my mini-game to all compatible platforms"**
- **"Publish to Bilibili Toy, TapTap Play, and YouTube Playables"**
- **"Install any missing official publishing CLIs first"**
- **"Package for all platforms and open the launchpad"**

The skill automatically:
1. **Inspects the project** (HTML5 / Canvas 2D / Three.js / Douyin packages / Roblox `.rbxl` / Meta `.apk` / Godot / Cocos / Laya).
2. **Checks & installs official CLIs** via `setup --yes` after your approval.
3. **Protects live releases**: defaults to dry-run / preview upload (`--execute`) and only submits for public review when you explicitly confirm (`--confirm-submit`).
4. **Bridges web-only portals**: produces validated ZIP archives and a local `launchpad.html` with one-click Copy buttons + direct portal links (or browser-assisted form filling when your agent has a browser tool).

---

## Supported 18 Platforms

| Tier | Platforms | Automation Mode |
| :--- | :--- | :--- |
| **Tier A: Official CLI / Open API (9)** | **Douyin Xiaozhan**, **Douyin Interest Card**, **Bilibili Toy**, **TapTap Maker**, **TapTap Play**, **Xiaohongshu Widget** (`redapp`), **Roblox Build** (Open Cloud API), **Meta Horizon** (`.apk` via `ovr-platform-util`), **itch.io** (official `butler` CLI / ZIP fallback) | Automated check, CSP-safe package, preview upload / QR preview, and confirmed submission |
| **Tier B: Validated ZIP + Launchpad / Browser Assist (6)** | **YouTube Playables Builder**, **Google Playground**, **CrazyGames**, **WeChat Mini Game**, **Telegram Mini App**, **233 Leyuan** | Scans external URLs, size caps & SDK hooks (`ytgame` / CrazyGames / Telegram), builds clean ZIPs + `launchpad.html` |
| **Tier C: Studio Handoff Bundle (3)** | **Tencent Youdianling (CraftBuddy)**, **NetEase Xingxia**, **Unity Spark** | Generates clean source archive + `HANDOFF_GUIDE.md` + portal shortcut |

233 Leyuan (`233-leyuan`) generates an H5 ZIP and a checklist for publishing with the official 233 CLI.

Built-in presets (`--preset`): `all` (18), `opengame-combo` (6), `cli-auto` (9), `cn-h5` (8), `global` (8), `indie-web` (5), `traffic-viral`, `monetize-ads`, `story-narrative`.

---

## Using with OpenGame (3-Minute 3D/H5 Game + Multi-Platform Publish)

Pair **[OpenGame](https://github.com/nexu-io/opengame)** (`nexu-io/opengame`, upstream game creation/remix) with **`ai-minigame-publisher`** (downstream inspection, packaging, and publishing):

1. **Auto-detects OpenGame projects**: `inspect` recognizes `DESIGN.md`, `game.json`, `cover.webp`, and `sdk.js`, automatically infers title & summary, and flags `cover.webp` when PNG/JPG is needed for CN portals.
2. **Dedicated `--preset opengame-combo`**: targets **Bilibili Toy, TapTap Play, Douyin Xiaozhan, YouTube Playables, itch.io, and CrazyGames** in one shot.
3. **Run immediately**:
   ```bash
   node ~/.agents/skills/easygame/scripts/publish.mjs inspect ./my-opengame-project
   node ~/.agents/skills/easygame/scripts/publish.mjs run ./my-opengame-project --preset opengame-combo --execute --open
   ```

See the full walkthrough in [OpenGame Integration Guide](./.agents/skills/easygame/references/opengame-integration.md).

---

## Direct CLI Usage (Optional)

Try it immediately with the included `examples/demo-h5` sample game:

```bash
# Launch the local visual studio (browse 400+ OpenGame templates, customize, select-all & publish)
node ~/.agents/skills/easygame/scripts/publish.mjs studio --workspace ./my-games

# List all 18 platforms and 9 presets
node ~/.agents/skills/easygame/scripts/publish.mjs list

# Check installed CLIs, env vars, and live login state (--auth)
node ~/.agents/skills/easygame/scripts/publish.mjs doctor --auth

# Auto-install missing official CLIs
node ~/.agents/skills/easygame/scripts/publish.mjs setup --preset cli-auto --yes

# Guided login for unauthenticated platforms (skips already logged-in ones)
node ~/.agents/skills/easygame/scripts/publish.mjs login --preset cli-auto

# Scan a parent folder containing multiple mini-game subprojects
node ~/.agents/skills/easygame/scripts/publish.mjs scan ./my-games-folder

# Pack all platforms for the demo game and open launchpad.html
node ~/.agents/skills/easygame/scripts/publish.mjs pack ./examples/demo-h5 --preset all --open

# Inspect multi-platform publish history & live auth status
node ~/.agents/skills/easygame/scripts/publish.mjs status ./dist-publish --live

# Dry-run / create a new TapTap draft app to obtain an appId
node ~/.agents/skills/easygame/scripts/publish.mjs create-taptap-draft ./my-game --dev-id <devId>

# Upload preview / draft to selected platforms (does NOT submit live; generates Xiaohongshu phone preview QR)
node ~/.agents/skills/easygame/scripts/publish.mjs run ./my-game --platforms "bilibili-toy,taptap-play,xiaohongshu-widget,youtube-playables" --execute

# Submit for review / publish live after explicit confirmation (add --xhs-preview-confirmed after scanning Xiaohongshu QR)
node ~/.agents/skills/easygame/scripts/publish.mjs run ./my-game --platforms "bilibili-toy,taptap-play,xiaohongshu-widget" --execute --confirm-submit --xhs-preview-confirmed

# Xiaohongshu Minitool management: CSP audit & ZIP / list / review status / local simulator
node ~/.agents/skills/easygame/scripts/publish.mjs xhs audit ./my-game
node ~/.agents/skills/easygame/scripts/publish.mjs xhs list
node ~/.agents/skills/easygame/scripts/publish.mjs xhs status --app-id <appId> --history
node ~/.agents/skills/easygame/scripts/publish.mjs xhs dev ./my-game
```

---

## Requirements & Security

- **Requirements**: **Node.js 18+** only, zero external npm packages.
- **Privacy & Credentials**:
  - No passwords, cookies, or API keys are ever stored or hard-coded in this repository.
  - CLI platforms use their own official OAuth / QR login flows; API platforms read secrets strictly from environment variables (`ROBLOX_API_KEY`, `META_APP_ID`, `META_APP_SECRET`).
  - The built-in ZIP packager automatically excludes `.env*`, `.git`, `node_modules`, and `publish.config.json`.
- **Disclaimer**: This tool orchestrates official CLIs, documented Open APIs, and standard local packaging without bypassing platform authentication or review gates. All platform names and trademarks belong to their respective owners.

## Tech Stack & Open Source Acknowledgments

This project ships with **zero external npm runtime dependencies**, building directly on open standards, open-source projects, and official platform toolchains:

| Category | Project / Technology | License / Source | Role in EasyGame |
| :--- | :--- | :--- | :--- |
| **Open Game Templates** | **[nexu-io/opengame](https://github.com/nexu-io/opengame)** | Apache-2.0 | Powers the 400+ open-source H5/3D mini-game template catalog; EasyGame curates 36 hits, pulls single templates on demand, and auto-detects `DESIGN.md` / `game.json` / `cover.webp` |
| **Runtime & Testing** | **[Node.js 18+](https://nodejs.org/)** (`http`/`https`/`zlib`/`crypto`/`node:test`) | MIT | Zero-dependency orchestrator, PKZIP builder, SHA-256 checksums, local Studio HTTP server, and built-in unit/integration tests |
| **Frontend & Imaging** | **Vanilla HTML5 / CSS3 / JS & Canvas API** | W3C Standards | Offline-first Visual Studio UI, Launchpad dashboard, and zero-dep in-browser `cover.webp` → `cover.png` conversion |
| **On-Demand Fetch** | **[Git](https://git-scm.com/) (`sparse-checkout`) & GitHub REST API** | GPL-2.0 / GitHub API | Downloads only the selected single OpenGame folder instead of cloning the ~1.9 GB repo, with automatic API fallback |
| **Optional AI Layer** | **OpenAI-Compatible Chat Completions & [Ollama](https://github.com/ollama/ollama)** | Open Spec / MIT | Optional 1-sentence game remixing via DeepSeek, SiliconFlow, Qwen, Doubao, OpenAI, OpenRouter, local Ollama, or any custom relay |
| **Official Platform CLIs** | **[itch.io butler](https://github.com/itchio/butler)**, **`@taptap/cli` (TapTap CLI with official Agent Skills)**, **`toy`**, **`douyin-interact-bridge-cli`**, **`@open-dy/interest-card-cli`**, **`redskillhub-upload` (`redapp`)**, **Roblox Open Cloud API**, **`ovr-platform-util`** | MIT / Official Vendors | Installed on demand from official sources; no proprietary third-party binaries bundled |
| **CI, Hosting & Stats** | **GitHub Actions**, **GitHub Pages**, **[Star History](https://github.com/star-history/star-history)** | GitHub / MIT | Dual-OS CI (`ubuntu` + `windows`), automated Skill ZIP releases, live web inspector, and Star History chart |

> Special thanks to the **[OpenGame (`nexu-io/opengame`)](https://github.com/nexu-io/opengame)** community (Apache-2.0) for the open-source mini-game template ecosystem. Please respect the upstream template license and each platform's publishing guidelines when remixing and publishing.

## Community (LINUX DO)

Shared and discussed with the **[LINUX DO](https://linux.do/t/topic/3433653)** developer community:

- Feedback, platform CLI updates, and bug reports are welcome via [LINUX DO](https://linux.do/t/topic/3433653) or [GitHub Issues](https://github.com/paipiange2/easygame/issues).
- Pull requests adding new official platform CLIs or packaging checks are always welcome.

## Star History

<a href="https://www.star-history.com/#paipiange2/easygame&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=paipiange2/easygame&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=paipiange2/easygame&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=paipiange2/easygame&type=Date" />
 </picture>
</a>

## License

[MIT](./LICENSE)

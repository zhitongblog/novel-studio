<p align="center"><img src="docs/brand/storyalter-lockup-light.svg" alt="StoryAlter · AI 故事工作室" width="520"></p>

# StoryAlter · AI 故事工作室

> 你的 AI 分身，写成小说，拍成短剧。（桌面客户端，原 Novel Studio）

[![CI](https://github.com/zhitongblog/novel-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/zhitongblog/novel-studio/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/Node-%E2%89%A518-339933?logo=node.js&logoColor=white)](package.json)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](desktop/)
[![Platform](https://img.shields.io/badge/Platform-Windows-0078D6?logo=windows&logoColor=white)](#)

把 **Unterm** + **Codex / Claude Code / Gemini CLI / Qwen Code / Qoder CLI** 编排起来，自动进行**多本长篇网文写作**，并在写作过程中**自动监控、自动应答**——AI 一发问就自动继续或采纳推荐项，无需盯着窗口。

> **三种界面，同一引擎**：
> - 🖥️ **桌面应用（Tauri 原生窗口）** — 推荐，`desktop/`，书架/写作工作台/实时镜像/用量都在图形界面里
> - ⌨️ **终端 TUI** — `novel`
> - 🔧 **CLI / MCP** — 脚本化与被 Claude Code 调用
>
> 桌面应用 = Tauri 原生外壳 + 网页前端(`ui/`) + Node 引擎(`novel serve`)。Tauri 启动时自动拉起引擎，零额外配置。

写作规范直接复用 codex 的 [`longform-webnovel-writer`](file://~/.codex/skills/longform-webnovel-writer) skill（设定圣经 / 分卷大纲 / 章节 .txt / 批次自检 / 反 AI 味标准），并落成每本书目录里的 `AGENTS.md` · `CLAUDE.md` · `GEMINI.md` · `QWEN.md`，确保**换模型不换文风**。

## 核心理念

- **每本书 = 一个 Unterm profile = 一个项目目录**。profile 把身份/环境绑定到独立窗口。
- **半自动·可视窗口**：点一下，自动开一个绑定该书 profile 的新 Unterm 实例 → 开代理 → 启动你选的模型 → 注入写作指令 → 你在那个可见窗口里实时观看 AI 写作。
- **Autopilot 自动监控应答**：编排器直连该实例的 MCP（TCP JSON-RPC），轮询屏幕与 busy 状态：
  - 选择/审批型提问 → 回车采纳高亮的**推荐/默认项**
  - `y/n` 型提问 → 自动应答 `y`
  - 写完一批空闲 → 自动发"继续"驱动下一批（有上限保护）
  - **每写够 N 批 → 自动插入一次「全文逻辑自检」**（默认每 5 批；查全书时间线/伏笔/人设/设定矛盾，写报告并修硬伤、更新 `continuity_ledger.md`）
  - 命中完成短语 → 自动停止

## ✋ 两种写作模式（全自动 / 逐批审核）

每本书可选写作模式，**开写前选**或**写作中随时切**，立即生效、无需重开窗口：

- **🤖 全自动**（默认）：autopilot 一批接一批连续写，无人值守。
- **✋ 逐批审核（半自动）**：每写完**一批**（≈每批章数，默认 3 章）就**停下等你审核**——你可以：
  - **批准并继续**：满意就放行，写下一批；
  - **按我的要求继续**：在输入框写下对下一批的要求（剧情走向 / 谁出场 / 节奏快慢 / 要避免什么…），AI 在满足该要求的前提下再续写——**让你更大程度左右剧情**；
  - **停止**：写完即收手、关窗。

> 在哪选：① 新建书「AI 立项」第二步有「写作模式」下拉；② 写作工作台「写作指令」下方有「写作模式（可随时切换）」；切到审核模式后，每批写完会在工作台弹出审核动作条。
> 实现：复用既有「全局确认门」——审核模式到点即设待确认、autopilot 据 `isPending` 挂起，你裁决后自动注入下一批指令并推进。持久化进 `book.writeMode`，重启/重挂会话后自动恢复。

> **关于"会不会一直写"**：全自动模式下 autopilot 会一批接一批连续写（适合长篇无人值守）。刹车有四道：①逐批审核模式（每批等你）②续写上限 `maxAutoContinue`（默认 40 次/会话）③完成短语 ④手动停止。
> 单批自检只看最近一批，**全书级逻辑漂移**靠周期性「全文逻辑自检」兜底（`fullCheckEvery`，设置页可调，0=关闭）。

## 是否需要 token / API Key？—— 不需要

Novel Studio 本身**零密钥**：它读取 Unterm 实例本地自动生成的 auth_token（自动，无需你提供），
写作额度消耗在 **各家 CLI 各自的登录**上（与本软件无关）。装上即用。

> 支持的本地 CLI：Codex、Claude Code、Gemini CLI、Qwen Code、**Qoder CLI**（国际版 `qoder` / `qodercli`；国内版 `qodercn` / `qoderclicn`）、Antigravity（agy）、Trae；另有网页版与 API / 本地模型。
> Qoder 安装——国内版：`curl -fsSL https://qoder.cn/install | bash`（Windows：`irm https://qoder.cn/install.ps1 | iex`）；国际版：`curl -fsSL https://qoder.com/install | bash`（或 `npm install -g @qoder-ai/qodercli`）。
> 首次运行后在界面输入 `/login` 登录，或设 PAT（国内版 `QODERCN_PERSONAL_ACCESS_TOKEN`，国际版 `QODER_PERSONAL_ACCESS_TOKEN`）。桌面端检测到模型未安装时，可直接在引导弹窗点「📦 一键安装」，在内置终端执行官方安装脚本。

## 🖥️ 本地模型（免费 · 离线 · 稿子不出本机）

正文和封面都能接到跑在自己机器上的模型：零成本、零额度、断网可写、书名实验想出几十张封面就出几十张。
代价是慢——12G 显卡出一章 3000 字约 2–4 分钟（云端 20–40 秒），适合挂着长跑。

```powershell
novel local              # 体检：探服务 + 按你的显卡给出该装哪个模型 + 照着抄的命令
```

**选型结论：写中文网文用 Qwen，不要 Gemma。** Gemma 中文有明显翻译腔（正是本项目 `deslop` 与反 AI 味闸在治的东西），
而且 Gemma 只能看图不能出图——出图那半边它根本接不上。Qwen 这边有 Qwen-Image（20B，Apache 2.0）。

```powershell
winget install Ollama.Ollama
ollama pull qwen3:14b     # 12G 显存的甜点档；8G→qwen3:8b，24G+→qwen3.8:27b
```

然后在写作台的模型下拉里选 **「本地模型（Ollama·免费·离线）」** 即可开写。
出图在「设置 · 🎨 出图后端」切到「本机出图」（ComfyUI 或 SD WebUI）。

> ⚠️ **num_ctx 是最隐蔽的坑**：Ollama 默认上下文只有 4096 token，而本项目一次喂进去的上下文包有 8–15K。
> 超出部分会被**静默截断**——不报错，只是把设定圣经和大纲悄悄砍掉，然后模型开始跑题复读。
> 所以本项目认出 Ollama 后会绕开它的 OpenAI 兼容端点（那个端点不透传该参数），改走原生 `/api/chat` 显式传值。

完整部署与排错见 **[docs/本地模型.md](docs/本地模型.md)**。

> 本地和云端建议混着用：**正文长跑**用本地（量大、免费）、**立项/大纲/审稿/全文自检**用云端强模型（次数少但最吃推理）、
> **封面**用本地（书名实验一次出 6–8 张，云端按张计费很肉疼）。换模型不换文风——规范落在每本书的 `AGENTS.md` 里。

## 安装 / 打包

> 零运行时依赖，需 Node ≥ 18 和已安装的 Unterm（`C:\Program Files\Unterm\`）。

三种安装方式（任选其一）：

```powershell
# ① 全局命令（推荐）：装完任意目录可用 `novel`
cd D:\PM\storybook\novel-studio
npm install -g .
novel                         # 启动 TUI

# ② npm 包（拷到别的机器安装）
npm install -g D:\PM\storybook\dist\novel-studio-1.0.0.tgz

# ③ 便携 zip / 免安装：解压 novel-studio-1.0.0-portable.zip 后
node bin\novel.mjs            # 或双击「启动 Novel Studio.cmd」
```

打包产物（`npm pack` + 便携 zip）位于 `D:\PM\storybook\dist\`。

### 桌面应用（Tauri）

```powershell
cd D:\PM\storybook\novel-studio\desktop\src-tauri
cargo tauri dev      # 开发运行（自动拉起 Node 引擎 + 打开原生窗口）
cargo tauri build    # 生成 Windows 安装包(NSIS) → src-tauri/target/release/bundle/
```

桌面应用要求本机有 Node（引擎用）、Rust/Tauri（仅构建时）、WebView2（Win11 自带）。
引擎默认监听 127.0.0.1:8787，仅本地访问。

## 用法速览

```powershell
novel                 # TUI：书架 / 新建 / 开始写作 / 设置 / 自检 / 实例
novel doctor          # 环境自检：Unterm、模型可用性、运行实例、代理、本地模型服务
novel models          # 模型可用性
novel local           # 本地模型体检 + 按显卡的选型建议（该装哪个、装多大）
novel local import --file x.gguf   # ollama pull 拉不动时：手动下的 GGUF 一键导入

# 新建一本书（手动：生成 bible/index/outline + 各家上下文 + profile）
novel book new --title "灯下记" --genre "民国国术·以武正道" --words 200万 --batch 5
# 桌面 GUI 里还有「AI 立项」：只填题材+目标字数 → AI 起 3 个书名你选 → 自动搭设定圣经+全卷大纲+台账并开写

novel book list       # 书架

# 开始写作：自动开窗 + 开代理 + 启动模型 + 注入指令 + autopilot
novel write --book 灯下记 --model codex --task "开写第一卷前5章，写完自检"
novel write --book 灯下记 --dry          # 只生成 launch.ps1，不开窗（排错用）

# 运行中：穿插指令 / 实时镜像 / 停止
novel sessions                            # 列出运行中的写作会话
novel send  --book 灯下记 --task "把第3章的雨夜改成清晨"   # 中途插入指令到那个窗口
novel watch --book 灯下记                  # 把那个窗口的实时内容镜像到本终端
novel stop  --book 灯下记                  # 停止并关闭该窗口

# Token 用量统计（每本书累计，来自各 agent TUI 的 token 计数）
novel usage                               # 所有书
novel usage --book 灯下记                  # 单本

novel config set --workspace D:\novels --model codex --proxy auto --autopilot on
novel mcp             # 作为 MCP server 运行（见 mcp.json）
```

## 穿插指令 & 实时镜像（边写边干预）

写作会话启动后会登记到 `~/.novel-studio/sessions/`（含实例端口/令牌/pane/pid），因此**任意进程**都能连上同一个窗口：

- **穿插指令**：`novel send` 或 TUI「运行中的写作 → 穿插一条指令」，把临时指令通过 `session.input` 注入正在写作的窗口。你手动发指令时屏幕变化，autopilot 检测到活动会自动让位，不与你抢。
- **实时镜像**：`novel watch` 或 TUI「实时镜像」，轮询 `screen.text` 把窗口内容实时打到本软件里（回车/Ctrl+C 停止）。
- 多本书各自独立会话，可同时穿插/镜像。

## 三种主控界面（都内置 CLI + MCP）

| 界面 | 入口 | 适合 |
|---|---|---|
| **TUI**（默认） | `novel` | 日常多本书管理 |
| **CLI** | `novel <cmd>` | 脚本化 / 批处理 |
| **MCP server** | `novel mcp` | 让 Claude Code 等直接调用（`novel_create_book` / `novel_start_writing` …）|

## 书的项目结构

```
<workspace>/<书名>/
  novel_bible.md            设定圣经
  chapter_index.md          全局章节索引
  continuity_ledger.md      连贯性台账（含顶部「📌 当前态快照」与下方历史区）
  outlines/卷01分章大纲.md
  chapters/卷01/001章名.txt  仅正文
  reviews/001-005内容自检.md
  AGENTS.md / CLAUDE.md / GEMINI.md / QWEN.md   写作规范（codex skill 落地，各家通用）
  .studio/
    alter_persona.json      专属写作分身（Soul 灵魂 / Brain 大脑 / Body 躯体 / Experience 经验）
    canonical_state.json    五层事实库（book_contract / world / character_runtime / narrative / timeline）
    state_commits.json      事实库版本化变更记录（高风险变更自动进入待审批队列，支持一键回滚）
    payoff_ledger.json      结构化伏笔账本（setup → pending_payoff → paid_off + 逾期扫描）
    repair_tasks.json       局部 Patch 修复任务表（patch_first，带快照与模糊匹配回退）
    snapshots/              项目/卷/章节三级快照
```

## 🎭 StoryAlter × Novel Studio 融合能力

Novel Studio 已完整并入 **StoryAlter** 的四大核心系统，并支持从 StoryAlter 官网一键导出「Novel Studio 专属书包（`.novel-studio.zip`）」解压即写：

```powershell
# 1. 专属写作分身（Soul / Brain / Body）
novel alter presets                                      # 查看内置分身（热血爽文快刀手 / 诡秘悬疑布局师 / 权谋历史老辣笔 / 烟火年代质感流）
novel alter set --book "书名" --preset shuangwen_blade   # 绑定分身（写前自动注入上下文包）

# 2. 长篇质量保障 Quality v2（五层事实库 + 伏笔账本 + 局部 Patch 修复 + 健康度）
novel health --book "书名"                               # 查看项目健康度综合评分（0-100）
novel state set --book "书名" --layer character_runtime --scope "主角" --json '{"realm":"筑基期"}'
novel payoffs add --book "书名" --title "黑袍人符纸" --chapter 1 --importance 5
novel payoffs scan --book "书名" --chapter 35            # 扫描临期/逾期未回收伏笔
novel patch apply --book "书名" --file "chapters/卷01/001开局.txt" --from "旧句子" --to "新句子"

# 3. 拆书仿写与剧情多分支推演
novel clone --file sample.txt --title "新书名"           # 拆解样书提炼分身与脱胎换骨新书大纲
novel simulate --book "书名" --chapters 5                # 基于当前台账与结尾推演 3 条后续剧情分支
```

## 配置（`~/.novel-studio/config.json`）

| 键 | 说明 |
|---|---|
| `workspace` | 书库根目录 |
| `defaultModel` | `codex` / `claude` / `gemini` / `qwen` / `qoder` / `agy` / `trae` |
| `enableProxy` / `proxyNode` | 启动实例时是否开代理、用哪个 unterm 代理节点（`auto`=跟随 proxy.json）|
| `autopilot.enabled` | 是否自动监控应答 |
| `autopilot.maxAutoContinue` | 自动"继续"次数上限（防失控）|
| `autopilot.continueText` | 自动续写时发送的指令文案 |
| `autopilot.pollMs` / `idleConfirms` | 轮询间隔 / 判定空闲所需稳定次数 |

## 工作原理（技术）

1. `unterm.exe --profile book-<slug> start --always-new-process --cwd <书目录> -e pwsh -File .studio/launch.ps1` 起一个**独立新实例**。
2. 轮询 `~/.unterm/instances/*.json` 定位新实例，拿到 `mcp_port` + `auth_token`。
3. TCP 连接该端口 → `auth.login {token}` → 用点号方法名驱动：`session.list` / `session.status`(busy) / `screen.text`(读屏) / `session.input`(注入按键) / `proxy.switch`(开代理)。
4. `Autopilot` 循环：busy 时等待；屏幕稳定且像在等待时，按规则注入应答。

## 📄 License

[MIT](./LICENSE) © 2026 zhitongblog

> 仓库只含**程序源码**，不含书稿（书稿在独立的书库目录）、本地配置与 API Key。
> 自带 `.github/workflows/ci.yml`：Node 引擎 `node --check` 语法检查 + Tauri 外壳 `cargo check`（Windows）。

---

— 生成于 Novel Studio，遵循 doaipm「高保真优先、speak it & AI builds it」。

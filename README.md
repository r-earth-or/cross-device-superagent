<div align="center">

# cross-device-superagent

**在这里发一句话，让散落在你每台设备上的 Claude Code、Codex 和 Antigravity CLI 现场干活。**  
名字暂时还没想好，先用cds吧~

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-339933.svg)](https://nodejs.org/)
[![Harness](https://img.shields.io/badge/harness-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20CLI-8957e5.svg)](#平台与状态)

[演示](#演示) · [核心体验](#核心体验) · [快速开始](#快速开始) · [工作方式](#工作方式) · [技术参考](docs/reference.md)

</div>

## 演示

![演示：在输入框发一句话，消息化作光束抵达家里台式机上的 Codex 现场干活并回传结果](docs/images/demo.gif)

<p align="center"><sub>在中心发一句话 → 自动匹配设备与项目 → 光束直达边缘设备上的 Codex / Claude Code / Antigravity CLI 现场执行 → 完成后把结果带回中心。<a href="docs/images/demo.mp4">观看高清视频 (demo.mp4)</a></sub></p>

## 最酷的是什么

你不用再 SSH 到每台机器、切换十几个终端窗口、或者重新向云端助手交代一遍项目背景。

- 坐在手机或浏览器前发一句：**「把支付超时修好、跑完单测，写完之后让 Claude Code 做一遍 code review。」**
- 你不用手动指定哪台机器：中心会**自动学习**各台设备上的项目与历史会话，直接把任务路由到最合适的**原设备、原目录、原会话**。
- 还能编排**多 harness 接力协作**：比如先让 Codex 带着本地 `AGENTS.md`、Skills、MCP 修完代码过测，再自动交给 Claude Code 做 code review；跑完了通知你，卡住了才问你。

![架构总览：以 cross-device-superagent 为中心向左右对称发散到办公室 MacBook、内网测试服务器、家里台式机和 GPU 工作站](docs/images/overview.png)

## 别让本地攒下的上下文归零

云端 Agent 和另起炉灶的多端助手，往往让你陷入同一个死循环：换个入口，就得把项目背景、工具权限和会话历史从头讲一遍。

cross-device-superagent **不替代**你现有的本地工作流，而是把各台设备连成一个整体：

![上下文与记忆闭环：左侧汇聚本地项目规则、直接聊的原生会话与任务进展，居中沉淀为记忆中枢，右侧反哺共享摘要、精准续接与可回滚日志](docs/images/context-hub.png)

| | 云端 / 另起炉灶的 Agent | cross-device-superagent |
| --- | --- | --- |
| **执行现场** | 隔着云端 sandbox，碰不到你的机器和运行中服务 | 直达任意授权设备的原目录、原终端、原会话 |
| **本地上下文** | `CLAUDE.md` / `AGENTS.md` / Skills / MCP 基本归零 | 原生直接复用，零迁移成本 |
| **直接聊天同步** | 白天在终端改方案，云端助手毫不知情 | 介入会话自动回传简报 + 凌晨 3 点做梦复盘 |
| **部署与数据** | 依赖外部云端，模型与隐私受限 | 全自托管，Worker 单向出站，模型可接内网推理 |

## 核心体验

- **自动选设备 + 多 harness 协同，专属 Watcher 盯盘**　主 Agent 基于自动沉淀的项目摘要与记忆自行路由，无需你手动报机器名；每个任务配一个独立的 watcher，负责拆解多步骤与多 harness 接力任务（如 Codex 实现 + Claude Code 审查）、巡检和按证据验收。普通问题自己消化，真正需要拍板时才打扰你。
- **沿用本地上下文与权限**　派工时在原项目目录启动原生 Claude Code / Codex / Antigravity CLI，照常加载本地规则、Skills、MCP 和已有会话。权限继承你的本地配置（受委派回合以 `auto` 为下限），遇到需要人工确认的提问、工具审批或计划审批会实时回传中心，绝不盲目跳过权限。
- **终端直接聊，记忆不断层**　被介入过的会话自带轻量回报约定（随会话保存，不依赖钩子，`claude --resume` / `codex resume` 照常生效）。之后你绕过中心直接和本地助手说话，变化会自动同步回中心；空闲时（默认凌晨 3 点）「做梦」Agent 只读复盘主对话、任务进展和原生会话，更新长期记忆与项目摘要并留存可回滚日志。
- **浏览器直达现场，运维省心**　在 Web 工作台直接浏览各设备的文件树、Markdown / 图片 / Word，以及穿透预览开发服务页面（支持 WebSocket 热更新）。一行命令接入设备，Worker 与中心同源构建，在线一键更新。

## 快速开始

### 前置条件

- （**推荐**）：将所有设备置于同一局域网或虚拟局域网中（如 Tailscale、WireGuard 等）。
- **一台运行中心的机器**：安装 Docker（`compose.yaml` 默认 `network_mode: host`，Linux 开箱即用；macOS / Windows 的 Docker Desktop 需开启 Host Networking 或改用端口映射）。
- **要接入的边缘设备**：Node.js 24+，并已安装、登录至少一个受支持的助手（`claude`、`codex` 或 `agy`）。
- **一个模型 API**：OpenAI Chat Completions / Responses 或 Anthropic Messages 兼容接口。**用于中心的主 Agent 路由、watcher、做梦和项目摘要**，与各设备上 Claude Code / Codex / Antigravity CLI 自己的账号订阅相互独立。（本系统使用pi agent作为内核，因此你可以使用pi支持的订阅，通过环境变量自动接入）

### 1. 启动中心并登录

```sh
curl -fsSLO https://raw.githubusercontent.com/r-earth-or/cross-device-superagent/main/compose.yaml
docker compose up -d
docker exec superagent-center cat /var/lib/superagent/center/initial-password.txt
```

打开 `http://127.0.0.1:8787/`，用上面打印的初始密码登录并按提示修改密码。

### 2. 接模型、连设备、装插件

- **接入中心模型**：在「**设置 → 通用 → 模型接入 → 模型接入管理**」添加你的模型接口，并设置首选与备选模型。
- **接入边缘设备**：在「**设置 → 设备 → 新建设备**」填写设备名后，把生成的一次性命令粘贴到目标设备终端运行（支持 Linux / macOS `sh` 与 Windows PowerShell），或把「交给 Agent」提示词直接发给那台设备上的编程助手。
- **安装执行端插件**：出于安全考虑，Worker 启动时不会自动下载插件。设备上线后，点该设备的「**插件与版本**」，手动安装官方的 **Claude Code**、**Codex** 或 **Antigravity CLI（`agy`）** 插件。
- **接入 ACP 助手**　首次使用先将中心和 Worker 升级到 0.3.0 或更高版本。在「插件与版本」加载独立的 ACP 插件，再点击 DeepSeek Harness 旁的「接入」。未发布版本请用下方的本地开发方式加载。ACP 可复用已有工作区，也可在开启自动发现时从会话中识别项目。Codex 只通过专属插件接入。

> 中心默认只监听 `127.0.0.1`。跨设备接入时请放在内网或 Tailscale / WireGuard 等 VPN 中，并先阅读「[安全须知](#安全须知)」。

### 3. 开始发号施令

在对话框里直接说人话：

- 「我的设备现在都在忙什么？」
- 「昨天改登录的那个会话把注册也一并改了，改完跑一遍 e2e。」
- 「把支付超时修好并跑完单测，写完之后让 Claude Code 做一遍 code review。」

习惯终端也可以直接用 CLI：

```sh
superagent pi        # 在终端直接与主 Agent 对话
superagent tasks     # 查看所有任务与派工状态
superagent catalog   # 查看在线设备、插件与项目目录
```

## 工作方式

- **中心**（本仓库）：Node.js 服务，内嵌 [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) Agent SDK，负责主 Agent 路由、任务 watcher、项目摘要、夜间做梦和状态持久化（SQLite + 文件）。
- **Worker**：约 1 MB 的纯 JavaScript 单文件 ES 模块，由各设备自带 Node.js 24+ 运行，主动通过 WebSocket 单向出站连接中心。
- **插件**：专属插件分别适配单个 harness。独立的 ACP 插件可接入多个本机助手，按助手协商会话能力，整个包可独立更新。
  - 官方插件：[Claude Code](https://github.com/r-earth-or/claude-code-worker-context) · [Codex](https://github.com/r-earth-or/codex-worker-context) · [Antigravity CLI (agy)](https://github.com/r-earth-or/agy-worker-context) · [ACP](https://github.com/r-earth-or/acp-worker-context)

环境变量、接口、插件来源校验、租约与进度监督等完整说明见 [技术参考](docs/reference.md)。

## 安全须知

- **部署在内网或 VPN**：中心可调度所有已接入设备上的编程助手，切勿直接暴露到公网。
- **跨网络启用 HTTPS**：配置 `SUPERAGENT_TLS_*` 或反向代理，避免设备领取凭据时走明文。
- **控制授权与插件来源**：默认开启「自动发现助手已有项目」，会把专属插件和 ACP 发现的项目加入授权工作区；如需收紧请关闭后手动指定 `SUPERAGENT_WORKSPACES`。第三方插件运行在 Worker 进程内，拥有 Worker 的全部权限，请只安装可信来源的包。

## 平台与状态

当前处于早期 **alpha** 阶段，尚未正式发布，接口与配置可能变化。

- **Linux**：已支持（推荐）。
- **macOS**：实验性，安装脚本与 launchd 自启动待进一步真机验证。
- **Windows**：实验性，已提供 PowerShell 安装脚本、Named Pipe IPC 与计划任务。
- **Harness**：已支持 Claude Code、Codex、Antigravity CLI（`agy`），另通过 ACP 实测了 DeepSeek Harness（`dsh`）。

## 参与开发

部分测试会直接加载两个官方插件，请将三个仓库放在同一目录下，先安装并构建两个插件：

```sh
git clone https://github.com/r-earth-or/cross-device-superagent.git
git clone https://github.com/r-earth-or/claude-code-worker-context.git
git clone https://github.com/r-earth-or/codex-worker-context.git

(cd claude-code-worker-context && npm ci && npm run build)
(cd codex-worker-context && npm ci && npm run build)

cd cross-device-superagent
npm ci
npm run build:worker   # 生成 dist/release/superagent-worker.mjs（自更新测试需要）
npm test               # 构建并运行全部测试
```

联调 ACP 时，将 `acp-worker-context` 与 Core 放在同一父目录，先运行 `(cd ../acp-worker-context && npm ci && npm test)`。本机安装了 `dsh` 时，可在插件目录用 `npm run test:dsh` 测试跨进程续接和 Worker 重启。

如需在本地端到端联调尚未发布的插件：
- **开发分发源（推荐）**：使用 `docker compose -f compose.yaml -f compose.dev.yaml up -d --build`，通过 `SUPERAGENT_DEV_PLUGIN_DIRS` 直接从中心向 Worker 分发本地构建的插件；
- **本地目录直载**：在 Worker 上设置 `SUPERAGENT_PLUGIN_PATHS` 指向插件仓库目录即可跳过下载。

## 许可证

[Apache-2.0](LICENSE)，版权所有 © 2026 r-earth-or。

Claude Code 是 Anthropic 的商标，Codex 是 OpenAI 的商标，Antigravity 是 Google 的商标。示意图与演示视频中的图标仅用于说明兼容性，来自 [LobeHub Icons](https://github.com/lobehub/lobe-icons)（MIT）。本项目是独立的开源项目，与上述公司没有关联。

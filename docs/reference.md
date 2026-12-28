# 技术参考

面向部署者和开发者：接口、环境变量、安全细节和内部机制。产品介绍见 [README](../README.md)。

## 概览

中心保存用户任务和核心规则，在 Node.js 中嵌入 Pi SDK，通过 TypeScript 插件为主 Agent 提供派工和回报能力。Worker 是连接器，常规工作经插件交给端侧 harness。中心主机需要参与执行时，另注册一个本机 Worker。

终端入口 `superagent pi` 可以直接和中心主 Agent 对话。Ctrl+T 展开任务，查看每个会话的执行设备和 harness；Ctrl+R 回答指定问题。

主 Agent 在一个根任务中安排并行或有依赖的子任务。Worker 主动连接中心，中心通过 WebSocket 推送已入库的派工。用户回到 harness 原生会话补充要求后，主 Agent 能据此修订后续步骤。

[Claude Code](https://github.com/r-earth-or/claude-code-worker-context)、[Codex](https://github.com/r-earth-or/codex-worker-context) 和 [Antigravity CLI](https://github.com/r-earth-or/agy-worker-context) 使用专属插件。通用 ACP 插件 `@cross-device-superagent/acp-worker-context` 在独立仓库维护，一个包可接入多个本机助手。

## Web 工作台与任务 watcher

**启动 Web 工作台**　中心启动后在同一端口提供工作台，默认地址为 `http://127.0.0.1:8787/`。首次启动时，中心生成临时密码，打印到日志，并写入状态目录下的 `initial-password.txt`（权限 0600，默认位于 `~/.superagent-center/`，可用 `SUPERAGENT_STATE_DIR` 修改）。使用该密码登录后，登录页会要求立即改密，新密码至少 8 位。改密成功后，所有网页会话失效，`initial-password.txt` 被删除。网页会话有效期为 30 天，使用时自动续期，每天最多续期一次。会话信息保存在中心数据库中，浏览器和中心重启后仍可使用。改密前服务端只提供登录页：`/console/*` 与 `/console/events` 对该网页会话返回 403/401，直到完成改密。网页会话发起的写操作必须携带 `x-superagent-web: 1` 请求头（CSRF 防护）；CLI 令牌不受影响。

**HTTPS**　设置 `SUPERAGENT_TLS_HOST`、`SUPERAGENT_TLS_PORT`、`SUPERAGENT_TLS_KEY`、`SUPERAGENT_TLS_CERT` 后，中心另开一个 TLS 监听，提供与明文端口相同的接口、工作台和 WebSocket。明文端口保留给本机 Worker 和 CLI，建议只绑定 `127.0.0.1`。经 TLS 登录时，会话 cookie 带 `Secure`。

**新增 CLI 命令**　仍使用 `SUPERAGENT_URL` 和 `SUPERAGENT_CLI_TOKEN`，可用 `superagent --help` 查看完整用法。

| 命令 | 作用 |
| --- | --- |
| `superagent tasks [--archived] [--status STATUS] [--q TEXT]` | 按状态、归档和关键词筛选任务 |
| `superagent status TASK_ID` | 查询任务、派工状态和最近活动 |
| `superagent cancel TASK_ID` | 取消根任务，已完结的任务返回 409 |
| `superagent archive TASK_ID` / `superagent unarchive TASK_ID` | 归档或恢复，只影响列表过滤 |
| `superagent supplement TASK_ID TEXT` | 向指定任务补充要求 |
| `superagent catalog` | 查看设备、插件、harness 和授权上下文目录 |
| `superagent sessions WORKER WORKSPACE [--refresh]` | 列出授权工作区中的原生会话 |
| `superagent session WORKER WORKSPACE SESSION_ID [--offset N] [--limit N]` | 读取一个原生会话的摘要 |

**停用和启用插件**　调用 `POST /console/plugins/<workerId>/<pluginId>/disable` 或 `.../enable`，也可在工作台的设备视图中操作。停用标记保存在中心，立即退出派工候选，主 Agent 的目录也不再列出该插件。Worker 重新注册不会清除用户的停用标记。Worker 重新注册时没有声明的插件或工作区会从目录中移除。

**插件来源与信任**　harness 插件不打包进 Worker，各自在独立仓库发布到 npm，由 Worker 自己下载（中心只转发请求）。下载时不运行 `npm install` 和任何安装脚本：Worker 取 registry 元数据，按 `dist.integrity`（sha512）校验 tarball，用只接受普通文件的解包器解到 `<状态目录>/plugins/<id>/<版本>/`，再读取 package.json 的 `superagent` 清单 `{apiVersion, id, entry, binary?}`。插件可以在 `dependencies` 里声明最多 8 个运行时依赖，但每个都必须是精确版本；Worker 逐个按 sha512 取单个 tarball 解到插件的 `node_modules/`，不做传递解析（依赖自己再带 `dependencies` 会被拒绝），也不安装可选依赖和 peer 依赖。安装记录里留有每个依赖的版本和完整性校验值。

- **官方插件**：白名单写在 Worker 代码里（`src/worker/official-plugins.ts`），随 Worker 发布更新。只有当 npm 来源证明（provenance，SLSA v1）指明这个版本、这份 sha512 由白名单里的 GitHub 仓库构建时才安装，否则拒绝。第三方包不能使用官方插件的 ID。
- **第三方插件**：在工作台「设备设置 → 执行端」输入 npm 包名或 npmjs.com 链接（可带精确版本）并确认风险提示后安装（`POST /console/plugins/:workerId/install {spec}`，受 `/console/*` 会话/CLI 令牌和 CSRF 校验保护）。插件在 Worker 进程内运行，拥有 Worker 的全部权限。安装后标为「第三方」；如有来源证明，同时显示构建它的仓库。
- **更新与卸载**：`POST /console/plugins/:workerId/:pluginId/update` / `POST /console/plugins/:workerId/:pluginId/uninstall`（同样受 `/console/*` 鉴权和 CSRF 保护）。卸载过的官方插件不会被自动重新安装。插件有任务在运行时，安装新版本和卸载都会被拒绝。
- **开发**：`SUPERAGENT_PLUGIN_PATHS`（按系统路径分隔符分隔）指向本地插件目录，这些插件最先加载，并标为「本地开发」。`SUPERAGENT_NPM_REGISTRY` 可换成镜像 registry。非官方插件可通过 `SUPERAGENT_PLUGIN_<ID>_BIN` / `_MODEL` 收到可执行文件和模型设置。
- 已知限制：来源证明的签名由 npm registry 在发布时校验，Worker 信任 registry（HTTPS），再核对证明里的包名、版本、摘要和仓库，不在本机重新做完整的 Sigstore 签名验证。

**ACP 接入**　首次部署需升级中心与 Worker。通过「设备 → 插件与版本」安装 ACP，再逐个接入助手。加载插件时探测 PATH、常见 npm/NVM 全局目录和 Worker 状态目录的 `acp-agents.json`，探测不会启动助手。ACP 总开关开启时，已接入的助手在 Worker 重启或插件更新后重新握手。关闭总开关会停止加载其下的助手，并保存每个助手的接入选择。任务运行中无法关闭总开关。默认预设包括 DSH、OpenCode、Gemini CLI、Kimi CLI、Qwen Code、Devin、Grok Build，以及 WorkBuddy、Cline、GitHub Copilot、Qoder、Goose 等 ACP 注册表助手。ACP 0.1.4 起不再列出 Codex，请直接使用 Codex 专属插件。检测到 Claude Code、Antigravity CLI 时只推荐专属插件。接入选择保存在 `provider-acp.json`，卸载会保留，断开可取消选择。新增 CLI 后重启 Worker 重新探测。

总开关使用 `POST /console/plugins/:workerId/acp/disable` 和 `.../enable`，需要设备在线。单个助手的接入请求使用 `POST /console/plugins/:workerId/install`，请求体为 `{"providerId":"acp","agentId":"dsh","enabled":true}`，断开时将 `enabled` 改为 `false`。中心通过 `provider_set` 转发选择，只接受 Worker 上报的可选 ID。可执行文件及参数只能在 Worker 本机配置。改用专属插件前应断开同名助手，已有绑定不能跨插件直接续接。

**多助手插件接口**　API v1 保留 `createWorkerPlugin(host)`。多助手包可改为导出 `createWorkerProvider(host)`，通过同步的 `discover()` 返回 `{id, label, appearance?}[]`，异步的 `open(id)` 返回该助手的 Worker 插件。包与候选项放在 `runtime.providers`，仅接入成功的助手进入 `plugins` 并带 `providerId`。派工、停用和会话使用助手 ID，更新与卸载使用包 ID。ACP SDK 和启动预设随插件升级，变更 Worker 接口或官方白名单仍需更新 Worker。

**ACP 会话范围**　开启自动发现时，ACP 可从会话的 `cwd` 识别项目，也会复用已授权的工作区。通用 ACP 0.1.4 和 Antigravity CLI 插件 0.1.1 起，自动发现均跳过 `Documents/Codex` 及其子目录。显式配置的工作区仍然有效。各助手能否列出、回放、续接会话取决于握手结果。DSH 0.2.2-rc.5 的 ACP 接口返回 ID 和工作目录，支持列出及续接。ACP 插件 0.1.2 起从 DSH 本机日志补充标题、时间和对话，只读取已列出且目录与 ID 均匹配的会话。Codex 的非项目会话归组仍由 Codex 插件处理。

**授权工作区**　Worker 的 `SUPERAGENT_WORKSPACE` 仍是主工作区。`SUPERAGENT_WORKSPACES` 可追加其他授权工作区，格式为 JSON 路径数组或逗号分隔列表。这些工作区以可读、可续的上下文来源声明给中心，会话浏览器只能访问已声明的工作区。

**主 Agent 路由 + 任务 watcher**　主会话是用户唯一的对话对象和路由者：它只判断直接回答还是建立任务，从不自己规划步骤。每个 root 任务配一个持久的 watcher Pi 会话，从简报开始全权负责规划、派工、验收、续办和答复绑定会话；Worker 回报、执行结果和原生会话的反向同步（改口等）只进入 watcher。watcher 的提问、进展、完成或失败上报到主收件箱；对于 `question` 类上报，主 Agent 会先结合近期主对话（如用户说过「睡觉去了，明天早上看结果」「在开车」等）与 `MEMORY.md` 判断，能直接定下来的（或用户不方便时的非破坏性合理选择）可用 `superagent_route` 的 `answerQuestion`（带 `text`，以 `source: "router"` 记入任务对话）直接答复 watcher 而无需打扰用户，只有真正需要本人拍板时才用用户的语言转述。主 Agent 的上下文由代码保证不含 Worker 回报正文、结果摘要、证据与绑定细节。watcher 会话文件位于状态目录的 `pi-sessions/watchers/` 下，中心重启后复开同一文件；主收件箱持久化在 `router_events` 表中，重启后按顺序补处理。

| 环境变量 | 作用 |
| --- | --- |
| `SUPERAGENT_WATCHER_PROVIDER` | watcher 使用的模型提供方，默认同 `SUPERAGENT_PI_PROVIDER` |
| `SUPERAGENT_WATCHER_MODEL` | watcher 使用的模型，默认同 `SUPERAGENT_PI_MODEL` |

watcher 初始化失败或连续两次未提交决定时，中心用新会话文件重建一次（旧文件保留供审计）；仍失败则任务进入 `coordination_stalled` 终态，失败上报进主收件箱，由主 Agent 告知用户。主 Agent 永不接管执行。工作台在任务上显示 watcher 状态（active / rebuilt / failed）。

## 一键部署设备

工作台「设置 → 设备 → 新建设备」填写设备名称和三个选项后，弹窗内生成一次性安装方式，两种形式任选：终端命令 `curl -fsSL '<中心地址>/install/<安装码>' | sh`，或「交给 Agent」——一段可直接发给设备上编程助手的提示词（先读脚本再执行，失败即停，不外泄凭据）。安装码 15 分钟内有效，安装脚本领取凭据时即作废；中心只保存安装码和 Worker 令牌的 SHA-256。设备上线后弹窗自动显示「已上线」。

| 选项 | Worker 环境变量 | 作用 |
| --- | --- | --- |
| 自动发现助手已有项目 | `SUPERAGENT_AUTO_PLUGINS` | 启用专属插件和 ACP 的项目发现。关闭后只声明 `SUPERAGENT_WORKSPACE(S)` 配置的目录。插件需手动安装，Worker 启动时不会自动下载。 |
| 部署后生成项目摘要 | 仅中心保存 | 设备首次注册后，中心为每个项目启动一个隔离的 Pi 会话。Pi 经 Worker 只读查看这个项目的文件和会话，生成各执行端共用的一份摘要。生成过程不创建任务，也不在设备上新开会话。 |
| 继续对话后同步简报 | `SUPERAGENT_ALLOW_BRIEF` | 只针对本系统建立的任务：插件把简报约定写进派工的用户提示（随会话记录保存，直接 `claude --resume` 也有效）。用户之后直接在该会话里继续对话时，harness 每轮用本机 `report` 脚本提交 `session_brief`，中心交给该任务的 watcher 作为下一次决策的上下文（不单独唤醒），任务时间线显示为「会话简报」。关闭时 Worker 不注入约定并拒绝提交，中心也拒收。不使用钩子。 |

**执行端外观**　插件注册时可声明 `appearance {color, icon}`：主色为 `#RRGGBB`，图标为不超过 8 KB 的图片 data URI（SVG/PNG/WebP）。工作台用它区分 harness 标签和会话弹窗，图标通过 `<img>` 显示，SVG 里的脚本不会执行。

**设备备注**　设备卡片「⋯ → 添加备注」（`POST /console/devices/:id/note`，最多 500 字），备注完整进入路由索引，主 Agent 与 watcher 必须遵守。

**项目探索**　Pi 先看项目说明、顶层目录和用户近期会话，再按需搜索文件名、列子目录、读文件开头（最多 16 KiB）和会话概要或末尾内容（最多 24 KiB）。执行端缺少 `index_read` 能力时可改读文件和会话正文。工具会过滤中心派发的会话，拒绝越出项目的路径。每个项目最多调用 40 次只读工具，限时 6 分钟。Pi 自行判断何时已有足够依据，用 `project_finish` 提交摘要，未提交时取最后一条回复。

**摘要结构**　项目探索和后台「做梦」更新使用同一份写作要求。全文建议在 500 字以内，最多保存 1,000 字。首行用 60 字以内的一句话说明用途和主要技术栈。后面分行写「模块分工」「近期进展」「工作约定」，没有依据的部分省略。摘要只记录可核实的事实，排除文件路径和敏感信息。

**查看与更新**　打开项目后，会话浏览器顶部显示摘要全文。点击「重新生成」调用 `POST /console/devices/:id/summaries/refresh {workspace?}`，省略工作区时为整台设备的项目排队。接口返回 `202` 和入队列表，同一设备上的项目依次生成。更新期间保留上次结果。已有摘要在重新生成或「做梦」更新时采用新格式。

**渐进式路由**　主 Agent 和 Watcher 默认读取设备在线状态、已启用的插件、工作区数量和用户备注。项目摘要只在需要时查询。`superagent_projects` 可以按设备筛选，按关键词搜索项目名、路径和摘要全文。每页最多返回 8 个项目，每项展示首行，最多 60 字。指定 `workerId` 和 `workspace` 可以单独阅读全文。`superagent_devices` 提供整台设备的工作区声明和摘要，`superagent_sessions` 用于搜索和核对原生会话。

**会话上下文**　Pi 保留事件、回复、进度报告和工具记录。当前任务、设备和记忆快照仅在处理该事件时可见，工具调用后仍可使用，后续事件不会累积旧快照。重新打开旧会话时，Pi 通过 `context_edit` 从模型上下文移除旧快照，保留原始记录。主 Agent 需要补查主对话时可用 `superagent_history` 分页读取，附件只提供文件引用。

**会话检索**　提供 `keyword` 时，中心优先返回标题命中项。支持 `session_search` 的 Worker 还会在本机按需检索目标、首条与近期提问、已有压缩摘要和近期答复。答复最多保留最近 32,768 个字符。缺少答复时尝试读取最近 32 KiB 的会话摘录。每页最多检查 12 条会话，下一页传入 `offset: nextOffset`。`incomplete` 统计本页未能完整检查的候选。检索只返回匹配字段和会话标识，正文需单独读取。每个插件在内存中缓存最多 256 条索引，会话更新时间或大小变更时重新提取，无需模型调用。

**运行状态、租约与进度监督**　提交任务异步返回。执行期间 Worker 持有原生或后台受控运行态，并在每次派工建立 17 分钟本地单调租约（`DEFAULT_LEASE_MS`，可用 `SUPERAGENT_RUN_LEASE_MS` 覆盖；中心续租时只发「续租」，时长始终以 Worker 自己的配置为准）。17 分钟让 5、10、15 分钟三次巡检都落在同一租约内，并给中心回执和 watcher 决策留出余量。Worker 每 15 秒通过 WebSocket 心跳发送精简 `RunActivity` 快照（含 `activeTool`、`elapsedMs`、`leaseRemainingMs` 与中心 `observedAt`，90 秒未刷新后过期），并在有进展时批量聚合上低频 `run_progress`（`commentary` 文本与聚合后的工具计数，默认每 3 秒或 20 秒刷出）。每次执行带独立 `epoch`，Worker 重启接回后序号从 0 重新计数也不会被当成重复；断线期间的进度在 Worker 本地缓存（每个派工最多 50 批），重连后补发。中心把进度写入 SQLite 的 `run_progress` 表（每个派工保留最近 50 条），中心重启后仍可查看。Web 工作台不再轮询完整详情接口，而是经 `/console/events` 的 `invalidate` 实时刷新 `GET /tasks/:taskId` 返回的 `dispatches[].progress` 与 `activity`；也可用 `GET /console/catalog/sessions/:sessionId/status?workerId=...&pluginId=...` 查询会话派工（未关联返回 `untracked`）。

中心侧在派工进入运行后每 5 分钟（`DEFAULT_WATCHER_CHECK_MS`，测试可通过 `watcherCheckIntervalMs` 缩短）向对应任务的 watcher 投递一次 `step_check`（携带 `elapsedMs`、`leaseRemainingMs`、`workerOnline`、增量 `recentProgress` 与 `undelivered`；短于检查间隔的任务不触发）。watcher 可在 `superagent_decide` 中返回 `renewLease`（下发 `lease_renew` 重置租约）、`steer`（下发内联纠偏指令并重置租约）或 `cancel`（中止仍在执行的步骤）。设备离线时续租和纠偏会被直接拒绝，由 watcher 判断等下一次巡检还是汇报失败；纠偏从不在重连后补发，避免依据过时的上下文（或在用户已人工介入后）再次打断。决策提交与发送之间恰好断线时，下一次巡检的 `undelivered` 会如实列出未送达的指令。

**运行中提问与先计划后执行**　插件可通过 `askCenter` 在原生回合仍在进行时向中心提问（Claude Code 的 `AskUserQuestion`、Codex 的 `requestUserInput`）。Worker 发出 `run_question`，中心记为 `live_question` 事件交给 watcher；watcher 同样会收到 `MEMORY.md` 背景记忆。若现有信息（任务 brief、上下文、历史会话/文件）或用户习惯偏好已足以确定答案，或用户暂不方便且存在非破坏性的合理默认选项，watcher 可直接用 `answerQuestion` 作答（并在 `answer` 或最终摘要中简述选择与理由供用户复核）；否则用 `waiting.liveQuestionId` 上报到主 Agent，由主 Agent 先结合主对话（如用户正在开车、睡觉等）与记忆判断是否代答（`answerQuestion` 带 `text`），仅在确实需要本人决定时再转问用户，收到答复后再原文转交。等待期间 `step_check` 可持续续租；若后续巡检仍未收到答复且问题非破坏性，watcher 也可在巡检中直接用 `answerQuestion` 依据上下文和习惯收口（同时清除待答提问），避免回合超时。答案经 `question_answer` 回到同一回合。Worker 重连后会重发未答的问题，中心对已答问题直接补发保存的答案。若设备离线或租约剩余不足 1 分钟，`askCenter` 返回 null，插件结束本回合并把问题作为普通 `question` 报告上报，之后按续接会话的方式回答。步骤 brief 带 `planFirst: true` 时（仅限声明 `plan_first` 能力的插件，目前是 Claude Code），执行端先在计划模式下产出方案，以 `plan_approval` 提交；watcher 在 brief 范围内且符合已知偏好时可自行批准，不足处可用 `approved: false` 带着反馈退回重做，不确定或越界、破坏性/不可逆、任务明确要求本人拍板时用 `waiting` 上报主 Agent/用户。若 Worker 与中心断线超过租约期且未收到续租，本地计时器不会因断线暂停，到期后安全中止本次运行并在重连后回报 `status: "failed"`（摘要带 `lease_expired`，不盲目重试）。Worker 优雅重启时通过 `detachSignal` 与持久化 `runtimeMeta` 脱离而不强杀支持后台的会话，启动后经 `needsReconcile` 调用插件 `reattach` 接回确认结果；无法接回或崩溃无法验证时才落入 `execution_unknown`。

**会话同步与新项目索引**　Worker 注册后，中心用 `session_sync_config {enabled}` 下发这台设备的自动同步开关。开启时，Worker 立即并每 15 分钟（`SUPERAGENT_SESSION_SYNC_MS`，0 表示本机关闭）重新发现项目，并发送 `session_digest`，内容是各工作区会话列表的 SHA-256 和数量；关闭时不再上报。每台设备有两个开关（`POST /console/devices/:id/sessions/settings {autoSync?, indexNewProjects?}`）。「自动同步」开启时，中心采用上报里的项目列表，只对哈希变化的工作区用 `list_sessions` 拉取完整列表，存入 SQLite 的 `session_index` / `session_sync` 表，设备离线时也能浏览。`session_digest` 还带每个插件各自的项目列表（`plugins`），中心按插件分别更新，各 harness 标签只显示自己的项目。附属开关「同步后为新项目生成项目摘要」在自动同步开启时生效：同步后，还没有摘要的项目排队生成。「同步会话」按钮（`POST /console/devices/:id/sessions/sync`）会发送 `sync_sessions`，等待设备回报后拉取全部工作区；设备超时不回报时，直接拉取。会话浏览器是一个弹窗，打开期间每 5 秒直接向设备重读列表（已打开的会话则追加新增的对话），并随中心的实时事件更新，没有刷新按钮。

**安装包**　`npm run build:worker` 用 esbuild 把 Worker 和全部依赖打成一个 ES 模块 `dist/release/superagent-worker.mjs`（约 1 MB），并写出 `manifest.json {version, sha256, size}`。它是纯 JavaScript，同一个文件在 Linux、macOS、Windows 的任意 CPU 上用设备自带的 Node.js 24+ 运行，跨平台交给 Node。中心镜像构建时一并生成并内置这个包（`SUPERAGENT_RELEASE_DIR` 可指向别的目录），所以设备上的 Worker 永远与中心出自同一次构建。Linux/macOS 安装脚本（`GET /install/:code`）先检查 Node 版本再下载到 `$SA_HOME/bin/superagent-worker.mjs`；Windows PowerShell 安装脚本（`GET /install/:code/ps1`）使用 `POST /install/:code/redeem?format=json` 写入 `worker.env.json`，注册当前用户登录时的交互式任务计划 `SuperagentWorker`（兼容 Computer Use 且支持自更新退出码 75 重启），本机 IPC 使用 Windows Named Pipe。

**Worker 更新**　Worker 注册时上报 `runtime`：版本、自身文件的 SHA-256、Node 版本、平台，以及能否自我更新（从源码目录运行或文件不可写时不能，并给出原因）。设备设置的「Worker 版本」一栏显示当前与中心提供的版本，有三个操作：

- 「自动检查更新」开关（默认开，`POST /console/devices/:id/worker/settings {autoCheck}`）：开启时工作台随时比对；关闭后只显示上次手动检查的结果。
- 「检查更新」（`POST /console/devices/:id/worker/check`）：比对 Worker 的构建哈希与中心的包，不访问任何外部服务。
- 「更新」（`POST /console/devices/:id/worker/update`）：只在有新版本、设备在线且可自我更新时出现。中心发送 `worker_update {release}`，Worker 用自己的令牌从 `GET /worker/release` 下载，校验大小和 SHA-256，用本机 Node 试运行 `version`，再替换原文件（旧文件保留为 `.prev`），回复 `worker_update_result` 后像收到 SIGTERM 一样停下。有任务在运行时拒绝更新。安装脚本注册的 systemd / launchd 服务设置了 `SUPERAGENT_SERVICE_MANAGED=1`，由服务管理器重启；其它情况 Worker 自己以同样的参数启动新进程。

检查出可用更新（自动或手动）且设备能自我更新时，设备卡片显示「可更新」。

**安装位置**　默认 `~/.superagent-worker`（`SUPERAGENT_HOME` 可改），工作区默认 `$HOME`（运行前设置 `SUPERAGENT_WORKSPACE` 可改）。Linux 注册为 systemd 用户服务，macOS 注册为 launchd 服务，其它情况 nohup 后台运行；`SUPERAGENT_NO_SERVICE=1` 只安装不启动。

**中心地址**　命令中的地址默认取自浏览器访问中心时的 `Host` 与连接协议（设置 `SUPERAGENT_TRUST_PROXY=1` 后才信任 `x-forwarded-proto/host`），可用 `SUPERAGENT_PUBLIC_URL` 固定。设备跨网络接入时请走 HTTPS，否则领取凭据的响应为明文。

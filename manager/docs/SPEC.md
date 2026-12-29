# Agent-Hub 设计与实现规范（SPEC）

## 1. 目标与边界

- **定位**：在 `O:\VS Code Community\agent\manager` 既有静态资产管理工具（`rules` / `skills` / `plugins` / `mcp`）基础上，合并升级为 **Agent-Hub**：同时承担静态资产同步与三家 harness（**Codex**、**Antigravity**、**DSH**）动态跨端协作。
- **兼容性**：
  - 保留 `agent-mgr.cmd` 的全部现有命令与行为（`sync` / `status` / `clean` / `archive-legacy-agy`）。
  - 新增 `agent-hub.cmd` 作为主入口（`serve` / `ui` / `mcp --caller <h>` / `doctor` / `sync` / `status` / `clean`）。
  - 过渡期不删除 `plugins/antigravity/CodexAntigravityHandoff`。
- **持久化与抗更新**：源码与数据固定在 `O:\VS Code Community\agent\manager`，仅在三家官方用户配置目录注册 MCP 入口，绝不修改软件安装目录。
- **轻量化**：基于 Node.js `v24.22.0` 原生模块（`node:sqlite`、`node:http`、`node:crypto`、`fetch`）和已有依赖（`@modelcontextprotocol/sdk`、`zod`、`smol-toml`、`yaml`），Web 控制台采用零构建纯原生 HTML + CSS + ESM JS，以纯白为主体。

## 2. 本机实测协议契约（2026-12-29 探针验证）

### 2.1 Codex（`codex app-server` JSON-RPC stdio）
- 可执行文件默认：`O:\VS Code Community\agent\codex\bin\codex.exe`（支持 `registry.yaml` / `AGENT_HUB_CODEX_BIN` / `DUET_CODEX_BIN` / PATH 覆写）。
- 握手：`initialize { clientInfo, capabilities: { experimentalApi: true } }` -> `initialized` notification。
- 工作区挂载：`project/list` 找包含目标 `cwd` 的最深 root，找不到则 `project/create`，在 `thread/start` 中传入 `projectId`。
- 模型与 Fast 模式（已从本机 `model/list` 与 JSON Schema 实测）：
  - `serviceTiers`: `[{ id: "priority", name: "Fast", description: "2x speed, increased usage" }]`。
  - `fast_mode: true` 映射为 `serviceTier: "priority"`（`turn/start` 传 `serviceTierForTurn: "priority"` 或 `serviceTier: "priority"`）；`fast_mode: false` 映射为 `"default"`。
  - `supportedReasoningEfforts`: 因模型而异（如 `gpt-6.3-astra` 支持 `low, medium, high, xhigh, max, ultra, persistent`）。
- 权限与挂起审批：
  - `fast`（极速）档位：`approvalPolicy: "never"`。
  - `default`（默认）/ `strict`（严格）档位：`approvalPolicy: "on-request"`。
  - 当服务端发来 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval` 或其他带 `id` 的服务端请求时，先经 `permissions.mjs` 评估：命中 `allow` 自动回包放行，命中 `deny` 自动回包拒绝，命中 `ask` **不设超时**写入 `approvals` 表并挂起等待 UI/API 决策。
- 会话控制：`thread/resume`（支持 `WRITER_BUSY` 写锁排队与 `THREAD_CHANGED` 校验）、`thread/fork`、`thread/name/set`、`turn/start`、`turn/steer`、`turn/interrupt`。

### 2.2 DSH（DeepSeek Harness，ACP v1 JSON-RPC stdio）
- 启动：`node.exe <dsh>/lib/bin.js --profile bridge-acp`（若 `bridge-acp` 不存在则降级 `--profile acp`）。
  - 本机 Node：`O:\VS Code Community\Program Tool\NodeJS\node.exe`
  - 本机 DSH CLI：`C:\Users\THOK\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\lib\bin.js`
- 握手（已实测）：`initialize { protocolVersion: 1, clientCapabilities: {}, clientInfo }` 返回 `protocolVersion: 1`, `agentCapabilities.sessionCapabilities: { close, list, resume }`, `mcpCapabilities: { http: true }`。
- 会话方法：`session/new { cwd, mcpServers: [] }`、`session/list { cwd? }`、`session/resume { sessionId, cwd, mcpServers: [] }`、`session/set_config_option { sessionId, configId, value }`（`model` / `reasoning_effort`）、`session/prompt`、`session/cancel`、`session/close`。
- 权限回调：服务端请求 `session/request_permission`，接入 `permissions.mjs` 无超时挂起审批队列，映射 `allow_once` / `allow_always` / `reject_once` 等选项。
- 插件/MCP 继承与工作区：
  - `agent-hub sync` 在 `~/.dsh/profiles/bridge-acp/` 生成基于 `@deepseek-ai/dsh-acp-app` 的专用 profile，并从 `~/.dsh/profiles/desktop/` 同步其 `dependencies` 和 `cordis.patch.yml` 中的 MCP 条目（跳过纯 GUI 插件以避免 ACP stdout 污染），保证被唤醒时可调用桌面端已安装的 MCP 与插件能力。
  - `session/list` 已实测与 DSH Desktop 共享会话存储，按 `cwd` 自动归属。

### 2.3 Antigravity（Desktop `ConversationService` 为主 + `agy` CLI 备选）
- 主通道发现：优先读取 `process.env.ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`；否则扫描 `C:\Users\THOK\.gemini\antigravity\daemon\hub_*.json`（字段：`pid, httpPort, httpsPort, lsVersion, csrfToken, subclientType`），通过存活 PID 校验选出活跃实例，所有请求**强制绕过 Clash 代理**直连 `http://127.0.0.1:<httpPort>`。
- 请求头：
  - `Content-Type: application/json`
  - `Connect-Protocol-Version: 1`
  - `x-antigravity-csrf-token: <csrfToken>`
- 项目映射：扫描 `C:\Users\THOK\.gemini\config\projects\*.json`，解码 `projectResources.resources[].folderUri`（如 `file:///o%3A/VS%20Code%20Community/project/Zero-Strafe`），与规范化 `cwd` 精确或最长前缀匹配得到 `projectId`。
- 接口（已实测）：
  - `POST /product.v1.ConversationService/ListConversations`
  - `POST /product.v1.ConversationService/CreateConversation`（`{ projectId, title, model, tags, prompt: [{ text }] }`）
  - `POST /product.v1.ConversationService/GetConversation`（轮询 `state.runState` 直到 `RUN_STATE_IDLE`）
  - `POST /product.v1.ConversationService/UpdateConversation`
- 回复回读：解析 `C:\Users\THOK\.gemini\antigravity\brain\<conversationId>\.system_generated\logs\transcript.jsonl`，提取最新一条 `type === "PLANNER_RESPONSE"`（或含文本的 assistant 回复）且 `status === "DONE"` 的内容。
- 备选通道（`agy` CLI）：按 `AGENT_HUB_AGY_BIN` / `DUET_AGY_BIN` / PATH / `%LOCALAPPDATA%\agy\bin\agy.exe` 检测。若已安装，在需要精确 `--effort`、原生 `--conversation` 多轮续聊或 Desktop 未运行时自动走 `agy -p ... --output-format stream-json`，并注入 Clash 代理；若未安装且触发多轮续聊，则在 Desktop 中创建携带前置摘要上下文的新同工作区会话，并在返回里标注 `continued_via_context: true`。

## 3. 核心模块设计

### 3.1 数据库（`manager/hub/db.mjs`，`node:sqlite` `DatabaseSync`）
- 数据文件：`manager/data/hub.db`（WAL 模式 + `busy_timeout = 5000`）。
- 表：
  - `tasks`: `id, parent_task_id, root_task_id, swarm_id, from_harness, to_harness, cwd, title, prompt, allow_edits, isolate, model, effort, fast_mode, permission_preset, call_chain_json, status, external_session_id, backend, worktree_path, worktree_branch, diff_summary, result, error, steps, last_activity, meta_json, created_at, updated_at`
    - 状态枚举：`queued | running | waiting_approval | paused | done | failed | cancelled`
  - `sessions`: `id, harness, cwd, project_id, external_id, title, last_task_id, updated_at`
  - `approvals`: `id, task_id, harness, kind, target, summary, payload_json, rule_suggestion_json, status, decision, decided_at, created_at`
    - `kind`: `file | command | mcp | network_handoff`
    - `status`: `pending | resolved | cancelled`
  - `swarms`: `id, title, cwd, status, created_by, meta_json, created_at, updated_at`
  - `swarm_messages`: `id, swarm_id, sender, role, content, task_id, created_at`
  - `task_events`: `id, task_id, type, message, payload_json, created_at`
  - `settings`: `key, value_json, updated_at`（持久化权限规则、网络配置、三家默认模型/思考深度/Fast 模式、UI 偏好等）

### 3.2 Clash 网络路由（`manager/hub/network.mjs`）
- 三种代理模式：
  - `follow_system`（默认）：Windows 下通过 `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` 读取 `ProxyEnable` 和 `ProxyServer`（自动处理 `127.0.0.1:7877` 与 `http=...;https=...` 格式）。
  - `manual`：使用配置的 `proxy_url`。
  - `direct`：全部直连（适合 Clash TUN 模式）。
- 按 harness 独立分流默认值：`codex: "proxy"`, `antigravity: "proxy"`, `dsh: "direct"`。
- `NO_PROXY` 与 `no_proxy` 同时强制注入：`localhost,127.0.0.1,::1,127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,<local>`。
- `localFetch(url, options)`：显式走 Node 原生直连，忽略任何代理环境变量。
- `diagnoseNetwork(config)`：检测系统代理、代理端口 TCP 连通性、本地回环、三家运行时路径与可用性。

### 3.3 权限策略与无超时挂起审批（`manager/hub/permissions.mjs`）
- 复刻 Antigravity 设置页层级：
  - 顶层档位：`fast`（极速）/ `default`（默认）/ `strict`（严格），支持全局默认值以及按 harness / 按 workspace 覆写。
  - 四类规则：`file`（读/写路径或 glob）、`command`（命令前缀或正则）、`mcp`（`server/tool` 通配）、`network_handoff`（目标 harness / 调用深度 / 工作区边界）。
  - 每条规则结构：`{ id, category, action: "allow" | "ask" | "deny", pattern, scope?: { harness?, workspace? }, note?, created_at }`。
- 匹配优先级：`deny` > 细粒度 `allow`/`ask`（具体规则优先于通配） > 顶层档位默认动作。
- **挂起机制**：命中 `ask` 时绝不设置超时自动拒绝；立即持久化到 `approvals` 表、将任务置为 `waiting_approval`、推送 SSE 事件，挂起 Promise 等待用户点击 `allow_once` / `allow_always`（自动写入 `allow` 规则） / `deny` 或任务被用户主动取消（`cancelled`）。

### 3.4 统一 MCP 工具集（`manager/hub/mcp_server.mjs`）
通过 `--caller antigravity|codex|dsh` 标识发起方，所有工具经 HTTP/JSON 与本地 Hub Daemon 通信（若 Daemon 未运行则自动拉起）：
1. `peer_status` — 查看三家运行时、代理与活跃 Daemon 状态。
2. `peer_models` — 查询指定或全部 harness 的可用模型、思考深度及 Codex Fast 支持情况。
3. `peer_capabilities` — 从 `registry.yaml` 汇总三家各自的 MCP / 插件 / 技能能力目录。
4. `workspace_sessions` — 按项目绝对路径 `cwd` 查询三家挂载的会话。
5. `task_dispatch` — 派发新任务（`target`, `cwd`, `prompt`, `title?`, `model?`, `effort?`, `fast_mode?`, `allow_edits?`, `isolate?`, `permission_preset?`, `wait_seconds?`）。
6. `task_wait` — 等待任务进展或终态；**遇到 `waiting_approval` 立即返回待审批详情与 Web 控制台地址**，避免 MCP 调用自身超时。
7. `task_followup` — 沿用原会话继续多轮对话/返工（支持轮数上限保护）。
8. `task_steer` — 向运行中任务追加插话指令。
9. `task_stop` — 中断并取消任务（同时清理挂起审批）。
10. `task_apply` / `task_discard` — 对 `isolate: true` 产生的 git worktree 补丁进行应用或丢弃。
11. `swarm_launch` — 批量并发派发多个 worker（同一仓库 >=2 个可写 worker 自动强制各自独立 git worktree）。
12. `swarm_status` / `swarm_board_post` / `swarm_board_read` / `swarm_stop` — 管理 Swarm 看板与共享留言板。
13. `hub_open_ui` — 在 Windows 默认浏览器中打开本地白色 Web 控制台。

### 3.5 调用链防死循环
- 每次跨端派发自动透传 `AGENT_HUB_CALL_CHAIN`（JSON 数组）与 `AGENT_HUB_TASK_ID`。
- 默认最大深度 `max_depth = 2`（允许 `A -> B -> C`）。
- 拦截任何回环（目标 harness 已在 `call_chain` 中）或超深递归，返回清晰错误说明。

### 3.6 本地守护进程与纯白 Web 控制台
- 守护进程：`127.0.0.1:18421`（支持配置），启动时写入 `manager/data/daemon.json`（含 `pid, port, token, url, startedAt`）。
- API 鉴权：本地环回校验 + `x-hub-token`（Web UI 同源加载时自动注入或通过 `/api/bootstrap` 下发非外网 local token）。
- 实时推送：`GET /api/events`（Server-Sent Events），推送 `task.updated`、`approval.created`、`approval.resolved`、`swarm.updated`、`swarm.message`、`settings.updated`。
- 纯白轻量化 Web UI（`manager/ui/index.html`, `styles.css`, `app.js`）：
  - 纯白画布 `#FFFFFF`、极浅灰侧边栏 `#F7F7F8`、1px 边框圆角卡片 `#E5E7EB`、参考 Antigravity 权限设置页。
  - 6 个视图：`工作区与会话`、`待审批`（红点计数 + 可选桌面通知）、`Swarm 并行`、`权限策略`、`资产管理`、`网络与健康`。

## 4. 代码规范约束
- 遵守项目既有风格（ESM `.mjs`、`snake_case` 函数/局部变量）。
- 单个源文件代码量 >=200 行且函数 >=5 个时按 `/* === 【第 n 层】xxx区 === */` 分层。
- 仅在 `manager/data/` 与 `manager/.backups/` 存运行数据与备份，不修改系统或软件安装目录。

# Agent-Hub 与公共资产管理工具

集中管理本机 **Antigravity、Codex、DSH** 三套 Harness 的公共 `rules`、`skills`、`mcp`、`plugins`，并提供跨 Harness 多 Agent 协作、群聊室、无超时审批与白色轻量 Web 控制台。

## 快速开始

- **环境要求**：Node.js 24+（可选在 `manager\.local.cmd` 中设置 `NODE_BIN`）。
- **一键打开控制台**：双击桌面 `Agent-Hub` 快捷方式（或运行根目录 `Agent-Hub.vbs`），无黑窗静默拉起服务并在 Windows 优先以 Edge 独立应用窗口模式（`--app=http://127.0.0.1:18421`）打开，未安装 Edge 时回退默认浏览器。
- **CLI 入口**：
  - `.\agent-hub.cmd ui`：复用或启动本机服务并打开独立窗口控制台。
  - `.\agent-hub.cmd serve [--port N]`：前台启动守护进程（默认仅监听 `127.0.0.1:18421`）。
  - `.\agent-hub.cmd shortcut`：在桌面与开始菜单重建 `Agent-Hub.lnk` 快捷方式。
  - `.\agent-hub.cmd doctor`：检查 Clash 系统代理、端口连通性、本地回环与三家运行时路径。
  - `.\agent-hub.cmd mcp --caller <antigravity|codex|dsh>`：以 stdio MCP 模式接入对应 Harness。
- **注册到三家 Harness**：在 `registry.yaml` 中设置 `hub.enabled: true`（参考 `registry.example.yaml`），执行 `.\agent-hub.cmd sync --only mcp`。该操作会写入三家官方用户配置并生成 DSH 专用的 `bridge-acp` profile（复用 desktop 的模型登录态与 MCP），不影响软件安装目录。完成后在三家新开对话生效。

## 控制台功能（8 个视图）

1. **项目（默认首页）**：
   - 左侧为项目与群聊会话树，支持新建项目（项目下拉或点击「浏览…」调起 Windows 原生文件夹选择框）、新建/重命名/删除会话，以及移除项目（**仅移除 Agent-Hub 内的项目与 `.agent-hub\brain` 群聊会话，不删本地文件夹或各 Harness 原生会话**）。
   - 右侧为多 Agent 群聊窗，与工作区助手共用同一套消息流与自适应多模态输入盒：支持输入 `@codex` / `@antigravity` / `@dsh` 快捷切换对象，可滚轮滚动的挂载会话下拉（可读默认命名、历史空标题回填、按工作区自动延续最后一次交流会话、铅笔重命名、垃圾桶删除且默认勾选同时删除原生 Harness 会话）、联动模型/思考深度下拉、Codex Fast 开关、权限档位、允许写入与上下文模式；支持自适应高度、`Ctrl+V` 粘贴图片、拖拽文件上传至 `artifacts/`、`+` 原生文件框保留原路径、实时阶段/步数/计时状态卡片，以及用户消息「复制 / 撤销到此处」弹窗（含临时 `GIT_INDEX_FILE` 非破坏性快照与「还原文件更改」）。Antigravity 长回复优先读取完整日志 `transcript_full.jsonl` 避免截断；点击本地文件链接在中央新开阅读标签（支持 Markdown 预览/源码、代码行号与高亮、PDF、图片与零依赖 `.docx` 预览），点击网页链接直接调起本机默认浏览器。
   - **可拖拽与最大化**：主导航栏与项目栏均支持鼠标拖拽调整宽度，拖窄到阈值以下自动关闭，可点击顶部侧边栏按钮恢复；会话窗右上角支持最大化/还原（快捷键 `Esc`）。
2. **工作区与会话**：后台查看三家底层挂载会话、任务父子调用树、实时活动流、中途插话（Steer）、续聊、停止以及独立 Git worktree 补丁 Diff 预览与应用/丢弃。
3. **待审批**：集中处理非完全放行操作（`allow_once` / `allow_always` / `deny`）。审批**永不自动超时**；支持未读红点、标题计数与可选浏览器桌面通知。Daemon 意外重启后保留待审批记录，恢复决定后原任务进入 `paused` 避免重复执行。
4. **工作流与浏览器式多标签页**：
   - 中央区域顶部配备浏览器式标签栏（`+` 新建标签页、`×`/中键关闭、拖拽重排顺序、侧栏普通点击切当前标签、`Ctrl+点击`/中键新开标签），切换保留画布与草稿状态。
   - 右侧工作区助手与最右侧助手会话栏升级为全局常驻停靠栏（`#assistant-dock`）：打开文件阅读标签时助手保持常驻不断开，切到「项目」标签自动隐藏，切回工作流或文件标签自动恢复；支持拖拽调宽、开关折叠与全屏展开（`Esc` 还原）。
   - **单项目多工作流与 4 套内置模板**：顶部下拉切换项目与工作流，支持新建/删除工作流、新建节点、自动排布、滚轮缩放、空白处拖拽平移、长按左键拖动节点。
   - **连线与配置**：左键选中节点 A 后按住 `Ctrl` 再点击节点 B 建立 `A → B` 有向连线（支持多入多出与上游回边；点选连线按 `Delete`/`Backspace` 删线）。**双击任意节点**打开居中详细配置弹窗，可配置 Harness/模型/深度/Fast/Worktree、任务指令（支持 `{{节点名}}` 或自动拼接）、下游路由（全部并行 / 由 Agent 自主选择）、双向通信与打断重规划、优先级、最大修订次数及权限（默认继承工作流助手权限）。
   - **工作流助手与隔离缓存**：右侧助手支持多会话群聊（最右侧独立可折叠会话列表）且保留原生工作区会话；工作流节点和跨端 MCP 任务默认启用临时隔离会话（`ephemeral_native`，不写入三家原生列表），完整输出与事件存入 `.agent-hub\cache\`（默认保留最近 20 条，顶部「缓存区」弹窗可审查、单条删除或一键清空）。需要保留原生会话时可在 MCP 调用传入 `keep_native_session: true`。
   - 原 Swarm 后端 API 与 MCP 工具继续保留兼容（`#swarms` 自动跳转至 `#workflows`）。
5. **权限策略**：支持顶层档位（`极速 fast` / `默认 default` / `严格 strict`）、按运行时与工作区覆写，以及 `file`、`command`、`mcp`、`network_handoff` 四类细粒度规则。
6. **用量管理**：纯本地只读独立展示 Codex（5h/周剩余额度与按日 Token）、Antigravity（模型池剩余额度与参考成本）、DSH（钱包余额与账本花费），支持 `本日` / `本周` / `本月` / `总用量` / `自定义` 时间窗口。
7. **资产管理**：查看 Rules / Skills / MCP / Plugins 分配矩阵与能力目录，支持编辑并校验保存 `registry.yaml`、状态检查与一键同步。
8. **网络与健康**：配置 Clash 代理模式（跟随系统 / 手动 / 直连）、三家独立分流（默认 Codex/Antigravity 走代理、DSH 直连）、`NO_PROXY` 附加列表、三家默认模型/思考深度/Codex Fast 与 `Doctor` 诊断。

## 本地化数据与上下文管理

所有运行时数据默认保存在 `<AGENT_ROOT>\.agent-hub\`（可通过 `AGENT_HUB_HOME` 覆写；`daemon.json` 含本机令牌，请勿分享，已加入 `.gitignore`）：

```text
.agent-hub\
├── hub.db                  # SQLite 索引库（任务/会话/审批/Swarm/设置）
├── settings.json           # 设置镜像
├── projects.json           # 已登记项目与隐藏项
├── daemon.json             # 运行中服务地址与令牌
├── worktrees\              # 隔离 Git worktree
└── brain\<room-id>\        # 每个群聊室一个目录
    ├── meta.json           # 标题、工作区、各家游标与绑定 session_id
    ├── messages.jsonl      # 结构化消息真源（并发安全追加）
    ├── transcript.md       # 自动同步的纯可读 Markdown
    └── artifacts\          # 长 Diff 或附件
├── workflows\<wf-id>\      # 工作流定义与助手多会话群聊
│   ├── workflow.json       # 画布节点、连线、路由与默认权限
│   └── assistant-rooms\    # 工作流助手独立群聊房间（结构同 brain）
└── cache\                  # 临时会话缓存区（默认保留最近 20 条）
    ├── workflow-runs\      # 各次工作流运行快照、节点输出与通信日志
    └── mcp-tasks\          # 跨端 MCP 临时任务输出与事件日志
```

群聊上下文支持三种模式：`智能增量`（默认，同一家连续聊不重复塞历史，跨家或有穿插发言时自动注入未读增量）、`近期全部`、`不携带`。所有模式都会附带 `transcript.md` 指针，供模型按需读取或调用 `room_read_history`。

## MCP 工具速查（31 个）

| 类别 | 工具 |
| --- | --- |
| 查询 | `peer_status`、`peer_models`、`peer_capabilities`、`workspace_sessions`、`room_read_history` |
| 单任务 | `task_dispatch`（可选 `keep_native_session`）、`task_wait`（可选 `wait_for_approval`）、`task_followup`、`task_steer`、`task_stop`、`task_apply`、`task_discard` |
| 问卷决策 | `ask_user_questionnaire` |
| 并行协作 | `swarm_launch`（可选 `keep_native_session`）、`swarm_status`、`swarm_board_post`、`swarm_board_read`、`swarm_stop` |
| 工作流 | `workflow_list`、`workflow_get`、`workflow_create`、`workflow_save`、`workflow_delete`、`workflow_run`、`workflow_status`、`workflow_stop`、`workflow_read_cache`、`workflow_node_input`、`workflow_node_message`、`workflow_route` |
| 控制台 | `hub_open_ui` |

## 离线验证

在 `manager` 目录执行以下 PowerShell 命令：

    $env:NODE_OPTIONS='--test-isolation=none'
    node --test --disable-warning=ExperimentalWarning test/*.test.mjs

## 目录结构

```text
<AGENT_ROOT>\
├── registry.example.yaml   # 声明式配置清单模板（各机复制为 registry.yaml，已忽略）
├── agent-mgr.cmd           # CLI 快捷入口（可选 manager\.local.cmd 指定本机 NODE_BIN）
├── manager\                # 同步脚本、状态文件(.state.json)与自动备份(.backups)
├── rules\AGENTS.md         # 三家共用的全局规则
├── skills\
│   ├── ponytail\           # 从 ponytail 插件拆出的 6 个技能
│   ├── mattpocock\         # 13 个通用工程与文档技能
│   ├── common\             # 其他独立通用技能（如 humanizer）
│   └── blender_skills\     # Blender 相关技能集合
├── mcp\                    # 本地 MCP 服务源码与依赖清单（如 vofa-serial-mcp、BlenderMCP）
└── plugins\
    ├── antigravity\        # Antigravity 插件
    ├── codex\              # Codex 本地 marketplace 与插件
    └── dsh\                # dsh Cordis 插件
```

## 常用命令

- `agent-mgr.cmd sync [--only rules,skills,plugins,mcp] [--harness antigravity,codex,dsh]`：按本机 `registry.yaml` 幂等同步，修改配置前自动备份。
- `agent-mgr.cmd status [--only ...] [--harness ...]`：核查 harness 的规则、技能链接、MCP 与插件是否与清单一致。
- `agent-mgr.cmd clean`：仅清理本工具托管的链接与配置块，不删非托管项和 `AGENTS.md`。
- `agent-mgr.cmd archive-legacy-agy`：将 Antigravity 旧目录中与新插件同名的旧目录移入备份（建议在关闭或重启 Antigravity 前执行）。

## 日常新增资产

1. **新增 Skill**：将含 `SKILL.md` 的技能目录放入 `skills\common\`（或新建分组目录并在 `registry.yaml` 的 `skills.groups` 中登记），执行 `agent-mgr.cmd sync`。
2. **新增 MCP**：将服务放到 `mcp\` 下并在 `registry.yaml` 的 `mcp` 中配置 `command`/`args`/`env`/`targets`，执行 `agent-mgr.cmd sync`。
3. **新增 Plugin**：放入 `plugins\<origin>\` 并在 `registry.yaml` 的 `plugins` 中登记 `targets`，执行 `agent-mgr.cmd sync`。
4. **修改公共规则**：只编辑 `rules\AGENTS.md`，然后执行 `agent-mgr.cmd sync`。

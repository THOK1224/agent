# Agent-Hub 与公共 Agent 资产仓

本仓库集中存放本机 **Antigravity、Codex、DSH（DeepSeek Harness）** 三套 Harness 共用的规则、技能、MCP 服务、插件以及 **Agent-Hub** 跨端协作控制台。

- 运行入口：`agent-hub.cmd`（兼容 `agent-mgr.cmd`）或桌面快捷方式 `Agent-Hub`（`Agent-Hub.vbs` 静默启动）。
- 详细开发与管理文档：[manager/README.md](manager/README.md) · [manager/docs/LOG.md](manager/docs/LOG.md) · [Codex 余量插件](plugins/codex/plugins/codex-meter/README.md)

---

## 一、Agent-Hub 核心能力

### 启动与常用命令

- **一键打开控制台**：双击桌面 `Agent-Hub` 快捷方式（或运行根目录 `Agent-Hub.vbs`），无黑窗启动并在 Windows 优先以 Edge 独立应用窗口模式（`--app=http://127.0.0.1:18421`）打开，未安装 Edge 时回退默认浏览器。
- **CLI 命令**：
  - `.\agent-hub.cmd ui`：复用或启动后台服务并打开独立窗口控制台。
  - `.\agent-hub.cmd serve [--port N]`：启动本地守护进程（仅监听 `127.0.0.1:18421`）。
  - `.\agent-hub.cmd sync [--only rules,skills,plugins,mcp] [--harness antigravity,codex,dsh]`：按 `registry.yaml` 幂等同步三家官方用户目录（修改前自动备份）。
  - `.\agent-hub.cmd status` / `clean` / `doctor`：核查同步一致性、清理托管项、诊断 Clash 代理（默认 Codex/Antigravity 走代理，DSH 直连，回环地址强制绕过）。
  - `.\agent-hub.cmd shortcut`：重建桌面与开始菜单快捷方式。

### 控制台 8 个视图

1. **项目（默认首页）**：多 Agent 群聊工作台，左侧管理项目与会话树（移除项目仅删除 Agent-Hub 记录与 `.agent-hub\brain` 会话，不删磁盘文件夹或原生会话）；右侧采用与工作区助手完全统一的自适应多模态输入盒与实时消息流（`@codex` / `@antigravity` / `@dsh`、按工作区自动延续当前 Harness 最后一次会话、联动模型/思考深度下拉、Codex Fast 开关、三层智能增量上下文、自适应高度、`Ctrl+V` 粘贴图片、拖拽文件上传、`+` 原生文件框、实时阶段/步数/计时状态卡片、用户消息「复制 / 撤销到此处」及非破坏性 Git 文件还原、挂载会话可读命名/可滚动下拉/重命名与默认连删原生会话、Markdown 完整渲染与代码块复制）。
2. **浏览器式多标签页与文件阅读器**：中央顶部 `#tab-bar` 支持 `+` 新开「新标签页」、`×`/中键关闭、拖拽重排顺序，点击左侧导航切换当前标签（`Ctrl+点击`/中键新开标签）。点击对话或文档中的本地文件链接（含 `#L10-L20`）自动在中央新开阅读标签，支持 Markdown（预览/源码切换、内部链接继续跳转）、源码/脚本/配置（行号、语法着色、行高亮、自动换行、复制）、PDF（同源内嵌）、图片缩放、零依赖 `.docx` 文本预览与一键系统默认程序打开；点击网页链接直接调起本机默认浏览器。
3. **工作流（原 Swarm 并行升级）**：
   - **可停靠布局**：`主导航栏 | 中央多标签区（工作流画布 / 文件阅读器等） | 全局右侧工作区助手停靠栏（助手群聊 + 最右侧助手会话列表）`。打开文件标签时右侧助手保持常驻不断开，切到「项目」标签自动隐藏，切回自动恢复；助手栏支持拖拽调宽、折叠与全屏/还原（`Esc` 退出），输入盒与「项目」完全统一。
   - **工作流与助手会话解耦**：两者均按工作区 `cwd` 独立归属，多对多关联（删除工作流不会删除助手会话，切换工作流不重置助手对话，单个助手会话可管理同一工作区的多条工作流）。
   - **连线与节点操作**：长按左键拖动节点；左键选中节点后按住 `Ctrl` 点击另一节点建立连线；单击连线按 `Delete`/`Backspace` 删除；按住连线或中点圆柄拖动可自由调整弯曲弧度；双击连线进入改指向模式（单击目标节点即可切换终点，点空白或按 `Esc` 退出）；双击节点打开 5 分区配置弹窗（运行时与模型、指令、动态路由、通信打断与优先级、权限与缓存）。
   - **局部返工与非单线程通信**：支持从任意选中节点开始向下游局部返工（自动继承最近一次运行的上游产出）、单独试跑、断点续跑、`workflow_route` 动态路由、节点间双向/上游通信与 `P0 > P1 > P2` 优先级打断重规划（300ms 聚合窗口），以及人工确认卡点（通过 / 打回）。
   - **隔离缓存区**：工作流节点每次运行与跨端 MCP 任务默认不写入三家原生会话列表，产出与事件存入 `.agent-hub\cache\`（默认保留最近 20 条，顶部「缓存区」弹窗可预览、单条删除或清空）。
3. **工作区与会话**：查看三家底层挂载会话、任务父子调用树、实时活动流、中途插话、续聊、停止及 Git Worktree 补丁 Diff 预览与应用/丢弃。
4. **待审批**：
   - 处理权限请求（`本次允许` / `本任务后续全部允许` / `加入白名单并允许` / `拒绝`），**永不自动超时**；审批通过后挂起中的原模型自动继续执行，重启导致的 `paused` 任务提供一键续跑。
   - 支持**决策问卷（`questionnaire`）**：接收 Codex 原生 `requestUserInput` 或通用 `ask_user_questionnaire` 问卷（单选/多选 + 推荐项徽章 + 自由补充说明），提交后答案直接回传给模型并继续执行。
5. **权限策略**：顶层档位（`fast` / `default` / `strict`）、按运行时与工作区覆写，及 `file`、`command`、`mcp`、`network_handoff` 四类规则。
6. **用量管理**：纯本地只读独立展示三家配额、余额与分窗口（`本日` / `本周` / `本月` / `总用量` / `自定义`）Token 用量：Codex 5h/周剩余额度与按日 Token、Antigravity 模型池剩余额度与参考成本、DSH 钱包余额与账本花费。
7. **资产管理**：查看 Rules / Skills / MCP / Plugins 分配矩阵，支持在线编辑 `registry.yaml` 与一键同步。
8. **网络与健康**：配置 Clash 分流模式、三家默认模型/思考深度/Fast 与 `Doctor` 诊断。

### 本地存储结构（`.agent-hub\`，已 gitignore）

```text
.agent-hub\
├── hub.db                  # SQLite 索引库（任务/会话/审批/问卷/Swarm/设置）
├── settings.json           # 设置镜像
├── projects.json           # 已登记项目与隐藏项
├── daemon.json             # 运行中服务地址与本机令牌
├── worktrees\              # 隔离 Git worktree
├── brain\<room-id>\        # 「项目」群聊室（meta.json / messages.jsonl / transcript.md / artifacts\）
├── assistant-rooms\<id>\   # 工作区级助手群聊室（与工作流解耦）
├── workflows\<wf-id>\      # 工作流定义（workflow.json）
└── cache\                  # 临时会话缓存区（workflow-runs\ 与 mcp-tasks\，默认各留 20 条）
```

### MCP 工具清单（31 个）

| 类别 | 工具 |
| --- | --- |
| 查询 | `peer_status`、`peer_models`、`peer_capabilities`、`workspace_sessions`、`room_read_history` |
| 单任务 | `task_dispatch`（可选 `keep_native_session`）、`task_wait`（可选 `wait_for_approval`）、`task_followup`、`task_steer`、`task_stop`、`task_apply`、`task_discard` |
| 问卷决策 | `ask_user_questionnaire` |
| 并行协作 | `swarm_launch`（可选 `keep_native_session`）、`swarm_status`、`swarm_board_post`、`swarm_board_read`、`swarm_stop` |
| 工作流 | `workflow_list`、`workflow_get`、`workflow_create`、`workflow_save`、`workflow_delete`、`workflow_run`（支持 `start_node_id` / `single_node_id` / `resume_run_id`）、`workflow_status`、`workflow_stop`、`workflow_read_cache`、`workflow_node_input`、`workflow_node_message`、`workflow_route` |
| 控制台 | `hub_open_ui` |

---

## 二、已安装的公共资产清单（对照 `registry.yaml`）

### 1. 公共规则（Rules）

| 来源 | 目标 Harness | 说明 |
| --- | --- | --- |
| `rules/AGENTS.md` | Antigravity、Codex、DSH | 统一代码规范、实操边界、交流交付要求与多 Agent 协作说明 |

### 2. MCP 服务

| 名称 | 目录 | 目标 Harness | 说明 |
| --- | --- | --- | --- |
| `agent-hub` | `manager/` | Antigravity、Codex、DSH | 跨端协作、工作流、群聊室、审批与问卷决策（`hub.enabled: true` 自动注册） |
| `blender` | `mcp/BlenderMCP/` | Antigravity、Codex、DSH | Blender 场景建模与操作 MCP |
| `vofa-serial` | `mcp/vofa-serial-mcp/` | Antigravity、Codex、DSH | VOFA+ 串口调试桥接 MCP（TCP 9000 / 控制 9001） |
| `colab-mcp` | `mcp/colab-mcp/` | Antigravity、Codex | Google Colab 远程连接 MCP |
| `embedscope-mcp` | `mcp/embedscope-mcp/` | 未在清单启用 | 目录中已保留源码，按需加入 `registry.yaml` |

### 3. Skills 技能组（4 组，共 115 个）

| 分组 | 目录 | 数量 | 目标 Harness | 内容 |
| --- | --- | --- | --- | --- |
| `ponytail` | `skills/ponytail/` | 6 | Antigravity、Codex、DSH | `ponytail`、`ponytail-audit`、`ponytail-debt`、`ponytail-gain`、`ponytail-help`、`ponytail-review` |
| `mattpocock` | `skills/mattpocock/` | 13 | Antigravity、Codex、DSH | `code-review`、`codebase-design`、`diagnosing-bugs`、`grill-me`、`grill-with-docs`、`grilling`、`handoff`、`pr`、`retro`、`to-questionnaire`、`to-spec`、`to-tickets`、`writing-for-agents` |
| `general` | `skills/general/` | 1 | Antigravity、Codex、DSH | `humanizer` |
| `blender_skills` | `skills/blender_skills/` | 95 | Antigravity、Codex、DSH | Blender 建模、雕刻、材质、灯光、绑定、动画、风格方向与引擎导出技能集合 |

### 4. Plugins 插件

| 名称 | 归属 | 路径 | 说明 |
| --- | --- | --- | --- |
| `edge-browser` | Antigravity | `plugins/antigravity/edge-browser` | 本机 Edge CDP 浏览器与网页端 Gemini 协作 |
| `llm-bridge` | Antigravity | `plugins/antigravity/llm-bridge` | 第三方及 Gemini API 侧栏与模型调用桥 |
| `agy-fast` | Antigravity | `plugins/antigravity/agy-fast` | 批量搜索、大文件大纲与多文件编辑加速工具 |
| `CodexAntigravityHandoff` | Antigravity | `plugins/antigravity/CodexAntigravityHandoff` | 旧版双端交接桥（过渡期保留） |
| `context-mode` | Codex | `plugins/codex/plugins/context-mode` | Codex 上下文优化插件（本地 marketplace） |
| `codex-meter` | Codex | `plugins/codex/plugins/codex-meter` | Codex 余量监测插件（Windows） |
| `dsh-agent-teams` | DSH | `plugins/dsh/dsh-agent-teams` | `@nanmicoder/dsh-agent-teams` Cordis bundle 插件 |
| `dsh-bili-whale` | DSH | `plugins/dsh/dsh-bili-whale` | DSH 扩展插件 |

---

## 三、目录总览

```text
O:\VS Code Community\agent\
├── README.md               # 本文件：Agent-Hub 与公共资产总览
├── registry.yaml           # 本机资产注册清单（已 gitignore；模板见 registry.example.yaml）
├── agent-hub.cmd           # Agent-Hub 主入口（兼容 agent-mgr.cmd）
├── Agent-Hub.vbs           # 无黑窗快捷启动脚本
├── .agent-hub\             # 运行时数据、工作流、群聊室与隔离缓存区（已 gitignore）
├── manager\                # Agent-Hub 与资产同步核心源码及测试
├── rules\                  # 公共 AGENTS.md 规则
├── skills\                 # 公共技能组（ponytail / mattpocock / general / blender_skills）
├── mcp\                    # 本地 MCP 服务源码
└── plugins\                # 三家原生插件（antigravity / codex / dsh）
```

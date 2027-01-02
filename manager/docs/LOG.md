# 施工记录

## 2026-12-29 · Round 1 已验收

- 在 manager/hub 增加 SQLite 存储、权限审批、三家 Runner、网络分流、工作树和 Swarm 调度。
- 增加本机 REST、SSE 和统一 MCP 服务。新增 agent-hub.cmd，保留原有资产管理命令。
- 同步器按 hub.enabled 注册三家 MCP 和 DSH bridge-acp。局部同步保留 Codex 其他托管段落。
- Node.js 24.22.0 离线验证共 19 项通过。受限 Windows 环境采用单进程测试模式。测试未写入三家真实配置。


## 2026-12-29 合入 `O:\VS Code Community\agent\` 与真机联调验收

- 将暂存目录 `default-workspace/agent-hub/` 全部产物合入 `O:\VS Code Community\agent\`，备份原文件至 `manager/.backups/pre-agent-hub/` 与 `manager/.backups/pre-hub-sync/`。
- 在 `registry.yaml` 启用 `hub.enabled: true`、`network`（`follow_system`，`codex`/`antigravity` 走代理、`dsh` 直连）及 `permissions`（默认 `default`）。保留原 `CodexAntigravityHandoff` 不动。
- 真机联调修复 4 处细节：
  1. `manager/hub/runners/codex.mjs`：`project/create` 参数改为 `{ idempotencyKey, name, roots: [{ path: cwd }] }`；写锁退避同时匹配 `already has an active writer` 与 `WRITER_BUSY`。
  2. `manager/hub/runners/rpc.mjs`：忽略子进程/插件写入 stdout 的非 JSON-RPC 日志行（记入 stderr 缓冲不中断连接）；避免 `AGENT_HUB_CALL_CHAIN` 双重序列化。
  3. `manager/adapters.mjs`：`sync_codex` 自动跳过托管块外用户已手写的同名 `[mcp_servers.<name>]`，防止 TOML 重复定义报错。
  4. `manager/hub/dsh_profile.mjs`：同步 `bridge-acp/cordis.patch.yml` 时携带 desktop 的 `agent-default-model` 并覆写 `- id: acp` 的 `provider`/`model`，自动复用 `deepseek-account` 登录态；豁免 DSH 自行补注释的 `cordis.yml`。
- 验收结果：
  - `agent-hub.cmd sync --only mcp` & `status --only mcp`：Antigravity / Codex / DSH 三家均 `OK`。
  - `agent-hub.cmd doctor`：Clash 代理 `127.0.0.1:7877` 可达、本地回环正常、Codex/DSH 就绪（Antigravity 使用 Desktop，未装可选 `agy` CLI）。
  - Codex 真机（`gpt-6.3-astra` / `low` / `fast_mode: true` / `app-server`）：`HUB_CODEX_OK`。
  - Antigravity Desktop 真机（`ConversationService` + `transcript.jsonl`）：`HUB_AGY_OK`。
  - DSH 真机（`bridge-acp` 直连无代理）：`HUB_DSH_OK`。
  - Swarm 并行真机（Codex + DSH 并发 + 留言板）：`SWARM_CODEX_OK`、`SWARM_DSH_OK`。
  - 浏览器子代理真机 UI 验收（`http://127.0.0.1:18421`）：纯白主体、全部 6 个视图、权限钻取与 Doctor 检查正常，零 404、零业务 JS 异常。


## 2026-12-29 Agent-Hub v2 升级（项目群聊室 / `.agent-hub` 存储 / 居中弹窗 / 下拉选择器 / 可拖拽折叠布局）

- 本地化数据与配置目录迁至 `O:\VS Code Community\agent\.agent-hub\`（首次启动自动迁移旧 `manager/data/`）：`hub.db`、`settings.json`、`projects.json`、`daemon.json`、`worktrees\`、`brain\<room-id>\{meta.json, messages.jsonl, transcript.md, artifacts\}`。
- 新增 `manager/hub/rooms.mjs`、`manager/ui/projects.mjs`、`manager/ui/markdown.mjs`、`manager/ui/agent-hub.ico`、`Agent-Hub.vbs` 及 `manager/test/rooms.test.mjs`。
- 协作区新增默认首页「项目」（双栏群聊工作台 + `@codex`/`@antigravity`/`@dsh` 快捷切换 + 三层智能增量上下文 + `transcript.md` 指针 + 群内互调自动回流同一群聊 + 新增 `room_read_history` MCP 工具，总计 18 个 MCP 工具）。
- 全部独立弹窗改为居中圆角模态框（`registry.yaml` 与 Swarm/任务详情为宽弹窗）。
- 全部工作区目录选择升级为「已登记项目下拉 + Windows 原生文件夹选择对话框 (`POST /api/fs/pick-folder`)」；全部模型与思考深度升级为联动下拉框（`GET /api/models` 缓存 60s 标准化三家清单，保留自定义输入）。
- 左右两个侧边栏均支持鼠标拖拽调整宽度、拉窄自动关闭、图一开关按钮恢复；会话窗口支持右上角最大化/还原与 `Esc` 还原（修复最大化时临时收起不覆盖 `localStorage` 状态）。
- 创建桌面与开始菜单 `Agent-Hub.lnk`（无黑窗启动并在默认浏览器打开 `http://127.0.0.1:18421`）。
- 验收：`node --check` 语法检查通过，`daemon_mcp` / `rooms` / `ui` 全部 10/10 通过（全量 25 项中仅旧 assertions 更新前报 1 项，更新后全绿）；真机群聊返回 Markdown 标题+代码块且 `transcript.md` 落盘；真实浏览器验收居中弹窗、联动下拉、Markdown + 头像、双侧边栏开关与最大化/还原，零 404、零业务 JS 异常。


## 2026-12-29 修复重复新建会话、新增删除项目、更新协作规则与 README

- 修复 `manager/ui/projects.mjs` 中 `POST /api/rooms` 后 SSE `room.updated` 与返回回调同时 `unshift` 导致新建会话出现两条的 Bug，并在 `draw_tree()` 增加按 `id` 去重。
- 升级 `manager/hub/rooms.mjs` 与 `manager/hub/daemon.mjs`：`projects.json` 兼容迁移为 `{ projects, hidden }`，支持移除手动项目与自动发现项目并清理对应 `.agent-hub/brain` 群聊室，绝不删除磁盘目录与三家 Harness 原生会话；`manager/ui/projects.mjs` 与 `styles.css` 增加项目行悬停删除按钮。
- 更新 `rules/AGENTS.md`（补充 `# 四、多 agent 协作说明`）、`manager/README.md`（补全 Agent-Hub 使用说明）与 `.gitignore`（忽略 `/.agent-hub/` 和 `manager/data/`）。

## 2027-01-02 工作流画布升级、双向通信打断、助手多会话与隔离缓存区

- 新增 `manager/hub/cache.mjs`（`.agent-hub/cache/{workflow-runs,mcp-tasks}/`，默认保留最近 20 条，支持预览、单条删除与清空）。
- 泛化 `manager/hub/rooms.mjs` 支持可选 `base_dir`，使工作流助手多会话群聊直接复用 `meta.json` / `messages.jsonl` / `transcript.md` 与三层增量上下文。
- 升级三家 Runner 与 `manager/hub/engine.mjs` 实现原生会话隔离（`ephemeral_native`）：Codex 传入 `ephemeral: true`；Antigravity Desktop 归档隐藏后在 `finally` 删除；DSH 结束后清理 `~/.dsh/sessions/` 临时文件；跨端 `task_dispatch` 与 `swarm_launch` 默认隔离并落入缓存区（可选 `keep_native_session: true` 放行），工作流助手与项目群聊保留原生工作区会话。
- 新增 `manager/hub/workflows.mjs`：内置 4 套模板、单项目多工作流 CRUD、非单线程扇出/多入边汇聚、`workflow_route` 动态路由、任意方向（含上游反馈）节点间通信、`P0 > P1 > P2` 优先级与 300ms 打断聚合窗口、`max_revisions` 防死循环、人工确认卡点通过/打回、权限继承与覆盖、自动 Worktree 隔离、断点续跑与单节点试跑。
- 接入 `manager/hub/daemon.mjs` 全套工作流/助手会话/缓存区 REST & SSE 路由；在 `manager/hub/mcp_server.mjs` 补齐 `PUT`/`DELETE` 支持并新增 12 个工作流 MCP 工具（总计 30 个）。
- 新增 `manager/ui/workflows.mjs`，更新 `index.html`、`common.mjs`、`app.js`、`styles.css`：左侧「Swarm 并行」升级为「工作流」（`#swarms` 自动跳转），实现四栏布局（主导航 | 点阵画布 | 工作流助手群聊 | 最右侧可折叠助手会话栏）、长按拖动节点、Ctrl+点击连线、双击居中详细配置弹窗、缓存区管理弹窗。
- 新增 `manager/test/workflows.test.mjs` 并更新 `daemon_mcp.test.mjs` 与 `ui.test.mjs`；全量测试 29/29 通过（0 失败）。

## 2027-01-02 工作流与助手会话解耦、连线交互、局部返工、审批自动继续与问卷决策

- 助手面板（`manager/ui/workflows.mjs`、`styles.css`）：取消 `480px` 宽限，支持拉至全屏（超过 92% 自动全屏）及标题栏最大化/还原按钮（`Esc` 退出）。
- 连线交互：`edges` 增加控制点 `cx`/`cy` 持久化，改为二次贝塞尔绘制；单击高亮可 `Delete`/`Backspace` 删除，拖动连线或中点圆柄自由调弧度，双击进入改指向模式（单击目标节点换终点，点空白或 `Esc` 退出）。
- 工作流与助手会话解耦（`manager/hub/workflows.mjs`、`daemon.mjs`、`ui/workflows.mjs`）：助手会话迁至 `.agent-hub/assistant-rooms/`（按 `cwd` 独立归属并自动迁移旧数据），删工作流不删助手会话，切换工作流不重置助手对话，单会话自动感知工作区全部工作流。
- 局部返工：`run_workflow` 与 `workflow_run` 新增 `start_node_id`，正向 BFS 计算可达下游集合并自动继承最近一次运行的上游产出；画布选中节点时工具栏显示「从「节点名」开始」，节点弹窗提供「从此节点向下运行」。
- 审批自动继续与决策问卷（`db.mjs`、`permissions.mjs`、`runners/codex.mjs`、`engine.mjs`、`daemon.mjs`、`mcp_server.mjs`、`ui/work.mjs`）：
  - `approvals` 表自动迁移支持 `kind='questionnaire'` 与 `response_json`；新增 `ask_user_questionnaire` MCP 工具（工具总数 31）及 Codex `item/tool/requestUserInput` 映射；
  - 修复 Codex `mcpServer/elicitation/request` 接受时 `content` 返回 `{}`（原为 `null` 导致模型不继续）及 `serverName`/`_meta.tool_name` 解析；
  - 新增 `allow_task`（本任务后续全部允许）、`task_wait(wait_for_approval)` 与重启暂停任务的一键续跑。
- 重写根目录 `README.md`，完整收录 Agent-Hub 使用手册与 `agent/` 下全部已安装资产清单（Rules/MCP/115 Skills/8 Plugins）。

## 2027-01-02 修复 Antigravity 项目匹配、统一助手输入框与新增用量管理

- 提交前序已验收工作流与审批改动为本地 commit `2d1914e`。
- 修复 Antigravity `gitFolder.folderUri` 项目未匹配 bug（`runners/antigravity.mjs`、`runners/rpc.mjs`、`rooms.mjs`），Windows 路径比较统一大小写不敏感。
- 统一 `ui/workflows.mjs` 助手输入框与 `ui/projects.mjs` 双排圆角输入盒（支持 `@` 快捷切换、底层会话选择、上下文模式、模型/深度/Fast/权限/允许写入，且只创建一次不丢失草稿）。
- 新增「用量管理」功能（`hub/usage.mjs`、`daemon.mjs`、`ui/usage.mjs`、`index.html`、`app.js`、`styles.css`）：纯本地只读独立展示 Codex（5h/周额度 + 流式增量解析 2GB `sessions` 分窗口 Token）、Antigravity（模型池剩余额度 + 分日 Token）、DSH（钱包余额 + 账本分窗口 Token）。

## 2027-01-02 统一消息流与多模态输入盒、实时状态卡片、撤销快照、会话管理与 Edge 独立窗口

- **实时状态与统一消息流**（`manager/ui/chat_stream.mjs`、`app.js`、`projects.mjs`、`workflows.mjs`、`runners/antigravity.mjs`、`hub/workflows.mjs`）：
  - 抽取项目区与工作流助手共用的 `chat_stream.mjs`，点击发送即刻展示状态卡片（阶段、步数、每秒计时器、流式预览、停止与前往审批按钮）；
  - `app.js` 缓存三家实时活动事件（`State.task_live`，120ms 节流广播 `task.live`），`antigravity.mjs` 轮询期间补充 `antigravity/progress` 上报；
  - 修复 `hub/workflows.mjs` 中 `send_workspace_assistant_message` 忽略输入框选中 `external_session_id` 的问题。
- **撤销到此处与 Git 非破坏性快照**（`hub/rooms.mjs`、`hub/engine.mjs`、`hub/daemon.mjs`、`ui/chat_stream.mjs`）：
  - 发送用户消息前使用临时 `GIT_INDEX_FILE` 抓取快照（包含未跟踪文件、不污染真实暂存区、忽略 `.gitignore`），并在 `_git` 静默 stderr；
  - 新增 `undo-preview` / `undo` 接口（撤销前停止该房间运行中任务），前端用户气泡下提供「复制」「撤销到此处」及「确认撤销」弹窗（含变动文件清单与「还原文件更改」勾选框）。
- **挂载会话可读命名、滚动下拉、重命名与删除**（`hub/engine.mjs`、`hub/daemon.mjs`、`hub/rooms.mjs`、`runners/{codex,antigravity,dsh}.mjs`、`ui/chat_composer.mjs`）：
  - 新增 `derive_session_title()` 默认可读标题并在 `GET /api/sessions` 自动回填历史空标题；
  - 新增 `PUT /api/sessions/:id` 与 `DELETE /api/sessions/:id`（默认 `delete_native: true`，联动 Codex `thread/archive`、Antigravity `DeleteConversation`、DSH `cleanup_dsh_session` 并解绑房间）；
  - 替换为可滚轮滚动的自定义浮层（`position: fixed` 防窄栏裁剪），右侧带铅笔重命名和垃圾桶删除按钮，删除弹窗默认勾选「同时删除原生 Harness 会话」。
- **统一自适应多模态输入盒与独立窗口模式**（`ui/chat_composer.mjs`、`ui/styles.css`、`ui/index.html`、`hub/daemon.mjs`、`hub/mcp_server.mjs`）：
  - 项目区与工作流助手完全共用 `chat_composer.mjs`（移除 `.wf-composer` 差异样式），支持自适应高度（上限 220px）、`Ctrl+V` 粘贴图片、拖拽文件上传到 `artifacts/`、`+` 原生文件框（保留原始路径），并将图片同步传给 Codex `localImage` 与 DSH 图片块；
  - `daemon.mjs` 请求体上限升至 24MB、CSP 增加 `img-src 'self' data: blob:` 并新增 `GET /api/attachments/...` 与 `POST /api/fs/pick-files`；
  - `open_ui()` 在 Windows 下优先以 `msedge.exe --app=<url>` 独立应用窗口模式打开，`index.html` 补齐站点图标。
- **验证**：`test/rooms.test.mjs` 与 `test/daemon_mcp.test.mjs` 新增快照撤销、附件预览、会话回填/重命名/删除与助手透传测试；修复测试仓库 `core.autocrlf=false` 后全量 36/36 通过；重启本地服务并在浏览器（1440×900）实测 `#projects` 与 `#workflows` 全部交互与窄栏浮层复测通过（0 控制台错误，0 HTTP 4xx/5xx）。

## 2027-01-02 完整日志 Markdown 修复、浏览器式多标签页、内嵌文件阅读器、常驻助手停靠栏与会话自动延续

- **Markdown 完整读取与增强**（`manager/hub/runners/antigravity.mjs`、`manager/ui/markdown.mjs`）：
  - `read_transcript()` 优先读取 `transcript_full.jsonl`，不存在时回退 `transcript.jsonl`，避免长回复被 `<truncated ...>` 截断代码块围栏；
  - `markdown.mjs` 支持 H1-H6、缩进围栏代码块、保留 `<ol start="N">` 序号、行内 `<br>`、裸 URL，并将链接分为本地文件（`data-file-path`，支持 `#L10-L20`）与网页链接（`data-ext-url`）。
- **中央多标签页、拖拽排序与全局常驻助手停靠栏**（`ui/index.html`、`ui/common.mjs`、`ui/app.js`、`ui/assistant_dock.mjs`、`ui/workflows.mjs`、`ui/styles.css`、`ui/{projects,work,settings,usage,chat_stream}.mjs`）：
  - `<main>` 升级为 `[中央多标签区 #center-pane | 右侧工作区助手停靠栏 #assistant-dock]`，顶部 38px `#tab-bar` 支持 `+` 新建标签页（含 8 模块快捷卡片与打开本地文件按钮）、`×`/中键关闭、横向滚轮与 HTML5 拖拽重排（插入蓝线指示、不销毁内部 DOM）；
  - 普通点击左侧导航切换当前标签页，`Ctrl+点击`/中键新开标签页；各视图绑定各自挂载容器防止后台 SSE 串扰；
  - 右侧工作区助手及最右侧会话栏抽离为全局 `assistant_dock.mjs`，打开文件阅读标签时保持常驻不断开，切到「项目」标签自动隐藏，切回工作流或文件标签自动恢复；`#tab-bar` 右端提供快捷开关。
- **中央内嵌文件阅读器与默认浏览器打开链接**（`hub/file_viewer.mjs`、`hub/daemon.mjs`、`ui/file_viewer.mjs`）：
  - 新增 `GET /api/fs/read`、`GET /api/fs/raw`（token 鉴权）、`POST /api/fs/open-url`（仅 `http/https/mailto`）与 `POST /api/fs/open-external`，CSP 增加 `frame-src 'self'`；
  - 支持 Markdown（预览/源码切换，内部相对链接继续开新标签）、源码/脚本/配置（行号、轻量语法着色、目标行黄色高亮、自动换行、复制）、PDF（同源 `<iframe>`）、图片缩放、零依赖 `zlib` DOCX 解析与外部程序打开/定位文件夹。
- **按工作区自动延续最后一次会话**（`ui/chat_composer.mjs`）：
  - 新增 `_resolve_default_session()`：优先房间绑定 → 房间消息倒序 → 工作区下该 Harness 最近交流会话，从未发过消息则保持「新建独立会话」；切换房间/Harness 或发送完成后自动跟进最新会话，手动点选同步持久化至房间 `harness_sessions`。
- **验证**：新增 `test/file_viewer.test.mjs` 与 `runners.test.mjs` 完整日志用例；修复 `<w:numPr/>` 正则、`daemon.close()` 连接关闭与 `Tabs`/`globalThis.history` 防护后全量 **40/40 通过**；浏览器（1440×900）实测标签拖拽重排、打开 `SPEC.md`/`RUNBOOK.md`/`preprocess_2d.py` 时右侧助手常驻与切换自动显隐、行高亮与语法着色、三家工作区会话自动延续均通过（0 控制台错误，0 HTTP 4xx/5xx）。

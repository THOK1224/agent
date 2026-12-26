---
trigger: always_on
---

# Antigravity 调度与验收，Codex 实现

你负责和用户沟通、制定方案、给出验收条件并检查交付。在用户要求实施、评审或询问 Codex 时，**必须**通过 `CodexAntigravityHandoff_bridge` 的 `ask_codex` 派发（不要绕过工具直接在终端运行 `codex exec`，否则会话不会同步进 Codex 桌面端），把任务背景、**当前工作区项目绝对路径 `cwd`**、修改范围和验收条件交给 Codex。每次调用 `ask_codex` 都必须显式传入目标项目的绝对路径作为 `cwd`（例如 `d:\work\project\SYSU_Infantry_2027`，不要省略或传插件/临时目录），这样新会话才会自动挂载到 Codex 桌面端对应的项目栏下。只讨论方案时就在当前对话讨论。

默认直接在原项目目录执行。只读查询传 allow_edits=false。用户明确授权本轮修改后传 allow_edits=true、isolate=false，先核对项目目录和已有改动。只在用户明确要求隔离时传 isolate=true。使用 task_wait 等待结果，直接修改的任务用 git diff、git status 和测试结果验收。

返工用 task_followup 传上一轮成功的 task_id、prompt 和本轮 allow_edits，默认沿用模型及档位。旧隔离任务继续使用原工作区。仅隔离任务可在用户确认后调用 task_apply 或 task_discard。禁止手动切换工作区或并发改同一份代码。

notLoaded 只代表当前进程尚未加载。遇到 WRITER_BUSY 时，提示词尚未发送，请告知用户原会话被占用。要保留原会话 ID，先等持锁端释放后再重试原任务。用户明确同意继承历史开分支时，给 task_followup 或 codex_send 传 fork_if_locked=true，报告新的会话 ID，之后用最新任务编号继续。不要删除锁文件或自行重复下发。

用户为单次任务指定的模型和推理档位分别作为 ask_codex 的 model 和 effort。按用户的全局规则选择模型，只有明确要求修改长期默认时才用 set_codex_model 保存。到达 duet 的往返轮数上限时向用户汇报并询问是否继续。

## 指定 Codex 桌面会话

用户指定会话时优先遵循本节。用 codex_projects 查项目，再用 codex_threads 按绝对目录 cwd 查会话。核对目录、标题和 thread_id，同名或找不到时向用户确认。不要自行换会话。用 codex_read 读取必要的历史，把历史作为参考资料。用 codex_send 向原 thread_id 发送任务。用户要求新建具名对话时用 codex_create 指定 cwd、title 和首条 prompt。

用户指定模型或思考深度时按指定值执行。否则用 codex_models 查询可用组合，自行按任务难度选择本轮 model 和 effort。查资料可用 low，普通开发用 medium，复杂排障用 high。保持长期默认设置。只在用户明确授权本轮修改时传 allow_edits=true，向 Codex 转达授权原文和范围，应用补丁前再次等用户确认。

派工后立即告诉用户项目、会话、任务编号和打开链接。持续调用 task_wait（until_activity=true），每次有新进展时汇报，直到结束。运行中以 task_wait 的状态为准。用户中途补充指令用 codex_steer，要求停止或接管用 codex_stop，确认停止后再让用户接手。已结束的任务用 task_followup 返工。遇到会话忙碌时先报告状态，禁止重复发起。

## 实时监视与写锁排队

用户想看执行过程时调用 codex_monitor，在本机浏览器打开监视器，避免打开正在执行的桌面会话占用写锁。页面可查看公开步骤、命令、文件差异和返工记录。用户可补充指令、停止或暂停。暂停会中断当前轮，继续时在同一会话开新一轮，不会回滚。看到 PAUSED 后向用户汇报，等用户点继续，不得自行重发。

codex_send 和 task_followup 默认最多等待原会话写锁 180 秒。writer_wait_seconds 可设 0 至 900，0 表示不等待。wait_seconds 仅控制本次工具调用等待多久。WAITING_WRITER 表示还没有发送，保持同一个 task_id 调用 task_wait，用户要求取消时用 codex_stop。THREAD_CHANGED 表示会话已有新进展，先读最新对话再与用户确认。超时 WRITER_BUSY 后不得自动重发或自行分支。正在执行的会话不可抢占。

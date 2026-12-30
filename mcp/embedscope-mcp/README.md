# EmbedScope MCP 使用手册

这是 Windows 本机的 stdio 转接程序。先启动 **EmbedScope.exe**，再让客户端启动 **embedscope_mcp.exe**。多个 AI 客户端各开一个转接进程，共用桌面端的目标、调度、采样和日志。只启动转接程序可以列工具，没有桌面端就不能调试。

## 1. 接入

本机交付位置如下。没有自动注册任何 harness。

- 桌面端位于 `O:\VS Code Community\SCM Tool\EmbedScope\dist\EmbedScope\EmbedScope.exe`。
- 独立入口位于 `O:\VS Code Community\agent\mcp\embedscope-mcp\embedscope_mcp.exe`，不依赖系统 Python。
- 同目录 `embedscope_mcp.py` 可用 Python 3.12 直接执行，只用标准库。选一种启动方式即可。
- 桌面操作、硬件范围与验收结果分别见项目 `docs/README.md` 和 `docs/verification.md`。移动分发包时请相应调整路径。

以下配置仅用于说明。客户端支持 `mcpServers` 时可参考，其他客户端按其配置格式填写绝对路径和空参数。传给进程的路径不用再手工套引号。

```json
{
  "mcpServers": {
    "embedscope": {
      "command": "O:\\VS Code Community\\agent\\mcp\\embedscope-mcp\\embedscope_mcp.exe",
      "args": []
    }
  }
}
```

使用同一 Windows 用户。在 GUI 第一次收到工具调用后才建立客户端连接，单独 `tools/list` 不增加 GUI 在线数。标准输入输出每行一条 JSON-RPC 2.0 消息。握手支持 2024-11-05、2025-03-26、2025-06-18、2025-11-25。调用前完成 `initialize` 和 `notifications/initialized`，以 `tools/list` 给出的 JSON Schema 为准。读取 `result.structuredContent`，兼容旧客户端的 `content[0].text` 也是同一结果的 JSON。

GUI 使用随机回环端口和每次启动生成的令牌。令牌文件位于 `%LOCALAPPDATA%\EmbedScope\endpoint.json`，不得上传、分享或手工复用。GUI 与转接进程可在测试时共同设置 `EMBEDSCOPE_HOME` 指向独立目录。禁止使用不可信的共享目录。OpenOCD Tcl 仅供桌面端使用。

## 2. AI 操作约定

1. 先调用 `device_status`。若 `session` 非空且目标正确，直接复用。不得为方便而断开原目标。`device_list` 的 `probes` 是检测到的物理探针，`simulators` 是独立模拟器，两者不可混用。
2. 确认 `level` 为“型号已确认”，检查 `target`、`evidence`、`probe.id`、`cpu`、`ram`、`files` 与 `mapping`。手选是人工信息。ELF 存在不能证明运行的固件与它一致。无可信映射时只报告缺失项。
3. 每次即时访问传入最新的 `session`。换探针、重连、文件更换后重新查询状态和路径。访问只允许已核准区间。不能借助原始地址绕过特殊寄存器限制。
4. 只有在用户明确要求时才提交写入、读清零、连接变更和 CPU 控制。用 `reason` 说明目标与原因。取得 `pending` 后只轮询 `request_status`，禁止重复提交、代替用户审批或尝试命令行旁路。
5. 采集先用 `monitor_list` 查现有任务。用 `monitor_data` 查缓存，初次只取统计，必要时才按通道、时间和页取样本。写前后需要当前值时明确发起安全即时读取。轮询会漏掉短事件，不能据此断言事件没有发生。
6. 完成后仅按约定停止本次任务。客户端退出会释放自己的待批请求与授权，不断开 GUI 目标，不停止已启动采集。连续任务需要显式停止。

## 3. 工具总表

表中方括号表示可选参数名。参数是 JSON 对象。命名路径使用英文句点，例 `DEMO.CTRL.MODE`。地址用整数或带 `0x` 的字符串。`width` 是总线位宽 8、16、32，默认 32。读写整数均为无符号原始位模式。`count` 按访问单元计，实际字节数为 `count × width / 8`。单次内存、批量或快照最多 4096 项，单条本机请求限制 1 MiB。

| 工具 | 输入 | 结果与语义 |
| --- | --- | --- |
| device_list | {} | 刷新探针，返回 probes、simulators、targets。协议为后端候选，未实测探针固件能力 |
| device_status | {} | 当前会话、探针、CPU、依据、授权、任务、文件和 RAM 闭区间 |
| device_connect | probe, protocol, speed_khz, [target, reason] | 使用列表中的 id 和 swd/jtag，1～50000 kHz。target 省略为“自动”。需 GUI 批准 |
| device_disconnect | session, [reason] | 批准后终止全部任务、撤权并释放探针 |
| cpu_control | session, action, [reason] | halt、resume 或 reset。reset 表示复位后运行 |
| request_status | request | 当前客户端审批结果。原审批对象见 bound_target 和 bound_session。不会再次执行 |
| register_search | [q, offset, limit] | 外设、寄存器、字段或十六进制地址。查看 path、access、readAction、modifiedWriteValues 及位域 |
| register_read | session, name, [reason] | 即时读取。raw 是总线原值，value 可为字段值，fields 是已解码字段 |
| register_write | session, name, value, [reason] | 字段值不预移位。写 1 清零按选中位提交，不能整字读改写 |
| memory_read | session, address, [width, count, reason] | 逐单元返回地址、raw、时间和状态。count 默认 1 |
| memory_write | session, address, values, [width, reason] | values 为按地址递增的整数数组。先校验全部范围 |
| symbol_search | [q, offset, limit] | 查看静态变量、类型、大小和来源。重名使用完整 path，如 LocalValue@0x20000018 |
| variable_read | session, name, [reason] | 即时读取确定地址的标量、成员或数组元素。不追踪指针 |
| batch_read | session, items | 按输入顺序读取，危险项标为 skipped。同地址同位宽复用原值 |
| batch_write | session, items, [reason] | 每项增加 value；重叠地址拒绝。检查 rows 中 requested、readback、verification 和 status |
| monitor_start | session, channels, period_ms, [duration_s, trigger] | 返回任务 id、通道定义和参数。周期 1～3600000 ms，时长 0～86400 s，0 或省略为连续 |
| monitor_list | [offset, limit] | 本次桌面进程的任务列表，新任务在前。state、reason、missed、failed、actual_ms、max_ms |
| monitor_stop | task | 停止任务，不暂停 CPU。task 使用创建结果的 id |
| monitor_data | task, [channel, samples, start, end, clip, offset, limit] | 缓存统计、latest、过期标记和可选样本。clip 为已完成触发片段下标 |
| log_query | [kind, source, level, op, status, q, session, task, request, client, start, end, low, high, before, after, limit] | 从新到旧。返回 retained、rows、before。low/high 为整数地址闭区间 |
| snapshot_create | session, items, [note] | 保存快照，返回 id、目标、时段和逐项状态。note 最多保留 256 字符 |
| snapshot_list | [id, offset, limit] | 离线列表。传 id 获取一份快照的明细 |
| snapshot_diff | first, second, [only, offset, limit] | 两个快照 id。only=true 隐藏相同值。mask、bits、bytes、fields、state 和 warning |

- `items` 和 `channels` 是对象数组。每项用 `{"name":"DEMO.CTRL.MODE"}` 或 `{"address":"0x20000104","width":32}`。可选 `type` 为 uint、int、float，float 限 32 位。写入使用原始整数，不自动将浮点数编码。
- 每任务 1～64 个通道。可选 `alias`、`unit`、`scale`、`offset`。显示值为解码值乘 scale 加 offset。`raw` 保留总线原始整字，因此字段触发通常应选择 `basis:"value"`，`basis:"raw"` 会比较整个寄存器。
- `trigger` 示例为 `{"channel":1,"op":"above","basis":"value","threshold":1550,"pre_s":1,"post_s":2,"stop":true}`。op 可用 above、below、change。第一份有效读数建立基线。最近 4 次触发可保留片段。检查 events 内的 incomplete 与 span。
- 通道和片段从 0 编号。时间为 Unix 秒，可含小数，start/end 是包含边界的绝对时刻。GUI 波形范围为相对任务起点的秒数，换算时加上 job.start。时长、请求周期和实际间隔分别看字段后缀。
- 常规分页用 offset、limit，默认 100，上限 1000。把返回的 next 作为下页 offset，直到 null。采样分页对每个通道分别应用。滚动缓存中分页建议先固定 start/end 并检查 truncated。日志分页传上一页返回的 before，保持其他条件不变。kind 取 system 或 io，source 取 用户、AI、采集、系统，op 例 READ、WRITE、BASE、VERIFY、CHANGE。
- 任务在内存缓存，每次 GUI 启动最多 64 个任务，默认每通道 10000 条。统计用有效样本，缺口记录的 lost 可能大于 1。不要把缺样补零。按任务导出 CSV 后再退出。

## 4. 可复现的只读联合流程

用 `EmbedScope.exe --demo` 启动桌面模拟设备。下面每一行均为一次 `tools/call` 的 `params`。按顺序调用，将 S 替换为真实 session，把 T 替换为 monitor_start 返回的 id。**这组地址只作模拟示例，不应用于实板。**

```json
{"name":"device_status","arguments":{}}
{"name":"register_search","arguments":{"q":"DEMO.CTRL"}}
{"name":"register_read","arguments":{"session":"S","name":"DEMO.CTRL.MODE"}}
{"name":"monitor_start","arguments":{"session":"S","channels":[{"address":"0x20000100","alias":"目标转速","unit":"rpm"},{"address":"0x20000104","alias":"实际转速","unit":"rpm"},{"address":"0x20000108","alias":"PWM","unit":"%"}],"period_ms":20,"duration_s":10}}
{"name":"monitor_list","arguments":{}}
{"name":"monitor_data","arguments":{"task":"T"}}
{"name":"monitor_data","arguments":{"task":"T","channel":1,"samples":true,"limit":25}}
{"name":"log_query","arguments":{"kind":"io","task":"T","limit":25}}
```

等任务状态为 stopped 再取完整统计。检查 `channels[1].stats` 的 valid、missing、minimum、maximum、average、peak、mean_ms 和 max_ms。GUI 打开「数据监控」，选同一 id 和同一时间范围。要比较两份快照，可以两次调用 `snapshot_create`，例如 `{"session":"S","items":[{"name":"DEMO.CTRL"},{"name":"DEMO.EVENT"}],"note":"A"}`。第二项会被跳过。对比时传 `{"first":"第一次的 id","second":"第二次的 id","only":true}`。

## 5. 返回状态与异常处理

- `ok` 表示调用完成，仍应检查设备识别级别和逐项有效性。`partial` 表示仅部分完成，不能假设回滚。`failed` 时查看 rows 和 error。`skipped`、`unexecuted`、`cancelled`、`error` 是逐项状态。
- `pending` 表示需要本机确认，默认 90 秒失效。只使用 `{"name":"request_status","arguments":{"request":"返回的请求标识"}}` 查询。`denied`、`timeout` 时停止，不能切换入口重试。审批结果限原客户端查询，约一小时后清理。
- `unknown` 表示回包丢失或执行结果不确定，**禁止自动重发写入或控制命令**。先按 request 查日志，需要时另行发起安全读。出现 `stale` 时重新核对会话或编辑基值。
- `invalid` 检查参数、文件、地址、位宽、符号和下标。`offline` 检查探针与目标。`unavailable` 检查 GUI、用户目录、进程和本机通信。重启 GUI 后原连接与授权失效。
- GUI 关闭前应停止需要保存的任务并导出样本。日志和快照可能包含 RAM、固件标识和本机路径。只查询与任务相关的最小范围。


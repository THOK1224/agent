# vofa-serial-mcp Agent Guide

当你需要与本机串口设备/下位机通信或配合 VOFA+ 调试时使用本 MCP 服务（共 13 个工具）。

## 工具选择决策（按吞吐效率选）

1. **检查与连接**：先调 `get_bridge_status()`；若 `serial_open == false`，调 `list_serial_ports()` 确认 `COMx`，再调 `open_serial(port, baudrate, protocol=..., auto_reconnect=...)`。
   - 已知下位机协议时显式传 `protocol="firewater"`、`justfloat` 或 `raw`，减少高波特率 CPU 开销。
   - 下位机频繁复位或重插 USB 时传 `auto_reconnect=true`（重连期间 VOFA+ TCP 不断开）。
2. **多条指令 / 调参 / 初始化** → 用 `enqueue_tx_batch`，不要循环调多次 `send_serial`。
3. **心跳 / 周期指令 / 参数阶跃扫频** → 用 `start_periodic_tx`（`mode="cycle"` 循环或 `mode="once"` 按间隔发完一轮），用 `manage_tx_queue` 暂停/恢复/停止或急停。
4. **采集大量波形或日志** → 用 `capture_snapshot`（落盘 `.csv`/`.txt`/`.jsonl`，仅返回文件路径、统计摘要 `stats` 与降采样点 `sampled_frames`），不要循环轮询 `read_serial`。需要精细分析时再读取返回的 `snapshot_path`。
5. **发指令 + 看响应曲线（PID 调参 / 阶跃测试）** → 优先用 `run_tx_and_capture`，一次调用完成“标记起点 -> 批量发送 -> 持续采样 -> 导出时间对齐的 RX 快照与 TX 事件”。
6. **单次小流量探测 / 确认回包** → 用 `read_serial`（传上次 `next_seq` 给 `since_seq`）或 `send_serial(..., wait_ms=...)`。
7. **释放资源**：用户要改回 VOFA+ 直连或烧录固件时调 `close_serial()`；修改本工具源码后必须调 `stop_bridge()`，下次调用任意工具会自动以新代码重启守护进程。

## 全部 13 个工具速查

| 分类 | 工具 | 关键参数与要点 |
| :--- | :--- | :--- |
| 连接状态 | `list_serial_ports` | 列出可用 `COMx`、描述、VID/PID |
| 连接状态 | `get_bridge_status` | 查看串口、`vofa_clients`、`vofa_dropped_chunks`、`recorder`、`tx_queue` |
| 连接状态 | `open_serial` | `port`, `baudrate=115200`, `protocol="auto"`, `auto_reconnect=False`, `ignore_vofa_handshake=True`, `record_to_disk=True` |
| 连接状态 | `close_serial` | 仅释放 COM 口，保留 TCP Server 与已录日志 |
| 连接状态 | `clear_buffer` | 清空内存缓冲与解析帧（保留磁盘快照） |
| 连接状态 | `stop_bridge` | 停止后台守护进程与所有任务 |
| 基础收发 | `read_serial` | `format` (`"text"\|"hex"\|"parsed"`), `protocol`, `since_seq=0`, `max_bytes=4096`, `max_frames=50`, `wait_ms=0` |
| 基础收发 | `send_serial` | `data`, `format` (`"text"\|"hex"`), `append_newline` (`"none"\|"lf"\|"crlf"`), `wait_ms=0`, `echo_to_vofa=False` |
| 发送队列 | `enqueue_tx_batch` | `items`: `[{data, format, append_newline, delay_before_ms, delay_after_ms, repeat, wait_for, wait_regex, wait_timeout_ms, on_timeout, echo_to_vofa}]`, `wait_completion=True` |
| 发送队列 | `start_periodic_tx` | `items`, `interval_ms>=5`, `mode` (`"cycle"\|"once"`), `max_count`, `duration_ms` |
| 发送队列 | `manage_tx_queue` | `action` (`"status"\|"pause"\|"resume"\|"stop"\|"abort"`), `job_id`, `emergency_data`（仅 `abort`） |
| 快照闭环 | `capture_snapshot` | `mode` (`"lookback"\|"duration"\|"trigger"`), `last_seconds`, `duration_ms`, `trigger_type` (`"text"\|"channel"`), `trigger_pattern`, `trigger_channel/op/threshold`, `pre_ms`, `post_ms`, `export_format` (`"auto"\|"csv"\|"txt"\|"jsonl"`), `max_sample_points=20` |
| 快照闭环 | `run_tx_and_capture` | `items`, `pre_ms=200`, `post_capture_ms=1000`, `protocol`, `export_format="auto"`, `max_sample_points=20`, `tag` |

## 常用调用示例

### 1. 一次提交 PID 阶跃实验并抓快照
```json
{
  "tool": "run_tx_and_capture",
  "arguments": {
    "tag": "kp_step_test",
    "protocol": "firewater",
    "pre_ms": 200,
    "post_capture_ms": 2000,
    "items": [
      { "data": "KP=1.2", "append_newline": "crlf", "wait_for": "OK", "wait_timeout_ms": 1000 },
      { "data": "TARGET=100", "append_newline": "crlf", "delay_after_ms": 500 },
      { "data": "TARGET=0", "append_newline": "crlf" }
    ]
  }
}
```

### 2. 通道越界触发抓拍（示波器 Trigger）
```json
{
  "tool": "capture_snapshot",
  "arguments": {
    "mode": "trigger",
    "protocol": "firewater",
    "trigger_type": "channel",
    "trigger_channel": 0,
    "trigger_op": ">",
    "trigger_threshold": 50.0,
    "pre_ms": 500,
    "post_ms": 1000,
    "timeout_ms": 5000
  }
}
```

### 3. 急停所有任务并立刻下发停机指令
```json
{
  "tool": "manage_tx_queue",
  "arguments": {
    "action": "abort",
    "emergency_data": "STOP",
    "emergency_append_newline": "crlf"
  }
}
```

## 注意事项

- **上下文控制**：`capture_snapshot` 和 `run_tx_and_capture` 默认 `include_inline_data=False`，只返回文件路径与统计摘要；如需读取原始点，直接按需阅读 `snapshot_path`（CSV/TXT）。
- **协议判断**：不确定协议时先用 `read_serial(format="text", max_bytes=1024)`；逗号分隔浮点行用 `firewater`，含 `00 00 80 7F` 帧尾二进制流用 `justfloat`。
- **VOFA+ 握手过滤**：默认 `ignore_vofa_handshake=True`，会自动拦截 VOFA+ `TCP客户端` 连入首包发送的 `plot0`；若下位机确实需要 `plot0`，传 `ignore_vofa_handshake=False`。
- **端口配置**：默认控制端口 `9001`、VOFA+ TCP 端口 `9000`，可用 `VOFA_BRIDGE_CONTROL_PORT` 与 `VOFA_BRIDGE_TCP_PORT` 覆盖。

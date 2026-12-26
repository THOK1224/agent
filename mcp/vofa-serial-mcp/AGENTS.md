# vofa-serial-mcp Agent Guide

当你需要读取串口日志/波形数据、向嵌入式下位机发送指令，或与本机 VOFA+ 联动调试时使用本 MCP 服务。

## 工作流

按以下顺序执行：

1. **检查桥接状态**：调用 `get_bridge_status()`。
   - 若 `serial_open == true`，直接进入读取或发送（跳过第 2 步）。
   - 若 `serial_open == false`，进入第 2 步。
2. **连接串口与通知 VOFA+**：
   - 调用 `list_serial_ports()` 获取可用 `COMx`。
   - 调用 `open_serial(port, baudrate=115200)` 打开目标串口（默认在 `127.0.0.1:9000` 开启 TCP Server）。
   - 若返回报错（例如占用/权限拒绝），提醒用户在 VOFA+ 中先断开该 COM 口，再把 VOFA+ 接口改为 `TCP Client` 并连接 `127.0.0.1:9000`。
3. **读取串口接收**：调用 `read_serial(...)`。
   - 连续轮询或抓取后续变化时，把上次返回的 `next_seq` 传给 `since_seq`，避免重复读取旧字节。
   - 阻塞等待新数据时设置 `wait_ms`（建议 `500`–`3000`）。
4. **主动发送指令**：调用 `send_serial(...)`。
   - 需要“发完即收回包”时，直接设置 `wait_ms`（如 `1000`），工具会在返回结果的 `response` 字段里带回发送之后收到的增量数据。
5. **释放 COM 口**（用户要求改回 VOFA+ 直连、烧录固件或关闭连接时）：调用 `close_serial()` 释放物理串口；仅在需要彻底关闭 TCP 转发服务时调用 `stop_bridge()`。

完成标准：确认返回 JSON 中 `ok == true`；涉及状态变更时告知用户当前串口名、波特率及 VOFA+ 应连接的 `127.0.0.1:<tcp_port>`。

## 工具与参数速查

| 工具 | 核心参数 | 说明 |
| :--- | :--- | :--- |
| `list_serial_ports` | 无 | 列出本机 COM 口、描述与 VID/PID |
| `get_bridge_status` | 无 | 查看 `serial_open`、`port`、`tcp_port`、`vofa_clients`、`rx_seq` |
| `open_serial` | `port`, `baudrate=115200`, `tcp_port=9000` | 打开物理串口并启动 VOFA+ TCP Server；支持 `bytesize/parity/stopbits/dtr/rts` |
| `close_serial` | 无 | 仅释放物理串口，保留 TCP Server 与缓冲 |
| `read_serial` | `format`, `protocol`, `since_seq=0`, `wait_ms=0` | `format` 取 `"text" \| "hex" \| "parsed"`；`format="parsed"` 时 `protocol` 取 `"firewater" \| "justfloat"` |
| `send_serial` | `data`, `format="text"`, `append_newline="none"`, `wait_ms=0` | `format="hex"` 支持 `"AA 55 01"` 或 `"aa5501"`；`append_newline` 取 `"none" \| "lf" \| "crlf"`；`echo_to_vofa=true` 可同步回显到 VOFA+ |
| `clear_buffer` | 无 | 清空收发环形缓冲与协议解析帧队列 |
| `stop_bridge` | 无 | 关闭后台守护进程与所有连接 |

## 注意事项

- **协议选择**：不确定下位机协议时，先用 `read_serial(format="text", max_bytes=1024)` 看文本；若文本为逗号分隔浮点行用 `format="parsed", protocol="firewater"`；若出现乱码且 `format="hex"` 含 `00 00 80 7F` 帧尾，改用 `format="parsed", protocol="justfloat"`。
- **守护进程生命周期**：`mcp_server` 启动守护进程采用分离后台进程，MCP 会话重启不会断开 VOFA+；修改源码后必须调用一次 `stop_bridge()`，下次调用任意工具时才会加载新代码。
- **VOFA+ 握手字节**：VOFA+ 的 `TCP客户端` 默认在连接时发送 `握手数据`（如 `plot0`）并透传给下位机；若下位机对异常前置字节敏感，需提醒用户清空该栏。
- **端口配置**：默认控制端口 `9001`、VOFA+ TCP 端口 `9000`，可通过环境变量 `VOFA_BRIDGE_CONTROL_PORT` 与 `VOFA_BRIDGE_TCP_PORT` 覆盖。

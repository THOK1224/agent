# vofa-serial-mcp

用于将本机物理串口（UART/COM）桥接给 **VOFA+** 与 **AI Agent（MCP）** 同时使用的高吞吐服务，支持异步广播、批量/定时发送队列、后台流式录制与大容量快照截取。

## 工作原理

Windows 物理串口属于独占资源。本工具通过本地后台无窗口守护进程接管物理串口，并开启本地 TCP Server（默认 `127.0.0.1:9000`）：

```
MCU / 开发板 <== 物理串口 (COMx) ==> bridge_daemon (127.0.0.1:9001 HTTP Keep-Alive)
                                       ├── 异步队列 TCP Server (127.0.0.1:9000) <==> VOFA+ (TCP 客户端)
                                       ├── TX Scheduler (FIFO 批处理 / 定时任务 / 急停)
                                       ├── 异步写盘录制器 (logs/sessions/ -> logs/snapshots/)
                                       └── 内存环形缓冲 (8 MB / 20000 帧) <==> mcp_server (stdio MCP)
```

- **同时在线且防阻塞**：每个 VOFA+ 客户端使用独立异步发送队列，UI 卡顿不会拖慢串口接收或快照录制。
- **批量与定时发送**：一次调用可提交多条指令（带延时、重复、等待回包条件），也支持后台周期心跳与扫频发送。
- **全自动大容量快照**：无需手动在 VOFA+ 导出文件，守护进程自动异步滚动落盘，支持回溯截取、定时窗口录制和触发截取，并返回文件路径 + 统计摘要 + 降采样点（防止撑爆 AI 上下文）。
- **无黑窗口运行**：全局配置使用 `pythonw.exe`，守护进程采用 `CREATE_NO_WINDOW` + `SW_HIDE` 启动。

## 目录结构

位置：`D:\study\agent\mcp\vofa-serial-mcp`

- `pyproject.toml`：包配置与依赖（`pyserial`、`mcp`、`pytest`）。
- `src/vofa_serial_mcp/protocol_parser.py`：FireWater / JustFloat 增量解析、离线批量解析、通道统计与降采样。
- `src/vofa_serial_mcp/tx_scheduler.py`：FIFO 批处理发送队列、定时周期/单次扫频任务与急停控制器。
- `src/vofa_serial_mcp/session_recorder.py`：独立写盘线程滚动录制（`.bin` + `tx_events.jsonl`）与 `.csv`/`.txt`/`.jsonl` 快照导出。
- `src/vofa_serial_mcp/bridge_daemon.py`：串口管理、异步 VOFA+ TCP Server、握手过滤（`plot0`）、断线重连、组合实验与 HTTP 控制 API。
- `src/vofa_serial_mcp/mcp_server.py`：无黑窗口 stdio MCP Server（Keep-Alive HTTP），暴露 13 个工具。
- `AGENTS.md`：面向其他 AI Agent 的工具选择与调用说明。
- `tests/test_vofa_bridge.py`：单元测试与端到端测试。
- `logs/bridge.log`：守护进程日志。
- `logs/sessions/<session_id>/`：滚动原始 RX/TX 黑匣子日志（单段 10 MB，最多保留 5 段共 50 MB）。
- `logs/snapshots/`：截取导出的快照文件。

## MCP 工具清单（共 13 个）

1. 连接与状态：`list_serial_ports`、`get_bridge_status`、`open_serial`、`close_serial`、`clear_buffer`、`stop_bridge`
2. 单次快速读写：`read_serial`、`send_serial`
3. 发送队列与定时：`enqueue_tx_batch`、`start_periodic_tx`、`manage_tx_queue`
4. 快照与闭环实验：`capture_snapshot`、`run_tx_and_capture`

## VOFA+ 端设置

1. 若 VOFA+ 正占用目标 COM 口，先断开串口连接。
2. 数据接口选择 **`TCP客户端`**，服务器 IP 填 `127.0.0.1`，网络端口填 `9000`（数据引擎保持原有 `FireWater` / `JustFloat` / `RawData`）。
3. 守护进程默认过滤 VOFA+ 连入首包发送的握手字节 `plot0`（可通过 `open_serial(..., ignore_vofa_handshake=False)` 关闭过滤）。

## 注册到 Antigravity MCP

在 `C:\Users\24928\.gemini\config\mcp_config.json` 中使用 `pythonw.exe` 避免弹出黑窗口：

```json
{
  "mcpServers": {
    "vofa-serial": {
      "command": "D:\\study\\agent\\mcp\\vofa-serial-mcp\\.venv\\Scripts\\pythonw.exe",
      "args": [
        "-m",
        "vofa_serial_mcp.mcp_server"
      ],
      "env": {
        "VOFA_BRIDGE_TCP_PORT": "9000",
        "VOFA_BRIDGE_CONTROL_PORT": "9001"
      }
    }
  }
}
```

> 说明：如本机开启了代理环境变量，内部基于 `http.client.HTTPConnection("127.0.0.1", port)` 的 Keep-Alive 通道不会经过系统代理。

## 手动运行与测试（PowerShell）

```powershell
Set-Location D:\study\agent\mcp\vofa-serial-mcp
uv sync
uv run pytest -v
```

可选手动启动守护进程（例如打开 `COM24` 并显式启用 `firewater` 解析与自动重连）：

```powershell
uv run vofa-serial-bridge --port COM24 --baudrate 115200 --protocol firewater --auto-reconnect
```

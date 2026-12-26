# vofa-serial-mcp

用于将本机物理串口（UART/COM）桥接给 **VOFA+** 与 **AI Agent（MCP）** 同时使用的轻量级服务。

## 工作原理

Windows 物理串口属于独占资源，VOFA+ 直接打开 COM 口时外部程序无法介入。本工具通过本地后台守护进程接管物理串口，并开启本地 TCP Server（默认 `127.0.0.1:9000`）：

```
MCU / 开发板 <== 物理串口 (COMx) ==> bridge_daemon (127.0.0.1:9001 HTTP)
                                       ├── TCP Server (127.0.0.1:9000) <==> VOFA+ (TCP Client)
                                       └── 环形缓冲 + 协议解析 <==> mcp_server (stdio MCP) <==> AI Agent
```

- **同时在线**：串口收到的字节实时转发给 VOFA+ 画波形，同时写入本地环形缓冲供 AI 读取。
- **双向发送**：VOFA+ 控件发出的指令和 AI 通过 MCP 发送的指令都会加锁串行写入物理串口。
- **断线不掉**：`bridge_daemon` 作为独立后台进程运行，AI 重启会话不会断开 VOFA+ 的 TCP 连接。

## 目录结构

位置：`C:\Users\24928\.gemini\config\mcp\vofa-serial-mcp`

- `pyproject.toml`：包配置与依赖（`pyserial`、`mcp`、`pytest`）。
- `src/vofa_serial_mcp/protocol_parser.py`：FireWater / JustFloat 增量解析与文本/Hex 编码。
- `src/vofa_serial_mcp/bridge_daemon.py`：串口管理、VOFA+ TCP Server、环形缓冲与本地 HTTP 控制 API。
- `src/vofa_serial_mcp/mcp_server.py`：标准 stdio MCP Server，自动拉起守护进程并暴露 8 个工具。
- `AGENTS.md`：给其他 AI Agent 阅读的操作规范与工具调用说明。
- `tests/test_vofa_bridge.py`：单元测试与端到端测试。
- `logs/bridge.log`：守护进程运行日志（首次启动后自动生成）。

## VOFA+ 端设置

1. 如果当前 VOFA+ 正占着目标 COM 口，先点击断开连接。
2. 在 VOFA+ 左上角接口下拉框选择 **`TCP客户端`**（`TCP Client`）。
3. 填写服务器 IP `127.0.0.1`，网络端口 `9000`（数据引擎保持你原有的 `FireWater` / `JustFloat` / `RawData` 不变）。
4. 注意 **握手数据**：VOFA+ 切换为 `TCP客户端` 后默认会填 `plot0`，建立连接时会自动向外发送该字符串；若下位机不识别该握手字节，建议清空 `握手数据`。
5. 通过 AI（调用 `open_serial`）或手动启动桥接服务打开物理串口后，在 VOFA+ 中点击连接即可实时收发。

## 注册到 Antigravity MCP

在全局配置 `C:\Users\24928\.gemini\config\mcp_config.json` 的 `mcpServers` 中配置（直接指向局部 `.venv` Python，不依赖全局 `PATH` 中的 `uv`）：

```json
{
  "mcpServers": {
    "vofa-serial": {
      "command": "C:\\Users\\24928\\.gemini\\config\\mcp\\vofa-serial-mcp\\.venv\\Scripts\\python.exe",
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

> 说明：如本机配置了代理环境变量，工具内部对 `127.0.0.1` 的请求已强制禁用代理，无需额外配置。

## 手动运行与测试（PowerShell）

安装 / 同步局部虚拟环境：

```powershell
Set-Location C:\Users\24928\.gemini\config\mcp\vofa-serial-mcp
uv sync
```

运行全量测试：

```powershell
uv run pytest -v
```

可选：手动前台启动桥接守护进程并直接打开指定串口（例如 `COM24`）：

```powershell
uv run vofa-serial-bridge --port COM24 --baudrate 115200 --tcp-port 9000 --control-port 9001
```

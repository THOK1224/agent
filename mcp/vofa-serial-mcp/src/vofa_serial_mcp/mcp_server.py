"""
@file  mcp_server.py
@brief VOFA+ 串口桥接的 MCP Server（stdio 传输，无黑窗口自启守护进程 + Keep-Alive 控制通道）。
"""

from __future__ import annotations

import http.client
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from typing import Any

from mcp.server.mcpserver import MCPServer

from vofa_serial_mcp.bridge_daemon import DEFAULT_CONTROL_PORT, DEFAULT_TCP_PORT

# ============================================================================
# 【第 1 层】常量与配置区：环境变量读取与无控制台安全日志初始化
# ============================================================================

LOG = logging.getLogger("vofa_serial_mcp")
if not LOG.handlers:
    if sys.stderr is not None:
        _handler: logging.Handler = logging.StreamHandler(sys.stderr)
        _handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
    else:
        _handler = logging.NullHandler()
    LOG.addHandler(_handler)
    LOG.setLevel(logging.INFO)

_SPAWN_LOCK = threading.Lock()
_HTTP_LOCK = threading.Lock()
_HTTP_CONN: http.client.HTTPConnection | None = None
_HTTP_CONN_PORT: int | None = None
_HTTP_CONN_TIMEOUT: float | None = None


def _get_control_port() -> int:
    return int(os.environ.get("VOFA_BRIDGE_CONTROL_PORT", DEFAULT_CONTROL_PORT))


def _get_default_tcp_port() -> int:
    return int(os.environ.get("VOFA_BRIDGE_TCP_PORT", DEFAULT_TCP_PORT))


# ============================================================================
# 【第 2 层】内部工具函数区：Keep-Alive 本地 HTTP 客户端与无窗口守护进程自启
# ============================================================================


def _reset_http_conn_locked() -> None:
    global _HTTP_CONN, _HTTP_CONN_PORT, _HTTP_CONN_TIMEOUT
    if _HTTP_CONN is not None:
        try:
            _HTTP_CONN.close()
        except Exception:
            pass
    _HTTP_CONN = None
    _HTTP_CONN_PORT = None
    _HTTP_CONN_TIMEOUT = None


def _http_request(
    method: str,
    path: str,
    payload: dict[str, Any] | None = None,
    timeout: float = 5.0,
) -> dict[str, Any]:
    global _HTTP_CONN, _HTTP_CONN_PORT, _HTTP_CONN_TIMEOUT
    port = _get_control_port()
    body_bytes: bytes | None = None
    headers = {"Connection": "keep-alive"}
    if payload is not None:
        body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"

    last_exc: Exception | None = None
    for attempt in range(2):
        with _HTTP_LOCK:
            try:
                if (
                    _HTTP_CONN is None
                    or _HTTP_CONN_PORT != port
                    or _HTTP_CONN_TIMEOUT != timeout
                ):
                    _reset_http_conn_locked()
                    _HTTP_CONN = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
                    _HTTP_CONN_PORT = port
                    _HTTP_CONN_TIMEOUT = timeout

                _HTTP_CONN.request(method, path, body=body_bytes, headers=headers)
                resp = _HTTP_CONN.getresponse()
                raw = resp.read().decode("utf-8", errors="replace")
                status_code = resp.status
                if resp.will_close:
                    _reset_http_conn_locked()
            except (http.client.HTTPException, OSError) as exc:
                _reset_http_conn_locked()
                last_exc = exc
                if attempt == 0:
                    continue
                raise

        if status_code >= 400:
            try:
                err_json = json.loads(raw)
                msg = err_json.get("error") or raw
            except json.JSONDecodeError:
                msg = raw
            raise RuntimeError(f"Bridge error ({status_code}): {msg}")
        return json.loads(raw)

    assert last_exc is not None
    raise last_exc


def _resolve_daemon_python() -> str:
    if sys.platform == "win32":
        pyw = Path(sys.executable).with_name("pythonw.exe")
        if pyw.exists():
            return str(pyw)
    return sys.executable


def _is_bridge_alive() -> bool:
    try:
        res = _http_request("GET", "/health", timeout=0.6)
        return bool(res.get("ok"))
    except Exception:
        return False


def _ensure_bridge_running() -> None:
    if _is_bridge_alive():
        return

    with _SPAWN_LOCK:
        if _is_bridge_alive():
            return

        control_port = _get_control_port()
        tcp_port = _get_default_tcp_port()
        cmd = [
            _resolve_daemon_python(),
            "-m",
            "vofa_serial_mcp.bridge_daemon",
            "--control-port",
            str(control_port),
            "--tcp-port",
            str(tcp_port),
        ]

        popen_kwargs: dict[str, Any] = {
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "close_fds": True,
        }
        if sys.platform == "win32":
            # 使用 CREATE_NO_WINDOW + STARTF_USESHOWWINDOW(SW_HIDE) 避免弹出控制台黑窗口
            creationflags = (
                getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
                | getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            )
            startupinfo = subprocess.STARTUPINFO()
            startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startupinfo.wShowWindow = 0  # SW_HIDE
            popen_kwargs["creationflags"] = creationflags
            popen_kwargs["startupinfo"] = startupinfo
        else:
            popen_kwargs["start_new_session"] = True

        LOG.info(
            "Starting hidden VOFA bridge daemon (control=%d, tcp=%d)",
            control_port,
            tcp_port,
        )
        subprocess.Popen(cmd, **popen_kwargs)

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if _is_bridge_alive():
                return
            time.sleep(0.1)

        raise RuntimeError(
            f"Failed to start vofa-serial-bridge on 127.0.0.1:{control_port}"
        )


def _call_bridge(
    method: str,
    path: str,
    payload: dict[str, Any] | None = None,
    timeout: float = 5.0,
) -> dict[str, Any]:
    _ensure_bridge_running()
    return _http_request(method=method, path=path, payload=payload, timeout=timeout)


# ============================================================================
# 【第 3 层】MCP 工具暴露区：共 13 个工具（连接、基础收发、发送队列、快照闭环）
# ============================================================================

mcp = MCPServer("vofa-serial-mcp")


@mcp.tool()
def list_serial_ports() -> dict[str, Any]:
    """列出本机所有可用串口（COM 口号、设备描述、硬件 ID、VID/PID）。"""
    return _call_bridge("GET", "/ports")


@mcp.tool()
def get_bridge_status() -> dict[str, Any]:
    """查询桥接守护进程状态：串口参数、协议模式、VOFA+ 客户端数、录制器与发送队列摘要。"""
    return _call_bridge("GET", "/status")


@mcp.tool()
def open_serial(
    port: str,
    baudrate: int = 115200,
    bytesize: int = 8,
    parity: str = "N",
    stopbits: float = 1,
    tcp_port: int | None = None,
    dtr: bool | None = None,
    rts: bool | None = None,
    protocol: str = "auto",
    auto_reconnect: bool = False,
    ignore_vofa_handshake: bool = True,
    record_to_disk: bool = True,
) -> dict[str, Any]:
    """
    打开物理串口并确保本地 TCP Server 就绪供 VOFA+ 以 TCP 客户端接入（默认 127.0.0.1:9000）。
    - protocol: "auto" | "raw" | "firewater" | "justfloat"（显式指定可节省高波特率解析开销）
    - auto_reconnect: 断线或复位时是否后台自动重连串口（期间保持 VOFA+ TCP 不断开）
    - ignore_vofa_handshake: 是否过滤 VOFA+ 连入首包默认发送的 plot0
    - record_to_disk: 是否启用后台异步流式黑匣子录制（用于快照回溯截取）
    """
    payload: dict[str, Any] = {
        "port": port,
        "baudrate": baudrate,
        "bytesize": bytesize,
        "parity": parity,
        "stopbits": stopbits,
        "protocol": protocol,
        "auto_reconnect": auto_reconnect,
        "ignore_vofa_handshake": ignore_vofa_handshake,
        "record_to_disk": record_to_disk,
    }
    if tcp_port is not None:
        payload["tcp_port"] = tcp_port
    if dtr is not None:
        payload["dtr"] = dtr
    if rts is not None:
        payload["rts"] = rts
    return _call_bridge("POST", "/open", payload=payload, timeout=10.0)


@mcp.tool()
def close_serial() -> dict[str, Any]:
    """关闭物理串口以释放 COM 口占用，同时保留本地 TCP Server、已缓存数据与历史日志。"""
    return _call_bridge("POST", "/close", payload={})


@mcp.tool()
def read_serial(
    format: str = "text",
    protocol: str = "raw",
    since_seq: int = 0,
    max_bytes: int = 4096,
    max_frames: int = 50,
    wait_ms: int = 0,
    encoding: str = "utf-8",
    clear: bool = False,
) -> dict[str, Any]:
    """
    快速读取内存环形缓冲中的小批量增量数据。大容量波形分析请优先使用 capture_snapshot。
    - format: "text" | "hex" | "parsed"
    - protocol: "raw" | "firewater" | "justfloat"（format="parsed" 时选 firewater 或 justfloat）
    - since_seq: 传入上次返回的 next_seq 仅读取增量新数据
    - wait_ms: 无新数据时最多阻塞等待毫秒数
    """
    timeout = max(5.0, (max(0, int(wait_ms)) / 1000.0) + 3.0)
    payload = {
        "format": format,
        "protocol": protocol,
        "since_seq": since_seq,
        "max_bytes": max_bytes,
        "max_frames": max_frames,
        "wait_ms": wait_ms,
        "encoding": encoding,
        "clear": clear,
    }
    return _call_bridge("POST", "/read", payload=payload, timeout=timeout)


@mcp.tool()
def send_serial(
    data: str,
    format: str = "text",
    append_newline: str = "none",
    encoding: str = "utf-8",
    wait_ms: int = 0,
    read_format: str = "text",
    read_protocol: str = "raw",
    echo_to_vofa: bool = False,
) -> dict[str, Any]:
    """
    主动向物理串口发送单条文本或十六进制指令，并可选等待回包。
    多条指令序列请优先使用 enqueue_tx_batch 或 run_tx_and_capture。
    """
    timeout = max(5.0, (max(0, int(wait_ms)) / 1000.0) + 3.0)
    payload = {
        "data": data,
        "format": format,
        "append_newline": append_newline,
        "encoding": encoding,
        "wait_ms": wait_ms,
        "read_format": read_format,
        "read_protocol": read_protocol,
        "echo_to_vofa": echo_to_vofa,
    }
    return _call_bridge("POST", "/send", payload=payload, timeout=timeout)


@mcp.tool()
def enqueue_tx_batch(
    items: list[dict[str, Any]],
    wait_completion: bool = True,
    timeout_ms: int = 30000,
    name: str | None = None,
) -> dict[str, Any]:
    """
    一次提交多条指令到后台 FIFO 发送队列按序执行，减少多轮 MCP 调用开销。
    每条 item 支持字段：
    - data (必填): 文本或 Hex 字符串
    - format: "text" | "hex"（默认 "text"）
    - append_newline: "none" | "lf" | "crlf"
    - delay_before_ms / delay_after_ms (或 delay_ms): 发送前/后延时毫秒数
    - repeat: 重复发送次数（默认 1）
    - wait_for / wait_regex / wait_timeout_ms / on_timeout ("abort"|"continue"): 等待匹配响应再继续
    - echo_to_vofa: 是否回显给 VOFA+ 客户端
    """
    timeout = max(10.0, (max(0, int(timeout_ms)) / 1000.0) + 5.0) if wait_completion else 5.0
    payload: dict[str, Any] = {
        "items": items,
        "wait_completion": wait_completion,
        "timeout_ms": timeout_ms,
    }
    if name is not None:
        payload["name"] = name
    return _call_bridge("POST", "/tx/batch", payload=payload, timeout=timeout)


@mcp.tool()
def start_periodic_tx(
    items: list[dict[str, Any]],
    interval_ms: int,
    mode: str = "cycle",
    max_count: int | None = None,
    duration_ms: int | None = None,
    name: str | None = None,
) -> dict[str, Any]:
    """
    启动后台定时发送任务（心跳、周期控制指令或扫频/阶跃序列）。
    - interval_ms: 发送间隔（>= 5 ms）
    - mode: "cycle"（循环发送） | "once"（按间隔依次发完一轮自动结束）
    - max_count / duration_ms: 可选发送总次数或持续总时长上限
    """
    payload: dict[str, Any] = {
        "items": items,
        "interval_ms": interval_ms,
        "mode": mode,
    }
    if max_count is not None:
        payload["max_count"] = max_count
    if duration_ms is not None:
        payload["duration_ms"] = duration_ms
    if name is not None:
        payload["name"] = name
    return _call_bridge("POST", "/tx/periodic/start", payload=payload, timeout=5.0)


@mcp.tool()
def manage_tx_queue(
    action: str = "status",
    job_id: str | None = None,
    emergency_data: str | None = None,
    emergency_format: str = "text",
    emergency_append_newline: str = "none",
) -> dict[str, Any]:
    """
    管理发送队列与定时任务。
    - action:
      - "status": 查询活跃/排队批处理与定时任务状态
      - "pause" | "resume" | "stop": 控制指定 job_id 的定时任务
      - "abort": 急停清空所有待发队列与定时任务，若传入 emergency_data 则立即下发急停指令
    """
    act = action.lower()
    if act == "status":
        return _call_bridge("GET", "/tx/status")
    if act == "abort":
        payload: dict[str, Any] = {}
        if emergency_data is not None:
            payload["emergency_item"] = {
                "data": emergency_data,
                "format": emergency_format,
                "append_newline": emergency_append_newline,
            }
        return _call_bridge("POST", "/tx/abort", payload=payload, timeout=5.0)
    if act in ("pause", "resume", "stop"):
        if not job_id:
            raise ValueError(f"job_id is required when action='{act}'")
        return _call_bridge("POST", "/tx/periodic/control", payload={"job_id": job_id, "action": act})
    raise ValueError(f"Unsupported action: {action}")


@mcp.tool()
def capture_snapshot(
    mode: str = "lookback",
    protocol: str | None = None,
    export_format: str = "auto",
    last_seconds: float = 5.0,
    start_ts: float | None = None,
    end_ts: float | None = None,
    since_seq: int | None = None,
    until_seq: int | None = None,
    duration_ms: int = 3000,
    trigger_type: str | None = None,
    trigger_pattern: str | None = None,
    trigger_regex: bool = False,
    trigger_channel: int = 0,
    trigger_op: str = ">",
    trigger_threshold: float = 0.0,
    pre_ms: int = 1000,
    post_ms: int = 2000,
    timeout_ms: int = 10000,
    max_sample_points: int = 20,
    tag: str = "",
    encoding: str = "utf-8",
    include_inline_data: bool = False,
) -> dict[str, Any]:
    """
    从后台流式录制日志与内存缓冲中一次截取大容量数据并落盘快照（CSV/TXT/JSONL），
    仅返回快照文件路径、通道统计摘要（min/max/mean/std/estimated_hz）、均匀降采样点及对齐的 TX 事件。
    - mode:
      - "lookback": 回溯截取最近 last_seconds 秒（或指定 start_ts/end_ts/since_seq/until_seq）
      - "duration": 从此刻起连续录制 duration_ms 毫秒后导出
      - "trigger": 等待文本匹配或通道阈值触发，导出触发前 pre_ms + 触发后 post_ms 的数据窗
    """
    wait_extra = 0.0
    if mode.lower() == "duration":
        wait_extra = max(0, int(duration_ms)) / 1000.0
    elif mode.lower() == "trigger":
        wait_extra = (max(0, int(timeout_ms)) + max(0, int(post_ms))) / 1000.0
    timeout = max(10.0, wait_extra + 10.0)
    payload: dict[str, Any] = {
        "mode": mode,
        "protocol": protocol,
        "export_format": export_format,
        "last_seconds": last_seconds,
        "start_ts": start_ts,
        "end_ts": end_ts,
        "since_seq": since_seq,
        "until_seq": until_seq,
        "duration_ms": duration_ms,
        "trigger_type": trigger_type,
        "trigger_pattern": trigger_pattern,
        "trigger_regex": trigger_regex,
        "trigger_channel": trigger_channel,
        "trigger_op": trigger_op,
        "trigger_threshold": trigger_threshold,
        "pre_ms": pre_ms,
        "post_ms": post_ms,
        "timeout_ms": timeout_ms,
        "max_sample_points": max_sample_points,
        "tag": tag,
        "encoding": encoding,
        "include_inline_data": include_inline_data,
    }
    return _call_bridge("POST", "/snapshot/capture", payload=payload, timeout=timeout)


@mcp.tool()
def run_tx_and_capture(
    items: list[dict[str, Any]],
    protocol: str | None = None,
    export_format: str = "auto",
    pre_ms: int = 200,
    post_capture_ms: int = 1000,
    tx_timeout_ms: int = 30000,
    max_sample_points: int = 20,
    tag: str = "experiment",
    encoding: str = "utf-8",
    include_inline_data: bool = False,
) -> dict[str, Any]:
    """
    激励与采集一体闭环：一次调用内完成“标记起始 -> 批量发送指令序列 -> 持续采集 post_capture_ms -> 导出对齐快照与统计摘要”。
    """
    timeout = max(
        15.0,
        (max(0, int(tx_timeout_ms)) + max(0, int(post_capture_ms))) / 1000.0 + 10.0,
    )
    payload = {
        "items": items,
        "protocol": protocol,
        "export_format": export_format,
        "pre_ms": pre_ms,
        "post_capture_ms": post_capture_ms,
        "tx_timeout_ms": tx_timeout_ms,
        "max_sample_points": max_sample_points,
        "tag": tag,
        "encoding": encoding,
        "include_inline_data": include_inline_data,
    }
    return _call_bridge("POST", "/experiment/run", payload=payload, timeout=timeout)


@mcp.tool()
def clear_buffer() -> dict[str, Any]:
    """清空内存收发环形缓冲及 FireWater/JustFloat 解析帧队列（不影响已落盘快照）。"""
    return _call_bridge("POST", "/clear", payload={})


@mcp.tool()
def stop_bridge() -> dict[str, Any]:
    """关闭后台桥接守护进程，同时关闭发送队列、串口、VOFA+ TCP Server 与录制器。"""
    if not _is_bridge_alive():
        return {"ok": True, "already_stopped": True}
    return _http_request("POST", "/shutdown", payload={})


def main() -> None:
    """MCP Server 标准输入输出入口。"""
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()

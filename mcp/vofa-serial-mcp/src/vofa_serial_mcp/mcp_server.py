"""
@file  mcp_server.py
@brief VOFA+ 串口桥接的 MCP Server（stdio 传输），自动拉起并调用后台守护进程。
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import threading
import time
from typing import Any
from urllib import error as urllib_error
from urllib import request as urllib_request

from mcp.server.mcpserver import MCPServer

from vofa_serial_mcp.bridge_daemon import DEFAULT_CONTROL_PORT, DEFAULT_TCP_PORT

# ============================================================================
# 【第 1 层】常量与配置区：环境变量读取与日志初始化（仅输出到 stderr）
# ============================================================================

LOG = logging.getLogger("vofa_serial_mcp")
if not LOG.handlers:
    _handler = logging.StreamHandler(sys.stderr)
    _handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
    LOG.addHandler(_handler)
    LOG.setLevel(logging.INFO)

_NO_PROXY_OPENER = urllib_request.build_opener(urllib_request.ProxyHandler({}))
_SPAWN_LOCK = threading.Lock()


def _get_control_port() -> int:
    return int(os.environ.get("VOFA_BRIDGE_CONTROL_PORT", DEFAULT_CONTROL_PORT))


def _get_default_tcp_port() -> int:
    return int(os.environ.get("VOFA_BRIDGE_TCP_PORT", DEFAULT_TCP_PORT))


# ============================================================================
# 【第 2 层】内部工具函数区：本地 HTTP 客户端与守护进程自启管理
# ============================================================================


def _http_request(
    method: str,
    path: str,
    payload: dict[str, Any] | None = None,
    timeout: float = 5.0,
) -> dict[str, Any]:
    url = f"http://127.0.0.1:{_get_control_port()}{path}"
    data: bytes | None = None
    headers: dict[str, str] = {}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"

    req = urllib_request.Request(url=url, data=data, headers=headers, method=method)
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw)
    except urllib_error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            err_json = json.loads(body)
            msg = err_json.get("error") or body
        except json.JSONDecodeError:
            msg = body or str(exc)
        raise RuntimeError(f"Bridge error ({exc.code}): {msg}") from exc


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
            sys.executable,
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
            creationflags = (
                getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
                | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
            )
            popen_kwargs["creationflags"] = creationflags
        else:
            popen_kwargs["start_new_session"] = True

        LOG.info(
            "Starting detached VOFA bridge daemon (control=%d, tcp=%d)",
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
# 【第 3 层】MCP 工具暴露区：串口控制、VOFA+ 状态、接收读取与主动发送
# ============================================================================

mcp = MCPServer("vofa-serial-mcp")


@mcp.tool()
def list_serial_ports() -> dict[str, Any]:
    """列出本机所有可用串口（COM 口号、设备描述、硬件 ID、VID/PID）。"""
    return _call_bridge("GET", "/ports")


@mcp.tool()
def get_bridge_status() -> dict[str, Any]:
    """查询桥接守护进程状态：串口是否打开、端口/波特率、VOFA+ TCP 端口及已连接客户端数、收发计数。"""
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
) -> dict[str, Any]:
    """
    打开指定物理串口并开启本地 TCP Server 供 VOFA+ 以 TCP Client 连接（默认 127.0.0.1:9000）。
    如果目标 COM 口正被 VOFA+ 直接占用，请先在 VOFA+ 断开串口并改为 TCP Client 模式。
    """
    payload: dict[str, Any] = {
        "port": port,
        "baudrate": baudrate,
        "bytesize": bytesize,
        "parity": parity,
        "stopbits": stopbits,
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
    """关闭物理串口以释放 COM 口占用，同时保留本地 TCP Server 与已缓存数据。"""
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
    读取串口接收缓冲数据，支持文本、十六进制及 VOFA+ 协议解析帧。
    - format: "text" | "hex" | "parsed"
    - protocol: "raw" | "firewater" | "justfloat"（当 format="parsed" 时选 firewater 或 justfloat）
    - since_seq: 传入上次返回的 next_seq 可只读取增量新数据，避免重复
    - wait_ms: 无新数据时最多阻塞等待的毫秒数（0 表示立即返回）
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
    主动向物理串口发送文本或十六进制指令，并可选等待下位机返回响应。
    - format: "text" | "hex"（hex 支持 "AA 55 01" 或 "aa5501"）
    - append_newline: text 模式附加换行，"none" | "lf" | "crlf"
    - wait_ms: 发送后等待接收响应的毫秒数（>0 时在返回值 response 字段带回增量响应）
    - echo_to_vofa: 是否将发送内容回显转发给已连接的 VOFA+ 客户端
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
def clear_buffer() -> dict[str, Any]:
    """清空桥接服务中的接收/发送环形缓冲及 FireWater/JustFloat 解析帧队列。"""
    return _call_bridge("POST", "/clear", payload={})


@mcp.tool()
def stop_bridge() -> dict[str, Any]:
    """关闭后台桥接守护进程，同时关闭串口与 VOFA+ TCP Server。"""
    if not _is_bridge_alive():
        return {"ok": True, "already_stopped": True}
    return _http_request("POST", "/shutdown", payload={})


def main() -> None:
    """MCP Server 标准输入输出入口。"""
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()

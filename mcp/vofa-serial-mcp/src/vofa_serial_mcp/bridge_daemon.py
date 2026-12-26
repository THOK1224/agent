"""
@file  bridge_daemon.py
@brief VOFA+ 串口 ↔ 本地 TCP Server 桥接守护进程与本地 HTTP 控制服务。
"""

from __future__ import annotations

import argparse
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import socket
import threading
import time
from typing import Any, Callable
from urllib.parse import urlparse

import serial
from serial import SerialException
from serial.tools import list_ports as serial_list_ports

from vofa_serial_mcp.protocol_parser import (
    FireWaterStreamParser,
    JustFloatStreamParser,
    VALID_PROTOCOLS,
    encode_payload,
)

# ============================================================================
# 【第 1 层】常量与默认配置区：端口、缓冲上限及串口参数映射
# ============================================================================

DEFAULT_TCP_HOST = "127.0.0.1"
DEFAULT_TCP_PORT = 9000
DEFAULT_CONTROL_HOST = "127.0.0.1"
DEFAULT_CONTROL_PORT = 9001

DEFAULT_MAX_RX_BYTES = 2 * 1024 * 1024
DEFAULT_MAX_PARSED_FRAMES = 2000
DEFAULT_MAX_TX_RECORDS = 500

LOG_DIR = Path(__file__).resolve().parents[2] / "logs"
LOG_FILE = LOG_DIR / "bridge.log"

PARITY_MAP = {
    "N": serial.PARITY_NONE,
    "E": serial.PARITY_EVEN,
    "O": serial.PARITY_ODD,
    "M": serial.PARITY_MARK,
    "S": serial.PARITY_SPACE,
}

STOPBITS_MAP = {
    1: serial.STOPBITS_ONE,
    1.0: serial.STOPBITS_ONE,
    1.5: serial.STOPBITS_ONE_POINT_FIVE,
    2: serial.STOPBITS_TWO,
    2.0: serial.STOPBITS_TWO,
}

BYTESIZE_MAP = {
    5: serial.FIVEBITS,
    6: serial.SIXBITS,
    7: serial.SEVENBITS,
    8: serial.EIGHTBITS,
}


# ============================================================================
# 【第 2 层】内部工具函数区：日志初始化、参数解析、TCP/JSON 辅助函数
# ============================================================================


def _setup_logger() -> logging.Logger:
    logger = logging.getLogger("vofa_serial_bridge")
    if logger.handlers:
        return logger

    logger.setLevel(logging.INFO)
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(
            LOG_FILE,
            maxBytes=1024 * 1024,
            backupCount=2,
            encoding="utf-8",
        )
        formatter = logging.Formatter(
            "%(asctime)s [%(levelname)s] %(threadName)s: %(message)s"
        )
        handler.setFormatter(formatter)
        logger.addHandler(handler)
    except OSError:
        logger.addHandler(logging.NullHandler())
    return logger


def _default_serial_factory(**kwargs: Any) -> serial.Serial:
    return serial.Serial(**kwargs)


def _resolve_serial_params(
    bytesize: int,
    parity: str,
    stopbits: float,
) -> tuple[int, str, float]:
    resolved_bytesize = BYTESIZE_MAP.get(int(bytesize))
    if resolved_bytesize is None:
        raise ValueError(f"Unsupported bytesize: {bytesize}")

    parity_key = parity.upper()
    resolved_parity = PARITY_MAP.get(parity_key)
    if resolved_parity is None:
        raise ValueError(f"Unsupported parity: {parity}")

    resolved_stopbits = STOPBITS_MAP.get(float(stopbits))
    if resolved_stopbits is None:
        raise ValueError(f"Unsupported stopbits: {stopbits}")

    return resolved_bytesize, resolved_parity, resolved_stopbits


def _format_hex(data: bytes) -> str:
    return " ".join(f"{b:02X}" for b in data)


def _safe_close_socket(sock: socket.socket | None) -> None:
    if sock is None:
        return
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        sock.close()
    except OSError:
        pass


# ============================================================================
# 【第 3 层】桥接核心区：SerialBridgeManager 串口、TCP Server 与环形缓冲管理
# ============================================================================


def list_serial_ports() -> list[dict[str, Any]]:
    """枚举当前系统可用串口，返回设备名、描述、硬件 ID 与 VID/PID。"""
    ports: list[dict[str, Any]] = []
    for info in serial_list_ports.comports():
        ports.append({
            "device": info.device,
            "description": info.description or "",
            "hwid": info.hwid or "",
            "vid": info.vid,
            "pid": info.pid,
        })
    return sorted(ports, key=lambda item: item["device"])


class SerialBridgeManager:
    """
    串口 ↔ 本地 TCP Server 双向桥接核心管理器。
    串口 RX 实时广播至所有已连接 VOFA+ TCP 客户端并写入环形缓冲；
    VOFA+ 客户端与 MCP 主动下发的 TX 经 tx_lock 串行写入同一物理串口。
    """

    def __init__(
        self,
        tcp_host: str = DEFAULT_TCP_HOST,
        tcp_port: int = DEFAULT_TCP_PORT,
        control_port: int = DEFAULT_CONTROL_PORT,
        serial_factory: Callable[..., Any] | None = None,
        max_rx_bytes: int = DEFAULT_MAX_RX_BYTES,
        max_parsed_frames: int = DEFAULT_MAX_PARSED_FRAMES,
        logger: logging.Logger | None = None,
    ) -> None:
        self._tcp_host = tcp_host
        self._tcp_port = tcp_port
        self._control_port = control_port
        self._serial_factory = serial_factory or _default_serial_factory
        self._max_rx_bytes = max_rx_bytes
        self._max_parsed_frames = max_parsed_frames
        self._logger = logger or _setup_logger()

        self._started_at = time.time()
        self._state_lock = threading.RLock()
        self._tx_lock = threading.Lock()
        self._rx_cond = threading.Condition(self._state_lock)

        # 物理串口状态
        self._serial: Any = None
        self._port_name: str | None = None
        self._baudrate: int | None = None
        self._bytesize: int = 8
        self._parity: str = "N"
        self._stopbits: float = 1
        self._last_error: str | None = None
        self._serial_stop_event = threading.Event()
        self._serial_thread: threading.Thread | None = None

        # TCP Server 状态
        self._tcp_server_sock: socket.socket | None = None
        self._tcp_stop_event = threading.Event()
        self._tcp_accept_thread: threading.Thread | None = None
        self._clients_lock = threading.Lock()
        self._clients: dict[int, socket.socket] = {}
        self._next_client_id = 1

        # 环形缓冲与协议解析器
        self._rx_chunks: deque[tuple[int, float, bytes]] = deque()
        self._rx_buffered_bytes = 0
        self._rx_seq = 0
        self._rx_bytes_total = 0

        self._tx_records: deque[dict[str, Any]] = deque(maxlen=DEFAULT_MAX_TX_RECORDS)
        self._tx_seq = 0
        self._tx_bytes_total = 0

        self._fw_parser = FireWaterStreamParser()
        self._jf_parser = JustFloatStreamParser()
        self._fw_frames: deque[dict[str, Any]] = deque(maxlen=max_parsed_frames)
        self._jf_frames: deque[dict[str, Any]] = deque(maxlen=max_parsed_frames)

    def start_tcp_server(self, tcp_port: int | None = None) -> int:
        """启动或重启供 VOFA+ 连接的本地 TCP Server，返回实际监听端口号。"""
        with self._state_lock:
            target_port = self._tcp_port if tcp_port is None else int(tcp_port)
            if (
                self._tcp_server_sock is not None
                and not self._tcp_stop_event.is_set()
                and (tcp_port is None or target_port == self._tcp_port)
            ):
                return self._tcp_port

            self._stop_tcp_server_locked()
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind((self._tcp_host, target_port))
            srv.listen(8)
            srv.settimeout(0.5)

            actual_port = srv.getsockname()[1]
            self._tcp_port = actual_port
            self._tcp_server_sock = srv
            self._tcp_stop_event.clear()

            accept_thread = threading.Thread(
                target=self._tcp_accept_loop,
                name="vofa-tcp-accept",
                daemon=True,
            )
            self._tcp_accept_thread = accept_thread
            accept_thread.start()
            self._logger.info("TCP server listening on %s:%d", self._tcp_host, actual_port)
            return actual_port

    def _stop_tcp_server_locked(self) -> None:
        self._tcp_stop_event.set()
        srv = self._tcp_server_sock
        self._tcp_server_sock = None
        _safe_close_socket(srv)

        with self._clients_lock:
            clients = list(self._clients.values())
            self._clients.clear()
        for sock in clients:
            _safe_close_socket(sock)

        accept_thread = self._tcp_accept_thread
        self._tcp_accept_thread = None
        if accept_thread is not None and accept_thread.is_alive():
            if threading.current_thread() is not accept_thread:
                accept_thread.join(timeout=1.5)

    def _tcp_accept_loop(self) -> None:
        while not self._tcp_stop_event.is_set():
            srv = self._tcp_server_sock
            if srv is None:
                break
            try:
                client_sock, addr = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break

            client_sock.settimeout(0.5)
            with self._clients_lock:
                client_id = self._next_client_id
                self._next_client_id += 1
                self._clients[client_id] = client_sock

            self._logger.info("VOFA+ TCP client #%d connected from %s", client_id, addr)
            reader = threading.Thread(
                target=self._tcp_client_loop,
                args=(client_id, client_sock),
                name=f"vofa-tcp-client-{client_id}",
                daemon=True,
            )
            reader.start()

    def _tcp_client_loop(self, client_id: int, client_sock: socket.socket) -> None:
        try:
            while not self._tcp_stop_event.is_set():
                try:
                    data = client_sock.recv(4096)
                except socket.timeout:
                    continue
                except OSError:
                    break

                if not data:
                    break

                # 将 VOFA+ 控件主动发送的指令透传到物理串口
                try:
                    self._write_serial_bytes(data, source="vofa")
                except SerialException as exc:
                    self._logger.warning("VOFA->Serial write failed: %s", exc)
        finally:
            self._remove_client(client_id, client_sock)
            self._logger.info("VOFA+ TCP client #%d disconnected", client_id)

    def _remove_client(self, client_id: int, client_sock: socket.socket) -> None:
        with self._clients_lock:
            existing = self._clients.get(client_id)
            if existing is client_sock:
                self._clients.pop(client_id, None)
        _safe_close_socket(client_sock)

    def _broadcast_to_vofa(self, data: bytes) -> None:
        with self._clients_lock:
            items = list(self._clients.items())

        if not items:
            return

        dead: list[tuple[int, socket.socket]] = []
        for client_id, sock in items:
            try:
                sock.sendall(data)
            except OSError:
                dead.append((client_id, sock))

        for client_id, sock in dead:
            self._remove_client(client_id, sock)

    def open_serial(
        self,
        port: str,
        baudrate: int = 115200,
        bytesize: int = 8,
        parity: str = "N",
        stopbits: float = 1,
        tcp_port: int | None = None,
        dtr: bool | None = None,
        rts: bool | None = None,
    ) -> dict[str, Any]:
        """打开物理串口并确保本地 VOFA+ TCP Server 就绪。"""
        resolved_bytesize, resolved_parity, resolved_stopbits = _resolve_serial_params(
            bytesize=bytesize,
            parity=parity,
            stopbits=stopbits,
        )

        # 避免与正在退出的串口读线程死锁：先在锁外或分步停止旧串口
        self.close_serial()
        actual_tcp_port = self.start_tcp_server(tcp_port=tcp_port)

        ser = self._serial_factory(
            port=port,
            baudrate=int(baudrate),
            bytesize=resolved_bytesize,
            parity=resolved_parity,
            stopbits=resolved_stopbits,
            timeout=0.05,
            write_timeout=1.0,
        )
        if dtr is not None:
            ser.dtr = bool(dtr)
        if rts is not None:
            ser.rts = bool(rts)

        with self._state_lock:
            self._serial = ser
            self._port_name = port
            self._baudrate = int(baudrate)
            self._bytesize = int(bytesize)
            self._parity = parity.upper()
            self._stopbits = float(stopbits)
            self._last_error = None
            self._serial_stop_event.clear()

            reader = threading.Thread(
                target=self._serial_reader_loop,
                args=(ser,),
                name=f"serial-rx-{port}",
                daemon=True,
            )
            self._serial_thread = reader
            reader.start()

        self._logger.info(
            "Serial port %s opened at %d baud (VOFA+ TCP on %s:%d)",
            port,
            int(baudrate),
            self._tcp_host,
            actual_tcp_port,
        )
        return self.get_status()

    def close_serial(self) -> dict[str, Any]:
        """关闭物理串口（保留 TCP Server 与已接收缓冲），释放 COM 口占用。"""
        with self._state_lock:
            self._serial_stop_event.set()
            ser = self._serial
            self._serial = None
            thread = self._serial_thread
            self._serial_thread = None

        if ser is not None:
            try:
                ser.close()
            except Exception:
                pass

        if thread is not None and thread.is_alive():
            if threading.current_thread() is not thread:
                thread.join(timeout=1.5)

        with self._state_lock:
            self._port_name = None
            self._baudrate = None
            self._rx_cond.notify_all()
        return self.get_status()

    def _serial_reader_loop(self, ser: Any) -> None:
        while not self._serial_stop_event.is_set():
            try:
                if not getattr(ser, "is_open", True):
                    break
                waiting = int(getattr(ser, "in_waiting", 0) or 0)
                chunk = ser.read(waiting if waiting > 0 else 1)
            except (SerialException, OSError) as exc:
                with self._state_lock:
                    if self._serial is ser:
                        self._last_error = f"Serial read error: {exc}"
                        self._serial = None
                        self._port_name = None
                        self._baudrate = None
                        self._rx_cond.notify_all()
                try:
                    ser.close()
                except Exception:
                    pass
                self._logger.error("Serial read error: %s", exc)
                break

            if not chunk:
                continue

            self._ingest_rx_bytes(chunk)
            self._broadcast_to_vofa(chunk)

    def _ingest_rx_bytes(self, chunk: bytes) -> None:
        now = time.time()
        with self._state_lock:
            self._rx_seq += 1
            seq = self._rx_seq
            self._rx_bytes_total += len(chunk)

            self._rx_chunks.append((seq, now, chunk))
            self._rx_buffered_bytes += len(chunk)
            while self._rx_buffered_bytes > self._max_rx_bytes and len(self._rx_chunks) > 1:
                _, _, dropped = self._rx_chunks.popleft()
                self._rx_buffered_bytes -= len(dropped)

            for frame in self._fw_parser.feed(chunk, now):
                frame["seq"] = seq
                self._fw_frames.append(frame)

            for frame in self._jf_parser.feed(chunk, now):
                frame["seq"] = seq
                self._jf_frames.append(frame)

            self._rx_cond.notify_all()

    def _write_serial_bytes(self, payload: bytes, source: str) -> int:
        if not payload:
            return 0

        with self._tx_lock:
            with self._state_lock:
                ser = self._serial
                if ser is None or not getattr(ser, "is_open", True):
                    raise SerialException("Serial port is not open")
            written = ser.write(payload)
            if hasattr(ser, "flush"):
                ser.flush()

        with self._state_lock:
            self._tx_seq += 1
            self._tx_bytes_total += len(payload)
            self._tx_records.append({
                "seq": self._tx_seq,
                "ts": time.time(),
                "source": source,
                "bytes": len(payload),
                "hex": _format_hex(payload[:64]),
            })
        return int(written) if written is not None else len(payload)

    def read_rx(
        self,
        fmt: str = "text",
        protocol: str = "raw",
        since_seq: int = 0,
        max_bytes: int = 4096,
        max_frames: int = 50,
        wait_ms: int = 0,
        encoding: str = "utf-8",
        clear: bool = False,
    ) -> dict[str, Any]:
        """读取串口接收数据或按 FireWater/JustFloat 解析后的最新帧。"""
        fmt_mode = fmt.lower()
        proto_mode = protocol.lower()
        if fmt_mode not in ("text", "hex", "parsed"):
            raise ValueError(f"Unsupported format: {fmt}")
        if proto_mode not in VALID_PROTOCOLS:
            raise ValueError(f"Unsupported protocol: {protocol}")
        if fmt_mode == "parsed" and proto_mode == "raw":
            raise ValueError("protocol must be 'firewater' or 'justfloat' when format='parsed'")

        deadline = time.monotonic() + (max(0, int(wait_ms)) / 1000.0)
        with self._state_lock:
            while wait_ms > 0 and self._rx_seq <= since_seq:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._rx_cond.wait(timeout=remaining)

            next_seq = self._rx_seq
            serial_open = self._serial is not None
            vofa_clients = self._get_client_count()

            if fmt_mode == "parsed":
                source_frames = self._fw_frames if proto_mode == "firewater" else self._jf_frames
                matched = [f for f in source_frames if f["seq"] > since_seq]
                truncated = len(matched) > max_frames
                if truncated:
                    matched = matched[-max_frames:]
                if clear:
                    self._clear_buffers_locked()
                return {
                    "ok": True,
                    "format": fmt_mode,
                    "protocol": proto_mode,
                    "frames": matched,
                    "frame_count": len(matched),
                    "truncated": truncated,
                    "next_seq": next_seq,
                    "serial_open": serial_open,
                    "vofa_clients": vofa_clients,
                }

            chunks = [data for seq, _, data in self._rx_chunks if seq > since_seq]
            raw_bytes = b"".join(chunks)
            total_matched_bytes = len(raw_bytes)
            truncated = total_matched_bytes > max_bytes
            if truncated:
                raw_bytes = raw_bytes[-max_bytes:]

            if clear:
                self._clear_buffers_locked()

            content = (
                _format_hex(raw_bytes)
                if fmt_mode == "hex"
                else raw_bytes.decode(encoding, errors="replace")
            )
            return {
                "ok": True,
                "format": fmt_mode,
                "protocol": proto_mode,
                "data": content,
                "byte_count": len(raw_bytes),
                "total_matched_bytes": total_matched_bytes,
                "truncated": truncated,
                "next_seq": next_seq,
                "serial_open": serial_open,
                "vofa_clients": vofa_clients,
            }

    def send_tx(
        self,
        data: str,
        fmt: str = "text",
        append_newline: str = "none",
        encoding: str = "utf-8",
        wait_ms: int = 0,
        read_format: str = "text",
        read_protocol: str = "raw",
        echo_to_vofa: bool = False,
    ) -> dict[str, Any]:
        """主动向物理串口发送文本或十六进制字节流，可选等待响应。"""
        payload = encode_payload(
            data=data,
            fmt=fmt,
            append_newline=append_newline,
            encoding=encoding,
        )
        with self._state_lock:
            pre_seq = self._rx_seq

        written = self._write_serial_bytes(payload, source="mcp")
        if echo_to_vofa:
            self._broadcast_to_vofa(payload)

        result: dict[str, Any] = {
            "ok": True,
            "bytes_written": written,
            "sent_hex": _format_hex(payload),
            "pre_seq": pre_seq,
        }
        if wait_ms > 0:
            result["response"] = self.read_rx(
                fmt=read_format,
                protocol=read_protocol,
                since_seq=pre_seq,
                wait_ms=wait_ms,
                encoding=encoding,
            )
        return result

    def clear_buffers(self) -> dict[str, Any]:
        """清空串口接收/发送缓存与协议帧队列。"""
        with self._state_lock:
            self._clear_buffers_locked()
            return {
                "ok": True,
                "rx_seq": self._rx_seq,
            }

    def _clear_buffers_locked(self) -> None:
        self._rx_chunks.clear()
        self._rx_buffered_bytes = 0
        self._tx_records.clear()
        self._fw_parser.reset()
        self._jf_parser.reset()
        self._fw_frames.clear()
        self._jf_frames.clear()

    def _get_client_count(self) -> int:
        with self._clients_lock:
            return len(self._clients)

    def get_status(self) -> dict[str, Any]:
        """返回当前桥接守护进程、物理串口及 VOFA+ TCP 连接状态。"""
        with self._state_lock:
            return {
                "ok": True,
                "pid": os.getpid(),
                "uptime_sec": round(time.time() - self._started_at, 2),
                "serial_open": self._serial is not None,
                "port": self._port_name,
                "baudrate": self._baudrate,
                "bytesize": self._bytesize,
                "parity": self._parity,
                "stopbits": self._stopbits,
                "last_error": self._last_error,
                "tcp_host": self._tcp_host,
                "tcp_port": self._tcp_port,
                "tcp_listening": self._tcp_server_sock is not None,
                "control_port": self._control_port,
                "vofa_clients": self._get_client_count(),
                "rx_seq": self._rx_seq,
                "rx_bytes_total": self._rx_bytes_total,
                "rx_buffered_bytes": self._rx_buffered_bytes,
                "tx_bytes_total": self._tx_bytes_total,
                "firewater_frames_buffered": len(self._fw_frames),
                "justfloat_frames_buffered": len(self._jf_frames),
            }

    def shutdown(self) -> None:
        """停止串口、关闭 TCP Server 并清理全部连接。"""
        self.close_serial()
        with self._state_lock:
            self._stop_tcp_server_locked()


# ============================================================================
# 【第 4 层】本地 HTTP 控制服务与命令行入口区
# ============================================================================


def create_http_server(
    manager: SerialBridgeManager,
    host: str = DEFAULT_CONTROL_HOST,
    port: int = DEFAULT_CONTROL_PORT,
) -> ThreadingHTTPServer:
    """创建本地 HTTP 控制服务，供 MCP Server 与外部脚本调用。"""

    class _ControlHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0:
                return {}
            raw = self.rfile.read(length)
            if not raw.strip():
                return {}
            parsed = json.loads(raw.decode("utf-8"))
            if not isinstance(parsed, dict):
                raise ValueError("JSON body must be an object")
            return parsed

        def do_GET(self) -> None:
            path = urlparse(self.path).path
            if path == "/health":
                self._send_json(200, {"ok": True, "pid": os.getpid()})
                return
            if path == "/status":
                self._send_json(200, manager.get_status())
                return
            if path == "/ports":
                self._send_json(200, {"ok": True, "ports": list_serial_ports()})
                return
            self._send_json(404, {"ok": False, "error": f"Unknown endpoint: {path}"})

        def do_POST(self) -> None:
            path = urlparse(self.path).path
            try:
                body = self._read_json_body()
                if path == "/open":
                    port_name = body.get("port")
                    if not port_name:
                        raise ValueError("Missing required field: port")
                    status = manager.open_serial(
                        port=str(port_name),
                        baudrate=int(body.get("baudrate", 115200)),
                        bytesize=int(body.get("bytesize", 8)),
                        parity=str(body.get("parity", "N")),
                        stopbits=float(body.get("stopbits", 1)),
                        tcp_port=body.get("tcp_port"),
                        dtr=body.get("dtr"),
                        rts=body.get("rts"),
                    )
                    self._send_json(200, status)
                    return

                if path == "/close":
                    self._send_json(200, manager.close_serial())
                    return

                if path == "/read":
                    data = manager.read_rx(
                        fmt=str(body.get("format", "text")),
                        protocol=str(body.get("protocol", "raw")),
                        since_seq=int(body.get("since_seq", 0)),
                        max_bytes=int(body.get("max_bytes", 4096)),
                        max_frames=int(body.get("max_frames", 50)),
                        wait_ms=int(body.get("wait_ms", 0)),
                        encoding=str(body.get("encoding", "utf-8")),
                        clear=bool(body.get("clear", False)),
                    )
                    self._send_json(200, data)
                    return

                if path == "/send":
                    if "data" not in body:
                        raise ValueError("Missing required field: data")
                    res = manager.send_tx(
                        data=str(body["data"]),
                        fmt=str(body.get("format", "text")),
                        append_newline=str(body.get("append_newline", "none")),
                        encoding=str(body.get("encoding", "utf-8")),
                        wait_ms=int(body.get("wait_ms", 0)),
                        read_format=str(body.get("read_format", "text")),
                        read_protocol=str(body.get("read_protocol", "raw")),
                        echo_to_vofa=bool(body.get("echo_to_vofa", False)),
                    )
                    self._send_json(200, res)
                    return

                if path == "/clear":
                    self._send_json(200, manager.clear_buffers())
                    return

                if path == "/shutdown":
                    self._send_json(200, {"ok": True, "stopping": True})
                    threading.Thread(
                        target=lambda: (server.shutdown(), manager.shutdown()),
                        name="bridge-shutdown",
                        daemon=True,
                    ).start()
                    return

                self._send_json(404, {"ok": False, "error": f"Unknown endpoint: {path}"})
            except (ValueError, json.JSONDecodeError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            except SerialException as exc:
                self._send_json(409, {"ok": False, "error": str(exc)})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})

    server = ThreadingHTTPServer((host, int(port)), _ControlHandler)
    server.daemon_threads = True
    return server


def main() -> None:
    """守护进程 CLI 入口，启动 TCP 桥接服务并监听本地 HTTP 控制端口。"""
    parser = argparse.ArgumentParser(description="VOFA+ Serial-to-TCP bridge daemon")
    parser.add_argument(
        "--tcp-port",
        type=int,
        default=int(os.environ.get("VOFA_BRIDGE_TCP_PORT", DEFAULT_TCP_PORT)),
    )
    parser.add_argument(
        "--control-port",
        type=int,
        default=int(os.environ.get("VOFA_BRIDGE_CONTROL_PORT", DEFAULT_CONTROL_PORT)),
    )
    parser.add_argument("--port", type=str, default=None, help="Optional COM port to open immediately")
    parser.add_argument("--baudrate", type=int, default=115200)
    args = parser.parse_args()

    logger = _setup_logger()
    manager = SerialBridgeManager(
        tcp_port=args.tcp_port,
        control_port=args.control_port,
        logger=logger,
    )
    manager.start_tcp_server(args.tcp_port)

    if args.port:
        try:
            manager.open_serial(port=args.port, baudrate=args.baudrate)
        except Exception as exc:
            logger.error("Failed to open initial port %s: %s", args.port, exc)

    server = create_http_server(manager, port=args.control_port)
    logger.info("HTTP control server listening on %s:%d", DEFAULT_CONTROL_HOST, args.control_port)
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        manager.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()

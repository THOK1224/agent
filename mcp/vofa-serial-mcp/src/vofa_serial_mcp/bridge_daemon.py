"""
@file  bridge_daemon.py
@brief VOFA+ 串口 ↔ 本地 TCP Server 高吞吐桥接守护进程、发送队列与快照控制服务。
"""

from __future__ import annotations

import argparse
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
from logging.handlers import RotatingFileHandler
import operator
import os
from pathlib import Path
import re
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
    parse_chunks_with_protocol,
)
from vofa_serial_mcp.session_recorder import DEFAULT_LOGS_ROOT, SessionRecorder
from vofa_serial_mcp.tx_scheduler import TxScheduler

# ============================================================================
# 【第 1 层】常量与默认配置区：端口、缓冲上限、握手过滤及串口参数映射
# ============================================================================

DEFAULT_TCP_HOST = "127.0.0.1"
DEFAULT_TCP_PORT = 9000
DEFAULT_CONTROL_HOST = "127.0.0.1"
DEFAULT_CONTROL_PORT = 9001

DEFAULT_MAX_RX_BYTES = 8 * 1024 * 1024
DEFAULT_MAX_PARSED_FRAMES = 20000
DEFAULT_MAX_TX_RECORDS = 500
MAX_SERIAL_READ_BYTES = 16384
VOFA_CLIENT_QUEUE_MAXLEN = 256
VOFA_HANDSHAKE_WINDOW_SEC = 1.0
VOFA_DEFAULT_HANDSHAKES = (b"plot0", b"plot0\n", b"plot0\r\n")
RECONNECT_INTERVAL_SEC = 1.0

LOG_DIR = DEFAULT_LOGS_ROOT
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

TRIGGER_OPS: dict[str, Callable[[float, float], bool]] = {
    ">": operator.gt,
    ">=": operator.ge,
    "<": operator.lt,
    "<=": operator.le,
    "==": operator.eq,
}


# ============================================================================
# 【第 2 层】内部工具函数区：日志初始化、参数解析、倒序增量切片与 VOFA 异步会话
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


def _collect_chunks_after_seq(
    chunks: deque[tuple[int, float, bytes]],
    since_seq: int,
) -> list[tuple[int, float, bytes]]:
    if since_seq <= 0:
        return list(chunks)
    collected: list[tuple[int, float, bytes]] = []
    for item in reversed(chunks):
        if item[0] <= since_seq:
            break
        collected.append(item)
    collected.reverse()
    return collected


def _collect_frames_after_seq(
    frames: deque[dict[str, Any]],
    since_seq: int,
) -> list[dict[str, Any]]:
    if since_seq <= 0:
        return list(frames)
    collected: list[dict[str, Any]] = []
    for frame in reversed(frames):
        if frame["seq"] <= since_seq:
            break
        collected.append(frame)
    collected.reverse()
    return collected


class _VofaClientSession:
    """
    单个 VOFA+ TCP 客户端的异步发送会话。
    串口 RX 线程仅做非阻塞入队，队列满时丢弃最旧显示帧，避免 UI 卡顿拖慢串口接收。
    """

    def __init__(self, client_id: int, sock: socket.socket, max_queue: int = VOFA_CLIENT_QUEUE_MAXLEN) -> None:
        self.client_id = client_id
        self.sock = sock
        self.connected_at = time.monotonic()
        self.handshake_checked = False
        self._queue: deque[bytes] = deque()
        self._max_queue = max_queue
        self._cond = threading.Condition()
        self._closed = False
        self.dropped_chunks = 0
        self.writer_thread: threading.Thread | None = None

    def enqueue(self, data: bytes) -> bool:
        """非阻塞将待发显示数据放入客户端队列；返回是否发生了丢弃。"""
        dropped = False
        with self._cond:
            if self._closed:
                return False
            if len(self._queue) >= self._max_queue:
                self._queue.popleft()
                self.dropped_chunks += 1
                dropped = True
            self._queue.append(data)
            self._cond.notify()
        return dropped

    def pop_batch(self, timeout: float = 0.5) -> list[bytes]:
        with self._cond:
            if not self._queue and not self._closed:
                self._cond.wait(timeout=timeout)
            if not self._queue:
                return []
            batch = list(self._queue)
            self._queue.clear()
            return batch

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._queue.clear()
            self._cond.notify_all()
        _safe_close_socket(self.sock)


# ============================================================================
# 【第 3 层】桥接核心区：SerialBridgeManager 串口、TCP Server、队列与快照管理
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
    串口 ↔ 本地 TCP Server 高吞吐双向桥接核心管理器。
    - 串口 RX 实时异步广播给 VOFA+ 客户端，同时写入内存环形缓冲与后台磁盘滚动日志；
    - 发送队列、定时任务与 VOFA+ 控件指令经 tx_lock 串行写入同一物理串口；
    - 提供大容量快照截取（lookback/duration/trigger）与激励采集组合实验能力。
    """

    def __init__(
        self,
        tcp_host: str = DEFAULT_TCP_HOST,
        tcp_port: int = DEFAULT_TCP_PORT,
        control_port: int = DEFAULT_CONTROL_PORT,
        serial_factory: Callable[..., Any] | None = None,
        max_rx_bytes: int = DEFAULT_MAX_RX_BYTES,
        max_parsed_frames: int = DEFAULT_MAX_PARSED_FRAMES,
        logs_root: Path | None = None,
        record_to_disk: bool = True,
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

        # 物理串口状态与重连配置
        self._serial: Any = None
        self._serial_config: dict[str, Any] | None = None
        self._port_name: str | None = None
        self._baudrate: int | None = None
        self._bytesize: int = 8
        self._parity: str = "N"
        self._stopbits: float = 1
        self._active_protocol: str = "auto"
        self._auto_reconnect: bool = False
        self._reconnecting: bool = False
        self._ignore_vofa_handshake: bool = True
        self._last_error: str | None = None
        self._serial_stop_event = threading.Event()
        self._serial_thread: threading.Thread | None = None

        # TCP Server 状态（每客户端独立异步发送队列）
        self._tcp_server_sock: socket.socket | None = None
        self._tcp_stop_event = threading.Event()
        self._tcp_accept_thread: threading.Thread | None = None
        self._clients_lock = threading.Lock()
        self._clients: dict[int, _VofaClientSession] = {}
        self._next_client_id = 1
        self._vofa_dropped_chunks = 0
        self._filtered_handshake_count = 0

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

        # 异步录制器与发送调度器
        self._recorder = SessionRecorder(
            logs_root=logs_root,
            enabled=record_to_disk,
            logger=self._logger,
        )
        self._scheduler = TxScheduler(
            write_fn=self._scheduler_write,
            wait_match_fn=self._wait_for_text_match,
            logger=self._logger,
        )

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
            sessions = list(self._clients.values())
            self._clients.clear()
        for session in sessions:
            session.close()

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
                session = _VofaClientSession(client_id, client_sock)
                self._clients[client_id] = session

            self._logger.info("VOFA+ TCP client #%d connected from %s", client_id, addr)
            writer = threading.Thread(
                target=self._tcp_client_writer_loop,
                args=(session,),
                name=f"vofa-tcp-writer-{client_id}",
                daemon=True,
            )
            session.writer_thread = writer
            writer.start()

            reader = threading.Thread(
                target=self._tcp_client_loop,
                args=(session,),
                name=f"vofa-tcp-client-{client_id}",
                daemon=True,
            )
            reader.start()

    def _tcp_client_writer_loop(self, session: _VofaClientSession) -> None:
        while not self._tcp_stop_event.is_set():
            batch = session.pop_batch(timeout=0.5)
            if not batch:
                with self._clients_lock:
                    if session.client_id not in self._clients:
                        break
                continue
            payload = b"".join(batch)
            try:
                session.sock.sendall(payload)
            except OSError:
                self._remove_client(session)
                break

    def _tcp_client_loop(self, session: _VofaClientSession) -> None:
        try:
            while not self._tcp_stop_event.is_set():
                try:
                    data = session.sock.recv(4096)
                except socket.timeout:
                    continue
                except OSError:
                    break

                if not data:
                    break

                # 过滤 VOFA+ TCP 客户端连入首包默认发送的握手字节（如 plot0）
                if not session.handshake_checked:
                    session.handshake_checked = True
                    within_window = (time.monotonic() - session.connected_at) <= VOFA_HANDSHAKE_WINDOW_SEC
                    if (
                        self._ignore_vofa_handshake
                        and within_window
                        and data in VOFA_DEFAULT_HANDSHAKES
                    ):
                        with self._state_lock:
                            self._filtered_handshake_count += 1
                        self._logger.info(
                            "Filtered VOFA+ handshake bytes from client #%d: %r",
                            session.client_id,
                            data,
                        )
                        continue

                try:
                    self._write_serial_bytes(data, source="vofa", flush=False)
                except SerialException as exc:
                    self._logger.warning("VOFA->Serial write failed: %s", exc)
        finally:
            self._remove_client(session)
            self._logger.info("VOFA+ TCP client #%d disconnected", session.client_id)

    def _remove_client(self, session: _VofaClientSession) -> None:
        with self._clients_lock:
            existing = self._clients.get(session.client_id)
            if existing is session:
                self._clients.pop(session.client_id, None)
        session.close()

    def _broadcast_to_vofa(self, data: bytes) -> None:
        with self._clients_lock:
            sessions = list(self._clients.values())
        if not sessions:
            return
        dropped = 0
        for session in sessions:
            if session.enqueue(data):
                dropped += 1
        if dropped:
            with self._state_lock:
                self._vofa_dropped_chunks += dropped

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
        protocol: str = "auto",
        auto_reconnect: bool = False,
        ignore_vofa_handshake: bool = True,
        record_to_disk: bool = True,
    ) -> dict[str, Any]:
        """打开物理串口并确保本地 VOFA+ TCP Server 就绪。"""
        proto_key = str(protocol or "auto").lower()
        if proto_key not in ("auto", *VALID_PROTOCOLS):
            raise ValueError(f"Unsupported protocol: {protocol}")

        resolved_bytesize, resolved_parity, resolved_stopbits = _resolve_serial_params(
            bytesize=bytesize,
            parity=parity,
            stopbits=stopbits,
        )

        self.close_serial()
        actual_tcp_port = self.start_tcp_server(tcp_port=tcp_port)

        config = {
            "port": port,
            "baudrate": int(baudrate),
            "bytesize": resolved_bytesize,
            "parity": resolved_parity,
            "stopbits": resolved_stopbits,
            "dtr": dtr,
            "rts": rts,
        }
        ser = self._open_serial_device(config)

        self._recorder.set_enabled(record_to_disk)

        with self._state_lock:
            self._serial = ser
            self._serial_config = config
            self._port_name = port
            self._baudrate = int(baudrate)
            self._bytesize = int(bytesize)
            self._parity = parity.upper()
            self._stopbits = float(stopbits)
            self._active_protocol = proto_key
            self._auto_reconnect = bool(auto_reconnect)
            self._reconnecting = False
            self._ignore_vofa_handshake = bool(ignore_vofa_handshake)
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
            "Serial port %s opened at %d baud (protocol=%s, auto_reconnect=%s, VOFA+ TCP on %s:%d)",
            port,
            int(baudrate),
            proto_key,
            self._auto_reconnect,
            self._tcp_host,
            actual_tcp_port,
        )
        return self.get_status()

    def _open_serial_device(self, config: dict[str, Any]) -> Any:
        ser = self._serial_factory(
            port=config["port"],
            baudrate=config["baudrate"],
            bytesize=config["bytesize"],
            parity=config["parity"],
            stopbits=config["stopbits"],
            timeout=0.05,
            write_timeout=1.0,
        )
        if config.get("dtr") is not None:
            ser.dtr = bool(config["dtr"])
        if config.get("rts") is not None:
            ser.rts = bool(config["rts"])
        return ser

    def close_serial(self) -> dict[str, Any]:
        """关闭物理串口（保留 TCP Server 与已接收缓冲），释放 COM 口占用。"""
        with self._state_lock:
            self._serial_stop_event.set()
            self._auto_reconnect = False
            self._reconnecting = False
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
            self._serial_config = None
            self._rx_cond.notify_all()
        return self.get_status()

    def _serial_reader_loop(self, initial_ser: Any) -> None:
        ser = initial_ser
        while not self._serial_stop_event.is_set():
            try:
                if ser is None or not getattr(ser, "is_open", True):
                    raise SerialException("Serial port closed unexpectedly")
                waiting = int(getattr(ser, "in_waiting", 0) or 0)
                read_size = min(MAX_SERIAL_READ_BYTES, waiting) if waiting > 0 else 1
                chunk = ser.read(read_size)
            except (SerialException, OSError) as exc:
                self._logger.error("Serial read error: %s", exc)
                try:
                    if ser is not None:
                        ser.close()
                except Exception:
                    pass

                with self._state_lock:
                    if self._serial is ser:
                        self._serial = None
                    self._last_error = f"Serial read error: {exc}"
                    should_reconnect = self._auto_reconnect and (self._serial_config is not None) and (not self._serial_stop_event.is_set())
                    config = dict(self._serial_config) if self._serial_config else None
                    if not should_reconnect:
                        self._port_name = None
                        self._baudrate = None
                        self._reconnecting = False
                        self._rx_cond.notify_all()
                        break
                    self._reconnecting = True
                    self._rx_cond.notify_all()

                ser = self._attempt_reconnect_loop(config)
                if ser is None:
                    break
                continue

            if not chunk:
                continue

            self._ingest_rx_bytes(chunk)
            self._broadcast_to_vofa(chunk)

    def _attempt_reconnect_loop(self, config: dict[str, Any] | None) -> Any:
        if config is None:
            return None
        while not self._serial_stop_event.is_set():
            if self._serial_stop_event.wait(RECONNECT_INTERVAL_SEC):
                return None
            try:
                new_ser = self._open_serial_device(config)
            except Exception as exc:
                with self._state_lock:
                    self._last_error = f"Reconnect failed: {exc}"
                continue

            with self._state_lock:
                if self._serial_stop_event.is_set():
                    try:
                        new_ser.close()
                    except Exception:
                        pass
                    return None
                self._serial = new_ser
                self._port_name = config["port"]
                self._baudrate = config["baudrate"]
                self._reconnecting = False
                self._last_error = None
                self._rx_cond.notify_all()
            self._logger.info("Reconnected to serial port %s", config["port"])
            return new_ser
        return None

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

            proto = self._active_protocol
            if proto in ("auto", "firewater"):
                for frame in self._fw_parser.feed(chunk, now):
                    frame["seq"] = seq
                    self._fw_frames.append(frame)

            if proto in ("auto", "justfloat"):
                for frame in self._jf_parser.feed(chunk, now):
                    frame["seq"] = seq
                    self._jf_frames.append(frame)

            self._rx_cond.notify_all()

        self._recorder.record_rx(seq, now, chunk)

    def _write_serial_bytes(self, payload: bytes, source: str, flush: bool = False) -> dict[str, Any]:
        if not payload:
            with self._state_lock:
                return {"bytes_written": 0, "pre_seq": self._rx_seq, "ts": time.time()}

        with self._tx_lock:
            with self._state_lock:
                ser = self._serial
                if ser is None or not getattr(ser, "is_open", True):
                    raise SerialException("Serial port is not open")
                pre_seq = self._rx_seq
            written = ser.write(payload)
            if flush and hasattr(ser, "flush"):
                ser.flush()

        ts = time.time()
        with self._state_lock:
            self._tx_seq += 1
            tx_seq = self._tx_seq
            self._tx_bytes_total += len(payload)
            self._tx_records.append({
                "seq": tx_seq,
                "ts": ts,
                "source": source,
                "bytes": len(payload),
                "hex": _format_hex(payload[:64]),
            })
        self._recorder.record_tx(tx_seq, ts, source, payload)
        return {
            "bytes_written": int(written) if written is not None else len(payload),
            "pre_seq": pre_seq,
            "tx_seq": tx_seq,
            "ts": ts,
        }

    def _scheduler_write(self, payload: bytes, source: str, echo_to_vofa: bool) -> dict[str, Any]:
        res = self._write_serial_bytes(payload, source=source, flush=False)
        if echo_to_vofa:
            self._broadcast_to_vofa(payload)
        return res

    def _wait_for_text_match(
        self,
        since_seq: int,
        pattern: str,
        regex: bool,
        timeout_ms: int,
        encoding: str,
    ) -> dict[str, Any]:
        compiled = re.compile(pattern) if regex else None
        deadline = time.monotonic() + max(0.01, int(timeout_ms) / 1000.0)
        cursor_seq = since_seq
        rolling = ""

        with self._state_lock:
            while True:
                chunks = _collect_chunks_after_seq(self._rx_chunks, cursor_seq)
                if chunks:
                    cursor_seq = chunks[-1][0]
                    addition = b"".join(c[2] for c in chunks).decode(encoding, errors="replace")
                    rolling = (rolling + addition)[-8192:]
                    matched = bool(compiled.search(rolling)) if compiled is not None else (pattern in rolling)
                    if matched:
                        return {
                            "matched": True,
                            "excerpt": rolling[-256:],
                            "next_seq": cursor_seq,
                        }

                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return {
                        "matched": False,
                        "excerpt": rolling[-256:],
                        "next_seq": cursor_seq,
                    }
                self._rx_cond.wait(timeout=remaining)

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
                if self._active_protocol in ("auto", proto_mode):
                    source_frames = self._fw_frames if proto_mode == "firewater" else self._jf_frames
                    matched = _collect_frames_after_seq(source_frames, since_seq)
                else:
                    # 按需解析当前未被实时解析器缓存的协议
                    chunks = _collect_chunks_after_seq(self._rx_chunks, since_seq)
                    matched = parse_chunks_with_protocol(chunks, proto_mode)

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

            chunks = _collect_chunks_after_seq(self._rx_chunks, since_seq)
            raw_bytes = b"".join(data for _, _, data in chunks)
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
        write_res = self._write_serial_bytes(payload, source="mcp", flush=False)
        pre_seq = int(write_res["pre_seq"])
        if echo_to_vofa:
            self._broadcast_to_vofa(payload)

        result: dict[str, Any] = {
            "ok": True,
            "bytes_written": write_res["bytes_written"],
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

    def _resolve_snapshot_protocol(self, protocol: str | None) -> str:
        if protocol and protocol.lower() != "auto":
            proto = protocol.lower()
            if proto not in VALID_PROTOCOLS:
                raise ValueError(f"Unsupported protocol: {protocol}")
            return proto
        with self._state_lock:
            if self._active_protocol in VALID_PROTOCOLS:
                return self._active_protocol
            if self._fw_frames:
                return "firewater"
            if self._jf_frames:
                return "justfloat"
        return "raw"

    def capture_snapshot(
        self,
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
        从后台流式录制日志与内存缓冲中截取大容量快照并导出文件，返回路径与统计摘要。
        支持 mode="lookback"（回溯历史）、"duration"（窗口录制）、"trigger"（触发截取）。
        """
        cap_mode = str(mode or "lookback").lower()
        if cap_mode not in ("lookback", "duration", "trigger"):
            raise ValueError(f"Unsupported capture mode: {mode}")

        resolved_proto = self._resolve_snapshot_protocol(protocol)
        extra: dict[str, Any] = {"mode": cap_mode}

        if cap_mode == "lookback":
            if since_seq is None and until_seq is None and start_ts is None and end_ts is None:
                now = time.time()
                end_ts = now
                start_ts = now - max(0.05, float(last_seconds))
        elif cap_mode == "duration":
            win_start = time.time()
            with self._state_lock:
                start_seq_cap = self._rx_seq + 1
            time.sleep(max(0.01, int(duration_ms) / 1000.0))
            win_end = time.time()
            start_ts = win_start
            end_ts = win_end
            since_seq = start_seq_cap
            until_seq = None
        else:
            trigger_res = self._wait_for_trigger(
                trigger_type=trigger_type,
                protocol=resolved_proto,
                pattern=trigger_pattern,
                regex=trigger_regex,
                channel=trigger_channel,
                op_name=trigger_op,
                threshold=trigger_threshold,
                timeout_ms=timeout_ms,
                encoding=encoding,
            )
            extra.update(trigger_res)
            if trigger_res["triggered"]:
                trig_ts = float(trigger_res["trigger_ts"])
                if post_ms > 0:
                    time.sleep(int(post_ms) / 1000.0)
                start_ts = trig_ts - (max(0, int(pre_ms)) / 1000.0)
                end_ts = trig_ts + (max(0, int(post_ms)) / 1000.0)
            else:
                end_ts = time.time()
                start_ts = end_ts - (max(100, int(timeout_ms)) / 1000.0)

        with self._state_lock:
            memory_chunks = list(self._rx_chunks)

        chunks = self._recorder.load_rx_window(
            memory_chunks=memory_chunks,
            since_seq=since_seq,
            until_seq=until_seq,
            start_ts=start_ts,
            end_ts=end_ts,
        )
        tx_events = self._recorder.load_tx_window(start_ts=start_ts, end_ts=end_ts)
        snapshot = self._recorder.export_snapshot(
            chunks=chunks,
            tx_events=tx_events,
            protocol=resolved_proto,
            export_format=export_format,
            tag=tag or cap_mode,
            encoding=encoding,
            max_sample_points=max_sample_points,
            include_inline_data=include_inline_data,
        )
        snapshot.update(extra)
        return snapshot

    def _wait_for_trigger(
        self,
        trigger_type: str | None,
        protocol: str,
        pattern: str | None,
        regex: bool,
        channel: int,
        op_name: str,
        threshold: float,
        timeout_ms: int,
        encoding: str,
    ) -> dict[str, Any]:
        ttype = (trigger_type or ("text" if pattern else "channel")).lower()
        deadline = time.monotonic() + max(0.05, int(timeout_ms) / 1000.0)

        if ttype == "text":
            if not pattern:
                raise ValueError("trigger_pattern is required when trigger_type='text'")
            compiled = re.compile(pattern) if regex else None
            with self._state_lock:
                cursor_seq = self._rx_seq
                rolling = ""
                while True:
                    chunks = _collect_chunks_after_seq(self._rx_chunks, cursor_seq)
                    if chunks:
                        for seq, ts, data in chunks:
                            cursor_seq = seq
                            rolling = (rolling + data.decode(encoding, errors="replace"))[-8192:]
                            hit = bool(compiled.search(rolling)) if compiled else (pattern in rolling)
                            if hit:
                                return {
                                    "triggered": True,
                                    "trigger_type": "text",
                                    "trigger_seq": seq,
                                    "trigger_ts": ts,
                                    "trigger_detail": rolling[-200:],
                                }
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return {"triggered": False, "trigger_type": "text"}
                    self._rx_cond.wait(timeout=remaining)

        if ttype == "channel":
            cmp_fn = TRIGGER_OPS.get(op_name)
            if cmp_fn is None:
                raise ValueError(f"Unsupported trigger_op: {op_name}")
            if protocol not in ("firewater", "justfloat"):
                raise ValueError("protocol must be 'firewater' or 'justfloat' for channel trigger")

            ch_idx = int(channel)
            thr = float(threshold)
            with self._state_lock:
                cursor_seq = self._rx_seq
                while True:
                    if self._active_protocol in ("auto", protocol):
                        source_frames = self._fw_frames if protocol == "firewater" else self._jf_frames
                        new_frames = _collect_frames_after_seq(source_frames, cursor_seq)
                        if new_frames:
                            cursor_seq = int(new_frames[-1]["seq"])
                    else:
                        chunks = _collect_chunks_after_seq(self._rx_chunks, cursor_seq)
                        if chunks:
                            cursor_seq = chunks[-1][0]
                        new_frames = parse_chunks_with_protocol(chunks, protocol)

                    for frame in new_frames:
                        chs = frame.get("channels", [])
                        if ch_idx < len(chs) and cmp_fn(float(chs[ch_idx]), thr):
                            return {
                                "triggered": True,
                                "trigger_type": "channel",
                                "trigger_seq": frame.get("seq"),
                                "trigger_ts": frame.get("ts"),
                                "trigger_channel": ch_idx,
                                "trigger_value": float(chs[ch_idx]),
                            }

                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return {"triggered": False, "trigger_type": "channel"}
                    self._rx_cond.wait(timeout=remaining)

        raise ValueError(f"Unsupported trigger_type: {trigger_type}")

    def run_tx_and_capture(
        self,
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
        """组合闭环：先标记起始时间 -> 批量发送指令序列 -> 持续采集 -> 导出对齐快照。"""
        start_ts = time.time() - (max(0, int(pre_ms)) / 1000.0)
        tx_result = self._scheduler.enqueue_batch(
            items=items,
            wait_completion=True,
            timeout_ms=tx_timeout_ms,
            name=tag,
        )
        if post_capture_ms > 0:
            time.sleep(int(post_capture_ms) / 1000.0)
        end_ts = time.time()

        snapshot = self.capture_snapshot(
            mode="lookback",
            protocol=protocol,
            export_format=export_format,
            start_ts=start_ts,
            end_ts=end_ts,
            max_sample_points=max_sample_points,
            tag=tag,
            encoding=encoding,
            include_inline_data=include_inline_data,
        )
        return {
            "ok": bool(tx_result.get("ok")) and bool(snapshot.get("ok")),
            "tx_result": tx_result,
            "snapshot": snapshot,
        }

    def enqueue_tx_batch(
        self,
        items: list[dict[str, Any]],
        wait_completion: bool = True,
        timeout_ms: int = 30000,
        name: str | None = None,
    ) -> dict[str, Any]:
        """向后台发送队列提交一批指令。"""
        return self._scheduler.enqueue_batch(
            items=items,
            wait_completion=wait_completion,
            timeout_ms=timeout_ms,
            name=name,
        )

    def start_periodic_tx(
        self,
        items: list[dict[str, Any]],
        interval_ms: int,
        mode: str = "cycle",
        max_count: int | None = None,
        duration_ms: int | None = None,
        name: str | None = None,
    ) -> dict[str, Any]:
        """启动后台定时周期或单次扫频发送任务。"""
        return self._scheduler.start_periodic(
            items=items,
            interval_ms=interval_ms,
            mode=mode,
            max_count=max_count,
            duration_ms=duration_ms,
            name=name,
        )

    def control_periodic_tx(self, job_id: str, action: str) -> dict[str, Any]:
        """暂停、恢复或停止指定定时发送任务。"""
        return self._scheduler.control_periodic(job_id=job_id, action=action)

    def abort_tx_all(self, emergency_item: dict[str, Any] | None = None) -> dict[str, Any]:
        """急停所有待发与定时任务，可选立即下发一条急停指令。"""
        return self._scheduler.abort_all(emergency_item=emergency_item)

    def get_tx_status(self) -> dict[str, Any]:
        """查询当前发送队列与定时任务状态。"""
        return self._scheduler.get_status()

    def clear_buffers(self) -> dict[str, Any]:
        """清空串口接收/发送内存缓存与协议帧队列。"""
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
        """返回当前桥接守护进程、串口、VOFA+ 客户端、录制器及发送队列状态。"""
        tx_status = self._scheduler.get_status()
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
                "active_protocol": self._active_protocol,
                "auto_reconnect": self._auto_reconnect,
                "reconnecting": self._reconnecting,
                "ignore_vofa_handshake": self._ignore_vofa_handshake,
                "filtered_handshake_count": self._filtered_handshake_count,
                "last_error": self._last_error,
                "tcp_host": self._tcp_host,
                "tcp_port": self._tcp_port,
                "tcp_listening": self._tcp_server_sock is not None,
                "control_port": self._control_port,
                "vofa_clients": self._get_client_count(),
                "vofa_dropped_chunks": self._vofa_dropped_chunks,
                "rx_seq": self._rx_seq,
                "rx_bytes_total": self._rx_bytes_total,
                "rx_buffered_bytes": self._rx_buffered_bytes,
                "tx_bytes_total": self._tx_bytes_total,
                "firewater_frames_buffered": len(self._fw_frames),
                "justfloat_frames_buffered": len(self._jf_frames),
                "recorder": self._recorder.get_status(),
                "tx_queue": {
                    "active_batch": tx_status["active_batch"],
                    "queued_batch_count": tx_status["queued_batch_count"],
                    "active_periodic_count": tx_status["active_periodic_count"],
                },
            }

    def shutdown(self) -> None:
        """停止发送队列、串口、TCP Server 与异步录制器。"""
        self._scheduler.shutdown()
        self.close_serial()
        with self._state_lock:
            self._stop_tcp_server_locked()
        self._recorder.shutdown()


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
            if path == "/tx/status":
                self._send_json(200, manager.get_tx_status())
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
                        protocol=str(body.get("protocol", "auto")),
                        auto_reconnect=bool(body.get("auto_reconnect", False)),
                        ignore_vofa_handshake=bool(body.get("ignore_vofa_handshake", True)),
                        record_to_disk=bool(body.get("record_to_disk", True)),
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

                if path == "/tx/batch":
                    res = manager.enqueue_tx_batch(
                        items=body.get("items", []),
                        wait_completion=bool(body.get("wait_completion", True)),
                        timeout_ms=int(body.get("timeout_ms", 30000)),
                        name=body.get("name"),
                    )
                    self._send_json(200, res)
                    return

                if path == "/tx/periodic/start":
                    if "interval_ms" not in body:
                        raise ValueError("Missing required field: interval_ms")
                    res = manager.start_periodic_tx(
                        items=body.get("items", []),
                        interval_ms=int(body["interval_ms"]),
                        mode=str(body.get("mode", "cycle")),
                        max_count=body.get("max_count"),
                        duration_ms=body.get("duration_ms"),
                        name=body.get("name"),
                    )
                    self._send_json(200, res)
                    return

                if path == "/tx/periodic/control":
                    if not body.get("job_id") or not body.get("action"):
                        raise ValueError("Missing required fields: job_id, action")
                    res = manager.control_periodic_tx(
                        job_id=str(body["job_id"]),
                        action=str(body["action"]),
                    )
                    self._send_json(200, res)
                    return

                if path == "/tx/abort":
                    res = manager.abort_tx_all(emergency_item=body.get("emergency_item"))
                    self._send_json(200, res)
                    return

                if path == "/snapshot/capture":
                    res = manager.capture_snapshot(
                        mode=str(body.get("mode", "lookback")),
                        protocol=body.get("protocol"),
                        export_format=str(body.get("export_format", "auto")),
                        last_seconds=float(body.get("last_seconds", 5.0)),
                        start_ts=body.get("start_ts"),
                        end_ts=body.get("end_ts"),
                        since_seq=body.get("since_seq"),
                        until_seq=body.get("until_seq"),
                        duration_ms=int(body.get("duration_ms", 3000)),
                        trigger_type=body.get("trigger_type"),
                        trigger_pattern=body.get("trigger_pattern"),
                        trigger_regex=bool(body.get("trigger_regex", False)),
                        trigger_channel=int(body.get("trigger_channel", 0)),
                        trigger_op=str(body.get("trigger_op", ">")),
                        trigger_threshold=float(body.get("trigger_threshold", 0.0)),
                        pre_ms=int(body.get("pre_ms", 1000)),
                        post_ms=int(body.get("post_ms", 2000)),
                        timeout_ms=int(body.get("timeout_ms", 10000)),
                        max_sample_points=int(body.get("max_sample_points", 20)),
                        tag=str(body.get("tag", "")),
                        encoding=str(body.get("encoding", "utf-8")),
                        include_inline_data=bool(body.get("include_inline_data", False)),
                    )
                    self._send_json(200, res)
                    return

                if path == "/experiment/run":
                    res = manager.run_tx_and_capture(
                        items=body.get("items", []),
                        protocol=body.get("protocol"),
                        export_format=str(body.get("export_format", "auto")),
                        pre_ms=int(body.get("pre_ms", 200)),
                        post_capture_ms=int(body.get("post_capture_ms", 1000)),
                        tx_timeout_ms=int(body.get("tx_timeout_ms", 30000)),
                        max_sample_points=int(body.get("max_sample_points", 20)),
                        tag=str(body.get("tag", "experiment")),
                        encoding=str(body.get("encoding", "utf-8")),
                        include_inline_data=bool(body.get("include_inline_data", False)),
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
    parser.add_argument("--protocol", type=str, default="auto")
    parser.add_argument("--auto-reconnect", action="store_true")
    parser.add_argument("--no-record", action="store_true")
    args = parser.parse_args()

    logger = _setup_logger()
    manager = SerialBridgeManager(
        tcp_port=args.tcp_port,
        control_port=args.control_port,
        record_to_disk=(not args.no_record),
        logger=logger,
    )
    manager.start_tcp_server(args.tcp_port)

    if args.port:
        try:
            manager.open_serial(
                port=args.port,
                baudrate=args.baudrate,
                protocol=args.protocol,
                auto_reconnect=args.auto_reconnect,
                record_to_disk=(not args.no_record),
            )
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

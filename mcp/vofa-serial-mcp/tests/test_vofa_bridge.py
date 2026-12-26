"""
@file  test_vofa_bridge.py
@brief 协议解析、桥接核心、HTTP 控制服务、MCP 工具及真实 stdio 握手自动化测试。
"""

from __future__ import annotations

from collections import deque
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import sys
import threading
import time
from typing import Any

import pytest

from vofa_serial_mcp import mcp_server
from vofa_serial_mcp.bridge_daemon import SerialBridgeManager, create_http_server
from vofa_serial_mcp.protocol_parser import (
    FireWaterStreamParser,
    JustFloatStreamParser,
    encode_payload,
    pack_firewater,
    pack_justfloat,
)


class FakeSerial:
    """内存伪串口，用于无硬件环境下测试读写并发与断开行为。"""

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        self.port = kwargs.get("port", "COM_FAKE")
        self.baudrate = kwargs.get("baudrate", 115200)
        self.timeout = float(kwargs.get("timeout", 0.05))
        self.is_open = True
        self.dtr = False
        self.rts = False

        self._rx_queue: queue.Queue[bytes] = queue.Queue()
        self._rx_pending = bytearray()
        self.tx_history: deque[bytes] = deque()
        self.tx_event = threading.Event()
        self.on_write = None

    @property
    def in_waiting(self) -> int:
        self._drain_queue_nonblocking()
        return len(self._rx_pending)

    def _drain_queue_nonblocking(self) -> None:
        while True:
            try:
                self._rx_pending.extend(self._rx_queue.get_nowait())
            except queue.Empty:
                break

    def push_rx(self, data: bytes) -> None:
        """模拟下位机向串口发送数据。"""
        self._rx_queue.put(data)

    def read(self, size: int = 1) -> bytes:
        if not self.is_open:
            raise OSError("Port closed")
        self._drain_queue_nonblocking()
        if not self._rx_pending:
            try:
                first = self._rx_queue.get(timeout=self.timeout)
                self._rx_pending.extend(first)
                self._drain_queue_nonblocking()
            except queue.Empty:
                return b""

        n = max(1, int(size))
        out = bytes(self._rx_pending[:n])
        del self._rx_pending[:n]
        return out

    def write(self, data: bytes) -> int:
        if not self.is_open:
            raise OSError("Port closed")
        payload = bytes(data)
        self.tx_history.append(payload)
        self.tx_event.set()
        if self.on_write is not None:
            self.on_write(self, payload)
        return len(payload)

    def flush(self) -> None:
        return

    def close(self) -> None:
        self.is_open = False


def _get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _recv_exact(sock: socket.socket, size: int, timeout: float = 2.0) -> bytes:
    sock.settimeout(timeout)
    buf = bytearray()
    deadline = time.monotonic() + timeout
    while len(buf) < size:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        sock.settimeout(remaining)
        chunk = sock.recv(size - len(buf))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


def test_firewater_parser_fragmented_and_mixed_logs() -> None:
    parser = FireWaterStreamParser()
    assert parser.feed(b"boot ok\r\n", 1.0) == []
    assert parser.feed(b"pid:1.5,", 2.0) == []
    frames = parser.feed(b"-2.25,3.0\r\n10,20\n", 3.0)
    assert len(frames) == 2
    assert frames[0]["prefix"] == "pid"
    assert frames[0]["channels"] == pytest.approx([1.5, -2.25, 3.0])
    assert frames[1]["prefix"] is None
    assert frames[1]["channels"] == pytest.approx([10.0, 20.0])


def test_justfloat_parser_fragmented_and_resync() -> None:
    parser = JustFloatStreamParser()
    valid1 = pack_justfloat([1.25, -4.5])
    valid2 = pack_justfloat([3.5])
    # 前置 3 字节未对齐残片 + 帧尾（非 4 倍数长度会被自动丢弃并同步下一帧）
    dirty = b"\x01\x02\x03" + b"\x00\x00\x80\x7f"
    stream = dirty + valid1 + valid2

    out: list[dict[str, Any]] = []
    # 按 3 字节分片喂入，验证跨块帧尾边界
    for i in range(0, len(stream), 3):
        out.extend(parser.feed(stream[i : i + 3], 10.0 + i))

    assert len(out) == 2
    assert out[0]["channels"] == pytest.approx([1.25, -4.5])
    assert out[1]["channels"] == pytest.approx([3.5])


def test_encode_payload_text_and_hex() -> None:
    assert encode_payload("AT", fmt="text", append_newline="crlf") == b"AT\r\n"
    assert encode_payload("AT", fmt="text", append_newline="lf") == b"AT\n"
    assert encode_payload("AA 55 01 0F", fmt="hex") == b"\xaa\x55\x01\x0f"
    assert encode_payload("0xaa,0x0b", fmt="hex") == b"\xaa\x0b"
    assert encode_payload("aa5501", fmt="hex") == b"\xaa\x55\x01"
    with pytest.raises(ValueError):
        encode_payload("abc", fmt="hex")


def test_bridge_manager_bidirectional_vofa_and_mcp() -> None:
    fake_holder: dict[str, FakeSerial] = {}

    def _factory(**kwargs: Any) -> FakeSerial:
        dev = FakeSerial(**kwargs)
        fake_holder["ser"] = dev
        return dev

    manager = SerialBridgeManager(tcp_port=0, control_port=0, serial_factory=_factory)
    try:
        status = manager.open_serial("COM_TEST", baudrate=115200)
        assert status["serial_open"] is True
        tcp_port = status["tcp_port"]
        ser = fake_holder["ser"]

        # 模拟 VOFA+ 通过 TCP Client 接入，并等待桥接端 accept 完成注册
        vofa_sock = socket.create_connection(("127.0.0.1", tcp_port), timeout=2.0)
        try:
            deadline = time.monotonic() + 2.0
            while manager.get_status()["vofa_clients"] < 1 and time.monotonic() < deadline:
                time.sleep(0.02)
            assert manager.get_status()["vofa_clients"] == 1

            # 1. 下位机串口发出 FireWater 数据 -> VOFA+ TCP 与 MCP 均应收到
            payload = pack_firewater([12.5, 25.0], prefix="ch")
            ser.push_rx(payload)
            received_by_vofa = _recv_exact(vofa_sock, len(payload), timeout=2.0)
            assert received_by_vofa == payload

            res_text = manager.read_rx(fmt="text", since_seq=0, wait_ms=500)
            assert "ch:12.5,25.0" in res_text["data"]
            seq1 = res_text["next_seq"]

            res_parsed = manager.read_rx(fmt="parsed", protocol="firewater", since_seq=0)
            assert res_parsed["frame_count"] == 1
            assert res_parsed["frames"][0]["channels"] == pytest.approx([12.5, 25.0])

            # 2. VOFA+ 控件发送指令 -> 透传写入物理串口
            vofa_cmd = b"SET_PID=1.2\n"
            vofa_sock.sendall(vofa_cmd)
            assert ser.tx_event.wait(timeout=2.0)
            assert ser.tx_history[-1] == vofa_cmd
        finally:
            vofa_sock.close()

        # 3. 验证 VOFA+ 断开后重连，串口依然保持打开并正常收发
        def _echo_back(dev: FakeSerial, sent: bytes) -> None:
            if sent == b"PING\r\n":
                dev.push_rx(b"PONG\r\n")

        ser.on_write = _echo_back
        send_res = manager.send_tx(
            "PING",
            fmt="text",
            append_newline="crlf",
            wait_ms=1000,
        )
        assert send_res["bytes_written"] == 6
        assert "PONG" in send_res["response"]["data"]

        # 增量读取不返回旧数据
        delta = manager.read_rx(fmt="text", since_seq=send_res["response"]["next_seq"])
        assert delta["byte_count"] == 0
        assert delta["next_seq"] >= seq1
    finally:
        manager.shutdown()


def test_http_control_and_mcp_tools_bypass_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    fake_holder: dict[str, FakeSerial] = {}

    def _factory(**kwargs: Any) -> FakeSerial:
        dev = FakeSerial(**kwargs)
        def _auto_reply(d: FakeSerial, sent: bytes) -> None:
            if sent == b"\xaa\x55":
                d.push_rx(pack_justfloat([3.25, -1.5]))
        dev.on_write = _auto_reply
        fake_holder["ser"] = dev
        return dev

    control_port = _get_free_port()
    manager = SerialBridgeManager(tcp_port=0, control_port=control_port, serial_factory=_factory)
    tcp_port = manager.start_tcp_server(0)
    server = create_http_server(manager, port=control_port)
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    # 故意设置无效代理，验证 _NO_PROXY_OPENER 仍可直连 127.0.0.1
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("VOFA_BRIDGE_CONTROL_PORT", str(control_port))
    monkeypatch.setenv("VOFA_BRIDGE_TCP_PORT", str(tcp_port))

    try:
        status = mcp_server.get_bridge_status()
        assert status["ok"] is True
        assert status["serial_open"] is False

        opened = mcp_server.open_serial(port="COM99", baudrate=921600)
        assert opened["serial_open"] is True
        assert opened["port"] == "COM99"

        tx_res = mcp_server.send_serial(
            data="AA 55",
            format="hex",
            wait_ms=1000,
            read_format="parsed",
            read_protocol="justfloat",
        )
        assert tx_res["bytes_written"] == 2
        assert tx_res["response"]["frame_count"] == 1
        assert tx_res["response"]["frames"][0]["channels"] == pytest.approx([3.25, -1.5])

        cleared = mcp_server.clear_buffer()
        assert cleared["ok"] is True
        after_clear = mcp_server.read_serial(format="text")
        assert after_clear["byte_count"] == 0

        closed = mcp_server.close_serial()
        assert closed["serial_open"] is False
    finally:
        server.shutdown()
        server.server_close()
        manager.shutdown()


def test_mcp_stdio_handshake_lists_all_tools() -> None:
    project_root = Path(__file__).resolve().parents[1]
    env = os.environ.copy()
    env["VOFA_BRIDGE_CONTROL_PORT"] = str(_get_free_port())
    env["VOFA_BRIDGE_TCP_PORT"] = str(_get_free_port())

    proc = subprocess.Popen(
        [sys.executable, "-m", "vofa_serial_mcp.mcp_server"],
        cwd=str(project_root),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        text=True,
        encoding="utf-8",
    )
    assert proc.stdin is not None
    assert proc.stdout is not None

    try:
        init_req = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "pytest", "version": "1.0"},
            },
        }
        proc.stdin.write(json.dumps(init_req) + "\n")
        proc.stdin.flush()

        init_line = proc.stdout.readline()
        init_resp = json.loads(init_line)
        assert init_resp["id"] == 1
        assert "result" in init_resp

        proc.stdin.write(
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n"
        )
        proc.stdin.write(
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}) + "\n"
        )
        proc.stdin.flush()

        tools_line = proc.stdout.readline()
        tools_resp = json.loads(tools_line)
        assert tools_resp["id"] == 2
        tool_names = {tool["name"] for tool in tools_resp["result"]["tools"]}
        expected = {
            "list_serial_ports",
            "get_bridge_status",
            "open_serial",
            "close_serial",
            "read_serial",
            "send_serial",
            "clear_buffer",
            "stop_bridge",
        }
        assert expected.issubset(tool_names)
    finally:
        proc.stdin.close()
        proc.terminate()
        proc.wait(timeout=5)


def test_detached_daemon_autospawn_and_stop(monkeypatch: pytest.MonkeyPatch) -> None:
    control_port = _get_free_port()
    tcp_port = _get_free_port()
    monkeypatch.setenv("VOFA_BRIDGE_CONTROL_PORT", str(control_port))
    monkeypatch.setenv("VOFA_BRIDGE_TCP_PORT", str(tcp_port))

    try:
        status = mcp_server.get_bridge_status()
        assert status["ok"] is True
        assert status["tcp_port"] == tcp_port
        assert status["control_port"] == control_port
        assert status["tcp_listening"] is True

        ports_res = mcp_server.list_serial_ports()
        assert ports_res["ok"] is True
        assert isinstance(ports_res["ports"], list)
    finally:
        stop_res = mcp_server.stop_bridge()
        assert stop_res["ok"] is True

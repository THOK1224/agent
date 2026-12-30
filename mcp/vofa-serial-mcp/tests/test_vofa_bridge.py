"""
@file  test_vofa_bridge.py
@brief 协议解析、桥接核心、异步 VOFA 会话、发送队列、快照录制、重连及 MCP 13 工具端到端测试。
"""

from __future__ import annotations

from collections import deque
import csv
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
from serial import SerialException

from vofa_serial_mcp import mcp_server
from vofa_serial_mcp.bridge_daemon import SerialBridgeManager, create_http_server
from vofa_serial_mcp.protocol_parser import (
    FireWaterStreamParser,
    JustFloatStreamParser,
    compute_channel_stats,
    encode_payload,
    pack_firewater,
    pack_justfloat,
)

EXPECTED_TOOLS = {
    "list_serial_ports",
    "get_bridge_status",
    "open_serial",
    "close_serial",
    "read_serial",
    "send_serial",
    "enqueue_tx_batch",
    "start_periodic_tx",
    "manage_tx_queue",
    "capture_snapshot",
    "run_tx_and_capture",
    "clear_buffer",
    "stop_bridge",
}


class FakeSerial:
    """内存伪串口，用于无硬件环境下测试高吞吐读写、故障断开与自动重连。"""

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        self.port = kwargs.get("port", "COM_FAKE")
        self.baudrate = kwargs.get("baudrate", 115200)
        self.timeout = float(kwargs.get("timeout", 0.05))
        self.is_open = True
        self.dtr = False
        self.rts = False

        self._rx_queue: queue.Queue[bytes | Exception] = queue.Queue()
        self._rx_pending = bytearray()
        self.tx_history: deque[bytes] = deque()
        self.tx_event = threading.Event()
        self.on_write = None

    @property
    def in_waiting(self) -> int:
        self._drain_bytes_only()
        return len(self._rx_pending)

    def _drain_bytes_only(self) -> None:
        while True:
            try:
                item = self._rx_queue.queue[0]
            except IndexError:
                break
            if isinstance(item, Exception):
                break
            self._rx_pending.extend(self._rx_queue.get_nowait())  # type: ignore[arg-type]

    def push_rx(self, data: bytes) -> None:
        self._rx_queue.put(data)

    def push_error(self, exc: Exception) -> None:
        self._rx_queue.put(exc)

    def read(self, size: int = 1) -> bytes:
        if not self.is_open:
            raise OSError("Port closed")
        self._drain_bytes_only()
        if not self._rx_pending:
            try:
                first = self._rx_queue.get(timeout=self.timeout)
            except queue.Empty:
                return b""
            if isinstance(first, Exception):
                raise first
            self._rx_pending.extend(first)
            self._drain_bytes_only()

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


def _wait_for_vofa_clients(manager: SerialBridgeManager, expected: int = 1, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while manager.get_status()["vofa_clients"] < expected and time.monotonic() < deadline:
        time.sleep(0.02)
    assert manager.get_status()["vofa_clients"] >= expected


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
    dirty = b"\x01\x02\x03" + b"\x00\x00\x80\x7f"
    stream = dirty + valid1 + valid2

    out: list[dict[str, Any]] = []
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


def test_compute_channel_stats_and_sampling() -> None:
    frames = [{"seq": i, "ts": 100.0 + i * 0.01, "channels": [float(i), float(-i)]} for i in range(100)]
    stats = compute_channel_stats(frames, max_sample_points=10)
    assert stats["frame_count"] == 100
    assert stats["channel_count"] == 2
    assert stats["estimated_hz"] == pytest.approx(100.0, rel=0.05)
    assert stats["channels"][0]["min"] == pytest.approx(0.0)
    assert stats["channels"][0]["max"] == pytest.approx(99.0)
    assert stats["channels"][0]["mean"] == pytest.approx(49.5)
    assert len(stats["sampled_frames"]) == 10
    assert stats["sampled_frames"][0]["seq"] == 0
    assert stats["sampled_frames"][-1]["seq"] == 99


def test_bridge_manager_bidirectional_and_handshake_filter(tmp_path: Path) -> None:
    fake_holder: dict[str, FakeSerial] = {}

    def _factory(**kwargs: Any) -> FakeSerial:
        dev = FakeSerial(**kwargs)
        fake_holder["ser"] = dev
        return dev

    manager = SerialBridgeManager(
        tcp_port=0,
        control_port=0,
        serial_factory=_factory,
        logs_root=tmp_path,
    )
    try:
        status = manager.open_serial("COM_TEST", baudrate=115200, ignore_vofa_handshake=True)
        assert status["serial_open"] is True
        tcp_port = status["tcp_port"]
        ser = fake_holder["ser"]

        vofa_sock = socket.create_connection(("127.0.0.1", tcp_port), timeout=2.0)
        try:
            _wait_for_vofa_clients(manager, expected=1)

            # 1. 首包 plot0 应被过滤，不写入物理串口
            vofa_sock.sendall(b"plot0")
            time.sleep(0.15)
            assert len(ser.tx_history) == 0
            assert manager.get_status()["filtered_handshake_count"] == 1

            # 2. 下位机串口发出 FireWater 数据 -> VOFA+ 与 MCP 均收到
            payload = pack_firewater([12.5, 25.0], prefix="ch")
            ser.push_rx(payload)
            received_by_vofa = _recv_exact(vofa_sock, len(payload), timeout=2.0)
            assert received_by_vofa == payload

            res_text = manager.read_rx(fmt="text", since_seq=0, wait_ms=500)
            assert "ch:12.5,25.0" in res_text["data"]

            res_parsed = manager.read_rx(fmt="parsed", protocol="firewater", since_seq=0)
            assert res_parsed["frame_count"] == 1
            assert res_parsed["frames"][0]["channels"] == pytest.approx([12.5, 25.0])

            # 3. 后续 VOFA+ 控件指令正常透传写入串口
            vofa_cmd = b"SET_PID=1.2\n"
            vofa_sock.sendall(vofa_cmd)
            assert ser.tx_event.wait(timeout=2.0)
            assert ser.tx_history[-1] == vofa_cmd
        finally:
            vofa_sock.close()

        # 4. VOFA+ 断开后串口依然可用
        def _echo_back(dev: FakeSerial, sent: bytes) -> None:
            if sent == b"PING\r\n":
                dev.push_rx(b"PONG\r\n")

        ser.on_write = _echo_back
        send_res = manager.send_tx("PING", fmt="text", append_newline="crlf", wait_ms=1000)
        assert send_res["bytes_written"] == 6
        assert "PONG" in send_res["response"]["data"]

        delta = manager.read_rx(fmt="text", since_seq=send_res["response"]["next_seq"])
        assert delta["byte_count"] == 0
    finally:
        manager.shutdown()


def test_tx_batch_periodic_and_abort(tmp_path: Path) -> None:
    fake_holder: dict[str, FakeSerial] = {}

    def _factory(**kwargs: Any) -> FakeSerial:
        dev = FakeSerial(**kwargs)
        def _reply(d: FakeSerial, sent: bytes) -> None:
            if sent == b"STEP1\r\n":
                d.push_rx(b"OK STEP1\r\n")
            elif sent == b"STEP2\r\n":
                d.push_rx(b"OK STEP2\r\n")
        dev.on_write = _reply
        fake_holder["ser"] = dev
        return dev

    manager = SerialBridgeManager(tcp_port=0, control_port=0, serial_factory=_factory, logs_root=tmp_path)
    try:
        manager.open_serial("COM_Q", baudrate=115200, protocol="raw")
        ser = fake_holder["ser"]

        # 1. 批量指令（含 wait_for 匹配成功与 repeat）
        batch_res = manager.enqueue_tx_batch(
            items=[
                {"data": "STEP1", "append_newline": "crlf", "wait_for": "OK STEP1", "wait_timeout_ms": 1000},
                {"data": "STEP2", "append_newline": "crlf", "wait_for": "OK STEP2", "delay_after_ms": 20},
                {"data": "AA 55", "format": "hex", "repeat": 2},
            ],
            wait_completion=True,
        )
        assert batch_res["ok"] is True
        assert batch_res["status"] == "completed"
        assert batch_res["executed_steps"] == 4
        assert list(ser.tx_history) == [b"STEP1\r\n", b"STEP2\r\n", b"\xaa\x55", b"\xaa\x55"]

        # 2. 等待超时中止
        timeout_res = manager.enqueue_tx_batch(
            items=[
                {"data": "NO_REPLY", "append_newline": "crlf", "wait_for": "NEVER", "wait_timeout_ms": 120, "on_timeout": "abort"},
                {"data": "SHOULD_NOT_SEND"},
            ],
            wait_completion=True,
        )
        assert timeout_res["ok"] is False
        assert timeout_res["status"] == "timeout"
        assert b"SHOULD_NOT_SEND" not in ser.tx_history

        # 3. 定时周期发送：once 扫频模式
        once_res = manager.start_periodic_tx(
            items=[{"data": "A"}, {"data": "B"}, {"data": "C"}],
            interval_ms=20,
            mode="once",
        )
        assert once_res["ok"] is True
        time.sleep(0.18)
        st = manager.get_tx_status()
        once_job = next(j for j in st["periodic_jobs"] if j["job_id"] == once_res["job_id"])
        assert once_job["status"] == "completed"
        assert once_job["sent_count"] == 3

        # 4. 定时 cycle 模式 + pause/resume + 急停
        cyc_res = manager.start_periodic_tx(items=[{"data": "HB"}], interval_ms=25, mode="cycle")
        cyc_id = cyc_res["job_id"]
        time.sleep(0.1)
        paused = manager.control_periodic_tx(cyc_id, "pause")
        assert paused["status"] == "paused"
        resumed = manager.control_periodic_tx(cyc_id, "resume")
        assert resumed["status"] == "running"

        # 提交一个长延时批处理后立刻急停并附加急停指令
        async_batch = manager.enqueue_tx_batch(
            items=[{"data": "SLOW", "delay_before_ms": 5000}],
            wait_completion=False,
        )
        assert async_batch["completed"] is False
        abort_res = manager.abort_tx_all(emergency_item={"data": "STOP", "append_newline": "crlf"})
        assert abort_res["ok"] is True
        assert abort_res["aborted_batches"] >= 1
        assert abort_res["stopped_periodic_jobs"] >= 1
        assert ser.tx_history[-1] == b"STOP\r\n"
    finally:
        manager.shutdown()


def test_snapshot_lookback_duration_trigger_and_experiment(tmp_path: Path) -> None:
    fake_holder: dict[str, FakeSerial] = {}

    def _factory(**kwargs: Any) -> FakeSerial:
        dev = FakeSerial(**kwargs)
        def _respond(d: FakeSerial, sent: bytes) -> None:
            if sent == b"TARGET=80\r\n":
                for val in (20.0, 50.0, 82.0, 80.5):
                    d.push_rx(pack_firewater([val, val * 0.5]))
        dev.on_write = _respond
        fake_holder["ser"] = dev
        return dev

    manager = SerialBridgeManager(
        tcp_port=0,
        control_port=0,
        serial_factory=_factory,
        logs_root=tmp_path,
        record_to_disk=True,
    )
    try:
        manager.open_serial("COM_SNAP", baudrate=921600, protocol="firewater")
        ser = fake_holder["ser"]

        # 1. 高吞吐注入 600 帧 -> lookback 快照导出 CSV 并验证统计
        bulk = b"".join(pack_firewater([float(i % 100), float(i * 0.1)]) for i in range(600))
        ser.push_rx(bulk)
        deadline = time.monotonic() + 2.0
        while manager.get_status()["firewater_frames_buffered"] < 600 and time.monotonic() < deadline:
            time.sleep(0.02)

        snap = manager.capture_snapshot(mode="lookback", last_seconds=5.0, max_sample_points=12, tag="bulk")
        assert snap["ok"] is True
        assert snap["export_format"] == "csv"
        snap_path = Path(snap["snapshot_path"])
        assert snap_path.exists()
        assert snap["stats"]["frame_count"] == 600
        assert len(snap["stats"]["sampled_frames"]) == 12
        with open(snap_path, "r", encoding="utf-8") as fp:
            rows = list(csv.reader(fp))
        assert len(rows) == 601  # header + 600 rows

        # 2. duration 窗口录制
        stop_feed = threading.Event()
        def _feeder() -> None:
            idx = 0
            while not stop_feed.is_set():
                ser.push_rx(pack_firewater([float(idx), 1.0]))
                idx += 1
                time.sleep(0.015)

        feeder = threading.Thread(target=_feeder, daemon=True)
        feeder.start()
        try:
            dur_snap = manager.capture_snapshot(mode="duration", duration_ms=150, tag="dur")
            assert dur_snap["ok"] is True
            assert dur_snap["stats"]["frame_count"] >= 3
        finally:
            stop_feed.set()
            feeder.join(timeout=1.0)

        # 3. trigger 通道越界触发截取
        def _pulse() -> None:
            time.sleep(0.08)
            ser.push_rx(pack_firewater([10.0, 0.0]))
            ser.push_rx(pack_firewater([120.0, 0.0]))
            time.sleep(0.05)
            ser.push_rx(pack_firewater([115.0, 0.0]))

        threading.Thread(target=_pulse, daemon=True).start()
        trig_snap = manager.capture_snapshot(
            mode="trigger",
            trigger_type="channel",
            trigger_channel=0,
            trigger_op=">",
            trigger_threshold=100.0,
            pre_ms=200,
            post_ms=150,
            timeout_ms=2000,
            tag="trig",
        )
        assert trig_snap["triggered"] is True
        assert trig_snap["trigger_value"] == pytest.approx(120.0)
        assert trig_snap["stats"]["channels"][0]["max"] >= 120.0

        # 4. 组合闭环 run_tx_and_capture
        exp_res = manager.run_tx_and_capture(
            items=[{"data": "TARGET=80", "append_newline": "crlf"}],
            protocol="firewater",
            pre_ms=100,
            post_capture_ms=200,
            tag="step_exp",
        )
        assert exp_res["ok"] is True
        assert exp_res["tx_result"]["status"] == "completed"
        assert exp_res["snapshot"]["stats"]["channels"][0]["max"] >= 82.0
        assert len(exp_res["snapshot"]["tx_events_in_window"]) >= 1
    finally:
        manager.shutdown()


def test_serial_auto_reconnect_keeps_vofa_connected(tmp_path: Path) -> None:
    created: list[FakeSerial] = []

    def _factory(**kwargs: Any) -> FakeSerial:
        dev = FakeSerial(**kwargs)
        created.append(dev)
        return dev

    manager = SerialBridgeManager(
        tcp_port=0,
        control_port=0,
        serial_factory=_factory,
        logs_root=tmp_path,
    )
    try:
        st = manager.open_serial("COM_RECONN", baudrate=115200, auto_reconnect=True)
        vofa_sock = socket.create_connection(("127.0.0.1", st["tcp_port"]), timeout=2.0)
        try:
            _wait_for_vofa_clients(manager, expected=1)
            # 模拟 USB 拔插/复位触发串口异常
            created[0].push_error(SerialException("Device disconnected"))

            deadline = time.monotonic() + 3.0
            while (len(created) < 2 or not manager.get_status()["serial_open"]) and time.monotonic() < deadline:
                time.sleep(0.05)

            assert len(created) >= 2
            assert manager.get_status()["serial_open"] is True
            assert manager.get_status()["vofa_clients"] == 1

            msg = b"RECOVERED\r\n"
            created[-1].push_rx(msg)
            assert _recv_exact(vofa_sock, len(msg), timeout=2.0) == msg
        finally:
            vofa_sock.close()
    finally:
        manager.shutdown()


def test_http_control_and_mcp_tools_bypass_proxy(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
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
    manager = SerialBridgeManager(
        tcp_port=0,
        control_port=control_port,
        serial_factory=_factory,
        logs_root=tmp_path,
    )
    tcp_port = manager.start_tcp_server(0)
    server = create_http_server(manager, port=control_port)
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("VOFA_BRIDGE_CONTROL_PORT", str(control_port))
    monkeypatch.setenv("VOFA_BRIDGE_TCP_PORT", str(tcp_port))

    try:
        status = mcp_server.get_bridge_status()
        assert status["ok"] is True
        assert status["serial_open"] is False

        opened = mcp_server.open_serial(port="COM99", baudrate=921600, protocol="justfloat")
        assert opened["serial_open"] is True
        assert opened["active_protocol"] == "justfloat"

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

        # 通过 MCP 包装调用批量队列、状态查询与快照
        exp = mcp_server.run_tx_and_capture(
            items=[{"data": "AA 55", "format": "hex"}],
            protocol="justfloat",
            post_capture_ms=150,
            tag="mcp_exp",
        )
        assert exp["ok"] is True
        assert exp["snapshot"]["stats"]["frame_count"] >= 1

        tx_st = mcp_server.manage_tx_queue(action="status")
        assert tx_st["ok"] is True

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


def test_mcp_stdio_handshake_lists_all_13_tools() -> None:
    project_root = Path(__file__).resolve().parents[1]
    env = os.environ.copy()
    env["VOFA_BRIDGE_CONTROL_PORT"] = str(_get_free_port())
    env["VOFA_BRIDGE_TCP_PORT"] = str(_get_free_port())

    pyw = Path(sys.executable).with_name("pythonw.exe")
    exe = str(pyw) if (sys.platform == "win32" and pyw.exists()) else sys.executable

    proc = subprocess.Popen(
        [exe, "-m", "vofa_serial_mcp.mcp_server"],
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

        init_resp = json.loads(proc.stdout.readline())
        assert init_resp["id"] == 1
        assert "result" in init_resp

        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}) + "\n")
        proc.stdin.flush()

        tools_resp = json.loads(proc.stdout.readline())
        assert tools_resp["id"] == 2
        tool_names = {tool["name"] for tool in tools_resp["result"]["tools"]}
        assert tool_names == EXPECTED_TOOLS
    finally:
        proc.stdin.close()
        proc.terminate()
        proc.wait(timeout=5)


def test_hidden_daemon_autospawn_and_stop(monkeypatch: pytest.MonkeyPatch) -> None:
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

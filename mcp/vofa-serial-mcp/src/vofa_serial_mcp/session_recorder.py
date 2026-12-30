"""
@file  session_recorder.py
@brief 异步流式黑匣子录制器与大容量快照导出模块（不阻塞串口 RX 线程）。
"""

from __future__ import annotations

import csv
import json
import logging
from pathlib import Path
import queue
import re
import struct
import threading
import time
from typing import Any

from vofa_serial_mcp.protocol_parser import (
    compute_channel_stats,
    parse_chunks_with_protocol,
)

# ============================================================================
# 【第 1 层】常量与默认配置区
# ============================================================================

RECORD_HEADER_STRUCT = struct.Struct("<dQI")
DEFAULT_SEGMENT_MAX_BYTES = 10 * 1024 * 1024
DEFAULT_MAX_SEGMENTS = 5
DEFAULT_QUEUE_MAXSIZE = 8192
MAX_INLINE_BYTES = 65536

DEFAULT_LOGS_ROOT = Path(__file__).resolve().parents[2] / "logs"


# ============================================================================
# 【第 2 层】内部工具函数区
# ============================================================================


def _sanitize_tag(tag: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", (tag or "").strip()).strip("_")
    return cleaned[:32]


def _format_hex_compact(data: bytes, max_bytes: int = 64) -> str:
    clipped = data[:max_bytes]
    out = " ".join(f"{b:02X}" for b in clipped)
    if len(data) > max_bytes:
        out += " ..."
    return out


# ============================================================================
# 【第 3 层】录制与快照核心区：SessionRecorder
# ============================================================================


class SessionRecorder:
    """
    后台异步滚动录制器与快照导出器。
    RX/TX 事件通过有界队列交由独立写盘线程落盘，保证串口线程零磁盘阻塞。
    """

    def __init__(
        self,
        logs_root: Path | None = None,
        enabled: bool = True,
        segment_max_bytes: int = DEFAULT_SEGMENT_MAX_BYTES,
        max_segments: int = DEFAULT_MAX_SEGMENTS,
        logger: logging.Logger | None = None,
    ) -> None:
        self._logs_root = Path(logs_root) if logs_root is not None else DEFAULT_LOGS_ROOT
        self._enabled = bool(enabled)
        self._segment_max_bytes = max(4096, int(segment_max_bytes))
        self._max_segments = max(2, int(max_segments))
        self._logger = logger or logging.getLogger("vofa_serial_bridge")

        session_id = time.strftime("%Y%m%d_%H%M%S")
        self._session_dir = self._logs_root / "sessions" / session_id
        self._snapshots_dir = self._logs_root / "snapshots"
        self._tx_log_path = self._session_dir / "tx_events.jsonl"

        self._queue: queue.Queue[Any] = queue.Queue(maxsize=DEFAULT_QUEUE_MAXSIZE)
        self._stop_event = threading.Event()
        self._io_lock = threading.RLock()

        self._segment_index = 0
        self._segment_bytes = 0
        self._segment_paths: list[Path] = []
        self._current_rx_fp: Any = None
        self._current_tx_fp: Any = None
        self._dropped_events = 0
        self._written_rx_chunks = 0
        self._written_rx_bytes = 0
        self._written_tx_events = 0

        self._writer_thread: threading.Thread | None = None
        if self._enabled:
            self._prepare_dirs()
            self._start_writer()

    def _prepare_dirs(self) -> None:
        try:
            self._session_dir.mkdir(parents=True, exist_ok=True)
            self._snapshots_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            self._logger.error("Failed to create recorder directories: %s", exc)
            self._enabled = False

    def _start_writer(self) -> None:
        if self._writer_thread is not None and self._writer_thread.is_alive():
            return
        self._open_new_rx_segment()
        try:
            self._current_tx_fp = open(self._tx_log_path, "ab")
        except OSError as exc:
            self._logger.error("Failed to open tx log file: %s", exc)
        thread = threading.Thread(
            target=self._writer_loop,
            name="session-disk-writer",
            daemon=True,
        )
        self._writer_thread = thread
        thread.start()

    def _open_new_rx_segment(self) -> None:
        if self._current_rx_fp is not None:
            try:
                self._current_rx_fp.flush()
                self._current_rx_fp.close()
            except OSError:
                pass
            self._current_rx_fp = None

        self._segment_index += 1
        seg_path = self._session_dir / f"rx_{self._segment_index:04d}.bin"
        try:
            self._current_rx_fp = open(seg_path, "ab")
            self._segment_bytes = seg_path.stat().st_size if seg_path.exists() else 0
            self._segment_paths.append(seg_path)
            while len(self._segment_paths) > self._max_segments:
                oldest = self._segment_paths.pop(0)
                try:
                    oldest.unlink(missing_ok=True)
                except OSError:
                    pass
        except OSError as exc:
            self._logger.error("Failed to rotate RX segment %s: %s", seg_path, exc)
            self._current_rx_fp = None

    def _writer_loop(self) -> None:
        pending_flush = 0
        while True:
            try:
                event = self._queue.get(timeout=0.25)
            except queue.Empty:
                if pending_flush > 0:
                    self._flush_open_files()
                    pending_flush = 0
                if self._stop_event.is_set():
                    break
                continue

            kind = event[0]
            if kind == "stop":
                self._flush_open_files()
                done_evt = event[1]
                done_evt.set()
                break

            if kind == "flush":
                self._flush_open_files()
                pending_flush = 0
                done_evt = event[1]
                done_evt.set()
                continue

            with self._io_lock:
                if kind == "rx":
                    _, seq, ts, data = event
                    self._write_rx_record_locked(seq, ts, data)
                    pending_flush += 1
                elif kind == "tx":
                    _, seq, ts, source, data = event
                    self._write_tx_record_locked(seq, ts, source, data)
                    pending_flush += 1

            if pending_flush >= 64:
                self._flush_open_files()
                pending_flush = 0

    def _write_rx_record_locked(self, seq: int, ts: float, data: bytes) -> None:
        if self._current_rx_fp is None:
            return
        header = RECORD_HEADER_STRUCT.pack(float(ts), int(seq), len(data))
        try:
            self._current_rx_fp.write(header)
            self._current_rx_fp.write(data)
            self._segment_bytes += len(header) + len(data)
            self._written_rx_chunks += 1
            self._written_rx_bytes += len(data)
            if self._segment_bytes >= self._segment_max_bytes:
                self._open_new_rx_segment()
        except OSError as exc:
            self._logger.error("Failed to write RX record: %s", exc)

    def _write_tx_record_locked(self, seq: int, ts: float, source: str, data: bytes) -> None:
        if self._current_tx_fp is None:
            return
        entry = {
            "seq": int(seq),
            "ts": float(ts),
            "source": source,
            "bytes": len(data),
            "text_preview": data[:128].decode("utf-8", errors="replace"),
            "hex": _format_hex_compact(data),
        }
        line = (json.dumps(entry, ensure_ascii=False) + "\n").encode("utf-8")
        try:
            self._current_tx_fp.write(line)
            self._written_tx_events += 1
        except OSError as exc:
            self._logger.error("Failed to write TX event: %s", exc)

    def _flush_open_files(self) -> None:
        with self._io_lock:
            for fp in (self._current_rx_fp, self._current_tx_fp):
                if fp is not None:
                    try:
                        fp.flush()
                    except OSError:
                        pass

    def set_enabled(self, enabled: bool) -> None:
        """动态开启或暂停异步落盘录制。"""
        with self._io_lock:
            target = bool(enabled)
            if target and not self._enabled:
                self._enabled = True
                self._prepare_dirs()
                if self._enabled and (self._writer_thread is None or not self._writer_thread.is_alive()):
                    self._stop_event.clear()
                    self._start_writer()
            elif not target:
                self._enabled = False

    def record_rx(self, seq: int, ts: float, data: bytes) -> None:
        """非阻塞提交一段串口 RX 字节至写盘队列。"""
        if not self._enabled or not data:
            return
        try:
            self._queue.put_nowait(("rx", seq, ts, data))
        except queue.Full:
            self._dropped_events += 1

    def record_tx(self, seq: int, ts: float, source: str, data: bytes) -> None:
        """非阻塞提交一条串口 TX 事件至写盘队列。"""
        if not self._enabled or not data:
            return
        try:
            self._queue.put_nowait(("tx", seq, ts, source, data))
        except queue.Full:
            self._dropped_events += 1

    def flush_disk(self, timeout: float = 2.0) -> bool:
        """等待队列中已有事件写入磁盘并刷新缓冲。"""
        if self._writer_thread is None or not self._writer_thread.is_alive():
            return True
        done = threading.Event()
        try:
            self._queue.put(("flush", done), timeout=max(0.1, timeout))
        except queue.Full:
            return False
        return done.wait(timeout=max(0.1, timeout))

    def load_rx_window(
        self,
        memory_chunks: list[tuple[int, float, bytes]],
        since_seq: int | None = None,
        until_seq: int | None = None,
        start_ts: float | None = None,
        end_ts: float | None = None,
    ) -> list[tuple[int, float, bytes]]:
        """
        读取并合并磁盘滚动分段与内存缓冲中的 RX 分块，按 `seq` 去重排序。
        """
        self.flush_disk(timeout=2.0)
        by_seq: dict[int, tuple[int, float, bytes]] = {}

        with self._io_lock:
            seg_paths = list(self._segment_paths)

        for seg_path in seg_paths:
            if not seg_path.exists():
                continue
            try:
                raw = seg_path.read_bytes()
            except OSError:
                continue

            offset = 0
            total = len(raw)
            hdr_size = RECORD_HEADER_STRUCT.size
            while offset + hdr_size <= total:
                ts, seq, length = RECORD_HEADER_STRUCT.unpack_from(raw, offset)
                offset += hdr_size
                if offset + length > total:
                    break
                payload = raw[offset : offset + length]
                offset += length

                if since_seq is not None and seq < since_seq:
                    continue
                if until_seq is not None and seq > until_seq:
                    continue
                if start_ts is not None and ts < start_ts:
                    continue
                if end_ts is not None and ts > end_ts:
                    continue
                by_seq[seq] = (seq, ts, payload)

        for seq, ts, payload in memory_chunks:
            if since_seq is not None and seq < since_seq:
                continue
            if until_seq is not None and seq > until_seq:
                continue
            if start_ts is not None and ts < start_ts:
                continue
            if end_ts is not None and ts > end_ts:
                continue
            by_seq[seq] = (seq, ts, payload)

        return [by_seq[k] for k in sorted(by_seq.keys())]

    def load_tx_window(
        self,
        start_ts: float | None,
        end_ts: float | None,
    ) -> list[dict[str, Any]]:
        """读取指定时间窗口内的 TX 事件列表，用于与 RX 波形对齐。"""
        self.flush_disk(timeout=2.0)
        if not self._tx_log_path.exists():
            return []

        events: list[dict[str, Any]] = []
        base_ts = start_ts
        try:
            with open(self._tx_log_path, "r", encoding="utf-8", errors="replace") as fp:
                for line in fp:
                    text = line.strip()
                    if not text:
                        continue
                    try:
                        rec = json.loads(text)
                    except json.JSONDecodeError:
                        continue
                    ts = float(rec.get("ts", 0.0))
                    if start_ts is not None and ts < start_ts:
                        continue
                    if end_ts is not None and ts > end_ts:
                        continue
                    if base_ts is None:
                        base_ts = ts
                    rec["rel_ms"] = round((ts - base_ts) * 1000.0, 3)
                    events.append(rec)
        except OSError:
            return []
        return events

    def export_snapshot(
        self,
        chunks: list[tuple[int, float, bytes]],
        tx_events: list[dict[str, Any]],
        protocol: str,
        export_format: str = "auto",
        tag: str = "",
        encoding: str = "utf-8",
        max_sample_points: int = 20,
        include_inline_data: bool = False,
    ) -> dict[str, Any]:
        """将截取的 RX 数据窗导出到快照文件，并返回路径、统计摘要与对齐的 TX 事件。"""
        self._snapshots_dir.mkdir(parents=True, exist_ok=True)
        proto = protocol.lower()
        if proto not in ("raw", "firewater", "justfloat"):
            proto = "raw"

        fmt = export_format.lower()
        if fmt == "auto":
            fmt = "csv" if proto in ("firewater", "justfloat") else "txt"
        if fmt not in ("csv", "txt", "jsonl"):
            raise ValueError(f"Unsupported export_format: {export_format}")

        stamp = time.strftime("%Y%m%d_%H%M%S")
        ms = int((time.time() % 1.0) * 1000)
        safe_tag = _sanitize_tag(tag)
        filename = f"snap_{stamp}_{ms:03d}" + (f"_{safe_tag}" if safe_tag else "") + f".{fmt}"
        out_path = self._snapshots_dir / filename

        byte_count = sum(len(data) for _, _, data in chunks)
        start_seq = chunks[0][0] if chunks else None
        end_seq = chunks[-1][0] if chunks else None
        start_ts = chunks[0][1] if chunks else None
        end_ts = chunks[-1][1] if chunks else None
        duration_sec = round(max(0.0, end_ts - start_ts), 4) if (start_ts is not None and end_ts is not None) else 0.0

        summary: dict[str, Any] = {
            "ok": True,
            "snapshot_path": str(out_path),
            "export_format": fmt,
            "protocol": proto,
            "chunk_count": len(chunks),
            "byte_count": byte_count,
            "start_seq": start_seq,
            "end_seq": end_seq,
            "start_ts": start_ts,
            "end_ts": end_ts,
            "duration_sec": duration_sec,
            "tx_events_in_window": tx_events,
        }

        if proto in ("firewater", "justfloat"):
            frames = parse_chunks_with_protocol(chunks, proto)
            stats = compute_channel_stats(frames, max_sample_points=max_sample_points)
            max_ch = stats["channel_count"]
            t0 = float(frames[0]["ts"]) if frames else (start_ts or 0.0)

            if fmt == "csv":
                with open(out_path, "w", newline="", encoding="utf-8") as fp:
                    writer = csv.writer(fp)
                    header = ["seq", "ts", "rel_ms", "prefix"] + [f"ch{i}" for i in range(max_ch)]
                    writer.writerow(header)
                    for frame in frames:
                        chs = frame.get("channels", [])
                        row = [
                            frame.get("seq", ""),
                            f"{float(frame['ts']):.6f}",
                            f"{(float(frame['ts']) - t0) * 1000.0:.3f}",
                            frame.get("prefix") or "",
                        ] + [chs[i] if i < len(chs) else "" for i in range(max_ch)]
                        writer.writerow(row)
            elif fmt == "jsonl":
                with open(out_path, "w", encoding="utf-8") as fp:
                    for frame in frames:
                        fp.write(json.dumps(frame, ensure_ascii=False) + "\n")
            else:
                raw_bytes = b"".join(data for _, _, data in chunks)
                out_path.write_text(raw_bytes.decode(encoding, errors="replace"), encoding="utf-8")

            summary["stats"] = stats
            if include_inline_data:
                summary["inline_frames"] = frames[:200]
                if len(frames) > 200:
                    summary["inline_truncated"] = True
        else:
            raw_bytes = b"".join(data for _, _, data in chunks)
            text = raw_bytes.decode(encoding, errors="replace")
            if fmt == "jsonl":
                with open(out_path, "w", encoding="utf-8") as fp:
                    for seq, ts, data in chunks:
                        fp.write(json.dumps({
                            "seq": seq,
                            "ts": ts,
                            "text": data.decode(encoding, errors="replace"),
                        }, ensure_ascii=False) + "\n")
            elif fmt == "csv":
                with open(out_path, "w", newline="", encoding="utf-8") as fp:
                    writer = csv.writer(fp)
                    writer.writerow(["seq", "ts", "bytes", "text"])
                    for seq, ts, data in chunks:
                        writer.writerow([seq, f"{ts:.6f}", len(data), data.decode(encoding, errors="replace")])
            else:
                out_path.write_text(text, encoding="utf-8")

            summary["line_count"] = text.count("\n") + (1 if text and not text.endswith("\n") else 0)
            summary["head_preview"] = text[:500]
            summary["tail_preview"] = text[-1000:] if len(text) > 500 else ""
            if include_inline_data:
                clipped = raw_bytes[:MAX_INLINE_BYTES]
                summary["inline_data"] = clipped.decode(encoding, errors="replace")
                if len(raw_bytes) > MAX_INLINE_BYTES:
                    summary["inline_truncated"] = True

        return summary

    def get_status(self) -> dict[str, Any]:
        """返回异步录制器的当前状态与落盘统计。"""
        with self._io_lock:
            return {
                "enabled": self._enabled,
                "session_dir": str(self._session_dir),
                "snapshots_dir": str(self._snapshots_dir),
                "segment_count": len(self._segment_paths),
                "written_rx_chunks": self._written_rx_chunks,
                "written_rx_bytes": self._written_rx_bytes,
                "written_tx_events": self._written_tx_events,
                "dropped_events": self._dropped_events,
                "queue_size": self._queue.qsize(),
            }

    def shutdown(self) -> None:
        """排空队列并关闭所有录制文件句柄。"""
        self._stop_event.set()
        thread = self._writer_thread
        if thread is not None and thread.is_alive():
            done = threading.Event()
            try:
                self._queue.put(("stop", done), timeout=1.0)
                done.wait(timeout=2.0)
            except queue.Full:
                pass
            thread.join(timeout=1.5)
        self._writer_thread = None
        with self._io_lock:
            for fp in (self._current_rx_fp, self._current_tx_fp):
                if fp is not None:
                    try:
                        fp.flush()
                        fp.close()
                    except OSError:
                        pass
            self._current_rx_fp = None
            self._current_tx_fp = None

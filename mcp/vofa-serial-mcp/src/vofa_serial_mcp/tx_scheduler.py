"""
@file  tx_scheduler.py
@brief 串口发送队列调度引擎：支持批量指令序列、延时/等待匹配、定时周期任务与急停中止。
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import logging
import threading
import time
from typing import Any, Callable
import uuid

from vofa_serial_mcp.protocol_parser import encode_payload

# ============================================================================
# 【第 1 层】常量与数据结构定义区
# ============================================================================

MIN_PERIODIC_INTERVAL_MS = 5
MAX_COMPLETED_BATCH_HISTORY = 20
DEFAULT_WAIT_TIMEOUT_MS = 1000


@dataclass
class _CompiledTxItem:
    index: int
    raw_data: str
    fmt: str
    payload: bytes
    encoding: str
    delay_before_ms: int
    delay_after_ms: int
    repeat: int
    wait_for: str | None
    wait_regex: bool
    wait_timeout_ms: int
    on_timeout: str
    echo_to_vofa: bool


@dataclass
class _BatchJob:
    job_id: str
    name: str
    items: list[_CompiledTxItem]
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    status: str = "queued"
    error: str | None = None
    results: list[dict[str, Any]] = field(default_factory=list)
    abort_event: threading.Event = field(default_factory=threading.Event)
    done_event: threading.Event = field(default_factory=threading.Event)

    def to_summary(self, include_results: bool = False) -> dict[str, Any]:
        summary: dict[str, Any] = {
            "job_id": self.job_id,
            "name": self.name,
            "status": self.status,
            "item_count": len(self.items),
            "executed_steps": len(self.results),
            "created_at": self.created_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "error": self.error,
        }
        if include_results:
            summary["steps"] = list(self.results)
        return summary


@dataclass
class _PeriodicJob:
    job_id: str
    name: str
    items: list[_CompiledTxItem]
    interval_ms: int
    mode: str
    max_count: int | None
    duration_ms: int | None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    status: str = "running"
    sent_count: int = 0
    bytes_sent: int = 0
    last_error: str | None = None
    stop_event: threading.Event = field(default_factory=threading.Event)
    run_event: threading.Event = field(default_factory=threading.Event)
    thread: threading.Thread | None = None

    def to_summary(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "name": self.name,
            "mode": self.mode,
            "interval_ms": self.interval_ms,
            "status": self.status,
            "item_count": len(self.items),
            "max_count": self.max_count,
            "duration_ms": self.duration_ms,
            "sent_count": self.sent_count,
            "bytes_sent": self.bytes_sent,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "last_error": self.last_error,
        }


# ============================================================================
# 【第 2 层】内部工具函数区：指令预校验与编码
# ============================================================================


def _compile_tx_item(index: int, raw: dict[str, Any]) -> _CompiledTxItem:
    if not isinstance(raw, dict):
        raise ValueError(f"TX item #{index} must be an object")
    if "data" not in raw:
        raise ValueError(f"TX item #{index} missing required field 'data'")

    data_str = str(raw["data"])
    fmt = str(raw.get("format", "text")).lower()
    append_newline = str(raw.get("append_newline", "none"))
    encoding = str(raw.get("encoding", "utf-8"))
    payload = encode_payload(
        data=data_str,
        fmt=fmt,
        append_newline=append_newline,
        encoding=encoding,
    )

    delay_before_ms = max(0, int(raw.get("delay_before_ms", 0) or 0))
    after_val = raw.get("delay_after_ms")
    if after_val is None:
        after_val = raw.get("delay_ms", 0)
    delay_after_ms = max(0, int(after_val or 0))

    repeat = max(1, int(raw.get("repeat", 1) or 1))
    wait_for_raw = raw.get("wait_for")
    wait_for = str(wait_for_raw) if wait_for_raw not in (None, "") else None
    wait_regex = bool(raw.get("wait_regex", False))
    wait_timeout_ms = max(1, int(raw.get("wait_timeout_ms", DEFAULT_WAIT_TIMEOUT_MS) or DEFAULT_WAIT_TIMEOUT_MS))
    on_timeout = str(raw.get("on_timeout", "abort")).lower()
    if on_timeout not in ("abort", "continue"):
        raise ValueError(f"TX item #{index} invalid on_timeout: {on_timeout}")

    return _CompiledTxItem(
        index=index,
        raw_data=data_str,
        fmt=fmt,
        payload=payload,
        encoding=encoding,
        delay_before_ms=delay_before_ms,
        delay_after_ms=delay_after_ms,
        repeat=repeat,
        wait_for=wait_for,
        wait_regex=wait_regex,
        wait_timeout_ms=wait_timeout_ms,
        on_timeout=on_timeout,
        echo_to_vofa=bool(raw.get("echo_to_vofa", False)),
    )


def _format_hex_preview(data: bytes, max_bytes: int = 32) -> str:
    clipped = data[:max_bytes]
    text = " ".join(f"{b:02X}" for b in clipped)
    if len(data) > max_bytes:
        text += " ..."
    return text


# ============================================================================
# 【第 3 层】调度核心区：TxScheduler 批处理队列与定时任务管理
# ============================================================================


class TxScheduler:
    """
    串口发送调度器。
    通过后台工作线程串行执行批量指令序列，并为定时周期/单次扫频任务维护独立可中断定时器。
    """

    def __init__(
        self,
        write_fn: Callable[[bytes, str, bool], dict[str, Any]],
        wait_match_fn: Callable[[int, str, bool, int, str], dict[str, Any]],
        logger: logging.Logger | None = None,
    ) -> None:
        self._write_fn = write_fn
        self._wait_match_fn = wait_match_fn
        self._logger = logger or logging.getLogger("vofa_serial_bridge")

        self._lock = threading.RLock()
        self._queue_cond = threading.Condition(self._lock)
        self._stop_event = threading.Event()

        self._batch_queue: deque[_BatchJob] = deque()
        self._active_batch: _BatchJob | None = None
        self._batch_history: deque[_BatchJob] = deque(maxlen=MAX_COMPLETED_BATCH_HISTORY)
        self._batch_worker: threading.Thread | None = None

        self._periodic_jobs: dict[str, _PeriodicJob] = {}
        self._start_worker_if_needed()

    def _start_worker_if_needed(self) -> None:
        with self._lock:
            if self._batch_worker is not None and self._batch_worker.is_alive():
                return
            worker = threading.Thread(
                target=self._batch_worker_loop,
                name="tx-batch-worker",
                daemon=True,
            )
            self._batch_worker = worker
            worker.start()

    def _batch_worker_loop(self) -> None:
        while not self._stop_event.is_set():
            with self._lock:
                while not self._batch_queue and not self._stop_event.is_set():
                    self._queue_cond.wait(timeout=0.5)
                if self._stop_event.is_set():
                    break
                job = self._batch_queue.popleft()
                if job.abort_event.is_set():
                    job.status = "aborted"
                    job.finished_at = time.time()
                    self._batch_history.append(job)
                    job.done_event.set()
                    continue
                self._active_batch = job
                job.status = "running"
                job.started_at = time.time()

            try:
                self._execute_batch_job(job)
            except Exception as exc:
                job.status = "error"
                job.error = str(exc)
                self._logger.error("Batch TX job %s failed: %s", job.job_id, exc)
            finally:
                with self._lock:
                    job.finished_at = time.time()
                    if self._active_batch is job:
                        self._active_batch = None
                    self._batch_history.append(job)
                    job.done_event.set()

    def _execute_batch_job(self, job: _BatchJob) -> None:
        for item in job.items:
            for rep in range(item.repeat):
                if job.abort_event.is_set() or self._stop_event.is_set():
                    job.status = "aborted"
                    return

                if item.delay_before_ms > 0:
                    if job.abort_event.wait(item.delay_before_ms / 1000.0):
                        job.status = "aborted"
                        return

                write_res = self._write_fn(item.payload, "mcp-batch", item.echo_to_vofa)
                pre_seq = int(write_res.get("pre_seq", 0))
                step_rec: dict[str, Any] = {
                    "item_index": item.index,
                    "repeat_index": rep,
                    "bytes_written": int(write_res.get("bytes_written", len(item.payload))),
                    "sent_hex": _format_hex_preview(item.payload),
                    "pre_seq": pre_seq,
                    "ts": write_res.get("ts", time.time()),
                }

                if item.wait_for is not None:
                    match_res = self._wait_match_fn(
                        pre_seq,
                        item.wait_for,
                        item.wait_regex,
                        item.wait_timeout_ms,
                        item.encoding,
                    )
                    step_rec["wait_for"] = item.wait_for
                    step_rec["matched"] = bool(match_res.get("matched", False))
                    step_rec["match_excerpt"] = match_res.get("excerpt", "")
                    step_rec["next_seq"] = match_res.get("next_seq", pre_seq)
                    if not step_rec["matched"] and item.on_timeout == "abort":
                        job.results.append(step_rec)
                        job.status = "timeout"
                        job.error = (
                            f"Item #{item.index} (repeat {rep}) timed out waiting for "
                            f"{item.wait_for!r}"
                        )
                        return

                job.results.append(step_rec)

                if item.delay_after_ms > 0:
                    if job.abort_event.wait(item.delay_after_ms / 1000.0):
                        job.status = "aborted"
                        return

        job.status = "completed"

    def enqueue_batch(
        self,
        items: list[dict[str, Any]],
        wait_completion: bool = True,
        timeout_ms: int = 30000,
        name: str | None = None,
    ) -> dict[str, Any]:
        """校验并向 FIFO 队列提交一批发送指令。"""
        if not isinstance(items, list) or not items:
            raise ValueError("items must be a non-empty list")

        compiled = [_compile_tx_item(idx, raw) for idx, raw in enumerate(items)]
        job_id = f"batch-{uuid.uuid4().hex[:8]}"
        job = _BatchJob(
            job_id=job_id,
            name=name or job_id,
            items=compiled,
        )

        self._start_worker_if_needed()
        with self._lock:
            self._batch_queue.append(job)
            queue_pos = len(self._batch_queue)
            self._queue_cond.notify_all()

        if not wait_completion:
            return {
                "ok": True,
                "completed": False,
                "queue_position": queue_pos,
                **job.to_summary(include_results=False),
            }

        finished = job.done_event.wait(timeout=max(0.05, int(timeout_ms) / 1000.0))
        summary = job.to_summary(include_results=True)
        if not finished:
            return {
                "ok": True,
                "completed": False,
                "wait_timed_out": True,
                **summary,
            }

        ok_state = job.status in ("completed",)
        return {
            "ok": ok_state,
            "completed": True,
            **summary,
        }

    def start_periodic(
        self,
        items: list[dict[str, Any]],
        interval_ms: int,
        mode: str = "cycle",
        max_count: int | None = None,
        duration_ms: int | None = None,
        name: str | None = None,
    ) -> dict[str, Any]:
        """启动定时周期发送任务（cycle 循环，once 按间隔发完一轮自动结束）。"""
        if not isinstance(items, list) or not items:
            raise ValueError("items must be a non-empty list")

        interval = int(interval_ms)
        if interval < MIN_PERIODIC_INTERVAL_MS:
            raise ValueError(f"interval_ms must be >= {MIN_PERIODIC_INTERVAL_MS}")

        run_mode = mode.lower()
        if run_mode not in ("cycle", "once"):
            raise ValueError(f"Unsupported periodic mode: {mode}")

        compiled = [_compile_tx_item(idx, raw) for idx, raw in enumerate(items)]
        job_id = f"per-{uuid.uuid4().hex[:8]}"
        job = _PeriodicJob(
            job_id=job_id,
            name=name or job_id,
            items=compiled,
            interval_ms=interval,
            mode=run_mode,
            max_count=(int(max_count) if max_count is not None else None),
            duration_ms=(int(duration_ms) if duration_ms is not None else None),
        )
        job.run_event.set()

        thread = threading.Thread(
            target=self._periodic_loop,
            args=(job,),
            name=f"tx-{job_id}",
            daemon=True,
        )
        job.thread = thread
        with self._lock:
            self._periodic_jobs[job_id] = job
        thread.start()
        return {"ok": True, **job.to_summary()}

    def _periodic_loop(self, job: _PeriodicJob) -> None:
        job.started_at = time.time()
        interval_sec = job.interval_ms / 1000.0
        end_mono = (
            (time.monotonic() + job.duration_ms / 1000.0)
            if job.duration_ms is not None
            else None
        )
        next_tick = time.monotonic()
        item_idx = 0

        try:
            while not job.stop_event.is_set() and not self._stop_event.is_set():
                if not job.run_event.is_set():
                    job.status = "paused"
                    if job.stop_event.wait(0.05):
                        break
                    next_tick = time.monotonic()
                    continue

                if job.status == "paused":
                    job.status = "running"

                now_mono = time.monotonic()
                if end_mono is not None and now_mono >= end_mono:
                    job.status = "completed"
                    break

                if job.max_count is not None and job.sent_count >= job.max_count:
                    job.status = "completed"
                    break

                if job.mode == "once" and item_idx >= len(job.items):
                    job.status = "completed"
                    break

                wait_sec = next_tick - now_mono
                if wait_sec > 0:
                    if job.stop_event.wait(wait_sec):
                        break
                    if not job.run_event.is_set():
                        continue

                if end_mono is not None and time.monotonic() >= end_mono:
                    job.status = "completed"
                    break

                item = job.items[item_idx % len(job.items)]
                try:
                    write_res = self._write_fn(item.payload, f"mcp-{job.job_id}", item.echo_to_vofa)
                    job.sent_count += 1
                    job.bytes_sent += int(write_res.get("bytes_written", len(item.payload)))
                    job.last_error = None
                except Exception as exc:
                    job.last_error = str(exc)
                    job.status = "error"
                    self._logger.warning("Periodic TX job %s write error: %s", job.job_id, exc)
                    break

                item_idx += 1
                next_tick += interval_sec
                if next_tick < time.monotonic():
                    next_tick = time.monotonic()

            if job.stop_event.is_set() or self._stop_event.is_set():
                if job.status in ("running", "paused"):
                    job.status = "stopped"
        finally:
            job.finished_at = time.time()

    def control_periodic(self, job_id: str, action: str) -> dict[str, Any]:
        """控制指定定时任务：pause | resume | stop。"""
        act = action.lower()
        with self._lock:
            job = self._periodic_jobs.get(job_id)
            if job is None:
                raise ValueError(f"Periodic job not found: {job_id}")

            if act == "pause":
                if job.status in ("completed", "stopped", "error"):
                    raise ValueError(f"Cannot pause job in state '{job.status}'")
                job.run_event.clear()
                job.status = "paused"
            elif act == "resume":
                if job.status in ("completed", "stopped", "error"):
                    raise ValueError(f"Cannot resume job in state '{job.status}'")
                job.run_event.set()
                job.status = "running"
            elif act == "stop":
                job.stop_event.set()
                job.run_event.set()
                thread = job.thread
            else:
                raise ValueError(f"Unsupported periodic control action: {action}")

        if act == "stop" and thread is not None and thread.is_alive():
            thread.join(timeout=1.0)
        return {"ok": True, **job.to_summary()}

    def abort_all(self, emergency_item: dict[str, Any] | None = None) -> dict[str, Any]:
        """急停：清空批量队列、中止当前批处理与所有定时任务，可选立即发送急停指令。"""
        with self._lock:
            aborted_batches = 0
            if self._active_batch is not None:
                self._active_batch.abort_event.set()
                aborted_batches += 1

            while self._batch_queue:
                queued = self._batch_queue.popleft()
                queued.abort_event.set()
                queued.status = "aborted"
                queued.finished_at = time.time()
                self._batch_history.append(queued)
                queued.done_event.set()
                aborted_batches += 1

            stopped_periodic = 0
            threads_to_join: list[threading.Thread] = []
            for job in self._periodic_jobs.values():
                if not job.stop_event.is_set() and job.status in ("running", "paused"):
                    stopped_periodic += 1
                job.stop_event.set()
                job.run_event.set()
                if job.thread is not None and job.thread.is_alive():
                    threads_to_join.append(job.thread)

            self._queue_cond.notify_all()

        for th in threads_to_join:
            th.join(timeout=1.0)

        emergency_result: dict[str, Any] | None = None
        if emergency_item is not None:
            compiled = _compile_tx_item(0, emergency_item)
            write_res = self._write_fn(compiled.payload, "mcp-emergency", compiled.echo_to_vofa)
            emergency_result = {
                "bytes_written": int(write_res.get("bytes_written", len(compiled.payload))),
                "sent_hex": _format_hex_preview(compiled.payload),
                "pre_seq": write_res.get("pre_seq"),
            }

        return {
            "ok": True,
            "aborted_batches": aborted_batches,
            "stopped_periodic_jobs": stopped_periodic,
            "emergency_tx": emergency_result,
        }

    def get_status(self) -> dict[str, Any]:
        """返回批处理队列与全部定时任务的状态摘要。"""
        with self._lock:
            active_batch = (
                self._active_batch.to_summary(include_results=False)
                if self._active_batch is not None
                else None
            )
            queued_batches = [j.to_summary(include_results=False) for j in self._batch_queue]
            recent_batches = [j.to_summary(include_results=False) for j in list(self._batch_history)[-10:]]
            periodic = [j.to_summary() for j in self._periodic_jobs.values()]
            active_periodic_count = sum(1 for j in self._periodic_jobs.values() if j.status in ("running", "paused"))
            return {
                "ok": True,
                "active_batch": active_batch,
                "queued_batch_count": len(queued_batches),
                "queued_batches": queued_batches,
                "recent_batches": recent_batches,
                "active_periodic_count": active_periodic_count,
                "periodic_jobs": periodic,
            }

    def shutdown(self) -> None:
        """停止全部队列任务与工作线程。"""
        self._stop_event.set()
        self.abort_all()
        with self._lock:
            self._queue_cond.notify_all()
            worker = self._batch_worker
            self._batch_worker = None
        if worker is not None and worker.is_alive():
            worker.join(timeout=1.5)

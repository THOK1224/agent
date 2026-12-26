"""
@file  protocol_parser.py
@brief VOFA+ 数据协议（FireWater / JustFloat / RawData）增量解析与载荷编解码模块。
"""

from __future__ import annotations

import struct
from typing import Any

JUSTFLOAT_TAIL = b"\x00\x00\x80\x7f"
VALID_PROTOCOLS = ("raw", "firewater", "justfloat")
MAX_JUSTFLOAT_BUFFER_BYTES = 65536
MAX_FIREWATER_LINE_BYTES = 16384


def _parse_firewater_line(line_bytes: bytes, timestamp: float) -> dict[str, Any] | None:
    text = line_bytes.decode("utf-8", errors="replace").strip()
    if not text:
        return None

    prefix: str | None = None
    payload = text
    if ":" in text:
        head, tail = text.split(":", 1)
        prefix = head.strip() or None
        payload = tail

    parts = [part.strip() for part in payload.split(",")]
    if not parts or any(part == "" for part in parts):
        return None

    try:
        channels = [float(part) for part in parts]
    except ValueError:
        return None

    return {
        "ts": timestamp,
        "prefix": prefix,
        "channels": channels,
        "raw": text,
    }


class FireWaterStreamParser:
    """
    VOFA+ FireWater 文本行协议增量解析器。
    支持 `ch0,ch1\n` 以及 `prefix:ch0,ch1\r\n` 格式，非浮点日志行自动跳过。
    """

    def __init__(self) -> None:
        self._buf = bytearray()

    def feed(self, chunk: bytes, timestamp: float) -> list[dict[str, Any]]:
        """喂入一段原始字节流，返回本次解析出的完整 FireWater 数据帧列表。"""
        if not chunk:
            return []

        self._buf.extend(chunk)
        frames: list[dict[str, Any]] = []

        while True:
            newline_idx = self._buf.find(b"\n")
            if newline_idx == -1:
                if len(self._buf) > MAX_FIREWATER_LINE_BYTES:
                    del self._buf[:-MAX_FIREWATER_LINE_BYTES]
                break

            line_bytes = bytes(self._buf[:newline_idx])
            del self._buf[: newline_idx + 1]
            frame = _parse_firewater_line(line_bytes, timestamp)
            if frame is not None:
                frames.append(frame)

        return frames

    def reset(self) -> None:
        """清空内部未完成行缓存。"""
        self._buf.clear()


class JustFloatStreamParser:
    """
    VOFA+ JustFloat 小端 IEEE-754 float32 二进制帧增量解析器。
    每帧以 `00 00 80 7F`（小端 +Inf）作为帧尾结束标志。
    """

    def __init__(self) -> None:
        self._buf = bytearray()

    def feed(self, chunk: bytes, timestamp: float) -> list[dict[str, Any]]:
        """喂入一段原始字节流，返回本次解析出的 JustFloat 帧列表。"""
        if not chunk:
            return []

        self._buf.extend(chunk)
        frames: list[dict[str, Any]] = []

        while True:
            tail_idx = self._buf.find(JUSTFLOAT_TAIL)
            if tail_idx == -1:
                if len(self._buf) > MAX_JUSTFLOAT_BUFFER_BYTES:
                    # 保留末尾 3 字节以防帧尾被截断在边界上
                    del self._buf[:-3]
                break

            frame_bytes = bytes(self._buf[:tail_idx])
            del self._buf[: tail_idx + len(JUSTFLOAT_TAIL)]

            if not frame_bytes or (len(frame_bytes) % 4) != 0:
                continue

            count = len(frame_bytes) // 4
            channels = list(struct.unpack(f"<{count}f", frame_bytes))
            frames.append({
                "ts": timestamp,
                "channels": channels,
            })

        return frames

    def reset(self) -> None:
        """清空内部未同步字节缓存。"""
        self._buf.clear()


def encode_payload(
    data: str,
    fmt: str = "text",
    append_newline: str = "none",
    encoding: str = "utf-8",
) -> bytes:
    """
    将文本或十六进制字符串编码为待发送字节流。

    @param data           发送内容
    @param fmt            "text" 或 "hex"
    @param append_newline text 模式下附加换行："none" | "lf" | "crlf"
    @param encoding       text 模式编码，默认 "utf-8"
    """
    mode = fmt.lower()
    if mode == "text":
        nl_mode = append_newline.lower()
        suffix = ""
        if nl_mode == "lf":
            suffix = "\n"
        elif nl_mode == "crlf":
            suffix = "\r\n"
        elif nl_mode != "none":
            raise ValueError(f"Unsupported append_newline: {append_newline}")
        return (data + suffix).encode(encoding)

    if mode == "hex":
        cleaned = (
            data.replace(",", " ")
            .replace(":", " ")
            .replace("-", " ")
            .strip()
        )
        if not cleaned:
            raise ValueError("Hex payload cannot be empty")
        tokens = cleaned.split()
        if len(tokens) == 1:
            hex_str = tokens[0]
            if hex_str.lower().startswith("0x"):
                hex_str = hex_str[2:]
            if len(hex_str) % 2 != 0:
                raise ValueError("Hex string length must be even")
            return bytes.fromhex(hex_str)

        out = bytearray()
        for tok in tokens:
            item = tok[2:] if tok.lower().startswith("0x") else tok
            if len(item) == 0 or len(item) > 2:
                raise ValueError(f"Invalid hex token: {tok}")
            if len(item) == 1:
                item = "0" + item
            out.extend(bytes.fromhex(item))
        return bytes(out)

    raise ValueError(f"Unsupported format: {fmt}")


def pack_justfloat(channels: list[float]) -> bytes:
    """将浮点通道列表打包为 VOFA+ JustFloat 二进制帧。"""
    if not channels:
        raise ValueError("channels cannot be empty")
    return struct.pack(f"<{len(channels)}f", *channels) + JUSTFLOAT_TAIL


def pack_firewater(channels: list[float], prefix: str | None = None) -> bytes:
    """将浮点通道列表打包为 VOFA+ FireWater 文本帧。"""
    if not channels:
        raise ValueError("channels cannot be empty")
    body = ",".join(str(v) for v in channels)
    line = f"{prefix}:{body}\n" if prefix else f"{body}\n"
    return line.encode("utf-8")

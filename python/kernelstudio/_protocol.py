"""Framed message codec for the KernelStudio runtime protocol, version 1.

Frame layout (big-endian)::

    u32 total_len | u32 json_len | JSON message | attachment bytes

``total_len`` counts everything after itself. The Rust crate ``ks-protocol``
is the reference implementation; the limits below must match it.
"""

from __future__ import annotations

import json
import re
import struct
from dataclasses import dataclass, field
from typing import Any, Iterator

PROTOCOL_VERSION = 1
MAX_FRAME_LEN = 8 * 1024 * 1024
MAX_JSON_LEN = 2 * 1024 * 1024
_ID = re.compile(r"^[A-Za-z0-9:_.\-]{1,128}$")
_METHOD = re.compile(r"^[a-z0-9_][a-z0-9._]{0,62}[a-z0-9_]$|^[a-z0-9_]$")


class ProtocolError(Exception):
    """The peer sent something that is not a valid frame."""


@dataclass
class Packet:
    msg: dict
    attachment: bytes = field(default=b"")


def valid_id(v: Any) -> bool:
    return isinstance(v, str) and bool(_ID.fullmatch(v))


def valid_method(v: Any) -> bool:
    return isinstance(v, str) and bool(_METHOD.fullmatch(v))


def encode(msg: dict, attachment: bytes = b"") -> bytes:
    body = json.dumps(msg, separators=(",", ":"), ensure_ascii=False).encode()
    if len(body) > MAX_JSON_LEN:
        raise ProtocolError(f"message JSON is {len(body)} bytes (limit {MAX_JSON_LEN})")
    total = 4 + len(body) + len(attachment)
    if total > MAX_FRAME_LEN:
        raise ProtocolError(f"frame is {total} bytes (limit {MAX_FRAME_LEN})")
    return struct.pack(">II", total, len(body)) + body + bytes(attachment)


class Decoder:
    """Incremental decoder: feed bytes, iterate complete packets."""

    def __init__(self) -> None:
        self._buf = bytearray()

    def feed(self, data: bytes) -> Iterator[Packet]:
        self._buf += data
        while len(self._buf) >= 4:
            (total,) = struct.unpack_from(">I", self._buf, 0)
            if total < 4 or total > MAX_FRAME_LEN:
                raise ProtocolError(f"invalid frame length {total}")
            if len(self._buf) < 4 + total:
                return
            body = bytes(self._buf[4 : 4 + total])
            del self._buf[: 4 + total]
            (jlen,) = struct.unpack_from(">I", body, 0)
            if jlen > MAX_JSON_LEN or jlen > total - 4:
                raise ProtocolError("invalid JSON length")
            try:
                msg = json.loads(body[4 : 4 + jlen])
            except ValueError as e:
                raise ProtocolError(f"invalid JSON: {e}") from None
            if not isinstance(msg, dict) or "t" not in msg:
                raise ProtocolError("message is not a tagged object")
            yield Packet(msg, body[4 + jlen :])

import struct

import pytest

from kernelstudio import _protocol as p


def test_roundtrip_with_attachment():
    frame = p.encode({"t": "req", "id": "x1", "m": "fs.read", "p": {"a": "é"}}, b"\x00\x01")
    dec = p.Decoder()
    # Feed byte by byte: partial frames must buffer.
    out = []
    for i in range(len(frame)):
        out.extend(dec.feed(frame[i : i + 1]))
    assert len(out) == 1
    assert out[0].msg["p"]["a"] == "é"
    assert out[0].attachment == b"\x00\x01"


def test_limits_and_garbage():
    with pytest.raises(p.ProtocolError):
        p.encode({"t": "note", "m": "x", "p": {}}, b"\0" * p.MAX_FRAME_LEN)
    with pytest.raises(p.ProtocolError):
        list(p.Decoder().feed(struct.pack(">I", p.MAX_FRAME_LEN + 1)))
    with pytest.raises(p.ProtocolError):
        list(p.Decoder().feed(struct.pack(">II", 8, 4) + b"{bad"))
    assert p.valid_method("fs.list") and not p.valid_method("FS.list") and not p.valid_method(".x")
    assert p.valid_id("f:12") and not p.valid_id("a b") and not p.valid_id("x" * 129)

"""info_hash и announce из байтов .torrent без libtorrent.

Хеш — SHA-1 сырого словаря info, как его посчитал каталог. Announce в хеш
не входит.
"""

from __future__ import annotations

import hashlib


def _parse_end(data: bytes, index: int) -> int:
    marker = data[index : index + 1]
    if marker == b"i":
        end = data.index(b"e", index)
        return end + 1
    if marker in (b"l", b"d"):
        index += 1
        while data[index : index + 1] != b"e":
            index = _parse_end(data, index)
            if marker == b"d":
                index = _parse_end(data, index)
        return index + 1
    colon = data.index(b":", index)
    length = int(data[index:colon])
    return colon + 1 + length


def _read_str(data: bytes, index: int) -> tuple[bytes, int]:
    colon = data.index(b":", index)
    length = int(data[index:colon])
    start = colon + 1
    return data[start : start + length], start + length


def read_torrent_meta(data: bytes) -> tuple[str, str]:
    """Вернуть (info_hash hex, announce). Пустой announce — в файле трекера нет."""
    if not data or data[:1] != b"d":
        raise ValueError("torrent")
    index = 1
    info_raw = b""
    announce = ""
    while index < len(data) and data[index : index + 1] != b"e":
        key, index = _read_str(data, index)
        start = index
        index = _parse_end(data, index)
        if key == b"info":
            info_raw = data[start:index]
        elif key == b"announce":
            announce = _read_str(data, start)[0].decode("utf-8", "replace")
    if not info_raw:
        raise ValueError("no info dict")
    return hashlib.sha1(info_raw).hexdigest(), announce.strip()

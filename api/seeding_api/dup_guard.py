"""Защита от повторного добавления торрента с тем же info_hash.

Хеш считается сразу при добавлении: из байтов .torrent (SHA-1 словаря info)
или из magnet-ссылки (btih в hex или base32). Дальше ищем его в каталоге (БД)
и на живых движках — до вставки строки и до отправки на движок.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import re
from dataclasses import dataclass
from urllib.parse import parse_qs, urlsplit

import httpx

from seeding_api.torrent_meta import read_torrent_meta

log = logging.getLogger(__name__)

# Недоступный движок не должен подвешивать добавление.
ENGINE_LOOKUP_TIMEOUT_S = 4.0

_HEX40 = re.compile(r"^[0-9a-fA-F]{40}$")
_B32 = re.compile(r"^[A-Za-z2-7]{32}$")


def normalize_info_hash(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    h = value.strip().lower()
    if len(h) == 40 and _HEX40.match(h) and h != "0" * 40:
        return h
    return None


def info_hash_from_torrent_bytes(data: bytes | None) -> str | None:
    if not data:
        return None
    try:
        ih, _announce = read_torrent_meta(data)
    except Exception:  # noqa: BLE001 — битый файл отвергнет движок, как и раньше
        return None
    return normalize_info_hash(ih)


def info_hash_from_magnet(uri: str | None) -> str | None:
    """btih из magnet: 40 hex-символов или 32 символа base32. btmh (v2) не трогаем."""
    if not uri:
        return None
    text = uri.strip()
    try:
        query = urlsplit(text).query
    except ValueError:
        query = ""
    values: list[str] = []
    if query:
        params = parse_qs(query, keep_blank_values=False)
        for key, vals in params.items():
            if key.lower() in ("xt", "xt.1"):
                values.extend(vals)
    if not values:
        values = re.findall(r"xt(?:\.1)?=([^&]+)", text, flags=re.I)
    for v in values:
        v = v.strip()
        low = v.lower()
        if not low.startswith("urn:btih:"):
            continue
        raw = v[len("urn:btih:") :].strip()
        if _HEX40.match(raw):
            return normalize_info_hash(raw)
        if _B32.match(raw):
            try:
                decoded = base64.b32decode(raw.upper())
            except Exception:  # noqa: BLE001
                continue
            if len(decoded) == 20:
                return normalize_info_hash(decoded.hex())
    return None


@dataclass
class DuplicateHit:
    engine_id: str | None
    torrent_id: int | None
    source: str  # "db" | "engine"

    def message(self) -> str:
        return duplicate_message(self.engine_id)


def duplicate_message(engine_id: str | None) -> str:
    eid = (engine_id or "").strip()
    if eid:
        return f"Торрент уже добавлен на движке {eid}"
    return "Торрент уже добавлен"


async def _engine_hashes(pool, engine_id: str) -> tuple[str, dict[str, int] | None]:
    try:
        client = pool.client_for(engine_id)
        runtime = await asyncio.wait_for(client.list_runtime(), timeout=ENGINE_LOOKUP_TIMEOUT_S)
    except (httpx.HTTPError, asyncio.TimeoutError, KeyError, ValueError, OSError) as exc:
        log.info("dup guard: engine %s not checked: %s", engine_id, exc.__class__.__name__)
        return engine_id, None
    except Exception as exc:  # noqa: BLE001
        log.info("dup guard: engine %s not checked: %s", engine_id, exc.__class__.__name__)
        return engine_id, None
    return engine_id, runtime_hashes(runtime)


def runtime_hashes(runtime: dict[int, dict]) -> dict[str, int]:
    found: dict[str, int] = {}
    for db_id, h in (runtime or {}).items():
        ih = normalize_info_hash(h.get("info_hash") if isinstance(h, dict) else None)
        if ih and ih not in found:
            found[ih] = int(db_id)
    return found


async def find_on_engines(
    pool, info_hash: str, prefer_engine: str | None = None,
    *, batch_hashes: dict[str, dict[str, int]] | None = None,
) -> DuplicateHit | None:
    ids = [s.id for s in pool.specs]
    if not ids:
        return None
    # Только на время одного upload-batch. Не кешируем ошибки связи.
    hashes = batch_hashes if batch_hashes is not None else {}
    missing = [eid for eid in ids if eid not in hashes]
    if missing:
        results = await asyncio.gather(*(_engine_hashes(pool, eid) for eid in missing))
        hashes.update((eid, m) for eid, m in results if m is not None)
    hits = [(eid, hashes[eid][info_hash]) for eid in ids if info_hash in hashes.get(eid, {})]
    if not hits:
        return None
    for eid, db_id in hits:
        if prefer_engine and eid == prefer_engine:
            return DuplicateHit(eid, db_id, "engine")
    hits.sort(key=lambda x: x[0])
    return DuplicateHit(hits[0][0], hits[0][1], "engine")


async def find_duplicate(
    session, pool, info_hash: str | None, prefer_engine: str | None = None,
    *, batch_hashes: dict[str, dict[str, int]] | None = None,
) -> DuplicateHit | None:
    """Где уже есть торрент с этим хешем: сначала каталог, потом живые движки."""
    ih = normalize_info_hash(info_hash)
    if not ih:
        return None
    from seeding_db.repository import TorrentRepository

    repo = TorrentRepository(session)
    row = await repo.get_by_info_hash(ih)
    if row is None:
        row = await repo.get_by_info_hash_ci(ih)
    if row is not None:
        return DuplicateHit(row.engine_id, row.id, "db")
    return await find_on_engines(pool, ih, prefer_engine, batch_hashes=batch_hashes)

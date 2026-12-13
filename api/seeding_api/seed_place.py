"""Поставить созданный .torrent на раздачу.

Если на этом движке уже есть раздача с тем же именем папки, снимаем её без
удаления серий и ставим новый файл на тот же путь. Проверка засчитывает
скачанное. Второй строки рядом не остаётся.
"""

from __future__ import annotations

import httpx
from seeding_db.models import TorrentStatus
from seeding_db.repository import TorrentRepository


def matching_seeds(rows: list, engine_id: str, folder_name: str) -> list:
    key = _norm_name(folder_name)
    if not key:
        return []
    return [
        row
        for row in rows
        if getattr(row, "engine_id", "") == engine_id and _norm_name(row.display_name) == key
    ]


async def place_created_seed(
    session,
    pool,
    *,
    existing: list,
    payload: bytes,
    save_path: str,
    engine_id: str,
    display_name: str,
    label: str,
):
    repo = TorrentRepository(session)
    for old in existing:
        await pool.client_for_row(old).remove_from_runtime(
            old.id,
            delete_files=False,
            save_path=old.save_path,
            display_name=old.display_name,
        )
        await repo.delete(old.id)

    row = await repo.create(
        display_name=display_name,
        save_path=save_path,
        magnet_uri=None,
        engine_id=engine_id,
        label=label,
    )
    await session.flush()
    await session.refresh(row)
    try:
        await pool.client_for(engine_id).register_torrent_file(
            row.id,
            payload,
            save_path,
            seed_mode=not existing,
        )
    except (httpx.HTTPError, ValueError):
        await repo.delete(row.id)
        raise
    await repo.update_status(row.id, TorrentStatus.downloading.value)
    await session.refresh(row)
    return row


def _norm_name(name: str) -> str:
    text = (name or "").strip().lower()
    if text.endswith(".torrent"):
        text = text[: -len(".torrent")].strip()
    return text

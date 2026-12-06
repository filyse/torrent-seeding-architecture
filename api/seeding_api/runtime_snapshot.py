"""Фоновый снимок «живых» полей рантайма в БД.

Раз в N секунд снимаем рантайм с каждого движка одним запросом (list_runtime) и пишем в
таблицу torrents поля up_rate/down_rate/peers/progress/uploaded_total/size. Это позволяет
сортировать и фильтровать раздачи по активности на стороне БД — глобально и постранично,
не обходя движки на каждый запрос списка.

Пишем только изменившиеся строки, поэтому в стабильном сидбоксе (большинство = 0 отдачи)
нагрузка на запись минимальна.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from datetime import datetime, timezone

from sqlalchemy.exc import IntegrityError

from seeding_db.models import MIGRATION_STATUSES
from seeding_db.repository import TorrentRepository
from seeding_db.status_from_runtime import status_from_runtime

from seeding_api import engine_health
from seeding_api.runtime_sync import accumulate_uploaded

log = logging.getLogger(__name__)


def snapshot_interval() -> int:
    try:
        return max(0, int(os.getenv("SEEDING_RUNTIME_SNAPSHOT_INTERVAL", "10")))
    except ValueError:
        return 10


# Моложе этого возраста не забираем: добавление ещё пишет строку в каталог,
# и снимок не должен вставить тот же id раньше коммита запроса.
ADOPT_MIN_AGE_S = 15 * 60


def _hash_key(value: object) -> str:
    return str(value or "").strip().lower()


def adopt_candidates(
    rows,
    results: dict,
    *,
    tombstone_ids: set[int] | None = None,
    tombstone_hashes: set[str] | None = None,
) -> list[tuple[str, int, dict]]:
    """Раздачи на движке, которых нет в каталоге.

    Тот же info-hash уже в каталоге (в том числе на другом движке) не заводим
    второй раз. Из нескольких копий одного hash на движках берём меньший id.
    Удалённые id и hash не возвращаем: их снимок снимает с движка.
    """
    known_ids = {r.id for r in rows}
    seen_hashes = {_hash_key(r.info_hash) for r in rows if _hash_key(r.info_hash)}
    buried_ids = tombstone_ids or set()
    buried_hashes = tombstone_hashes or set()
    now = time.time()
    found: list[tuple[str, int, dict]] = []
    for eid in sorted(results):
        rt_map = results[eid]
        if not rt_map:
            continue
        for db_id in sorted(rt_map):
            if db_id in known_ids:
                continue
            handle = rt_map[db_id]
            added = handle.get("added_time")
            if not isinstance(added, (int, float)) or added <= 0:
                continue
            if now - float(added) < ADOPT_MIN_AGE_S:
                continue
            ih = _hash_key(handle.get("info_hash"))
            if int(db_id) in buried_ids or (ih and ih in buried_hashes):
                continue
            if ih and ih in seen_hashes:
                continue
            if ih:
                seen_hashes.add(ih)
            known_ids.add(db_id)
            found.append((eid, int(db_id), handle))
    return found


async def snapshot_once(pool, session_factory, hub=None) -> int:
    """Один проход снимка. Возвращает число обновлённых строк.

    Если передан ``hub`` (WebSocket-хаб, Фаза 7), для раздач, на которые есть активная
    подписка ``torrent:{id}``, публикуем дельту живых полей — чтобы деталь обновлялась
    пушем, а не поллингом. Сборку дельты делаем только для отслеживаемых раздач, поэтому
    на тысячах раздач это почти бесплатно.
    """
    async with session_factory() as session:
        repo = TorrentRepository(session)
        rows = await repo.list_all()
        engine_ids = {r.engine_id for r in rows if r.engine_id}

        async def _fetch(eid: str):
            try:
                return eid, await pool.client_for(eid).list_runtime()
            except Exception:  # noqa: BLE001 — движок недоступен: пропустим его строки
                return eid, None

        results = dict(await asyncio.gather(*(_fetch(e) for e in engine_ids)))
        for eid, rt in results.items():
            engine_health.mark(eid, rt is not None)

        now = datetime.now(timezone.utc)
        updates: list[dict] = []
        status_updates: list[dict] = []
        ws_deltas: dict[int, dict] = {}
        for r in rows:
            rt_map = results.get(r.engine_id)
            if rt_map is None:
                continue  # движок не ответил — сохраняем последнее известное состояние
            h = rt_map.get(r.id)
            if h is None:
                # раздачи нет в рантайме движка — считаем активность нулевой
                up = down = peers = check_rate = 0
                prog = r.progress or 0.0
                upl = r.uploaded_total
                seen = r.uploaded_seen
                sz = r.size
                seeds = r.seeds
                leechers = r.leechers
            else:
                up = int(h.get("upload_rate") or 0)
                down = int(h.get("download_rate") or 0)
                peers = int(h.get("peers") or 0)
                prog = float(h.get("progress") or 0.0)
                # Накапливаем, а не зеркалим: счётчик движка обнуляется при переносе
                # раздачи на другой движок, а «всего отдано» принадлежит раздаче.
                upl, seen = accumulate_uploaded(
                    r.uploaded_total, r.uploaded_seen, h.get("total_uploaded") or 0
                )
                sz = int(h.get("size") or 0) or r.size
                check_rate = int(h.get("check_rate") or 0)
                raw_seeds = h.get("num_seeds") if "num_seeds" in h else None
                seeds = int(raw_seeds) if raw_seeds is not None else r.seeds
                raw_leechers = h.get("num_leechers") if "num_leechers" in h else None
                leechers = int(raw_leechers) if raw_leechers is not None else r.leechers

                # Согласуем статус по рантайму для ВСЕХ раздач (а не только для открытой страницы
                # списка). Иначе импортированные сиды навсегда висят в «downloading» с импорта и
                # счётчики статусов врут. «migrating» не трогаем — он держится до конца переноса.
                if r.status not in MIGRATION_STATUSES:
                    target = status_from_runtime(
                        h.get("runtime_status"), h.get("lt_state"), prog
                    )
                    if target != r.status:
                        status_updates.append({"id": r.id, "status": target})

            changed = (
                up != r.up_rate
                or down != r.down_rate
                or peers != r.peers
                or abs(prog - (r.progress or 0.0)) > 1e-4
                or upl != r.uploaded_total
                or seen != r.uploaded_seen
                or sz != r.size
                or seeds != r.seeds
                or leechers != r.leechers
                or check_rate != int(getattr(r, "check_rate", 0) or 0)
            )
            if changed:
                updates.append(
                    {
                        "id": r.id,
                        "up_rate": up,
                        "down_rate": down,
                        "peers": peers,
                        "progress": prog,
                        "uploaded_total": upl,
                        "uploaded_seen": seen,
                        "size": sz,
                        "seeds": seeds,
                        "leechers": leechers,
                        "check_rate": check_rate,
                        "runtime_at": now,
                    }
                )

            # WS torrent:{id} — единый формат с адресным пуллером (ws_pollers): handle движка
            # в `runtime` + согласованный `status`. Деталь применяет это к живым полям.
            # `total_uploaded` подменяем на накопленный (`upl`), иначе после переноса деталь
            # показывала бы счётчик нового движка, стартовавший с нуля.
            if hub is not None and hub.has_subscribers(f"torrent:{r.id}"):
                payload_rt = h
                if h is not None:
                    payload_rt = {**h, "total_uploaded": upl}
                ws_deltas[r.id] = {"id": r.id, "runtime": payload_rt, "status": r.status}

        for su in status_updates:
            if su["id"] in ws_deltas:
                ws_deltas[su["id"]]["status"] = su["status"]

        await repo.bulk_update_runtime(updates)
        await repo.bulk_update_status(status_updates)
        tomb_ids, tomb_hashes = await repo.tombstones()
        known_ids = {r.id for r in rows}
        known_hashes = {_hash_key(r.info_hash) for r in rows if _hash_key(r.info_hash)}
        for eid, rt_map in results.items():
            if not rt_map:
                continue
            for db_id, handle in list(rt_map.items()):
                if db_id in known_ids:
                    continue
                ih = _hash_key(handle.get("info_hash"))
                buried = int(db_id) in tomb_ids or (
                    bool(ih) and ih in tomb_hashes and ih not in known_hashes
                )
                if not buried:
                    continue
                try:
                    await pool.client_for(eid).remove_from_runtime(int(db_id))
                    log.info(
                        "dropped deleted torrent %s from engine %s",
                        db_id,
                        eid,
                    )
                except Exception as exc:  # noqa: BLE001
                    log.warning(
                        "failed to drop deleted torrent %s from engine %s: %s",
                        db_id,
                        eid,
                        exc,
                    )
                rt_map.pop(db_id, None)
        adopted = 0
        for eid, db_id, handle in adopt_candidates(
            rows,
            results,
            tombstone_ids=tomb_ids,
            tombstone_hashes=tomb_hashes,
        ):
            progress = float(handle.get("progress") or 0.0)
            raw_seeds = handle.get("num_seeds") if "num_seeds" in handle else None
            raw_leechers = handle.get("num_leechers") if "num_leechers" in handle else None
            try:
                async with session.begin_nested():
                    await repo.adopt_missing(
                        torrent_id=db_id,
                        display_name=(str(handle.get("name") or "").strip() or f"#{db_id}"),
                        save_path=str(handle.get("save_path") or ""),
                        info_hash=_hash_key(handle.get("info_hash")) or None,
                        magnet_uri=(str(handle.get("magnet_uri") or "").strip() or None),
                        engine_id=eid,
                        status=status_from_runtime(
                            handle.get("runtime_status"), handle.get("lt_state"), progress
                        ),
                        size=int(handle.get("size") or 0),
                        progress=progress,
                        up_rate=int(handle.get("upload_rate") or 0),
                        down_rate=int(handle.get("download_rate") or 0),
                        peers=int(handle.get("peers") or 0),
                        seeds=int(raw_seeds) if raw_seeds is not None else None,
                        leechers=int(raw_leechers) if raw_leechers is not None else None,
                        check_rate=int(handle.get("check_rate") or 0),
                    )
                adopted += 1
            except IntegrityError:
                continue
        if adopted:
            log.info(
                "catalog adopt: restored %s torrent(s) present on an engine but missing from the database",
                adopted,
            )
        await session.commit()

        if hub is not None and ws_deltas:
            for tid, payload in ws_deltas.items():
                await hub.publish(f"torrent:{tid}", payload)

        return len(updates) + len(status_updates) + adopted


async def runtime_snapshot_loop(pool, session_factory, hub=None) -> None:
    interval = snapshot_interval()
    if interval <= 0:
        log.info("runtime snapshot loop disabled (interval=0)")
        return
    log.info("runtime snapshot loop started (interval=%ss)", interval)
    try:
        while True:
            await asyncio.sleep(interval)
            try:
                n = await snapshot_once(pool, session_factory, hub=hub)
                if n:
                    log.debug("runtime snapshot: updated %s rows", n)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("runtime snapshot failed: %s", exc)
            # Агрегаты сессии для верхней панели (WS-канал `stats`) публикует лёгкий цикл
            # ws_pollers (каждые ~4с, только session_stats_all) — не зависит от тяжёлого
            # полного снапшота рантайма, который на больших инсталляциях идёт дольше интервала.
    except asyncio.CancelledError:
        raise

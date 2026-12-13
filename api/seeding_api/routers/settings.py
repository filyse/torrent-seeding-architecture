import httpx
from fastapi import APIRouter, Depends, HTTPException

from seeding_api.announce_policy import AnnounceUrlError, load_announce_url, save_announce_url
from seeding_api.auth import Principal, require_admin
from seeding_api.deps import DbSession, EnginePoolDep
from seeding_api.net_policy import load_net_policy, save_net_policy
from seeding_api.schemas import (
    AnnounceSettingsIn,
    AnnounceSettingsOut,
    NetSettingsIn,
    NetSettingsOut,
    UnchokeSettingsIn,
    UnchokeSettingsOut,
    UploadLimitsIn,
    UploadLimitsOut,
    WorkQueuesIn,
    WorkQueuesOut,
)
from seeding_api.unchoke_policy import load_unchoke_policy, save_unchoke_policy
from seeding_api.upload_limits import load_upload_limits, save_upload_limits
from seeding_api.work_limits import load_work_limits, save_work_limits

router = APIRouter()


@router.get("/settings/net", response_model=NetSettingsOut)
async def get_net_settings(session: DbSession):
    return NetSettingsOut(**(await load_net_policy(session)))


@router.post("/settings/net", response_model=NetSettingsOut)
async def set_net_settings(body: NetSettingsIn, session: DbSession, pool: EnginePoolDep):
    """Глобальная политика DHT/PEX/LSD: сохраняем в БД и сразу рассылаем на все движки.

    DHT/LSD — настройки сессии libtorrent; PEX эмулируется per-torrent флагами (в lt 2.0
    глобального переключателя сессии для PEX нет). Значения переживают перезапуск движка —
    переприменяются при его саморегистрации."""
    current = await load_net_policy(session)
    merged = {
        "dht": body.dht if body.dht is not None else current["dht"],
        "pex": body.pex if body.pex is not None else current["pex"],
        "lsd": body.lsd if body.lsd is not None else current["lsd"],
    }
    saved = await save_net_policy(session, merged)
    await session.commit()

    applied = 0
    errors = 0
    for spec in pool.specs:
        try:
            await pool.client_for(spec.id).set_net_settings(
                saved["dht"], saved["pex"], saved["lsd"]
            )
            applied += 1
        except (KeyError, httpx.HTTPError):
            errors += 1

    return NetSettingsOut(**saved, applied=applied, errors=errors)


@router.get("/settings/announce", response_model=AnnounceSettingsOut)
async def get_announce_settings(session: DbSession):
    return AnnounceSettingsOut(announce_url=await load_announce_url(session))


@router.post("/settings/announce", response_model=AnnounceSettingsOut)
async def set_announce_settings(body: AnnounceSettingsIn, session: DbSession, pool: EnginePoolDep):
    """Анонсер для следующих .torrent. Пустая строка — не писать трекер.

    Значение сразу уходит на движки. Уже собранные файлы не меняются.
    """
    current = await load_announce_url(session)
    try:
        saved = current if body.announce_url is None else await save_announce_url(
            session, body.announce_url
        )
    except AnnounceUrlError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await session.commit()

    applied = 0
    errors = 0
    for spec in pool.specs:
        try:
            await pool.client_for(spec.id).set_announce_url(saved)
            applied += 1
        except (KeyError, httpx.HTTPError):
            errors += 1
    return AnnounceSettingsOut(announce_url=saved, applied=applied, errors=errors)


@router.get("/settings/unchoke", response_model=UnchokeSettingsOut)
async def get_unchoke_settings(session: DbSession):
    return UnchokeSettingsOut(**(await load_unchoke_policy(session)))


@router.post("/settings/unchoke", response_model=UnchokeSettingsOut)
async def set_unchoke_settings(body: UnchokeSettingsIn, session: DbSession, pool: EnginePoolDep):
    """Сколько пиров кормить сразу. Откат: 8 слотов и fastest_upload."""
    current = await load_unchoke_policy(session)
    merged = {
        "unchoke_slots_limit": (
            body.unchoke_slots_limit
            if body.unchoke_slots_limit is not None
            else current["unchoke_slots_limit"]
        ),
        "seed_choking_algorithm": (
            body.seed_choking_algorithm
            if body.seed_choking_algorithm is not None
            else current["seed_choking_algorithm"]
        ),
    }
    saved = await save_unchoke_policy(session, merged)
    await session.commit()

    applied = 0
    errors = 0
    for spec in pool.specs:
        try:
            await pool.client_for(spec.id).set_unchoke_settings(
                saved["unchoke_slots_limit"], saved["seed_choking_algorithm"]
            )
            applied += 1
        except (KeyError, httpx.HTTPError):
            errors += 1

    return UnchokeSettingsOut(**saved, applied=applied, errors=errors)


@router.get("/settings/upload", response_model=UploadLimitsOut)
async def get_upload_limits(session: DbSession):
    return UploadLimitsOut(**(await load_upload_limits(session)))


@router.post("/settings/upload", response_model=UploadLimitsOut)
async def set_upload_limits(
    body: UploadLimitsIn,
    session: DbSession,
    _: Principal = Depends(require_admin),
):
    current = await load_upload_limits(session)
    merged = {
        "max_parallel_uploads": (
            body.max_parallel_uploads
            if body.max_parallel_uploads is not None
            else current["max_parallel_uploads"]
        ),
        "chunk_concurrency": (
            body.chunk_concurrency
            if body.chunk_concurrency is not None
            else current["chunk_concurrency"]
        ),
    }
    saved = await save_upload_limits(session, merged)
    await session.commit()
    return UploadLimitsOut(**saved)


@router.get("/settings/work-queues", response_model=WorkQueuesOut)
async def get_work_queues(session: DbSession):
    return WorkQueuesOut(**(await load_work_limits(session)))


@router.post("/settings/work-queues", response_model=WorkQueuesOut)
async def set_work_queues(
    body: WorkQueuesIn,
    session: DbSession,
    pool: EnginePoolDep,
    _: Principal = Depends(require_admin),
):
    """Очереди. Перенос живёт в API. Лимит хеша и лимит диска уходят на движки."""
    current = await load_work_limits(session)
    merged = {
        "migrate_per_engine": (
            body.migrate_per_engine
            if body.migrate_per_engine is not None
            else current["migrate_per_engine"]
        ),
        "hash_per_engine": (
            body.hash_per_engine
            if body.hash_per_engine is not None
            else current["hash_per_engine"]
        ),
        "disk_per_engine": (
            body.disk_per_engine
            if body.disk_per_engine is not None
            else current["disk_per_engine"]
        ),
    }
    saved = await save_work_limits(session, merged)
    await session.commit()

    applied = 0
    errors = 0
    for spec in pool.specs:
        try:
            client = pool.client_for(spec.id)
            await client.set_hash_limit(saved["hash_per_engine"])
            await client.set_disk_limit(saved["disk_per_engine"])
            applied += 1
        except (KeyError, httpx.HTTPError):
            errors += 1
    return WorkQueuesOut(**saved, applied=applied, errors=errors)

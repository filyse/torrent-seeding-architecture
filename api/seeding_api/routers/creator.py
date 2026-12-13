"""Создание торрентов из контента на дисках движков.

Оркестратор проксирует к внутреннему API движка (создание/статус/отмена/байты) и
переиспользует существующий upload-pipeline для постановки созданного торрента на
раздачу (режим «создать и раздавать»).
"""

import asyncio
import os
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response
from seeding_db.repository import TorrentRepository

from seeding_api.auth import Principal, require_auth
from seeding_api.catalog_client import catalog_client_for_principal
from seeding_api.catalog_publish import publish_folder
from seeding_api.deps import DbSession, EnginePoolDep
from seeding_api.engine_client import EngineClient
from seeding_api.kafka_notify import publish_creator_deleted_async
from seeding_api.routers.engines import _require_register_key
from seeding_api.schemas import (
    CreatorBrowseItem,
    CreatorDeletedBatchIn,
    CreatorSeedIn,
    CreatorSeedOut,
    CreatorTaskCreate,
    CreatorTaskOut,
)
from seeding_api.seed_place import matching_seeds, place_created_seed

router = APIRouter()
public_router = APIRouter()


def _client(pool: EnginePoolDep, engine_id: str) -> EngineClient:
    try:
        return pool.client_for(engine_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=f"unknown engine_id: {engine_id}") from exc


def _task_out(engine_id: str, data: dict) -> CreatorTaskOut:
    return CreatorTaskOut.model_validate({**data, "engine_id": engine_id})


@router.get("/browse", response_model=list[CreatorBrowseItem])
async def creator_browse(
    pool: EnginePoolDep,
    engine_id: str = Query(..., min_length=1),
    path: str = Query(""),
):
    client = _client(pool, engine_id)
    try:
        items = await client.browse(path)
    except httpx.HTTPStatusError as exc:
        raise HTTPException(status_code=exc.response.status_code, detail="browse failed") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    return [CreatorBrowseItem.model_validate(i) for i in items]


@router.get("/tasks", response_model=list[CreatorTaskOut])
async def list_tasks(pool: EnginePoolDep):
    """Очередь создания: агрегирует задачи со всех движков (свежие сверху).

    Движки опрашиваются ПАРАЛЛЕЛЬНО (asyncio.gather): один занятый HDD-движок больше
    не тормозит обновление всей очереди в UI."""

    async def _fetch(engine_id: str) -> list[CreatorTaskOut]:
        try:
            client = pool.client_for(engine_id)
        except KeyError:
            return []
        try:
            tasks = await client.list_create_tasks()
        except httpx.HTTPError:
            return []
        return [_task_out(engine_id, data) for data in tasks]

    results = await asyncio.gather(*[_fetch(spec.id) for spec in pool.specs])
    out: list[CreatorTaskOut] = [task for sub in results for task in sub]
    out.sort(key=lambda t: t.updated_at, reverse=True)
    return out


@router.post("/tasks", response_model=CreatorTaskOut)
async def create_task(body: CreatorTaskCreate, pool: EnginePoolDep):
    client = _client(pool, body.engine_id)
    try:
        data = await client.create_torrent_task(body.source_path, body.skip_episode_check)
    except httpx.HTTPStatusError as exc:
        detail = "create failed"
        try:
            payload = exc.response.json()
            detail = payload.get("detail", detail)
        except Exception:  # noqa: BLE001
            pass
        raise HTTPException(status_code=exc.response.status_code, detail=detail) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    return _task_out(body.engine_id, data)


@router.get("/tasks/{engine_id}/{task_id}", response_model=CreatorTaskOut)
async def get_task(engine_id: str, task_id: int, pool: EnginePoolDep):
    client = _client(pool, engine_id)
    try:
        data = await client.get_create_task(task_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if data is None:
        raise HTTPException(status_code=404, detail="task not found")
    return _task_out(engine_id, data)


@router.post("/tasks/{engine_id}/{task_id}/cancel")
async def cancel_task(engine_id: str, task_id: int, pool: EnginePoolDep):
    client = _client(pool, engine_id)
    try:
        ok = await client.cancel_create_task(task_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if not ok:
        raise HTTPException(status_code=404, detail="task not found or not cancellable")
    return {"ok": True}


@router.delete("/tasks/{engine_id}/{task_id}")
async def delete_task(engine_id: str, task_id: int, pool: EnginePoolDep):
    """Удалить задачу создания из очереди движка (и её .torrent из памяти)."""
    client = _client(pool, engine_id)
    try:
        ok = await client.delete_create_task(task_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if not ok:
        raise HTTPException(status_code=404, detail="task not found")
    await publish_creator_deleted_async(engine_id, task_id, reason="deleted")
    return {"ok": True}


@public_router.post("/events/deleted")
async def creator_deleted_from_engine(
    body: CreatorDeletedBatchIn,
    x_register_key: str | None = Header(None, alias="X-Register-Key"),
):
    """TTL-reaper движка: задача стёрта из RAM, оркестратор шлёт событие в Kafka."""
    _require_register_key(x_register_key)
    published = 0
    for item in body.tasks:
        if await publish_creator_deleted_async(
            body.engine_id,
            item.id,
            reason=item.reason or "ttl",
            name=item.name,
            source_path=item.source_path,
        ):
            published += 1
    return {"ok": True, "published": published}


@router.get("/tasks/{engine_id}/{task_id}/download")
async def download_task(engine_id: str, task_id: int, pool: EnginePoolDep):
    client = _client(pool, engine_id)
    try:
        task = await client.get_create_task(task_id)
        if task is None:
            raise HTTPException(status_code=404, detail="task not found")
        payload = await client.get_created_torrent_bytes(task_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if not payload:
        raise HTTPException(status_code=409, detail="torrent not ready")
    name = (task.get("name") or "download").strip() or "download"
    filename = f"{name}.torrent"
    try:
        filename.encode("ascii")
        disp = f'attachment; filename="{filename}"'
    except UnicodeEncodeError:
        disp = f"attachment; filename=\"download.torrent\"; filename*=UTF-8''{quote(filename)}"
    return Response(
        content=payload,
        media_type="application/x-bittorrent",
        headers={"Content-Disposition": disp},
    )


@router.post("/tasks/{engine_id}/{task_id}/seed", response_model=CreatorSeedOut, status_code=201)
async def seed_task(
    engine_id: str,
    task_id: int,
    body: CreatorSeedIn,
    session: DbSession,
    pool: EnginePoolDep,
    principal: Principal = Depends(require_auth),
):
    client = _client(pool, engine_id)
    try:
        task = await client.get_create_task(task_id)
        if task is None:
            raise HTTPException(status_code=404, detail="task not found")
        if task.get("status") != "completed":
            raise HTTPException(status_code=409, detail="task is not completed")
        payload = await client.get_created_torrent_bytes(task_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if not payload:
        raise HTTPException(status_code=409, detail="torrent not ready")

    save_path = str(task.get("save_path") or "").strip()
    if not save_path:
        raise HTTPException(status_code=409, detail="task has no save_path")
    folder_name = str(task.get("name") or "").strip() or os.path.basename(save_path)
    display_name = body.display_name.strip() or folder_name

    repo = TorrentRepository(session)
    named = await repo.find_by_display_names([folder_name, f"{folder_name}.torrent"])
    existing = matching_seeds(named, engine_id, folder_name)
    label = body.label.strip() or (existing[0].label if existing else "")
    # Сначала каталог. Иначе движок анонсит новый хеш, трекер его ещё не знает,
    # и после этого отказа libtorrent сам больше не спрашивает.
    catalog = await publish_folder(
        folder_name=folder_name,
        torrent_bytes=payload,
        client=await catalog_client_for_principal(session, principal),
    )
    try:
        row = await place_created_seed(
            session,
            pool,
            existing=existing,
            payload=payload,
            save_path=save_path,
            engine_id=engine_id,
            display_name=display_name or os.path.basename(save_path),
            label=label,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    out = CreatorSeedOut.model_validate(row)
    return out.model_copy(
        update={
            "catalog_action": catalog.action,
            "catalog_note": catalog.note,
            "catalog_warn": catalog.warn,
            "catalog_freshened": catalog.freshened,
        }
    )

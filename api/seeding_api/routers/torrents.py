import asyncio
import logging
import os
import re
import time
from urllib.parse import quote

import httpx
from fastapi import APIRouter, File, Form, HTTPException, Query, Request, Response, UploadFile
from seeding_db.engine_registry import normalize_save_path
from seeding_db.models import MIGRATION_STATUSES, TorrentStatus
from seeding_db.repository import MigrationRepository, TorrentRepository
from sqlalchemy.exc import IntegrityError

from seeding_api import dup_guard, engine_health
from seeding_api.deps import DbSession, EnginePoolDep
from seeding_api.migrate import cancel_migration, launch_migration
from seeding_api.runtime_sync import apply_uploaded_carry, merge_runtime_into_row, runtime_from_snapshot
from seeding_api.schemas import (
    BatchUploadItem,
    BatchUploadResult,
    BulkIdsIn,
    BulkLabelIn,
    FilePrioritiesIn,
    LimitsIn,
    PrivateIn,
    TorrentCreate,
    TorrentDetailOut,
    TorrentFacetsOut,
    TorrentFileOut,
    TorrentOut,
    TorrentPageOut,
    TorrentPatch,
    TorrentTrackerOut,
    TorrentUrlCreate,
    TrackerAddIn,
    UpdateMatchItem,
    UpdateMatchRequest,
    UpdateMatchResult,
)
from seeding_api.seed_place import place_created_seed

log = logging.getLogger(__name__)

router = APIRouter()


_UNSAFE_FILENAME = re.compile(r'[/\\:"\x00-\x1f]+')


def _torrent_download_name(display_name: str | None, torrent_id: int) -> str:
    raw = (display_name or "").strip() or f"torrent-{torrent_id}"
    if raw.lower().endswith(".torrent"):
        raw = raw[: -len(".torrent")]
    raw = _UNSAFE_FILENAME.sub("_", raw).strip(" ._") or f"torrent-{torrent_id}"
    return raw


def _torrent_attachment(filename: str) -> str:
    if not filename.lower().endswith(".torrent"):
        filename = f"{filename}.torrent"
    try:
        filename.encode("ascii")
        return f'attachment; filename="{filename}"'
    except UnicodeEncodeError:
        return f"attachment; filename=\"download.torrent\"; filename*=UTF-8''{quote(filename)}"


def _require_engine_for_delete() -> bool:
    """Если True — при ошибке HTTP к движку DELETE возвращает 502, строка в БД не трогается."""
    v = os.getenv("SEEDING_REQUIRE_ENGINE_FOR_DELETE", "").strip().lower()
    return v in ("1", "true", "yes")


def _resolve_target(pool, engine_id: str | None, save_path: str | None) -> tuple[str, str]:
    """Куда класть торрент: либо явный engine_id (UI выбирает движок, путь = его storage_prefix),
    либо save_path со строгим матчингом префикса. Возвращает (engine_id, save_path).

    Никакого молчаливого дефолта: если путь относительный или не принадлежит ни одному движку —
    явная 422, чтобы торрент не «уехал» не туда."""
    eid = (engine_id or "").strip()
    if eid:
        spec = pool.spec(eid)
        if spec is None:
            raise HTTPException(status_code=422, detail=f"unknown engine_id: {eid}")
        return spec.id, spec.normalized_prefix()
    sp = (save_path or "").strip()
    if not sp:
        raise HTTPException(status_code=422, detail="engine_id or save_path is required")
    norm = normalize_save_path(sp)
    if not norm.startswith("/"):
        raise HTTPException(
            status_code=422,
            detail="save_path must be absolute (start with '/') or pass engine_id",
        )
    matched = pool.match_engine_id(norm)
    if matched is None:
        prefixes = ", ".join(s.normalized_prefix() for s in pool.specs)
        raise HTTPException(
            status_code=422,
            detail=f"save_path '{norm}' does not belong to any engine (prefixes: {prefixes}); pass engine_id",
        )
    return matched, norm


async def _reject_if_duplicate(session, pool, info_hash: str | None, engine_id: str | None) -> None:
    """409 с понятным текстом, если торрент с этим info_hash уже есть в каталоге или на движке."""
    hit = await dup_guard.find_duplicate(session, pool, info_hash, prefer_engine=engine_id)
    if hit is not None:
        raise HTTPException(status_code=409, detail=hit.message())


async def _duplicate_after_integrity_error(session, pool, info_hash: str | None) -> HTTPException:
    """Гонка двух одинаковых добавлений: уникальный ключ info_hash не дал вставить вторую строку."""
    await session.rollback()
    engine = None
    ih = dup_guard.normalize_info_hash(info_hash)
    if ih:
        row = await TorrentRepository(session).get_by_info_hash_ci(ih)
        if row is not None:
            engine = row.engine_id
    return HTTPException(status_code=409, detail=dup_guard.duplicate_message(engine))


@router.get("", response_model=TorrentPageOut)
async def list_torrents(
    session: DbSession,
    pool: EnginePoolDep,
    q: str | None = Query(None, description="Поиск по имени/метке/hash"),
    status: str | None = Query(None, description="Фильтр по статусу"),
    label: str | None = Query(None, description="Фильтр по метке"),
    engine_id: str | None = Query(None, description="Фильтр по движку"),
    state: str | None = Query(
        None,
        description="active|peers|idle|incomplete|error|migrating|migrate_queued|engine_offline",
    ),
    sort: str = Query("name", description="name|added|up|down|peers|seeds|uploaded|ratio|size|progress|engine|label|status"),
    limit: int = Query(50, ge=1, le=250),
    offset: int = Query(0, ge=0),
    live: bool = Query(
        False,
        description="Подтянуть рантайм с движков. По умолчанию — снимок из БД (быстрый список/поиск).",
    ),
):
    """Постраничный список раздач. Фильтр/сортировка/пагинация — на стороне БД.

    По умолчанию цифры берём из снимка, который пишет фоновый воркер: не обходим движки
    на каждый запрос (иначе поиск и поллинг тянут полный /internal/v1/torrents с каждого
    движка страницы). ``live=1`` — прежний путь, если нужны секундные значения."""
    repo = TorrentRepository(session)
    offline = engine_health.offline_engines()
    rows, total = await repo.list_page(
        offline_engines=offline,
        q=q,
        status=status,
        label=label,
        engine_id=engine_id,
        state=state,
        sort=sort,
        limit=limit,
        offset=offset,
    )

    runtime_by_engine: dict[str, dict[int, dict]] = {}
    if live:
        engine_ids = {row.engine_id for row in rows if row.engine_id}

        async def _fetch(eid: str) -> tuple[str, dict[int, dict]]:
            try:
                return eid, await pool.client_for(eid).list_runtime()
            except (httpx.HTTPError, KeyError):
                return eid, {}

        fetched = await asyncio.gather(*(_fetch(eid) for eid in engine_ids))
        runtime_by_engine = dict(fetched)

    items: list[TorrentDetailOut] = []
    runtimes: list[dict | None] = []
    for row in rows:
        if live:
            runtime = runtime_by_engine.get(row.engine_id, {}).get(row.id)
            merged = await merge_runtime_into_row(repo, row, runtime)
            runtime = apply_uploaded_carry(row, runtime) or runtime_from_snapshot(row)
            status = merged
        else:
            runtime = runtime_from_snapshot(row)
            status = row.status
        data = TorrentOut.model_validate(row).model_dump()
        data["status"] = status
        data["runtime"] = runtime
        data["engine_online"] = row.engine_id not in offline
        items.append(TorrentDetailOut.model_validate(data))
        runtimes.append(runtime)

    # live=1: страница выбрана по снимку, а цифры — с движка. До-сортируем страницу,
    # чтобы порядок совпал с показанными числами. Для снимка порядок уже из БД.
    live_key = {
        "up": "upload_rate",
        "down": "download_rate",
        "peers": "peers",
        "uploaded": "total_uploaded",
        "progress": "progress",
        "ratio": "ratio",
        "size": "size",
        "seeds": "num_seeds",
    }.get(sort)
    if live and live_key is not None:
        paired = sorted(
            zip(runtimes, items),
            key=lambda pair: float((pair[0] or {}).get(live_key) or 0),
            reverse=True,
        )
        items = [it for _, it in paired]

    return TorrentPageOut(items=items, total=total, limit=limit, offset=offset)


@router.get("/facets", response_model=TorrentFacetsOut)
async def torrents_facets(response: Response, session: DbSession):
    """Счётчики для подписи количества у вариантов фильтров (статус/метка/движок/состояние).
    Считаются по каталогу. Снимок рантайма дописывает раздачи, которые уже есть на
    движке, но строки в каталоге нет. Ответ не кэшируется: счётчики должны
    меняться сразу после добавления."""
    response.headers["Cache-Control"] = "no-store"
    return await TorrentRepository(session).facets(
        offline_engines=engine_health.offline_engines()
    )


@router.post("", response_model=TorrentOut, status_code=201)
async def create_torrent(body: TorrentCreate, session: DbSession, pool: EnginePoolDep):
    if not body.magnet_uri.startswith("magnet:"):
        raise HTTPException(status_code=422, detail="magnet_uri must start with magnet:")
    engine_id, sp = _resolve_target(pool, body.engine_id, body.save_path)
    info_hash = dup_guard.info_hash_from_magnet(body.magnet_uri)
    await _reject_if_duplicate(session, pool, info_hash, engine_id)
    repo = TorrentRepository(session)
    try:
        row = await repo.create(
            display_name=body.display_name,
            save_path=sp,
            magnet_uri=body.magnet_uri,
            engine_id=engine_id,
            label=body.label.strip(),
            info_hash=info_hash,
        )
    except IntegrityError:
        raise await _duplicate_after_integrity_error(session, pool, info_hash) from None
    await session.flush()
    await session.refresh(row)
    try:
        await pool.client_for(engine_id).register_torrent(row.id, body.magnet_uri, row.save_path)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    await repo.update_status(row.id, TorrentStatus.downloading.value)
    await session.refresh(row)
    return row


@router.post("/upload", response_model=TorrentOut, status_code=201)
async def upload_torrent_file(
    session: DbSession,
    pool: EnginePoolDep,
    torrent_file: UploadFile = File(...),
    save_path: str = Form(""),
    engine_id: str = Form(""),
    display_name: str = Form(""),
    label: str = Form(""),
    seed_mode: bool = Form(False),
):
    filename = (torrent_file.filename or "").strip()
    if not filename.lower().endswith(".torrent"):
        raise HTTPException(status_code=422, detail="only .torrent files are supported")
    payload = await torrent_file.read()
    if not payload:
        raise HTTPException(status_code=422, detail="torrent file is empty")

    engine_id, sp = _resolve_target(pool, engine_id, save_path)
    info_hash = dup_guard.info_hash_from_torrent_bytes(payload)
    await _reject_if_duplicate(session, pool, info_hash, engine_id)
    repo = TorrentRepository(session)
    try:
        row = await repo.create(
            display_name=display_name.strip() or filename,
            save_path=sp,
            magnet_uri=None,
            engine_id=engine_id,
            label=label.strip(),
            info_hash=info_hash,
        )
    except IntegrityError:
        raise await _duplicate_after_integrity_error(session, pool, info_hash) from None
    await session.flush()
    await session.refresh(row)
    try:
        await pool.client_for(engine_id).register_torrent_file(
            row.id, payload, row.save_path, seed_mode=seed_mode
        )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await repo.update_status(row.id, TorrentStatus.downloading.value)
    await session.refresh(row)
    return row


@router.post("/upload-batch", response_model=BatchUploadResult, status_code=201)
async def upload_torrent_files(
    session: DbSession,
    pool: EnginePoolDep,
    torrent_files: list[UploadFile] = File(...),
    save_path: str = Form(""),
    engine_id: str = Form(""),
    label: str = Form(""),
):
    """Мульти-загрузка: несколько .torrent за один запрос. Отчёт по каждому файлу;
    сбой одного файла не отменяет остальные (частичный успех допустим)."""
    if not torrent_files:
        raise HTTPException(status_code=422, detail="no files provided")

    engine_id, sp = _resolve_target(pool, engine_id, save_path)
    repo = TorrentRepository(session)
    client = pool.client_for(engine_id)

    items: list[BatchUploadItem] = []
    ok = 0
    duplicates = 0
    seen_hashes: dict[str, str] = {}
    started = time.perf_counter()
    lookup_seconds = 0.0
    batch_hashes = {}
    for spec in pool.specs:
        cached = pool.client_for(spec.id).recent_hashes()
        if cached is not None:
            batch_hashes[spec.id] = cached
    cached_engines = len(batch_hashes)
    for uf in torrent_files:
        filename = (uf.filename or "").strip()
        try:
            if not filename.lower().endswith(".torrent"):
                raise ValueError("only .torrent files are supported")
            payload = await uf.read()
            if not payload:
                raise ValueError("torrent file is empty")

            display_name = filename[: -len(".torrent")] or filename
            info_hash = dup_guard.info_hash_from_torrent_bytes(payload)
            if info_hash and info_hash in seen_hashes:
                duplicates += 1
                items.append(
                    BatchUploadItem(
                        filename=filename,
                        ok=False,
                        duplicate=True,
                        error=f"Такой же торрент уже есть в этой загрузке ({seen_hashes[info_hash]})",
                    )
                )
                continue
            lookup_start = time.perf_counter()
            hit = await dup_guard.find_duplicate(
                session, pool, info_hash, prefer_engine=engine_id, batch_hashes=batch_hashes
            )
            lookup_seconds += time.perf_counter() - lookup_start
            if hit is not None:
                duplicates += 1
                if info_hash:
                    seen_hashes.setdefault(info_hash, filename)
                items.append(
                    BatchUploadItem(
                        filename=filename,
                        ok=False,
                        duplicate=True,
                        engine_id=hit.engine_id,
                        error=hit.message(),
                    )
                )
                continue
            try:
                async with session.begin_nested():
                    row = await repo.create(
                        display_name=display_name,
                        save_path=sp,
                        magnet_uri=None,
                        engine_id=engine_id,
                        label=label.strip(),
                        info_hash=info_hash,
                    )
            except IntegrityError:
                duplicates += 1
                owner = await repo.get_by_info_hash_ci(info_hash) if info_hash else None
                items.append(
                    BatchUploadItem(
                        filename=filename,
                        ok=False,
                        duplicate=True,
                        engine_id=owner.engine_id if owner is not None else None,
                        error=dup_guard.duplicate_message(owner.engine_id if owner is not None else None),
                    )
                )
                continue
            await session.refresh(row)
            try:
                await client.register_torrent_file(row.id, payload, row.save_path)
            except (httpx.HTTPError, ValueError):
                # не оставляем «осиротевшую» строку в БД, если движок не принял файл
                await repo.delete(row.id)
                raise
            await repo.update_status(row.id, TorrentStatus.downloading.value)
            if info_hash:
                seen_hashes[info_hash] = filename
            items.append(
                BatchUploadItem(filename=filename, ok=True, id=row.id, display_name=display_name)
            )
            ok += 1
        except (ValueError, httpx.HTTPError) as exc:
            detail = str(exc).strip() or exc.__class__.__name__
            items.append(BatchUploadItem(filename=filename or "(без имени)", ok=False, error=detail))

    log.info(
        "upload-batch files=%d ok=%d duplicates=%d engines=%d cached=%d lookup_ms=%.1f total_ms=%.1f",
        len(torrent_files), ok, duplicates, len(batch_hashes), cached_engines, lookup_seconds * 1000,
        (time.perf_counter() - started) * 1000,
    )
    failed = len(torrent_files) - ok
    if ok == 0 and duplicates > 0 and duplicates == failed:
        # Все файлы пакета — дубли: отвечаем 409, чтобы интерфейс показал предупреждение.
        lines = [f"{i.filename}: {i.error}" for i in items if not i.ok]
        detail = lines[0].split(": ", 1)[1] if len(lines) == 1 else "Все торренты уже добавлены\n" + "\n".join(lines)
        raise HTTPException(status_code=409, detail=detail)
    return BatchUploadResult(
        total=len(torrent_files), ok=ok, failed=failed, duplicates=duplicates, items=items
    )


def _norm_torrent_name(name: str) -> str:
    """Нормализация имени для сопоставления: убрать суффикс .torrent, обрезать, lower()."""
    n = (name or "").strip()
    if n.lower().endswith(".torrent"):
        n = n[: -len(".torrent")]
    return n.strip().lower()


@router.post("/update/match", response_model=UpdateMatchResult)
async def match_for_update(body: UpdateMatchRequest, session: DbSession):
    """По именам новых .torrent найти существующие раздачи-кандидаты для замены
    (точное совпадение display_name без учёта регистра, с .torrent и без)."""
    repo = TorrentRepository(session)
    variants: set[str] = set()
    keyed: list[tuple[str, str]] = []
    for fn in body.filenames:
        k = _norm_torrent_name(fn)
        keyed.append((fn, k))
        if k:
            variants.add(k)
            variants.add(k + ".torrent")
    rows = await repo.find_by_display_names(list(variants))
    by_key: dict[str, list] = {}
    for r in rows:
        by_key.setdefault(_norm_torrent_name(r.display_name), []).append(r)
    items = [
        UpdateMatchItem(
            filename=fn,
            candidates=[TorrentOut.model_validate(c) for c in by_key.get(k, [])],
        )
        for fn, k in keyed
    ]
    return UpdateMatchResult(items=items)


@router.post("/{torrent_id}/replace", response_model=TorrentOut)
async def replace_torrent(
    torrent_id: int,
    session: DbSession,
    pool: EnginePoolDep,
    torrent_file: UploadFile = File(...),
    display_name: str = Form(""),
    label: str = Form(""),
):
    """Заменить существующую раздачу новым .torrent, сохранив движок/путь и контент.

    Сценарий «новая серия в сезонном паке»: старая раздача снимается с раздачи БЕЗ
    удаления файлов, новый .torrent добавляется в тот же путь с recheck — уже скачанные
    серии засчитываются, докачивается только новое, затем встаёт на раздачу. Движок и
    путь наследуются от заменяемой раздачи (выбирать вручную не нужно)."""
    started = time.perf_counter()
    filename = (torrent_file.filename or "").strip()
    if not filename.lower().endswith(".torrent"):
        raise HTTPException(status_code=422, detail="only .torrent files are supported")
    payload = await torrent_file.read()
    if not payload:
        raise HTTPException(status_code=422, detail="torrent file is empty")

    repo = TorrentRepository(session)
    old = await repo.get_by_id(torrent_id)
    if old is None:
        raise HTTPException(status_code=404, detail="torrent not found")

    new_label = label.strip() or old.label
    new_display = display_name.strip() or (filename[: -len(".torrent")] or filename)
    # Снять старую без удаления серий и поставить новый файл на тот же путь.
    # seed_mode выключен: проверка засчитывает уже скачанные серии.
    try:
        return await place_created_seed(
            session,
            pool,
            existing=[old],
            payload=payload,
            save_path=old.save_path,
            engine_id=old.engine_id,
            display_name=new_display,
            label=new_label,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    finally:
        log.info("replace id=%d total_ms=%.1f", torrent_id, (time.perf_counter() - started) * 1000)


@router.post("/url", response_model=TorrentOut, status_code=201)
async def create_torrent_from_url(body: TorrentUrlCreate, session: DbSession, pool: EnginePoolDep):
    url = body.url.strip()
    if not url.lower().startswith(("http://", "https://")):
        raise HTTPException(status_code=422, detail="url must be http or https")
    engine_id, sp = _resolve_target(pool, body.engine_id, body.save_path)
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(60.0), follow_redirects=True) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            payload = resp.content
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"failed to fetch torrent: {exc}") from exc
    if not payload or len(payload) < 20:
        raise HTTPException(status_code=422, detail="downloaded file is empty or too small")
    if not payload.lstrip().startswith(b"d"):
        raise HTTPException(status_code=422, detail="url did not return a valid .torrent file")

    name = body.display_name.strip()
    if not name:
        from urllib.parse import unquote, urlparse

        path = urlparse(url).path
        name = unquote(path.rsplit("/", 1)[-1]) if path else "torrent"
        if name.lower().endswith(".torrent"):
            name = name[: -len(".torrent")]

    info_hash = dup_guard.info_hash_from_torrent_bytes(payload)
    await _reject_if_duplicate(session, pool, info_hash, engine_id)
    repo = TorrentRepository(session)
    try:
        row = await repo.create(
            display_name=name,
            save_path=sp,
            magnet_uri=None,
            engine_id=engine_id,
            label=body.label.strip(),
            info_hash=info_hash,
        )
    except IntegrityError:
        raise await _duplicate_after_integrity_error(session, pool, info_hash) from None
    await session.flush()
    await session.refresh(row)
    try:
        await pool.client_for(engine_id).register_torrent_file(row.id, payload, row.save_path)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await repo.update_status(row.id, TorrentStatus.downloading.value)
    await session.refresh(row)
    return row


@router.post("/bulk/pause")
async def bulk_pause(body: BulkIdsIn, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    rows = await repo.get_by_ids(body.ids)
    ok, fail = 0, 0
    for row in rows:
        try:
            await pool.client_for_row(row).pause(row.id)
            await repo.update_status(row.id, TorrentStatus.paused.value)
            ok += 1
        except httpx.HTTPError:
            fail += 1
    return {"ok": ok, "fail": fail}


@router.post("/bulk/resume")
async def bulk_resume(body: BulkIdsIn, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    rows = await repo.get_by_ids(body.ids)
    ok, fail = 0, 0
    for row in rows:
        try:
            await pool.client_for_row(row).resume(row.id)
            await repo.update_status(row.id, TorrentStatus.downloading.value)
            ok += 1
        except httpx.HTTPError:
            fail += 1
    return {"ok": ok, "fail": fail}


@router.post("/bulk/label")
async def bulk_label(body: BulkLabelIn, session: DbSession):
    """Массовое назначение метки выбранным раздачам (пустая строка — снять метку)."""
    repo = TorrentRepository(session)
    label = body.label.strip()
    rows = await repo.get_by_ids(body.ids)
    ok = 0
    for row in rows:
        await repo.update_label(row.id, label)
        ok += 1
    return {"ok": ok, "label": label}


@router.post("/bulk/delete")
async def bulk_delete(
    body: BulkIdsIn,
    session: DbSession,
    pool: EnginePoolDep,
    delete_files: bool = Query(False),
):
    repo = TorrentRepository(session)
    rows = await repo.get_by_ids(body.ids)
    ok, fail = 0, 0
    for row in rows:
        try:
            await pool.client_for_row(row).remove_from_runtime(
                row.id,
                delete_files=delete_files,
                save_path=row.save_path,
                display_name=row.display_name,
            )
        except httpx.HTTPError:
            if _require_engine_for_delete():
                fail += 1
                continue
        await repo.delete(row.id)
        ok += 1
    return {"ok": ok, "fail": fail}


@router.post("/{torrent_id}/migrate")
async def migrate_torrent(
    torrent_id: int,
    request: Request,
    session: DbSession,
    pool: EnginePoolDep,
    engine_id: str = Query(..., min_length=1, description="Целевой движок переноса"),
    transport: str = Query("auto", description="auto|media|http — способ передачи контента"),
):
    """Перенести раздачу на другой движок одной машины (копия через /media + recheck).

    Запускает фоновый перенос и сразу возвращает статус `migrating`. Контент источника
    удаляется только после подтверждённой полной копии на цели."""
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")

    target_id = engine_id.strip()
    target_spec = pool.spec(target_id)
    if target_spec is None:
        raise HTTPException(status_code=422, detail=f"unknown engine_id: {target_id}")
    if target_id == row.engine_id:
        raise HTTPException(status_code=422, detail="target engine equals source engine")
    if row.status in MIGRATION_STATUSES:
        raise HTTPException(status_code=409, detail="torrent is already migrating")

    source_spec = pool.spec(row.engine_id)
    if source_spec is None:
        raise HTTPException(status_code=422, detail=f"unknown source engine: {row.engine_id}")
    source_media = source_spec.normalized_media_path()
    source_url = source_spec.url
    requested = transport.strip().lower()
    mode = requested
    if mode not in ("auto", "media", "http", "direct"):
        raise HTTPException(status_code=422, detail="transport must be auto|media|http|direct")

    # Имя контента нужно и для пути в /media, и для tar-стрима, и для факт-проверки видимости.
    try:
        runtime = await pool.client_for(row.engine_id).runtime_snapshot(torrent_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="source engine unavailable") from exc
    name = (runtime or {}).get("name") if runtime else None
    if not name:
        raise HTTPException(
            status_code=409,
            detail="torrent is not active on source engine; cannot migrate",
        )

    probe_path = f"{source_media}/{name}" if source_media else ""
    target_client = pool.client_for(target_id)
    if mode == "auto":
        # Выбор по факту: общий /media (быстрее всего) → прямой pull движок→движок → проксируемый http.
        mode = "http"
        if probe_path:
            try:
                if await target_client.path_exists(probe_path):
                    mode = "media"
            except httpx.HTTPError:
                pass
        if mode != "media":
            try:
                if await target_client.peer_check(source_url):
                    mode = "direct"
            except httpx.HTTPError:
                pass
    if mode == "media" and not source_media:
        raise HTTPException(
            status_code=422,
            detail=(
                f"source engine '{row.engine_id}' has no media_path; "
                "use transport=http for cross-machine migration"
            ),
        )
    if requested == "direct":
        # Явный direct: убедимся, что приёмник реально достучится до источника.
        try:
            reachable = await target_client.peer_check(source_url)
        except httpx.HTTPError:
            reachable = False
        if not reachable:
            raise HTTPException(
                status_code=422,
                detail="target engine cannot reach source engine directly; use transport=http",
            )

    src_content_path = probe_path if mode == "media" else ""
    source_save_path = source_spec.normalized_prefix()
    target_save_path = target_spec.normalized_prefix()

    await repo.update_status(torrent_id, TorrentStatus.migrate_queued.value)
    await session.commit()

    launch_migration(
        request.app, pool,
        torrent_id=torrent_id,
        source_engine_id=row.engine_id,
        target_engine_id=target_id,
        source_save_path=source_save_path,
        target_save_path=target_save_path,
        src_content_path=src_content_path,
        display_name=row.display_name,
        transport=mode,
        source_url=source_url,
        resume=False,
    )
    return {
        "id": torrent_id,
        "status": TorrentStatus.migrate_queued.value,
        "source_engine_id": row.engine_id,
        "engine_id": target_id,
        "transport": mode,
    }


@router.post("/{torrent_id}/migrate/resume")
async def resume_migration(torrent_id: int, request: Request, session: DbSession, pool: EnginePoolDep):
    """Возобновить прерванный/неуспешный перенос с места обрыва (без копии с нуля)."""
    mrepo = MigrationRepository(session)
    job = await mrepo.get(torrent_id)
    if job is None:
        raise HTTPException(status_code=404, detail="no migration job to resume")
    if job.state in ("running", "queued"):
        raise HTTPException(status_code=409, detail="migration already running")
    src_spec = pool.spec(job.source_engine_id)
    if pool.spec(job.target_engine_id) is None or src_spec is None:
        raise HTTPException(status_code=422, detail="engine of this migration is no longer known")

    repo = TorrentRepository(session)
    await repo.update_status(torrent_id, TorrentStatus.migrate_queued.value)
    await session.commit()

    launch_migration(
        request.app, pool,
        torrent_id=torrent_id,
        source_engine_id=job.source_engine_id,
        target_engine_id=job.target_engine_id,
        source_save_path=job.source_save_path,
        target_save_path=job.target_save_path,
        src_content_path=job.src_content_path,
        display_name=job.display_name,
        transport=job.transport,
        source_url=src_spec.url,
        resume=True,
    )
    return {"id": torrent_id, "status": TorrentStatus.migrate_queued.value, "resumed": True}


@router.post("/{torrent_id}/migrate/cancel")
async def cancel_migration_endpoint(
    torrent_id: int, request: Request, session: DbSession, pool: EnginePoolDep
):
    """Полностью отменить перенос: удалить частичную копию на цели, вернуть источник."""
    ok = await cancel_migration(
        request.app.state.session_factory, pool, torrent_id=torrent_id
    )
    if not ok:
        raise HTTPException(status_code=404, detail="no migration job to cancel")
    store = getattr(request.app.state, "migrate_progress", None)
    if store is not None:
        store.pop(torrent_id, None)
    return {"id": torrent_id, "cancelled": True}


@router.get("/{torrent_id}/migrate-status")
async def migrate_status(torrent_id: int, request: Request, session: DbSession):
    """Текущий прогресс переноса для опроса из UI (фаза + проценты + возобновляемость)."""
    mrepo = MigrationRepository(session)
    job = await mrepo.get(torrent_id)
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if (
        job is not None
        and job.state == "failed"
        and row is not None
        and row.engine_id == job.target_engine_id
        and row.status not in MIGRATION_STATUSES
    ):
        # Раздача уже на целевом движке — старая ошибка переноса неактуальна.
        job = None
    queue: dict = {}
    if job is not None and job.state == "queued":
        queue = {
            "queued": True,
            "queue_position": await mrepo.queue_position(job),
            "source_engine_id": job.source_engine_id,
            "target_engine_id": job.target_engine_id,
        }
    store = getattr(request.app.state, "migrate_progress", None)
    snap = store.get(torrent_id) if store else None
    if snap is not None:
        active = snap.get("phase") not in ("done", "error")
        resumable = (not active) and bool(job) and job.state == "failed"
        return {
            "id": torrent_id, "active": active, "resumable": resumable,
            "attempts": job.attempts if job else 0,
            "transport": job.transport if job else None, **snap, **queue,
        }
    # Прогресса в памяти нет (например, после перезапуска оркестратора) — берём из БД-джоба.
    if job is not None:
        active = job.state in ("running", "queued")
        pct = (job.copied / job.total) if job.total else None
        return {
            "id": torrent_id,
            "active": active,
            "resumable": job.state == "failed",
            "phase": job.phase,
            "progress": pct,
            "copied": job.copied,
            "total": job.total,
            "attempts": job.attempts,
            "transport": job.transport,
            "message": job.last_error or None,
            **queue,
        }
    migrating = bool(row and row.status in MIGRATION_STATUSES)
    return {
        "id": torrent_id,
        "active": migrating,
        "resumable": False,
        "phase": "migrating" if migrating else "idle",
        "progress": None,
        "message": None,
    }


@router.get("/{torrent_id}", response_model=TorrentDetailOut)
async def get_torrent(torrent_id: int, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    engine = pool.client_for_row(row)
    engine_online = not engine_health.is_offline(row.engine_id)
    try:
        runtime = await engine.runtime_snapshot(torrent_id)
    except httpx.HTTPError:
        runtime = None
        engine_online = False
    if runtime and row.info_hash is None:
        ih = runtime.get("info_hash")
        if isinstance(ih, str) and ih and ih != "0" * 40:
            # info_hash уникален в БД. Та же раздача может крутиться на нескольких
            # движках (напр. после переноса осталась копия) — тогда хэш уже занят
            # другой записью. В этом случае НЕ пишем (иначе IntegrityError → 500),
            # просто показываем страницу.
            existing = await repo.get_by_info_hash(ih)
            if existing is None:
                await repo.update_info_hash(torrent_id, ih)
                await session.refresh(row)
            elif existing.id != torrent_id:
                log.warning(
                    "info_hash %s уже у раздачи id=%s (%s/%s) — не пишу для id=%s "
                    "(дубликат контента на разных движках)",
                    ih, existing.id, existing.engine_id, existing.label, torrent_id,
                )
    status = await merge_runtime_into_row(repo, row, runtime)
    peer_list: list = []
    if runtime is not None:
        try:
            peer_list = await engine.list_peers(torrent_id)
        except httpx.HTTPError:
            peer_list = []
    data = TorrentOut.model_validate(row).model_dump()
    data["status"] = status
    data["runtime"] = apply_uploaded_carry(row, runtime)
    data["peer_list"] = peer_list
    data["engine_online"] = engine_online
    return TorrentDetailOut.model_validate(data)


@router.patch("/{torrent_id}", response_model=TorrentOut)
async def patch_torrent(torrent_id: int, body: TorrentPatch, session: DbSession):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    if body.label is not None:
        await repo.update_label(torrent_id, body.label.strip())
    if body.display_name is not None:
        row.display_name = body.display_name.strip()
        await session.flush()
    out = await repo.get_by_id(torrent_id)
    assert out is not None
    return out


@router.get("/{torrent_id}/files", response_model=list[TorrentFileOut])
async def list_torrent_files(torrent_id: int, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        files = await pool.client_for_row(row).list_files(torrent_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    return [TorrentFileOut.model_validate(f) for f in files]


@router.post("/{torrent_id}/files/priorities")
async def set_torrent_file_priorities(
    torrent_id: int, body: FilePrioritiesIn, session: DbSession, pool: EnginePoolDep
):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        ok = await pool.client_for_row(row).set_file_priorities(torrent_id, body.priorities)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if not ok:
        raise HTTPException(status_code=409, detail="metadata not ready or torrent not in runtime")
    return {"ok": True}


@router.get("/{torrent_id}/trackers", response_model=list[TorrentTrackerOut])
async def list_torrent_trackers(torrent_id: int, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        trackers = await pool.client_for_row(row).list_trackers(torrent_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    return [TorrentTrackerOut.model_validate(t) for t in trackers]


@router.post("/{torrent_id}/trackers", response_model=list[TorrentTrackerOut])
async def add_torrent_tracker(
    torrent_id: int, body: TrackerAddIn, session: DbSession, pool: EnginePoolDep
):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        trackers = await pool.client_for_row(row).add_tracker(torrent_id, body.url)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    return [TorrentTrackerOut.model_validate(t) for t in trackers]


@router.delete("/{torrent_id}/trackers", response_model=list[TorrentTrackerOut])
async def remove_torrent_tracker(
    torrent_id: int,
    session: DbSession,
    pool: EnginePoolDep,
    url: str = Query(..., min_length=8),
):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        trackers = await pool.client_for_row(row).remove_tracker(torrent_id, url)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 404:
            raise HTTPException(status_code=404, detail="torrent or tracker not found") from exc
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    return [TorrentTrackerOut.model_validate(t) for t in trackers]


@router.post("/{torrent_id}/recheck")
async def recheck_torrent(torrent_id: int, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    if row.status in MIGRATION_STATUSES:
        # recheck снимает источник с паузы и путает проверку копии переносом
        raise HTTPException(status_code=409, detail="torrent is migrating")
    try:
        ok = await pool.client_for_row(row).recheck(torrent_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if not ok:
        raise HTTPException(status_code=409, detail="torrent not in runtime")
    return {"ok": True}


@router.post("/{torrent_id}/reannounce")
async def reannounce_torrent(torrent_id: int, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        ok = await pool.client_for_row(row).reannounce(torrent_id)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if not ok:
        raise HTTPException(status_code=409, detail="torrent not in runtime")
    return {"ok": True}


@router.get("/{torrent_id}/torrent-file")
async def download_torrent_file(torrent_id: int, session: DbSession, pool: EnginePoolDep):
    """Скачать .torrent этой раздачи (тот же файл, что движок хранит для переноса)."""
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        payload = await pool.client_for_row(row).get_torrent_file(torrent_id)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 501:
            raise HTTPException(status_code=409, detail="no .torrent file for this swarm") from exc
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if not payload:
        raise HTTPException(status_code=409, detail="no .torrent file for this swarm")
    name = _torrent_download_name(getattr(row, "display_name", None), torrent_id)
    return Response(
        content=payload,
        media_type="application/x-bittorrent",
        headers={"Content-Disposition": _torrent_attachment(name)},
    )


@router.post("/{torrent_id}/limits", response_model=TorrentDetailOut)
async def set_torrent_limits(
    torrent_id: int, body: LimitsIn, session: DbSession, pool: EnginePoolDep
):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        runtime = await pool.client_for_row(row).set_limits(
            torrent_id, body.download_limit, body.upload_limit
        )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if runtime is None:
        raise HTTPException(status_code=409, detail="torrent not in runtime")
    status = await merge_runtime_into_row(repo, row, runtime)
    data = TorrentOut.model_validate(row).model_dump()
    data["status"] = status
    data["runtime"] = apply_uploaded_carry(row, runtime)
    return TorrentDetailOut.model_validate(data)


@router.post("/{torrent_id}/private", response_model=TorrentDetailOut)
async def set_torrent_private(
    torrent_id: int, body: PrivateIn, session: DbSession, pool: EnginePoolDep
):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    try:
        runtime = await pool.client_for_row(row).set_private(torrent_id, body.enabled)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    if runtime is None:
        raise HTTPException(status_code=409, detail="torrent not in runtime")
    status = await merge_runtime_into_row(repo, row, runtime)
    data = TorrentOut.model_validate(row).model_dump()
    data["status"] = status
    data["runtime"] = apply_uploaded_carry(row, runtime)
    return TorrentDetailOut.model_validate(data)


@router.post("/maintenance/reapply-private")
async def reapply_private_all(session: DbSession, pool: EnginePoolDep):
    """Прогнать автоопределение приватности по всем раздачам и заглушить DHT/PEX/LSD
    там, где трекер приватный (флаг private или passkey)."""
    repo = TorrentRepository(session)
    rows = await repo.list_all()
    changed = 0
    private = 0
    errors = 0
    for row in rows:
        try:
            runtime = await pool.client_for_row(row).set_private(row.id, None)
        except httpx.HTTPError:
            errors += 1
            continue
        if runtime is None:
            continue
        changed += 1
        if runtime.get("private"):
            private += 1
    return {"checked": len(rows), "applied": changed, "private": private, "errors": errors}


@router.post("/{torrent_id}/pause", response_model=TorrentOut)
async def pause_torrent(torrent_id: int, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    if row.status in MIGRATION_STATUSES:
        raise HTTPException(status_code=409, detail="torrent is migrating")
    try:
        await pool.client_for_row(row).pause(torrent_id)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code != 404:
            raise HTTPException(status_code=502, detail="engine error") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    await repo.update_status(torrent_id, TorrentStatus.paused.value)
    out = await repo.get_by_id(torrent_id)
    assert out is not None
    return out


@router.post("/{torrent_id}/resume", response_model=TorrentOut)
async def resume_torrent(torrent_id: int, session: DbSession, pool: EnginePoolDep):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    if row.status in MIGRATION_STATUSES:
        raise HTTPException(status_code=409, detail="torrent is migrating")
    try:
        await pool.client_for_row(row).resume(torrent_id)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code != 404:
            raise HTTPException(status_code=502, detail="engine error") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="engine unavailable") from exc
    await repo.update_status(torrent_id, TorrentStatus.downloading.value)
    out = await repo.get_by_id(torrent_id)
    assert out is not None
    return out


@router.delete("/{torrent_id}", status_code=204)
async def delete_torrent(
    torrent_id: int,
    session: DbSession,
    pool: EnginePoolDep,
    delete_files: bool = Query(
        False,
        description="Удалить скачанные файлы с диска (иначе только запись в БД и рантайм)",
    ),
):
    repo = TorrentRepository(session)
    row = await repo.get_by_id(torrent_id)
    if row is None:
        raise HTTPException(status_code=404, detail="torrent not found")
    if row.status == TorrentStatus.migrating.value:
        # Идёт копия: удаление оставит частичную копию на цели. Сначала отмена переноса.
        raise HTTPException(status_code=409, detail="torrent is migrating; cancel the transfer first")
    if row.status == TorrentStatus.migrate_queued.value:
        # Ждёт слот: снимаем задачу, ожидающая корутина увидит это и не начнёт копию.
        await MigrationRepository(session).delete(torrent_id)
    try:
        await pool.client_for_row(row).remove_from_runtime(
            torrent_id,
            delete_files=delete_files,
            save_path=row.save_path,
            display_name=row.display_name,
        )
    except httpx.HTTPError as exc:
        if _require_engine_for_delete():
            raise HTTPException(status_code=502, detail="engine unavailable") from exc
        log.warning(
            "delete torrent_id=%s: engine HTTP error, removing DB row anyway; "
            "runtime may be stale until engine restart "
            "(set SEEDING_REQUIRE_ENGINE_FOR_DELETE=1 to require engine and keep row on failure)",
            torrent_id,
            exc_info=True,
        )
    await repo.remember_deleted(torrent_id, row.info_hash, row.engine_id)
    await repo.delete(torrent_id)

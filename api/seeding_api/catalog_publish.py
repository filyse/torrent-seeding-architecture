"""После «Создать и раздавать»: файл в уже существующую карточку каталога.

Новую карточку не создаём. freshen — один раз, когда все четыре качества
(xvid, x264, hd720, hd1080) этого релиза залиты без ошибки. Тот же info_hash
считается уже залитым. hd2160 четвёрку не закрывает и не ломает.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass

from seeding_api.catalog_client import CatalogClient, CatalogError
from seeding_api.catalog_names import REQUIRED_QUALITIES, parse_release_folder, title_matches
from seeding_api.torrent_meta import read_torrent_meta

log = logging.getLogger(__name__)

_NOTES = {
    "same": "В каталоге уже этот файл",
    "uploaded": "Качество добавлено в карточку",
    "replaced": "Файл в каталоге заменён",
}


@dataclass(frozen=True)
class CatalogPublishResult:
    action: str
    note: str = ""
    warn: bool = False
    freshened: bool = False


@dataclass(frozen=True)
class _Plan:
    kind: str
    torrent_id: int | None = None


class QuartetGate:
    """Общий для параллельных задач одного релиза. freshen берёт первый, кто закрыл четвёрку."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._ok: dict[int, set[str]] = {}
        self._bad: dict[int, set[str]] = {}
        self._inflight: dict[int, bool] = {}

    async def mark(self, release_id: int, quality: str, ok: bool) -> bool:
        if quality not in REQUIRED_QUALITIES:
            return False
        async with self._lock:
            ok_set = self._ok.setdefault(release_id, set())
            bad_set = self._bad.setdefault(release_id, set())
            if ok:
                bad_set.discard(quality)
                ok_set.add(quality)
            else:
                ok_set.discard(quality)
                bad_set.add(quality)
            if self._inflight.get(release_id):
                return False
            ready = not bad_set and set(REQUIRED_QUALITIES) <= ok_set
            if ready:
                self._inflight[release_id] = True
            return ready

    async def commit(self, release_id: int, *, success: bool) -> None:
        async with self._lock:
            self._inflight[release_id] = False
            if success:
                self._ok.pop(release_id, None)
                self._bad.pop(release_id, None)


default_gate = QuartetGate()


def quality_plan(torrents: list[dict], quality: str, info_hash: str) -> _Plan:
    own = [item for item in torrents if (item.get("video_format") or "") == quality]
    if not own:
        return _Plan("upload")
    want = info_hash.lower()
    for item in own:
        if str(item.get("info_hash") or "").lower() == want:
            return _Plan("same")
    chosen = min(own, key=lambda item: int(item.get("id") or 0))
    return _Plan("replace", int(chosen["id"]))


def match_release(rows: list[dict], title: str, season: int) -> dict | None | str:
    hits = []
    for row in rows:
        if not title_matches(row, title):
            continue
        try:
            row_season = int(row.get("season") or 0)
        except (TypeError, ValueError):
            continue
        if row_season == season:
            hits.append(row)
    if not hits:
        return None
    if len(hits) > 1:
        return "ambiguous"
    return hits[0]


async def publish_folder(
    *,
    folder_name: str,
    torrent_bytes: bytes,
    client: CatalogClient | None,
    gate: QuartetGate | None = None,
) -> CatalogPublishResult:
    parsed = parse_release_folder(folder_name)
    if parsed is None:
        return CatalogPublishResult("unparsed")
    try:
        info_hash, announce = read_torrent_meta(torrent_bytes)
    except ValueError:
        return CatalogPublishResult("error", "Файл торрента не читается", warn=True)
    if not announce:
        return CatalogPublishResult("no_announce", "Анонсер пуст, в каталог не отправлено", warn=True)
    if client is None:
        return CatalogPublishResult("no_key", "Ключ каталога не задан в кабинете")

    keeper = gate or default_gate
    try:
        rows = await client.find_candidates(parsed.title)
    except CatalogError as exc:
        log.warning("catalog search failed: %s", exc)
        return CatalogPublishResult("error", f"Каталог: {exc}", warn=True)

    matched = match_release(rows, parsed.title, parsed.season)
    if matched is None:
        return CatalogPublishResult("no_card", "Карточки сезона в каталоге нет")
    if matched == "ambiguous":
        return CatalogPublishResult(
            "ambiguous", "В каталоге несколько карточек, файл не отправлен", warn=True
        )

    release_id = int(matched["id"])
    plan = quality_plan(list(matched.get("torrents") or []), parsed.quality, info_hash)
    filename = f"{parsed.folder}.torrent"
    try:
        if plan.kind == "upload":
            await client.add_torrent(release_id, torrent_bytes, filename, parsed.quality)
        elif plan.kind == "replace" and plan.torrent_id is not None:
            await client.replace_torrent(release_id, plan.torrent_id, torrent_bytes, filename)
    except CatalogError as exc:
        if exc.duplicate:
            plan = _Plan("same")
        else:
            log.warning("catalog push release=%s quality=%s: %s", release_id, parsed.quality, exc)
            await keeper.mark(release_id, parsed.quality, False)
            return CatalogPublishResult("error", f"Каталог: {exc}", warn=True)

    action = {"upload": "uploaded", "replace": "replaced"}.get(plan.kind, plan.kind)
    note = _NOTES[action]
    should_freshen = await keeper.mark(release_id, parsed.quality, True)
    if not should_freshen:
        return CatalogPublishResult(action, note)

    try:
        await client.freshen(release_id)
    except CatalogError as exc:
        await keeper.commit(release_id, success=False)
        log.warning("catalog freshen release=%s: %s", release_id, exc)
        return CatalogPublishResult(
            action,
            f"{note}. Карточку не обновили: {exc}",
            warn=True,
        )
    await keeper.commit(release_id, success=True)
    return CatalogPublishResult(action, f"{note}. Карточка обновлена.", freshened=True)

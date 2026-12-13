"""Каталог RuDub: только существующая карточка, freshen после четырёх качеств."""

import asyncio
import hashlib

import httpx
import pytest

from seeding_api.catalog_client import (
    CatalogClient,
    CatalogError,
    CatalogKeyError,
    catalog_key_hint,
    normalize_catalog_api_key,
)
from seeding_api.catalog_names import normalize_title, parse_release_folder, search_queries
from seeding_api.catalog_publish import QuartetGate, match_release, publish_folder, quality_plan
from seeding_api.seed_place import matching_seeds
from seeding_api.torrent_meta import read_torrent_meta

ANNOUNCE = "https://rdbtr.rudub.space/announce.php"


def bencode(value):
    if isinstance(value, int):
        return f"i{value}e".encode()
    if isinstance(value, bytes):
        raw = value
    elif isinstance(value, str):
        raw = value.encode()
    elif isinstance(value, list):
        return b"l" + b"".join(bencode(item) for item in value) + b"e"
    elif isinstance(value, dict):
        body = b"".join(bencode(key) + bencode(item) for key, item in value.items())
        return b"d" + body + b"e"
    else:
        raise TypeError(type(value))
    return f"{len(raw)}:".encode() + raw


def torrent_bytes(info: dict, announce: str = ANNOUNCE) -> bytes:
    payload = {b"info": info}
    if announce:
        payload = {b"announce": announce.encode(), **payload}
    return bencode(payload)


INFO = {
    b"length": 1,
    b"name": b"episode",
    b"piece length": 16,
    b"pieces": b"\x11" * 20,
}


def test_catalog_key_hint_hides_the_secret():
    secret = "hls_" + "a" * 40
    hint = catalog_key_hint(secret)
    assert hint == "hls_aaaa…"
    assert secret not in hint
    assert catalog_key_hint("") == ""
    assert normalize_catalog_api_key("  " + secret + "  ") == secret
    assert normalize_catalog_api_key("") == ""
    with pytest.raises(CatalogKeyError):
        normalize_catalog_api_key("too short")


def test_parse_screenshot_folders():
    hd = parse_release_folder("12.12.12.s01.HD1080p.WEBRip.Rus.RuDub.tv")
    assert hd is not None
    assert (hd.title, hd.season, hd.quality) == ("12.12.12", 1, "hd1080")
    nashville = parse_release_folder("a1/9-1-1.Nashville.s02.HD1080p.WEBRip.Rus.RuDub.tv")
    assert nashville is not None
    assert (nashville.title, nashville.season, nashville.quality) == ("9-1-1.Nashville", 2, "hd1080")
    assert parse_release_folder("12.12.12.s01.WEBRip.x264.Rus.RuDub.tv").quality == "x264"
    assert parse_release_folder("12.12.12.s01.WEBRip.XviD.Rus.RuDub.tv").quality == "xvid"
    assert parse_release_folder("12.12.12.s01.HD720p.WEBRip").quality == "hd720"
    assert parse_release_folder("notes") is None


def test_title_colon_matches_dots():
    assert normalize_title("9-1-1.Nashville") == normalize_title("9-1-1: Nashville")
    assert search_queries("9-1-1.Nashville") == ["9 1 1 nashville", "nashville"]
    assert search_queries("12.12.12") == ["12 12 12"]


def test_info_hash_ignores_announce():
    with_tracker = torrent_bytes(INFO, ANNOUNCE)
    without = torrent_bytes(INFO, "")
    hashed, announce = read_torrent_meta(with_tracker)
    bare_hash, bare_announce = read_torrent_meta(without)
    assert hashed == bare_hash == hashlib.sha1(bencode(INFO)).hexdigest()
    assert announce == ANNOUNCE
    assert bare_announce == ""


def test_match_release_is_one_card():
    season_two = {"id": 11563, "name": "9-1-1: Nashville", "name_original": "9-1-1: Nashville", "season": 2}
    season_one = {"id": 10438, "name": "9-1-1: Нэшвилл", "name_original": "9-1-1: Nashville", "season": 1}
    other = {"id": 8324, "name": "Нэшвилл", "name_original": "Nashville", "season": 6}
    rows = [season_two, season_one, other]
    assert match_release(rows, "9-1-1.Nashville", 2)["id"] == 11563
    assert match_release(rows, "9-1-1.Nashville", 3) is None
    twin = {"id": 1, "name": "Show", "name_original": "Show", "season": 1}
    assert match_release([twin, {**twin, "id": 2}], "Show", 1) == "ambiguous"


def test_same_hash_skips_replace():
    torrents = [{"id": 49677, "video_format": "hd1080", "info_hash": "aa"}]
    assert quality_plan(torrents, "hd1080", "aa").kind == "same"
    plan = quality_plan(torrents, "hd1080", "bb")
    assert plan.kind == "replace" and plan.torrent_id == 49677
    assert quality_plan(torrents, "hd720", "bb").kind == "upload"


def test_matching_seeds_stays_on_one_engine():
    rows = [
        type("Row", (), {"display_name": "Show.s01.HD1080p", "engine_id": "a1", "id": 1})(),
        type("Row", (), {"display_name": "Show.s01.HD1080p.torrent", "engine_id": "b1", "id": 2})(),
        type("Row", (), {"display_name": "Other", "engine_id": "a1", "id": 3})(),
    ]
    found = matching_seeds(rows, "a1", "Show.s01.HD1080p")
    assert [row.id for row in found] == [1]


class FakeCatalog:
    def __init__(self, release: dict | None, *, fail: str = ""):
        self.release = release
        self.fail = fail
        self.adds: list[str] = []
        self.replaces: list[int] = []
        self.freshens: list[int] = []

    async def find_candidates(self, title: str) -> list[dict]:
        return [self.release] if self.release else []

    async def add_torrent(self, release_id: int, payload: bytes, filename: str, video_format: str) -> None:
        if self.fail == video_format:
            raise CatalogError("каталог недоступен")
        self.adds.append(video_format)

    async def replace_torrent(self, release_id: int, torrent_id: int, payload: bytes, filename: str) -> None:
        if self.fail and self.fail in filename:
            raise CatalogError("каталог недоступен")
        self.replaces.append(torrent_id)

    async def freshen(self, release_id: int) -> None:
        self.freshens.append(release_id)


def _release(info_hash: str = "old") -> dict:
    return {
        "id": 11643,
        "name": "12 12 12",
        "name_original": "12 12 12",
        "season": 1,
        "torrents": [
            {"id": 49942, "video_format": "xvid", "info_hash": info_hash},
            {"id": 49943, "video_format": "x264", "info_hash": info_hash},
            {"id": 49944, "video_format": "hd720", "info_hash": info_hash},
            {"id": 49945, "video_format": "hd1080", "info_hash": info_hash},
        ],
    }


FOLDERS = {
    "xvid": "12.12.12.s01.WEBRip.XviD.Rus.RuDub.tv",
    "x264": "12.12.12.s01.WEBRip.x264.Rus.RuDub.tv",
    "hd720": "12.12.12.s01.HD720p.WEBRip.Rus.RuDub.tv",
    "hd1080": "12.12.12.s01.HD1080p.WEBRip.Rus.RuDub.tv",
}


@pytest.mark.asyncio
async def test_missing_personal_key_skips_catalog():
    result = await publish_folder(
        folder_name=FOLDERS["hd1080"],
        torrent_bytes=torrent_bytes(INFO),
        client=None,
        gate=QuartetGate(),
    )
    assert result.action == "no_key"
    assert result.warn is False


@pytest.mark.asyncio
async def test_no_card_does_not_create_release():
    fake = FakeCatalog(None)
    result = await publish_folder(
        folder_name=FOLDERS["hd1080"],
        torrent_bytes=torrent_bytes(INFO),
        client=fake,
        gate=QuartetGate(),
    )
    assert result.action == "no_card"
    assert fake.adds == [] and fake.replaces == [] and fake.freshens == []


@pytest.mark.asyncio
async def test_empty_announce_is_not_sent():
    fake = FakeCatalog(_release())
    result = await publish_folder(
        folder_name=FOLDERS["hd1080"],
        torrent_bytes=torrent_bytes(INFO, ""),
        client=fake,
        gate=QuartetGate(),
    )
    assert result.action == "no_announce" and result.warn
    assert fake.replaces == []


@pytest.mark.asyncio
async def test_freshen_waits_for_all_four_qualities():
    fake = FakeCatalog(_release("old"))
    gate = QuartetGate()
    payload = torrent_bytes(INFO)
    results = []
    for quality in ("xvid", "x264", "hd720"):
        results.append(
            await publish_folder(
                folder_name=FOLDERS[quality],
                torrent_bytes=payload,
                client=fake,
                gate=gate,
            )
        )
    assert fake.freshens == []
    assert all(not item.freshened for item in results)
    assert fake.replaces == [49942, 49943, 49944]
    last = await publish_folder(
        folder_name=FOLDERS["hd1080"],
        torrent_bytes=payload,
        client=fake,
        gate=gate,
    )
    assert last.freshened
    assert fake.freshens == [11643]
    assert fake.replaces == [49942, 49943, 49944, 49945]


@pytest.mark.asyncio
async def test_same_hash_counts_toward_the_four():
    payload = torrent_bytes(INFO)
    info_hash, _announce = read_torrent_meta(payload)
    fake = FakeCatalog(_release(info_hash))
    gate = QuartetGate()
    for quality in ("xvid", "x264", "hd720", "hd1080"):
        result = await publish_folder(
            folder_name=FOLDERS[quality],
            torrent_bytes=payload,
            client=fake,
            gate=gate,
        )
    assert result.freshened
    assert fake.replaces == [] and fake.adds == []
    assert fake.freshens == [11643]


@pytest.mark.asyncio
async def test_one_failed_quality_blocks_freshen():
    fake = FakeCatalog(_release("old"), fail="HD720p")
    gate = QuartetGate()
    payload = torrent_bytes(INFO)
    for quality in ("xvid", "x264", "hd720", "hd1080"):
        await publish_folder(
            folder_name=FOLDERS[quality],
            torrent_bytes=payload,
            client=fake,
            gate=gate,
        )
    assert fake.freshens == []
    fake.fail = ""
    again = await publish_folder(
        folder_name=FOLDERS["hd720"],
        torrent_bytes=payload,
        client=fake,
        gate=gate,
    )
    assert again.freshened
    assert fake.freshens == [11643]


@pytest.mark.asyncio
async def test_parallel_qualities_freshen_once():
    fake = FakeCatalog(_release("old"))
    gate = QuartetGate()
    payload = torrent_bytes(INFO)
    results = await asyncio.gather(
        *[
            publish_folder(folder_name=FOLDERS[quality], torrent_bytes=payload, client=fake, gate=gate)
            for quality in ("xvid", "x264", "hd720", "hd1080")
        ]
    )
    assert fake.freshens == [11643]
    assert sum(item.freshened for item in results) == 1


@pytest.mark.asyncio
async def test_search_uses_nested_filters():
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/auth/token"):
            return httpx.Response(200, json={"token": "session"})
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization", "")
        return httpx.Response(200, json={"results": []})

    client = CatalogClient(
        "https://catalog.example",
        "test-key",
        transport=httpx.MockTransport(handler),
    )
    assert await client.find_candidates("12.12.12") == []
    url = seen["url"]
    assert "filter" in url and "serial" in url and "channel" in url
    assert seen["auth"] == "Bearer session"
    assert "apikey" not in url

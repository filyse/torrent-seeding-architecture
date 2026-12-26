import base64
import importlib
import json
import re

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

ENGINE = "http://engine.test:8081"


@pytest.fixture
def api_module(monkeypatch, tmp_path):
    db = tmp_path / "api.sqlite3"
    monkeypatch.setenv("DATABASE_URL", f"sqlite+aiosqlite:///{db}")
    monkeypatch.setenv("ENGINE_URL", ENGINE)
    monkeypatch.setenv("SEEDING_AUTO_SCHEMA", "1")
    monkeypatch.delenv("REDIS_URL", raising=False)
    import seeding_api.main as main

    importlib.reload(main)
    return main


def _wire_engine_mocks(mock: respx.MockRouter) -> None:
    mock.get(f"{ENGINE}/health").mock(
        return_value=httpx.Response(
            200,
            json={"status": "ok", "service": "engine", "backend": "mock"},
        ),
    )

    def on_register(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        return httpx.Response(
            200,
            json={
                "db_id": body["db_id"],
                "magnet_uri": body.get("magnet_uri"),
                "save_path": body["save_path"],
                "runtime_status": "active",
                "info_hash": None,
                "progress": None,
                "lt_state": None,
            },
        )

    mock.post(f"{ENGINE}/internal/v1/torrents").mock(side_effect=on_register)
    safe = re.escape(ENGINE)
    mock.post(url__regex=safe + r"/internal/v1/torrents/\d+/pause").mock(
        side_effect=lambda r: httpx.Response(
            200,
            json={
                "db_id": int(r.url.path.rstrip("/").split("/")[-2]),
                "magnet_uri": "magnet:x",
                "save_path": "/tmp",
                "runtime_status": "paused",
                "info_hash": None,
                "progress": None,
                "lt_state": None,
            },
        )
    )
    mock.post(url__regex=safe + r"/internal/v1/torrents/\d+/resume").mock(
        side_effect=lambda r: httpx.Response(
            200,
            json={
                "db_id": int(r.url.path.rstrip("/").split("/")[-2]),
                "magnet_uri": "magnet:x",
                "save_path": "/tmp",
                "runtime_status": "active",
                "info_hash": None,
                "progress": None,
                "lt_state": None,
            },
        )
    )
    mock.get(url__regex=safe + r"/internal/v1/torrents/\d+$").mock(
        return_value=httpx.Response(
            200,
            json={
                "db_id": 1,
                "magnet_uri": "magnet:x",
                "save_path": "/tmp",
                "runtime_status": "active",
                "info_hash": None,
                "progress": None,
                "lt_state": None,
            },
        )
    )
    mock.get(url__regex=safe + r"/internal/v1/torrents/\d+/peers$").mock(
        return_value=httpx.Response(200, json=[]),
    )
    mock.delete(url__regex=safe + r"/internal/v1/torrents/\d+").mock(
        return_value=httpx.Response(204),
    )


def test_health_degraded_without_engine(monkeypatch, tmp_path):
    monkeypatch.setenv("DATABASE_URL", f"sqlite+aiosqlite:///{tmp_path}/h.db")
    monkeypatch.setenv("ENGINE_URL", "http://127.0.0.1:59999")
    monkeypatch.setenv("SEEDING_AUTO_SCHEMA", "1")
    monkeypatch.delenv("REDIS_URL", raising=False)
    import seeding_api.main as main

    importlib.reload(main)
    with TestClient(main.app) as client:
        r = client.get("/api/v1/health")
        assert r.status_code == 200
        body = r.json()
        assert body["checks"]["database"] is True
        assert body["checks"]["engines"]["default"] is False
        assert body["status"] == "degraded"


def test_create_torrent_happy_path(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            r = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "N",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert r.status_code == 201, r.text
            data = r.json()
            assert data["display_name"] == "N"
            assert data["status"] == "downloading"


def test_upload_torrent_file_happy_path(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            r = client.post(
                "/api/v1/torrents/upload",
                data={"save_path": "/data", "display_name": "From file"},
                files={"torrent_file": ("sample.torrent", b"d8:announce13:http://x/y4:infod4:name4:testee", "application/x-bittorrent")},
            )
            assert r.status_code == 201, r.text
            data = r.json()
            assert data["display_name"] == "From file"
            assert data["status"] == "downloading"
            assert data["magnet_uri"] is None


def test_upload_torrent_file_requires_torrent_extension(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            r = client.post(
                "/api/v1/torrents/upload",
                data={"save_path": "/data"},
                files={"torrent_file": ("sample.txt", b"abc", "text/plain")},
            )
            assert r.status_code == 422


def test_http_error_shape(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            r = client.post(
                "/api/v1/torrents",
                json={"display_name": "", "save_path": "/x", "magnet_uri": "not-a-magnet"},
            )
            assert r.status_code == 422
            err = r.json()["error"]
            assert err["code"] == 422


def test_jobs_noop_503_without_redis(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            r = client.post("/api/v1/jobs/noop")
            assert r.status_code == 503
            assert "queue unavailable" in r.json()["error"]["message"]


def test_jobs_sync_runtime_503_without_redis(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            r = client.post("/api/v1/jobs/sync-runtime")
            assert r.status_code == 503
            assert "queue unavailable" in r.json()["error"]["message"]


def test_jobs_sync_runtime_enqueued_when_queue_available(api_module):
    class DummyJob:
        job_id = "sync-runtime-to-db"

    class DummyPool:
        def __init__(self):
            self.calls = []

        async def enqueue_job(self, name, *args, **kwargs):
            self.calls.append((name, args, kwargs))
            return DummyJob()

        async def close(self):
            return None

    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            pool = DummyPool()
            api_module.app.state.arq_pool = pool
            r = client.post("/api/v1/jobs/sync-runtime")
            assert r.status_code == 200, r.text
            assert r.json()["enqueued"] is True
            assert len(pool.calls) == 1
            name, args, kwargs = pool.calls[0]
            assert name == "sync_runtime_to_db"
            assert args == ()
            assert kwargs.get("_job_id") == "sync-runtime-to-db"


def test_delete_torrent_happy_path(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            c = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "D",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert c.status_code == 201
            tid = c.json()["id"]
            d = client.delete(f"/api/v1/torrents/{tid}")
            assert d.status_code == 204, d.text
            g = client.get(f"/api/v1/torrents/{tid}")
            assert g.status_code == 404


def test_delete_removes_db_when_engine_unreachable_by_default(api_module, monkeypatch):
    monkeypatch.delenv("SEEDING_REQUIRE_ENGINE_FOR_DELETE", raising=False)
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            c = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "X",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert c.status_code == 201
            tid = c.json()["id"]

            async def broken_remove(
                db_id: int,
                *,
                delete_files: bool = False,
                save_path: str | None = None,
                display_name: str | None = None,
            ) -> bool:
                raise httpx.ConnectError(
                    "refused",
                    request=httpx.Request(
                        "DELETE",
                        f"{ENGINE}/internal/v1/torrents/{db_id}",
                    ),
                )

            api_module.app.state.engine_pool.client_for("default").remove_from_runtime = (  # type: ignore[method-assign]
                broken_remove
            )

            d = client.delete(f"/api/v1/torrents/{tid}")
            assert d.status_code == 204, d.text
            g = client.get(f"/api/v1/torrents/{tid}")
            assert g.status_code == 404


def test_delete_with_delete_files_query(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            c = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "F",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc",
                },
            )
            assert c.status_code == 201
            tid = c.json()["id"]
            d = client.delete(f"/api/v1/torrents/{tid}?delete_files=true")
            assert d.status_code == 204, d.text
            assert mock.calls[-1].request.url.params.get("delete_files") == "true"


def test_delete_502_when_require_engine_for_delete(api_module, monkeypatch):
    monkeypatch.setenv("SEEDING_REQUIRE_ENGINE_FOR_DELETE", "1")
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            c = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "Y",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert c.status_code == 201
            tid = c.json()["id"]

            async def broken_remove(
                db_id: int,
                *,
                delete_files: bool = False,
                save_path: str | None = None,
                display_name: str | None = None,
            ) -> bool:
                raise httpx.ConnectError(
                    "refused",
                    request=httpx.Request(
                        "DELETE",
                        f"{ENGINE}/internal/v1/torrents/{db_id}",
                    ),
                )

            api_module.app.state.engine_pool.client_for("default").remove_from_runtime = (  # type: ignore[method-assign]
                broken_remove
            )

            d = client.delete(f"/api/v1/torrents/{tid}")
            assert d.status_code == 502, d.text
            g = client.get(f"/api/v1/torrents/{tid}")
            assert g.status_code == 200


def test_pause_returns_502_when_engine_unreachable(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            c = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "P",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert c.status_code == 201
            tid = c.json()["id"]

            async def broken_pause(db_id: int) -> dict:
                raise httpx.ConnectError(
                    "refused",
                    request=httpx.Request(
                        "POST",
                        f"{ENGINE}/internal/v1/torrents/{db_id}/pause",
                    ),
                )

            api_module.app.state.engine_pool.client_for("default").pause = broken_pause  # type: ignore[method-assign]

            r = client.post(f"/api/v1/torrents/{tid}/pause")
            assert r.status_code == 502, r.text
            err = r.json()["error"]
            assert err["code"] == 502


def test_resume_returns_502_when_engine_unreachable(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            c = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "R",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert c.status_code == 201
            tid = c.json()["id"]

            async def broken_resume(db_id: int) -> dict:
                raise httpx.ConnectError(
                    "refused",
                    request=httpx.Request(
                        "POST",
                        f"{ENGINE}/internal/v1/torrents/{db_id}/resume",
                    ),
                )

            api_module.app.state.engine_pool.client_for("default").resume = broken_resume  # type: ignore[method-assign]

            r = client.post(f"/api/v1/torrents/{tid}/resume")
            assert r.status_code == 502, r.text


def test_download_torrent_file_happy_path(api_module):
    payload = b"d8:announce13:http://x/y4:infod4:name4:testee"
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        mock.get(url__regex=re.escape(ENGINE) + r"/internal/v1/torrents/\d+/torrent-file$").mock(
            return_value=httpx.Response(
                200,
                json={"db_id": 1, "torrent_b64": base64.b64encode(payload).decode("ascii")},
            ),
        )
        with TestClient(api_module.app) as client:
            c = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "Sample Show",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert c.status_code == 201
            tid = c.json()["id"]
            r = client.get(f"/api/v1/torrents/{tid}/torrent-file")
            assert r.status_code == 200, r.text
            assert r.content == payload
            assert r.headers["content-type"].startswith("application/x-bittorrent")
            assert "Sample Show.torrent" in r.headers["content-disposition"]


def test_download_torrent_file_missing_on_engine(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        mock.get(url__regex=re.escape(ENGINE) + r"/internal/v1/torrents/\d+/torrent-file$").mock(
            return_value=httpx.Response(404, json={"detail": "no .torrent file on disk for this db_id"}),
        )
        with TestClient(api_module.app) as client:
            c = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "Magnet Only",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert c.status_code == 201
            tid = c.json()["id"]
            r = client.get(f"/api/v1/torrents/{tid}/torrent-file")
            assert r.status_code == 409, r.text


def test_download_torrent_file_not_found(api_module):
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            r = client.get("/api/v1/torrents/99999/torrent-file")
            assert r.status_code == 404


def test_api_key_required_for_torrents(monkeypatch, tmp_path):
    db = tmp_path / "k.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite+aiosqlite:///{db}")
    monkeypatch.setenv("ENGINE_URL", ENGINE)
    monkeypatch.setenv("SEEDING_AUTO_SCHEMA", "1")
    monkeypatch.setenv("SEEDING_API_KEYS", "secret-one,secret-two")
    monkeypatch.delenv("REDIS_URL", raising=False)
    import seeding_api.main as main

    importlib.reload(main)
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(main.app) as client:
            assert client.get("/api/v1/torrents").status_code == 401
            assert (
                client.get("/api/v1/torrents", headers={"X-API-Key": "secret-one"}).status_code == 200
            )


def test_list_torrents_uses_db_snapshot_without_engine_runtime(api_module):
    """Список по умолчанию не ходит на движок за полным /internal/v1/torrents."""
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        called = {"n": 0}

        def on_list_runtime(_request: httpx.Request) -> httpx.Response:
            called["n"] += 1
            return httpx.Response(200, json=[])

        mock.get(f"{ENGINE}/internal/v1/torrents").mock(side_effect=on_list_runtime)
        with TestClient(api_module.app) as client:
            created = client.post(
                "/api/v1/torrents",
                json={
                    "display_name": "Snapshot Show",
                    "save_path": "/data",
                    "magnet_uri": "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
            )
            assert created.status_code == 201
            # POST проверяет дубликаты через dup_guard. Считаем GET отдельно.
            assert called["n"] == 1
            called["n"] = 0
            page = client.get("/api/v1/torrents?q=Snapshot")
            assert page.status_code == 200, page.text
            body = page.json()
            assert body["total"] == 1
            item = body["items"][0]
            assert item["display_name"] == "Snapshot Show"
            assert item["runtime"]["upload_rate"] == 0
            assert item["runtime"]["size"] == 0
            assert called["n"] == 0
            live = client.get("/api/v1/torrents?q=Snapshot&live=1")
            assert live.status_code == 200
            assert called["n"] == 1


def test_migrate_status_queued_position_and_stale_failed(api_module):
    """migrate-status отдаёт место в очереди; старая ошибка переноса на цели скрыта."""

    from seeding_db.repository import MigrationRepository, TorrentRepository

    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            ids = []
            for i in range(3):
                r = client.post(
                    "/api/v1/torrents",
                    json={
                        "display_name": f"N{i}", "save_path": "/data",
                        "magnet_uri": "magnet:?xt=urn:btih:" + str(i) * 40,
                    },
                )
                ids.append(r.json()["id"])
            sf = api_module.app.state.session_factory
            base = dict(source_save_path="/data", target_save_path="/data",
                        src_content_path="", display_name="N", transport="http")

            async def seed():
                async with sf() as s:
                    repo, mrepo = TorrentRepository(s), MigrationRepository(s)
                    eng = (await repo.get_by_id(ids[0])).engine_id
                    for tid in ids[:2]:
                        await mrepo.upsert(tid, source_engine_id=eng, target_engine_id="b9",
                                           state="queued", phase="queued", **base)
                        await repo.update_status(tid, "migrate_queued")
                        await s.commit()
                    await mrepo.upsert(ids[2], source_engine_id="old", target_engine_id=eng,
                                       state="failed", phase="error", last_error="x", **base)
                    await s.commit()

            client.portal.call(seed)
            s0 = client.get(f"/api/v1/torrents/{ids[0]}/migrate-status").json()
            s1 = client.get(f"/api/v1/torrents/{ids[1]}/migrate-status").json()
            assert s0["queued"] and s0["queue_position"] == 1 and s0["target_engine_id"] == "b9"
            assert s1["queue_position"] == 2 and s1["active"] is True
            s2 = client.get(f"/api/v1/torrents/{ids[2]}/migrate-status").json()
            assert s2["resumable"] is False and s2["phase"] != "error"
            # пауза запрещена, пока ждёт слот
            assert client.post(f"/api/v1/torrents/{ids[0]}/pause").status_code == 409
            facets = client.get("/api/v1/torrents/facets").json()
            assert facets["statuses"]["migrate_queued"] == 2


def test_list_marks_torrents_of_offline_engine(api_module):
    from seeding_api import engine_health

    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        with TestClient(api_module.app) as client:
            r = client.post("/api/v1/torrents", json={
                "display_name": "N", "save_path": "/data",
                "magnet_uri": "magnet:?xt=urn:btih:" + "e" * 40,
            })
            eid = r.json()["engine_id"]
            engine_health.reset()
            item = client.get("/api/v1/torrents").json()["items"][0]
            assert item["engine_online"] is True
            engine_health.mark(eid, False)
            engine_health.mark(eid, False)
            try:
                item = client.get("/api/v1/torrents").json()["items"][0]
                assert item["engine_online"] is False
                page = client.get("/api/v1/torrents?state=engine_offline").json()
                assert page["total"] == 1
                assert client.get("/api/v1/torrents/facets").json()["states"]["engine_offline"] == 1
            finally:
                engine_health.reset()


def test_batch_reuses_engine_scan_only_inside_request(api_module, monkeypatch):
    from seeding_api import dup_guard

    monkeypatch.setenv("SEEDING_RUNTIME_SNAPSHOT_INTERVAL", "0")
    monkeypatch.setenv("SEEDING_ENGINE_RESTORE", "0")
    monkeypatch.setattr(dup_guard, "info_hash_from_torrent_bytes", lambda data: data.decode() * 40)
    with respx.mock(assert_all_called=False) as mock:
        _wire_engine_mocks(mock)
        scan = mock.get(f"{ENGINE}/internal/v1/torrents").respond(
            200, json=[{"db_id": 77, "info_hash": "c" * 40}]
        )
        with TestClient(api_module.app) as client:
            def upload(keys):
                return client.post("/api/v1/torrents/upload-batch", data={"save_path": "/data"}, files=[
                    ("torrent_files", (key + ".torrent", key.encode())) for key in keys
                ])

            result = upload("abcdab")
            assert result.status_code == 201, result.text
            assert result.json()["ok"] == 3
            assert result.json()["duplicates"] == 3
            assert scan.call_count == 1
            assert upload("a").status_code == 409
            assert scan.call_count == 1
            scan.respond(200, json=[{"db_id": 78, "info_hash": "e" * 40}])
            assert upload("e").status_code == 409
            assert scan.call_count == 2
            # Повторная проверка по свежему снимку, затем успешная запись сбрасывает его.
            assert upload("e").status_code == 409
            assert upload("f").status_code == 201
            assert scan.call_count == 2
            assert upload("e").status_code == 409
            assert scan.call_count == 3


async def test_batch_retries_only_failed_engine():
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from seeding_api.dup_guard import find_on_engines

    good = AsyncMock(return_value={})
    retry = AsyncMock(side_effect=[httpx.ReadTimeout("timeout"), {7: {"info_hash": "b" * 40}}])
    pool = SimpleNamespace(
        specs=[SimpleNamespace(id="a1"), SimpleNamespace(id="b1")],
        client_for=lambda eid: SimpleNamespace(list_runtime=good if eid == "a1" else retry),
    )
    cache = {}
    assert await find_on_engines(pool, "a" * 40, batch_hashes=cache) is None
    hit = await find_on_engines(pool, "b" * 40, batch_hashes=cache)
    assert hit.engine_id == "b1"
    assert good.await_count == 1
    assert retry.await_count == 2

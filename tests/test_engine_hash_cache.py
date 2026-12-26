import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest
import respx
from seeding_api import engine_client

URL = "http://engine.test:8081"
HASH = "a" * 40


async def test_snapshot_expiry_and_failure(monkeypatch):
    client = engine_client.EngineClient(URL)
    try:
        fetch = AsyncMock(return_value={7: {"info_hash": HASH}})
        monkeypatch.setattr(client, "_fetch_runtime", fetch)
        assert client.recent_hashes() is None
        await client.list_runtime()
        assert client.recent_hashes() == {HASH: 7}
        with monkeypatch.context() as m:
            m.setattr(engine_client, "HASH_CACHE_TTL_S", 0)
            assert client.recent_hashes() is None
        fetch.side_effect = httpx.ReadTimeout("timeout")
        with pytest.raises(httpx.ReadTimeout):
            await client.list_runtime()
        assert client.recent_hashes() is None
    finally:
        await client.aclose()


async def test_concurrent_old_snapshot_cannot_undo_removal(monkeypatch):
    client = engine_client.EngineClient(URL)
    started = asyncio.Event()
    finish = asyncio.Event()

    async def slow_fetch():
        started.set()
        await finish.wait()
        return {7: {"info_hash": HASH}}

    monkeypatch.setattr(client, "_fetch_runtime", slow_fetch)
    try:
        with respx.mock() as mock:
            mock.delete(f"{URL}/internal/v1/torrents/7").respond(200)
            scan = asyncio.create_task(client.list_runtime())
            await started.wait()
            await client.remove_from_runtime(7)
            finish.set()
            await scan
            assert client.recent_hashes() is None
    finally:
        finish.set()
        await client.aclose()

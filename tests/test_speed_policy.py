from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from seeding_api.speed_policy import Change, SpeedPolicy, allocate
from seeding_db.session import create_engine, create_session_factory, init_models


def test_budget():
    for total in (1024, 123456, 100000000):
        for n in (1, 3, 7, 20):
            caps = {str(i): 0 if i % 2 == 0 else 1000 for i in range(n)}
            rates = {str(i): 100000 * i for i in range(n)}
            shares = allocate(total, caps, rates)
            assert sum(shares.values()) == total
            assert all(0 < v <= (caps[k] or total) for k, v in shares.items())
    assert allocate(5000, {"a": 200, "b": 300}, {}) == {"a": 200, "b": 300}
    assert allocate(10000, {"a": 0, "b": 0}, {"a": 9999})["a"] > 8000


class Pool:
    def __init__(self):
        self.specs = [
            SimpleNamespace(
                id=k, url="http://192.168.1.171:80" + str(i), storage_prefix="/data", media_path=None, listen_port=None
            )
            for i, k in enumerate(["b1", "b2"])
        ]
        self.stats = {
            s.id: {"upload_rate": 0, "download_rate": 0, "upload_limit": 0, "download_limit": 0} for s in self.specs
        }
        self.fail = set()
        self.calls = []

    def spec(self, eid):
        return next(s for s in self.specs if s.id == eid)

    async def session_stats_all(self, **kwargs):
        return self.stats

    def client_for(self, eid):
        async def send(d, u):
            self.calls.append((eid, d, u))
            if eid in self.fail:
                raise TimeoutError()
            self.stats[eid].update(download_limit=d, upload_limit=u)
            return dict(self.stats[eid])

        return SimpleNamespace(set_session_limits=send)


async def test_lifecycle(tmp_path, monkeypatch):
    monkeypatch.delenv("SEEDING_WAN_LINKS", raising=False)
    db = create_engine("sqlite+aiosqlite:///" + str(tmp_path / "speed.db"))
    await init_models(db)
    factory = create_session_factory(db)
    pool = Pool()
    policy = SpeedPolicy(pool, factory)
    await policy.load()
    await policy.tick()
    assert not pool.calls

    async def change(action="engines", **params):
        await policy.change(Change(action=action, revision=policy.state["revision"], **params), "test")
        await policy.tick()

    ids = ["b1", "b2"]
    pool.fail.add("b1")
    await change(ids=ids, download=7654321, upload=200000)
    assert policy.pending == {"b1"}
    pool.fail.clear()
    await policy.tick()
    assert not policy.pending
    assert pool.stats["b1"]["upload_limit"] == 200000
    await change("wan", ids=ids, wan="wan1", upload=100000)
    assert [s["upload_limit"] for s in pool.stats.values()] == [50000, 50000]
    pool.stats["b1"]["upload_rate"] = 50000
    pool.fail.add("b2")
    await policy.tick()
    assert pool.stats["b1"]["upload_limit"] == 50000
    pool.fail.clear()
    await policy.tick()
    assert pool.stats["b1"]["upload_limit"] > 50000
    assert sum(s["upload_limit"] for s in pool.stats.values()) == 100000
    await change(ids=["b1"], upload=5000, minutes=15)
    assert pool.stats["b1"]["download_limit"] == 7654321
    assert pool.stats["b1"]["upload_limit"] == 5000
    policy = SpeedPolicy(pool, factory)
    await policy.load()
    await policy.tick()
    assert pool.stats["b1"]["upload_limit"] == 5000
    with pytest.raises(HTTPException) as conflict:
        await policy.change(Change(action="clear", revision=0), "other")
    assert conflict.value.status_code == 409
    await change("clear")
    assert all(not s["upload_limit"] and not s["download_limit"] for s in pool.stats.values())
    await change("undo")
    assert pool.stats["b1"]["upload_limit"] == 5000
    assert pool.stats["b1"]["download_limit"] == 7654321
    assert policy.state["history"][0]["actor"] == "test"
    policy.state["policy"]["e:b1"]["upload"]["until"] = 1
    await policy.tick()
    assert pool.stats["b1"]["upload_limit"] > 50000
    await change("wan", ids=ids, wan="wan1", upload=0)
    assert pool.stats["b1"]["upload_limit"] == 200000
    await db.dispose()

"""Persistent speed policies for the single API scheduler. Rates are bytes/s."""

import asyncio
import copy
import json
import logging
import time
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from seeding_db.repository import EngineRepository, SettingsRepository

from seeding_api import wan_links
from seeding_api.auth import require_auth

router = APIRouter(dependencies=[Depends(require_auth)])
KEY = "speed_policy_v1"
log = logging.getLogger(__name__)
FIELDS = ("download", "upload")


class Change(BaseModel):
    action: Literal["engines", "wan", "clear", "undo"]
    ids: list[str] = Field(default_factory=list)
    wan: str = ""
    download: int | None = Field(None, ge=0, le=2147483647)
    upload: int | None = Field(None, ge=0, le=2147483647)
    minutes: int = Field(0, ge=0, le=525600)
    until: int | None = None
    revision: int


def allocate(total, caps, rates):
    """Reserve a probing share for idle engines, then proportionally fill uncapped demand."""
    if not total or not caps:
        return caps.copy()
    # Never send zero: libtorrent treats it as unlimited.
    floor = max(1, total // (len(caps) * 10))
    weights = {k: max(floor, min(total, rates.get(k, 0) or 0)) for k in caps}
    out = {k: min(floor, cap or total) for k, cap in caps.items()}
    remaining = total - sum(out.values())
    while remaining > 0 and weights:
        weight = sum(weights.values())
        budget = remaining
        for k, w in list(weights.items()):
            room = (caps[k] or total) - out[k]
            part = min(room, remaining, max(1, int(budget * w / weight)))
            out[k] += part
            remaining -= part
            if part == room:
                del weights[k]
    return out


def effective(policy, key, now):
    item = policy.get(key, {})
    values = list(item.get("base", [0, 0]))
    for j, field in enumerate(FIELDS):
        timer = item.get(field)
        if timer and timer["until"] > now:
            values[j] = timer["rate"]
    return values


def plan(policy, groups, stats, now):
    out = {k: effective(policy, "e:" + k, now) for k in stats}
    for wan, ids in groups.items():
        for j, total in enumerate(effective(policy, "w:" + wan, now)):
            if not total:
                continue
            caps = {k: out[k][j] for k in ids if k in out}
            rates = {k: stats[k].get(FIELDS[j] + "_rate", 0) for k in caps}
            for k, value in allocate(total, caps, rates).items():
                out[k][j] = value
    return out


def groups_for(pool):
    return wan_links.assign_engines(sorted((s.id, s.url) for s in pool.specs))[0]


class SpeedPolicy:
    def __init__(self, pool, factory):
        self.pool = pool
        self.factory = factory
        self.lock = asyncio.Lock()
        self.state = {"revision": 0, "policy": {}, "history": [], "managed": []}
        self.pending = set()
        self.previous_members = set()
        self.previous_timers = set()
        self.tick_lock = asyncio.Lock()
        self.wake = asyncio.Event()

    async def load(self):
        async with self.factory() as session:
            raw = await SettingsRepository(session).get(KEY)
            if raw:
                self.state = json.loads(raw)
            self.pending.update(self.state["managed"])
            await self.read_base(session, self.state["policy"])

    async def read_base(self, session, policy):
        rows = await EngineRepository(session).list_all()
        for row in rows:
            key = "e:" + row.id
            policy.setdefault(key, {})["base"] = [row.download_limit or 0, row.upload_limit or 0]
        return {r.id for r in rows}

    def view(self):
        return {**self.state, "pending": sorted(self.pending), "now": int(time.time())}

    async def change(self, change, actor):
        async with self.lock, self.factory() as session:
            if change.revision != self.state["revision"]:
                raise HTTPException(409, "Лимиты уже изменились. Обновите страницу.")
            state = copy.deepcopy(self.state)
            p = state["policy"]
            known = await self.read_base(session, p)
            live = {s.id for s in self.pool.specs}
            groups = groups_for(self.pool)
            now = int(time.time())
            if change.until is not None and not now < change.until <= now + 365 * 86400:
                raise HTTPException(422, "Выберите будущее время в пределах года")
            until = change.until or (now + change.minutes * 60 if change.minutes else None)
            old = copy.deepcopy(p)
            ids = set(change.ids)
            if change.action == "undo":
                if not state.get("undo"):
                    raise HTTPException(409, "Нет изменения для отмены")
                undo = state.pop("undo")
                ids = set(undo["ids"])
                for key, previous in undo["items"].items():
                    p[key] = previous
            else:
                if change.action == "clear":
                    ids = known | live | set(state["managed"])
                    keys = set(p) | {"e:" + i for i in ids}
                    for key in keys:
                        p[key] = {"base": [0, 0]}
                else:
                    if change.download is None and change.upload is None:
                        raise HTTPException(422, "Укажите скорость")
                    if change.action == "wan":
                        if not ids or ids != set(groups.get(change.wan, [])):
                            raise HTTPException(409, "Состав канала изменился. Обновите страницу.")
                        if any(v and v < len(ids) for v in (change.download, change.upload)):
                            raise HTTPException(422, "Лимит слишком мал для распределения")
                        keys = {"w:" + change.wan}
                    else:
                        if not ids or not ids <= live:
                            raise HTTPException(422, "Проверьте выбранные движки")
                        keys = {"e:" + i for i in ids}
                    for key in keys:
                        item = p.setdefault(key, {"base": [0, 0]})
                        for j, field in enumerate(FIELDS):
                            rate = getattr(change, field)
                            if rate is None:
                                continue
                            if until:
                                item[field] = {"rate": rate, "until": until}
                            else:
                                item.pop(field, None)
                                item["base"][j] = rate
                state["undo"] = {"ids": sorted(ids), "items": {key: old.get(key, {"base": [0, 0]}) for key in keys}}
            repo = EngineRepository(session)
            for i in sorted(ids):
                key = "e:" + i
                base = p.get(key, {}).get("base", [0, 0])
                if base == old.get(key, {}).get("base", [0, 0]):
                    continue
                if i not in known:
                    spec = self.pool.spec(i)
                    if not spec:
                        raise HTTPException(409, "Движок отсутствует в реестре")
                    await repo.upsert(
                        engine_id=i,
                        url=spec.url,
                        storage_prefix=spec.storage_prefix,
                        media_path=spec.media_path,
                        listen_port=spec.listen_port,
                    )
                await repo.set_limits(i, *base)
            state["revision"] += 1
            state["managed"] = sorted(set(state["managed"]) | ids)
            event = {
                "at": now,
                "actor": actor,
                "action": change.action,
                "ids": sorted(ids),
                "wan": change.wan,
                "minutes": change.minutes,
                "until": until,
                "download": change.download,
                "upload": change.upload,
            }
            state["history"] = [event, *state["history"][:49]]
            await SettingsRepository(session).set(KEY, json.dumps(state, ensure_ascii=False))
            await session.commit()
            self.state = state
            self.pending.update(ids)
            self.wake.set()
            return self.view()

    async def legacy(self, ids, body, actor):
        if ids:
            await self.change(
                Change(
                    action="engines",
                    ids=ids,
                    revision=self.state["revision"],
                    download=body.download_limit or 0,
                    upload=body.upload_limit or 0,
                ),
                actor,
            )
            await self.tick()

    def controls(self, eid):
        if eid in self.pending or eid in self.previous_members or eid in self.previous_timers:
            return True
        item = self.state["policy"].get("e:" + eid, {})
        if any(item.get(f, {}).get("until", 0) > time.time() for f in FIELDS):
            return True
        return any(
            eid in ids and any(effective(self.state["policy"], "w:" + w, time.time()))
            for w, ids in groups_for(self.pool).items()
        )

    async def tick(self):
        async with self.tick_lock:
            await self.reconcile()

    async def reconcile(self):
        if not self.state["managed"]:
            return
        policy = self.state["policy"]
        now = time.time()
        timers = {
            k[2:]
            for k, item in policy.items()
            if k.startswith("e:") and any(item.get(f, {}).get("until", 0) > now for f in FIELDS)
        }
        wan_active = any(k.startswith("w:") and any(effective(policy, k, now)) for k in policy)
        if not (self.pending or timers or self.previous_timers or wan_active or self.previous_members):
            return
        revision = self.state["revision"]
        stats = await self.pool.session_stats_all(deadline=3)
        async with self.lock:
            if revision != self.state["revision"]:
                return
            groups = groups_for(self.pool)
            targets = plan(policy, groups, stats, now)
            members = {
                i
                for w, ids in groups.items()
                if any(effective(policy, "w:" + w, now))
                for i in ids
            }
            controlled = self.pending | timers | self.previous_timers | members | self.previous_members
            pending = controlled - set(stats)
            changes = {}
            for eid, target in targets.items():
                if eid not in controlled:
                    continue
                st = stats[eid]
                if st.get("error") or st.get("stale"):
                    pending.add(eid)
                    continue
                actual = [st.get(f + "_limit") or 0 for f in FIELDS]
                if st.get("creator_upload_hold"):
                    actual[1] = st.get("upload_limit_desired", actual[1])
                if actual != target or eid in self.pending:
                    changes[eid] = (actual, target)

            async def send(eid, values):
                try:
                    reply = await asyncio.wait_for(self.pool.client_for(eid).set_session_limits(*values), timeout=4)
                    if not reply or reply.get("error"):
                        pending.add(eid)
                except Exception:
                    pending.add(eid)

            # Reduce both directions before granting spare bandwidth to another member.
            first, second = {}, {}
            for eid, (current, target) in changes.items():
                low = [min(a or b, b or a) for a, b in zip(current, target)]
                if low != current or low == target:
                    first[eid] = low
                if low != target:
                    second[eid] = target
            await asyncio.gather(*(send(k, val) for k, val in first.items()))
            blocked = set(pending)
            for wan, ids in groups.items():
                if any(effective(policy, "w:" + wan, now)) and pending.intersection(ids):
                    blocked.update(ids)
            pending.update(blocked.intersection(second))
            await asyncio.gather(*(send(k, val) for k, val in second.items() if k not in blocked))
            self.previous_timers = timers
            self.previous_members = members
            self.pending = pending

    async def run(self):
        while True:
            self.wake.clear()
            try:
                await self.tick()
            except Exception:
                log.exception("speed policy reconciliation failed")
            try:
                await asyncio.wait_for(self.wake.wait(), timeout=5)
            except asyncio.TimeoutError:
                pass


@router.get("/speed-policy")
async def get_policy(request: Request):
    if request.state.principal.role == "viewer":
        raise HTTPException(403, "Требуется оператор")
    return request.app.state.speed_policy.view()


@router.post("/speed-policy")
async def change_policy(request: Request, body: Change):
    return await request.app.state.speed_policy.change(body, request.state.principal.name)

"""Клиент каталога RuDub (api.hlsvoid.xyz).

Ключ только из окружения CT400, в git его нет. Пустой ключ — клиент не
создаётся, и «Создать и раздавать» в каталог ничего не шлёт.
"""

from __future__ import annotations

import os
import time

import httpx

from seeding_api.catalog_names import search_queries, title_matches

DEFAULT_BASE = "https://api.hlsvoid.xyz"


class CatalogError(Exception):
    def __init__(self, message: str, *, duplicate: bool = False):
        super().__init__(message)
        self.duplicate = duplicate


class CatalogKeyError(ValueError):
    pass


def normalize_catalog_api_key(value: str | None) -> str:
    """Пустая строка стирает ключ. Иначе одна строка без пробелов, её целиком не показываем."""
    text = (value or "").strip()
    if not text:
        return ""
    if any(ch.isspace() for ch in text) or not 20 <= len(text) <= 200:
        raise CatalogKeyError("Ключ каталога — одна строка без пробелов")
    return text


def catalog_key_hint(value: str | None) -> str:
    text = (value or "").strip()
    if not text:
        return ""
    if len(text) <= 8:
        return "задан"
    return text[:8] + "…"


class CatalogClient:
    def __init__(
        self,
        base: str,
        api_key: str,
        *,
        channel: int = 2,
        transport: httpx.BaseTransport | None = None,
    ):
        self._base = base.rstrip("/")
        self._api_key = api_key
        self._channel = channel
        self._transport = transport
        self._token = ""
        self._token_until = 0.0

    async def find_candidates(self, title: str) -> list[dict]:
        found: list[dict] = []
        seen: set[int] = set()
        async with self._http() as http:
            for query in search_queries(title):
                for row in await self._search(http, query):
                    row_id = int(row.get("id") or 0)
                    if row_id in seen:
                        continue
                    seen.add(row_id)
                    found.append(row)
                if any(title_matches(row, title) for row in found):
                    break
        return found

    async def add_torrent(
        self, release_id: int, payload: bytes, filename: str, video_format: str
    ) -> None:
        async with self._http() as http:
            token = await self._bearer(http)
            response = await http.post(
                f"{self._base}/api/v1/releases/{release_id}/torrents",
                headers={"Authorization": f"Bearer {token}"},
                files={"file": (filename, payload, "application/x-bittorrent")},
                data={"video_format": video_format},
            )
            self._raise_for_status(response)

    async def replace_torrent(
        self, release_id: int, torrent_id: int, payload: bytes, filename: str
    ) -> None:
        async with self._http() as http:
            token = await self._bearer(http)
            response = await http.post(
                f"{self._base}/api/v1/releases/{release_id}/torrents/{torrent_id}/replace",
                headers={"Authorization": f"Bearer {token}"},
                files={"file": (filename, payload, "application/x-bittorrent")},
            )
            self._raise_for_status(response)

    async def freshen(self, release_id: int) -> None:
        async with self._http() as http:
            token = await self._bearer(http)
            response = await http.post(
                f"{self._base}/api/v1/releases/{release_id}/freshen",
                headers={"Authorization": f"Bearer {token}"},
            )
            self._raise_for_status(response)

    def _http(self) -> httpx.AsyncClient:
        kwargs: dict = {"timeout": 60}
        if self._transport is not None:
            kwargs["transport"] = self._transport
        return httpx.AsyncClient(**kwargs)

    async def _bearer(self, http: httpx.AsyncClient) -> str:
        now = time.monotonic()
        if self._token and now < self._token_until:
            return self._token
        response = await http.post(
            f"{self._base}/api/v1/auth/token",
            json={"apikey": self._api_key},
        )
        self._raise_for_status(response)
        body = response.json()
        token = body.get("token") if isinstance(body, dict) else ""
        if not token:
            raise CatalogError("каталог не выдал сессию")
        self._token = str(token)
        self._token_until = now + 50 * 60
        return self._token

    async def _search(self, http: httpx.AsyncClient, query: str) -> list[dict]:
        token = await self._bearer(http)
        response = await http.get(
            f"{self._base}/api/v1/releases",
            headers={"Authorization": f"Bearer {token}"},
            params={
                "limit": "50",
                "filter[search]": query,
                "filter[channel]": str(self._channel),
                "filter[type]": "serial",
            },
        )
        self._raise_for_status(response)
        body = response.json()
        rows = body.get("results") if isinstance(body, dict) else None
        return list(rows or [])

    @staticmethod
    def _raise_for_status(response: httpx.Response) -> None:
        if response.status_code < 400:
            return
        detail = _error_detail(response)
        duplicate = response.status_code == 400 and "info_hash" in detail and "существует" in detail
        raise CatalogError(detail or f"каталог ответил {response.status_code}", duplicate=duplicate)


def catalog_client_for_key(api_key: str) -> CatalogClient | None:
    key = (api_key or "").strip()
    if not key:
        return None
    base = os.getenv("SEEDING_CATALOG_API_BASE", DEFAULT_BASE).strip() or DEFAULT_BASE
    try:
        channel = int(os.getenv("SEEDING_CATALOG_CHANNEL", "2"))
    except ValueError:
        channel = 2
    return CatalogClient(base, key, channel=channel)


async def catalog_client_for_principal(session, principal) -> CatalogClient | None:
    """Ключ берётся у вошедшего по логину. Общего ключа на весь CT400 нет."""
    if getattr(principal, "source", "") != "session":
        return None
    from seeding_db.repository import UserRepository

    user = await UserRepository(session).get_by_username(getattr(principal, "name", ""))
    if user is None:
        return None
    return catalog_client_for_key(user.catalog_api_key)


def _error_detail(response: httpx.Response) -> str:
    try:
        body = response.json()
    except Exception:  # noqa: BLE001
        return (response.text or "")[:300]
    if isinstance(body, dict):
        raw = body.get("detail") or body.get("message") or body.get("error") or ""
        if isinstance(raw, list):
            raw = "; ".join(str(item) for item in raw)
        return str(raw)[:300]
    return str(body)[:300]

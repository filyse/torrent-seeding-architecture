"""Анонсер для новых .torrent. Хранится в app_settings (ключ announce_url).

Пустая строка — в файл трекер не пишется. Оркестратор шлёт значение на движки
при сохранении и когда движок регистрируется заново. Контейнер пересоздавать
не нужно: следующая сборка берёт адрес из памяти движка.
"""

from __future__ import annotations

from seeding_db.repository import SettingsRepository

ANNOUNCE_KEY = "announce_url"
DEFAULT_ANNOUNCE_URL = ""


class AnnounceUrlError(ValueError):
    pass


def normalize_announce_url(value: str | None) -> str:
    text = (value or "").strip()
    if not text:
        return ""
    if len(text) > 512 or any(ch.isspace() for ch in text):
        raise AnnounceUrlError("Анонсер — один http(s)-адрес без пробелов")
    if not text.startswith(("http://", "https://")):
        raise AnnounceUrlError("Анонсер должен начинаться с http:// или https://")
    return text


async def load_announce_url(session) -> str:
    raw = await SettingsRepository(session).get(ANNOUNCE_KEY)
    if not raw:
        return DEFAULT_ANNOUNCE_URL
    try:
        return normalize_announce_url(raw)
    except AnnounceUrlError:
        return DEFAULT_ANNOUNCE_URL


async def save_announce_url(session, url: str) -> str:
    cleaned = normalize_announce_url(url)
    await SettingsRepository(session).set(ANNOUNCE_KEY, cleaned)
    return cleaned

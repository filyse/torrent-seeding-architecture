"""Имя папки сезона → название, сезон и качество для каталога RuDub.

Папка вроде ``12.12.12.s01.HD1080p.WEBRip.Rus.RuDub.tv`` или
``9-1-1.Nashville.s02.WEBRip.x264.Rus.RuDub.tv``. Новую карточку по этому
имени не создаём: ищем уже существующую.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

# Четыре качества, без которых карточку не отмечаем свежей.
REQUIRED_QUALITIES = ("xvid", "x264", "hd720", "hd1080")

_QUALITY = (
    (re.compile(r"(?i)(?:^|[._])hd2160p?(?:[._]|$)"), "hd2160"),
    (re.compile(r"(?i)(?:^|[._])hd1080p?(?:[._]|$)"), "hd1080"),
    (re.compile(r"(?i)(?:^|[._])hd720p?(?:[._]|$)"), "hd720"),
    (re.compile(r"(?i)(?:^|[._])x264(?:[._]|$)"), "x264"),
    (re.compile(r"(?i)(?:^|[._])xvid(?:[._]|$)"), "xvid"),
)
_SEASON = re.compile(r"(?i)(?:^|[._])s(\d{1,2})(?:[._]|$)")
_TITLE_BREAK = re.compile(r"[^0-9a-zа-яё]+", re.IGNORECASE)


@dataclass(frozen=True)
class ParsedFolder:
    folder: str
    title: str
    season: int
    quality: str


def parse_release_folder(name: str) -> ParsedFolder | None:
    folder = (name or "").strip().rstrip("/\\").split("/")[-1].split("\\")[-1]
    if folder.lower().endswith(".torrent"):
        folder = folder[: -len(".torrent")]
    season_at = _SEASON.search(folder)
    if season_at is None:
        return None
    quality = ""
    for pattern, label in _QUALITY:
        if pattern.search(folder):
            quality = label
            break
    title = folder[: season_at.start()].strip("._ ")
    if not title or not quality:
        return None
    return ParsedFolder(
        folder=folder,
        title=title,
        season=int(season_at.group(1)),
        quality=quality,
    )


def normalize_title(value: str) -> str:
    """«9-1-1.Nashville» и «9-1-1: Nashville» сходятся в одну строку."""
    text = _TITLE_BREAK.sub(" ", (value or "").casefold())
    return " ".join(text.split())


def search_queries(title: str) -> list[str]:
    """Сначала вся строка, затем последнее слово, если поиск по всей ничего не нашёл.

    «12.12.12» ищется как «12 12 12»: в названии нет слова длиннее цифр.
    «9-1-1.Nashville» дополнительно ищется как «nashville», потому что двоеточие
    в карточке ломает запрос с дефисами.
    """
    spaced = normalize_title(title)
    if not spaced:
        return []
    queries = [spaced]
    words = [part for part in spaced.split() if len(part) >= 3 and not part.isdigit()]
    if words and words[-1] not in queries:
        queries.append(words[-1])
    return queries


def title_matches(row: dict, title: str) -> bool:
    want = normalize_title(title)
    if not want:
        return False
    for key in ("name_original", "name"):
        if normalize_title(str(row.get(key) or "")) == want:
            return True
    return False

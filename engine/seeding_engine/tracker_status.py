"""Текст для колонки «Сообщение» у трекера.

Ответ трекера libtorrent кладёт в ``message``. Если анонс не дошёл,
строка пустая, а причина лежит в ``last_error`` и в ``endpoints``.
"""

from __future__ import annotations

_UNREACHABLE = "skipping tracker announce (unreachable)"

_CATEGORY_ATTR = {
    "libtorrent": "libtorrent_category",
    "system": "system_category",
    "generic": "generic_category",
    "http": "http_category",
    "bdecode": "bdecode_category",
    "socks": "socks_category",
    "upnp": "upnp_category",
    "i2p": "i2p_category",
}


def _error_value(err) -> int:
    if err is None:
        return 0
    if isinstance(err, dict):
        raw = err.get("value", 0)
    else:
        raw = getattr(err, "value", 0)
        if callable(raw):
            try:
                raw = raw()
            except Exception:  # noqa: BLE001
                return 0
    try:
        return int(raw or 0)
    except (TypeError, ValueError):
        return 0


def _category(lt, name: str):
    attr = _CATEGORY_ATTR.get(name)
    if not attr or not hasattr(lt, attr):
        return None
    try:
        return getattr(lt, attr)()
    except Exception:  # noqa: BLE001
        return None


def error_text(lt, err) -> str:
    """Человекочитаемый текст last_error. Пустая строка — ошибки нет."""
    if lt is None or _error_value(err) == 0:
        return ""
    if isinstance(err, dict):
        cat = _category(lt, str(err.get("category") or ""))
        if cat is None:
            return ""
        try:
            return str(lt.error_code(_error_value(err), cat).message() or "").strip()
        except Exception:  # noqa: BLE001
            return ""
    message = getattr(err, "message", None)
    if callable(message):
        try:
            return str(message() or "").strip()
        except Exception:  # noqa: BLE001
            return ""
    return str(message or "").strip()


def _get(node, name: str, default=None):
    if isinstance(node, dict):
        return node.get(name, default)
    return getattr(node, name, default)


def _walk(lt, node, found: list[str]) -> None:
    if isinstance(node, (list, tuple)):
        for item in node:
            _walk(lt, item, found)
        return
    if node is None or isinstance(node, (str, bytes, int, float)):
        return
    text = error_text(lt, _get(node, "last_error"))
    if text:
        found.append(text)
    for key in ("endpoints", "info_hashes"):
        child = _get(node, key, None)
        if child:
            _walk(lt, child, found)


def _verified(tr) -> bool:
    return bool(_get(tr, "verified", False))


def announce_should_retry(message: str) -> bool:
    """Отказ «хеша ещё нет» стоит повторить. Лимит частоты — нет: повтор его только продлит."""
    text = (message or "").strip().lower()
    if not text:
        return False
    if "too frequent" in text or "minimum interval" in text or "min interval" in text:
        return False
    return (
        "failure" in text
        or "unregistered" in text
        or "invalid info_hash" in text
        or "invalid infohash" in text
    )


def tracker_announce_message(tr, lt) -> str:
    """Строка колонки «Сообщение».

    Текст трекера важнее транспортной ошибки. Пометку «с этого адреса нет
    маршрута» не показываем, если трекер уже ответил или с другого адреса
    есть конкретная ошибка.
    """
    direct = str(_get(tr, "message", "") or "").strip()
    found: list[str] = []
    _walk(lt, tr, found)
    ordered: list[str] = []
    for text in ([direct] if direct else []) + found:
        if text and text not in ordered:
            ordered.append(text)
    useful = [text for text in ordered if text != _UNREACHABLE]
    # verified: анонсер уже прислал ответ. Пропуск с петли и чужого моста
    # к этому ответу не относится.
    if _verified(tr):
        chosen = useful
    else:
        chosen = useful or ordered
    return "; ".join(chosen[:3])


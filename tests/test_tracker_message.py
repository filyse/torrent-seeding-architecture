"""Колонка «Сообщение» берёт текст трекера, а при пустом ответе — last_error."""

from seeding_engine.tracker_status import announce_should_retry, tracker_announce_message

UNREACHABLE = "skipping tracker announce (unreachable)"


class _Code:
    def __init__(self, value: int, text: str) -> None:
        self._value = value
        self._text = text

    def message(self) -> str:
        return self._text


class _Lt:
    def libtorrent_category(self):
        return "libtorrent"

    def system_category(self):
        return "system"

    def error_code(self, value: int, category):
        if category == "libtorrent" and value == 36:
            return _Code(value, "timed out")
        if category == "libtorrent" and value == 180:
            return _Code(value, UNREACHABLE)
        if category == "system" and value == 110:
            return _Code(value, "Connection timed out")
        return _Code(value, "")


def _endpoint(value: int, category: str = "libtorrent") -> dict:
    return {
        "message": "",
        "last_error": {"value": value, "category": category},
        "info_hashes": [
            {"message": "", "last_error": {"value": value, "category": category}},
        ],
    }


def test_unknown_hash_is_retried_rate_limit_is_not():
    assert announce_should_retry("tracker sent a failure message")
    assert announce_should_retry("unregistered torrent")
    assert announce_should_retry("Invalid info_hash")
    assert not announce_should_retry("")
    assert not announce_should_retry("Announce too frequent. Please respect the minimum interval.")


def test_tracker_text_wins_over_transport_error():
    tr = {
        "message": "unregistered torrent",
        "last_error": {"value": 36, "category": "libtorrent"},
        "endpoints": [_endpoint(36)],
    }
    assert tracker_announce_message(tr, _Lt()) == "unregistered torrent; timed out"


def test_timeout_hides_unreachable_interfaces():
    tr = {
        "message": "",
        "last_error": {"value": 180, "category": "libtorrent"},
        "endpoints": [
            _endpoint(180),
            _endpoint(36),
            _endpoint(180),
        ],
    }
    assert tracker_announce_message(tr, _Lt()) == "timed out"


def test_verified_reply_hides_unreachable():
    tr = {
        "message": "",
        "verified": True,
        "last_error": {"value": 180, "category": "libtorrent"},
        "endpoints": [_endpoint(180), _endpoint(180)],
    }
    assert tracker_announce_message(tr, _Lt()) == ""


def test_verified_keeps_tracker_reply():
    tr = {
        "message": "unregistered torrent",
        "verified": True,
        "last_error": {"value": 180, "category": "libtorrent"},
        "endpoints": [_endpoint(180)],
    }
    assert tracker_announce_message(tr, _Lt()) == "unregistered torrent"


def test_only_unreachable_is_shown():
    tr = {
        "message": "",
        "last_error": {"value": 180, "category": "libtorrent"},
        "endpoints": [_endpoint(180)],
    }
    assert tracker_announce_message(tr, _Lt()) == UNREACHABLE


def test_zero_error_stays_empty():
    tr = {
        "message": "",
        "last_error": {"value": 0, "category": "system"},
        "endpoints": [],
    }
    assert tracker_announce_message(tr, _Lt()) == ""


def test_system_category_is_decoded():
    tr = {
        "message": "",
        "last_error": {"value": 110, "category": "system"},
        "endpoints": [],
    }
    assert tracker_announce_message(tr, _Lt()) == "Connection timed out"


def test_error_code_object():
    class _Err:
        def value(self) -> int:
            return 36

        def message(self) -> str:
            return "timed out"

    class _Tr:
        message = ""
        last_error = _Err()
        endpoints = []

    assert tracker_announce_message(_Tr(), _Lt()) == "timed out"


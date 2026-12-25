"""Анонсер новых торрентов: пусто по умолчанию, иначе один http(s)-адрес."""

import pytest
from seeding_api.announce_policy import AnnounceUrlError, normalize_announce_url


def test_empty_is_default():
    assert normalize_announce_url(None) == ""
    assert normalize_announce_url("   ") == ""


def test_https_announce_is_kept():
    url = "https://rdbtr.rudub.space/announce.php"
    assert normalize_announce_url(f"  {url}  ") == url


def test_rejects_non_http():
    with pytest.raises(AnnounceUrlError):
        normalize_announce_url("rdbtr.rudub.space/announce.php")

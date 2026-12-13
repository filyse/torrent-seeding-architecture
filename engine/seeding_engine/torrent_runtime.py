"""Рантайм раздачи: libtorrent или in-memory mock (если биндинги недоступны)."""

from __future__ import annotations

import asyncio
import logging
import os
import shutil
import tarfile
import threading
import time
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from pathlib import Path

import httpx

from seeding_engine.check_admit import CheckAdmit, UserPauseStore
from seeding_engine.check_rate import CheckRate
from seeding_engine.fastresume_io import (
    delete_fastresume,
    ensure_engine_dirs,
    fastresume_dir,
    fastresume_path,
    pop_alert_events,
    resume_alert_mask,
    save_resume_data_blocking,
    session_state_path,
    try_read_resume_params,
)
from seeding_engine.disk_queue import DiskQueue
from seeding_engine.hash_queue import HashQueue
from seeding_engine.seed_count import fetch_scrape, swarm_cache_ttl
from seeding_engine.tracker_status import announce_should_retry, tracker_announce_message
from seeding_engine.storage_guard import assert_content_mounted, files_cover
from seeding_engine.store import RuntimeHandle, RuntimeStore
from seeding_engine.sysinfo import storage_kind
from seeding_engine.unchoke import (
    DEFAULT_UNCHOKE,
    env_unchoke_settings,
    normalize_unchoke_settings,
    unchoke_settings_for_lt,
)
from seeding_engine.upload_hold import CheckHoldTracker, SessionUploadGate, is_full_hash_check_state

log = logging.getLogger(__name__)


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or raw == "":
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return int(raw.strip())
    except ValueError:
        log.warning("%s ignored (not int): %s", name, raw)
        return default


def _clear_auto_managed_params(lt, p) -> None:
    """Сидбокс: ручное управление паузой. Снимаем auto_managed и paused у add_torrent_params,
    чтобы libtorrent не ставил готовые сиды на паузу сам и пауза от пользователя «прилипала»."""
    tf = getattr(lt, "torrent_flags", None)
    if tf is None:
        if hasattr(p, "auto_managed"):
            p.auto_managed = False
        if hasattr(p, "paused"):
            p.paused = False
        return
    try:
        flags = p.flags
        if hasattr(tf, "auto_managed"):
            flags &= ~tf.auto_managed
        if hasattr(tf, "paused"):
            flags &= ~tf.paused
        p.flags = flags
    except Exception as exc:  # noqa: BLE001
        log.warning("clear auto_managed on params failed: %s", exc)


def _params_paused(lt, p) -> bool:
    """Флаг paused в add_torrent_params. Это пауза из fastresume, до нашей очереди."""
    flags = getattr(lt, "torrent_flags", None)
    bit = getattr(flags, "paused", None) if flags is not None else None
    if bit is not None and hasattr(p, "flags"):
        try:
            return bool(int(p.flags) & int(bit))
        except (TypeError, ValueError):
            return False
    return bool(getattr(p, "paused", False))


def _params_set_paused(lt, p) -> None:
    flags = getattr(lt, "torrent_flags", None)
    bit = getattr(flags, "paused", None) if flags is not None else None
    if bit is not None and hasattr(p, "flags"):
        try:
            p.flags = int(p.flags) | int(bit)
            return
        except (TypeError, ValueError):
            pass
    if hasattr(p, "paused"):
        p.paused = True


def _set_seed_mode_param(lt, p) -> None:
    """Включить seed_mode на add_torrent_params: libtorrent принимает данные как готовые
    и проверяет кусок лениво при первом запросе пира — без полной перепроверки на диске."""
    try:
        tf = getattr(lt, "torrent_flags", None)
        if tf is not None and hasattr(tf, "seed_mode") and hasattr(p, "flags"):
            p.flags |= tf.seed_mode
            return
        atp = getattr(lt, "add_torrent_params", None)
        if atp is not None and hasattr(atp, "flag_seed_mode") and hasattr(p, "flags"):
            p.flags |= atp.flag_seed_mode
    except Exception as exc:  # noqa: BLE001
        log.warning("set seed_mode on params failed: %s", exc)


# Эвристика «приватного» трекера: многие ру-трекеры (rudub и т.п.) не ставят флаг
# private в метаданных, но используют passkey/authkey. Для таких раздач тоже нужно
# глушить DHT/PEX/LSD, иначе libtorrent тянет мусорные пиры из открытых сетей.
_PRIVATE_TRACKER_HINTS = (
    "passkey=",
    "authkey=",
    "torrent_pass=",
    "secret=",
    "/rss/",
    "/announce.php",
)


def _urls_look_private(urls) -> bool:
    for url in urls or ():
        low = str(url or "").lower()
        for hint in _PRIVATE_TRACKER_HINTS:
            if hint in low:
                return True
    return False


def _ti_is_private(ti) -> bool:
    """Раздача приватная, если выставлен флаг private ИЛИ трекер выглядит приватным."""
    if ti is None:
        return False
    try:
        if bool(ti.priv()):
            return True
    except Exception:  # noqa: BLE001
        pass
    try:
        urls = [t.url for t in ti.trackers()]
    except Exception:  # noqa: BLE001
        urls = []
    return _urls_look_private(urls)


def _tflag(lt, name):
    tf = getattr(lt, "torrent_flags", None)
    return getattr(tf, name, None) if tf is not None else None


def _private_flags_mask(lt) -> int:
    """Битовая маска disable_dht|disable_pex|disable_lsd (то, что есть в биндинге)."""
    tf = getattr(lt, "torrent_flags", None)
    if tf is None:
        return 0
    mask = 0
    for name in ("disable_dht", "disable_pex", "disable_lsd"):
        flag = getattr(tf, name, None)
        if flag is not None:
            mask |= int(flag)
    return mask


def _effective_disable_mask(lt, private: bool, net: dict | None) -> int:
    """Per-torrent маска отключений с учётом приватности и глобальной политики.

    DHT/LSD глобально гасятся на уровне сессии (enable_dht/enable_lsd), поэтому в
    per-torrent маску они попадают только для приватных раздач. У PEX глобального
    переключателя сессии в libtorrent 2.0 нет — поэтому глобальное отключение PEX
    эмулируем per-torrent флагом disable_pex."""
    net = net or {}
    mask = 0
    d = _tflag(lt, "disable_dht")
    if d is not None and private:
        mask |= int(d)
    ls = _tflag(lt, "disable_lsd")
    if ls is not None and private:
        mask |= int(ls)
    px = _tflag(lt, "disable_pex")
    if px is not None and (private or not net.get("pex", True)):
        mask |= int(px)
    return mask


def _handle_is_private(lt, h) -> bool:
    ti = None
    try:
        ti = h.torrent_file()
    except Exception:  # noqa: BLE001
        ti = None
    if _ti_is_private(ti):
        return True
    try:
        urls = []
        for t in h.trackers():
            if isinstance(t, dict):
                urls.append(t.get("url", ""))
            else:
                urls.append(getattr(t, "url", ""))
    except Exception:  # noqa: BLE001
        urls = []
    return _urls_look_private(urls)


def _params_is_private(lt, p) -> bool:
    priv = _ti_is_private(getattr(p, "ti", None))
    if not priv:
        try:
            urls = list(getattr(p, "trackers", []) or [])
        except Exception:  # noqa: BLE001
            urls = []
        priv = _urls_look_private(urls)
    return priv


def _apply_private_to_params(lt, p, net: dict | None = None) -> bool:
    """Выставить per-torrent отключения на add_torrent_params с учётом приватности
    раздачи и глобальной политики DHT/PEX/LSD."""
    priv = _params_is_private(lt, p)
    mask = _effective_disable_mask(lt, priv, net)
    if not mask:
        return False
    try:
        p.flags |= mask
    except Exception as exc:  # noqa: BLE001
        log.warning("apply private flags on params failed: %s", exc)
        return False
    if priv:
        log.info("private torrent detected -> DHT/PEX/LSD disabled")
    return True


# В колесе 2.1 нет enable_webtorrent. Пустой STUN и ноль offers — то, что
# settings_pack принимает: сессия не ходит на stun.l.google.com и не делает
# WebRTC-offer. Чужое имя роняет весь apply_settings, поэтому на 2.0.11,
# где этих ключей нет, словарь пустой.
_WEBTORRENT_OFF: dict[str, object] = {
    "webtorrent_stun_server": "",
    "max_webtorrent_offers": 0,
}


def webtorrent_off_settings(known: set[str] | None) -> dict[str, object]:
    """Настройки, глушащие WebTorrent, только из имён, которые сессия уже знает."""
    if not known:
        return {}
    return {key: value for key, value in _WEBTORRENT_OFF.items() if key in known}


def _error_code_value(errc) -> int:
    """Числовой код ошибки libtorrent.

    В биндинге `errc.value` — метод. Без вызова объект метода всегда истинный,
    и счётчик ошибок равен числу раздач.
    """
    if errc is None:
        return 0
    raw = getattr(errc, "value", 0)
    if callable(raw):
        try:
            raw = raw()
        except Exception:  # noqa: BLE001
            return 0
    try:
        return int(raw or 0)
    except (TypeError, ValueError):
        return 0


def _apply_libtorrent_session_settings(lt, ses) -> None:
    """DHT/LSD/UPnP/NAT-PMP и лимиты из env (разные версии биндингов — best effort)."""
    listen_ifs = os.getenv("LT_LISTEN_INTERFACES", "0.0.0.0:51413,[::]:51413").strip()
    settings: dict[str, object] = {
        "enable_dht": _env_bool("LT_ENABLE_DHT", True),
        "enable_lsd": _env_bool("LT_ENABLE_LSD", True),
        "enable_upnp": _env_bool("LT_ENABLE_UPNP", True),
        "enable_natpmp": _env_bool("LT_ENABLE_NATPMP", True),
        # Сидбокс: не даём auto-manager ставить сиды на паузу сверх лимитов.
        # -1 = без ограничения. Это и есть корневой фикс «после рестарта часть в паузе».
        "active_seeds": _env_int("LT_ACTIVE_SEEDS", -1),
        "active_downloads": _env_int("LT_ACTIVE_DOWNLOADS", -1),
        "active_limit": _env_int("LT_ACTIVE_LIMIT", -1),
        "dont_count_slow_torrents": _env_bool("LT_DONT_COUNT_SLOW", True),
    }
    known: set[str] = set()
    if hasattr(ses, "get_settings"):
        try:
            got = ses.get_settings()
            if isinstance(got, dict):
                known = set(got)
        except Exception:  # noqa: BLE001
            known = set()
    off = webtorrent_off_settings(known)
    if off:
        settings.update(off)
        log.info("webtorrent disabled (empty stun, offers=0)")
    # Включаем storage/error-категории алертов — без них не приходит
    # save_resume_data_alert (libtorrent 2.0), и счётчики не сохраняются.
    mask = resume_alert_mask(lt)
    # piece_finished_alert нужен для скорости проверки. Категория узкая:
    # кусок закончен, не каждый блок скачивания.
    piece_progress = getattr(getattr(lt, "alert_category", None), "piece_progress", None)
    if mask is not None and piece_progress is not None:
        mask |= int(piece_progress)
    if mask is not None:
        settings["alert_mask"] = mask
    if listen_ifs:
        settings["listen_interfaces"] = listen_ifs
    dl = os.getenv("LT_DOWNLOAD_RATE_LIMIT_BPS", "").strip()
    if dl != "":
        try:
            settings["download_rate_limit"] = int(dl)
        except ValueError:
            log.warning("LT_DOWNLOAD_RATE_LIMIT_BPS ignored (not int): %s", dl)
    ul = os.getenv("LT_UPLOAD_RATE_LIMIT_BPS", "").strip()
    if ul != "":
        try:
            settings["upload_rate_limit"] = int(ul)
        except ValueError:
            log.warning("LT_UPLOAD_RATE_LIMIT_BPS ignored (not int): %s", ul)
    cl = os.getenv("LT_CONNECTIONS_LIMIT", "").strip()
    if cl != "":
        try:
            settings["connections_limit"] = int(cl)
        except ValueError:
            log.warning("LT_CONNECTIONS_LIMIT ignored (not int): %s", cl)
    settings.update(unchoke_settings_for_lt(env_unchoke_settings()))

    try:
        if hasattr(ses, "apply_settings"):
            ses.apply_settings(settings)
            return
        if hasattr(ses, "set_settings") and hasattr(lt, "session_settings"):
            st = lt.session_settings()
            for key, val in settings.items():
                if hasattr(st, key):
                    setattr(st, key, val)
            ses.set_settings(st)
    except Exception as exc:  # noqa: BLE001
        log.warning("libtorrent session settings not fully applied: %s", exc)


def _try_import_libtorrent():
    try:
        import libtorrent as lt  # type: ignore

        return lt
    except ImportError:
        return None


class TorrentRuntime(ABC):
    backend_name: str

    @abstractmethod
    async def start(self) -> None: ...

    @abstractmethod
    async def stop(self) -> None: ...

    @abstractmethod
    async def add_torrent(
        self,
        db_id: int,
        magnet_uri: str | None,
        save_path: str,
        torrent_data: bytes | None = None,
        seed_mode: bool = False,
    ) -> RuntimeHandle: ...

    @abstractmethod
    async def pause(self, db_id: int) -> RuntimeHandle | None: ...

    @abstractmethod
    async def resume(self, db_id: int) -> RuntimeHandle | None: ...

    @abstractmethod
    async def get(self, db_id: int) -> RuntimeHandle | None: ...

    @abstractmethod
    async def list_all(self) -> list[RuntimeHandle]: ...

    @abstractmethod
    async def remove(
        self,
        db_id: int,
        *,
        delete_files: bool = False,
        save_path: str | None = None,
        display_name: str | None = None,
    ) -> bool: ...

    async def list_peers(self, db_id: int) -> list[dict[str, object]]:
        return []

    async def list_files(self, db_id: int) -> list[dict[str, object]]:
        return []

    async def set_file_priorities(self, db_id: int, priorities: dict[int, int]) -> bool:
        return False

    async def list_trackers(self, db_id: int) -> list[dict[str, object]]:
        return []

    async def recheck(self, db_id: int) -> bool:
        return False

    async def reannounce(self, db_id: int) -> bool:
        return False

    async def set_limits(
        self, db_id: int, download_limit: int | None, upload_limit: int | None
    ) -> RuntimeHandle | None:
        return None

    async def set_private(
        self, db_id: int, on: bool | None = None
    ) -> RuntimeHandle | None:
        return None

    async def net_settings(self) -> dict[str, bool]:
        return {"dht": True, "pex": True, "lsd": True}

    async def set_net(
        self, dht: bool | None = None, pex: bool | None = None, lsd: bool | None = None
    ) -> dict[str, bool]:
        return await self.net_settings()

    async def add_tracker(self, db_id: int, url: str) -> bool:
        return False

    async def remove_tracker(self, db_id: int, url: str) -> bool:
        return False

    async def session_stats(self) -> dict[str, object]:
        return {}

    async def net_status(self) -> dict[str, object]:
        return {}

    async def set_session_limits(
        self, download_limit: int | None, upload_limit: int | None
    ) -> dict[str, object]:
        return {}

    def set_creator_hold(self, active: bool) -> bool:
        """Временный кап отдачи на хеш. True — hold взят (HDD)."""
        return False

    def creator_hold_stats(self) -> dict[str, object]:
        return {
            "disk_kind": getattr(self, "disk_kind", "unknown"),
            "creator_upload_hold": False,
            "creator_upload_hold_bps": 0,
        }

    async def unchoke_settings(self) -> dict:
        return dict(DEFAULT_UNCHOKE)

    async def set_unchoke(
        self,
        unchoke_slots_limit: int | None = None,
        seed_choking_algorithm: str | None = None,
    ) -> dict:
        return await self.unchoke_settings()


class MockTorrentRuntime(TorrentRuntime):
    backend_name = "mock"

    def __init__(self) -> None:
        self._store = RuntimeStore()
        self._unchoke = dict(env_unchoke_settings())
        self.disk_kind = storage_kind()
        self._applied_upload = 0
        self._upload_gate = SessionUploadGate(apply=self._apply_session_upload)

    def _apply_session_upload(self, bps: int) -> None:
        self._applied_upload = max(0, int(bps))

    def set_creator_hold(self, active: bool) -> bool:
        if active:
            return self._upload_gate.begin_create(self.disk_kind)
        self._upload_gate.end_create()
        return False

    def creator_hold_stats(self) -> dict[str, object]:
        return {"disk_kind": self.disk_kind, **self._upload_gate.stats()}

    async def session_stats(self) -> dict[str, object]:
        return {
            "torrents": 0,
            "torrents_active": 0,
            "download_rate": 0,
            "upload_rate": 0,
            "upload_limit": self._applied_upload,
            **self.creator_hold_stats(),
        }

    async def set_session_limits(
        self, download_limit: int | None, upload_limit: int | None
    ) -> dict[str, object]:
        if upload_limit is not None:
            self._upload_gate.set_desired(int(upload_limit))
        return await self.session_stats()

    async def unchoke_settings(self) -> dict:
        return dict(self._unchoke)

    async def set_unchoke(
        self,
        unchoke_slots_limit: int | None = None,
        seed_choking_algorithm: str | None = None,
    ) -> dict:
        raw = dict(self._unchoke)
        if unchoke_slots_limit is not None:
            raw["unchoke_slots_limit"] = unchoke_slots_limit
        if seed_choking_algorithm is not None:
            raw["seed_choking_algorithm"] = seed_choking_algorithm
        self._unchoke = normalize_unchoke_settings(raw)
        return dict(self._unchoke)

    async def start(self) -> None:
        log.info("engine backend=mock (no libtorrent)")

    async def stop(self) -> None:
        pass

    async def add_torrent(
        self,
        db_id: int,
        magnet_uri: str | None,
        save_path: str,
        torrent_data: bytes | None = None,
        seed_mode: bool = False,
    ) -> RuntimeHandle:
        return self._store.upsert(db_id, magnet_uri, save_path)

    async def pause(self, db_id: int) -> RuntimeHandle | None:
        return self._store.set_paused(db_id, True)

    async def resume(self, db_id: int) -> RuntimeHandle | None:
        return self._store.set_paused(db_id, False)

    async def get(self, db_id: int) -> RuntimeHandle | None:
        return self._store.get(db_id)

    async def list_all(self) -> list[RuntimeHandle]:
        return self._store.list_all()

    async def remove(
        self,
        db_id: int,
        *,
        delete_files: bool = False,
        save_path: str | None = None,
        display_name: str | None = None,
    ) -> bool:
        return self._store.remove(db_id)


def _format_peer_endpoint(peer) -> str:
    ip = getattr(peer, "ip", None)
    if ip is None:
        return ""
    if hasattr(ip, "address") and hasattr(ip, "port"):
        try:
            addr = ip.address()
            port = ip.port()
            return f"{addr}:{port}"
        except Exception:  # noqa: BLE001
            pass
    s = str(ip).strip()
    if s.startswith("(") and "," in s:
        import ast

        try:
            parts = ast.literal_eval(s)
            if isinstance(parts, (tuple, list)) and len(parts) >= 2:
                return f"{parts[0]}:{parts[1]}"
        except (SyntaxError, ValueError):
            pass
    return s


# Имена флагов peer_info, которые показываем в UI. Сами значения — это битовые константы
# КЛАССА lt.peer_info (например peer_info.seed == 1024), а НЕ булевы атрибуты экземпляра.
_PEER_FLAG_NAMES = (
    "interesting",
    "choked",
    "remote_interested",
    "remote_choked",
    "supports_extensions",
    "local_connection",
    "handshake",
    "connecting",
    "on_parole",
    "seed",
    "optimistic_unchoke",
    "snubbed",
    "upload_only",
    "endgame_mode",
    "holepunched",
    # 2.1.2 больше не отдаёт константы utp_socket и ssl_socket. Пропуск
    # отсутствующего имени в _format_peer_flags оставляет остальные флаги.
    "utp_socket",
    "ssl_socket",
    "rc4_encrypted",
    "plaintext_encrypted",
)


def _format_peer_flags(peer, lt) -> str | None:
    """Декодируем битовую маску peer.flags через константы lt.peer_info.

    ВАЖНО: нельзя делать getattr(peer, "seed") — у экземпляра peer_info нет булевых полей
    seed/choked/..., есть только КЛАССОВЫЕ константы (биты), и getattr вернёт сам бит (≠0),
    из-за чего раньше у каждого пира «горели» все флаги сразу."""
    raw = getattr(peer, "flags", None)
    pi = getattr(lt, "peer_info", None) if lt is not None else None
    if raw is None or pi is None:
        return None
    try:
        bits = int(raw)
    except (TypeError, ValueError):
        return None
    labels: list[str] = []
    for name in _PEER_FLAG_NAMES:
        const = getattr(pi, name, None)
        if const is None:
            continue
        try:
            if bits & int(const):
                labels.append(name)
        except (TypeError, ValueError):
            continue
    return ", ".join(labels) if labels else None


def _peer_to_dict(peer, lt=None) -> dict[str, object]:
    progress: float | None = None
    if hasattr(peer, "progress"):
        try:
            progress = float(peer.progress)
        except (TypeError, ValueError):
            progress = None
    elif hasattr(peer, "progress_ppm"):
        try:
            progress = float(peer.progress_ppm) / 1_000_000.0
        except (TypeError, ValueError):
            progress = None

    down = int(
        getattr(peer, "down_speed", 0)
        or getattr(peer, "payload_down_speed", 0)
        or getattr(peer, "download_rate", 0)
        or 0
    )
    up = int(
        getattr(peer, "up_speed", 0)
        or getattr(peer, "payload_up_speed", 0)
        or getattr(peer, "upload_rate", 0)
        or 0
    )
    client = str(getattr(peer, "client", "") or "").strip() or None
    source = str(getattr(peer, "source", "") or "").strip() or None
    return {
        "endpoint": _format_peer_endpoint(peer),
        "client": client,
        "progress": progress,
        "download_rate": down,
        "upload_rate": up,
        "flags": _format_peer_flags(peer, lt),
        "source": source,
    }


def _info_hash_bytes(h) -> bytes | None:
    try:
        raw = h.info_hash() if callable(getattr(h, "info_hash", None)) else h.info_hash
    except Exception:  # noqa: BLE001
        return None
    if isinstance(raw, (bytes, bytearray)) and len(raw) == 20:
        return bytes(raw)
    text = str(raw or "")
    if len(text) == 40:
        try:
            return bytes.fromhex(text)
        except ValueError:
            return None
    return None


def _announce_url(h) -> str | None:
    if not hasattr(h, "trackers"):
        return None
    try:
        trackers = h.trackers()
    except Exception:  # noqa: BLE001
        return None
    for tr in trackers:
        url = tr.get("url") if isinstance(tr, dict) else getattr(tr, "url", None)
        url = str(url or "")
        if url.startswith("http"):
            return url
    return None


def _total_bytes_from_status(st, *names: str) -> int | None:
    for name in names:
        val = getattr(st, name, None)
        if val is None:
            continue
        try:
            n = int(val)
        except (TypeError, ValueError):
            continue
        if n >= 0:
            return n
    return None


def _match_handle(pairs: list, handle) -> int | None:
    for db_id, candidate in pairs:
        try:
            if candidate == handle:
                return int(db_id)
        except Exception:  # noqa: BLE001
            continue
    return None


def _piece_bytes(handle, piece: int) -> int:
    ti = handle.torrent_file() if callable(getattr(handle, "torrent_file", None)) else None
    if ti is None:
        return 0
    try:
        return int(ti.piece_size(piece))
    except Exception:  # noqa: BLE001
        try:
            return int(ti.piece_length())
        except Exception:  # noqa: BLE001
            return 0


def _state_label(lt, st) -> str:
    s = st.state
    if hasattr(s, "name"):
        return str(s.name)
    try:
        for name in dir(lt.torrent_status):
            if not name.startswith("state_"):
                continue
            if getattr(lt.torrent_status, name, None) == s:
                return name.removeprefix("state_")
    except Exception:  # noqa: BLE001
        pass
    return str(s)


def _listed_file_sizes(lt, handle) -> list[tuple[str, int]]:
    """Пути и размеры файлов раздачи. Pad-файлы v2 пропускаем: их нет на диске."""
    ti = handle.torrent_file() if callable(getattr(handle, "torrent_file", None)) else None
    if ti is None:
        return []
    files = ti.files()
    pad = 0
    flags_t = getattr(lt, "file_flags_t", None)
    if flags_t is not None:
        pad = int(getattr(flags_t, "flag_pad_file", 0) or 0)
    out: list[tuple[str, int]] = []
    for i in range(int(files.num_files())):
        size = int(files.file_size(i))
        if pad and hasattr(files, "file_flags"):
            try:
                if int(files.file_flags(i)) & pad:
                    continue
            except Exception:  # noqa: BLE001
                pass
        if size <= 0:
            continue
        out.append((str(files.file_path(i)), size))
    return out


def _resume_conflicts_with_files(lt, handle, save_path: str) -> bool:
    """fastresume говорит «качаем», а файлы на диске уже целые.

    Так бывает, если движок стартовал до диска и записал resume по пустому
    каталогу. Качать поверх нельзя.
    """
    try:
        st = handle.status() if callable(getattr(handle, "status", None)) else handle.status
    except Exception:  # noqa: BLE001
        return False
    label = _state_label(lt, st).strip().lower()
    if label not in {"downloading", "downloading_metadata"}:
        return False
    try:
        progress = float(getattr(st, "progress", 0) or 0)
    except (TypeError, ValueError):
        progress = 0.0
    if progress >= 0.999:
        return False
    try:
        listed = _listed_file_sizes(lt, handle)
    except Exception:  # noqa: BLE001
        return False
    return files_cover(Path(save_path), listed)


class LibtorrentTorrentRuntime(TorrentRuntime):
    backend_name = "libtorrent"

    def __init__(self) -> None:
        self._lt = _try_import_libtorrent()
        if self._lt is None:
            raise RuntimeError("libtorrent not importable")
        self._ses = None
        self._lock = asyncio.Lock()
        self._handles: dict[int, object] = {}
        # Мутации раздачи (pause/resume/force_recheck) и remove_torrent идут под
        # одним замком, а мутация — только если handle ещё наш (_call_live).
        # force_recheck по раздаче, у которой уже вызван remove_torrent, роняет
        # libtorrent 2.0.11 SIGSEGV (tests/test_alert_lifetime.py).
        self._lt_lock = threading.RLock()
        self._meta: dict[int, tuple[str | None, str]] = {}
        # Прогресс активного импорта (перенос с другого движка): db_id -> {phase, copied, total}.
        self._migrate_progress: dict[int, dict] = {}
        self._hash_queue = HashQueue(_env_int("SEEDING_HASH_PER_ENGINE", 2))
        self._check_admit = CheckAdmit(self._hash_queue.limit)
        self._check_rate = CheckRate()
        self._alert_task: asyncio.Task | None = None
        root = Path(os.getenv("SEEDING_DATA_ROOT", "/data"))
        self._user_pauses = UserPauseStore(root / ".state" / "user-paused.json")
        self._admit_task: asyncio.Task | None = None
        # Метаданные сетевого импорта, ожидающего поток контента: db_id -> {save_path, torrent_data, ...}.
        self._staged_imports: dict[int, dict] = {}
        self._listen_low = int(os.getenv("LT_LISTEN_PORT_LOW", "51413"))
        self._listen_high = int(os.getenv("LT_LISTEN_PORT_HIGH", "51413"))
        sp = session_state_path()
        self._state_path: str | None = str(sp) if sp else None
        # Периодическое сохранение fastresume/session.state — устойчивость к падению/kill -9.
        self._save_interval = _env_int("SEEDING_FASTRESUME_SAVE_INTERVAL", 300)
        self._save_task: asyncio.Task | None = None
        # Сериализует доступ к очереди алертов сессии (save_resume_data — async).
        self._resume_lock = asyncio.Lock()
        # Глобальная политика поиска пиров (переопределяется оркестратором при регистрации).
        self._net = {
            "dht": _env_bool("LT_ENABLE_DHT", True),
            "pex": _env_bool("LT_ENABLE_PEX", True),
            "lsd": _env_bool("LT_ENABLE_LSD", True),
        }
        self._unchoke = dict(env_unchoke_settings())
        self.disk_kind = storage_kind()
        # HDD и unknown — одна очередь на диск. SSD оставляет раздельные перенос и хеш.
        self._disk: DiskQueue | None = None
        self._glued: set[int] = set()
        self._assemble: dict[str, dict] = {}
        if self.disk_kind != "ssd":
            self._disk = DiskQueue(
                _env_int("SEEDING_DISK_PER_ENGINE", 4),
                admit_running=self._check_admit.running_count,
            )
            self._check_admit.set_limit(self._disk.limit)
        self._upload_gate = SessionUploadGate(apply=self._apply_session_upload)
        self._check_holds = CheckHoldTracker()
        # db_id -> (monotonic, сиды, личи). None в снимке, пока скрейпа не было.
        self._swarm_seeds: dict[int, tuple[float, int, int]] = {}
        self._scrape_cursor = 0
        self._scrape_task: asyncio.Task | None = None

    def _apply_session_upload(self, bps: int) -> None:
        ses = self._ses
        if ses is None or not hasattr(ses, "set_upload_rate_limit"):
            return
        ses.set_upload_rate_limit(max(0, int(bps)))

    def set_creator_hold(self, active: bool) -> bool:
        if active:
            return self._upload_gate.begin_create(self.disk_kind)
        self._upload_gate.end_create()
        return False

    def creator_hold_stats(self) -> dict[str, object]:
        return {"disk_kind": self.disk_kind, **self._upload_gate.stats()}

    async def start(self) -> None:
        # Раньше ensure_engine_dirs: не создавать подкаталог на системном диске,
        # если отдельный том ещё не примонтирован.
        assert_content_mounted()
        lt = self._lt
        state_path = self._state_path
        ensure_engine_dirs()

        def _mk():
            s = lt.session()
            if state_path and Path(state_path).is_file():
                try:
                    blob = Path(state_path).read_bytes()
                    s.load_state(lt.bdecode(blob))
                except Exception as exc:  # noqa: BLE001
                    log.warning("libtorrent load_state: %s", exc)
            _apply_libtorrent_session_settings(lt, s)
            if not os.getenv("LT_LISTEN_INTERFACES", "").strip():
                s.listen_on(self._listen_low, self._listen_high)
            return s

        async with self._lock:
            if self._ses is not None:
                return
            self._ses = await asyncio.to_thread(_mk)
        # load_state мог вернуть временный hold-кап (1 МБ/с) как upload_rate_limit.
        # Не копируем его в desired: постоянный лимит — из БД/API (register → set_session_limits).
        # Сразу перезаписываем сессию текущим desired (по умолчанию 0 = без лимита).
        try:
            self._upload_gate.set_desired(self._upload_gate.desired)
        except Exception:  # noqa: BLE001
            pass
        log.info(
            "libtorrent session started listen %s-%s storage=%s hold_cap=%s desired_ul=%s",
            self._listen_low,
            self._listen_high,
            self.disk_kind,
            self._upload_gate.hold.cap_bps,
            self._upload_gate.desired,
        )

        if _env_bool("SEEDING_ENGINE_SELF_RESTORE", True):
            try:
                n = await self._self_restore_from_disk()
                if n:
                    log.info("engine self-restore: loaded %s torrent(s) from disk on start", n)
            except Exception as exc:  # noqa: BLE001
                log.warning("engine self-restore failed: %s", exc)
        # Печать файла до первого resume очереди: пауза из старого fastresume
        # ещё точно пользовательская.
        self._user_pauses.seal()
        if self._admit_task is None:
            self._admit_task = asyncio.create_task(self._check_admit_loop())
            log.info("check queue limit=%s", self._check_admit.limit)
        if self._alert_task is None:
            self._alert_task = asyncio.create_task(self._check_alert_loop())

        if self._save_interval > 0 and self._save_task is None:
            self._save_task = asyncio.create_task(self._periodic_save_loop())
            log.info("periodic fastresume save every %ss", max(self._save_interval, 30))

    async def _persist_resume(self, handles_map: dict, *, ses=None) -> int:
        """Сохранить fastresume для раздач через async-механизм libtorrent 2.0.

        Сериализуем доступ к очереди алертов сессии — иначе параллельные сохранения
        будут «воровать» друг у друга save_resume_data_alert."""
        ses = ses if ses is not None else self._ses
        if ses is None or not handles_map:
            return 0
        async with self._resume_lock:
            saved, side = await asyncio.to_thread(
                save_resume_data_blocking, self._lt, ses, handles_map
            )
        self._account_piece_alerts(side)
        return saved

    def _write_session_state(self, ses, state_path: str) -> None:
        """session.state без временного hold-капа: иначе после рестарта 1 МБ/с залипает."""
        lt = self._lt
        desired = int(self._upload_gate.desired)
        held = bool(self._upload_gate.hold.active)
        cleared = False
        if held and hasattr(ses, "set_upload_rate_limit"):
            try:
                ses.set_upload_rate_limit(max(0, desired))
                cleared = True
            except Exception:  # noqa: BLE001
                cleared = False
        try:
            blob = lt.bencode(ses.save_state())
            Path(state_path).parent.mkdir(parents=True, exist_ok=True)
            Path(state_path).write_bytes(blob)
        finally:
            if cleared:
                try:
                    self._upload_gate.set_desired(desired)
                except Exception:  # noqa: BLE001
                    pass

    async def _save_all_to_disk(self) -> int:
        """Сохранить fastresume всех раздач + session.state. Reused периодикой и stop()."""
        async with self._lock:
            ses = self._ses
            handles = dict(self._handles)
        if ses is None:
            return 0
        saved = await self._persist_resume(handles, ses=ses)
        if self._state_path:
            state_path = self._state_path

            def _save_state(ses_inner=ses):
                try:
                    self._write_session_state(ses_inner, state_path)
                except Exception as exc:  # noqa: BLE001
                    log.warning("save_state: %s", exc)

            await asyncio.to_thread(_save_state)
        return saved

    async def _periodic_save_loop(self) -> None:
        interval = max(self._save_interval, 30)
        try:
            while True:
                await asyncio.sleep(interval)
                try:
                    n = await self._save_all_to_disk()
                    log.debug("periodic fastresume save: %s torrent(s)", n)
                except Exception as exc:  # noqa: BLE001
                    log.warning("periodic save loop iteration failed: %s", exc)
        except asyncio.CancelledError:
            raise

    async def stop(self) -> None:
        """Остановка сессии; при SEEDING_LT_STATE_FILE — сохранение состояния (best effort)."""
        lt = self._lt
        state_path = self._state_path
        if self._scrape_task is not None:
            self._scrape_task.cancel()
            self._scrape_task = None
        if self._alert_task is not None:
            self._alert_task.cancel()
            try:
                await self._alert_task
            except asyncio.CancelledError:
                pass
            except Exception:  # noqa: BLE001
                pass
            self._alert_task = None
        if self._admit_task is not None:
            self._admit_task.cancel()
            try:
                await self._admit_task
            except asyncio.CancelledError:
                pass
            except Exception:  # noqa: BLE001
                pass
            self._admit_task = None
        if self._save_task is not None:
            self._save_task.cancel()
            try:
                await self._save_task
            except asyncio.CancelledError:
                pass
            except Exception:  # noqa: BLE001
                pass
            self._save_task = None
        async with self._lock:
            ses = self._ses
            handles = dict(self._handles)
            self._ses = None
            self._handles.clear()
            self._meta.clear()
            if ses is None:
                return

        await self._persist_resume(handles, ses=ses)

        def _shutdown(ses_inner=ses):
            if state_path:
                try:
                    self._write_session_state(ses_inner, state_path)
                    log.info("libtorrent session state written to %s", state_path)
                except Exception as exc:  # noqa: BLE001
                    log.warning("libtorrent save_state: %s", exc)
            try:
                ses_inner.pause()
            except Exception as exc:  # noqa: BLE001
                log.warning("session pause: %s", exc)
            try:
                if hasattr(ses_inner, "abort"):
                    ses_inner.abort()
            except Exception as exc:  # noqa: BLE001
                log.debug("session abort: %s", exc)

        await asyncio.to_thread(_shutdown)
        log.info("libtorrent session stopped")

    async def add_torrent(
        self,
        db_id: int,
        magnet_uri: str | None,
        save_path: str,
        torrent_data: bytes | None = None,
        seed_mode: bool = False,
    ) -> RuntimeHandle:
        has_magnet = bool(magnet_uri and magnet_uri.startswith("magnet:"))
        has_file = bool(torrent_data)
        if not has_magnet and not has_file:
            raise ValueError("either magnet_uri or torrent_data is required")
        lt = self._lt
        async with self._lock:
            if self._ses is None:
                raise RuntimeError("session not started")
            ses = self._ses

        Path(save_path).mkdir(parents=True, exist_ok=True)

        fr = fastresume_path(db_id)
        if fr.is_file():
            try:
                h = await self._add_from_fastresume(db_id, save_path, magnet_uri, fr)
                async with self._lock:
                    self._handles[db_id] = h
                    self._meta[db_id] = (magnet_uri, save_path)
                return await self._snapshot(db_id)
            except Exception as exc:  # noqa: BLE001
                log.warning("fastresume add db_id=%s failed, fallback: %s", db_id, exc)

        def _add():
            if has_magnet and magnet_uri:
                # libtorrent 2.x: parse_magnet_uri(str) -> add_torrent_params
                try:
                    p = lt.parse_magnet_uri(magnet_uri)
                except TypeError:
                    p = lt.add_torrent_params()
                    lt.parse_magnet_uri(magnet_uri, p)
            else:
                p = lt.add_torrent_params()
                try:
                    p.ti = lt.torrent_info(lt.bdecode(torrent_data))
                except Exception as exc:  # noqa: BLE001
                    raise ValueError(f"invalid .torrent data: {exc}") from exc
            p.save_path = save_path
            _clear_auto_managed_params(lt, p)
            _apply_private_to_params(lt, p, self._net)
            # seed_mode: импорт уже готового контента (напр. из rtorrent) без полной
            # перепроверки — libtorrent считает данные на месте и хеширует кусок лениво
            # при первом запросе пира. Применимо только к .torrent (не magnet).
            if seed_mode and not has_magnet:
                _set_seed_mode_param(lt, p)
            return ses.add_torrent(p)

        try:
            h = await asyncio.to_thread(_add)
        except Exception as exc:  # noqa: BLE001
            raise ValueError(f"add_torrent failed: {exc}") from exc

        def _kickstart(handle):
            if hasattr(handle, "resume"):
                handle.resume()
            if hasattr(handle, "force_reannounce"):
                try:
                    handle.force_reannounce(0)
                except TypeError:
                    handle.force_reannounce()

        await asyncio.to_thread(_kickstart, h)

        if has_file and torrent_data:
            await asyncio.to_thread(self._persist_torrent_file, db_id, torrent_data)

        async with self._lock:
            self._handles[db_id] = h
            self._meta[db_id] = (magnet_uri, save_path)
        await self._persist_resume({db_id: h})
        # Первый анонс часто уходит раньше, чем трекер узнал хеш. На отказ
        # libtorrent сам больше не спрашивает до своего интервала.
        asyncio.create_task(self._retry_rejected_announce(db_id))
        return await self._snapshot(db_id)

    async def _add_from_fastresume(
        self,
        db_id: int,
        save_path: str,
        magnet_uri: str | None,
        fr_path: Path,
    ):
        lt = self._lt
        async with self._lock:
            if self._ses is None:
                raise RuntimeError("session not started")
            ses = self._ses

        blob = fr_path.read_bytes()
        # Снимок до потока: note_legacy пишем уже на цикле, не из to_thread.
        pauses_ready = self._user_pauses.ready
        known_user = self._user_pauses.is_user(db_id)

        def _add():
            params = try_read_resume_params(lt, blob, save_path)
            if params is None:
                raise ValueError("invalid fastresume data")
            user_paused = _params_paused(lt, params)
            keep_paused = user_paused and (not pauses_ready or known_user)
            if not keep_paused:
                # Не resume() сразу: иначе весь диск уходит в checking_files.
                _params_set_paused(lt, params)
            handle = ses.add_torrent(params)
            # Пока на паузе: если resume врёт, а файлы целые — сбросить карту кусков
            # до того, как очередь увидит «скачивание» и отпустит раздачу в рой.
            recheck = _resume_conflicts_with_files(lt, handle, save_path)
            if recheck:
                try:
                    handle.force_recheck()
                except Exception as exc:  # noqa: BLE001
                    log.warning("restore force_recheck db_id=%s: %s", db_id, exc)
            return handle, keep_paused, recheck

        h, keep_paused, recheck = await asyncio.to_thread(_add)
        if keep_paused and not pauses_ready:
            self._user_pauses.note_legacy(db_id)
        elif not keep_paused:
            self._check_admit.hold(db_id, recheck=recheck)
        if recheck:
            log.warning(
                "db_id=%s fastresume говорит, что файлов нет, но они уже лежат целиком; "
                "проверка хэша вместо скачивания",
                db_id,
            )
        log.info(
            "restored db_id=%s from fastresume %s%s",
            db_id,
            fr_path,
            " (user pause)" if keep_paused else " (check queue)",
        )
        return h

    def _torrent_files_dir(self) -> Path:
        root = Path(os.getenv("SEEDING_DATA_ROOT", "/data"))
        return root / ".torrents"

    async def read_torrent_file(self, db_id: int) -> bytes | None:
        """Сохранённый .torrent движка; если файла нет — собрать из живого handle."""
        path = self._torrent_files_dir() / f"{db_id}.torrent"
        if path.is_file():
            return await asyncio.to_thread(path.read_bytes)
        data = await self._export_torrent_from_handle(db_id)
        if data:
            await asyncio.to_thread(self._persist_torrent_file, db_id, data)
        return data

    async def _export_torrent_from_handle(self, db_id: int) -> bytes | None:
        """Собрать .torrent из torrent_info + трекеров, когда файла на диске нет (magnet)."""
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            return None
        lt = self._lt

        def _export() -> bytes | None:
            ti = h.torrent_file() if callable(getattr(h, "torrent_file", None)) else None
            if ti is None:
                return None
            try:
                ct = lt.create_torrent(ti)
            except Exception as exc:  # noqa: BLE001
                log.debug("create_torrent from handle db_id=%s: %s", db_id, exc)
                return None
            try:
                for tracker in h.trackers():
                    url = getattr(tracker, "url", None)
                    if url:
                        ct.add_tracker(str(url))
            except Exception as exc:  # noqa: BLE001
                log.debug("export trackers db_id=%s: %s", db_id, exc)
            try:
                return lt.bencode(ct.generate())
            except Exception as exc:  # noqa: BLE001
                log.debug("bencode exported torrent db_id=%s: %s", db_id, exc)
                return None

        return await asyncio.to_thread(_export)

    @staticmethod
    def _torrent_name_from_data(lt, torrent_data: bytes) -> str:
        ti = lt.torrent_info(lt.bdecode(torrent_data))
        return str(ti.name())

    async def import_local(
        self,
        db_id: int,
        save_path: str,
        src_content_path: str,
        torrent_data: bytes,
    ) -> RuntimeHandle:
        """Принять раздачу с другого движка одной машины: скопировать контент из
        read-only `src_content_path` (виден через общий /media-mount) в свой том, затем
        добавить торрент и перепроверить хэш — на выходе honest seeding/downloading."""
        lt = self._lt
        if not torrent_data:
            raise ValueError("torrent_data is required for import")
        src = Path(src_content_path)
        if not src.exists():
            raise ValueError(f"source content not found: {src_content_path}")

        name = await asyncio.to_thread(self._torrent_name_from_data, lt, torrent_data)
        if not name:
            raise ValueError("cannot resolve torrent name from metadata")

        Path(save_path).mkdir(parents=True, exist_ok=True)
        dst = Path(save_path) / name

        total = await asyncio.to_thread(self._dir_size, src)
        self._migrate_progress[db_id] = {"phase": "copying", "copied": 0, "total": total}

        def _copy() -> None:
            # Инкрементально (по файлам): уже скопированные файлы с совпадающим размером
            # пропускаются — это делает перенос возобновляемым после сбоя без копии с нуля.
            prog = self._migrate_progress.get(db_id)
            self._copy_incremental(src, dst, prog)

        try:
            await asyncio.to_thread(_copy)
            # Копия должна остаться 1000:1000 (uid FTP). Процесс и так uid 1000;
            # chown нужен, если контейнер всё же стартовал от root.
            await asyncio.to_thread(self._chown_tree, dst)
            self._migrate_progress[db_id] = {"phase": "checking", "copied": total, "total": total}
            handle = await self.add_torrent(db_id, None, save_path, torrent_data=torrent_data)
            # Перепроверяем скопированные данные: при совпадении пиров libtorrent поднимет до seeding.
            await self.recheck(db_id)
            return handle
        finally:
            # Прогресс копирования больше не нужен; recheck отслеживается через runtime snapshot.
            self._migrate_progress.pop(db_id, None)

    def migrate_progress(self, db_id: int) -> dict | None:
        """Снимок прогресса копирования контента при импорте (если идёт)."""
        prog = self._migrate_progress.get(db_id)
        return dict(prog) if prog is not None else None

    def stage_import(self, db_id: int, save_path: str, torrent_data: bytes, content_total: int) -> None:
        """Сохранить метаданные перед приёмом потока контента (см. import_remote)."""
        self._staged_imports[db_id] = {
            "save_path": save_path,
            "torrent_data": torrent_data,
            "content_total": int(content_total),
        }

    def pop_staged_import(self, db_id: int) -> dict | None:
        return self._staged_imports.pop(db_id, None)

    async def content_location(self, db_id: int) -> tuple[str, int] | None:
        """Путь к контенту раздачи на диске + суммарный размер (для сетевого переноса)."""
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            return None

        def _read() -> str | None:
            st = h.status() if callable(getattr(h, "status", None)) else h.status
            sp = str(getattr(st, "save_path", "") or "").strip()
            name = str(getattr(st, "name", "") or "").strip()
            if not sp or not name:
                return None
            return str(Path(sp) / name)

        path = await asyncio.to_thread(_read)
        if not path:
            return None
        total = await asyncio.to_thread(self._dir_size, Path(path))
        return path, total

    async def import_remote(
        self,
        db_id: int,
        save_path: str,
        torrent_data: bytes,
        content_total: int,
        src_iter: AsyncIterator[bytes],
    ) -> RuntimeHandle:
        """Принять раздачу с движка другой машины: распаковать tar-поток контента в свой том,
        затем add + recheck. Поток приходит из тела HTTP-запроса (оркестратор проксирует source)."""
        if not torrent_data:
            raise ValueError("torrent_data is required for import")
        Path(save_path).mkdir(parents=True, exist_ok=True)
        self._migrate_progress[db_id] = {"phase": "copying", "copied": 0, "total": int(content_total)}

        loop = asyncio.get_running_loop()
        rfd, wfd = os.pipe()

        extracted_tops: set[str] = set()

        def _extract() -> None:
            with os.fdopen(rfd, "rb") as rf, tarfile.open(fileobj=rf, mode="r|") as tf:
                # filter="data" блокирует path traversal и спец-файлы (Python 3.12+).
                # Идём по членам вручную (а не extractall) — чтобы запомнить top-level имена
                # и потом выставить владельца только на перенесённое дерево.
                for member in tf:
                    tf.extract(member, save_path, filter="data")
                    top = member.name.replace("\\", "/").lstrip("/").split("/", 1)[0].strip()
                    if top and top not in (".", ".."):
                        extracted_tops.add(top)

        extract_task = loop.run_in_executor(None, _extract)
        wf = os.fdopen(wfd, "wb")
        prog = self._migrate_progress.get(db_id)
        try:
            async for chunk in src_iter:
                if not chunk:
                    continue
                await loop.run_in_executor(None, wf.write, chunk)
                if prog is not None:
                    prog["copied"] = prog.get("copied", 0) + len(chunk)
        finally:
            try:
                wf.close()
            finally:
                await extract_task

        # Распакованное дерево должно быть 1000:1000 (uid FTP). Процесс и так uid 1000;
        # chown нужен, если контейнер всё же стартовал от root.
        for top in extracted_tops:
            await asyncio.to_thread(self._chown_tree, Path(save_path) / top)

        self._migrate_progress[db_id] = {
            "phase": "checking", "copied": int(content_total), "total": int(content_total),
        }
        try:
            handle = await self.add_torrent(db_id, None, save_path, torrent_data=torrent_data)
            await self.recheck(db_id)
            return handle
        finally:
            self._migrate_progress.pop(db_id, None)

    @staticmethod
    def _content_owner() -> tuple[int, int]:
        """uid:gid, которым должен принадлежать перенесённый контент. По умолчанию 1000:1000
        (как у уже импортированных раздач и FTP-пользователя), переопределяется через env.
        Значение -1 для компонента — «не менять» (os.chown игнорирует -1)."""
        def _val(name: str, default: int) -> int:
            raw = os.getenv(name, "").strip()
            if raw == "":
                return default
            try:
                return int(raw)
            except ValueError:
                return default
        return _val("SEEDING_CONTENT_UID", 1000), _val("SEEDING_CONTENT_GID", 1000)

    @classmethod
    def _chown_tree(cls, root: Path) -> None:
        """Выставить владельца (uid:gid из _content_owner) на дерево контента после переноса.
        Штатно процесс уже uid 1000, и libtorrent создаёт файлы им. chown остаётся на случай
        старта от root: иначе по FTP (uid 1000) к дереву нет доступа. Ошибки глушим."""
        uid, gid = cls._content_owner()
        if uid < 0 and gid < 0:
            return
        try:
            os.chown(root, uid, gid)
        except OSError:
            pass
        if not root.is_dir():
            return
        for dpath, dirs, files in os.walk(root):
            for name in dirs:
                try:
                    os.chown(os.path.join(dpath, name), uid, gid)
                except OSError:
                    pass
            for name in files:
                try:
                    os.chown(os.path.join(dpath, name), uid, gid)
                except OSError:
                    pass

    @staticmethod
    def _dir_size(src: Path) -> int:
        if src.is_file():
            try:
                return src.stat().st_size
            except OSError:
                return 0
        total = 0
        for root, _dirs, files in os.walk(src):
            for fn in files:
                try:
                    total += (Path(root) / fn).stat().st_size
                except OSError:
                    pass
        return total

    @staticmethod
    def _copy_incremental(src: Path, dst: Path, prog: dict | None) -> None:
        """Возобновляемое копирование по файлам: файл с совпадающим размером пропускается,
        остальные пишутся через `<имя>.part` + атомарный rename — частичная копия переживает
        обрыв, повтор докопирует недостающее (для отображения прогресса считаем байты)."""
        chunk = 4 * 1024 * 1024

        def _bump(n: int) -> None:
            if prog is not None:
                prog["copied"] = prog.get("copied", 0) + n

        def _copy_file(s: Path, d: Path) -> None:
            try:
                s_size = s.stat().st_size
            except OSError:
                s_size = 0
            if d.exists():
                try:
                    if d.stat().st_size == s_size:
                        _bump(s_size)  # уже на месте — пропускаем, но учитываем в прогрессе
                        return
                except OSError:
                    pass
            d.parent.mkdir(parents=True, exist_ok=True)
            part = d.with_name(d.name + ".part")
            with open(s, "rb") as fin, open(part, "wb") as fout:
                while True:
                    buf = fin.read(chunk)
                    if not buf:
                        break
                    fout.write(buf)
                    _bump(len(buf))
            try:
                shutil.copystat(s, part)
            except OSError:
                pass
            os.replace(part, d)

        if src.is_file():
            _copy_file(src, dst)
            return
        dst.mkdir(parents=True, exist_ok=True)
        for root, _dirs, files in os.walk(src):
            rel = Path(root).relative_to(src)
            target_dir = dst / rel
            target_dir.mkdir(parents=True, exist_ok=True)
            for fn in files:
                _copy_file(Path(root) / fn, target_dir / fn)

    # --- Возобновляемый сетевой перенос (per-file pull через оркестратор) ---
    @staticmethod
    def _safe_join(base: Path, rel: str) -> Path:
        """Склеить base + rel, не дав выйти за пределы base (защита от path traversal)."""
        target = (base / rel).resolve()
        base_r = base.resolve()
        if base_r != target and base_r not in target.parents:
            raise ValueError(f"unsafe path: {rel}")
        return target

    async def content_manifest(self, db_id: int) -> dict | None:
        """Список файлов контента раздачи (root + относительные пути и размеры)."""
        loc = await self.content_location(db_id)
        if loc is None:
            return None
        path, total = loc
        p = Path(path)

        def _scan() -> dict:
            files: list[dict] = []
            if p.is_file():
                files.append({"path": p.name, "size": p.stat().st_size})
                return {"root": p.name, "files": files, "total": total}
            for root, _dirs, fnames in os.walk(p):
                for fn in fnames:
                    fp = Path(root) / fn
                    try:
                        size = fp.stat().st_size
                    except OSError:
                        continue
                    files.append({"path": str(fp.relative_to(p)), "size": size})
            return {"root": p.name, "files": files, "total": total}

        return await asyncio.to_thread(_scan)

    @staticmethod
    def rel_under_content_root(base: Path, rel: str) -> str:
        """file_path из libtorrent часто начинается с имени корня раздачи."""
        rel_n = rel.replace("\\", "/").lstrip("/")
        prefix = base.name.replace("\\", "/") + "/"
        if rel_n.startswith(prefix):
            return rel_n[len(prefix) :]
        return rel_n

    async def content_file_path(self, db_id: int, rel: str) -> Path | None:
        """Абсолютный путь к файлу контента (для отдачи с поддержкой Range)."""
        loc = await self.content_location(db_id)
        if loc is None:
            return None
        base = Path(loc[0])
        rel_n = self.rel_under_content_root(base, rel)
        if base.is_file():
            return base if rel_n in ("", base.name) else None
        return self._safe_join(base, rel_n)

    @staticmethod
    def import_file_size(save_path: str, root: str, rel: str) -> int:
        """Сколько байт файла уже лежит у приёмника (для возобновления с этого смещения)."""
        base = Path(save_path) / root
        try:
            target = LibtorrentTorrentRuntime._safe_join(base, rel)
        except ValueError:
            return 0
        try:
            return target.stat().st_size if target.is_file() else 0
        except OSError:
            return 0

    async def import_file_write(
        self, save_path: str, root: str, rel: str, offset: int, src_iter: AsyncIterator[bytes]
    ) -> int:
        """Дописать файл приёмника с указанного смещения (возобновляемый сетевой приём)."""
        base = Path(save_path) / root
        target = self._safe_join(base, rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        loop = asyncio.get_running_loop()

        def _open():
            f = open(target, "r+b" if target.exists() else "wb")
            f.seek(int(offset))
            f.truncate()
            return f

        f = await loop.run_in_executor(None, _open)
        written = 0
        try:
            async for chunk in src_iter:
                if not chunk:
                    continue
                await loop.run_in_executor(None, f.write, chunk)
                written += len(chunk)
        finally:
            await loop.run_in_executor(None, f.close)
        return written

    async def import_finalize(self, db_id: int) -> RuntimeHandle | None:
        """Завершить возобновляемый импорт: add + recheck по уже собранному на диске контенту."""
        staged = self._staged_imports.pop(db_id, None)
        if staged is None:
            return None
        handle = await self.add_torrent(
            db_id, None, staged["save_path"], torrent_data=staged["torrent_data"]
        )
        # Собранное дерево должно быть 1000:1000 (uid FTP), в том числе если процесс был root.
        try:
            name = await asyncio.to_thread(
                self._torrent_name_from_data, self._lt, staged["torrent_data"]
            )
            if name:
                await asyncio.to_thread(self._chown_tree, Path(staged["save_path"]) / name)
        except Exception as exc:  # noqa: BLE001
            log.warning("chown after import_finalize failed for db_id=%s: %s", db_id, exc)
        await self.recheck(db_id)
        return handle

    # --- Прямой перенос движок→движок (приёмник тянет контент у источника сам) ---
    @staticmethod
    def _peer_client(base_url: str, timeout) -> httpx.AsyncClient:
        """httpx-клиент к движку-источнику: общий токен X-Engine-Token + TLS-CA как у оркестратора."""
        token = os.getenv("SEEDING_ENGINE_API_TOKEN", "").strip()
        headers = {"X-Engine-Token": token} if token else None
        verify: object = True
        if base_url.startswith("https://"):
            ca = os.getenv("SEEDING_ENGINE_TLS_CA", "").strip()
            verify = ca if ca else True
        transport = httpx.AsyncHTTPTransport(verify=verify)
        return httpx.AsyncClient(
            base_url=base_url.rstrip("/"), timeout=timeout, transport=transport, headers=headers
        )

    async def peer_reachable(self, source_url: str) -> dict:
        """Проверить, видит ли этот движок источник напрямую (для авто-выбора direct)."""
        import time as _t

        timeout = httpx.Timeout(connect=5.0, read=10.0, write=10.0, pool=5.0)
        t0 = _t.monotonic()
        try:
            async with self._peer_client(source_url, timeout) as client:
                r = await client.get("/internal/v1/health")
                r.raise_for_status()
            return {"reachable": True, "latency_ms": round((_t.monotonic() - t0) * 1000, 1)}
        except (httpx.HTTPError, OSError) as exc:
            return {"reachable": False, "error": str(exc)[:200]}

    async def import_direct(
        self, db_id: int, save_path: str, torrent_data: bytes, source_url: str
    ) -> RuntimeHandle:
        """Принять раздачу, СКАЧАВ контент напрямую у движка-источника (минуя оркестратор).

        Возобновляемо: пофайлово, уже принятые файлы/байты пропускаются (Range)."""
        if not torrent_data:
            raise ValueError("torrent_data is required for import")
        Path(save_path).mkdir(parents=True, exist_ok=True)
        timeout = httpx.Timeout(connect=30.0, read=None, write=None, pool=None)
        loop = asyncio.get_running_loop()

        async with self._peer_client(source_url, timeout) as client:
            mr = await client.get(f"/internal/v1/torrents/{db_id}/content-manifest")
            mr.raise_for_status()
            manifest = mr.json()
            root = str(manifest.get("root") or "")
            files = manifest.get("files") or []
            total = int(manifest.get("total") or sum(int(f.get("size") or 0) for f in files))
            self._migrate_progress[db_id] = {"phase": "copying", "copied": 0, "total": total}
            prog = self._migrate_progress[db_id]
            base = Path(save_path) / root

            for f in files:
                rel = str(f.get("path") or "")
                size = int(f.get("size") or 0)
                if not rel:
                    continue
                target = self._safe_join(base, rel)
                have = target.stat().st_size if target.is_file() else 0
                have = min(have, size)
                if size > 0 and have >= size:
                    prog["copied"] = prog.get("copied", 0) + size
                    continue
                prog["copied"] = prog.get("copied", 0) + have  # уже принятая часть
                target.parent.mkdir(parents=True, exist_ok=True)
                headers = {"Range": f"bytes={have}-"} if have > 0 else {}
                async with client.stream(
                    "GET", f"/internal/v1/torrents/{db_id}/content-file",
                    params={"path": rel}, headers=headers,
                ) as resp:
                    resp.raise_for_status()

                    def _open():
                        fobj = open(target, "r+b" if target.exists() else "wb")
                        fobj.seek(have)
                        fobj.truncate()
                        return fobj

                    fobj = await loop.run_in_executor(None, _open)
                    try:
                        async for chunk in resp.aiter_bytes():
                            await loop.run_in_executor(None, fobj.write, chunk)
                            prog["copied"] = prog.get("copied", 0) + len(chunk)
                    finally:
                        await loop.run_in_executor(None, fobj.close)

        # Прямой перенос должен остаться 1000:1000 (uid FTP), в том числе если процесс был root.
        await asyncio.to_thread(self._chown_tree, base)

        self._migrate_progress[db_id] = {"phase": "checking", "copied": total, "total": total}
        try:
            handle = await self.add_torrent(db_id, None, save_path, torrent_data=torrent_data)
            await self.recheck(db_id)
            return handle
        finally:
            self._migrate_progress.pop(db_id, None)

    def _persist_torrent_file(self, db_id: int, torrent_data: bytes) -> None:
        d = self._torrent_files_dir()
        d.mkdir(parents=True, exist_ok=True)
        path = d / f"{db_id}.torrent"
        path.write_bytes(torrent_data)
        log.info("saved .torrent for db_id=%s at %s", db_id, path)

    def _delete_persisted_torrent_file(self, db_id: int) -> None:
        path = self._torrent_files_dir() / f"{db_id}.torrent"
        if path.is_file():
            try:
                path.unlink()
            except OSError as exc:
                log.warning("remove .torrent db_id=%s: %s", db_id, exc)

    @staticmethod
    def _libtorrent_delete_flags(lt, delete_files: bool) -> int:
        if not delete_files:
            return 0
        flags = 0
        for parent in (
            getattr(lt, "session", None),
            getattr(lt, "remove_flags_t", None),
            getattr(lt, "options_t", None),
        ):
            if parent is None:
                continue
            for name in ("delete_files", "delete_partfile"):
                if hasattr(parent, name):
                    flags |= int(getattr(parent, name))
        return flags

    @staticmethod
    def _guess_content_paths(save_path: str | None, display_name: str | None) -> list[Path]:
        if not save_path:
            return []
        root = Path(save_path)
        paths: list[Path] = []
        name = (display_name or "").strip()
        if name.lower().endswith(".torrent"):
            name = name[: -len(".torrent")]
        if name:
            paths.append(root / name)
        return paths

    async def _collect_paths_from_handle_async(self, h, save_path_fallback: str | None) -> list[Path]:
        def _read():
            out: list[Path] = []
            st = h.status() if callable(getattr(h, "status", None)) else h.status
            sp = str(getattr(st, "save_path", "") or save_path_fallback or "").strip()
            if not sp:
                return out
            root = Path(sp)
            tname = str(getattr(st, "name", "") or "").strip()
            if tname:
                out.append(root / tname)
            try:
                ti = h.torrent_file() if callable(getattr(h, "torrent_file", None)) else None
                if ti is not None:
                    files = ti.files()
                    for i in range(files.num_files()):
                        out.append(root / files.file_path(i))
            except Exception as exc:  # noqa: BLE001
                log.debug("torrent_file paths db_id: %s", exc)
            return out

        return await asyncio.to_thread(_read)

    @staticmethod
    def _delete_paths_on_disk(paths: list[Path], save_path: str | None) -> None:
        data_root = Path(os.getenv("SEEDING_DATA_ROOT", "/data"))
        try:
            data_root_resolved = data_root.resolve()
        except OSError:
            data_root_resolved = data_root
        save_root: Path | None = None
        if save_path:
            sp = Path(save_path)
            try:
                save_root = sp.resolve()
            except OSError:
                save_root = sp

        seen: set[Path] = set()
        candidates: list[Path] = []
        for p in paths:
            try:
                resolved = p.resolve()
            except OSError:
                resolved = p
            if resolved in seen:
                continue
            # Никогда не удалять корень тома (/data) или голый save_path — только файлы раздачи.
            if resolved == data_root_resolved or (save_root is not None and resolved == save_root):
                log.warning("skip unsafe delete path %s", resolved)
                continue
            seen.add(resolved)
            candidates.append(resolved)

        for path in sorted(candidates, key=lambda p: len(p.parts), reverse=True):
            if not path.exists():
                continue
            try:
                if path.is_dir():
                    shutil.rmtree(path)
                    log.info("removed directory %s", path)
                else:
                    path.unlink()
                    log.info("removed file %s", path)
            except OSError as exc:
                log.warning("failed to remove %s: %s", path, exc)

    def _default_save_path(self) -> str:
        root = os.getenv("SEEDING_DATA_ROOT", "/data")
        sub = os.getenv("ENGINE_STORAGE_SUBDIR", "").strip()
        return str(Path(root) / sub) if sub else root

    def _save_path_from_resume(self, fr: Path) -> str:
        """save_path хранится внутри самого fastresume; читаем его, иначе дефолт движка."""
        lt = self._lt
        try:
            params = lt.read_resume_data(fr.read_bytes())
            sp = (getattr(params, "save_path", "") or "").strip()
            if sp:
                return sp
        except Exception:  # noqa: BLE001
            pass
        return self._default_save_path()

    async def _self_restore_from_disk(self) -> int:
        """При старте движка поднять все раздачи с собственного тома (fastresume + .torrents).
        Движок не читает БД — источник правды для рестарта движка это его собственный том,
        который зеркалит назначенные ему раздачи (создаётся при add, удаляется при remove)."""
        loaded = 0
        seen: set[int] = set()

        fr_dir = fastresume_dir()
        if fr_dir.is_dir():
            for fr in sorted(fr_dir.glob("*.fastresume")):
                try:
                    db_id = int(fr.stem)
                except ValueError:
                    continue
                async with self._lock:
                    if db_id in self._handles:
                        seen.add(db_id)
                        continue
                save_path = self._save_path_from_resume(fr)
                try:
                    h = await self._add_from_fastresume(db_id, save_path, None, fr)
                    async with self._lock:
                        self._handles[db_id] = h
                        self._meta[db_id] = (None, save_path)
                    seen.add(db_id)
                    loaded += 1
                except Exception as exc:  # noqa: BLE001
                    log.warning("self-restore fastresume db_id=%s failed: %s", db_id, exc)

        tdir = self._torrent_files_dir()
        if tdir.is_dir():
            default_sp = self._default_save_path()
            for tf in sorted(tdir.glob("*.torrent")):
                try:
                    db_id = int(tf.stem)
                except ValueError:
                    continue
                if db_id in seen:
                    continue
                async with self._lock:
                    if db_id in self._handles:
                        continue
                try:
                    await self.add_torrent(db_id, None, default_sp, torrent_data=tf.read_bytes())
                    loaded += 1
                except Exception as exc:  # noqa: BLE001
                    log.warning("self-restore torrent db_id=%s failed: %s", db_id, exc)

        return loaded

    async def restore_from_disk(self, db_id: int, save_path: str) -> RuntimeHandle | None:
        """Перезагрузить из fastresume или /data/.torrents/{id}.torrent (после рестарта движка)."""
        fr = fastresume_path(db_id)
        if fr.is_file():
            async with self._lock:
                if db_id in self._handles:
                    return await self._snapshot(db_id)
            try:
                h = await self._add_from_fastresume(db_id, save_path, None, fr)
                async with self._lock:
                    self._handles[db_id] = h
                    self._meta[db_id] = (None, save_path)
                return await self._snapshot(db_id)
            except Exception as exc:  # noqa: BLE001
                log.warning("restore fastresume db_id=%s failed: %s", db_id, exc)

        path = self._torrent_files_dir() / f"{db_id}.torrent"
        if not path.is_file():
            return None
        data = path.read_bytes()
        async with self._lock:
            if db_id in self._handles:
                return await self._snapshot(db_id)
        return await self.add_torrent(db_id, None, save_path, torrent_data=data)

    async def _snapshot(self, db_id: int) -> RuntimeHandle:
        lt = self._lt
        async with self._lock:
            h = self._handles.get(db_id)
            meta = self._meta.get(db_id)
        if h is None or meta is None:
            raise KeyError(db_id)
        magnet_uri, save_path = meta

        def _read():
            if hasattr(h, "is_valid") and not h.is_valid():
                return None
            try:
                st = h.status() if callable(getattr(h, "status", None)) else h.status
            except RuntimeError as exc:
                if "invalid torrent handle" in str(exc):
                    return None
                raise
            ih_raw = h.info_hash() if callable(getattr(h, "info_hash", None)) else h.info_hash
            ih = str(ih_raw)
            paused = bool(getattr(st, "paused", False))
            if not paused and hasattr(lt, "torrent_flags"):
                try:
                    paused = bool(h.flags() & lt.torrent_flags.paused)
                except Exception:  # noqa: BLE001
                    pass
            dl_limit = None
            up_limit = None
            try:
                dl_limit = int(h.download_limit())
            except Exception:  # noqa: BLE001
                pass
            try:
                up_limit = int(h.upload_limit())
            except Exception:  # noqa: BLE001
                pass
            private = None
            tf = getattr(lt, "torrent_flags", None)
            disable_dht = getattr(tf, "disable_dht", None) if tf is not None else None
            if disable_dht is not None:
                try:
                    private = bool(h.flags() & disable_dht)
                except Exception:  # noqa: BLE001
                    private = None
            return st, str(ih), paused, dl_limit, up_limit, private

        read = await asyncio.to_thread(_read)
        if read is None:
            await self._forget_handle(db_id, reason="invalid handle")
            raise KeyError(db_id)
        st, ih_hex, paused, dl_limit, up_limit, private = read
        zero = "0" * 40
        if not ih_hex or ih_hex == zero:
            ih_hex = None

        # all_time_upload — отдано за всё время (сохраняется в fastresume и переживает
        # рестарт движка); total_upload — только текущая сессия. Для «отдано всего»
        # нужен именно all_time_upload, иначе после рестарта счётчик обнуляется.
        uploaded = _total_bytes_from_status(st, "all_time_upload", "total_upload")
        downloaded = _total_bytes_from_status(st, "all_time_download", "total_download")
        size = _total_bytes_from_status(st, "total_wanted", "total")
        done = _total_bytes_from_status(st, "total_wanted_done", "total_done")
        dl_rate = int(getattr(st, "download_payload_rate", 0) or 0)
        lt_state = _state_label(lt, st)
        # Пауза очереди проверки — не пауза пользователя. Иначе бейдж «Пауза»,
        # а после рестарта файл user-paused снял бы её как чужую.
        disk_wait = self._disk is not None and await self._disk.is_check_queued(db_id)
        if self._check_admit.is_waiting(db_id) or self._hash_queue.is_queued(db_id) or disk_wait:
            # Ждёт слот. Без этой подписи раздача выглядит просто на паузе,
            # и перенос обрывается как неполная копия.
            paused = False
            lt_state = "queued_for_checking"
        elif self._check_admit.is_running(db_id) and not is_full_hash_check_state(lt_state):
            # Слот уже занят, а libtorrent часто успевает мигнуть в seeding.
            # Без этой подписи фильтр «Проверка» пустой, пока идёт очередь.
            paused = False
            lt_state = "checking_files"
        if db_id in self._glued and not is_full_hash_check_state(lt_state):
            # Слот переноса уже держит хеш этой копии. Пока он не дочитан,
            # снимок не должен показать готовый сид.
            paused = False
            lt_state = "checking_files"
        if is_full_hash_check_state(lt_state):
            check_rate = self._check_rate.rate(db_id, time.monotonic())
        else:
            self._check_rate.drop(db_id)
            check_rate = 0
        self._check_holds.observe(self._upload_gate, self.disk_kind, db_id, lt_state)

        ratio: float | None = None
        if uploaded is not None and downloaded:
            ratio = round(uploaded / downloaded, 4)
        # downloaded == 0 (импорт с сидбокса): рейтинг не определён → None (в UI «—»)

        eta: int | None = None
        if lt_state not in ("seeding", "finished") and dl_rate > 0 and size is not None and done is not None:
            remaining = size - done
            if remaining > 0:
                eta = int(remaining / dl_rate)

        added_time = None
        raw_added = getattr(st, "added_time", None)
        if raw_added is not None:
            try:
                added_time = int(raw_added)
            except (TypeError, ValueError):
                added_time = None

        return RuntimeHandle(
            db_id=db_id,
            magnet_uri=magnet_uri,
            save_path=save_path,
            runtime_status="paused" if paused else "active",
            info_hash=ih_hex,
            progress=float(st.progress),
            lt_state=lt_state,
            download_rate=dl_rate,
            upload_rate=int(getattr(st, "upload_payload_rate", 0) or 0),
            total_uploaded=uploaded,
            peers=int(getattr(st, "num_peers", 0) or 0),
            name=str(getattr(st, "name", "") or "") or None,
            size=size,
            downloaded=downloaded,
            num_seeds=self._cached_swarm_seeds(db_id),
            num_leechers=self._cached_swarm_leechers(db_id),
            ratio=ratio,
            eta=eta,
            added_time=added_time,
            download_limit=dl_limit,
            upload_limit=up_limit,
            private=private,
            check_rate=check_rate,
        )

    def _unset_auto_managed(self, h) -> None:
        lt = self._lt
        tf = getattr(lt, "torrent_flags", None)
        if tf is not None and hasattr(h, "unset_flags") and hasattr(tf, "auto_managed"):
            try:
                h.unset_flags(tf.auto_managed)
            except Exception as exc:  # noqa: BLE001
                log.warning("unset auto_managed failed: %s", exc)

    def _manual_pause(self, h) -> None:
        self._unset_auto_managed(h)
        h.pause()

    def _manual_resume(self, h) -> None:
        self._unset_auto_managed(h)
        h.resume()

    def _call_live(self, db_id: int, h, fn) -> bool:
        """fn(h), только если h всё ещё handle раздачи db_id. Вызывать из потока."""
        with self._lt_lock:
            if self._handles.get(db_id) is not h:
                return False
            fn(h)
            return True

    def _recheck_live(self, h) -> None:
        self._manual_resume(h)
        h.force_recheck()

    async def pause(self, db_id: int) -> RuntimeHandle | None:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            return None
        self._check_admit.drop(db_id)
        self._user_pauses.mark(db_id)
        if not await asyncio.to_thread(self._call_live, db_id, h, self._manual_pause):
            return None
        await self._persist_resume({db_id: h})
        return await self._snapshot(db_id)

    async def resume(self, db_id: int) -> RuntimeHandle | None:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            return None
        self._user_pauses.clear(db_id)
        self._check_admit.drop(db_id)
        if not await asyncio.to_thread(self._call_live, db_id, h, self._manual_resume):
            return None
        return await self._snapshot(db_id)

    async def get(self, db_id: int) -> RuntimeHandle | None:
        async with self._lock:
            ok = db_id in self._handles
        if not ok:
            return None
        try:
            return await self._snapshot(db_id)
        except KeyError:
            return None

    async def debug_torrent(self, db_id: int) -> dict | None:
        """Подробный статус libtorrent для диагностики (трекеры, ошибки, DHT)."""
        lt = self._lt
        async with self._lock:
            h = self._handles.get(db_id)
            ses = self._ses
        if h is None:
            return None

        def _collect():
            st = h.status() if callable(getattr(h, "status", None)) else h.status
            out: dict[str, object] = {
                "state": _state_label(lt, st),
                "progress": float(st.progress),
                "peers": int(getattr(st, "num_peers", 0) or 0),
                "seeds": self._cached_swarm_seeds(db_id),
                "connections": int(getattr(st, "num_connections", 0) or 0),
                "download_rate": int(getattr(st, "download_payload_rate", 0) or 0),
                "upload_rate": int(getattr(st, "upload_payload_rate", 0) or 0),
                "current_tracker": str(getattr(st, "current_tracker", "") or ""),
                "message": str(getattr(st, "message", "") or ""),
                "all_time_upload": int(getattr(st, "all_time_upload", 0) or 0),
                "total_upload": int(getattr(st, "total_upload", 0) or 0),
                "total_payload_upload": int(getattr(st, "total_payload_upload", 0) or 0),
                "active_time": int(getattr(st, "active_time", 0) or 0),
                "seeding_time": int(getattr(st, "seeding_time", 0) or 0),
            }
            errc = getattr(st, "errc", None)
            if errc is not None:
                out["errc"] = str(errc)
            if ses is not None and hasattr(ses, "status"):
                ss = ses.status() if callable(ses.status) else ses.status
                out["session"] = {
                    "listening_port": getattr(ss, "listening_port", None),
                    "dht_nodes": getattr(ss, "dht_nodes", None),
                    "has_incoming": getattr(ss, "has_incoming_connections", None),
                }
            trackers: list[dict[str, object]] = []
            if hasattr(h, "trackers"):
                try:
                    for tr in h.trackers():
                        trackers.append(
                            {
                                "url": str(getattr(tr, "url", tr)),
                                "state": str(getattr(tr, "state", "")),
                                "msg": str(getattr(tr, "message", "") or ""),
                                "peers": int(getattr(tr, "num_peers", 0) or 0),
                            }
                        )
                except Exception as exc:  # noqa: BLE001
                    trackers.append({"error": str(exc)})
            out["trackers"] = trackers
            return out

        return await asyncio.to_thread(_collect)

    async def list_peers(self, db_id: int) -> list[dict[str, object]]:
        lt = self._lt
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None or not hasattr(h, "get_peer_info"):
            return []

        def _read() -> list[dict[str, object]]:
            try:
                raw = h.get_peer_info()
            except Exception as exc:  # noqa: BLE001
                log.debug("get_peer_info db_id=%s: %s", db_id, exc)
                return []
            return [_peer_to_dict(p, lt) for p in raw]

        return await asyncio.to_thread(_read)

    async def list_files(self, db_id: int) -> list[dict[str, object]]:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            return []

        def _read() -> list[dict[str, object]]:
            ti = h.torrent_file() if callable(getattr(h, "torrent_file", None)) else None
            if ti is None:
                return []  # метаданные ещё не получены (magnet)
            files = ti.files()
            n = files.num_files()
            try:
                progress = list(h.file_progress())
            except Exception:  # noqa: BLE001
                progress = [0] * n
            try:
                prios = list(h.get_file_priorities())
            except Exception:  # noqa: BLE001
                try:
                    prios = list(h.file_priorities())
                except Exception:  # noqa: BLE001
                    prios = [4] * n
            out: list[dict[str, object]] = []
            for i in range(n):
                size = int(files.file_size(i))
                done = int(progress[i]) if i < len(progress) else 0
                out.append(
                    {
                        "index": i,
                        "path": str(files.file_path(i)),
                        "size": size,
                        "downloaded": done,
                        "progress": (done / size) if size > 0 else 1.0,
                        "priority": int(prios[i]) if i < len(prios) else 4,
                    }
                )
            return out

        return await asyncio.to_thread(_read)

    async def set_file_priorities(self, db_id: int, priorities: dict[int, int]) -> bool:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            return False

        def _apply() -> bool:
            ti = h.torrent_file() if callable(getattr(h, "torrent_file", None)) else None
            if ti is None:
                return False
            n = ti.files().num_files()
            try:
                cur = list(h.get_file_priorities())
            except Exception:  # noqa: BLE001
                cur = [4] * n
            for idx, prio in priorities.items():
                if 0 <= idx < n:
                    cur[idx] = max(0, min(7, int(prio)))
            try:
                h.prioritize_files(cur)
                return True
            except Exception as exc:  # noqa: BLE001
                log.warning("prioritize_files db_id=%s: %s", db_id, exc)
                return False

        ok = await asyncio.to_thread(_apply)
        if ok:
            await self._persist_resume({db_id: h})
        return ok

    async def list_trackers(self, db_id: int) -> list[dict[str, object]]:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None or not hasattr(h, "trackers"):
            return []

        def _read() -> list[dict[str, object]]:
            out: list[dict[str, object]] = []
            try:
                for tr in h.trackers():
                    out.append(
                        {
                            "url": str(tr.get("url") if isinstance(tr, dict) else getattr(tr, "url", tr)),
                            "tier": int(
                                tr.get("tier", 0) if isinstance(tr, dict) else getattr(tr, "tier", 0) or 0
                            ),
                            "message": tracker_announce_message(tr, self._lt),
                            "verified": bool(
                                tr.get("verified", False)
                                if isinstance(tr, dict)
                                else getattr(tr, "verified", False)
                            ),
                            "num_peers": int(
                                tr.get("num_peers", 0)
                                if isinstance(tr, dict)
                                else getattr(tr, "num_peers", 0) or 0
                            ),
                        }
                    )
            except Exception as exc:  # noqa: BLE001
                log.debug("trackers db_id=%s: %s", db_id, exc)
            return out

        return await asyncio.to_thread(_read)

    async def recheck(self, db_id: int) -> bool:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None or not hasattr(h, "force_recheck"):
            return False

        self._check_admit.drop(db_id)

        async def job() -> None:
            # Задача может ждать слот долго: берём handle заново и проверяем,
            # что раздачу за это время не удалили.
            async with self._lock:
                cur = self._handles.get(db_id)
            if cur is None:
                return
            if not await asyncio.to_thread(self._call_live, db_id, cur, self._recheck_live):
                return
            self._check_holds.note_recheck(self._upload_gate, self.disk_kind, db_id)
            await self._wait_hash_idle(db_id)

        if self._disk is not None and await self._disk.holds_torrent(db_id):
            # Хеш переноса сидит в уже занятом слоте копии и не встаёт за волной.
            self._glued.add(db_id)

            async def glued() -> None:
                try:
                    await job()
                finally:
                    self._glued.discard(db_id)

            asyncio.create_task(glued())
            return True
        if self._disk is not None:
            await self._disk.acquire(
                f"check-{db_id}",
                band="check",
                kind="recheck",
                torrent_id=db_id,
                on_start=job,
            )
            return True
        await self._hash_queue.submit(db_id, job)
        return True

    async def set_hash_limit(self, limit: int) -> dict[str, int]:
        if self._disk is not None:
            # На HDD лимит проверок — это лимит диска, его задаёт set_disk_limit.
            return {"hash_per_engine": max(1, min(8, int(limit)))}
        applied = await self._hash_queue.set_limit(limit)
        self._check_admit.set_limit(applied)
        return {"hash_per_engine": applied}

    async def set_disk_limit(self, limit: int) -> dict[str, int]:
        if self._disk is None:
            return {"disk_per_engine": max(1, min(8, int(limit))), "applied": 0}
        applied = await self._disk.set_limit(limit)
        self._check_admit.set_limit(applied)
        return {"disk_per_engine": applied, "applied": 1}

    def assemble_state(self, upload_id: str) -> dict | None:
        info = self._assemble.get(upload_id)
        return dict(info) if info is not None else None

    async def assemble_upload(self, storage, sess) -> str:
        """Поставить финальную сборку в дисковую очередь. Чанки слот не занимали."""
        prev = self._assemble.get(sess.id)
        if prev is not None and prev.get("assemble") in {"queued", "running", "done", "error"}:
            return str(prev["assemble"])
        if len(self._assemble) > 200:
            for key in list(self._assemble)[:50]:
                self._assemble.pop(key, None)
        self._assemble[sess.id] = {
            "assemble": "queued",
            "path": "",
            "size": sess.size,
            "jti": sess.jti,
        }

        async def run() -> None:
            if self._assemble.get(sess.id, {}).get("assemble") == "cancelled":
                return
            self._assemble[sess.id] = {
                "assemble": "running",
                "path": "",
                "size": sess.size,
                "jti": sess.jti,
            }
            try:
                path = await asyncio.to_thread(storage.complete, sess)
            except Exception as exc:  # noqa: BLE001
                if self._assemble.get(sess.id, {}).get("assemble") == "cancelled":
                    return
                self._assemble[sess.id] = {
                    "assemble": "error",
                    "path": "",
                    "size": sess.size,
                    "jti": sess.jti,
                    "error": str(exc),
                }
                return
            if self._assemble.get(sess.id, {}).get("assemble") == "cancelled":
                return
            self._assemble[sess.id] = {
                "assemble": "done",
                "path": str(path),
                "size": sess.size,
                "jti": sess.jti,
            }

        if self._disk is None:
            await run()
            return str(self._assemble.get(sess.id, {}).get("assemble") or "error")
        await self._disk.acquire(
            f"up-{sess.id}",
            band="user",
            kind="assemble",
            on_start=run,
            leased=False,
        )
        return str(self._assemble.get(sess.id, {}).get("assemble") or "queued")

    async def cancel_assemble(self, upload_id: str) -> None:
        info = self._assemble.get(upload_id)
        jti = info.get("jti") if info else None
        size = info.get("size") if info else 0
        self._assemble[upload_id] = {
            "assemble": "cancelled",
            "path": "",
            "size": size or 0,
            "jti": jti,
        }
        if self._disk is None:
            return
        if await self._disk.poll(f"up-{upload_id}") == "queued":
            await self._disk.release(f"up-{upload_id}")

    async def _check_admit_loop(self) -> None:
        try:
            while True:
                try:
                    await self._check_admit_once()
                except Exception:  # noqa: BLE001
                    log.exception("check admit tick")
                await asyncio.sleep(0.5)
        except asyncio.CancelledError:
            raise

    async def _check_admit_once(self) -> None:
        ids = self._check_admit.watch_ids()
        states: dict[int, str | None] = {}
        for db_id in ids:
            async with self._lock:
                alive = db_id in self._handles
            if not alive:
                states[db_id] = None
                continue
            state = await self._hash_state(db_id)
            states[db_id] = "" if state is None else state
        if self._disk is not None:
            await self._disk.expire()
            await self._disk.pump()
            busy = self._disk.blocks_checks()
        else:
            busy = self._hash_queue.running_count()
        actions = self._check_admit.tick(
            states,
            busy=busy,
            now=time.monotonic(),
        )
        for db_id in actions.pause:
            await self._queue_pause(db_id)
        for db_id in actions.resume:
            await self._queue_resume(db_id)
        if actions.pause or actions.resume:
            counts = self._check_admit.counts()
            log.info(
                "check queue resume=%s pause=%s held=%s queued=%s hashing=%s",
                actions.resume,
                actions.pause,
                counts["held"],
                counts["queued"],
                counts["hashing"],
            )

    async def _queue_pause(self, db_id: int) -> None:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            self._check_admit.drop(db_id)
            return
        await asyncio.to_thread(self._call_live, db_id, h, self._manual_pause)

    async def _queue_resume(self, db_id: int) -> None:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            self._check_admit.drop(db_id)
            return
        def _resume_or_recheck(handle) -> None:
            # Флаг жив, пока libtorrent ещё показывает downloading. Иначе один
            # тик «скачивание» отпускает раздачу, и она качает поверх целых файлов.
            if self._check_admit.wants_recheck(db_id):
                self._recheck_live(handle)
            else:
                self._manual_resume(handle)

        await asyncio.to_thread(self._call_live, db_id, h, _resume_or_recheck)

    async def _check_alert_loop(self) -> None:
        try:
            while True:
                try:
                    await self._drain_check_alerts()
                except Exception:  # noqa: BLE001
                    log.exception("check alert drain")
                await asyncio.sleep(0.4)
        except asyncio.CancelledError:
            raise

    async def _drain_check_alerts(self) -> None:
        async with self._lock:
            ses = self._ses
            pairs = list(self._handles.items())
        if ses is None:
            return
        async with self._resume_lock:
            events = await asyncio.to_thread(pop_alert_events, self._lt, ses)
        self._account_piece_alerts(events, pairs)

    def _account_piece_alerts(self, events: list, pairs: list | None = None) -> None:
        """Учесть снимки PieceDone в скорости проверки.

        Принимает только снимки из fastresume_io.pop_alert_events /
        save_resume_data_blocking, никогда сами алерты libtorrent."""
        if not events:
            return
        if pairs is None:
            pairs = list(self._handles.items())
        lt = self._lt
        now = time.monotonic()
        for ev in events:
            handle = getattr(ev, "handle", None)
            if handle is None:
                continue
            db_id = _match_handle(pairs, handle)
            if db_id is None:
                continue
            try:
                if hasattr(handle, "is_valid") and not handle.is_valid():
                    continue
                st = handle.status() if callable(getattr(handle, "status", None)) else handle.status
                if not is_full_hash_check_state(_state_label(lt, st)):
                    continue
                nbytes = _piece_bytes(handle, int(ev.piece))
            except Exception:  # noqa: BLE001
                continue
            self._check_rate.add(db_id, nbytes, now)

    async def _wait_hash_idle(self, db_id: int) -> None:
        """Слот хеша держим, пока libtorrent читает файлы, не только на время вызова."""
        deadline = time.monotonic() + 6 * 3600
        grace_until = time.monotonic() + 8
        saw = False
        while time.monotonic() < deadline:
            state = await self._hash_state(db_id)
            if state is None:
                return
            if is_full_hash_check_state(state):
                saw = True
            elif saw or time.monotonic() >= grace_until:
                return
            await asyncio.sleep(1)

    async def _hash_state(self, db_id: int) -> str | None:
        async with self._lock:
            h = self._handles.get(db_id)
            lt = self._lt
        if h is None:
            return None

        def _read() -> str:
            st = h.status() if callable(getattr(h, "status", None)) else h.status
            return _state_label(lt, st)

        try:
            return await asyncio.to_thread(_read)
        except Exception:  # noqa: BLE001
            return None

    async def _announce_rejected(self, db_id: int) -> bool:
        try:
            rows = await self.list_trackers(db_id)
        except Exception:  # noqa: BLE001
            return False
        return any(announce_should_retry(str(row.get("message") or "")) for row in rows)

    async def _retry_rejected_announce(self, db_id: int) -> None:
        """После проверки, если трекер ещё отвергает хеш, спросить ещё раз.

        Ручной «переанонс» делает то же самое. После failure reason libtorrent
        ждёт интервал трекера, и ошибка так и висит в карточке.
        """
        try:
            await self._wait_hash_idle(db_id)
            for delay in (5.0, 20.0):
                await asyncio.sleep(delay)
                if not await self._announce_rejected(db_id):
                    return
                await self.reannounce(db_id)
        except Exception:  # noqa: BLE001
            log.debug("retry announce db_id=%s skipped", db_id, exc_info=True)

    async def reannounce(self, db_id: int) -> bool:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None or not hasattr(h, "force_reannounce"):
            return False

        def _ann():
            try:
                h.force_reannounce(0)
            except TypeError:
                h.force_reannounce()

        await asyncio.to_thread(_ann)
        return True

    async def set_limits(
        self, db_id: int, download_limit: int | None, upload_limit: int | None
    ) -> RuntimeHandle | None:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            return None

        def _apply():
            if download_limit is not None and hasattr(h, "set_download_limit"):
                h.set_download_limit(max(0, int(download_limit)))
            if upload_limit is not None and hasattr(h, "set_upload_limit"):
                h.set_upload_limit(max(0, int(upload_limit)))

        await asyncio.to_thread(_apply)
        await self._persist_resume({db_id: h})
        return await self._snapshot(db_id)

    async def set_private(
        self, db_id: int, on: bool | None = None
    ) -> RuntimeHandle | None:
        """Включить/выключить приватный режим раздачи (DHT/PEX/LSD).

        on=None — автоопределение по флагу private/passkey трекера."""
        lt = self._lt
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None:
            return None
        full = _private_flags_mask(lt)

        def _apply():
            priv = on
            if priv is None:
                priv = _handle_is_private(lt, h)
            want_off = _effective_disable_mask(lt, bool(priv), self._net)
            want_on = full & ~want_off  # биты, которые нужно снять
            if full and hasattr(h, "set_flags") and hasattr(h, "unset_flags"):
                if want_off:
                    h.set_flags(want_off)
                if want_on:
                    h.unset_flags(want_on)
            # переаннонс, чтобы изменения подхватились трекером/сессией
            if hasattr(h, "force_reannounce"):
                try:
                    h.force_reannounce(0)
                except TypeError:
                    h.force_reannounce()

        await asyncio.to_thread(_apply)
        await self._persist_resume({db_id: h})
        return await self._snapshot(db_id)

    async def net_settings(self) -> dict[str, bool]:
        return dict(self._net)

    async def set_net(
        self, dht: bool | None = None, pex: bool | None = None, lsd: bool | None = None
    ) -> dict[str, bool]:
        """Глобально включить/выключить DHT/PEX/LSD на этом движке.

        DHT/LSD — настройки сессии libtorrent (применяются ко всем раздачам сразу).
        PEX глобального переключателя сессии не имеет, поэтому проходим по всем
        раздачам и ставим/снимаем per-torrent флаг disable_pex (приватные остаются
        без PEX в любом случае)."""
        lt = self._lt
        if dht is not None:
            self._net["dht"] = bool(dht)
        if pex is not None:
            self._net["pex"] = bool(pex)
        if lsd is not None:
            self._net["lsd"] = bool(lsd)
        async with self._lock:
            ses = self._ses
            handles = list(self._handles.values())

        def _apply():
            if ses is not None and hasattr(ses, "apply_settings"):
                try:
                    ses.apply_settings(
                        {"enable_dht": self._net["dht"], "enable_lsd": self._net["lsd"]}
                    )
                except Exception as exc:  # noqa: BLE001
                    log.warning("apply net session settings failed: %s", exc)
            px = _tflag(lt, "disable_pex")
            if px is None:
                return
            for h in handles:
                try:
                    priv = _handle_is_private(lt, h)
                    if (priv or not self._net["pex"]) and hasattr(h, "set_flags"):
                        h.set_flags(int(px))
                    elif hasattr(h, "unset_flags"):
                        h.unset_flags(int(px))
                except Exception:  # noqa: BLE001
                    pass

        await asyncio.to_thread(_apply)
        return dict(self._net)

    async def unchoke_settings(self) -> dict:
        return dict(self._unchoke)

    async def set_unchoke(
        self,
        unchoke_slots_limit: int | None = None,
        seed_choking_algorithm: str | None = None,
    ) -> dict:
        raw = dict(self._unchoke)
        if unchoke_slots_limit is not None:
            raw["unchoke_slots_limit"] = unchoke_slots_limit
        if seed_choking_algorithm is not None:
            raw["seed_choking_algorithm"] = seed_choking_algorithm
        self._unchoke = normalize_unchoke_settings(raw)
        packed = unchoke_settings_for_lt(self._unchoke)
        async with self._lock:
            ses = self._ses

        def _apply():
            if ses is None or not hasattr(ses, "apply_settings"):
                return
            try:
                ses.apply_settings(packed)
            except Exception as exc:  # noqa: BLE001
                log.warning("apply unchoke session settings failed: %s", exc)

        await asyncio.to_thread(_apply)
        log.info(
            "unchoke applied slots=%s algo=%s",
            self._unchoke["unchoke_slots_limit"],
            self._unchoke["seed_choking_algorithm"],
        )
        return dict(self._unchoke)

    async def add_tracker(self, db_id: int, url: str) -> bool:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None or not hasattr(h, "add_tracker"):
            return False
        url = url.strip()
        if not url:
            return False

        def _add():
            h.add_tracker({"url": url})

        await asyncio.to_thread(_add)
        return True

    async def remove_tracker(self, db_id: int, url: str) -> bool:
        async with self._lock:
            h = self._handles.get(db_id)
        if h is None or not hasattr(h, "trackers"):
            return False
        url = url.strip()
        if not url:
            return False

        def _remove() -> bool:
            kept: list[dict[str, object]] = []
            for tr in h.trackers():
                tr_url = str(tr.get("url") if isinstance(tr, dict) else getattr(tr, "url", tr))
                if tr_url == url:
                    continue
                tier = tr.get("tier", 0) if isinstance(tr, dict) else getattr(tr, "tier", 0) or 0
                kept.append({"url": tr_url, "tier": int(tier)})
            if hasattr(h, "replace_trackers"):
                h.replace_trackers(kept)
                return True
            if hasattr(h, "remove_tracker"):
                h.remove_tracker(url)
                return True
            return False

        return await asyncio.to_thread(_remove)

    def _cached_swarm_seeds(self, db_id: int) -> int | None:
        hit = self._swarm_seeds.get(db_id)
        if hit is None:
            return None
        return hit[1]

    def _cached_swarm_leechers(self, db_id: int) -> int | None:
        hit = self._swarm_seeds.get(db_id)
        if hit is None or len(hit) < 3:
            return None
        return hit[2]

    async def _refresh_swarm_seeds(self, limit: int = 16) -> None:
        """Несколько скрейпов за проход. libtorrent сам complete с анонса не пишет.

        Сначала раздачи без цифр и с нулём: иначе первая пустая цифра стоит в
        списке, пока очередь из сотни раздач не дойдёт до них снова.
        """
        now = time.monotonic()
        async with self._lock:
            handles = dict(self._handles)
        ids = list(handles)
        if not ids:
            return

        def stale(hit) -> bool:
            if hit is None or len(hit) < 3:
                return True
            return now - hit[0] >= swarm_cache_ttl(hit[1], hit[2])

        def pack(db_id: int) -> tuple[int, str, bytes] | None:
            url = _announce_url(handles[db_id])
            ih = _info_hash_bytes(handles[db_id])
            if url and ih:
                return (db_id, url, ih)
            return None

        empties: list[tuple[int, str, bytes]] = []
        rest: list[tuple[int, str, bytes]] = []
        start = self._scrape_cursor % len(ids)
        for i in range(len(ids)):
            db_id = ids[(start + i) % len(ids)]
            hit = self._swarm_seeds.get(db_id)
            if not stale(hit):
                continue
            item = pack(db_id)
            if item is None:
                continue
            if hit is None or (hit[1] <= 0 and hit[2] <= 0):
                empties.append(item)
            else:
                rest.append(item)
        budget = max(0, limit - min(8, len(empties)))
        taken_rest = rest[:budget]
        if taken_rest:
            last_id = taken_rest[-1][0]
            self._scrape_cursor = (ids.index(last_id) + 1) % len(ids)
        else:
            self._scrape_cursor = (start + 1) % len(ids)
        picked = empties[:8] + taken_rest
        if not picked:
            return

        def _run():
            out: list[tuple[int, int, int]] = []
            for db_id, url, ih in picked:
                try:
                    pair = fetch_scrape(url, ih)
                except Exception:  # noqa: BLE001
                    pair = None
                if pair is not None:
                    out.append((db_id, pair[0], pair[1]))
            return out

        rows = await asyncio.to_thread(_run)
        stamped = time.monotonic()
        for db_id, seeds, leechers in rows:
            self._swarm_seeds[db_id] = (stamped, seeds, leechers)

    def _kick_swarm_scrape(self) -> None:
        """Скрейп не должен задерживать /session/stats: от него зависит список движков."""
        task = self._scrape_task
        if task is not None and not task.done():
            return
        self._scrape_task = asyncio.create_task(self._refresh_swarm_seeds())

    async def session_stats(self) -> dict[str, object]:
        self._kick_swarm_scrape()
        async with self._lock:
            ses = self._ses
            handles = dict(self._handles)
        if ses is None:
            return {"torrents": 0}

        def _collect(handles_inner=handles, ses_inner=ses) -> dict[str, object]:
            ss = ses_inner.status() if callable(getattr(ses_inner, "status", None)) else ses_inner.status
            # Показываем ТОЛЬКО payload (полезные данные), без протокольного оверхеда
            # (DHT/трекеры/запросы кусков/uTP-ACK/ip-overhead): при чистой раздаче «Скачивание»
            # должно быть ~0, а не пара МБ/с встречного служебного трафика. На total
            # (download_rate/upload_rate) откатываемся, только если биндинг не отдаёт payload-поля
            # (тогда getattr вернёт None — отличаем от законного 0).
            dl_pl = getattr(ss, "payload_download_rate", None)
            up_pl = getattr(ss, "payload_upload_rate", None)
            dl_rate = int((dl_pl if dl_pl is not None else getattr(ss, "download_rate", 0)) or 0)
            up_rate = int((up_pl if up_pl is not None else getattr(ss, "upload_rate", 0)) or 0)
            total_up = 0
            total_dl = 0
            active = 0
            peers = 0
            seeds = 0
            leechers = 0
            errors = 0
            checking: set[int] = set()
            lt = self._lt
            for db_id, h in handles_inner.items():
                try:
                    st = h.status() if callable(getattr(h, "status", None)) else h.status
                    total_up += int(getattr(st, "all_time_upload", 0) or getattr(st, "total_upload", 0) or 0)
                    total_dl += int(getattr(st, "all_time_download", 0) or getattr(st, "total_download", 0) or 0)
                    if not getattr(st, "paused", False):
                        active += 1
                    peers += int(getattr(st, "num_peers", 0) or 0)
                    swarm = self._cached_swarm_seeds(int(db_id))
                    if swarm is not None:
                        seeds += swarm
                    swarm_l = self._cached_swarm_leechers(int(db_id))
                    if swarm_l is not None:
                        leechers += swarm_l
                    errc = getattr(st, "errc", None)
                    if _error_code_value(errc):
                        errors += 1
                    elif str(getattr(st, "error", "") or ""):
                        errors += 1
                    if is_full_hash_check_state(_state_label(lt, st)):
                        checking.add(int(db_id))
                except Exception:  # noqa: BLE001
                    continue
            self._check_holds.sync(self._upload_gate, self.disk_kind, checking)
            dl_lim = int(ses_inner.download_rate_limit()) if hasattr(ses_inner, "download_rate_limit") else 0
            up_lim = int(ses_inner.upload_rate_limit()) if hasattr(ses_inner, "upload_rate_limit") else 0
            # Порт слушателя отдаёт сам объект сессии (listen_port()), а не его status.
            listening_port = getattr(ss, "listening_port", None)
            if not listening_port and hasattr(ses_inner, "listen_port"):
                try:
                    lp = ses_inner.listen_port()
                    listening_port = int(lp) if lp else None
                except Exception:  # noqa: BLE001
                    listening_port = None
            return {
                "torrents": len(handles_inner),
                "torrents_active": active,
                "download_rate": dl_rate,
                "upload_rate": up_rate,
                "total_uploaded": total_up,
                "total_downloaded": total_dl,
                "download_limit": dl_lim,
                "upload_limit": up_lim,
                **self.creator_hold_stats(),
                "dht_nodes": getattr(ss, "dht_nodes", None),
                "listening_port": listening_port,
                "peers": peers,
                "seeds": seeds,
                "leechers": leechers,
                "errors": errors,
            }

        return await asyncio.to_thread(_collect)

    async def net_status(self) -> dict[str, object]:
        """Сетевой статус движка для проверки связности при онбординге:
        слушает ли libtorrent порт, был ли хоть один входящий коннект (признак, что
        BT-порт доступен снаружи / NAT проброшен), DHT-узлы и число пиров."""
        async with self._lock:
            ses = self._ses
            handles = dict(self._handles)
        configured: int | None = None
        ifs = os.getenv("LT_LISTEN_INTERFACES", "").strip()
        if ":" in ifs:
            tail = ifs.split(",")[0].rsplit(":", 1)[-1]
            if tail.isdigit():
                configured = int(tail)
        if configured is None:
            configured = self._listen_low
        if ses is None:
            return {"configured_port": configured, "listening": False}

        def _collect(ses_inner=ses, handles_inner=handles) -> dict[str, object]:
            ss = ses_inner.status() if callable(getattr(ses_inner, "status", None)) else ses_inner.status
            listening_port = getattr(ss, "listening_port", None)
            if not listening_port and hasattr(ses_inner, "listen_port"):
                try:
                    lp = ses_inner.listen_port()
                    listening_port = int(lp) if lp else None
                except Exception:  # noqa: BLE001
                    listening_port = None
            peers = 0
            for h in handles_inner.values():
                try:
                    st = h.status() if callable(getattr(h, "status", None)) else h.status
                    peers += int(getattr(st, "num_peers", 0) or 0)
                except Exception:  # noqa: BLE001
                    continue
            return {
                "configured_port": configured,
                "listening_port": listening_port,
                "listening": bool(listening_port),
                "has_incoming": getattr(ss, "has_incoming_connections", None),
                "dht_nodes": getattr(ss, "dht_nodes", None),
                "peers": peers,
            }

        return await asyncio.to_thread(_collect)

    async def set_session_limits(
        self, download_limit: int | None, upload_limit: int | None
    ) -> dict[str, object]:
        async with self._lock:
            ses = self._ses
        if ses is None:
            return {}

        def _apply():
            if download_limit is not None and hasattr(ses, "set_download_rate_limit"):
                ses.set_download_rate_limit(max(0, int(download_limit)))
            if upload_limit is not None:
                self._upload_gate.set_desired(int(upload_limit))

        await asyncio.to_thread(_apply)
        return await self.session_stats()

    async def _forget_handle(self, db_id: int, *, reason: str) -> None:
        """Снять ссылку, которой у libtorrent уже нет. Иначе один вызов status() роняет весь список."""
        log.warning("drop torrent handle db_id=%s (%s)", db_id, reason)
        async with self._lock:
            self._handles.pop(db_id, None)
            self._meta.pop(db_id, None)
        self._check_admit.drop(db_id)
        self._check_rate.drop(db_id)

    async def list_all(self) -> list[RuntimeHandle]:
        async with self._lock:
            ids = sorted(self._handles.keys())
        out: list[RuntimeHandle] = []
        for i in ids:
            try:
                out.append(await self._snapshot(i))
            except KeyError:
                continue
        return out

    async def remove(
        self,
        db_id: int,
        *,
        delete_files: bool = False,
        save_path: str | None = None,
        display_name: str | None = None,
    ) -> bool:
        async with self._lock:
            ses = self._ses
            h = self._handles.pop(db_id, None) if ses is not None else None
            self._meta.pop(db_id, None)
        self._check_holds.observe(self._upload_gate, self.disk_kind, db_id, "seeding")
        if ses is None:
            paths = self._guess_content_paths(save_path, display_name) if delete_files else []
            if delete_files and paths:
                await asyncio.to_thread(self._delete_paths_on_disk, paths, save_path)
            self._delete_persisted_torrent_file(db_id)
            delete_fastresume(db_id)
            return delete_files and bool(paths)
        paths: list[Path] = []
        had_handle = h is not None
        if h is not None:
            if delete_files:
                paths = await self._collect_paths_from_handle_async(h, save_path)
            lt = self._lt
            flags = self._libtorrent_delete_flags(lt, delete_files)

            def _rm():
                # Под _lt_lock: идущая мутация (_call_live) доработает до remove,
                # а следующая увидит, что db_id уже нет в _handles, и не тронет h.
                with self._lt_lock:
                    try:
                        if flags:
                            ses.remove_torrent(h, flags)
                        else:
                            ses.remove_torrent(h)
                    except Exception as exc:  # noqa: BLE001
                        log.warning("remove_torrent db_id=%s: %s", db_id, exc)

            await asyncio.to_thread(_rm)
        elif delete_files:
            paths = self._guess_content_paths(save_path, display_name)

        if delete_files:
            if not paths:
                paths = self._guess_content_paths(save_path, display_name)
            await asyncio.to_thread(self._delete_paths_on_disk, paths, save_path)

        self._delete_persisted_torrent_file(db_id)
        delete_fastresume(db_id)
        return had_handle or (delete_files and bool(paths))


def build_torrent_runtime() -> TorrentRuntime:
    mode = os.getenv("SEEDING_ENGINE_BACKEND", "auto").strip().lower()
    if mode == "mock":
        return MockTorrentRuntime()
    if mode == "libtorrent":
        if _try_import_libtorrent() is None:
            raise RuntimeError("SEEDING_ENGINE_BACKEND=libtorrent but libtorrent is not installed")
        return LibtorrentTorrentRuntime()
    if _try_import_libtorrent() is None:
        log.warning("libtorrent not found, using mock engine backend")
        return MockTorrentRuntime()
    return LibtorrentTorrentRuntime()

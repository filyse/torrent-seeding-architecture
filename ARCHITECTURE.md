# Архитектура: платформа раздачи торрентов

> Назначение: сервис **раздаёт (сидирует)** торренты через libtorrent — реальная сессия,
> пиры, трекеры, DHT. Создание `.torrent` из контента на диске движка — `/api/v1/creator`
> (не путать со списком раздач `/api/v1/torrents`). Вкладка MPW ходит в creator;
> при удалении задачи (кнопка или TTL) оркестратор шлёт в Kafka `creator.task.deleted`.

Актуально на: сентябрь 2026 (фазы 0–9+, creator, upload-edge/relay, download «через RU»; версии — [`CHANGELOG.md`](CHANGELOG.md)).

---

## 1. Что это и как работает простыми словами

1. Пользователь в **вебе** (или десктоп CLI / GUI) отправляет команду: добавить торрент
   (magnet / `.torrent`-файл / URL на `.torrent`), пауза, старт, удаление, лимиты, трекеры.
2. **API** (FastAPI) валидирует запрос, пишет в **БД** то, что должно пережить перезапуск
   (какой торрент, где хранить, метка, желаемый статус), и передаёт команду нужному **движку**.
3. **Движок** держит **libtorrent** и реально общается с сетью и диском: качает метаданные,
   проверяет хэш, раздаёт пирами, анонсит трекерам.
4. Состояние для UI снова отдаёт **API**: он опрашивает движок (runtime-снапшот) и
   агрегирует с данными БД.

Ключевой принцип разделения: **БД хранит «намерение» (intent), движок хранит «факт» (runtime)**.
Движок сам в БД не ходит. После рестарта контейнеров память движка пуста — **API при старте
восстанавливает раздачи** из БД (см. §6).

---

## 2. Компоненты

| Компонент | Технологии | Роль |
|-----------|-----------|------|
| `web/` | Vite + TypeScript, Motion, Lenis, nginx | Браузерный клиент; nginx проксирует `/api` → `api` |
| `desktop/` | Python CLI + GUI PySide6 | Клиент для Windows: `seeding-desktop` и `python -m seeding_desktop.gui` |
| `api/` | FastAPI, SQLAlchemy async | Публичный HTTP, оркестрация, восстановление, агрегация |
| `engine/` | Python + libtorrent | Сессия раздачи, внутренний HTTP API (:8081) |
| `db/` | SQLAlchemy + Alembic | Модели, миграции, репозитории — единственный владелец схемы |
| `queue/` | ARQ + Redis | Фоновые задачи (sync runtime→БД, restore, bulk-register) |

Границы (правило «без лапши»):
- Бизнес-логика раздачи — только в `engine/`. API лишь оркестрирует и отдаёт состояние.
- Схема БД — только в `db/`; остальные модули импортируют модели/репозитории оттуда.
- Очередь — только в `queue/`; API ставит задачи, но не реализует воркеры внутри себя.
- Клиенты (`web/`, `desktop/`) не ходят в БД и не импортируют `engine/` — только публичный API.

---

## 3. Multi-engine (CT 400)

Чтобы раскладывать раздачи по разным дискам/каталогам, поднимается **несколько процессов
libtorrent** — по одному движку на «корзину» хранения `b1…b6`. Каждый движок — отдельный
контейнер со своим томом, своим BitTorrent-портом и своей сессией.

```mermaid
flowchart TB
  subgraph clients [Клиенты]
    Web[Web :3000]
    Desk[Desktop CLI]
  end
  subgraph control [Control plane]
    API[FastAPI api :8000]
    POOL[EnginePool<br/>маршрутизация по save_path]
    DB[(Postgres)]
    R[(Redis)]
    Q[ARQ queue_worker]
  end
  subgraph eng1 [engine-b1 :8081 · BT :50001]
    E1[libtorrent-сессия b1]
    P1[Пиры и трекеры b1]
    F1[(Контент b1<br/>/data/b1)]
    E1 --- P1
    E1 --- F1
  end
  subgraph eng2 [engine-b2 :8081 · BT :50002]
    E2[libtorrent-сессия b2]
    P2[Пиры и трекеры b2]
    F2[(Контент b2<br/>/data/b2)]
    E2 --- P2
    E2 --- F2
  end
  subgraph eng6 [engine-b6 :8081 · BT :50006]
    E6[libtorrent-сессия b6]
    P6[Пиры и трекеры b6]
    F6[(Контент b6<br/>/data/b6)]
    E6 --- P6
    E6 --- F6
  end
  Web --> API
  Desk --> API
  API --> POOL
  API --> DB
  API --> R --> Q --> DB
  POOL --> E1 & E2 & E6
```

> Каждый движок — **самостоятельный узел раздачи**: своя сессия libtorrent, свой набор
> пиров/трекеров (DHT, соединения), свой BitTorrent-порт и **собственное хранилище контента**
> (`/data/bX`, отдельный том/диск). Движки между собой не делят ни сессию, ни данные — общий
> у них только control plane (API/БД/очередь). Это позволяет раскладывать раздачи по разным
> дискам, а в перспективе — выносить движки на отдельные машины (см. [`ROADMAP.md`](ROADMAP.md),
> фазы 4.5/4.6).

**Маршрутизация (`EnginePool`).** В БД у каждой раздачи есть `engine_id` и `save_path`.
API выбирает движок по совпадению `save_path` с `storage_prefix` движка из конфига
`config/engines.ct400.json`:

```json
[
  { "id": "b1", "url": "http://engine-b1:8081", "storage_prefix": "/data/b1", "listen_port": 50001 }
]
```

Глобальные операции (общая статистика, лимиты сессии, restore-all) идут «веером» по всем
движкам и агрегируются в API (`EnginePool.aggregate_session_stats`).

**Анонсы к трекерам — раздельно по движкам.** Каждый движок — отдельная libtorrent-сессия со
своим **BitTorrent listen-портом** (b1→50001 … b6→50006, проброшены на хост tcp+udp) и своим
`peer_id`/DHT. Поэтому к трекеру каждый движок анонсится **сам за себя**, со своим портом —
с точки зрения трекера это независимые BitTorrent-клиенты. Никакого общего анонсера нет.
Текущий порт виден в `GET /api/v1/session/stats` → `by_engine.<id>.listening_port`.

---

## 4. Модель хранения

Внутри каждого движка `SEEDING_DATA_ROOT=/data`. На CT 400 том движка `bX` смонтирован с
хоста: `/mnt/media/seeding-test/bX → /data`. `save_path` раздачи = `storage_prefix` = `/data/bX`.

| Путь в контейнере | Хост (CT 400, b1) | Что лежит |
|-------------------|-------------------|-----------|
| `/data/bX/<name>/…` | `/mnt/media/seeding-test/b1/b1/<name>/…` | контент раздач |
| `/data/.fastresume/<db_id>.fastresume` | `…/b1/.fastresume/` | быстрое возобновление без рехэша |
| `/data/.torrents/<db_id>.torrent` | `…/b1/.torrents/` | сохранённые `.torrent` (для restore с диска) |
| `/data/.state/session.state` | `…/b1/.state/` | состояние сессии libtorrent |

> Тонкость: `save_path=/data/b1` внутри контейнера, где сам `/data` — это уже `…/seeding-test/b1`,
> поэтому контент на хосте оказывается в `…/seeding-test/b1/b1/<name>`. Это намеренно и
> консистентно; важно не передавать относительный `save_path` (без ведущего `/`) — он не
> сматчит префикс и уедет в дефолтный движок.

**Данные, которые должны жить вне слоя контейнера:** контент раздач, том Postgres,
`.fastresume`/`.torrents`/`.state` — иначе теряются при пересборке образов.

**Бэкап** (подробно — [`docs/BACKUP.md`](docs/BACKUP.md)): cron на CT400 в 11:30 Томск (04:30 UTC) снимает
дамп Postgres и состояние каждого движка (`.fastresume`/`.torrents`/`.state`) через
`GET /internal/v1/meta/archive`, кладёт в `/mnt/media/seeding-test/_backups/db` (он же
`/backups` в контейнере `api`) с ретеншеном 14 дней. Контент раздач не копируется.
Откат БД — кнопкой в настройках; состояние движка — процедурой на хосте.

---

## 5. Поток данных по основным операциям

**Добавление (magnet / файл / URL):**
`web → POST /api/v1/torrents | /upload | /url` → API пишет строку в БД (status, save_path,
engine_id, label) → `EnginePool` → `engine.add_torrent()` → libtorrent добавляет торрент
(`auto_managed=False`, ручное управление) → сохраняется `.torrent` и fastresume.
Перед записью в БД API сразу считает `info_hash` (из `.torrent` или magnet, hex и base32)
и проверяет его по каталогу в БД и по живым движкам (`api/seeding_api/dup_guard.py`,
недоступный движок ждём не дольше 4 с). Если такой торрент уже есть, ответ **409**
«Торрент уже добавлен на движке …», строка в БД не создаётся и на движок ничего не уходит;
одновременный повтор (двойной клик) ловит уникальный ключ `info_hash`, тоже 409.
Найденный хеш сразу пишется в БД. В `POST /torrents/upload-batch` дубли (и одинаковые
файлы внутри одного запроса) пропускаются с пометкой `duplicate` и `engine_id`, остальные
добавляются; если дубли все файлы пакета — 409 со списком. Magnet только с v2-хешем
или нечитаемый `.torrent` проверку пропускают. «Обновить торрент» и создание раздачи
этой проверкой не затрагиваются.

**Пауза / старт:** API → движок `pause()/resume()` (снимает `auto_managed`, чтобы пауза
«прилипала») → БД-статус приводится к факту через `sync-runtime`.

**Состояние для списка/детали:** список читает снимок БД (~10 с). Деталь берёт
runtime у движка (имя, размер, прогресс, ↓/↑, отдано, ratio, ETA, added, лимиты,
файлы, трекеры, список подключённых пиров) и объединяет с БД.

**Сиды и пиры в таблице — рой трекера, не коннекты.** libtorrent `num_seeds` считает
только чужих сидов в соединениях, а анонс RuDub не кладёт `complete` в ответ, поэтому
эти поля были нулём. Движок ходит на `scrape.php` и пишет `complete`/`incomplete` в
`torrents.seeds` и `torrents.leechers` (NULL, пока скрейпа не было). Колонки «Сиды» и
«Пиры» показывают их. `torrents.peers` по-прежнему число коннектов: фильтр «есть пиры»
и список пиров на странице раздачи. Скрейп идёт фоном и не блокирует
`GET /session/stats`: от этого ответа зависит список движков в «Перенести на…».

**Счётчики фильтров (web 1.64.24).** Открытая панель обновляет все четыре списка
одним запросом `GET /api/v1/torrents/facets` примерно каждые 2 с независимо от WS/SSE.
Одновременно выполняется один запрос. Принудительные обновления во время запроса
объединяются в один следующий. Значения и размеры меток берутся из одного ответа.
Закрытая панель использует прежнее фоновое обновление.

**Свободное место для переноса (web 1.64.23).** При показе массовой панели и открытии
селектора веб запрашивает `GET /api/v1/engines` без браузерного кэша. Панель использует
также `stats.by_engine[id].disk_free` из существующего канала WS или SSE. Ответ,
начатый до нового кадра, отбрасывается. Во время запуска переноса обновления
не разблокируют элементы управления. Отдельного таймера опроса движков нет.
Контракты API и движков не менялись.

**«Всего отдано» — накопитель в БД, а не показание движка.** Счётчик libtorrent живёт в
рамках одной инкарнации торрента: перенос на другой движок добавляет раздачу заново, и
счётчик там стартует с нуля. Объём отданного принадлежит раздаче, поэтому фоновый снимок
(`runtime_snapshot`) прибавляет к `torrents.uploaded_total` дельту, а `torrents.uploaded_seen`
хранит последнее сырое показание текущего движка (инвариант: `uploaded_total - uploaded_seen`
= отдано на прошлых движках). Уход счётчика назад = новая инкарнация; при переносе база
дельт обнуляется явно в `update_engine`. В ответы API значение подставляет
`runtime_sync.apply_uploaded_carry` — «накопленное + живое», чтобы цифра была верной сразу,
не дожидаясь фонового прохода.

**Синхронизация БД←runtime:** задача `sync_runtime_to_db` (через `/jobs/sync-runtime` или
ARQ-крон) переносит фактический статус движка в БД (`status_from_runtime`).

---

## 6. Восстановление после рестарта (важно)

После перезапуска контейнеров память движков пуста. **API в lifespan** (`api/seeding_api/restore.py`,
флаг `SEEDING_ENGINE_RESTORE`) читает БД и заново поднимает раздачи в движках, параллельно по
`engine_id` (`SEEDING_RESTORE_CONCURRENCY`):
- magnet-строки — `register`,
- файловые раздачи — `restore_from_disk` по сохранённому `.torrent`,
- затем синхронизирует паузу с желаемым статусом из БД.

**Самовосстановление движка (engine self-restore).** Движок при старте (`start()`,
флаг `SEEDING_ENGINE_SELF_RESTORE`, по умолчанию вкл.) сам поднимает все раздачи со своего
тома — из `.fastresume` (а где нет — из `.torrents/<db_id>.torrent`). Это значит, что
**перезапуск только движков не требует участия API**: контейнер движка вернулся → раздачи
снова сидируются. Том движка зеркалит назначенные ему раздачи (файл создаётся при add,
удаляется при remove), поэтому restore с диска эквивалентен состоянию БД для этого движка.
API-restore (ниже) остаётся как восстановление по источнику правды (БД) — например, для
свежего движка с пустым томом.

**Корневой фикс «после рестарта часть раздач в паузе» (фаза 2):**
причина была не в race-условии, а в том, что libtorrent добавлял торренты как `auto_managed`
и его авто-менеджер ставил сиды на паузу сверх лимитов `active_seeds/active_limit`. Решение:
- движок задаёт **неограниченные** `active_seeds / active_downloads / active_limit = -1`
  и `dont_count_slow_torrents` (env `LT_ACTIVE_*`, дефолт — без лимита);
- торренты добавляются с `auto_managed=False`, `pause()/resume()` снимают авто-флаг —
  ручное управление авторитетно;
- `restore.py` дополнительно авто-резюмит готовые сиды (страховка);
- `status_from_runtime` отдаёт статус **честно** (paused = paused), без подмены на seeding.

Проверено: полный рестарт api + 6 движков → 21/21 раздача поднимается `seeding`, ручная
пауза держится через цикл синхронизации.

---

## 7. Публичный API (`/api/v1`)

| Метод | Путь | Назначение |
|-------|------|-----------|
| GET | `/health` | здоровье API + всех движков |
| GET | `/engines` | список движков и их статус |
| GET | `/torrents` | список раздач (с runtime) |
| POST | `/torrents` | добавить по magnet |
| POST | `/torrents/upload` | добавить `.torrent`-файлом (multipart) |
| POST | `/torrents/url` | добавить по URL на `.torrent` |
| POST | `/torrents/upload-batch` | добавить несколько `.torrent` за раз; дубли пропускаются (`duplicate`, `engine_id`) |
| GET | `/torrents/{id}` | детали + runtime |
| PATCH | `/torrents/{id}` | изменить (метка и пр.) |
| DELETE | `/torrents/{id}` | удалить (опц. с файлами) |
| POST | `/torrents/{id}/pause` · `/resume` | пауза / старт |
| POST | `/torrents/{id}/recheck` · `/reannounce` | рехэш / переанонс |
| GET | `/torrents/{id}/torrent-file` | скачать `.torrent` этой раздачи |
| POST | `/torrents/{id}/limits` | per-torrent лимиты ↓/↑ |
| GET/POST/DELETE | `/torrents/{id}/trackers` | список / добавить / удалить трекер |
| GET/POST | `/torrents/{id}/files` · `/files/priorities` | файлы и приоритеты |
| POST | `/torrents/bulk/pause` · `/resume` · `/delete` | массовые операции |
| GET | `/labels` | список меток |
| GET | `/session/stats` | агрегированная статистика по всем движкам (+ разрез `by_engine`) |
| POST | `/session/limits` | глобальные лимиты сессии |
| GET | `/network/links` | карта WAN-каналов: движки и ёмкость аплинков; UI `/network` (отдача), `/network/download` (скачивание + файлы), `/network/uploaded` (всего отдано), `/network/history` (график периода) ([`docs/NETWORK.md`](docs/NETWORK.md)) |
| POST | `/network/links/{id}/limits` | штамп постоянных лимитов на все движки канала (не потолок суммы) |
| POST | `/jobs/*` | постановка фоновых задач (sync, restore, health, bulk-register) |
| GET/POST | `/settings/net` | глобальные DHT/PEX/LSD (persist + рассылка) |
| GET/POST | `/settings/unchoke` | слоты unchoke и алгоритм сидирования; см. [`docs/UNCHOKE.md`](docs/UNCHOKE.md) |
| GET/POST | `/settings/upload` | параллель заливки (только admin) |
| GET/POST/DELETE | `/creator/*` | создание `.torrent` из папки на диске движка; см. [`docs/CREATOR.md`](docs/CREATOR.md) |
| POST | `/creator/events/deleted` | движок сообщает о TTL (`X-Register-Key`); API публикует Kafka |

Добавление (`POST /torrents`, `/torrents/upload`, `/torrents/url`, `/torrents/upload-batch`): `info_hash` считается сразу и проверяется по БД и живым движкам; если торрент уже есть — **409** «Торрент уже добавлен на движке …».

Внутренний API движка (`:8081`, не публичный) зеркалит торрент-операции на уровне `db_id`
плюс `/health`, `/session/stats`, `/session/limits`, `/session/net-settings`,
`/session/unchoke-settings`, `/internal/v1/creator/*` и
`GET /internal/v1/torrents/{db_id}/torrent-file` (см. [`docs/TORRENT_FILE.md`](docs/TORRENT_FILE.md)).

**MPW:** топик `creator.task.deleted` (`SEEDING_KAFKA_BOOTSTRAP`, дефолт
`192.168.1.223:9092`). Тело: `task_key` вида `a1:0`, `reason` = `deleted` | `ttl`.

---

## 8. Конфигурация (env)

**API:** `DATABASE_URL`, `REDIS_URL`, `ENGINES_CONFIG_FILE` (путь к engines.json),
`SEEDING_RESTORE_CONCURRENCY`, `SEEDING_ENGINE_RESTORE`, `SEEDING_API_KEYS` (+ заголовок
`X-API-Key`), `SEEDING_REQUIRE_ENGINE_FOR_DELETE`, `SEEDING_WAN_LINKS` (карта WAN-каналов
для экрана «Сеть», см. [`docs/NETWORK.md`](docs/NETWORK.md)),
`SEEDING_KAFKA_BOOTSTRAP` (пуш `creator.task.deleted` в MPW; пусто = удаление без пуша),
`SEEDING_KAFKA_TOPIC_CREATOR_DELETED` (дефолт `creator.task.deleted`).

**Движок:** `ENGINE_HTTP_PORT=8081`, `SEEDING_ENGINE_BACKEND=libtorrent`, `SEEDING_DATA_ROOT=/data`,
`ENGINE_STORAGE_SUBDIR=bX`, `SEEDING_LT_STATE_FILE`, `SEEDING_FASTRESUME_DIR`,
`LT_LISTEN_INTERFACES`, `LT_CONNECTIONS_LIMIT`, `LT_ENABLE_DHT/LSD/UPNP/NATPMP`,
`LT_DOWNLOAD/UPLOAD_RATE_LIMIT_BPS`, `LT_ACTIVE_SEEDS/ACTIVE_DOWNLOADS/ACTIVE_LIMIT`,
`LT_DONT_COUNT_SLOW`, `LT_UNCHOKE_SLOTS_LIMIT`, `LT_SEED_CHOKING_ALGORITHM`.
Глобально: `GET/POST /api/v1/settings/unchoke` (persist + рассылка на движки).

---

## 9. Деплой и эксплуатация (CT 400)

- Стек: Postgres, Redis, `api` (:8000), `queue_worker`, `web` (:3000), `engine-b1…b6`
  (:8081 внутр., BitTorrent :50001…50006).
- Запуск:
  `docker compose -f docker-compose.multi-engine.yml -f docker-compose.multi-engine.media.yml up -d --build`
- Миграции: `api` при старте выполняет `alembic upgrade head`.
- Применение изменений кода: образы собираются на этапе build, поэтому нужен
  `… build <service>` + `… up -d <service>`. Web можно пересобирать независимо (не трогает раздачи).
- Файрвол для внешнего доступа: 8000, 3000 и BitTorrent-порты 50001–50006 (tcp+udp).
- Загрузка файлов с веба: `/upload/v1` в процессе движка, на data-host тонкий
  nginx `upload-edge` (:8090). Публичный вход — NPM `/u/b/` и `/u/a/` (не менять).
  Выкат и откат: [`docs/UPDATE-UPLOAD-EMBED.md`](docs/UPDATE-UPLOAD-EMBED.md),
  контракт: [`docs/FILE_UPLOAD.md`](docs/FILE_UPLOAD.md).

**Точки риска:** консистентность путей `save_path` ↔ префикс движка; данные/том БД вне
слоя контейнера; graceful shutdown движка (сохранение fastresume/session.state).

---

## 10. Карта репозитория

```
api/            FastAPI: routers (torrents, session, jobs), engine_pool, restore, schemas
engine/         libtorrent runtime, внутренний HTTP, fastresume_io, store
db/             модели (TorrentRecord, TorrentStatus), alembic, репозитории, status_from_runtime
queue/          ARQ-задачи (sync_runtime_to_db, restore, bulk-register)
web/            TS-клиент (список/детали, фильтры/сортировка/bulk, файлы/трекеры/лимиты)
desktop/        CLI seeding-desktop + GUI PySide6
upload/         HMAC-ticket загрузка в том движка
upload-edge/    nginx :8090 → /{engine_id}/upload/v1/
upload-relay/   RU-релей скачивания/заливки
observability/  Prometheus / Grafana
config/         engines.*.json (реестр движков)
docs/           ROADMAP, MULTI_ENGINE, INTEGRATION, QA, отчёты
scripts/        dev.ps1 / dev.sh (up/down/status/sync/test)
docker-compose*.yml   базовый, multi-engine, media, tls, upload*, observability
```

См. также: [`ROADMAP.md`](ROADMAP.md), [`docs/MULTI_ENGINE.md`](docs/MULTI_ENGINE.md),
[`docs/INTEGRATION.md`](docs/INTEGRATION.md), [`docs/UNCHOKE.md`](docs/UNCHOKE.md),
[`README.md`](README.md).

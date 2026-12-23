# API (`seeding_api`)

Публичный HTTP для `web/` и `desktop/`.

Поддерживаются оба сценария добавления на сидирование:

- `POST /api/v1/torrents` — по `magnet_uri`
- `POST /api/v1/torrents/upload` — multipart upload `.torrent` файла (`torrent_file`, `save_path`, `display_name?`)
- `POST /api/v1/torrents/url` — по URL на `.torrent`
- `POST /api/v1/torrents/upload-batch` — несколько `.torrent` за один запрос

## Защита от дублей

При добавлении (`POST /api/v1/torrents`, `/upload`, `/url`, `/upload-batch`) API сразу считает `info_hash` (из `.torrent` или magnet, hex и base32) и проверяет его по каталогу в БД и по живым движкам (`seeding_api/dup_guard.py`; недоступный движок ждём не дольше 4 секунд). Если торрент уже есть, ответ **409**, строка в БД не создаётся:

```json
{
  "error": {
    "code": 409,
    "message": "Торрент уже добавлен на движке a1"
  }
}
```

Одновременный повтор (двойной клик) ловит уникальный ключ `info_hash` и тоже даёт 409. В пакетной загрузке дубли, в том числе одинаковые файлы внутри одного запроса, пропускаются (`duplicate: true`, `engine_id`), остальные добавляются; если дубли все файлы пакета — 409 со списком. Magnet только с v2-хешем или нечитаемый `.torrent` проверку пропускают.

## Разработка

Из корня этого репозитория (после `pip install -e ./db`):

```bash
pip install -e ./api
uvicorn seeding_api.main:app --reload --port 8000
```

Переменные окружения (см. `docker-compose.yml`):

- `DATABASE_URL` — async SQLAlchemy URL
- `ENGINE_URL` — базовый URL внутреннего HTTP движка
- `REDIS_URL` — для постановки задач в очередь (ARQ); без него `POST /api/v1/jobs/noop` и `POST /api/v1/jobs/engine-health-check` вернут 503
- `REDIS_URL` — для постановки задач в очередь (ARQ); без него `POST /api/v1/jobs/noop`, `POST /api/v1/jobs/engine-health-check`, `POST /api/v1/jobs/sync-runtime` вернут 503
- `CORS_ORIGINS` — список через запятую для продакшена
- `SEEDING_AUTO_SCHEMA` — если `1`/`true`/`yes`, при старте вызывается `init_models` (только для **локальных тестов** и быстрого dev на SQLite; в Docker прод используйте Alembic из `api` Dockerfile)
- `SEEDING_ENGINE_RESTORE` — если `0`/`false`/`no`, отключить восстановление торрентов в движке при старте API (по умолчанию включено: читает БД и вызывает `ENGINE_URL` для строк со статусами `downloading` / `seeding` / `paused`)
- `SEEDING_API_KEYS` — необязательно: список ключей через **запятую**. Если задан, для маршрутов `/api/v1/torrents/*` и `/api/v1/jobs/*` нужен заголовок **`X-API-Key`**. `/api/v1/health` и корень `/` без ключа.
- `SEEDING_REQUIRE_ENGINE_FOR_DELETE` — если `1`/`true`/`yes`, при `DELETE /api/v1/torrents/{id}` без успешного ответа движка возвращается **502** и строка в БД **не** удаляется. По умолчанию (переменная не задана) при ошибке HTTP к движку строка в БД всё равно удаляется (**204**), в лог пишется предупреждение.

Удаление торрента: **`DELETE /api/v1/torrents/{id}`** — сначала вызов движка `DELETE /internal/v1/torrents/{id}`, затем удаление строки в БД (см. `SEEDING_REQUIRE_ENGINE_FOR_DELETE` при недоступном движке).

## Формат ошибок

Единый JSON:

```json
{
  "error": {
    "code": 404,
    "message": "torrent not found"
  }
}
```

Для ошибок валидации Pydantic (`422`):

```json
{
  "error": {
    "code": 422,
    "message": "validation_failed",
    "fields": [ ... ]
  }
}
```

Реализация: `seeding_api/main.py` — обработчики `HTTPException` и `RequestValidationError`.

## План расширения

См. раздел «Агент 4» в [`docs/PLAN_BY_AGENT.md`](../docs/PLAN_BY_AGENT.md).

## Управление скоростью 1.26.28

GET и POST /api/v1/speed-policy требуют роли operator или admin. POST принимает revision из GET (409 при конфликте), action (engines, wan, clear или undo), ids, wan, download и upload в байтах/с. Отсутствующее направление сохраняется. Ноль снимает предел. minutes задаёт длительность, until — абсолютное окончание в Unix-секундах. Изменения постоянных лимитов и speed_policy_v1 сохраняются одной транзакцией. История содержит 50 записей, отмена восстанавливает один предыдущий снимок с исходными сроками. Поле pending означает ожидание применения.

Запускать один планировщик в единственном процессе API на ферму, как в штатном compose. Проверка примерно каждые 5 секунд плюс время опроса. На активном WAN 10% бюджета резервируется поровну для начала передачи, остаток распределяется по недавней нагрузке с учётом индивидуальных ограничений. Сначала выполняются уменьшения, затем увеличения. Недоступность участника блокирует увеличение долей до восстановления. Это регулирование сессий libtorrent, краткие всплески и трафик других приложений не ограничиваются. После простоя API таймеры сверяются при запуске. При откате на версию без планировщика сначала очистить политики с согласия администратора.

### Обновление API на CT400

Перед обновлением сверить список Compose-файлов работающего API с контейнером queue_worker. Базовый docker-compose.yml задаёт одиночный движок default и не подходит для запуска API на CT400. Для текущей установки команда из /opt/containerd выглядит так

```sh
docker compose -f docker-compose.multi-engine.yml -f docker-compose.multi-engine.media.yml -f docker-compose.multi-engine.tls.yml -f docker-compose.observability.yml up -d --no-deps --wait --wait-timeout 180 api
```

При старте API выполняется восстановление каталога. Дождаться healthy, сверить список движков и доступность панели. Движки при обновлении API не перезапускать.

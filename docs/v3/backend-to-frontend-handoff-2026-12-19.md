# Заметка для Тилека: статус бэкенда V3 и готовые эндпоинты (2026-12-19)

Привет! Все 4 базовых контракта V3, с которыми сейчас работает фронтенд, **не ломались** и проходят `contract-ci` (`28` артефактов, `0` расхождений):

| Контракт | Статус |
|---|---|
| `/api/v3/coordinator-runs` | ✅ Без изменений (совместимо с `twin-v3.html`, `kpi-v3.html`, `fact-v3.html`) |
| `/api/v3/offer-plans` | ✅ Без изменений (`result` + `decision.json` с проверкой SHA-256) |
| `/api/v3/warehouses` | ✅ Без изменений (совместимо с `builder-v3.html`, Excel/DXF, `/compiled`) |
| `/api/v3/relocation-pairs` | ✅ Без изменений (NDJSON-поток пар N1) |

Legacy V2 полностью удалён с обеих сторон (см. `backend/docs/adr/0107-v2-legacy-decommission.md`).

---

## Важное изменение при запуске (auth fail-closed)

После аудита безопасности бэкенд **по умолчанию включает Bearer-аутентификацию (fail-closed)**.
- При запуске через **`./dev.ps1`** ничего настраивать не нужно: скрипт сам выставляет `QOIMA_AUTH_DISABLED=1`, если не задан `QOIMA_AUTH_SECRET`, и проверяет готовность через `GET /health/ready` (не требует токена).
- При прямом запуске `python -m app.api` или через Docker Compose нужно либо заполнить `.env` (см. `.env.example`: `QOIMA_AUTH_SECRET` минимум 32 байта и `QOIMA_AUTH_USERS_JSON`), либо явно передать `QOIMA_AUTH_DISABLED=1` для локальной разработки.
- Создание API-ключей, `POST /api/v3/control/emergency-stop/reset`, создание/сброс тенантов и переобучение моделей требуют роль `администратор` даже при `QOIMA_AUTH_DISABLED=1`.

---

## Эндпоинты бэкенда, готовые для подключения во фронте

### 1. N-4 — Логин и роли
- `POST /api/v3/auth/login` — получение Bearer-токена (`{username, password}` → `{access_token, user}`)
- `GET /api/v3/auth/me` — текущий пользователь и роль
- `POST /api/v3/auth/logout` — отзыв токена
- `GET /api/v3/auth/api-keys`, `POST /api/v3/auth/api-keys` — управление `qmk_*` ключами (только `администратор`)

### 2. N-5 — Журнал решений на странице `advisory`
- `GET /api/v3/advisory-decisions` — история решений (append-only, SHA-256 хеш-цепь)
- `POST /api/v3/advisory-decisions` — запись решения (`confirmed` / `rejected` / `deferred`) с `plan_id` и `reason`

### 3. N-3 — Живой режим смены (SSE)
- `GET /api/v3/live/sessions`, `POST /api/v3/live/sessions` — список и создание сессий
- `POST /api/v3/live/sessions/{id}/events` — публикация событий смены
- `GET /api/v3/live/sessions/{id}/stream` — Server-Sent Events (поддерживает `Last-Event-ID`, `from_seq`, `follow`; при задании `QOIMA_REDIS_URL` работает между несколькими воркерами через Redis Pub/Sub)

### 4. N-6 — Control Mode и единый E-STOP
- `GET /api/v3/control/gate` — проверка допуска управления (`ControlGate`)
- `GET /api/v3/control/commands`, `POST /api/v3/control/commands` — создание команд (поддержка `Idempotency-Key`)
- `POST /api/v3/control/commands/{id}/{confirm,dispatch,complete,cancel}` — жизненный цикл команды
- `GET /api/v3/control/emergency-stop`, `POST /api/v3/control/emergency-stop` — единый E-STOP (сначала шлёт VDA 5050 `startPause` + `cancelOrder` `HARD` всем роботам, затем атомарно пишет `emergency-stop.json` и синхронизирует с Redis; исключён из rate limit `429`)
- `POST /api/v3/control/emergency-stop/reset` — сброс E-STOP (только `администратор`, остаётся под rate limit)
- `GET /api/v3/control/audit` — полная перепроверка SHA-256 хеш-цепи аудита

### 5. AI-копилот и What-If
- `GET /api/v3/ai/health` — статус провайдера (`cache_only` / `vllm` / `ollama` / `openai_compat`)
- `POST /api/v3/ai/explain`, `POST /api/v3/ai/chat` — строгое разделение `measured_facts` и `ai_observations` (при отсутствии источника телеметрии возвращает `unknown` и `degraded: true`)
- `POST /api/v3/ai/what-if` — нейро-символьные контрфактические прогоны

### 6. VDA 5050 v2 флот и мультисклад
- `GET /api/v3/integrations/fleet/robots`, `POST /api/v3/integrations/fleet/robots` — список (с полями `transport`, `mqtt_connected`) и регистрация роботов (параметр `emulate: true/false`)
- `POST /api/v3/integrations/fleet/dispatch` — отправка подтверждённой команды роботу в camelCase VDA 5050 v2
- `POST /api/v3/integrations/fleet/emergency-stop` — единый глобальный E-STOP через тот же обработчик, что и Control Mode
- `GET /api/v3/tenants`, `POST /api/v3/tenants` — мультискладские тенанты (`SQLite WAL` или `PostgreSQL 16` через `QOIMA_DATABASE_URL`)

---

## CI и инфраструктура
В `main` добавлены интеграционные проверки на живых контейнерах (`postgres-integration` PG 16, `mqtt-integration` Mosquitto 2, `redis-integration` Redis 7), а `docker-compose.yml` включает `postgres`, `redis`, `mosquitto` и `backend`.

---

## План поэтапного улучшения 3D-моделей и анимаций
Подробное предложение по переходу от текущих шарнирных моделей к PBR и `SkinnedMesh` + MoCap (4 этапа, бюджет FPS, маппинг на `coordinatorRun.ts`):
- [`docs/v3/3d-realism-and-animation-roadmap-for-tilek.md`](3d-realism-and-animation-roadmap-for-tilek.md)

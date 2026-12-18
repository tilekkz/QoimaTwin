# QoimaTwin

**QoimaTwin** — цифровой двойник автономного склада и WES-платформа (Warehouse Execution System): детерминированное микроядро дискретно-событийной симуляции (DES), оптимизация слоттинга, конформное ML-прогнозирование спроса, self-hosted ИИ-копилот под **NVIDIA GPU (vLLM + XGrammar)**, живой SSE-поток событий, адаптер **VDA 5050 v2 camelCase** (пока поверх in-process эмулятора шины), мультискладской реляционный ledger (`SQLite WAL` / `PostgreSQL 16` через `psycopg 3`) и 3D-клиент (144 × 72 м) в одном репозитории.

> Legacy V2 полностью выведен из эксплуатации и удалён ([ADR 0107](backend/docs/adr/0107-v2-legacy-decommission.md)). Вся система стандартизирована на архитектуре **V3** (`10/10` автоматизированных verification gates).

---

## Состав репозитория

| Компонент | Расположение | Назначение |
|---|---|---|
| **Backend V3** | [`backend/`](backend/README.md) | Микроядерный DES (`SimulationKernel`), WES Control Mode, AI-платформа, VDA 5050 v2 payload-адаптер (in-process bus), WMS-вебхуки, Multi-Warehouse Ledger, Observability & Security |
| **Frontend V3** | [`frontend/`](frontend/README.md) | 3D-клиент склада 144 × 72 м (Vite, TypeScript, Three.js): replay, сравнение вариантов A/B, конструктор складов, персонал |
| **V3 HTTP Contracts** | [`contracts/`](contracts/README.md) | Версионированные JSON Schema контракты V3 (`coordinator-run 0.2.0`, `offer-plan 0.1.1`, `warehouse 1`, `relocation-pair-ndjson 0.1.0`) |
| **Docker Stack** | [`docker-compose.yml`](docker-compose.yml) | Backend V3 (`QOIMA_WORKERS`) + **PostgreSQL 16** + **Redis 7** (multi-worker E-STOP, rate limit, SSE Pub/Sub) + **Mosquitto** (VDA 5050 v2 MQTT) |
| **NVIDIA GPU AI Stack** | [`docker-compose.ai.yml`](docker-compose.ai.yml) | **vLLM** (`Qwen/Qwen2.5-7B-Instruct`, prefix caching, XGrammar) на NVIDIA GPU + CPU fallback (**Ollama**) |
| **PostgreSQL DDL** | [`backend/migrations/postgres/`](backend/migrations/postgres/0001_init_v3_immutable_outbox.sql) | Инициализация таблиц тенантов, триггеров `BEFORE UPDATE OR DELETE` и `outbox_events` (`in_flight` claim) |
| **3D Assets & CI** | `assets/`, [`.github/workflows/`](.github/workflows/backend-ci.yml) | Blender-исходники, GLB-пайплайн и CI-проверки (`backend-ci`, `contract-ci`) |

---

## Архитектура и ключевые возможности

### 1. Эволюция режимов работы: «Тень → Рекомендации → Живой режим → Управление»
- **Тень (`Shadow`):** детерминированное микроядро [SimulationKernel](backend/app/v3/kernel/simulation_kernel.py) и все 6 базовых движков (`LightFlowEngine`, `ReceiptFlowEngine`, `WholeFlowEngine`, `CoordinatorEngine`, `PalletSharedEngine`, `RelocationEngine`) сведены к плоской композиции **`mro_depth = 1`** и подключаемым подсистемам. Подтверждён **7/7 SHA-256 bit-exact golden parity** (`backend/tests/golden/engines-baseline.json`).
- **Рекомендации (`Advisory`):** многоцикловая оценка стоимости переносов (`N-1`), слоттинг-планировщик `move_to_free` / `swap` (`P1-8`), мост конструктора складов (`Warehouse Builder -> V3`), и неизменяемый hash-chained журнал решений (`/api/v3/advisory-decisions`, `N-5`).
- **Шлюз точности (`ControlGate`):** автоматический fail-closed допуск управления (`/api/v3/control/gate`).
- **Живой режим (`Live SSE`):** стриминг чекпоинтов и событий смены через Server-Sent Events с поддержкой `Last-Event-ID` (`/api/v3/live/sessions/{id}/stream`, `N-3`) и компактные delta/gzip-бандлы (`P2-10`).
- **Управление и безопасность (`Control Mode`):** 2-шаговый цикл команд (`pending → confirmed → dispatched → completed`), строгий `Idempotency-Key`, аудит с SHA-256 хеш-цепью, инкрементальным кэшем (`get_audit()` всегда выполняет полную перепроверку) и единым персистентным **Emergency Stop** (`/api/v3/control/emergency-stop`), который сначала останавливает флот (`startPause` + `cancelOrder` `HARD`), затем атомарно пишет флаг `active: true` и выполняет best-effort отмену/аудит.

### 2. Self-Hosted NVIDIA GPU AI Platform ([ADR 0108](backend/docs/adr/0108-self-hosted-gpu-ai-platform.md))
- **GPU-роутер (`provider.py`):** поддержка **vLLM** (`xgrammar`, prefix caching, chunked prefill), CPU fallback (**Ollama**) и оффлайн SHA-256 кэш (`cache_only`). При недоступности LLM или отсутствующих источниках телеметрии (`control_store` / `live_hub`) копилот возвращает `unknown` и `degraded: true`.
- **Read-Only AI-Copilot (`/api/v3/ai/{health,explain,chat}`):** строгое разделение `measured_facts` и `ai_observations`, проверка чисел и `fact_id` (`fact_guard.py`), защита от prompt injection и утечки секретов.
- **Neuro-Symbolic What-If (`/api/v3/ai/what-if`), Predictive Alerts M3, Conformal ML + ABC-XYZ, Hybrid RAG, AI Evals.**

### 3. Внешние интеграции: WMS Webhooks и VDA 5050 v2 (in-process эмулятор)
- **WMS Webhooks (`/api/v3/integrations/wms/events`):** fail-closed `HMAC-SHA256` (`X-WMS-Signature`, `X-WMS-Timestamp` ±300 с), защита от replay пары `(timestamp, signature)`, дедупликация по `event_id`. Путь `POST /api/v3/integrations/wms/events` вынесен в `HMAC_ONLY_PATHS` (без Bearer-логина, но с обязательной HMAC-проверкой). `GET` остаётся под Bearer-авторизацией.
- **VDA 5050 v2 camelCase Adapter + Emulated AMR (`/api/v3/integrations/fleet/*`):** сообщения сериализуются в camelCase 2.x (`headerId` на пару `(robot, channel)` под локом, `actionParameters: [{key, value}]`). Остановка шлёт стандартные `instantActions`: `startPause` + `cancelOrder` с `blockingType: HARD` (**аппаратный E-stop (SIL/PL) живёт вне VDA 5050**). Транспорт выбирается автоматически: **in-process `InMemoryMqttBus`** по умолчанию либо внешний MQTT-брокер **`PahoMqttBus`** (`paho-mqtt` v2, QoS 1, TLS, LWT, auto-reconnect) при задании `QOIMA_MQTT_BROKER_URL` (в `docker-compose.yml` добавлен `eclipse-mosquitto:2`).

### 4. Безопасность, наблюдаемость и реляционный Ledger
- **Auth fail-closed по умолчанию:** Bearer HMAC-токены (`>= 32` байт секрет, запрет `change-me*` и пустого списка пользователей; отключение только через явный `QOIMA_AUTH_DISABLED=1` с `logger.warning`), отзыв токенов (`/api/v3/auth/logout`), SHA-256 `qmk_*` API-ключи (создание/сброс E-stop/retrain запрещены анонимам всегда).
- **HTTP Hardening:** доверенные прокси `QOIMA_TRUSTED_PROXIES` для `X-Forwarded-For`, sliding-window rate limit (`429`, триггеры E-stop исключены из лимита, `reset` остаётся под лимитом), лимит тела (`413`), OWASP-заголовки.
- **Наблюдаемость:** `GET /health/live`, fail-closed `GET /health/ready` (`503` при порче аудит-цепи), Prometheus `GET /metrics`, `X-Request-ID`, JSON-логи.
- **LedgerBackend (`SQLite WAL` + `PostgreSQL 16` via `psycopg 3`):** выбор бэкенда через `QOIMA_DATABASE_URL`, SQL-триггеры `BEFORE UPDATE`/`DELETE`, атомарный `in_flight` claim в outbox (`claim_token`, таймаут возврата зависших событий, `FOR UPDATE SKIP LOCKED` в PG) и изоляция тенантов (`/api/v3/tenants/*`).

---

## Быстрый старт

### Локальная разработка (PowerShell 7 + Node.js 22.12+ + [uv](https://docs.astral.sh/uv/))

```powershell
# Полный стек (Backend API :8000 + Frontend Vite :5173)
./dev.ps1
```

Только Backend V3 (обязательно задайте переменные из [`.env.example`](.env.example), либо явно `QOIMA_AUTH_DISABLED=1` для локального дев-режима):

```bash
cd backend
uv run python -m app.api --host 127.0.0.1 --port 8000 --store-root ./artifacts/api
```

### Docker стек (Backend V3 + PostgreSQL 16)

Скопируйте `.env.example` в `.env` и заполните `QOIMA_AUTH_SECRET`, `QOIMA_PG_PASSWORD`, `QOIMA_AUTH_USERS_JSON`:

```bash
docker compose up -d
```

> При `QOIMA_WORKERS > 1` бэкенд требует `QOIMA_REDIS_URL` (общий E-STOP, sliding-window rate limit через Lua и SSE fan-out в `RedisLiveShiftHub` через Pub/Sub). Для общего состояния флота при нескольких воркерах также задайте `QOIMA_MQTT_BROKER_URL`. Без `QOIMA_REDIS_URL` используйте `--workers 1`.

### Docker: Self-Hosted AI на сервере с NVIDIA GPU

```bash
# Основной GPU-профиль (vLLM + Qwen/Qwen2.5-7B-Instruct + XGrammar + Backend AI)
docker compose -f docker-compose.ai.yml --profile gpu up -d

# CPU fallback (Ollama)
docker compose -f docker-compose.ai.yml --profile cpu up -d
```

---

## Проверки и Verification Gates

```bash
cd backend

uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy app tests
uv run --no-sync python -m app.cli validate-contracts --strict
uv run --no-sync python tools/verify_ai_evals.py
uv run --no-sync python tools/verify_production_gates.py
uv run --no-sync python tools/verify_engine_golden.py --verify tests/golden/engines-baseline.json
uv run --no-sync pytest -n 2 --dist loadscope tests/test_function_length.py tests/unit/ tests/api/ tests/properties/ tests/warehouse_builder/
```

## Документация

- Документация Backend V3: [`backend/README.md`](backend/README.md) · ADR (0100–0111): [`backend/docs/adr/`](backend/docs/adr/README.md)
- Контракты V3: [`contracts/README.md`](contracts/README.md) · Фронтенд V3: [`frontend/README.md`](frontend/README.md)
- Шаблон окружения: [`.env.example`](.env.example)

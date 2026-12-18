# QoimaTwin

**QoimaTwin** — цифровой двойник автономного склада и WES-платформа (Warehouse Execution System): детерминированное микроядро дискретно-событийной симуляции (DES), оптимизация слоттинга, конформное ML-прогнозирование спроса, self-hosted ИИ-копилот под **NVIDIA GPU (vLLM + XGrammar)**, живой SSE-поток событий, управление роботами по **VDA 5050 v2/v3**, мультискладской реляционный ledger с PostgreSQL 16 и 3D-клиент (144 × 72 м) в одном репозитории.

> Legacy V2 полностью выведен из эксплуатации и удалён ([ADR 0107](backend/docs/adr/0107-v2-legacy-decommission.md)). Вся система стандартизирована на архитектуре **V3** (`110` OpenAPI-путей, `10/10` production gates).

---

## Состав репозитория

| Компонент | Расположение | Назначение |
|---|---|---|
| **Backend V3** | [`backend/`](backend/README.md) | Микроядерный DES (`SimulationKernel`), WES Control Mode, AI-платформа, VDA 5050, WMS-вебхуки, Multi-Warehouse Ledger, Observability & Security |
| **Frontend V3** | [`frontend/`](frontend/README.md) | 3D-клиент склада 144 × 72 м (Vite, TypeScript, Three.js): replay, сравнение вариантов A/B, конструктор складов, персонал |
| **V3 HTTP Contracts** | [`contracts/`](contracts/README.md) | Версионированные JSON Schema контракты V3 (`coordinator-run 0.2.0`, `offer-plan 0.1.1`, `warehouse 1`, `relocation-pair-ndjson 0.1.0`) |
| **Production Stack** | [`docker-compose.yml`](docker-compose.yml) | Backend V3 + **PostgreSQL 16** с SQL-триггерами неизменяемости и `pg_notify` |
| **NVIDIA GPU AI Stack** | [`docker-compose.ai.yml`](docker-compose.ai.yml) | **vLLM** (`Qwen/Qwen2.5-7B-Instruct`, prefix caching, XGrammar) на NVIDIA GPU + CPU fallback (**Ollama**) |
| **PostgreSQL DDL** | [`backend/migrations/postgres/`](backend/migrations/postgres/0001_init_v3_immutable_outbox.sql) | Инициализация таблиц тенантов, триггеров `BEFORE UPDATE OR DELETE` и `outbox_events` |
| **3D Assets & CI** | `assets/`, [`.github/workflows/`](.github/workflows/backend-ci.yml) | Blender-исходники, GLB-пайплайн и CI-проверки (`backend-ci`, `frontend-ci`) |

---

## Архитектура и ключевые возможности

### 1. Эволюция режимов работы: «Тень → Рекомендации → Живой режим → Управление»
- **Тень (`Shadow`):** детерминированное микроядро [SimulationKernel](backend/app/v3/kernel/simulation_kernel.py) и все 6 базовых движков (`LightFlowEngine`, `ReceiptFlowEngine`, `WholeFlowEngine`, `CoordinatorEngine`, `PalletSharedEngine`, `RelocationEngine`) сведены к плоской композиции **`mro_depth = 1`** и подключаемым подсистемам (`ReceiptSubsystem`, `WholeHUSubsystem`, `StaffingCoordinatorSubsystem`, `PalletSharedSubsystem`, `RelocationSubsystem`, `LiveStreamSubsystem`, `FaultInjectionSubsystem`, `PredictiveAlertSubsystem`). Подтверждён **7/7 SHA-256 bit-exact golden parity**.
- **Рекомендации (`Advisory`):** многоцикловая оценка стоимости переносов (`N-1`), слоттинг-планировщик `move_to_free` / `swap` (`P1-8`), мост конструктора складов (`Warehouse Builder -> V3`), и неизменяемый hash-chained журнал решений (`/api/v3/advisory-decisions`, `N-5`).
- **Шлюз точности (`ControlGate`):** автоматический fail-closed допуск управления (`/api/v3/control/gate`) — HGB Poisson против seasonal baseline на 7 горизонтах планирования и rank-корреляция Спирмена суррогата слоттинга (`1.0`).
- **Живой режим (`Live SSE`):** стриминг чекпоинтов и событий смены через Server-Sent Events с поддержкой `Last-Event-ID` (`/api/v3/live/sessions/{id}/stream`, `N-3`) и компактные delta/gzip-бандлы (`P2-10`).
- **Управление и безопасность (`Control Mode`):** 2-шаговый цикл команд (`pending → confirmed → dispatched → completed`), строгий `Idempotency-Key`, аудит с SHA-256 хеш-цепью и персистентный **Emergency Stop** с admin-сбросом (`/api/v3/control/*`, `N-6`).

### 2. Self-Hosted NVIDIA GPU AI Platform ([ADR 0108](backend/docs/adr/0108-self-hosted-gpu-ai-platform.md))
- **GPU-роутер (`provider.py`):** нативная поддержка **vLLM** (`--enable-prefix-caching`, `--enable-chunked-prefill`, `--guided-decoding-backend xgrammar`, статическая JSON-схема `STATIC_OBSERVATIONS_JSON_SCHEMA` без thrashing кэша), CPU fallback (**Ollama**) и оффлайн детерминированный SHA-256 кэш (`cache_only`). При недоступности LLM система честно деградирует и никогда не выдумывает метрики.
- **Read-Only AI-Copilot (`/api/v3/ai/{health,explain,chat}`):** жёсткое разделение `measured_facts` (датчики/движок) и `ai_observations` (интерпретация ИИ), zero-hallucination проверка чисел и `fact_id` (`fact_guard.py`), фильтр prompt injection и блокировка утечки секретов; строго только read-only инструменты.
- **Neuro-Symbolic OptiGuide What-If (`/api/v3/ai/what-if`):** ограниченные counterfactual-сценарии (окна отказов `FaultWindow`, множители спроса/времени хода, блокировки ячеек) прогоняются через реальный слоттинг и `ComposedSimulationBuilder` + `LightFlowEngine` с объяснением дельт по `fact_id`.
- **Предиктивный диспетчер M3 (`/api/v3/ai/alerts/evaluate` + `PredictiveAlertSubsystem`):** явная трассировка правил `"Почему?"` и создание только `pending`-черновиков команд (полностью блокируется при E-STOP).
- **Conformal ML + ABC-XYZ (`/api/v3/ai/models{,/retrain}`):** ADI/CV² маршрутизация (гладкий спрос A/B → `HistGradientBoostingRegressor`, редкий/прерывистый спрос C → **Croston-SBA** и **TSB**), **Split Conformal Prediction 90%/95%** (`safe_reorder_cap`), мониторинг дрейфа WAPE и fail-closed промоушен моделей (только `администратор`).
- **Hybrid BM25 + TF-IDF Cosine RAG (`/api/v3/ai/incidents`):** индексация SOP и инцидентов смены с сохранением в JSONL.
- **AI Eval Harness (`verify_ai_evals.py`):** 5 автоматизированных наборов оценок (числовые галлюцинации, `fact_id`-привязка, prompt-injection и утечки, What-If kernel delta, эмпирическое конформное покрытие ≥ 90%).

### 3. Внешние интеграции: WMS Webhooks и роботы VDA 5050 ([ADR 0110](backend/docs/adr/0110-wms-webhooks-and-vda5050-fleet.md))
- **WMS Webhooks (`/api/v3/integrations/wms/events`):** проверка `HMAC-SHA256` (`X-WMS-Signature`) и replay-окна (`X-WMS-Timestamp` ±300 с), идемпотентная дедупликация и мгновенная трансляция в `LiveShiftHub` SSE.
- **VDA 5050 v2/v3 Fleet Adapter + AMR Emulator (`/api/v3/integrations/fleet/*`):** диспетчеризация только подтверждённых команд N-6 на `uagv/v2/<mfr>/<serial>/order`, детерминированный эмулятор `EmulatedAmrRobot`, автозавершение N-6 по `order_completed` и синхронный общефлотный Emergency Stop (`safety_state.e_stop = MANUAL`).

### 4. Наблюдаемость, безопасность и мультискладской реляционный Ledger ([ADR 0109](backend/docs/adr/0109-observability-security-hardening.md), [ADR 0111](backend/docs/adr/0111-relational-immutability-outbox-and-multi-warehouse.md))
- **Пробы и телеметрия:** `GET /health/live`, fail-closed `GET /health/ready` (отдаёт `503` при порче аудит-цепи), `GET /metrics` в формате Prometheus v0.0.4, `X-Request-ID` и JSON-логи доступа.
- **Hardening & Auth:** RBAC (`наблюдатель` / `оператор` / `администратор`), sliding-window rate limiting (`429`), лимит тела запроса (`413`), OWASP-заголовки, отзыв токенов (`POST /api/v3/auth/logout`) и SHA-256-хешированные машинные ключи `qmk_*` (`/api/v3/auth/api-keys`).
- **PostgreSQL 16 + SQLite WAL Ledger (`/api/v3/tenants/*`):** SQL-триггеры `BEFORE UPDATE` / `BEFORE DELETE` (неизменяемость таблиц аудита на уровне СУБД), Transactional Outbox с ретраями и `pg_notify`, а также изолированный per-tenant E-STOP.

---

## Быстрый старт

### Локальная разработка (Windows / PowerShell 7 + Node.js 22.12+ + [uv](https://docs.astral.sh/uv/))

```powershell
# Полный стек (Backend API :8000 + Frontend Vite :5173)
./dev.ps1
```

Только Backend V3:

```bash
cd backend
uv run python -m app.api --host 127.0.0.1 --port 8000 --store-root ./artifacts/api
```

### Docker: Production стек (Backend V3 + PostgreSQL 16)

```bash
docker compose up -d
```

> Контейнеры зафиксированы на `--workers 1`, так как `LiveShiftHub`, `Vda5050FleetAdapter`, эмуляторы роботов, rate limiter и лок E-STOP хранят runtime-состояние в памяти процесса. Целевой этап масштабирования на несколько воркеров — вынос E-STOP, SSE Pub/Sub и rate limiting в **Redis**.

### Docker: Self-Hosted AI на сервере с NVIDIA GPU

```bash
# Основной GPU-профиль (vLLM + Qwen/Qwen2.5-7B-Instruct + XGrammar + Backend AI)
docker compose -f docker-compose.ai.yml --profile gpu up -d

# CPU fallback (Ollama)
docker compose -f docker-compose.ai.yml --profile cpu up -d
```

---

## Проверки и Production Gates

```bash
cd backend

# Статический анализ и строгая типизация
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy app tests

# Валидация V3 контрактов, AI-оценок, 10 production gates и 7/7 SHA-256 golden parity
uv run --no-sync python -m app.cli validate-contracts
uv run --no-sync python tools/verify_ai_evals.py
uv run --no-sync python tools/verify_production_gates.py
uv run --no-sync python tools/verify_engine_golden.py --verify .pytest_cache/v3_engine_golden.json

# Полный набор тестов (включая CI-ограничение длины функций < 50 строк, chaos & load)
uv run --no-sync pytest tests/test_function_length.py tests/unit/ tests/api/ tests/warehouse_builder/
```

Фронтенд (без изменений со стороны бэкенда):

```bash
cd frontend && npm run build && npm run test:smoke
```

## Принцип честности данных

Все числовые значения в ответах API, планировщике слоттинга, `What-If` и ИИ-копилоте вычисляются детерминированным ядром или сертифицированными ML-пайплайнами и проходят верификацию через `fact_guard`. При сбое или отсутствии LLM-сервера система возвращает явный статус деградации, не подменяя измерения домыслами.

## Документация

- Документация Backend V3: [`backend/README.md`](backend/README.md) · Решения по архитектуре (ADR 0100–0111): [`backend/docs/adr/`](backend/docs/adr/README.md)
- Контракты V3: [`contracts/README.md`](contracts/README.md) · Фронтенд V3: [`frontend/README.md`](frontend/README.md)
- ТЗ и спецификации: [01](01_Technical_Specification.md) · [03 3D и replay](03_3D_Scene_and_Replay.md) · [05 приёмка](05_Acceptance_and_Demo.md) · [06 данные и ML](06_Data_ML_and_Feasibility.md) · [07 миграция](07_Scale_Migration_and_Asset_Audit.md) · [08 AI и роботы](08_AI_Robotics_and_Automation.md) · [Глоссарий](GLOSSARY.md)
- Интеграция двойника: [docs/TWIN_INTEGRATION.md](docs/TWIN_INTEGRATION.md) · Окружение: [docs/TWIN_ENVIRONMENT.md](docs/TWIN_ENVIRONMENT.md)

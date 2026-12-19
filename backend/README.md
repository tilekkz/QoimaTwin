# QoimaTwin Backend (V3 Architecture)

Deterministic warehouse microkernel simulation (DES), slotting optimization, conformal ML forecasting, WES control-mode safety, self-hosted **NVIDIA GPU AI platform (vLLM + XGrammar)**, external HMAC-signed WMS webhooks, **VDA 5050 v2 camelCase** payload adapter (currently backed by an in-process emulated MQTT bus), Prometheus/k8s observability, and multi-warehouse relational ledger (`SQLite WAL` or `PostgreSQL 16` via `psycopg 3`) with DB-level immutability triggers.

> Legacy V2 engines, V2 API routes, and `contracts/legacy-v1/` were removed in [ADR 0107](docs/adr/0107-v2-legacy-decommission.md). All runtime, storage, and HTTP APIs operate strictly on **V3** (`10/10` automated verification gates).

---

## Architecture Overview

### 1. Flat Microkernel & Composable Subsystems (`P2-11`)
- All 6 core V3 engines (`LightFlowEngine`, `ReceiptFlowEngine`, `WholeFlowEngine`, `CoordinatorEngine`, `PalletSharedEngine`, `RelocationEngine`) and [`SimulationKernel`](app/v3/kernel/simulation_kernel.py) maintain inheritance depth **`mro_depth = 1`** ([ADR 0106](docs/adr/0106-v3-microkernel-subsystem-stack.md)).
- Bit-exact **7/7 SHA-256 golden parity** is enforced in CI via `tools/verify_engine_golden.py --verify tests/golden/engines-baseline.json` and `tests/unit/test_v3_determinism.py`.

### 2. Progressive WES Rollout (`N-1` .. `N-6`)
- **N-1 / N-2 Contracts:** Versioned V3 schemas (`coordinator-run 0.2.0`, `offer-plan 0.1.1`, `warehouse 1`, `relocation-pair-ndjson 0.1.0`) validated via `python -m app.cli validate-contracts --strict` (missing frontend fixtures yield `passed_partial` without `--strict` and fail with `--strict`).
- **N-3 Live SSE Stream (`app/v3/live_stream.py`):** In-memory shift session stream with `Last-Event-ID` resume.
- **N-5 Advisory Log (`app/v3/advisory_log.py`):** Append-only hash-chained advisory log.
- **N-6 Control Mode & Unified E-STOP (`app/v3/control_commands.py`, `app/v3/emergency.py`):**
  - Two-step `pending -> confirmed -> dispatched -> completed` lifecycle with `Idempotency-Key`.
  - Incremental tail-verifying audit cache in `ControlCommandStore` (keeps E-STOP fast on 10k+ event logs; `get_audit()` always runs full verification; same-size in-place tamper is detected via `st_mtime_ns` / `st_size`).
  - Both `/api/v3/control/emergency-stop` and `/api/v3/integrations/fleet/emergency-stop` route through `trigger_global_emergency_stop`: (1) halt all robots with per-robot error isolation (`failed_robots`), (2) atomically write `emergency-stop.json` (`active: true`), (3) best-effort cancel/audit (`audit_ok: false` if audit log corrupted). Repeat E-STOP calls are idempotent.

### 3. Self-Hosted AI Platform (`app/v3/ai/`, [ADR 0108](docs/adr/0108-self-hosted-gpu-ai-platform.md))
- Providers: `vllm` (XGrammar static schema, prefix caching), `ollama`, `openai_compat`, and offline SHA-256 `cache_only`.
- Read-Only Copilot reports `"unknown"` facts and `degraded: true` / `degraded_sources` whenever `control_store` or `live_hub` is unavailable — never fabricating defaults.
- Includes OptiGuide What-If, Predictive Dispatcher M3, ABC-XYZ + Croston-SBA/TSB + Split Conformal 90%/95% + `ModelRegistry`, Hybrid BM25+Cosine RAG, and `tools/verify_ai_evals.py`.

### 4. Security Hardening, Auth & Observability (`app/api/`, [ADR 0109](docs/adr/0109-observability-security-hardening.md))
- **Auth fail-closed by default:** `create_app()` loads `AuthConfig.from_env()` unless `auth=None` or `QOIMA_AUTH_DISABLED=1` is explicitly set (emitting a loud `WARNING`). Secrets must be `>= 32` bytes and cannot be placeholders (`change-me*`). At least one user or static token must be configured. Empty `QOIMA_AUTH_SECRET` fails at startup (no ephemeral random fallback). Non-ASCII bearer tokens return `401`.
- **Anonymous admin block:** API key management, E-STOP reset, tenant creation/reset, and ML model retrain reject anonymous callers (`401`/`403`) even when auth middleware is disabled.
- **Rate Limiting & Proxy Trust (`security.py`):** `X-Forwarded-For` is honored only when `request.client.host` matches `QOIMA_TRUSTED_PROXIES` (IP/CIDR list). Trigger `POST` E-STOP endpoints are exempt from `429`; `*/emergency-stop/reset` stays rate-limited.
- **Observability:** `GET /health/live`, fail-closed `GET /health/ready` (`503` if store missing or control audit corrupted), Prometheus `GET /metrics`, `X-Request-ID`, structured JSON logs.

### 5. WMS Webhooks & VDA 5050 v2 Payload Adapter (`app/v3/integrations/`, [ADR 0110](docs/adr/0110-wms-webhooks-and-vda5050-fleet.md))
- **WMS Webhooks (`wms_webhooks.py`):** Fail-closed `HMAC-SHA256` (`QOIMA_WMS_WEBHOOK_SECRET`; empty secret returns `401` unless `QOIMA_WMS_ALLOW_UNSIGNED=1`), replay window `±300 s`, `(timestamp, signature)` replay rejection, and `event_id` deduplication. `POST /api/v3/integrations/wms/events` is in `HMAC_ONLY_PATHS` (no bearer token needed; `GET` still requires bearer auth).
- **VDA 5050 v2 camelCase Adapter (`vda5050.py`, `amr_emulator.py`):**
  - Emits standard camelCase JSON (`Vda5050Model`, `alias_generator=to_camel`, `actionParameters: [{key, value}]`).
  - Uses standard `startPause` + `cancelOrder` (`blockingType: HARD`) instead of non-standard `emergencyStop` (**hardware E-stop lives outside VDA 5050**).
  - Independent thread-safe `headerId` counter per `(robot, channel)`.
  - **Transport abstraction (`mqtt_bus.py`):** Defaults to in-process `InMemoryMqttBus` (bounded `deque`). Setting `QOIMA_MQTT_BROKER_URL` (`mqtt://` or `mqtts://`) activates `PahoMqttBus` (`paho-mqtt` v2, QoS 1, TLS, LWT, auto-reconnect re-subscribe). Hardware E-STOP (SIL/PL) always lives outside VDA 5050.

### 6. Relational Ledger (`SQLite WAL` + `PostgreSQL 16` via `psycopg 3`, [ADR 0111](docs/adr/0111-relational-immutability-outbox-and-multi-warehouse.md))
- `LedgerBackend` protocol + `open_ledger_backend(db_path=..., database_url=...)` selects `PostgresLedgerDatabase` (`psycopg 3`, auto-applying `migrations/postgres/0001_init_v3_immutable_outbox.sql`) when `QOIMA_DATABASE_URL` is `postgresql://...`, or `LedgerDatabase` (`SQLite WAL`) by default.
- Enforces SQL `BEFORE UPDATE`/`DELETE` immutability triggers (probed with `SAVEPOINT` rollbacks on PG).
- `drain_outbox` performs atomic `in_flight` claiming (`UPDATE ... RETURNING`, `FOR UPDATE SKIP LOCKED` on PG) with `claim_token` and stale-claim reclaim (`claim_timeout_s`), publishing outside locks to prevent double delivery.
- Sync file/SQLite routes in `control_commands.py`, `integrations/router.py` (with `anyio.to_thread.run_sync` on WMS POST), and `multi_warehouse.py` run as regular `def` threadpool endpoints.

---

## Running Locally & in Docker

```bash
# Local development server (set QOIMA_AUTH_* or explicit QOIMA_AUTH_DISABLED=1)
cd backend
uv run python -m app.api --host 127.0.0.1 --port 8000 --store-root ./artifacts/api

# Docker Compose: Backend V3 (--workers 1) + PostgreSQL 16 (requires .env)
docker compose up -d

# Docker Compose: NVIDIA GPU AI Stack (vLLM + Qwen/Qwen2.5-7B-Instruct + XGrammar)
docker compose -f docker-compose.ai.yml --profile gpu up -d
```

> **Multi-worker mode (`QOIMA_WORKERS > 1`):** Launching with `--workers > 1` requires `QOIMA_REDIS_URL` for shared E-STOP state + distributed lock (`RedisControlCoordinator`), atomic Lua sliding-window rate limiting (`RedisSlidingWindowRateLimiter`), and cross-worker SSE Pub/Sub (`RedisLiveShiftHub`). Set `QOIMA_MQTT_BROKER_URL` for shared VDA 5050 fleet state across workers.

### Key Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `QOIMA_STORE_ROOT` | `backend/artifacts/api` | Persistent artifact, ledger, AI cache & outbox root |
| `QOIMA_AUTH_SECRET` | **required** (when auth on) | HMAC signing secret (`>= 32` bytes; no placeholders, no random fallback) |
| `QOIMA_AUTH_USERS_JSON` | `[]` | JSON array of initial user credentials & roles (at least 1 user or token required) |
| `QOIMA_AUTH_TOKENS_JSON` | `{}` | Optional static token map |
| `QOIMA_AUTH_DISABLED` | unset (auth ON) | Set to `1`/`true`/`yes` to disable HTTP bearer auth (logs `WARNING`) |
| `QOIMA_PG_PASSWORD` | **required** in compose | PostgreSQL 16 password (`:?` check in `docker-compose.yml`) |
| `QOIMA_DATABASE_URL` | `""` (SQLite WAL) | `postgresql://...` DSN enabling `PostgresLedgerDatabase` (`psycopg 3`) |
| `QOIMA_TEST_DATABASE_URL` | `""` | Optional live PostgreSQL DSN for `@pytest.mark.pg` CI integration tests |
| `QOIMA_REDIS_URL` | `""` (in-process) | Redis URL enabling multi-worker E-STOP, rate limiter & SSE Pub/Sub |
| `QOIMA_TEST_REDIS_URL` | `""` | Optional live Redis URL for `@pytest.mark.redis` CI integration tests |
| `QOIMA_WORKERS` | `1` | Uvicorn worker count (`> 1` requires `QOIMA_REDIS_URL`) |
| `QOIMA_MQTT_BROKER_URL` | `""` (in-memory) | `mqtt://` or `mqtts://` broker URL enabling `PahoMqttBus` |
| `QOIMA_MQTT_USERNAME` / `QOIMA_MQTT_PASSWORD` | `""` | Optional MQTT broker credentials |
| `QOIMA_MQTT_TLS_CA_CERT` | `""` | Optional CA certificate path for `mqtts://` |
| `QOIMA_MQTT_CLIENT_ID` | auto-generated | Optional MQTT client identifier |
| `QOIMA_TEST_MQTT_BROKER_URL` | `""` | Optional live Mosquitto URL for `@pytest.mark.mqtt` CI tests |
| `QOIMA_WMS_WEBHOOK_SECRET` | `""` (fail-closed `401`) | Shared HMAC-SHA256 secret for `POST /api/v3/integrations/wms/events` |
| `QOIMA_WMS_ALLOW_UNSIGNED` | unset | Set to `1` for dev-only unsigned WMS webhooks (logs `WARNING`) |
| `QOIMA_TRUSTED_PROXIES` | `""` | Comma-separated IP/CIDR list allowed to supply `X-Forwarded-For` |
| `QOIMA_RATE_LIMIT_RPM` | `600` | Sliding-window requests per minute per client (`0` disables) |
| `QOIMA_MAX_BODY_BYTES` | `2097152` | Max mutating request payload size (`413` above cap) |
| `QOIMA_AI_PROVIDER` | `cache_only` | `vllm` \| `ollama` \| `openai_compat` \| `cache_only` |
| `QOIMA_AI_BASE_URL` | `http://vllm:8000/v1` | OpenAI-compatible inference base URL |
| `QOIMA_AI_MODEL` | `Qwen/Qwen2.5-7B-Instruct` | Served LLM identifier |

---

## Verification & Quality Gates

Every change must keep all functions under `backend/app/**/*.py` strictly `< 50` physical lines (`tests/test_function_length.py`), zero `ruff` issues, zero `mypy --strict` errors, and pass all 10 automated gates:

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

Full architecture decision history lives in [`docs/adr/`](docs/adr/README.md) (ADR `0100`–`0111`).

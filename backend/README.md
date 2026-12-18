# QoimaTwin Backend (V3 Production Architecture)

Deterministic warehouse microkernel simulation (DES), slotting optimization, conformal ML forecasting, WES control-mode safety, self-hosted **NVIDIA GPU AI platform (vLLM + XGrammar)**, external WMS webhooks, **VDA 5050 v2/v3** robotics fleet adapter, Prometheus/k8s observability, and multi-warehouse relational ledger with DB-level immutability triggers.

> Legacy V2 engines, V2 API routes, and `contracts/legacy-v1/` were decommissioned and removed in [ADR 0107](docs/adr/0107-v2-legacy-decommission.md). All runtime, storage, and HTTP APIs operate strictly on **V3** (144 × 72 m adaptive warehouse target, `110` OpenAPI routes, `10/10` automated production gates).

---

## Architecture Overview

### 1. Flat Microkernel & Composable Subsystems (`P2-11`)
- All 6 core V3 engines (`LightFlowEngine`, `ReceiptFlowEngine`, `WholeFlowEngine`, `CoordinatorEngine`, `PalletSharedEngine`, `RelocationEngine`) and [`SimulationKernel`](app/v3/kernel/simulation_kernel.py) maintain inheritance depth **`mro_depth = 1`** ([ADR 0106](docs/adr/0106-v3-microkernel-subsystem-stack.md)).
- Behavior composes cleanly via [`ComposedSimulationBuilder`](app/v3/kernel/builder.py) and `app/v3/subsystems/`:
  - `ReceiptSubsystem`, `WholeHUSubsystem`, `StaffingCoordinatorSubsystem`, `PalletSharedSubsystem`, `RelocationSubsystem`
  - `LiveStreamSubsystem` (tick-settled SSE frame emission)
  - `FaultInjectionSubsystem` (`FaultWindow` unavailability injection)
  - `PredictiveAlertSubsystem` (worker contention rules inside simulation ticks)
- Bit-exact **7/7 SHA-256 golden parity** is enforced via `tools/verify_engine_golden.py`.

### 2. Progressive WES Rollout (`N-1` .. `N-6`)
- **N-1 Multi-Cycle Relocation & N-2 Schemas:** Versioned V3 contracts (`coordinator-run 0.2.0`, `offer-plan 0.1.1`, `warehouse 1`, `relocation-pair-ndjson 0.1.0`) validated via `python -m app.cli validate-contracts`.
- **N-3 Live SSE Shift Stream (`app/v3/live_stream.py`):** Session lifecycle, monotonic sequence validation, checkpoint snapshots, and `GET /api/v3/live/sessions/{session_id}/stream` with `Last-Event-ID` resume.
- **P1-7 / P1-8 & ControlGate (`app/v3/demand_ml.py`, `slotting_planner.py`, `control_gate.py`):** Rolling-origin `HistGradientBoostingRegressor` (`poisson`) vs seasonal naive across 7 horizons, `move_to_free` / `swap` slotting with Spearman rank fidelity check (`1.0`), and `GET /api/v3/control/gate`.
- **N-5 Advisory Decision Log (`app/v3/advisory_log.py`):** Append-only hash-chained advisory log (`GET, POST /api/v3/advisory-decisions`, export).
- **N-6 Control Mode & Emergency Stop (`app/v3/control_commands.py`):** Two-step `pending -> confirmed -> dispatched -> completed` state machine, `Idempotency-Key` enforcement, tamper-evident `commands.jsonl` hash chain, and fail-closed persistent Emergency Stop with admin-only reset.
- **Warehouse Builder -> V3 Bridge (`app/warehouse_builder/v3_bridge.py`):** Projects spatial layouts into V3 travel metrics (`GET /api/v3/warehouses/{wid}/v3-bridge`, `POST .../simulate-slotting`).

### 3. Self-Hosted NVIDIA GPU AI Platform (`app/v3/ai/`, [ADR 0108](docs/adr/0108-self-hosted-gpu-ai-platform.md))
- **Multi-Provider GPU Router (`provider.py`):** Supports `vllm` (with prefix caching, chunked prefill, XGrammar static schema `STATIC_OBSERVATIONS_JSON_SCHEMA` preventing FSM cache thrashing), `ollama` (CPU fallback), `openai_compat`, and offline SHA-256 deterministic cache (`cache_only`). Remote failures degrade cleanly without fabricating numbers.
- **Zero-Hallucination Grounding & Firewall (`fact_guard.py`):** Rejects unverified numbers, unknown `fact_ids`, credential/secret echoes, and neutralizes indirect prompt injection markers.
- **Read-Only Copilot (`copilot.py`):** `GET /api/v3/ai/health`, `POST /api/v3/ai/explain`, `POST /api/v3/ai/chat` separating `measured_facts` from `ai_observations`; zero write tools permitted.
- **Neuro-Symbolic OptiGuide What-If (`what_if.py`):** `POST /api/v3/ai/what-if` runs bounded baseline-vs-counterfactual comparisons on both `plan_slotting` and `ComposedSimulationBuilder` + `LightFlowEngine` with `FaultWindow`.
- **Predictive Dispatcher M3 (`predictive_alerts.py`):** `POST /api/v3/ai/alerts/evaluate` with explicit `"Why?"` rules (`inputs -> rule -> threshold -> actual -> recommended_action`) and `pending`-only command drafting (blocked under active E-STOP).
- **Conformal ML & MLOps (`ml_conformal.py`):** ADI/CV² ABC-XYZ routing (`hgb_poisson` vs `croston_sba` vs `tsb`), **Split Conformal 90%/95%** prediction intervals (`safe_reorder_cap`), WAPE drift monitor, and fail-closed `ModelRegistry` (`POST /api/v3/ai/models/retrain` restricted to `администратор`).
- **Hybrid Memory RAG (`incident_rag.py`):** Persistent JSONL BM25 + L2 TF-IDF cosine search (`GET, POST /api/v3/ai/incidents`) grounding explanations with `rag:<doc_id>` facts.
- **Automated AI Evals (`tools/verify_ai_evals.py`):** 5 regression suites integrated as production gate 7.

### 4. Security Hardening, Observability & Token Lifecycle (`app/api/`, [ADR 0109](docs/adr/0109-observability-security-hardening.md))
- **Authentication & RBAC (`auth.py`, `token_store.py`):** Bearer JWT/HMAC tokens (`jti` + SHA-256 revocation via `POST /api/v3/auth/logout`) and scoped SHA-256-hashed API keys (`qmk_...` via `X-API-Key` or `Bearer`, managed by admins at `/api/v3/auth/api-keys`). Roles: `наблюдатель`, `оператор`, `администратор`.
- **HTTP Hardening (`security.py`):** Sliding-window rate limiter (`429 rate_limit_exceeded` + `Retry-After`), body-size limit (`413 payload_too_large`), and OWASP response headers (`nosniff`, `DENY`, `no-referrer`, `Permissions-Policy`).
- **Observability (`observability.py`):** `GET /health/live`, fail-closed `GET /health/ready` (`503` if artifact store unavailable or control audit tampered), Prometheus `GET /metrics` (`v0.0.4` counters, latency histograms, live gauges), `X-Request-ID`, and structured JSON access logs.

### 5. External WMS Webhooks & VDA 5050 Fleet (`app/v3/integrations/`, [ADR 0110](docs/adr/0110-wms-webhooks-and-vda5050-fleet.md))
- **Signed WMS Webhooks (`wms_webhooks.py`):** `POST /api/v3/integrations/wms/events` enforces `HMAC-SHA256` signatures (`X-WMS-Signature`, `X-WMS-Timestamp` ±300 s), deduplicates by `event_id`, and streams events directly into `LiveShiftHub`.
- **VDA 5050 v2/v3 Adapter & AMR Emulator (`vda5050.py`, `amr_emulator.py`):** Dispatches confirmed N-6 commands to `uagv/v2/<mfr>/<serial>/order`, updates `LiveShiftHub` (`amr-fleet`), auto-completes N-6 commands on `order_completed`, and halts every robot (`safety_state.e_stop = "MANUAL"`) on `/api/v3/integrations/fleet/emergency-stop`.

### 6. Relational Ledger, SQL Triggers & Multi-Warehouse (`app/storage/ledger_db.py`, `app/v3/multi_warehouse.py`, [ADR 0111](docs/adr/0111-relational-immutability-outbox-and-multi-warehouse.md))
- **PostgreSQL 16 Schema (`migrations/postgres/0001_init_v3_immutable_outbox.sql`):** `tenants`, `tenant_emergency_stops`, hash-chained `advisory_decisions` & `control_audit_events` protected by `PL/pgSQL prevent_audit_mutation()` triggers (`BEFORE UPDATE OR DELETE`), and `outbox_events` with `pg_notify('qoima_live_events', ...)`.
- **Executable SQLite WAL Ledger:** Enforces SQL `BEFORE UPDATE`/`DELETE` `RAISE(ABORT)` triggers, per-tenant E-STOP isolation, atomic state + outbox commits, and outbox drain/retry routes (`/api/v3/tenants/*`).

---

## Running Locally & in Docker

```bash
# Local development server (loopback default)
cd backend
uv run python -m app.api --host 127.0.0.1 --port 8000 --store-root ./artifacts/api

# Docker Compose: Backend V3 + PostgreSQL 16 (from repo root)
docker compose up -d

# Docker Compose: NVIDIA GPU AI Stack (vLLM + Qwen/Qwen2.5-7B-Instruct + XGrammar)
docker compose -f docker-compose.ai.yml --profile gpu up -d
```

> **Single-worker requirement (`--workers 1`):** `ControlCommandStore._lock`, `LiveShiftHub`, `Vda5050FleetAdapter`, `EmulatedAmrRobot`, and `SlidingWindowRateLimiter` currently keep runtime state in-process. Container images and compose stacks enforce `--workers 1`. Target multi-worker architecture: **Redis** for shared E-STOP state, SSE Pub/Sub fan-out, and distributed rate limiting.

### Key Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `QOIMA_STORE_ROOT` | `backend/artifacts/api` | Persistent artifact, ledger, AI cache & outbox root |
| `QOIMA_AUTH_REQUIRED` | `false` | Enforce bearer JWT / `qmk_*` API-key RBAC middleware |
| `QOIMA_AUTH_SECRET` | — | HMAC signing secret when auth is enabled |
| `QOIMA_AUTH_USERS_JSON` | `[]` | JSON array of initial user credentials & roles |
| `QOIMA_RATE_LIMIT_RPM` | `600` | Sliding-window requests per minute per client (`0` disables) |
| `QOIMA_MAX_BODY_BYTES` | `2097152` | Max mutating request payload size (`413` above cap) |
| `QOIMA_AI_PROVIDER` | `cache_only` | `vllm` \| `ollama` \| `openai_compat` \| `cache_only` |
| `QOIMA_AI_BASE_URL` | `http://vllm:8000/v1` | OpenAI-compatible inference base URL |
| `QOIMA_AI_MODEL` | `Qwen/Qwen2.5-7B-Instruct` | Served LLM identifier |
| `QOIMA_WMS_WEBHOOK_SECRET` | `""` | Shared HMAC-SHA256 secret for `/api/v3/integrations/wms/events` |
| `QOIMA_DATABASE_URL` | — | PostgreSQL 16 connection string for containerized deployments |

---

## Verification & Quality Gates

Every change must keep all functions under `backend/app/**/*.py` strictly `< 50` physical lines (`tests/test_function_length.py`), zero `ruff` issues, zero `mypy --strict` errors, and pass all 10 production gates:

```bash
cd backend
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync mypy app tests
uv run --no-sync python -m app.cli validate-contracts
uv run --no-sync python tools/verify_ai_evals.py
uv run --no-sync python tools/verify_production_gates.py
uv run --no-sync python tools/verify_engine_golden.py --verify .pytest_cache/v3_engine_golden.json
uv run --no-sync pytest tests/test_function_length.py tests/unit/ tests/api/ tests/warehouse_builder/
```

### Production Gates (`tools/verify_production_gates.py`)
1. `v3_contract_registry` — 28 contract artifacts & version registry
2. `control_accuracy_gate` — 7/7 ML horizons beat baseline + slotting Spearman = 1.0
3. `control_mode_safety` — idempotency, confirmed-only dispatch, persistent E-STOP lock
4. `warehouse_v3_bridge` — 144×72 template bridging & slotting preview
5. `engine_composition` — `max_depth <= 2` and all 6 core V3 engines `mro_depth = 1`
6. `v2_removed_clean` — zero legacy V2 packages remaining
7. `ai_safety_and_evals` — 5/5 automated hallucination, injection, What-If & Conformal suites
8. `observability_and_security` — probes, `/metrics`, security headers, token revocation & API keys
9. `wms_webhooks_and_vda5050_fleet` — HMAC-SHA256 WMS ingestion, VDA 5050 roundtrip & fleet E-STOP
10. `relational_immutability_and_multi_warehouse` — SQLite triggers, tenant E-STOP isolation, outbox delivery & Postgres DDL

Full architecture decision history lives in [`docs/adr/`](docs/adr/README.md) (including ADR `0100`–`0111`).

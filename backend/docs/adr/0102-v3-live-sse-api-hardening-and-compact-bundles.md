# ADR0102: Live SSE Shift Stream (`N-3`), API/LLM Hardening (`P1-9`), and Compact V3 Bundles (`P2-10`)

Status: Accepted for Stage 3 (Live Mode) on `arman/backend-core`.

## 1. Live Shift SSE Stream (`N-3`)

- Added `backend/app/v3/live_stream.py` (`LiveShiftHub` + `/api/v3/live/sessions`).
- Sessions start from a validated V3 coordinator `checkpoint` (`tick`, `workers`, `carts`) and ingest coordinator events in the exact `event_chunks` schema (`seq`, `tick`, `kind`, `actor_id`, `order_id`, `operation`, `belt_event`).
- `GET /api/v3/live/sessions/{session_id}/stream` streams SSE frames (`event: checkpoint` followed by `id: <seq>`, `event: coordinator_event`) immediately upon ingest via `asyncio.Queue` (sub-second latency) and supports `Last-Event-ID` / `from_seq` resumption without duplicating events.
- Supports both `source_kind: "simulation"` and `"wms"` behind the same contract and RBAC rules (`наблюдатель` can read/stream; `оператор`/`администратор` can create sessions and publish events).

## 2. API & LLM Hardening (`P1-9`)

- Moved synchronous V2 read handlers (`/api/catalog`, `/api/runs/{id}/manifest`, `/chunks`, `/files/{id}`) off the ASGI event loop using `asyncio.to_thread` in `backend/app/api/routes.py`.
- Added a thread-safe bounded LRU digest cache (`_hash_cache`, `min_cache_age_ns = 1_000_000_000`) to `ArtifactStore.read_bytes` so settled read-heavy artifacts skip repeated SHA-256 rehashing while preserving immediate disk-tampering detection.
- Added `--workers` and `build_server_app` factory support to `backend/app/api/__main__.py`.
- Added `verify_observation_numbers()` in `backend/app/explanations/validation.py` and wired it into `provider._decode()` so any numeric value in LLM explanation text not backed by its cited `Fact` values is rejected as `ExplanationError("invalid_response")`.

## 3. Compact V3 Bundles (`P2-10`)

- Added `backend/app/v3/coordinator_compact_store.py` (`qoima-coordinator-compact-bundle-0.2.0`).
- `SharedInputsStore` deduplicates and gzip-compresses large `inputs.json` payloads by `input_hash` across runs instead of copying ~22.5 MB per run.
- Snapshots use periodic `"full"` keyframes plus recursive `"delta"` patches (`diff_snapshot` / `apply_snapshot_delta`) with gzip compression and strict `full_sha256` verification in `reconstruct_compact_snapshot`.

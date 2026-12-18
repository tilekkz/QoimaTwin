# ADR0101: Multi-Cycle Relocation Cost (`N-1`), Append-Only Advisory Log (`N-5`), and RBAC Auth (`N-4`)

Status: Accepted for Stage 2 (Recommendations) on `arman/backend-core`.

## 1. Multi-Cycle Forecast Relocation Cost (`N-1`)

Previously, `PlacementCustomer` and `price_candidate()` priced every candidate against a single outbound cycle (`cycle_count == 1`). Because a manual whole-HU relocation pays approach, take, loaded carry, place, and return in addition to the adapted customer cycle, the triangle inequality prevented `net_saving_ticks > 0` on single-cycle candidates, leaving `status == "planned"` unreachable.

- Added optional `cycle_count: int = 1` to `PlacementCustomer` and `PlacementCostFacts`.
- `outbound_placement_wire.record` omits `"cycle_count"` when `cycle_count == 1` (preserving 100% canonical byte/hash compatibility for existing single-cycle fixtures and tests) and includes it only when `cycle_count >= 2`.
- `evaluate_source_candidate` bounds `cycle_count` by the number of predicted offers for the candidate SKU (`sum(1 for r in stock.allocations if r.offer.sku_id == hu.sku_id)`), rejecting unbacked cycle counts as `not_evaluable` (`CYCLE_COUNT_EXCEEDS_FORECAST_OFFERS`).
- `price_candidate` computes `gross_saving_ticks = (before - after) * cycle_count` and `net_saving_ticks = gross_saving_ticks - transfer`. Unprofitable moves still honestly return `no-op` (`NET_COST_NOT_BETTER`).
- Bumped `offer-plan` schema in `contracts/v3/` from `0.1.0` to `0.1.1`.

## 2. Append-Only Operator Advisory Decision Log (`N-5`)

- Added `backend/app/v3/advisory_log.py` (`AdvisoryDecisionStore` + `/api/v3/advisory-decisions` & `/api/v3/advisory-decisions/export`).
- Persists decisions as canonical JSONL lines with sequential `seq`, `prev_entry_sha256`, and `entry_sha256` hash chaining; any retroactive modification triggers `ArtifactCorruption`.
- Exports in `qoima.v3.advisory-log.v1` format matching `frontend/src/adaptive-v3/advisory/advisoryOffer.ts`.
- Exposes no `PUT`, `PATCH`, or `DELETE` endpoints; rejects confirming non-`planned` or non-positive evaluations with 422.

## 3. Token Authentication & RBAC (`N-4`)

- Added `backend/app/api/auth.py` supporting salted `scrypt` user passwords, stateless HMAC-SHA256 bearer tokens, and static tokens, with the three roles `наблюдатель`, `оператор`, `администратор`.
- Public routes are restricted to `GET /health`, `GET /api/health`, and `POST /api/v3/auth/login`.
- When auth is enabled (default in `python -m app.api` unless `QOIMA_AUTH_DISABLED=1`, or via `create_app(..., auth=...)` / `QOIMA_AUTH_REQUIRED=1`): missing/invalid tokens return `401`; `наблюдатель` receives `403` on non-GET mutations (including decision submissions); `/api/v3/admin/*` requires `администратор`.

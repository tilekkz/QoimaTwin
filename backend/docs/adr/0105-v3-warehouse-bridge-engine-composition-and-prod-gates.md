# ADR 0105: Warehouse Builder V3 Bridge, Engine Composition (P2-11), and Production Gates

## Status
Accepted

## Context
To close out the backend production readiness milestone:
1. Custom warehouses designed via `/api/v3/warehouses` needed a direct compilation bridge into V3 travel times and slotting previews without duplicating geometry logic.
2. `RelocationEngine` previously sat at 5 levels of class inheritance (`RelocationEngine -> CoordinatorEngine -> WholeFlowEngine -> ReceiptFlowEngine -> LightFlowEngine`), tightly coupling simulation state extensions.
3. Startup deployment needed container packaging (`Dockerfile`, `docker-compose.yml`) and an automated production gate script checking contracts, ML accuracy, control safety, bridge output, and engine architecture.

## Decision
1. Added `app/warehouse_builder/v3_bridge.py` and wired `GET /api/v3/warehouses/{wid}/v3-bridge` and `POST /api/v3/warehouses/{wid}/simulate-slotting` in `app/warehouse_builder/api.py`.
2. Introduced `CoordinatorExtension` composition hooks (`app/v3/engine_composition.py`, `app/v3/coordinator_engine.py`) and refactored `RelocationEngine` (`app/v3/relocation_engine.py`) to MRO depth 1 composing over `CoordinatorEngine`, reducing max engine MRO depth from 5 to 4 while preserving exact tick ordering and invariants.
3. Added clean domain facades under `app/v3/domains/` (`simulation`, `planning`, `control`, `live`).
4. Added `backend/Dockerfile`, `.dockerignore`, `docker-compose.yml`, and `backend/tools/verify_production_gates.py` gating all five critical invariants.

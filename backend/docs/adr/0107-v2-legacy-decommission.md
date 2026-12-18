# ADR 0107: Legacy V2 Decommission and V3 Standardization

## Status
Accepted

## Context
Legacy V2 (`app.simulation`, `app.planning`, `app.exporter`, `app.forecast`, `app.comparison`, `app.conveyor`, `app.data`, `app.navigation`, `app.inventory`, `/api/{materialize,forecast,plans,compare,runs}`) had accumulated unmaintained bugs (`P0-3`, `P0-4`) while all active UI, digital twin simulation, optimization, ControlGate, and Control Mode functionality operates exclusively on V3 (`/api/v3/*`).

## Decision
1. **Isolated & preserved the only 3 non-V2 utilities reused by V3**:
   - Moved `Phase, PhaseScheduler` into `app/v3/kernel/phase_scheduler.py` for `ManualEngine` and `PalletCycleEngine`.
   - Moved `offer_forecast` numerical primitives (`ForecastHistory`, `Predictions`, `fit_forecast`, `predict_hgb`) into `app/v3/forecast_core/` so `offer_forecast_kernel.py` runs standalone without `app.forecast` or `app.data`.
   - Preserved LLM zero-hallucination fact verification (`Fact`, `verify_observation_numbers`, `validate_observations`) in `app/v3/ai/fact_guard.py` for the V3 AI subsystem.
2. **Removed all legacy V2 application packages, routes, contracts, CLI subcommands, and tests**, leaving `/api/v3/*`, `app/v3/`, `app/warehouse_builder/`, and shared `app/storage/`, `app/api/auth.py`, and `app/contracts/v3_schemas.py`.
3. **Added automated gate `v2_removed_clean`** in `tools/verify_production_gates.py` preventing reintroduction of legacy V2 packages.

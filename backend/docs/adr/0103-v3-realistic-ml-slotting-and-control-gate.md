# ADR 0103: Realistic Demand, Rolling WAPE, Slotting Planner, and ControlGate

## Status
Accepted

## Context
Before activating physical Control Mode (`N-6`), recommendations must prove statistical accuracy over realistic demand (`P1-7`) and measurable slotting quality (`P1-8`):
1. Synthetic demand previously relied on flat Poisson rates, uniform intraday arrivals, and 200+ one-hot SKU columns.
2. Slotting lacked a planner combining `move_to_free` with occupied `swap` operations, stock coverage (`days_of_cover`), surrogate rank validation, and an honest `no-op` threshold.

## Decision
1. Added `app/v3/demand_ml.py`:
   - `generate_realistic_demand` generates heterogeneous ABC velocities, weekday multipliers, seasonal cycles, promo spikes, Gamma-Poisson overdispersion, and bimodal intraday wave timestamps.
   - `build_causal_features` uses 13 compact strictly causal numeric features (lags, rolling stats, expanding SKU mean, weekday harmonics, promo flag, horizon) with zero target leakage and no one-hot SKU explosion.
   - `evaluate_rolling_wape` evaluates horizons `1..7` over multiple rolling origins using `HistGradientBoostingRegressor(loss="poisson")`, seasonal-7 baseline, and deterministic 95% bootstrap confidence intervals.
2. Added `app/v3/slotting_planner.py`:
   - `plan_slotting` jointly evaluates `move_to_free` and `swap` moves with capacity checks, `days_of_cover`, `surrogate_spearman` rank correlation against a detailed congestion-aware cost evaluator, and honest `status="no-op"` when `net_gain_s` does not cover relocation cost.
3. Added `app/v3/control_gate.py`:
   - Fail-closed `evaluate_control_gate` and `GET /api/v3/control/gate` requiring 7/7 horizon dominance over seasonal baseline, bounded overall WAPE, `surrogate_spearman >= 0.80`, and a positive-net-gain slotting plan.

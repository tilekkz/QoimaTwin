# Coordinator Run B Fixture (Variant B)

Real V3 coordinator run produced by the backend `CoordinatorEngine` over the **exact same horizon (`900 s` / `900000000` ticks), layout bundle (`backend/data/v3-proposal`), and demand (`O1` at `80 s`, `O2` at `98 s`, 6 units `DEMO_001`)** as the baseline fixture [`../coordinator-run/`](../coordinator-run/).

## Run identity

- `run_id`: `6e17128dcd5fe01a371a398a0b5d33308c3d77d7c562ff3d403f76a3dbf113b3`
- `horizon_tick`: `900000000` (900 s)
- `business_complete_tick`: `449771822` (vs `538190004` in baseline A)
- `orders`: `O1` (release `80000000`), `O2` (release `98000000`) — identical to baseline A

## Warehouse variant changes relative to baseline (`backend/docs/proposals/adaptive-v3/coordinator-profile.example.json`)

The input profile saved in [`profile.json`](./profile.json) starts from `backend/docs/proposals/adaptive-v3/coordinator-profile.example.json` and changes only warehouse staffing/positioning knobs:

1. **Worker starting positions (`actors[].home`)**:
   - `P02`: `v3:service:PK01` → `v3:service:CART_PARK`
   - `K05`: `v3:service:PK01` → `v3:service:PK05`
   - `S02`: `v3:service:PK01` → `v3:service:OUT_S_EXPRESS`
2. **Order shipper assignment (`unit_assignments`)**:
   - `O2`: `shipper_id` changed from `S01` to `S02` (two shippers operating instead of one).
3. **Profile metadata**:
   - `profile_id`: `explicit-two-cart-six-station-variant-b`

All other inputs (horizon, end_tick, order IDs, arrival ticks, unit placements, stock, 24-worker registry, K05/K06 breaks, carts, stations, port `OUT_S_EXPRESS`, operation times, recipes) are identical to baseline A.

## Exact command that produced this fixture

From repository root (`C:/Users/izbas/.codex/worktrees/integration`):

```powershell
$env:PYTHONPATH = "backend"
backend/.venv/Scripts/python.exe frontend/tools/export-run-parity-v3.py `
  --profile frontend/tests/fixtures/coordinator-run-b/profile.json `
  --out frontend/tests/fixtures/coordinator-run-b
```

Note: `export-run-parity-v3.py --profile` compiles the profile with `compile_coordinator_profile`, executes `CoordinatorEngine(...).run(...)`, builds and validates the native run via `build_coordinator_run`, chunks events identically to `coordinator_transport`, and verifies `backend-kpis.json` against every stored capture via `Journal` + `snapshot`.

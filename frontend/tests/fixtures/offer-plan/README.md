# Offer-Planning V3 Test Fixtures

Generated in-process by the real backend V3 offer-planning pipeline (`plan_offer_files`, `validate_offer_plan`, `public_id`, `descriptor`, and `response`, with `engine_calls: 0`, `operational_admission: false`).

**Synthetic history notice**: Every fixture here uses an explicitly `declared_synthetic` 56-day x 200-SKU (`11,200` rows) whole-HU offer history generated deterministically with `seed = 20261109` (`generator_id = export-offer-plan-v3`, `generator_version = 1`, `test_day = 2026-11-09`, `Etc/UTC`, 8h window `32400..61200`). These fixtures are test data only and do not represent live WMS demand.

## Exact Regeneration Command

Run from `backend/` with its virtual environment:

```powershell
$env:PYTHONPATH = "."
.venv/Scripts/python.exe ../frontend/tools/export-offer-plan-v3.py
```

## Exported Cases

### 1. `evaluated-noop`
- Candidate: `v3:HU:initial:DEMO_113:01` (`v3:slot:STANDARD_W:004:L1:B1` -> `v3:slot:FLEX_W:003:L1:B1`), `offer_id` bound from live forecast projection (`OUT_S_EXPRESS`).
- `planning_id`: `b2f00db31c6b4445fa42e1673d6097b4473a41f6d45c8987bf24278f53e42db4`
- `plan_id` (`decision.json` sha256): `500b54a4b60117c3acc380ba4bbf827645cd1227f0edba39a2028bfaf6e634ff`
- `status`: `no-op` (`selection_reason`: `NET_COST_NOT_BETTER`, `unallocated_offers`: `3`)
- Cost (ticks, `1_000_000 ticks = 1 s`): `baseline_ticks=224480000`, `adapted_ticks=83680002`, `gross_saving_ticks=140799998`, `relocation_ticks=196160001`, `net_saving_ticks=-55360003`

### 2. `infeasible-occupied`
- Candidate: `v3:HU:initial:DEMO_113:01` (`v3:slot:STANDARD_W:004:L1:B1` -> `v3:slot:STANDARD_W:004:L1:B2`, already occupied).
- `planning_id`: `0a95fc14bee9197afbc559c2a8d796e692940eadfa206c22609e7e0394389974`
- `plan_id` (`decision.json` sha256): `78d4066d4e20e59acfadd2eacb19252cb98507f8f492abd06462b4bd1499e822`
- `status`: `infeasible` (`selection_reason`: `TARGET_OCCUPIED`, `unallocated_offers`: `3`)
- Evaluation: `status=infeasible`, `reasons=['TARGET_OCCUPIED']`, `cost=null`

## Bounded Search for a Real `planned` (`net_saving_ticks > 0`) Candidate

- Candidates tested via real backend `evaluate_source_candidate` (on authenticated `ForecastBoundStock` + pinned V3 source graph): **30** (evaluated with cost: **30**), pairing farthest eligible L1 manual-pick HUs from `OUT_S_EXPRESS` with nearest free L1 manual-pick slots.
- Result: **NONE FOUND** (0 of tested candidates yielded `net_saving_ticks > 0`).
- Best (least negative) evaluated candidate: `v3:HU:initial:DEMO_069:01` (`v3:slot:SMALL_E:020:L1:B1` -> `v3:slot:FLEX_W:003:L1:B1`): `gross_saving_ticks=269160000`, `relocation_ticks=324520003`, `net_saving_ticks=-55360003`.
- Why: in `outbound_placement_cost.py`, a single original HU funds at most 1 customer cycle (`len(rows) <= 1`). Expanding `net_saving = baseline - adapted - relocation`, the `home -> source` leg cancels out, leaving `[d_loaded(source, buffer) - (d_loaded(source, target) + d_loaded(target, buffer))] / speed - (d_unloaded(home, target) + d_unloaded(target, home)) / speed - take_ticks - place_ticks`. Because shortest-path distances with non-negative arc lengths obey the triangle inequality (`d_loaded(source, buffer) <= d_loaded(source, target) + d_loaded(target, buffer)`) and `take_ticks, place_ticks > 0`, `net_saving_ticks` is strictly negative for every single-HU candidate on any metric graph.
- Therefore no `planned/` fixture directory is written here; the Playwright test suite uses a clearly commented hand-built test mock inside `frontend/tests/advisory-offers.spec.ts` to cover the `status: "planned"` UI branch.

"""Export API-shaped V3 offer-planning fixtures in-process using the backend pipeline.

Run from backend/ with its venv (does not modify backend/):
  PYTHONPATH=. .venv/Scripts/python.exe ../frontend/tools/export-offer-plan-v3.py

Writes frontend/tests/fixtures/offer-plan/:
  README.md                               provenance, exact command, and bounded-search log
  evaluated-noop/api/result.json          exact GET /api/v3/offer-plans/{id}/result payload
  evaluated-noop/api/files/<sha>.json     exact CAS decision.json bytes (sha256 == plan_id)
  infeasible-occupied/api/result.json     exact GET /api/v3/offer-plans/{id}/result payload
  infeasible-occupied/api/files/<sha>.json exact CAS decision.json bytes (sha256 == plan_id)
  (and planned/... if the bounded search finds a real net_saving_ticks > 0 candidate)

All generated histories are explicitly declared_synthetic (56 days x 200 SKUs, deterministic seed).
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from dataclasses import replace
from datetime import date, timedelta
from fractions import Fraction as F
from hashlib import sha256
from pathlib import Path
from typing import Any

from app.storage.canonical_json import canonical_bytes
from app.v3.api_offer_planning_inputs import (
    DOMAIN,
    OfferPlanningRequest,
    public_id,
    raw_inputs,
    snapshot,
)
from app.v3.api_offer_planning_storage import NAMES, response
from app.v3.api_offer_planning_worker import _result as worker_result
from app.v3.forecast_placement_decision import prepare_forecast_placement_decision
from app.v3.forecast_stock_binding import bind_forecast_stock
from app.v3.input_pin import LAYOUT_VERSION, SOURCE_REVISION
from app.v3.offer_forecast import fit_offer_forecast
from app.v3.offer_history import compile_offer_history
from app.v3.offer_history_choices import choices_record
from app.v3.offer_history_models import TARGET_UNIT, OfferHistoryChoices, OfferProvenance
from app.v3.offer_planning_cli_models import RAW_NAMES, PlanningFiles
from app.v3.offer_planning_cli_pipeline import plan_offer_files
from app.v3.offer_planning_cli_storage import descriptor, read_regular
from app.v3.offer_planning_cli_validation import validate_offer_plan
from app.v3.offer_projection_inputs import compile_offer_projection
from app.v3.offer_projection_models import OfferProjectionChoices
from app.v3.flow_profile_wire import record as projection_choices_record
from app.v3.outbound_placement_evaluate import evaluate_source_candidate
from app.v3.outbound_placement_feasibility import _ground
from app.v3.outbound_placement_models import (
    PlacementActor,
    PlacementCandidate,
    PlacementChoices,
    PlacementCustomer,
)
from app.v3.outbound_placement_source import source_bundle
from app.v3.outbound_placement_wire import record as placement_record
from app.v3.profile_build import document
from app.v3.runtime_time import operation_ticks
from app.v3.whole_profile_geometry import ROUTE_POLICY
from app.v3.workload_models import WorkloadPolicy

OUT_DEFAULT = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "offer-plan"
TEST_DAY = date(2026, 11, 9)
HISTORY_DAYS = 56
SEED = 20261109
GENERATOR_ID = "export-offer-plan-v3"
GENERATOR_VERSION = "1"
POLICY_ID = "advisory-v3-fixture-one-candidate"

BUFFER_OUT_S_EXPRESS_08 = canonical_bytes(
    {
        "place_id": "v3:buffer:OUT_S_EXPRESS:08",
        "port_id": "OUT_S_EXPRESS",
        "zone_id": "STAGE_OUT_S_EXPRESS",
        "bounds_xz": ["38.4", "4.4", "39.6", "5.6"],
        "path_xz": [["48", "6"], ["39", "6"], ["39", "5"]],
        "height_m": "1.2",
        "max_payload_kg": "15",
    }
)


def make_history_choices(dataset_id: str) -> OfferHistoryChoices:
    return OfferHistoryChoices(
        target_unit=TARGET_UNIT,
        test_day=TEST_DAY,
        timezone_name="Etc/UTC",
        window_start_second=32400,
        window_end_second=61200,
        provenance=OfferProvenance(
            kind="declared_synthetic",
            dataset_id=dataset_id,
            generator_id=GENERATOR_ID,
            generator_version=GENERATOR_VERSION,
            seed=SEED,
        ),
    )


def build_synthetic_history_csv(active_skus: set[str]) -> bytes:
    """Deterministic 56x200 whole-HU offer history (1/day for active_skus, 0 for others)."""
    skus = [f"DEMO_{i:03d}" for i in range(1, 201)]
    rows = ["date,sku_id,offered_hus"]
    start = TEST_DAY - timedelta(days=HISTORY_DAYS)
    for offset in range(HISTORY_DAYS):
        day_str = (start + timedelta(days=offset)).isoformat()
        for sku in skus:
            rows.append(f"{day_str},{sku},{1 if sku in active_skus else 0}")
    return ("\n".join(rows) + "\n").encode("utf-8")


def build_projection_choices(
    forecast, active_skus: set[str], outbound_hus: int
) -> OfferProjectionChoices:
    policy = WorkloadPolicy(1_000_000_000, 0, outbound_hus, "normal")
    source_mix = compile_offer_projection(
        forecast, OfferProjectionChoices(policy, "source_c10", ())
    )
    mix = tuple(
        replace(row, weight=F(int(row.port_id == "OUT_S_EXPRESS")))
        if row.sku_id in active_skus
        else row
        for row in source_mix.offers.port_mix
    )
    return OfferProjectionChoices(policy, "explicit", mix)


def build_placement_choices(candidate: PlacementCandidate) -> PlacementChoices:
    return PlacementChoices(
        policy_id=POLICY_ID,
        candidates=(candidate,),
        permitted_actor_ids=("S01",),
        route_policy=ROUTE_POLICY,
        min_width_m=F("0.7"),
        min_height_m=F("1.8"),
        path_clearance_m=F("0.02"),
        receipt_targets=(),
    )


def export_via_api_worker(
    case_dir: Path,
    history_csv: bytes,
    history_choices: OfferHistoryChoices,
    projection_choices: OfferProjectionChoices,
    placement_choices: PlacementChoices,
) -> dict[str, Any]:
    """Run the exact backend CLI producer + strict validator in-process and assemble the exact API response."""
    body = OfferPlanningRequest(
        schema_version=DOMAIN,
        model="mean28",
        layout_version=LAYOUT_VERSION,
        source_revision=SOURCE_REVISION,
        acknowledge_bounded_planning=True,
        history_csv=history_csv.decode("utf-8"),
        history_choices_json=canonical_bytes(choices_record(history_choices)).decode("utf-8"),
        projection_choices_json=canonical_bytes(
            projection_choices_record(projection_choices)
        ).decode("utf-8"),
        placement_choices_json=canonical_bytes(placement_record(placement_choices)).decode("utf-8"),
    )
    raw = raw_inputs(body)
    request_id = sha256(canonical_bytes(snapshot(body, raw))).hexdigest()
    plan_pub_id = public_id(request_id)

    with tempfile.TemporaryDirectory(prefix="qoima-offer-export-") as tmp:
        tmp_root = Path(tmp)
        in_dir = tmp_root / "caller"
        in_dir.mkdir(parents=True, exist_ok=True)
        for name in RAW_NAMES:
            (in_dir / name).write_bytes(raw[name])
        paths = [in_dir / name for name in RAW_NAMES]
        files = PlanningFiles(paths[0], paths[1], paths[2], paths[3])

        out_bundle = tmp_root / "output"
        plan_offer_files(files, body.model, out_bundle)
        validated = validate_offer_plan(out_bundle)
        pub_result = worker_result(validated)

        raw_files = {name: read_regular(out_bundle / name) for name in NAMES}
        rows = [descriptor(name, raw_files[name]) for name in NAMES]
        index = {
            "domain": DOMAIN,
            "planning_id": plan_pub_id,
            "request_id": request_id,
            "files": rows,
            "result": pub_result,
        }
        result = response(index)

        decision_entry = next(f for f in result["files"] if f["path"] == "decision.json")
        assert decision_entry["sha256"] == result["plan_id"]
        decision_bytes: bytes = raw_files["decision.json"]
        assert sha256(decision_bytes).hexdigest() == result["plan_id"]
        assert len(decision_bytes) == decision_entry["bytes"]

    api_dir = case_dir / "api"
    files_dir = api_dir / "files"
    files_dir.mkdir(parents=True, exist_ok=True)
    # Remove stale files if re-exporting
    for old in files_dir.glob("*.json"):
        old.unlink()

    (api_dir / "result.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    # Write exact CAS bytes so sha256(bytes) == result["plan_id"]
    (files_dir / f"{result['plan_id']}.json").write_bytes(decision_bytes)

    decision_doc = json.loads(decision_bytes)
    ev = decision_doc["evaluations"][0] if decision_doc["evaluations"] else None
    return {
        "planning_id": result["planning_id"],
        "request_id": result["request_id"],
        "plan_id": result["plan_id"],
        "semantic_bundle_id": result["semantic_bundle_id"],
        "manifest_sha256": result["manifest_sha256"],
        "status": result["status"],
        "selection_reason": result["selection_reason"],
        "unallocated_offers": result["unallocated_offers"],
        "evaluation_status": ev["status"] if ev else None,
        "evaluation_reasons": ev["reasons"] if ev else [],
        "cost": ev["cost"] if ev else None,
        "decision_bytes": len(decision_bytes),
    }


def search_real_planned_candidate(
    probe_stock, max_candidates: int = 30
) -> dict[str, Any]:
    """Bounded search over real eligible far HUs and near free slots on the pinned V3 graph."""
    bundle = source_bundle()
    storage = document(bundle, "storage-slots-v3.json")
    layout_links = document(bundle, "layout-links-v3.json")
    node_pos = {
        n["node_id"]: (float(n["world_pos"][0]), float(n["world_pos"][2]))
        for n in layout_links["walk_graph"]["nodes"]
    }
    port = next(p for p in bundle.ports if p.port_id == "OUT_S_EXPRESS")
    port_xy = node_pos[port.service_node_id]
    services = dict(port.seconds_by_archetype)

    def dist_to_port(slot_row: dict[str, Any]) -> float:
        x, z = node_pos[slot_row["service_node_id"]]
        return ((x - port_xy[0]) ** 2 + (z - port_xy[1]) ** 2) ** 0.5

    slots_by_id = {r["slot_id"]: r for r in storage["slots"]}
    ground_slots = [r for r in storage["slots"] if _ground(r)]
    express_skus = {
        r.sku_id for r in probe_stock.projection.offers.port_mix if r.port_id == "OUT_S_EXPRESS"
    }

    occupied = {h.initial_owner_id for h in probe_stock.original_stock}
    free_ground = sorted(
        (r for r in ground_slots if r["slot_id"] not in occupied),
        key=dist_to_port,
    )
    # First initial HU per SKU (in original_stock order, which FIFO stock binding consumes first)
    first_hu_by_sku: dict[str, Any] = {}
    for h in probe_stock.original_stock:
        if h.sku_id not in first_hu_by_sku:
            first_hu_by_sku[h.sku_id] = h

    eligible_hus = [
        h
        for h in first_hu_by_sku.values()
        if h.sku_id in express_skus
        and h.initial_owner_id in slots_by_id
        and _ground(slots_by_id[h.initial_owner_id])
        and h.archetype_id in {"SMALL_CARTON", "STANDARD_CARTON"}
        and h.archetype_id in port.allowed_cargo_archetype_ids
        and h.gross_mass_kg <= F(10)
    ]
    # Farthest HUs from OUT_S_EXPRESS first
    eligible_hus.sort(key=lambda h: (-dist_to_port(slots_by_id[h.initial_owner_id]), h.hu_id))

    # Top 6 farthest distinct-SKU first-HUs x top 5 nearest free L1 slots = 30 candidates
    picked_hus = eligible_hus[:6]
    near_targets = free_ground[:5]

    base_history_choices = make_history_choices("advisory-v3-search-planned")
    active_skus = {h.sku_id for h in picked_hus}
    search_csv = build_synthetic_history_csv(active_skus)
    search_hist = compile_offer_history(search_csv, base_history_choices)
    search_fc = fit_offer_forecast(search_hist, "mean28")
    search_proj_choices = build_projection_choices(
        search_fc, active_skus, outbound_hus=max(len(active_skus) * 2, 12)
    )
    search_proj = compile_offer_projection(search_fc, search_proj_choices)
    search_stock = bind_forecast_stock(search_proj)

    bound_offer_by_hu = {
        row.hu.hu_id: row.offer
        for row in search_stock.allocations
        if row.status == "original_bound" and row.hu is not None
    }

    tested: list[dict[str, Any]] = []
    found_payload: dict[str, Any] | None = None

    for hu in picked_hus:
        offer = bound_offer_by_hu.get(hu.hu_id)
        if offer is None or offer.port_id != "OUT_S_EXPRESS":
            continue
        service_ticks = operation_ticks(F(str(services[hu.archetype_id])))
        for target in near_targets:
            if len(tested) >= max_candidates:
                break
            to_slot_id = target["slot_id"]
            if to_slot_id == hu.initial_owner_id:
                continue
            cand = PlacementCandidate(
                hu_id=hu.hu_id,
                from_slot_id=hu.initial_owner_id,
                to_slot_id=to_slot_id,
                actor=PlacementActor("S01", "v3:service:OUT_S_EXPRESS", F(1), F(10)),
                take_ticks=1_000_000,
                place_ticks=1_000_000,
                customer=PlacementCustomer(
                    offer_id=offer.job_id,
                    port_id="OUT_S_EXPRESS",
                    buffer_choice=BUFFER_OUT_S_EXPRESS_08,
                    pickup_ticks=1_000_000,
                    place_ticks=1_000_000,
                    service_ticks=service_ticks,
                ),
            )
            pl_choices = build_placement_choices(cand)
            ev = evaluate_source_candidate(
                bundle, search_stock, search_stock.projection.source, pl_choices, cand
            )
            rec = {
                "hu_id": hu.hu_id,
                "sku_id": hu.sku_id,
                "from_slot_id": hu.initial_owner_id,
                "to_slot_id": to_slot_id,
                "status": ev.status,
                "reasons": list(ev.reasons),
                "gross_saving_ticks": ev.cost.gross_saving_ticks if ev.cost else None,
                "relocation_ticks": ev.cost.relocation_ticks if ev.cost else None,
                "net_saving_ticks": ev.cost.net_saving_ticks if ev.cost else None,
            }
            tested.append(rec)
            if ev.cost is not None and ev.cost.net_saving_ticks > 0 and found_payload is None:
                found_payload = {
                    "history_csv": search_csv,
                    "history_choices": base_history_choices,
                    "projection_choices": search_proj_choices,
                    "placement_choices": pl_choices,
                    "summary": rec,
                }
        if len(tested) >= max_candidates or found_payload is not None:
            break

    evaluated = [r for r in tested if r["net_saving_ticks"] is not None]
    best = max(evaluated, key=lambda r: r["net_saving_ticks"]) if evaluated else None
    return {
        "tested_count": len(tested),
        "evaluated_count": len(evaluated),
        "found": found_payload,
        "best_evaluated": best,
        "tested": tested,
    }


def write_readme(
    out_dir: Path,
    noop_meta: dict[str, Any],
    infeasible_meta: dict[str, Any],
    search_report: dict[str, Any],
    planned_meta: dict[str, Any] | None,
) -> None:
    lines = [
        "# Offer-Planning V3 Test Fixtures",
        "",
        "Generated in-process by the real backend V3 offer-planning pipeline (`plan_offer_files`, `validate_offer_plan`, `public_id`, `descriptor`, and `response`, with `engine_calls: 0`, `operational_admission: false`).",
        "",
        "**Synthetic history notice**: Every fixture here uses an explicitly `declared_synthetic` 56-day x 200-SKU (`11,200` rows) whole-HU offer history generated deterministically with `seed = 20261109` (`generator_id = export-offer-plan-v3`, `generator_version = 1`, `test_day = 2026-11-09`, `Etc/UTC`, 8h window `32400..61200`). These fixtures are test data only and do not represent live WMS demand.",
        "",
        "## Exact Regeneration Command",
        "",
        "Run from `backend/` with its virtual environment:",
        "",
        "```powershell",
        "$env:PYTHONPATH = \".\"",
        ".venv/Scripts/python.exe ../frontend/tools/export-offer-plan-v3.py",
        "```",
        "",
        "## Exported Cases",
        "",
        "### 1. `evaluated-noop`",
        "- Candidate: `v3:HU:initial:DEMO_113:01` (`v3:slot:STANDARD_W:004:L1:B1` -> `v3:slot:FLEX_W:003:L1:B1`), `offer_id` bound from live forecast projection (`OUT_S_EXPRESS`).",
        f"- `planning_id`: `{noop_meta['planning_id']}`",
        f"- `plan_id` (`decision.json` sha256): `{noop_meta['plan_id']}`",
        f"- `status`: `{noop_meta['status']}` (`selection_reason`: `{noop_meta['selection_reason']}`, `unallocated_offers`: `{noop_meta['unallocated_offers']}`)",
        f"- Cost (ticks, `1_000_000 ticks = 1 s`): `baseline_ticks={noop_meta['cost']['baseline_ticks']}`, `adapted_ticks={noop_meta['cost']['adapted_ticks']}`, `gross_saving_ticks={noop_meta['cost']['gross_saving_ticks']}`, `relocation_ticks={noop_meta['cost']['relocation_ticks']}`, `net_saving_ticks={noop_meta['cost']['net_saving_ticks']}`",
        "",
        "### 2. `infeasible-occupied`",
        "- Candidate: `v3:HU:initial:DEMO_113:01` (`v3:slot:STANDARD_W:004:L1:B1` -> `v3:slot:STANDARD_W:004:L1:B2`, already occupied).",
        f"- `planning_id`: `{infeasible_meta['planning_id']}`",
        f"- `plan_id` (`decision.json` sha256): `{infeasible_meta['plan_id']}`",
        f"- `status`: `{infeasible_meta['status']}` (`selection_reason`: `{infeasible_meta['selection_reason']}`, `unallocated_offers`: `{infeasible_meta['unallocated_offers']}`)",
        f"- Evaluation: `status={infeasible_meta['evaluation_status']}`, `reasons={infeasible_meta['evaluation_reasons']}`, `cost=null`",
        "",
        "## Bounded Search for a Real `planned` (`net_saving_ticks > 0`) Candidate",
        "",
        f"- Candidates tested via real backend `evaluate_source_candidate` (on authenticated `ForecastBoundStock` + pinned V3 source graph): **{search_report['tested_count']}** (evaluated with cost: **{search_report['evaluated_count']}**), pairing farthest eligible L1 manual-pick HUs from `OUT_S_EXPRESS` with nearest free L1 manual-pick slots.",
    ]
    if planned_meta is not None:
        s = search_report["found"]["summary"]
        lines.extend(
            [
                f"- Result: **FOUND** real `planned` candidate `{s['hu_id']}` (`{s['from_slot_id']}` -> `{s['to_slot_id']}`) with `net_saving_ticks = {s['net_saving_ticks']}`.",
                f"- Exported under `planned/` (`planning_id`: `{planned_meta['planning_id']}`, `plan_id`: `{planned_meta['plan_id']}`).",
            ]
        )
    else:
        best = search_report["best_evaluated"]
        best_line = (
            f"Best (least negative) evaluated candidate: `{best['hu_id']}` (`{best['from_slot_id']}` -> `{best['to_slot_id']}`): "
            f"`gross_saving_ticks={best['gross_saving_ticks']}`, `relocation_ticks={best['relocation_ticks']}`, `net_saving_ticks={best['net_saving_ticks']}`."
            if best
            else "No evaluated candidate had a positive net saving."
        )
        lines.extend(
            [
                "- Result: **NONE FOUND** (0 of tested candidates yielded `net_saving_ticks > 0`).",
                f"- {best_line}",
                "- Why: in `outbound_placement_cost.py`, a single original HU funds at most 1 customer cycle (`len(rows) <= 1`). Expanding `net_saving = baseline - adapted - relocation`, the `home -> source` leg cancels out, leaving `[d_loaded(source, buffer) - (d_loaded(source, target) + d_loaded(target, buffer))] / speed - (d_unloaded(home, target) + d_unloaded(target, home)) / speed - take_ticks - place_ticks`. Because shortest-path distances with non-negative arc lengths obey the triangle inequality (`d_loaded(source, buffer) <= d_loaded(source, target) + d_loaded(target, buffer)`) and `take_ticks, place_ticks > 0`, `net_saving_ticks` is strictly negative for every single-HU candidate on any metric graph.",
                "- Therefore no `planned/` fixture directory is written here; the Playwright test suite uses a clearly commented hand-built test mock inside `frontend/tests/advisory-offers.spec.ts` to cover the `status: \"planned\"` UI branch.",
            ]
        )
    lines.append("")
    (out_dir / "README.md").write_text("\n".join(lines), encoding="utf-8", newline="\n")


def main() -> None:
    parser = argparse.ArgumentParser(description="Export V3 offer-planning fixtures via backend API worker.")
    parser.add_argument("--out", type=Path, default=OUT_DEFAULT)
    parser.add_argument("--max-search", type=int, default=30)
    args = parser.parse_args()
    out_dir: Path = args.out
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Build DEMO_113 synthetic history + live projection to bind exact offer_id
    history_csv = build_synthetic_history_csv({"DEMO_113"})
    hist_choices_noop = make_history_choices("advisory-v3-evaluated-noop")
    history = compile_offer_history(history_csv, hist_choices_noop)
    forecast = fit_offer_forecast(history, "mean28")
    proj_choices = build_projection_choices(forecast, {"DEMO_113"}, outbound_hus=4)
    projection = compile_offer_projection(forecast, proj_choices)
    stock = bind_forecast_stock(projection)

    hu_id = "v3:HU:initial:DEMO_113:01"
    rows = [r for r in stock.allocations if r.status == "original_bound" and r.hu is not None and r.hu.hu_id == hu_id]
    assert len(rows) == 1 and rows[0].offer.port_id == "OUT_S_EXPRESS"
    live_offer_id = rows[0].offer.job_id

    customer = PlacementCustomer(
        offer_id=live_offer_id,
        port_id="OUT_S_EXPRESS",
        buffer_choice=BUFFER_OUT_S_EXPRESS_08,
        pickup_ticks=1_000_000,
        place_ticks=1_000_000,
        service_ticks=30_000_000,
    )
    actor = PlacementActor("S01", "v3:service:OUT_S_EXPRESS", F(1), F(10))

    noop_candidate = PlacementCandidate(
        hu_id=hu_id,
        from_slot_id="v3:slot:STANDARD_W:004:L1:B1",
        to_slot_id="v3:slot:FLEX_W:003:L1:B1",
        actor=actor,
        take_ticks=1_000_000,
        place_ticks=1_000_000,
        customer=customer,
    )
    noop_meta = export_via_api_worker(
        out_dir / "evaluated-noop",
        history_csv,
        hist_choices_noop,
        proj_choices,
        build_placement_choices(noop_candidate),
    )
    print(
        f"[evaluated-noop] planning_id={noop_meta['planning_id']} status={noop_meta['status']} "
        f"reason={noop_meta['selection_reason']} net_saving_ticks={noop_meta['cost']['net_saving_ticks']} "
        f"relocation_ticks={noop_meta['cost']['relocation_ticks']} unallocated={noop_meta['unallocated_offers']}"
    )

    # 2. Export infeasible-occupied (target slot v3:slot:STANDARD_W:004:L1:B2 is occupied)
    hist_choices_inf = make_history_choices("advisory-v3-infeasible-occupied")
    infeasible_candidate = replace(noop_candidate, to_slot_id="v3:slot:STANDARD_W:004:L1:B2")
    infeasible_meta = export_via_api_worker(
        out_dir / "infeasible-occupied",
        history_csv,
        hist_choices_inf,
        proj_choices,
        build_placement_choices(infeasible_candidate),
    )
    print(
        f"[infeasible-occupied] planning_id={infeasible_meta['planning_id']} status={infeasible_meta['status']} "
        f"reason={infeasible_meta['selection_reason']} eval_reasons={infeasible_meta['evaluation_reasons']}"
    )

    # 3. Bounded search for a real 'planned' (net_saving_ticks > 0) candidate
    search_report = search_real_planned_candidate(stock, max_candidates=args.max_search)
    planned_meta = None
    if search_report["found"] is not None:
        fnd = search_report["found"]
        planned_meta = export_via_api_worker(
            out_dir / "planned",
            fnd["history_csv"],
            fnd["history_choices"],
            fnd["projection_choices"],
            fnd["placement_choices"],
        )
        print(
            f"[planned] FOUND planning_id={planned_meta['planning_id']} "
            f"net_saving_ticks={planned_meta['cost']['net_saving_ticks']}"
        )
    else:
        best = search_report["best_evaluated"]
        print(
            f"[planned-search] tested={search_report['tested_count']} evaluated={search_report['evaluated_count']} "
            f"found=0 best_net_saving_ticks={best['net_saving_ticks'] if best else None} "
            f"best={best['hu_id'] + ' ' + best['from_slot_id'] + '->' + best['to_slot_id'] if best else None}"
        )

    write_readme(out_dir, noop_meta, infeasible_meta, search_report, planned_meta)
    print(f"Wrote fixtures and README.md under {out_dir}")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise

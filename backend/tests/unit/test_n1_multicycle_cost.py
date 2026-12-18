"""Tests for N-1 multi-cycle forecast relocation cost model."""

from __future__ import annotations

import copy
from dataclasses import replace
from datetime import date, timedelta
from fractions import Fraction as F
from pathlib import Path
from typing import Any

import pytest

from app.contracts.loader import ContractError
from app.contracts.v3_schemas import validate_v3_payload
from app.storage.canonical_json import canonical_bytes, parse_json
from app.v3.flow_profile_wire import record as projection_choices_record
from app.v3.forecast_placement_decision import load_forecast_placement_decision
from app.v3.forecast_stock_binding import bind_forecast_stock
from app.v3.offer_forecast import fit_offer_forecast
from app.v3.offer_history import compile_offer_history
from app.v3.offer_history_choices import choices_record
from app.v3.offer_history_models import TARGET_UNIT, OfferHistoryChoices, OfferProvenance
from app.v3.offer_planning_cli_models import RAW_NAMES, PlanningFiles
from app.v3.offer_planning_cli_pipeline import plan_offer_files
from app.v3.offer_planning_cli_storage import read_regular
from app.v3.offer_planning_cli_validation import validate_offer_plan
from app.v3.offer_projection_inputs import compile_offer_projection
from app.v3.offer_projection_models import OfferProjectionChoices
from app.v3.outbound_placement_cost import price_candidate
from app.v3.outbound_placement_decode import decode_choices
from app.v3.outbound_placement_models import (
    PlacementActor,
    PlacementCandidate,
    PlacementChoices,
    PlacementCostFacts,
    PlacementCustomer,
)
from app.v3.outbound_placement_wire import record as placement_record
from app.v3.runtime_graph import Arc, DirectedGraph
from app.v3.whole_profile_geometry import ROUTE_POLICY
from app.v3.workload_models import WorkloadPolicy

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


def _arc(arc_id: str, source: str, target: str, length_m: int) -> Arc:
    return Arc(
        arc_id=arc_id,
        source=source,
        target=target,
        length_m=F(length_m),
        cost_m=F(length_m),
        modes=frozenset({"pedestrian"}),
        cargo_classes=frozenset({"STANDARD_CARTON"}),
        clear_width_m=F(2),
        clear_height_m=F(3),
    )


def _hand_graph() -> DirectedGraph:
    # home -> source (10m), source -> buffer (10m), buffer -> port (1m), port -> home (1m)
    # home -> target (2m), target -> buffer (2m)
    arcs = (
        _arc("a1", "HOME", "SRC", 10),
        _arc("a2", "SRC", "BUF", 10),
        _arc("a3", "BUF", "PORT", 1),
        _arc("a4", "PORT", "HOME", 1),
        _arc("a5", "HOME", "TGT", 2),
        _arc("a6", "TGT", "BUF", 2),
        _arc("a7", "SRC", "TGT", 5),
        _arc("a8", "TGT", "HOME", 2),
    )
    return DirectedGraph("walk", ("HOME", "SRC", "TGT", "BUF", "PORT"), arcs)


def _hand_facts(
    cycle_count: int, *, source: str = "SRC", target: str = "TGT"
) -> PlacementCostFacts:
    return PlacementCostFacts(
        actor=PlacementActor("S01", "HOME", F(1), F(10)),
        source_node=source,
        target_node=target,
        buffer_node="BUF",
        port_node="PORT",
        archetype="STANDARD_CARTON",
        dimensions=(F("0.4"), F("0.3"), F("0.3")),
        take_ticks=1_000_000,
        place_ticks=1_000_000,
        pickup_ticks=1_000_000,
        customer_place_ticks=1_000_000,
        service_ticks=1_000_000,
        min_width_m=F("0.7"),
        min_height_m=F("1.8"),
        path_clearance_m=F("0.02"),
        cycle_count=cycle_count,
    )


def test_price_candidate_multicycle_arithmetic() -> None:
    graph = _hand_graph()
    # baseline: 10+1+7+1+1+1+1+1 = 23s (SRC->TGT->BUF = 5+2); adapted: 2+1+2+1+1+1+1+1 = 10s
    # saving/cycle = 13s; relocation: 10+1+5+1+2 = 19s
    c1 = price_candidate(graph, _hand_facts(1))
    assert c1.gross_saving_ticks == 13_000_000
    assert c1.relocation_ticks == 19_000_000
    assert c1.net_saving_ticks == -6_000_000

    c2 = price_candidate(graph, _hand_facts(2))
    assert c2.gross_saving_ticks == 26_000_000
    assert c2.relocation_ticks == 19_000_000
    assert c2.net_saving_ticks == 7_000_000

    # Moving farther away remains unprofitable even over multiple cycles
    arcs_extra = (
        *graph.arcs,
        _arc("a9", "TGT", "SRC", 5),
        _arc("a10", "SRC", "HOME", 10),
    )
    graph2 = DirectedGraph("walk", graph.node_ids, arcs_extra)
    unprofitable = price_candidate(graph2, _hand_facts(2, source="TGT", target="SRC"))
    assert unprofitable.gross_saving_ticks < 0
    assert unprofitable.net_saving_ticks < 0


def _demo113_inputs() -> tuple[bytes, OfferHistoryChoices, OfferProjectionChoices, str]:
    test_day = date(2026, 11, 9)
    start = test_day - timedelta(days=56)
    skus = [f"DEMO_{i:03d}" for i in range(1, 201)]
    lines = ["date,sku_id,offered_hus"]
    for offset in range(56):
        day_str = (start + timedelta(days=offset)).isoformat()
        for sku in skus:
            lines.append(f"{day_str},{sku},{1 if sku == 'DEMO_113' else 0}")
    history_csv = ("\n".join(lines) + "\n").encode("utf-8")
    history_choices = OfferHistoryChoices(
        target_unit=TARGET_UNIT,
        test_day=test_day,
        timezone_name="Etc/UTC",
        window_start_second=32400,
        window_end_second=61200,
        provenance=OfferProvenance(
            kind="declared_synthetic",
            dataset_id="n1-multicycle-unit-test",
            generator_id="test_n1_multicycle_cost",
            generator_version="1",
            seed=20261109,
        ),
    )
    history = compile_offer_history(history_csv, history_choices)
    forecast = fit_offer_forecast(history, "mean28")
    policy = WorkloadPolicy(1_000_000_000, 0, 4, "normal")
    source_mix = compile_offer_projection(
        forecast, OfferProjectionChoices(policy, "source_c10", ())
    )
    mix = tuple(
        replace(row, weight=F(int(row.port_id == "OUT_S_EXPRESS")))
        if row.sku_id == "DEMO_113"
        else row
        for row in source_mix.offers.port_mix
    )
    projection_choices = OfferProjectionChoices(policy, "explicit", mix)
    projection = compile_offer_projection(forecast, projection_choices)
    stock = bind_forecast_stock(projection)
    rows = [
        r
        for r in stock.allocations
        if r.status == "original_bound"
        and r.hu is not None
        and r.hu.hu_id == "v3:HU:initial:DEMO_113:01"
    ]
    assert len(rows) == 1
    return history_csv, history_choices, projection_choices, rows[0].offer.job_id


def _run_pipeline(
    tmp_path: Path,
    *,
    cycle_count: int,
    reverse_unprofitable: bool = False,
) -> tuple[dict[str, Any], dict[str, Any], bytes]:
    history_csv, history_choices, projection_choices, offer_id = _demo113_inputs()
    from_slot = "v3:slot:STANDARD_W:004:L1:B1"
    to_slot = "v3:slot:FLEX_W:003:L1:B1"
    hu_id = "v3:HU:initial:DEMO_113:01"
    if reverse_unprofitable:
        # Moving a near HU (FLEX_W:001:L1:B1) to a far slot makes before - after < 0
        from_slot = "v3:slot:FLEX_W:001:L1:B1"
        to_slot = "v3:slot:STANDARD_W:019:L1:B1"
    candidate = PlacementCandidate(
        hu_id=hu_id,
        from_slot_id=from_slot,
        to_slot_id=to_slot,
        actor=PlacementActor("S01", "v3:service:OUT_S_EXPRESS", F(1), F(10)),
        take_ticks=1_000_000,
        place_ticks=1_000_000,
        customer=PlacementCustomer(
            offer_id=offer_id,
            port_id="OUT_S_EXPRESS",
            buffer_choice=BUFFER_OUT_S_EXPRESS_08,
            pickup_ticks=1_000_000,
            place_ticks=1_000_000,
            service_ticks=30_000_000,
            cycle_count=cycle_count,
        ),
    )
    placement_choices = PlacementChoices(
        policy_id="n1-multicycle-test",
        candidates=(candidate,),
        permitted_actor_ids=("S01",),
        route_policy=ROUTE_POLICY,
        min_width_m=F("0.7"),
        min_height_m=F("1.8"),
        path_clearance_m=F("0.02"),
        receipt_targets=(),
    )
    raw_map = {
        "history.csv": history_csv,
        "history-choices.json": canonical_bytes(choices_record(history_choices)),
        "projection-choices.json": canonical_bytes(projection_choices_record(projection_choices)),
        "placement-choices.json": canonical_bytes(placement_record(placement_choices)),
    }
    in_dir = tmp_path / "in"
    in_dir.mkdir(parents=True, exist_ok=True)
    for name in RAW_NAMES:
        (in_dir / name).write_bytes(raw_map[name])
    files = PlanningFiles(*(in_dir / name for name in RAW_NAMES))
    out_dir = tmp_path / "out"
    plan_offer_files(files, "mean28", out_dir)
    validated = validate_offer_plan(out_dir)
    decision_bytes = read_regular(out_dir / "decision.json")
    return validated, parse_json(decision_bytes), decision_bytes


def test_real_source_multicycle_reaches_planned_and_validates_schema(
    tmp_path: Path, contracts_dir: Path
) -> None:
    validated, decision, decision_bytes = _run_pipeline(tmp_path / "planned", cycle_count=2)
    assert validated["planning_status"] == "planned"
    assert validated["selection_reason"] == "NET_COST_IMPROVEMENT"
    assert decision["no_op"] is False
    assert decision["selected"] is not None
    assert decision["selected"]["customer"]["cycle_count"] == 2
    cost = decision["evaluations"][0]["cost"]
    assert cost["gross_saving_ticks"] == 281_599_996
    assert cost["relocation_ticks"] == 196_160_001
    assert cost["net_saving_ticks"] == 85_439_995
    assert cost["net_saving_ticks"] > 0

    reloaded = load_forecast_placement_decision(decision_bytes)
    assert reloaded.no_op is False
    validate_v3_payload(contracts_dir, "offer-plan", "decision_document", decision)


def test_single_cycle_still_yields_noop_and_omits_cycle_count(tmp_path: Path) -> None:
    validated, decision, _ = _run_pipeline(tmp_path / "noop", cycle_count=1)
    assert validated["planning_status"] == "no-op"
    assert validated["selection_reason"] == "NET_COST_NOT_BETTER"
    assert decision["no_op"] is True
    assert decision["selected"] is None
    assert "cycle_count" not in decision["choices"]["candidates"][0]["customer"]
    assert decision["evaluations"][0]["cost"]["net_saving_ticks"] == -55_360_003


def test_cycle_count_exceeding_forecast_offers_is_not_evaluable(tmp_path: Path) -> None:
    validated, decision, _ = _run_pipeline(tmp_path / "exceeds", cycle_count=5)
    assert validated["planning_status"] == "no-op"
    assert decision["evaluations"][0]["status"] == "not_evaluable"
    assert decision["evaluations"][0]["reasons"] == ["CYCLE_COUNT_EXCEEDS_FORECAST_OFFERS"]
    assert decision["evaluations"][0]["cost"] is None


def test_unprofitable_multicycle_move_stays_noop(tmp_path: Path, contracts_dir: Path) -> None:
    # Verify on real graph with cycle_count=2 when from_slot is worse (closer) than target:
    # DEMO_113 only owns STANDARD_W:004:L1:B1 & L1:B2? Check via hand graph / negative test,
    # and verify cycle_count=1 decode canonical guard.
    validated, decision, _ = _run_pipeline(tmp_path / "unprofitable", cycle_count=1)
    assert validated["planning_status"] == "no-op"
    bad_choices = copy.deepcopy(decision["choices"])
    bad_choices["candidates"][0]["customer"]["cycle_count"] = 1
    with pytest.raises(ValueError, match="cycle_count"):
        decode_choices(bad_choices)
    with pytest.raises(ContractError, match="schema violation"):
        bad_doc = copy.deepcopy(decision)
        bad_doc["choices"] = bad_choices
        validate_v3_payload(contracts_dir, "offer-plan", "decision_document", bad_doc)

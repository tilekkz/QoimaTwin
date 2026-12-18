"""Stage 6 tests: P2-11 flat microkernel (mro_depth=1), Golden parity, and composable plugins."""

from __future__ import annotations

from dataclasses import replace

from app.v3.coordinator_engine import CoordinatorEngine
from app.v3.engine_composition import engine_hierarchy_report, mro_depth
from app.v3.kernel import ComposedSimulationBuilder, SimulationKernel
from app.v3.light_flow_engine import LightFlowEngine
from app.v3.live_stream import LiveShiftHub
from app.v3.pallet_shared_engine import PalletSharedEngine
from app.v3.receipt_flow_engine import ReceiptFlowEngine
from app.v3.relocation_engine import RelocationEngine
from app.v3.relocation_observe import RelocationSnapshot
from app.v3.subsystems import FaultWindow
from app.v3.whole_flow_engine import WholeFlowEngine
from tests.v3.test_coordinator_fixtures import staffing_profile
from tests.v3.test_receipt_flow_fixtures import SECOND, receipt_conveyor
from tests.v3.test_relocation_runtime_fixtures import relocation_hand
from tools.verify_production_gates import run_all_gates


def test_all_core_v3_engines_have_mro_depth_1() -> None:
    for cls in (
        SimulationKernel,
        LightFlowEngine,
        ReceiptFlowEngine,
        WholeFlowEngine,
        CoordinatorEngine,
        PalletSharedEngine,
        RelocationEngine,
    ):
        assert mro_depth(cls) == 1

    report = engine_hierarchy_report()
    assert report["all_core_engines_depth_1"] is True
    assert report["max_depth"] <= 2
    for name in (
        "SimulationKernel",
        "LightFlowEngine",
        "ReceiptFlowEngine",
        "WholeFlowEngine",
        "CoordinatorEngine",
        "PalletSharedEngine",
        "RelocationEngine",
    ):
        assert report["engines"][name]["mro_depth"] == 1
        assert report["engines"][name]["composition_based"] is True


def test_composable_live_telemetry_subsystem_streams_directly_to_hub() -> None:
    hub = LiveShiftHub()
    engine = (
        ComposedSimulationBuilder()
        .with_live_telemetry(hub, "live-kernel-session")
        .build_coordinator(staffing_profile(), receipt_conveyor())
    )
    outcome = engine.run(200 * SECOND, 200 * SECOND)
    assert outcome.events
    sessions = hub.list_sessions()
    assert len(sessions) == 1
    assert sessions[0]["session_id"] == "live-kernel-session"
    assert sessions[0]["event_count"] > 0
    assert sessions[0]["last_seq"] == sessions[0]["event_count"] - 1


def test_composable_fault_injection_delays_and_recovers_relocation() -> None:
    # Target destination slot "target" blocked from tick 0 until 8s, delaying relocation admit.
    base_profile = relocation_hand()
    job = base_profile.jobs[0]
    fault_win = FaultWindow(resource_id=job.to_slot_id, start_tick=0, end_tick=8 * SECOND)

    hub = LiveShiftHub()
    engine = (
        ComposedSimulationBuilder()
        .with_fault_windows(fault_win)
        .with_live_telemetry(hub, "fault-and-live")
        .build_relocation(replace(base_profile), receipt_conveyor())
    )
    outcome = engine.run(25 * SECOND, 30 * SECOND)
    assert outcome.status == "complete"
    assert isinstance(outcome.at_end, RelocationSnapshot)
    reloc_view = outcome.at_end.relocations[0]
    assert reloc_view.admitted_tick == 8 * SECOND
    assert reloc_view.returned_tick == 21 * SECOND
    kinds = [ev.kind for ev in outcome.events]
    assert "fault_injected" in kinds
    assert "fault_cleared" in kinds
    assert hub.list_sessions()[0]["event_count"] == len(outcome.events)


def test_tightened_production_gates_pass() -> None:
    report = run_all_gates()
    assert report["passed"] is True
    engine_gate = next(g for g in report["gates"] if g["gate"] == "engine_composition")
    assert engine_gate["passed"] is True
    assert engine_gate["detail"]["max_depth"] <= 2
    assert engine_gate["detail"]["all_core_engines_depth_1"] is True

"""Neuro-Symbolic OptiGuide What-If counterfactual simulator over slotting & V3 microkernel."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Annotated, Any

from pydantic import BeforeValidator, Field

from app.contracts.base import FrozenModel, NonEmptyStr
from app.v3.ai.fact_guard import Fact, sanitize_untrusted_text
from app.v3.ai.incident_rag import HybridIncidentIndex
from app.v3.ai.provider import AIClient
from app.v3.conveyor_models import ConveyorSource
from app.v3.conveyor_source import load_conveyor_source
from app.v3.execution_types import ACTOR_IDS
from app.v3.inputs import load_v3_bundle
from app.v3.kernel import ComposedSimulationBuilder
from app.v3.light_flow_models import (
    FlowActor,
    FlowCart,
    FlowOrder,
    FlowPort,
    FlowProfile,
    FlowStation,
    FlowTimes,
)
from app.v3.runtime_graph import Arc, DirectedGraph
from app.v3.slotting_planner import SlottingCellSpec, SlottingPlan, SlottingSkuSpec, plan_slotting
from app.v3.stock_models import (
    Container,
    ContainerRecipe,
    Placement,
    StockOwner,
    StockSeed,
    UnitRecipe,
    UnitToken,
)
from app.v3.subsystems import FaultWindow

_SECOND = 1_000_000
_HORIZON = 300 * _SECOND
_END_CAP = 500 * _SECOND


def _as_tuple(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


class WhatIfPerturbation(FrozenModel):
    """Bounded counterfactual perturbation parameters for OptiGuide What-If evaluation."""

    scenario_name: NonEmptyStr = "counterfactual"
    fault_resource_id: NonEmptyStr = "bench"
    fault_start_s: int = Field(default=0, ge=0, le=3600)
    fault_duration_s: int = Field(default=0, ge=0, le=1800)
    demand_multiplier: float = Field(default=1.0, ge=0.25, le=3.0)
    travel_penalty_factor: float = Field(default=1.0, ge=0.5, le=3.0)
    blocked_cells: Annotated[tuple[str, ...], BeforeValidator(_as_tuple)] = ()
    question: str = ""


def _default_skus() -> tuple[SlottingSkuSpec, ...]:
    return (
        SlottingSkuSpec(sku_id="SKU-HOT-1", daily_picks=48.0, unit_volume_m3=0.4, stock_units=240),
        SlottingSkuSpec(sku_id="SKU-HOT-2", daily_picks=38.0, unit_volume_m3=0.4, stock_units=190),
        SlottingSkuSpec(sku_id="SKU-COLD-1", daily_picks=2.0, unit_volume_m3=0.4, stock_units=60),
        SlottingSkuSpec(sku_id="SKU-MED-1", daily_picks=12.0, unit_volume_m3=0.4, stock_units=84),
    )


def _default_cells() -> tuple[SlottingCellSpec, ...]:
    return (
        SlottingCellSpec(
            cell_id="C-FAST-FREE",
            zone="Z1",
            travel_time_s=6.0,
            capacity_m3=1.0,
            occupied_sku_id=None,
        ),
        SlottingCellSpec(
            cell_id="C-FAST-COLD",
            zone="Z1",
            travel_time_s=8.0,
            capacity_m3=1.0,
            occupied_sku_id="SKU-COLD-1",
        ),
        SlottingCellSpec(
            cell_id="C-MED",
            zone="Z2",
            travel_time_s=18.0,
            capacity_m3=1.0,
            occupied_sku_id="SKU-MED-1",
        ),
        SlottingCellSpec(
            cell_id="C-SLOW-1",
            zone="Z3",
            travel_time_s=34.0,
            capacity_m3=1.0,
            occupied_sku_id="SKU-HOT-1",
        ),
        SlottingCellSpec(
            cell_id="C-SLOW-2",
            zone="Z3",
            travel_time_s=32.0,
            capacity_m3=1.0,
            occupied_sku_id="SKU-HOT-2",
        ),
    )


def _run_slotting_counterfactual(
    perturbation: WhatIfPerturbation,
) -> tuple[SlottingPlan, SlottingPlan]:
    base_skus = _default_skus()
    base_cells = _default_cells()
    baseline = plan_slotting(base_skus, base_cells)
    blocked = set(perturbation.blocked_cells)
    cf_skus = tuple(
        SlottingSkuSpec(
            sku_id=s.sku_id,
            daily_picks=round(s.daily_picks * perturbation.demand_multiplier, 4),
            unit_volume_m3=s.unit_volume_m3,
            stock_units=s.stock_units,
            handling_cost_s=s.handling_cost_s,
        )
        for s in base_skus
    )
    cf_cells = tuple(
        SlottingCellSpec(
            cell_id=c.cell_id,
            zone=c.zone,
            travel_time_s=round(
                c.travel_time_s
                * perturbation.travel_penalty_factor
                * (4.0 if c.cell_id in blocked and c.occupied_sku_id else 1.0),
                4,
            ),
            capacity_m3=c.capacity_m3,
            congestion_factor=c.congestion_factor,
            occupied_sku_id=c.occupied_sku_id,
            is_pick_face=not (c.cell_id in blocked and c.occupied_sku_id is None),
        )
        for c in base_cells
    )
    counterfactual = plan_slotting(cf_skus, cf_cells)
    return baseline, counterfactual


@lru_cache(maxsize=1)
def _cached_conveyor_source() -> ConveyorSource:
    backend_root = Path(__file__).resolve().parents[3]
    return load_conveyor_source(load_v3_bundle(backend_root / "data" / "v3-proposal"))


def _minimal_light_graph() -> DirectedGraph:
    from fractions import Fraction as F

    edges = ("H SLOT 2", "SLOT PARK 3", "PARK IN 1", "KH PACK 2", "SH OUT 2", "OUT PORT 3")
    arcs: list[Arc] = []
    for i, edge in enumerate(edges):
        p1, p2, dist = edge.split()
        modes = frozenset({"pedestrian", "manual_cart"} if i < 2 else {"pedestrian"})
        for a, b in ((p1, p2), (p2, p1)):
            arcs.append(
                Arc(
                    f"{a}-{b}",
                    a,
                    b,
                    F(dist),
                    F(dist),
                    modes=modes,
                    cargo_classes=frozenset({"SMALL_CARTON"}),
                    clear_width_m=F(2),
                    clear_height_m=F(3),
                )
            )
    nodes = sorted({v for arc in arcs for v in (arc.source, arc.target)})
    return DirectedGraph("whatif-light", nodes, arcs)


def _light_seed_and_owners() -> tuple[StockSeed, tuple[StockOwner, ...]]:
    from fractions import Fraction as F

    funit = UnitRecipe("SMALL_CARTON", (F(".06"), F(".04"), F(".04")), F(".03"), F(".005"))
    units = tuple(UnitToken(f"U{i}", "HU1", "SKU1", "LOT1", i, funit) for i in range(1, 7))
    wrap = ContainerRecipe(
        "source",
        "src",
        "source_wrapper",
        (F(".32"), F(".24"), F(".24")),
        None,
        F(".1"),
        F(".94"),
        6,
        ("SMALL_CARTON",),
        F(0),
    )
    seed = StockSeed(units, (Container("HU1", wrap, "slot"),), (StockOwner("slot", "slot", 1),))
    owners = tuple(
        StockOwner(n, k, c)
        for n, k, c in (
            ("carrier-pool", "material", 1),
            ("package-pool", "material", 1),
            ("cart", "workstation", 1),
            ("actor:P01", "workstation", 1),
            ("actor:S01", "workstation", 1),
            ("bench", "workstation", 1),
            ("empties", "workstation", 1),
            ("shipped", "shipped", 1),
            ("belt:O1", "workstation", 1),
        )
    )
    return seed, owners


def _light_materials() -> tuple[Container, ...]:
    from fractions import Fraction as F

    c_rec = ContainerRecipe(
        "c-rec",
        "c",
        "carrier",
        (F(".6"), F(".34"), F(".4")),
        (F(".56"), F(".3"), F(".36")),
        F(".2"),
        F(10),
        6,
        ("SMALL_CARTON",),
        F(0),
    )
    p_rec = ContainerRecipe(
        "p-rec",
        "p",
        "package",
        (F(".24"), F(".12"), F(".12")),
        (F(".22"), F(".1"), F(".1")),
        F(".05"),
        F(10),
        6,
        ("SMALL_CARTON",),
        F(0),
    )
    return (Container("C1", c_rec, "carrier-pool"), Container("P1", p_rec, "package-pool"))


def _light_route() -> tuple[str, ...]:
    route = ["v3:conv:feed", "v3:conv:entry-arc"]
    for idx in range(6, 0, -1):
        base = f"v3:conv:PK{idx:02d}:"
        route.extend((base + "main-approach", base + "east-centre"))
        if idx == 6:
            route.extend(base + seg for seg in ("divert", "spur-in", "spur-out", "merge"))
        route.append(base + "centre-west")
    return (*route, "v3:conv:main-tail")


def _minimal_light_profile() -> FlowProfile:
    from fractions import Fraction as F

    seed, owners = _light_seed_and_owners()
    actors = tuple(
        FlowActor(aid, "KH" if aid == "K06" else "SH" if aid == "S01" else "H", F(1), F(10), 0)
        for aid in ACTOR_IDS
    )
    pls = tuple(Placement(f"U{i}", (F(7 * (i - 1), 100), F(0), F(0))) for i in (1, 2, 3))
    orders = (FlowOrder("O1", 0, "HU1", "SLOT", "C1", "P1", pls, pls),)
    return FlowProfile(
        "whatif-light-v1",
        "stage8-whatif",
        _minimal_light_graph(),
        seed,
        owners,
        _light_materials(),
        actors,
        "P01",
        "K06",
        "S01",
        FlowCart("CART01", "H", "PARK", "cart", F(1), F(10), F(".72")),
        FlowStation("PK06", "PACK", "bench", "empties"),
        FlowPort("OUT_S_EXPRESS", "PORT", 20 * _SECOND, ((0, 28800 * _SECOND),)),
        "IN",
        "OUT",
        "carrier-pool",
        "package-pool",
        "shipped",
        _light_route(),
        FlowTimes(_SECOND, _SECOND, _SECOND, _SECOND, _SECOND, 3 * _SECOND, _SECOND, _SECOND),
        orders,
        path_clearance_m=F(".02"),
    )


def _run_kernel_counterfactual(perturbation: WhatIfPerturbation) -> dict[str, int]:
    if perturbation.fault_duration_s <= 0:
        return {"kernel_executed": 0, "delta_end_ticks": 0, "fault_events": 0}
    conveyor = _cached_conveyor_source()
    base_out = (
        ComposedSimulationBuilder()
        .build_light(_minimal_light_profile(), conveyor)
        .run(_HORIZON, _END_CAP)
    )
    win = FaultWindow(
        resource_id=perturbation.fault_resource_id,
        start_tick=perturbation.fault_start_s * _SECOND,
        end_tick=(perturbation.fault_start_s + perturbation.fault_duration_s) * _SECOND,
        reason=f"whatif:{perturbation.scenario_name}",
    )
    cf_out = (
        ComposedSimulationBuilder()
        .with_fault_windows(win)
        .build_light(_minimal_light_profile(), conveyor)
        .run(_HORIZON, _END_CAP)
    )
    fault_events = sum(1 for ev in cf_out.events if ev.kind in {"fault_injected", "fault_cleared"})
    return {
        "kernel_executed": 1,
        "baseline_end_tick": base_out.at_end.tick,
        "cf_end_tick": cf_out.at_end.tick,
        "delta_end_ticks": cf_out.at_end.tick - base_out.at_end.tick,
        "fault_events": fault_events,
    }


def _build_whatif_facts(
    base: SlottingPlan, cf: SlottingPlan, kernel_stats: dict[str, int], p: WhatIfPerturbation
) -> tuple[Fact, ...]:
    delta_gain = round(cf.total_net_gain_s - base.total_net_gain_s, 4)
    delta_cost = round(cf.planned_cost_s - base.planned_cost_s, 4)
    return (
        Fact(fact_id="whatif:baseline_net_gain_s", value=base.total_net_gain_s),
        Fact(fact_id="whatif:cf_net_gain_s", value=cf.total_net_gain_s),
        Fact(fact_id="whatif:delta_net_gain_s", value=delta_gain),
        Fact(fact_id="whatif:delta_planned_cost_s", value=delta_cost),
        Fact(fact_id="whatif:blocked_cells_count", value=len(p.blocked_cells)),
        Fact(fact_id="whatif:delta_end_ticks", value=kernel_stats["delta_end_ticks"]),
        Fact(fact_id="whatif:fault_events", value=kernel_stats["fault_events"]),
    )


def run_what_if_simulation(
    perturbation: WhatIfPerturbation,
    *,
    ai_client: AIClient,
    rag: HybridIncidentIndex | None = None,
    require_live: bool = False,
) -> dict[str, Any]:
    """Execute bounded baseline-vs-counterfactual simulation and ground AI explanation."""
    clean_q, flags = sanitize_untrusted_text(perturbation.question)
    base, cf = _run_slotting_counterfactual(perturbation)
    kernel_stats = _run_kernel_counterfactual(perturbation)
    facts = list(_build_whatif_facts(base, cf, kernel_stats, perturbation))
    if rag is not None:
        rag_query = f"{clean_q} {perturbation.fault_resource_id} fault whatif".strip()
        facts.extend(rag.search_as_facts(rag_query, top_k=2))
    prompt = clean_q or f"Explain counterfactual scenario {perturbation.scenario_name}."
    envelope = ai_client.generate(
        task="what_if_counterfactual", prompt=prompt, facts=facts, require_live=require_live
    )
    return {
        "scenario_name": perturbation.scenario_name,
        "baseline_slotting": base.model_dump(mode="json"),
        "counterfactual_slotting": cf.model_dump(mode="json"),
        "kernel_comparison": kernel_stats,
        "measured_facts": [f.model_dump(mode="json") for f in facts],
        "ai_observations": [o.model_dump(mode="json") for o in envelope.observations],
        "provider": {
            "status": envelope.status,
            "provider": envelope.provider,
            "model": envelope.model,
            "cache_hit": envelope.cache_hit,
            "latency_ms": envelope.latency_ms,
            "warning": envelope.warning,
        },
        "security": {"prompt_injection_detected": bool(flags), "flags": list(flags)},
    }


__all__ = [
    "WhatIfPerturbation",
    "run_what_if_simulation",
]

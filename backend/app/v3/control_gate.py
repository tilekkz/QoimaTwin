"""Automated accuracy and slotting ControlGate before Control Mode activation."""

from __future__ import annotations

import asyncio
from functools import lru_cache

from fastapi import APIRouter, FastAPI

from app.contracts.base import FrozenModel, NonEmptyStr
from app.v3.demand_ml import (
    DemandGenerationConfig,
    RollingEvaluationReport,
    evaluate_rolling_wape,
    generate_realistic_demand,
)
from app.v3.slotting_planner import (
    SlottingCellSpec,
    SlottingPlan,
    SlottingSkuSpec,
    plan_slotting,
)


class ControlGateThresholds(FrozenModel):
    """Fail-closed accuracy thresholds required before Control Mode unlock."""

    min_beats_baseline_horizons: int = 7
    max_overall_wape: float = 0.52
    min_surrogate_spearman: float = 0.80
    min_net_slotting_gain_s: float = 1.0


class ControlGateCheck(FrozenModel):
    """Single gate predicate evaluation."""

    name: NonEmptyStr
    passed: bool
    actual: float | int | bool
    threshold: float | int | bool
    detail: NonEmptyStr


class ControlGateStatus(FrozenModel):
    """Full ControlGate status combining ML rolling WAPE and slotting checks."""

    passed: bool
    checks: tuple[ControlGateCheck, ...]
    ml_report: RollingEvaluationReport
    slotting_plan: SlottingPlan


def _build_gate_checks(
    ml_report: RollingEvaluationReport,
    slotting_plan: SlottingPlan,
    cfg: ControlGateThresholds,
) -> tuple[ControlGateCheck, ...]:
    beaten_count = sum(1 for item in ml_report.horizons if item.model_wape < item.baseline_wape)
    return (
        ControlGateCheck(
            name="ml_beats_baseline_horizons",
            passed=beaten_count >= cfg.min_beats_baseline_horizons,
            actual=beaten_count,
            threshold=cfg.min_beats_baseline_horizons,
            detail=(
                f"HGB Poisson outperformed seasonal baseline on "
                f"{beaten_count}/{len(ml_report.horizons)} horizons"
            ),
        ),
        ControlGateCheck(
            name="ml_overall_wape_bound",
            passed=ml_report.overall_model_wape <= cfg.max_overall_wape,
            actual=ml_report.overall_model_wape,
            threshold=cfg.max_overall_wape,
            detail=(
                f"Overall rolling WAPE={ml_report.overall_model_wape:.4f} "
                f"(baseline={ml_report.overall_baseline_wape:.4f})"
            ),
        ),
        ControlGateCheck(
            name="slotting_surrogate_spearman",
            passed=slotting_plan.surrogate_spearman >= cfg.min_surrogate_spearman,
            actual=slotting_plan.surrogate_spearman,
            threshold=cfg.min_surrogate_spearman,
            detail=f"Surrogate vs detailed rank Spearman={slotting_plan.surrogate_spearman:.4f}",
        ),
        ControlGateCheck(
            name="slotting_actionable_plan",
            passed=(
                slotting_plan.status == "planned"
                and slotting_plan.total_net_gain_s >= cfg.min_net_slotting_gain_s
            ),
            actual=slotting_plan.total_net_gain_s,
            threshold=cfg.min_net_slotting_gain_s,
            detail=(
                f"Slotting status={slotting_plan.status}, "
                f"net_gain_s={slotting_plan.total_net_gain_s:.2f}"
            ),
        ),
    )


def evaluate_control_gate(
    ml_report: RollingEvaluationReport,
    slotting_plan: SlottingPlan,
    thresholds: ControlGateThresholds | None = None,
) -> ControlGateStatus:
    """Evaluate ControlGate fail-closed predicates over ML and slotting outputs."""
    checks = _build_gate_checks(ml_report, slotting_plan, thresholds or ControlGateThresholds())
    return ControlGateStatus(
        passed=all(check.passed for check in checks),
        checks=checks,
        ml_report=ml_report,
        slotting_plan=slotting_plan,
    )


def _default_slotting_benchmark() -> SlottingPlan:
    skus = (
        SlottingSkuSpec(sku_id="SKU-HOT-1", daily_picks=48.0, unit_volume_m3=0.4, stock_units=240),
        SlottingSkuSpec(sku_id="SKU-HOT-2", daily_picks=38.0, unit_volume_m3=0.4, stock_units=190),
        SlottingSkuSpec(sku_id="SKU-COLD-1", daily_picks=2.0, unit_volume_m3=0.4, stock_units=60),
        SlottingSkuSpec(sku_id="SKU-MED-1", daily_picks=12.0, unit_volume_m3=0.4, stock_units=84),
    )
    cells = (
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
    return plan_slotting(skus, cells)


@lru_cache(maxsize=1)
def _cached_default_gate() -> ControlGateStatus:
    dataset = generate_realistic_demand(DemandGenerationConfig(n_skus=24, n_days=70, seed=42))
    ml_report = evaluate_rolling_wape(dataset, seed=42, n_bootstrap=200)
    slotting_plan = _default_slotting_benchmark()
    return evaluate_control_gate(ml_report, slotting_plan)


def run_default_control_gate_benchmark(*, refresh: bool = False) -> ControlGateStatus:
    """Compute or return cached ControlGate status over standard benchmarks."""
    if refresh:
        _cached_default_gate.cache_clear()
    return _cached_default_gate()


def attach_control_gate_routes(app: FastAPI) -> None:
    """Register /api/v3/control/gate status endpoint."""
    router = APIRouter(prefix="/api/v3/control", tags=["v3-control"])

    @router.get("/gate")
    async def get_control_gate(refresh: bool = False) -> dict[str, object]:
        status = await asyncio.to_thread(run_default_control_gate_benchmark, refresh=refresh)
        return status.model_dump(mode="json")

    app.include_router(router)


__all__ = [
    "ControlGateCheck",
    "ControlGateStatus",
    "ControlGateThresholds",
    "attach_control_gate_routes",
    "evaluate_control_gate",
    "run_default_control_gate_benchmark",
]

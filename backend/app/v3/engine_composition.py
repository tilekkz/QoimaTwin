"""P2-11: Composition protocol for V3 simulation engines and hierarchy inspection."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Protocol

if TYPE_CHECKING:
    from app.v3.coordinator_engine import CoordinatorEngine
    from app.v3.coordinator_models import CoordinatorSnapshot
    from app.v3.light_flow_state import HumanState, HumanStep
    from app.v3.stock_models import StockDelta


class CoordinatorExtension(Protocol):
    """Composable extension hooks attached to CoordinatorEngine instead of subclassing."""

    def on_initial_calendar(self, engine: CoordinatorEngine) -> None: ...

    def on_calendar_event(self, engine: CoordinatorEngine, kind: str, key: str) -> bool: ...

    def on_before_finish_due(self, engine: CoordinatorEngine) -> None: ...

    def on_dispatch_external(self, engine: CoordinatorEngine) -> None: ...

    def is_place_free(self, engine: CoordinatorEngine, owner_id: str) -> bool: ...

    def on_human_effect(self, engine: CoordinatorEngine, order_id: str, kind: str) -> bool: ...

    def on_zero_step_done(
        self, engine: CoordinatorEngine, worker: HumanState, step: HumanStep
    ) -> bool: ...

    def on_task_finished(self, engine: CoordinatorEngine, worker: HumanState) -> bool: ...

    def on_emit(
        self,
        engine: CoordinatorEngine,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> bool: ...

    def is_complete(self, engine: CoordinatorEngine) -> bool: ...

    def on_settled_observation(self, engine: CoordinatorEngine) -> bool: ...

    def on_observe(
        self, engine: CoordinatorEngine, base: CoordinatorSnapshot
    ) -> CoordinatorSnapshot: ...

    def on_check(self, engine: CoordinatorEngine) -> bool: ...


def mro_depth(cls: type[object]) -> int:
    """Return inheritance chain depth excluding built-in object."""
    return len(cls.__mro__) - 1


def engine_hierarchy_report() -> dict[str, Any]:
    """Inspect MRO depth of V3 engines after P2-11 composition refactor."""
    from app.v3.belt_engine import BeltEngine
    from app.v3.coordinator_engine import CoordinatorEngine
    from app.v3.execution import ManualEngine
    from app.v3.kernel.simulation_kernel import SimulationKernel
    from app.v3.light_flow_belt import FlowBelt
    from app.v3.light_flow_engine import LightFlowEngine
    from app.v3.pallet_cycle_engine import PalletCycleEngine
    from app.v3.pallet_shared_engine import PalletSharedEngine
    from app.v3.receipt_flow_engine import ReceiptFlowEngine
    from app.v3.relocation_engine import RelocationEngine
    from app.v3.whole_flow_engine import WholeFlowEngine

    core_composed: tuple[type[object], ...] = (
        SimulationKernel,
        LightFlowEngine,
        ReceiptFlowEngine,
        WholeFlowEngine,
        CoordinatorEngine,
        PalletSharedEngine,
        RelocationEngine,
    )
    classes: tuple[tuple[type[object], bool], ...] = (
        *((cls, True) for cls in core_composed),
        (BeltEngine, False),
        (FlowBelt, False),
        (ManualEngine, False),
        (PalletCycleEngine, False),
    )
    entries: dict[str, dict[str, Any]] = {
        cls.__name__: {
            "mro_depth": mro_depth(cls),
            "bases": [base.__name__ for base in cls.__bases__],
            "composition_based": is_composed,
        }
        for cls, is_composed in classes
    }
    depths = [mro_depth(cls) for cls, _ in classes]
    all_core_depth_1 = all(mro_depth(cls) == 1 for cls in core_composed)
    return {
        "max_depth": max(depths),
        "all_core_engines_depth_1": all_core_depth_1,
        "relocation_engine_depth": mro_depth(RelocationEngine),
        "engines": entries,
    }


__all__ = [
    "CoordinatorExtension",
    "engine_hierarchy_report",
    "mro_depth",
]

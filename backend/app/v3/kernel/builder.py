"""Fluent builder for composing arbitrary V3 simulation engines with plugins."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING

from app.v3.kernel.protocols import BaseSubsystem

if TYPE_CHECKING:
    from app.v3.conveyor_models import ConveyorSource
    from app.v3.coordinator_engine import CoordinatorEngine
    from app.v3.coordinator_models import CoordinatorProfile
    from app.v3.light_flow_engine import LightFlowEngine
    from app.v3.light_flow_models import FlowProfile, FlowSnapshot
    from app.v3.live_stream import LiveShiftHub
    from app.v3.receipt_flow_engine import ReceiptFlowEngine
    from app.v3.receipt_flow_models import ReceiptFlowProfile
    from app.v3.relocation_engine import RelocationEngine
    from app.v3.relocation_models import RelocationProfile
    from app.v3.subsystems.fault_injection import FaultWindow
    from app.v3.whole_flow_engine import WholeFlowEngine
    from app.v3.whole_flow_models import WholeFlowProfile


class ComposedSimulationBuilder:
    """Compose any V3 engine with extra subsystems (live SSE, faults, custom hooks)."""

    def __init__(
        self,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
    ) -> None:
        self._on_tick_settled = on_tick_settled
        self._subsystems: list[BaseSubsystem] = []

    def with_subsystem(self, subsystem: BaseSubsystem) -> ComposedSimulationBuilder:
        self._subsystems.append(subsystem)
        return self

    def with_live_telemetry(self, hub: LiveShiftHub, session_id: str) -> ComposedSimulationBuilder:
        from app.v3.subsystems.live_telemetry import LiveStreamSubsystem

        return self.with_subsystem(LiveStreamSubsystem(hub, session_id))

    def with_fault_windows(self, *windows: FaultWindow) -> ComposedSimulationBuilder:
        from app.v3.subsystems.fault_injection import FaultInjectionSubsystem

        return self.with_subsystem(FaultInjectionSubsystem(*windows))

    @property
    def subsystems(self) -> tuple[BaseSubsystem, ...]:
        return tuple(self._subsystems)

    def build_light(self, profile: FlowProfile, conveyor: ConveyorSource) -> LightFlowEngine:
        from app.v3.light_flow_engine import LightFlowEngine

        return LightFlowEngine(
            profile,
            conveyor,
            on_tick_settled=self._on_tick_settled,
            extra_subsystems=self.subsystems,
        )

    def build_receipt(
        self, profile: ReceiptFlowProfile, conveyor: ConveyorSource
    ) -> ReceiptFlowEngine:
        from app.v3.receipt_flow_engine import ReceiptFlowEngine

        return ReceiptFlowEngine(
            profile,
            conveyor,
            on_tick_settled=self._on_tick_settled,
            extra_subsystems=self.subsystems,
        )

    def build_whole(self, profile: WholeFlowProfile, conveyor: ConveyorSource) -> WholeFlowEngine:
        from app.v3.whole_flow_engine import WholeFlowEngine

        return WholeFlowEngine(
            profile,
            conveyor,
            on_tick_settled=self._on_tick_settled,
            extra_subsystems=self.subsystems,
        )

    def build_coordinator(
        self, profile: CoordinatorProfile, conveyor: ConveyorSource
    ) -> CoordinatorEngine:
        from app.v3.coordinator_engine import CoordinatorEngine

        return CoordinatorEngine(
            profile,
            conveyor,
            on_tick_settled=self._on_tick_settled,
            extra_subsystems=self.subsystems,
        )

    def build_relocation(
        self, profile: RelocationProfile, conveyor: ConveyorSource
    ) -> RelocationEngine:
        from app.v3.relocation_engine import RelocationEngine

        return RelocationEngine(
            profile,
            conveyor,
            on_tick_settled=self._on_tick_settled,
            extra_subsystems=self.subsystems,
        )


__all__ = ["ComposedSimulationBuilder"]

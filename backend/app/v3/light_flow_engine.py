"""Flat LightFlowEngine facade (`mro_depth=1`) backed by SimulationKernel."""

from __future__ import annotations

from collections.abc import Callable, Sequence

from app.v3.belt_models import BeltEvent
from app.v3.belt_state import RunningCarrier
from app.v3.conveyor_models import ConveyorSource
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.kernel.simulation_kernel import SimulationKernel
from app.v3.light_flow_belt import FlowBelt
from app.v3.light_flow_models import (
    FlowEvent,
    FlowOperation,
    FlowOutcome,
    FlowProfile,
    FlowSnapshot,
)
from app.v3.light_flow_state import CartState, HumanState, OrderState
from app.v3.light_flow_validate import validate
from app.v3.stock_ledger import StockLedger


class LightFlowEngine:
    """Single-clock unit-flow engine delegating physical execution to SimulationKernel."""

    def __init__(
        self,
        profile: FlowProfile,
        conveyor: ConveyorSource,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
        extra_subsystems: Sequence[BaseSubsystem] = (),
    ) -> None:
        self.kernel = SimulationKernel(
            profile,
            conveyor,
            validate(profile, conveyor),
            on_tick_settled=on_tick_settled,
            subsystems=extra_subsystems,
        )

    @property
    def profile(self) -> FlowProfile:
        return self.kernel.profile

    @property
    def ledger(self) -> StockLedger:
        return self.kernel.ledger

    @property
    def workers(self) -> dict[str, HumanState]:
        return self.kernel.workers

    @property
    def orders(self) -> dict[str, OrderState]:
        return self.kernel.orders

    @property
    def belt(self) -> FlowBelt:
        return self.kernel.belt

    @property
    def events(self) -> list[FlowEvent]:
        return self.kernel.events

    @property
    def pending(self) -> list[tuple[int, str, str]]:
        return self.kernel.pending

    @property
    def leases(self) -> dict[str, str]:
        return self.kernel.leases

    @property
    def tick(self) -> int:
        return self.kernel.tick

    @property
    def horizon(self) -> int:
        return self.kernel.horizon

    @property
    def end_cap(self) -> int:
        return self.kernel.end_cap

    @property
    def carts(self) -> dict[str, CartState]:
        return self.kernel.carts

    @property
    def checkpoints(self) -> list[FlowSnapshot]:
        return self.kernel.checkpoints

    @property
    def on_tick_settled(self) -> Callable[[FlowSnapshot, int], None] | None:
        return self.kernel.on_tick_settled

    @property
    def used(self) -> bool:
        return self.kernel.used

    @property
    def cart_node(self) -> str | None:
        return self.kernel.cart_node

    @cart_node.setter
    def cart_node(self, value: str | None) -> None:
        self.kernel.cart_node = value

    @property
    def cart_operation(self) -> FlowOperation | None:
        return self.kernel.cart_operation

    @cart_operation.setter
    def cart_operation(self, value: FlowOperation | None) -> None:
        self.kernel.cart_operation = value

    def run(self, horizon_tick: int, end_tick: int) -> FlowOutcome:
        return self.kernel.run(horizon_tick, end_tick)

    def station_ready(self, state: RunningCarrier, stage: str) -> bool:
        return self.kernel.station_ready(state, stage)

    def station_started(self, state: RunningCarrier, stage: str) -> None:
        self.kernel.station_started(state, stage)

    def station_finished(self, state: RunningCarrier, stage: str) -> None:
        self.kernel.station_finished(state, stage)

    def output_ready(self, state: RunningCarrier) -> None:
        self.kernel.output_ready(state)

    def belt_event(self, event: BeltEvent) -> None:
        self.kernel.belt_event(event)

    def _check(self) -> None:
        self.kernel.check()

    def _observe(self, tick: int) -> FlowSnapshot:
        return self.kernel.observe(tick)

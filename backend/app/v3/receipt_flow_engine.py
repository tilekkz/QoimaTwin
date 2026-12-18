"""Flat ReceiptFlowEngine (`mro_depth=1`) composed on SimulationKernel + ReceiptSubsystem."""

from __future__ import annotations

from collections.abc import Callable, Sequence

from app.v3.conveyor_models import ConveyorSource
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.kernel.simulation_kernel import SimulationKernel
from app.v3.light_flow_belt import FlowBelt
from app.v3.light_flow_models import FlowEvent, FlowProfile, FlowSnapshot
from app.v3.light_flow_state import CartState, HumanState, OrderState
from app.v3.receipt_flow_models import (
    ReceiptFlowOutcome,
    ReceiptFlowProfile,
    ReceiptFlowSnapshot,
    ReceiptPlace,
    ReceiptPort,
)
from app.v3.receipt_flow_state import ReceiptState
from app.v3.receipt_flow_validate import validate_receipt_flow
from app.v3.stock_ledger import StockLedger
from app.v3.stock_models import StockDelta, StockOwner
from app.v3.subsystems.receipt import ReceiptSubsystem, native_receipt_snapshot


def native_snapshot(value: FlowSnapshot) -> ReceiptFlowSnapshot:
    return native_receipt_snapshot(value)


class ReceiptFlowEngine:
    """Single-clock receipt + unit-flow engine composed on SimulationKernel."""

    def __init__(
        self,
        profile: ReceiptFlowProfile,
        conveyor: ConveyorSource,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
        extra_subsystems: Sequence[BaseSubsystem] = (),
    ) -> None:
        ledger = validate_receipt_flow(profile, conveyor)
        self.receipt_subsystem = ReceiptSubsystem(profile)
        self.kernel = SimulationKernel(
            profile.flow,
            conveyor,
            ledger,
            on_tick_settled=on_tick_settled,
            subsystems=(self.receipt_subsystem, *extra_subsystems),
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
    def used(self) -> bool:
        return self.kernel.used

    @property
    def receipt_profile(self) -> ReceiptFlowProfile:
        return self.receipt_subsystem.receipt_profile

    @property
    def receipts(self) -> dict[str, ReceiptState]:
        return self.receipt_subsystem.receipts

    @property
    def receipt_ports(self) -> dict[str, ReceiptPort]:
        return self.receipt_subsystem.receipt_ports

    @property
    def receipt_places(self) -> dict[str, ReceiptPlace]:
        return self.receipt_subsystem.receipt_places

    @property
    def future_hus(self) -> dict[str, ReceiptState]:
        return self.receipt_subsystem.future_hus

    @property
    def owner_specs(self) -> dict[str, StockOwner]:
        return self.receipt_subsystem.owner_specs

    @property
    def pick_claims(self) -> dict[str, str]:
        return self.receipt_subsystem.pick_claims

    @property
    def receipt_wakes(self) -> set[tuple[int, str]]:
        return self.receipt_subsystem.receipt_wakes

    def run(self, horizon_tick: int, end_tick: int) -> ReceiptFlowOutcome:
        result = self.kernel.run(horizon_tick, end_tick)
        return ReceiptFlowOutcome(
            result.status,
            result.events,
            native_receipt_snapshot(result.at_horizon),
            native_receipt_snapshot(result.at_end),
            tuple(native_receipt_snapshot(s) for s in result.checkpoints),
        )

    def _emit(
        self,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> None:
        self.kernel.emit(kind, order_id, worker=worker, delta=delta)

    def _place_free(self, owner_id: str) -> bool:
        return self.kernel.place_free(owner_id)

    def _worker_eligible(self, worker: HumanState, role: str) -> bool:
        return self.kernel.worker_eligible(worker, role)

    def _check(self) -> None:
        self.kernel.check()

    def _observe(self, tick: int) -> ReceiptFlowSnapshot:
        return native_receipt_snapshot(self.kernel.observe(tick))

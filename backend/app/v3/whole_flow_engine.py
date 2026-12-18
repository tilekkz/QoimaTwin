"""Flat WholeFlowEngine (`mro_depth=1`) composed on SimulationKernel."""

from __future__ import annotations

from collections.abc import Callable, Sequence

from app.v3.conveyor_models import ConveyorSource
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.kernel.simulation_kernel import SimulationKernel
from app.v3.light_flow_belt import FlowBelt
from app.v3.light_flow_models import FlowEvent, FlowProfile, FlowSnapshot
from app.v3.light_flow_state import CartState, HumanState, OrderState
from app.v3.receipt_flow_models import ReceiptFlowProfile, ReceiptPlace, ReceiptPort
from app.v3.receipt_flow_state import ReceiptState
from app.v3.stock_ledger import StockLedger
from app.v3.stock_models import StockDelta, StockOwner
from app.v3.subsystems.receipt import ReceiptSubsystem
from app.v3.subsystems.whole_hu import WholeHUSubsystem, native_whole_snapshot
from app.v3.whole_flow_models import (
    WholeFlowOutcome,
    WholeFlowProfile,
    WholeFlowSnapshot,
    WholeHUPort,
)
from app.v3.whole_flow_state import WholeState
from app.v3.whole_flow_validate import validate_whole_flow


def whole_snapshot(snapshot: FlowSnapshot) -> WholeFlowSnapshot:
    return native_whole_snapshot(snapshot)


class WholeFlowEngine:
    """Single-clock receipt + whole-HU outbound engine composed on SimulationKernel."""

    def __init__(
        self,
        profile: WholeFlowProfile,
        conveyor: ConveyorSource,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
        extra_subsystems: Sequence[BaseSubsystem] = (),
    ) -> None:
        ledger = validate_whole_flow(profile, conveyor)
        self.receipt_subsystem = ReceiptSubsystem(profile.receipts)
        self.whole_subsystem = WholeHUSubsystem(profile, self.receipt_subsystem)
        self.kernel = SimulationKernel(
            profile.receipts.flow,
            conveyor,
            ledger,
            on_tick_settled=on_tick_settled,
            subsystems=(self.receipt_subsystem, self.whole_subsystem, *extra_subsystems),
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

    @tick.setter
    def tick(self, value: int) -> None:
        self.kernel.tick = value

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
    def whole_profile(self) -> WholeFlowProfile:
        return self.whole_subsystem.whole_profile

    @property
    def whole_orders(self) -> dict[str, WholeState]:
        return self.whole_subsystem.whole_orders

    @property
    def whole_ports(self) -> dict[str, WholeHUPort]:
        return self.whole_subsystem.whole_ports

    @property
    def whole_places(self) -> dict[str, ReceiptPlace]:
        return self.whole_subsystem.whole_places

    @property
    def whole_sources(self) -> dict[str, str]:
        return self.whole_subsystem.whole_sources

    @property
    def whole_wakes(self) -> set[tuple[int, str]]:
        return self.whole_subsystem.whole_wakes

    @property
    def parcel_ready(self) -> dict[str, int]:
        return self.whole_subsystem.parcel_ready

    def run(self, horizon_tick: int, end_tick: int) -> WholeFlowOutcome:
        if type(horizon_tick) is not int or any(
            o.spec.arrival_tick >= horizon_tick for o in self.whole_orders.values()
        ):
            raise ValueError("Every whole outbound arrival must be an integer within [0,H)")
        result = self.kernel.run(horizon_tick, end_tick)
        return WholeFlowOutcome(
            result.status,
            result.events,
            native_whole_snapshot(result.at_horizon),
            native_whole_snapshot(result.at_end),
            tuple(native_whole_snapshot(s) for s in result.checkpoints),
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

    def _has_owner_capacity(self, owner_id: str) -> bool:
        return self.kernel.has_owner_capacity(owner_id)

    def _parcel_reservations(self, owner_id: str) -> int:
        return self.kernel.parcel_reservations(owner_id)

    def _check_shipped_capacity(self) -> None:
        self.whole_subsystem.check_shipped_capacity(self.kernel)

    def _flow_for_order(self, order_id: str) -> FlowProfile:
        return self.kernel.flow_for_order(order_id)

    def _dispatch_shipment(self) -> None:
        self.whole_subsystem.on_dispatch_shipment(self.kernel)

    def _check(self) -> None:
        self.kernel.check()

    def _observe(self, tick: int) -> WholeFlowSnapshot:
        return native_whole_snapshot(self.kernel.observe(tick))

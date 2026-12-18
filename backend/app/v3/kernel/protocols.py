"""P2-11 Microkernel protocols and base subsystem contract for flat V3 simulation."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.v3.belt_state import RunningCarrier
    from app.v3.light_flow_models import FlowCart, FlowOrder, FlowProfile, FlowSnapshot
    from app.v3.light_flow_state import HumanState, HumanStep, OrderState
    from app.v3.simulation_kernel_types import KernelProtocol
    from app.v3.stock_models import StockDelta


class BaseSubsystem:
    """Flat base class (`mro_depth=1`) defining explicit microkernel lifecycle hooks.

    Subsystems only override the hooks they implement. At kernel initialization,
    the microkernel checks `type(sub).<hook> is not BaseSubsystem.<hook>` so
    unused hooks incur zero dispatch overhead on the simulation hot path.
    """

    # --- Lookup / strategy hooks (outer-to-inner; first non-None wins) ---

    def cart_specs(self, kernel: KernelProtocol) -> tuple[FlowCart, ...] | None:
        return None

    def flow_for_order(self, kernel: KernelProtocol, order_id: str) -> FlowProfile | None:
        return None

    def cart_resource(self, kernel: KernelProtocol, cart_id: str) -> str | None:
        return None

    def port_resource_id(self, kernel: KernelProtocol, order_id: str | None) -> str | None:
        return None

    def has_owner_capacity(self, kernel: KernelProtocol, owner_id: str) -> bool | None:
        return None

    def is_worker_eligible(
        self, kernel: KernelProtocol, worker: HumanState, role: str
    ) -> bool | None:
        return None

    def may_stop(self, kernel: KernelProtocol) -> bool | None:
        return None

    def station_ready(
        self, kernel: KernelProtocol, state: RunningCarrier, stage: str
    ) -> bool | None:
        return None

    def parcel_reservations(self, kernel: KernelProtocol, owner_id: str) -> int | None:
        return None

    # --- Broadcast lifecycle hooks ---

    def on_initial_calendar(self, kernel: KernelProtocol) -> None:
        return None

    def on_before_finish_due(self, kernel: KernelProtocol) -> None:
        return None

    def on_dispatch_round_before(self, kernel: KernelProtocol) -> None:
        return None

    def on_dispatch_external(self, kernel: KernelProtocol) -> None:
        return None

    def on_order_admitting(self, kernel: KernelProtocol, order: OrderState) -> None:
        return None

    def on_human_step_done(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep
    ) -> None:
        return None

    def on_assign_parcel_after(self, kernel: KernelProtocol, order_id: str) -> None:
        return None

    def on_tick_settled(
        self, kernel: KernelProtocol, snapshot: FlowSnapshot, last_seq: int
    ) -> None:
        return None

    # --- First-match / override hooks (outer-to-inner; first truthy/non-None handles) ---

    def on_finish_due(self, kernel: KernelProtocol) -> bool:
        return False

    def on_calendar_event(self, kernel: KernelProtocol, kind: str, key: str) -> bool:
        return False

    def on_dispatch_orders(self, kernel: KernelProtocol) -> bool:
        return False

    def on_dispatch_shipment(self, kernel: KernelProtocol) -> bool:
        return False

    def on_human_effect(self, kernel: KernelProtocol, order_id: str, kind: str) -> bool:
        return False

    def on_zero_step_done(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep
    ) -> bool:
        return False

    def on_task_finished(self, kernel: KernelProtocol, worker: HumanState) -> bool:
        return False

    def on_pick_stock(self, kernel: KernelProtocol, order: FlowOrder) -> StockDelta | None:
        return None

    def on_relocate_material(
        self, kernel: KernelProtocol, transaction_id: str, container: str, owner: str
    ) -> StockDelta | None:
        return None

    def on_emit(
        self,
        kernel: KernelProtocol,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> bool:
        return False

    def on_station_started(self, kernel: KernelProtocol, state: RunningCarrier, stage: str) -> bool:
        return False

    def on_station_finished(
        self, kernel: KernelProtocol, state: RunningCarrier, stage: str
    ) -> bool:
        return False

    def on_settled_observation(self, kernel: KernelProtocol) -> bool:
        return False

    def on_check(self, kernel: KernelProtocol) -> bool:
        return False

    # --- Predicate hooks (all active handlers must agree) ---

    def is_place_free(self, kernel: KernelProtocol, owner_id: str) -> bool:
        return True

    def is_order_ready(self, kernel: KernelProtocol, order: OrderState) -> bool:
        return True

    def step_gate_override(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep
    ) -> bool | None:
        return None

    def on_step_gate_after(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep, allowed: bool
    ) -> bool:
        return allowed

    def is_complete(self, kernel: KernelProtocol) -> bool:
        return True

    # --- Pipeline snapshot & extension ownership hooks ---

    def on_observe(self, kernel: KernelProtocol, snapshot: FlowSnapshot, tick: int) -> FlowSnapshot:
        return snapshot

    def additional_whole_ownership(
        self, kernel: KernelProtocol
    ) -> tuple[dict[str, str], frozenset[str]]:
        return {}, frozenset()


__all__ = ["BaseSubsystem"]

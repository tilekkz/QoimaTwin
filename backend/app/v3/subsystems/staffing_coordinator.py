"""Staffing coordinator subsystem (`mro_depth=1`) composed onto SimulationKernel."""

from __future__ import annotations

import heapq
from typing import TYPE_CHECKING

from app.v3 import coordinator_observe as observe
from app.v3 import coordinator_packing as packing
from app.v3 import coordinator_roles as roles
from app.v3 import coordinator_units_runtime as unit_runtime
from app.v3 import coordinator_units_shipping as unit_shipping
from app.v3.belt_state import RunningCarrier
from app.v3.coordinator_events import unit_event
from app.v3.coordinator_invariants import check_roles
from app.v3.coordinator_models import CoordinatorSnapshot
from app.v3.coordinator_packing_invariants import check_packing
from app.v3.coordinator_units_invariants import check_units
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.light_flow_models import FlowCart, FlowProfile, FlowSnapshot
from app.v3.light_flow_state import HumanState, HumanStep, OrderState
from app.v3.stock_models import StockDelta
from app.v3.subsystems.whole_hu import WholeHUSubsystem, native_whole_snapshot

if TYPE_CHECKING:
    from app.v3.coordinator_engine import CoordinatorEngine
    from app.v3.simulation_kernel_types import KernelProtocol


class StaffingCoordinatorSubsystem(BaseSubsystem):
    """Composable staffing, role transitions, packing stations, and unit-resources layer."""

    def __init__(self, owner: CoordinatorEngine, whole: WholeHUSubsystem) -> None:
        self._owner = owner
        self._whole = whole

    def flow_for_order(self, kernel: KernelProtocol, order_id: str) -> FlowProfile | None:
        if self._owner.coordinator.unit_resources is not None:
            return self._owner.unit_profiles[order_id]
        return None

    def cart_specs(self, kernel: KernelProtocol) -> tuple[FlowCart, ...] | None:
        resources = self._owner.coordinator.unit_resources
        if resources is None:
            return None
        return tuple(c.cart for c in resources.carts)

    def cart_resource(self, kernel: KernelProtocol, cart_id: str) -> str | None:
        return "cart:" + cart_id if self._owner.coordinator.unit_resources is not None else None

    def parcel_reservations(self, kernel: KernelProtocol, owner_id: str) -> int | None:
        if self._owner.coordinator.unit_resources is None:
            return None
        return unit_shipping.parcel_reservations(self._owner, owner_id)

    def on_assign_parcel_after(self, kernel: KernelProtocol, order_id: str) -> None:
        o = self._owner
        if order_id in o.unit_states:
            worker = kernel.workers[kernel.flow_for_order(order_id).shipper_id]
            if worker.order_id == order_id and worker.task == "shipper":
                o.unit_states[order_id].shipper_steps = tuple(worker.steps)

    def on_dispatch_orders(self, kernel: KernelProtocol) -> bool:
        o = self._owner
        if o.coordinator.unit_resources is None:
            return False
        if kernel.tick >= kernel.horizon:
            return True
        waiting = sorted(
            (order for order in kernel.orders.values() if order.status == "waiting"),
            key=lambda order: (order.spec.arrival_tick, order.spec.order_id),
        )
        for order in waiting:
            profile = kernel.flow_for_order(order.spec.order_id)
            worker = kernel.workers[profile.picker_id]
            key = kernel.cart_resource(profile.cart.cart_id)
            if (
                not kernel.worker_eligible(worker, "pick")
                or key in kernel.leases
                or not o._order_ready(order)
            ):
                continue
            if (
                worker.node != worker.spec.home
                or kernel.carts[profile.cart.cart_id].node != profile.cart.home
            ):
                raise RuntimeError("UNIT_ADMISSION_REQUIRES_ACTUAL_RETURNED_ACTOR_AND_CART")
            o._order_admitting(order)
            order.status, order.admitted_tick = "picking", kernel.tick
            kernel.leases[key] = order.spec.order_id
            kernel.assign(
                worker, order, "picker", list(o.unit_states[order.spec.order_id].picker_steps)
            )
            kernel.emit("order_admitted", order.spec.order_id)
        return True

    def on_initial_calendar(self, kernel: KernelProtocol) -> None:
        o = self._owner
        if o.coordinator.unit_resources is not None:
            for port in o.coordinator.unit_resources.ports:
                for start, _ in port.port.windows:
                    if start:
                        heapq.heappush(kernel.pending, (start, "wake", port.port.port_id))
        heapq.heappush(kernel.pending, (kernel.horizon, "checkpoint", ""))
        for window in o.coordinator.registry.unavailability:
            for tick in (window.start_tick, window.end_tick):
                heapq.heappush(kernel.pending, (tick, "availability", window.actor_id))
        for state in o.role_states.values():
            for tick, kind in (
                (state.intent.request_tick, "role_request"),
                (state.intent.return_tick, "role_return"),
                (state.intent.restore_by_tick, "role_deadline"),
            ):
                heapq.heappush(kernel.pending, (tick, kind, state.intent.intent_id))

    def on_finish_due(self, kernel: KernelProtocol) -> bool:
        o = self._owner
        o.role_totals = observe.projected_exposure(o, kernel.tick)
        o.exposure_tick = kernel.tick
        due = []
        while kernel.pending and kernel.pending[0][0] == kernel.tick:
            due.append(heapq.heappop(kernel.pending))
        for _, kind, key in due:
            if kind == "human":
                kernel.calendar_event(kind, key)
        kernel.belt.finish_due(kernel.tick)
        for _, kind, key in due:
            if kind != "human":
                kernel.calendar_event(kind, key)
        return True

    def on_calendar_event(self, kernel: KernelProtocol, kind: str, key: str) -> bool:
        o = self._owner
        if kind == "availability":
            if not observe.available(o, key, kernel.tick) and not roles.clean(
                o, kernel.workers[key]
            ):
                o._violation(key, "PRIMARY_BREAK_NOT_CLEAN")
            o._staff_event("availability_changed", actor=key)
            return True
        if kind == "role_request":
            state = o.role_states[key]
            state.status = "quiescing"
            o._staff_event("role_requested", state)
            return True
        if kind == "role_deadline":
            state = o.role_states[key]
            if state.status not in {"restored", "rejected"}:
                o._violation(state.intent.actor_id, "RESTORATION_DEADLINE_MISSED", key)
                if state.status == "quiescing":
                    roles.reject(o, state, "ROLE_WINDOW_TOO_SHORT")
            return True
        return kind == "role_return"

    def on_dispatch_round_before(self, kernel: KernelProtocol) -> None:
        roles.dispatch(self._owner)

    def is_worker_eligible(
        self, kernel: KernelProtocol, worker: HumanState, role: str
    ) -> bool | None:
        o = self._owner
        actor = worker.spec.actor_id
        state = observe.assignment(o, actor)
        if state is not None and state.status != "active":
            return False
        return (
            observe.available(o, actor, kernel.tick)
            and roles.clean(o, worker)
            and observe.effective_role(o, actor) == role
            and role in o.capabilities[actor].eligible_roles
        )

    def on_human_effect(self, kernel: KernelProtocol, order_id: str, kind: str) -> bool:
        return order_id in self._owner.role_states

    def on_human_step_done(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep
    ) -> None:
        o = self._owner
        unit_runtime.completed(o, worker, step.kind)
        if o.coordinator.unit_resources is not None and step.kind == "shipping_service":
            unit_shipping.release(o, str(worker.order_id))

    def on_step_gate_after(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep, allowed: bool
    ) -> bool:
        o = self._owner
        if allowed and o.coordinator.unit_resources is not None and step.kind == "shipping_service":
            unit_shipping.reserve(o, str(worker.order_id))
        return allowed

    def on_zero_step_done(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep
    ) -> bool:
        unit_runtime.completed(self._owner, worker, step.kind)
        return True

    def on_task_finished(self, kernel: KernelProtocol, worker: HumanState) -> bool:
        o = self._owner
        if worker.order_id in o.role_states:
            roles.finished(o, worker)
            return True
        if worker.order_id in o.packing_states and worker.task in {
            "packer_approach",
            "packer_return",
        }:
            packing.task_finished(o, worker)
            return True
        return bool(unit_runtime.finish_picker(o, worker) or unit_runtime.finish_shipper(o, worker))

    def on_emit(
        self,
        kernel: KernelProtocol,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> bool:
        o = self._owner
        if order_id in o.role_states:
            o._staff_event(kind, o.role_states[order_id], worker=worker)
            return True
        if order_id in o.unit_contexts:
            unit_event(o, kind, order_id, worker=worker, delta=delta)
            return True
        return False

    def on_order_admitting(self, kernel: KernelProtocol, order: OrderState) -> None:
        o = self._owner
        packing.bind_order(o, order)
        unit_runtime.admit(o, order)

    def station_ready(
        self, kernel: KernelProtocol, state: RunningCarrier, stage: str
    ) -> bool | None:
        return packing.ready(self._owner, state, stage)

    def on_station_started(self, kernel: KernelProtocol, state: RunningCarrier, stage: str) -> bool:
        packing.started(self._owner, state, stage)
        return True

    def on_station_finished(
        self, kernel: KernelProtocol, state: RunningCarrier, stage: str
    ) -> bool:
        packing.finished(self._owner, state, stage)
        return True

    def is_complete(self, kernel: KernelProtocol) -> bool:
        return self._owner._roles_done()

    def may_stop(self, kernel: KernelProtocol) -> bool | None:
        return kernel.tick >= kernel.horizon

    def on_settled_observation(self, kernel: KernelProtocol) -> bool:
        o = self._owner
        if o.business_tick is None and observe.business_complete(o):
            o.business_tick = kernel.tick
        idle = observe.resources_idle(o)
        if idle and not o.was_idle:
            o.resource_tick = kernel.tick
        elif not idle:
            o.resource_tick = None
        o.was_idle = idle
        kernel.settled_observation_base()
        return True

    def on_observe(
        self, kernel: KernelProtocol, snapshot: FlowSnapshot, tick: int
    ) -> CoordinatorSnapshot:
        return observe.snapshot(self._owner, native_whole_snapshot(snapshot), tick)

    def on_check(self, kernel: KernelProtocol) -> bool:
        o = self._owner
        self._whole.on_check(kernel)
        check_roles(o)
        check_packing(o)
        check_units(o)
        if o.coordinator.unit_resources is not None:
            unit_shipping.check_shipping(o)
        return True


__all__ = ["StaffingCoordinatorSubsystem"]

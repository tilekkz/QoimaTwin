"""P2-11 Microkernel: microsecond calendar, stock ledger, belt, and compiled hooks."""

from __future__ import annotations

import heapq
from collections.abc import Callable, Sequence
from dataclasses import replace

from app.v3.belt_models import BeltEvent, BeltJob
from app.v3.belt_state import RunningCarrier
from app.v3.conveyor_models import ConveyorPayload, ConveyorSource
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.light_flow_belt import FlowBelt
from app.v3.light_flow_models import (
    FlowCart,
    FlowCartView,
    FlowEvent,
    FlowOperation,
    FlowOrder,
    FlowOrderView,
    FlowOutcome,
    FlowProfile,
    FlowSnapshot,
)
from app.v3.light_flow_plan import picker_plan, shipper_plan, travel
from app.v3.light_flow_state import CartState, HumanState, HumanStep, OrderState
from app.v3.stock_ledger import StockLedger
from app.v3.stock_models import StockDelta


def _active(subsystems: tuple[BaseSubsystem, ...], hook_name: str) -> tuple[BaseSubsystem, ...]:
    base_impl = getattr(BaseSubsystem, hook_name)
    return tuple(sub for sub in subsystems if getattr(type(sub), hook_name) is not base_impl)


class SimulationKernel:
    """Flat (`mro_depth=1`) discrete-event microkernel shared by all V3 engines."""

    def __init__(
        self,
        profile: FlowProfile,
        conveyor: ConveyorSource,
        ledger: StockLedger,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
        subsystems: Sequence[BaseSubsystem] = (),
    ) -> None:
        ordered = tuple(subsystems)
        rev = tuple(reversed(ordered))
        self.subsystems = ordered
        self._bind_hook_tables(ordered, rev)
        self._init_kernel_runtime(profile, conveyor, ledger, on_tick_settled)

    def _bind_hook_tables(
        self, ordered: tuple[BaseSubsystem, ...], rev: tuple[BaseSubsystem, ...]
    ) -> None:
        # Pre-compiled active hook tables avoid empty calls in the microsecond loop.
        self._cart_specs_h = _active(rev, "cart_specs")
        self._flow_for_order_h = _active(rev, "flow_for_order")
        self._cart_resource_h = _active(rev, "cart_resource")
        self._port_resource_h = _active(rev, "port_resource_id")
        self._has_owner_cap_h = _active(rev, "has_owner_capacity")
        self._worker_eligible_h = _active(rev, "is_worker_eligible")
        self._may_stop_h = _active(rev, "may_stop")
        self._station_ready_h = _active(rev, "station_ready")
        self._parcel_res_h = _active(rev, "parcel_reservations")
        self._init_cal_h = _active(ordered, "on_initial_calendar")
        self._before_due_h = _active(rev, "on_before_finish_due")
        self._finish_due_h = _active(rev, "on_finish_due")
        self._cal_event_h = _active(rev, "on_calendar_event")
        self._dispatch_before_h = _active(rev, "on_dispatch_round_before")
        self._dispatch_ext_h = _active(ordered, "on_dispatch_external")
        self._dispatch_orders_h = _active(rev, "on_dispatch_orders")
        self._dispatch_ship_h = _active(rev, "on_dispatch_shipment")
        self._order_ready_h = _active(rev, "is_order_ready")
        self._order_admitting_h = _active(ordered, "on_order_admitting")
        self._assign_parcel_after_h = _active(ordered, "on_assign_parcel_after")
        self._step_gate_ovr_h = _active(rev, "step_gate_override")
        self._step_gate_after_h = _active(ordered, "on_step_gate_after")
        self._human_effect_h = _active(rev, "on_human_effect")
        self._human_step_done_h = _active(ordered, "on_human_step_done")
        self._zero_step_done_h = _active(rev, "on_zero_step_done")
        self._task_finished_h = _active(rev, "on_task_finished")
        self._pick_stock_h = _active(rev, "on_pick_stock")
        self._relocate_mat_h = _active(rev, "on_relocate_material")
        self._emit_h = _active(rev, "on_emit")
        self._station_started_h = _active(rev, "on_station_started")
        self._station_finished_h = _active(rev, "on_station_finished")
        self._place_free_h = _active(rev, "is_place_free")
        self._complete_h = _active(ordered, "is_complete")
        self._settled_obs_h = _active(rev, "on_settled_observation")
        self._tick_settled_h = _active(ordered, "on_tick_settled")
        self._check_h = _active(rev, "on_check")
        self._observe_h = _active(ordered, "on_observe")
        self._add_ownership_h = _active(rev, "additional_whole_ownership")

    def _init_kernel_runtime(
        self,
        profile: FlowProfile,
        conveyor: ConveyorSource,
        ledger: StockLedger,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None,
    ) -> None:
        self.profile = profile
        self.ledger = ledger
        self.workers = {a.actor_id: HumanState(a, a.home) for a in profile.actors}
        self.orders = {
            o.order_id: OrderState(o) for o in sorted(profile.orders, key=lambda o: o.order_id)
        }
        self.belt = FlowBelt(conveyor, self, profile.times.clear)
        self.events: list[FlowEvent] = []
        self.pending: list[tuple[int, str, str]] = []
        self.leases: dict[str, str] = {}
        self.tick, self.horizon, self.end_cap = 0, 0, 0
        self.carts = {c.cart_id: CartState(c, c.home) for c in self._cart_specs()}
        self.checkpoints: list[FlowSnapshot] = []
        self.on_tick_settled = on_tick_settled
        self.used = False
        self._dispatch_round_override: Callable[[], None] | None = None

    def _cart_specs(self) -> tuple[FlowCart, ...]:
        for sub in self._cart_specs_h:
            res = sub.cart_specs(self)
            if res is not None:
                return res
        return (self.profile.cart,)

    def flow_for_order(self, order_id: str) -> FlowProfile:
        for sub in self._flow_for_order_h:
            res = sub.flow_for_order(self, order_id)
            if res is not None:
                return res
        return self.profile

    def cart_resource(self, cart_id: str) -> str:
        for sub in self._cart_resource_h:
            res = sub.cart_resource(self, cart_id)
            if res is not None:
                return res
        return "cart"

    def _cart_view(self, cart_id: str) -> FlowCartView:
        cart = self.carts[cart_id]
        return FlowCartView(
            cart_id, cart.node, cart.operation, self.leases.get(self.cart_resource(cart_id))
        )

    @property
    def cart_node(self) -> str | None:
        return self.carts[self.profile.cart.cart_id].node

    @cart_node.setter
    def cart_node(self, value: str | None) -> None:
        self.carts[self.profile.cart.cart_id].node = value

    @property
    def cart_operation(self) -> FlowOperation | None:
        return self.carts[self.profile.cart.cart_id].operation

    @cart_operation.setter
    def cart_operation(self, value: FlowOperation | None) -> None:
        self.carts[self.profile.cart.cart_id].operation = value

    def run(self, horizon_tick: int, end_tick: int) -> FlowOutcome:
        if self.used or type(horizon_tick) is not int or type(end_tick) is not int:
            raise ValueError("Single-use engine with integer clocks required")
        if not 0 < horizon_tick <= end_tick or any(
            o.spec.arrival_tick >= horizon_tick for o in self.orders.values()
        ):
            raise ValueError("Require positive H<=end and every offered arrival<H")
        self.used, self.horizon, self.end_cap = True, horizon_tick, end_tick
        self._initial_calendar()
        at_horizon: FlowSnapshot | None = None
        while self.pending or self.belt.pending:
            next_tick = min(
                self.pending[0][0] if self.pending else end_tick + 1,
                self.belt.pending[0][0] if self.belt.pending else end_tick + 1,
            )
            if at_horizon is None and horizon_tick < next_tick:
                at_horizon = self.observe(horizon_tick)
            if next_tick > end_tick:
                break
            self.tick = self.belt.tick = next_tick
            self._settle()
            self._settled_observation()
            if next_tick == horizon_tick:
                at_horizon = self.observe(horizon_tick)
            if self._complete() and self._may_stop():
                break
        complete = self._complete()
        at_end = self.observe(self.tick if complete else end_tick)
        if not self.checkpoints or self.checkpoints[-1].tick != at_end.tick:
            self.checkpoints.append(at_end)
        return FlowOutcome(
            "complete" if complete else "partial",
            tuple(self.events),
            at_horizon or self.observe(horizon_tick),
            at_end,
            tuple(self.checkpoints),
        )

    def _initial_calendar(self) -> None:
        for tick in range(0, self.end_cap + 1, 30_000_000):
            heapq.heappush(self.pending, (tick, "checkpoint", ""))
        for order in self.orders.values():
            heapq.heappush(self.pending, (order.spec.arrival_tick, "arrival", order.spec.order_id))
        for actor in self.workers.values():
            if actor.spec.available_tick:
                heapq.heappush(
                    self.pending, (actor.spec.available_tick, "wake", actor.spec.actor_id)
                )
        for start, _ in self.profile.port.windows:
            if start:
                heapq.heappush(self.pending, (start, "wake", "port"))
        for sub in self._init_cal_h:
            sub.on_initial_calendar(self)

    def settled_observation_base(self) -> None:
        if self.tick % 30_000_000 and self.on_tick_settled is None and not self._tick_settled_h:
            return
        value = self.observe(self.tick)
        if self.tick % 30_000_000 == 0:
            self.checkpoints.append(value)
        if self.on_tick_settled is not None:
            self.on_tick_settled(value, value.last_seq)
        for sub in self._tick_settled_h:
            sub.on_tick_settled(self, value, value.last_seq)

    def _settled_observation(self) -> None:
        for sub in self._settled_obs_h:
            if sub.on_settled_observation(self):
                return
        self.settled_observation_base()

    def _settle(self) -> None:
        self._finish_due()
        for _ in range(100):
            previous = len(self.events), len(self.pending), len(self.belt.pending)
            if self._dispatch_round_override is not None:
                self._dispatch_round_override()
            else:
                self._dispatch_round_core()
            if previous == (len(self.events), len(self.pending), len(self.belt.pending)):
                break
        else:
            raise RuntimeError("Zero-time dispatch failed to settle")
        self.check()

    def finish_due_base(self) -> None:
        while self.pending and self.pending[0][0] == self.tick:
            _, kind, key = heapq.heappop(self.pending)
            self.calendar_event(kind, key)
        self.belt.finish_due(self.tick)

    def _finish_due(self) -> None:
        for sub in self._before_due_h:
            sub.on_before_finish_due(self)
        for sub in self._finish_due_h:
            if sub.on_finish_due(self):
                return
        self.finish_due_base()

    def calendar_event_base(self, kind: str, key: str) -> None:
        if kind == "human":
            self._human_done(self.workers[key])
        elif kind == "arrival":
            self.orders[key].status = "waiting"
            self.emit("order_arrived", key)

    def calendar_event(self, kind: str, key: str) -> None:
        for sub in self._cal_event_h:
            if sub.on_calendar_event(self, kind, key):
                return
        self.calendar_event_base(kind, key)

    def _dispatch_round_core(self) -> None:
        for sub in self._dispatch_before_h:
            sub.on_dispatch_round_before(self)
        for sub in self._dispatch_ext_h:
            sub.on_dispatch_external(self)
        for sub in self._dispatch_orders_h:
            if sub.on_dispatch_orders(self):
                break
        else:
            self.dispatch_orders_base()
        for sub in self._dispatch_ship_h:
            if sub.on_dispatch_shipment(self):
                break
        else:
            self.dispatch_shipment_base()
        for worker in sorted(self.workers.values(), key=lambda w: w.spec.actor_id):
            self._start_step(worker)
        self.belt.dispatch(self.tick)

    def worker_eligible(self, worker: HumanState, role: str) -> bool:
        for sub in self._worker_eligible_h:
            res = sub.is_worker_eligible(self, worker, role)
            if res is not None:
                return res
        return worker.spec.available_tick <= self.tick

    def _may_stop(self) -> bool:
        for sub in self._may_stop_h:
            res = sub.may_stop(self)
            if res is not None:
                return res
        return True

    def place_free(self, owner_id: str) -> bool:
        for sub in self._place_free_h:
            if not sub.is_place_free(self, owner_id):
                return False
        return not any(c.owner_id == owner_id for c in self.ledger.snapshot().containers)

    def order_ready(self, order: OrderState) -> bool:
        return all(sub.is_order_ready(self, order) for sub in self._order_ready_h)

    def order_admitting(self, order: OrderState) -> None:
        for sub in self._order_admitting_h:
            sub.on_order_admitting(self, order)

    def dispatch_orders_base(self) -> None:
        worker = self.workers[self.profile.picker_id]
        if (
            self.tick >= self.horizon
            or worker.order_id is not None
            or not self.worker_eligible(worker, "pick")
        ):
            return
        if "cart" in self.leases:
            return
        waiting = sorted(
            (o for o in self.orders.values() if o.status == "waiting"),
            key=lambda o: (o.spec.arrival_tick, o.spec.order_id),
        )
        if waiting and self.order_ready(waiting[0]):
            order = waiting[0]
            self.order_admitting(order)
            order.status, order.admitted_tick = "picking", self.tick
            self.leases["cart"] = order.spec.order_id
            self.assign(worker, order, "picker", picker_plan(self.profile, worker.spec, order.spec))
            self.emit("order_admitted", order.spec.order_id)

    def dispatch_shipment_base(self) -> None:
        worker = self.workers[self.profile.shipper_id]
        if worker.order_id is not None or not self.worker_eligible(worker, "ship"):
            return
        waiting = sorted(o for o in self.belt.at_output if self.orders[o].status == "output")
        if waiting:
            order = self.orders[waiting[0]]
            order.status = "collecting"
            self.assign(
                worker, order, "shipper", shipper_plan(self.profile, worker.spec, order.spec)
            )

    def assign(
        self, worker: HumanState, order: OrderState, task: str, steps: list[HumanStep]
    ) -> None:
        worker.order_id, worker.task, worker.steps = order.spec.order_id, task, steps
        worker.waiting_since = self.tick
        self.emit("actor_assigned", order.spec.order_id, worker=worker)

    def notify_parcel_assigned(self, order_id: str) -> None:
        for sub in self._assign_parcel_after_h:
            sub.on_assign_parcel_after(self, order_id)

    def _start_step(self, worker: HumanState) -> None:
        if (
            worker.operation is not None
            or not worker.steps
            or self.tick < worker.spec.available_tick
        ):
            return
        step = worker.steps[0]
        if step.duration == 0:
            if worker.node != step.target:
                raise RuntimeError("Zero-duration spatial jump")
            worker.steps.pop(0)
            self._zero_step_done(worker, step)
            self._task_finished(worker)
            self._start_step(worker)
            return
        if not self._step_gate(worker, step):
            return
        self.start_operation(worker, step)
        heapq.heappush(self.pending, (self.tick + step.duration, "human", worker.spec.actor_id))

    def _zero_step_done(self, worker: HumanState, step: HumanStep) -> None:
        for sub in self._zero_step_done_h:
            if sub.on_zero_step_done(self, worker, step):
                return

    def start_operation(self, worker: HumanState, step: HumanStep) -> None:
        if worker.node is None or worker.order_id is None:
            raise RuntimeError("Human operation has no current location/order")
        if step.route is not None and step.route.node_ids[0] != worker.node:
            raise RuntimeError("Human route teleports between anchors")
        if step.route is None and step.target != worker.node:
            raise RuntimeError("Service operation changes spatial anchor")
        worker.stop_waiting(self.tick)
        worker.operation = FlowOperation(
            step.kind,
            worker.order_id,
            self.tick,
            self.tick + step.duration,
            worker.node,
            step.target,
            step.route,
            step.carrying_id,
            step.cart_id,
        )
        if step.cart_id is not None:
            cart = self.carts[step.cart_id]
            if worker.node != cart.node:
                raise RuntimeError("Paid cart operation starts away from the physical cart")
            cart.operation = worker.operation
            if step.route is not None:
                cart.node = None
        if step.route is not None:
            worker.node = None
        self.emit("operation_started", worker.order_id, worker=worker)

    def step_gate_base(self, worker: HumanState, step: HumanStep) -> bool:
        assert worker.order_id is not None
        if step.kind == "deposit":
            return self.belt.reserve_intake(
                self.belt_job(worker.order_id, self.tick + step.duration)
            )
        if step.kind == "shipping_service":
            profile = self.flow_for_order(worker.order_id)
            fits = any(
                start <= self.tick < end and self.tick + step.duration <= end
                for start, end in profile.port.windows
            )
            if (
                not fits
                or self.port_resource_id(worker.order_id) in self.leases
                or not self.has_owner_capacity(profile.shipped_owner)
            ):
                return False
            self.leases[self.port_resource_id(worker.order_id)] = worker.order_id
        return True

    def _step_gate(self, worker: HumanState, step: HumanStep) -> bool:
        allowed: bool | None = None
        for sub in self._step_gate_ovr_h:
            res = sub.step_gate_override(self, worker, step)
            if res is not None:
                allowed = res
                break
        if allowed is None:
            allowed = self.step_gate_base(worker, step)
        for sub in self._step_gate_after_h:
            allowed = sub.on_step_gate_after(self, worker, step, allowed)
        return allowed

    def port_resource_id(self, order_id: str | None = None) -> str:
        for sub in self._port_resource_h:
            res = sub.port_resource_id(self, order_id)
            if res is not None:
                return res
        return "port"

    def _human_done(self, worker: HumanState) -> None:
        self.finish_operation(worker)
        step = worker.steps.pop(0)
        assert worker.order_id is not None
        self._human_effect(worker.order_id, step.kind)
        for sub in self._human_step_done_h:
            sub.on_human_step_done(self, worker, step)
        worker.waiting_since = self.tick
        self._task_finished(worker)

    def finish_operation(self, worker: HumanState) -> None:
        operation = worker.operation
        if operation is None or operation.planned_end_tick != self.tick:
            raise RuntimeError("Mismatched paid human completion")
        self.emit("operation_completed", operation.order_id, worker=worker)
        worker.closed_paid += self.tick - operation.start_tick
        worker.node, worker.operation = operation.target_node, None
        if operation.cart_id is not None:
            cart = self.carts[operation.cart_id]
            cart.node, cart.operation = operation.target_node, None

    def finish_task_base(self, worker: HumanState) -> None:
        if worker.steps:
            return
        if worker.task == "packer_approach":
            worker.task = "station"
            return
        if worker.task == "picker":
            profile = self.flow_for_order(str(worker.order_id))
            del self.leases[self.cart_resource(profile.cart.cart_id)]
        worker.stop_waiting(self.tick)
        worker.order_id, worker.task = None, "idle"

    def _task_finished(self, worker: HumanState) -> None:
        for sub in self._task_finished_h:
            if sub.on_task_finished(self, worker):
                return
        self.finish_task_base(worker)

    def human_effect_base(self, order_id: str, kind: str) -> None:
        order, p = self.orders[order_id].spec, self.flow_for_order(order_id)
        if kind in {"attach", "source_attach"}:
            self.relocate(
                "carrier_attached" if kind == "attach" else "carrier_reattached",
                order_id,
                order.carrier_id,
                p.cart.owner_id,
            )
        elif kind == "pick":
            delta = self._pick_stock(order)
            self.emit("picked", order_id, delta=delta)
        elif kind in {"detach", "source_detach"}:
            self.relocate(
                "carrier_detached" if kind == "detach" else "source_carrier_detached",
                order_id,
                order.carrier_id,
                "actor:" + p.picker_id,
            )
        elif kind == "deposit":
            self.relocate("intake_handoff", order_id, order.carrier_id, "belt:" + order_id)
            self.orders[order_id].status = "belt"
            self.belt.admit(self.belt_job(order_id, self.tick), self.tick)
        elif kind == "pickup_package":
            self.relocate("output_collected", order_id, order.package_id, "actor:" + p.shipper_id)
            self.belt.collect(order_id)
        elif kind == "shipping_service":
            delta = self.ledger.ship(
                order_id + ":ship", self.ledger.revision, order.package_id, p.shipped_owner
            )
            self.orders[order_id].status, self.orders[order_id].shipped_tick = "shipped", self.tick
            del self.leases[self.port_resource_id(order_id)]
            self.emit("shipped", order_id, delta=delta)

    def _human_effect(self, order_id: str, kind: str) -> None:
        for sub in self._human_effect_h:
            if sub.on_human_effect(self, order_id, kind):
                return
        self.human_effect_base(order_id, kind)

    def _pick_stock(self, order: FlowOrder) -> StockDelta:
        for sub in self._pick_stock_h:
            res = sub.on_pick_stock(self, order)
            if res is not None:
                return res
        return self.ledger.pick(
            order.order_id + ":pick",
            self.ledger.revision,
            order.source_hu,
            order.carrier_id,
            order.carrier_placements,
        )

    def station_ready(self, state: RunningCarrier, stage: str) -> bool:
        for sub in self._station_ready_h:
            res = sub.station_ready(self, state, stage)
            if res is not None:
                return res
        worker, order = self.workers[self.profile.packer_id], self.orders[state.job.job_id]
        if worker.order_id is None and self.worker_eligible(worker, "pack"):
            step = travel(
                self.profile,
                worker.spec,
                worker.spec.home,
                self.profile.station.node,
                "travel_empty",
            )
            self.assign(worker, order, "packer_approach", [step])
        if worker.order_id != order.spec.order_id or worker.operation is not None or worker.steps:
            return False
        if stage == "clear":
            return self.belt.reserve_replacement(
                state, self.payload(order.spec.package_id, order.spec.order_id, "sealed_parcel")
            )
        return self.has_owner_capacity(self.profile.station.empty_owner)

    def station_started(self, state: RunningCarrier, stage: str) -> None:
        for sub in self._station_started_h:
            if sub.on_station_started(self, state, stage):
                return
        worker, order = self.workers[self.profile.packer_id], self.orders[state.job.job_id]
        if stage == "pack":
            self.relocate(
                "package_prepared",
                order.spec.order_id,
                order.spec.package_id,
                self.profile.station.bench_owner,
            )
        duration = self.profile.times.pack if stage == "pack" else self.profile.times.clear
        self.start_operation(worker, HumanStep(stage, self.profile.station.node, duration))
        order.status = "packing"

    def station_finished(self, state: RunningCarrier, stage: str) -> None:
        for sub in self._station_finished_h:
            if sub.on_station_finished(self, state, stage):
                return
        worker, order = self.workers[self.profile.packer_id], self.orders[state.job.job_id].spec
        self.finish_operation(worker)
        worker.waiting_since = self.tick
        if stage == "pack":
            delta = self.ledger.pack(
                order.order_id + ":pack",
                self.ledger.revision,
                order.carrier_id,
                order.package_id,
                order.package_placements,
                order_id=order.order_id,
            )
            self.emit("packed", order.order_id, delta=delta)
            state.job = replace(
                state.job, payload=self.payload(order.carrier_id, order.order_id, "order_tote")
            )
            self.belt._emit(state, "contents_changed")
        else:
            self.relocate(
                "empty_carrier_cleared",
                order.order_id,
                order.carrier_id,
                self.profile.station.empty_owner,
            )
            self.relocate(
                "parcel_loaded", order.order_id, order.package_id, "belt:" + order.order_id
            )
            self.belt.replace_payload(
                state, self.payload(order.package_id, order.order_id, "sealed_parcel")
            )
            step = travel(
                self.profile, worker.spec, self.profile.station.node, worker.spec.home, "return"
            )
            self.assign(worker, self.orders[order.order_id], "packer_return", [step])
            self.orders[order.order_id].status = "belt_return"

    def output_ready(self, state: RunningCarrier) -> None:
        self.orders[state.job.job_id].status = "output"
        self.emit("output_ready", state.job.job_id)

    def belt_event(self, event: BeltEvent) -> None:
        self.events.append(
            FlowEvent(
                len(self.events), self.tick, "belt:" + event.kind, event.job_id, belt_event=event
            )
        )

    def belt_job(self, order_id: str, arrival: int) -> BeltJob:
        order = self.orders[order_id].spec
        profile = self.flow_for_order(order_id)
        return BeltJob(
            order_id,
            order.carrier_id,
            self.payload(order.carrier_id, order_id, "order_tote"),
            arrival,
            profile.belt_route,
            profile.station.station_id,
            profile.times.pack,
        )

    def payload(self, identity: str, order_id: str, kind: str) -> ConveyorPayload:
        view = self.ledger.contents(identity)
        return ConveyorPayload(
            identity,
            kind,
            view.container.recipe.outer,
            view.gross_mass_kg,
            "upright_xyz",
            order_id,
            view.container.recipe.provenance,
        )

    def relocate(self, kind: str, order_id: str, container: str, owner: str) -> None:
        delta = self.relocate_material(order_id + ":" + kind, container, owner)
        self.emit(kind, order_id, delta=delta)

    def relocate_material(self, transaction_id: str, container: str, owner: str) -> StockDelta:
        for sub in self._relocate_mat_h:
            res = sub.on_relocate_material(self, transaction_id, container, owner)
            if res is not None:
                return res
        return self.ledger.relocate(transaction_id, self.ledger.revision, container, owner)

    def emit(
        self,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> None:
        for sub in self._emit_h:
            if sub.on_emit(self, kind, order_id, worker=worker, delta=delta):
                return
        self.events.append(
            FlowEvent(
                len(self.events),
                self.tick,
                kind,
                order_id,
                worker.spec.actor_id if worker else None,
                worker.operation if worker else None,
                delta,
            )
        )

    def has_owner_capacity(self, owner_id: str) -> bool:
        for sub in self._has_owner_cap_h:
            res = sub.has_owner_capacity(self, owner_id)
            if res is not None:
                return res
        capacity = next(o.capacity for o in self.profile.owners if o.owner_id == owner_id)
        return sum(c.owner_id == owner_id for c in self.ledger.snapshot().containers) < capacity

    def parcel_reservations(self, owner_id: str) -> int:
        for sub in self._parcel_res_h:
            res = sub.parcel_reservations(self, owner_id)
            if res is not None:
                return res
        key = self.leases.get(self.port_resource_id())
        return int(owner_id == self.profile.shipped_owner and key in self.orders)

    def additional_whole_ownership(self) -> tuple[dict[str, str], frozenset[str]]:
        owners: dict[str, str] = {}
        claims: set[str] = set()
        for sub in self._add_ownership_h:
            extra_owners, extra_claims = sub.additional_whole_ownership(self)
            if owners.keys() & extra_owners.keys() or claims & extra_claims:
                raise RuntimeError("Additional whole ownership overlaps existing physical work")
            owners.update(extra_owners)
            claims |= extra_claims
        return owners, frozenset(claims)

    def _complete(self) -> bool:
        base_ok = (
            all(o.status == "shipped" for o in self.orders.values())
            and all(w.order_id is None for w in self.workers.values())
            and not self.leases
            and all(s.complete for s in self.belt.states)
        )
        return base_ok and all(sub.is_complete(self) for sub in self._complete_h)

    def check_base_world(self) -> None:
        self.ledger.check_invariants()
        self.belt._observe(self.tick)
        for worker in self.workers.values():
            if worker.operation is not None and worker.operation.planned_end_tick <= self.tick:
                raise RuntimeError("Unsettled human completion")
        for state in self.belt.states:
            if not state.complete:
                view = self.ledger.contents(state.job.payload.payload_id)
                if (
                    view.container.owner_id != "belt:" + state.job.job_id
                    or view.gross_mass_kg != state.job.payload.gross_mass_kg
                ):
                    raise RuntimeError("Belt and stock physical ownership/mass disagree")

    def check(self) -> None:
        for sub in self._check_h:
            if sub.on_check(self):
                return
        self.check_base_world()

    def observe_base(self, tick: int) -> FlowSnapshot:
        return FlowSnapshot(
            tick,
            self.ledger.snapshot(),
            self.ledger.balance(),
            tuple(w.view(tick) for _, w in sorted(self.workers.items())),
            tuple(
                FlowOrderView(o.spec.order_id, o.status, o.admitted_tick, o.shipped_tick)
                for o in self.orders.values()
            ),
            tuple(sorted(self.leases.items())) + tuple(sorted(self.belt.external.items())),
            self.belt._observe(tick),
            len(self.events) - 1,
            self._cart_view(self.profile.cart.cart_id),
        )

    def observe(self, tick: int) -> FlowSnapshot:
        snap = self.observe_base(tick)
        for sub in self._observe_h:
            snap = sub.on_observe(self, snap, tick)
        return snap


__all__ = ["SimulationKernel"]

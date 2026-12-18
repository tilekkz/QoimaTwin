"""Whole-HU outbound subsystem (`mro_depth=1`) composed onto SimulationKernel."""

from __future__ import annotations

import heapq
from typing import TYPE_CHECKING

from app.v3.kernel.protocols import BaseSubsystem
from app.v3.light_flow_models import FlowSnapshot
from app.v3.light_flow_plan import shipper_plan
from app.v3.light_flow_state import HumanState, HumanStep
from app.v3.receipt_flow_invariants import check_receipt_world
from app.v3.stock_claims import StockClaim
from app.v3.stock_models import StockDelta
from app.v3.subsystems.receipt import ReceiptSubsystem, native_receipt_snapshot
from app.v3.whole_flow_invariants import check_whole_world, shipped_resource
from app.v3.whole_flow_models import (
    WholeFlowEvent,
    WholeFlowProfile,
    WholeFlowSnapshot,
)
from app.v3.whole_flow_plan import outbound_window, whole_plan
from app.v3.whole_flow_state import WholeState

if TYPE_CHECKING:
    from app.v3.simulation_kernel_types import KernelProtocol


def native_whole_snapshot(snapshot: FlowSnapshot) -> WholeFlowSnapshot:
    if not isinstance(snapshot, WholeFlowSnapshot):
        raise RuntimeError("Whole flow needs native snapshots")
    return snapshot


class WholeHUSubsystem(BaseSubsystem):
    """Composable whole-handling-unit outbound dispatch and custody layer."""

    def __init__(self, profile: WholeFlowProfile, receipt: ReceiptSubsystem) -> None:
        self.whole_profile = profile
        self.receipt = receipt
        self.whole_orders: dict[str, WholeState] = {
            o.job_id: WholeState(o) for o in sorted(profile.orders, key=lambda o: o.job_id)
        }
        self.whole_ports = {p.port_id: p for p in profile.ports}
        self.whole_places = {p.owner_id: p for p in profile.places}
        initial = {c.container_id: c.owner_id for c in profile.receipts.flow.stock.containers}
        initial.update((o.definition.hu_id, o.slot_owner_id) for o in profile.receipts.receipts)
        self.whole_sources: dict[str, str] = {o.job_id: initial[o.hu_id] for o in profile.orders}
        self.whole_wakes: set[tuple[int, str]] = set()
        self.parcel_ready: dict[str, int] = {}

    def on_initial_calendar(self, kernel: KernelProtocol) -> None:
        for key, state in self.whole_orders.items():
            heapq.heappush(kernel.pending, (state.spec.arrival_tick, "whole_arrival", key))

    def on_calendar_event(self, kernel: KernelProtocol, kind: str, key: str) -> bool:
        if kind != "whole_arrival":
            return False
        self.whole_orders[key].status = "waiting"
        kernel.emit("whole_arrived", key)
        return True

    def port_resource_id(self, kernel: KernelProtocol, order_id: str | None) -> str | None:
        profile = kernel.flow_for_order(order_id) if order_id is not None else kernel.profile
        return "port:" + profile.port.port_id

    def on_relocate_material(
        self, kernel: KernelProtocol, transaction_id: str, container: str, owner: str
    ) -> StockDelta | None:
        if self.receipt.owner_specs[owner].kind == "worker":
            return kernel.ledger.transfer_material_to_worker(
                transaction_id, kernel.ledger.revision, container, owner
            )
        return None

    def is_place_free(self, kernel: KernelProtocol, owner_id: str) -> bool:
        return "whole:place:" + owner_id not in kernel.leases

    def has_owner_capacity(self, kernel: KernelProtocol, owner_id: str) -> bool | None:
        return self.owner_usage(kernel, owner_id) < self.receipt.owner_specs[owner_id].capacity

    def owner_usage(self, kernel: KernelProtocol, owner_id: str) -> int:
        reserved = sum(
            self.whole_ports[state.spec.port_id].shipped_owner == owner_id
            and state.port_reserved_tick is not None
            and state.shipped_tick is None
            for state in self.whole_orders.values()
        )
        occupied = sum(c.owner_id == owner_id for c in kernel.ledger.snapshot().containers)
        return occupied + reserved + kernel.parcel_reservations(owner_id)

    def check_shipped_capacity(self, kernel: KernelProtocol) -> None:
        for owner in self.receipt.owner_specs.values():
            if (
                owner.kind == "shipped"
                and self.owner_usage(kernel, owner.owner_id) > owner.capacity
            ):
                raise RuntimeError("Shipped owner capacity exceeds placed and promised containers")

    def _stock_ready(self, kernel: KernelProtocol, state: WholeState) -> bool:
        receipt = self.receipt.future_hus.get(state.spec.hu_id)
        if receipt is not None and receipt.placed_tick is None:
            return False
        hu = kernel.ledger.contents(state.spec.hu_id).container
        return hu.owner_id == self.whole_sources[state.spec.job_id] and not any(
            c.container_id == state.spec.hu_id for c in kernel.ledger.claims
        )

    def on_dispatch_shipment(self, kernel: KernelProtocol) -> bool:
        candidates: list[tuple[int, int, str, bool]] = []
        for key in sorted(kernel.belt.at_output):
            if kernel.orders[key].status == "output":
                ready = self.parcel_ready.setdefault(key, kernel.tick)
                candidates.append((ready, kernel.orders[key].spec.arrival_tick, key, False))
        if kernel.tick < kernel.horizon:
            for key, state in self.whole_orders.items():
                if state.status == "waiting" and self._stock_ready(kernel, state):
                    if state.ready_tick is None:
                        state.ready_tick = kernel.tick
                    candidates.append((state.ready_tick, state.spec.arrival_tick, key, True))
        for _, _, key, whole in sorted(candidates):
            if whole:
                self._dispatch_whole(kernel, self.whole_orders[key])
            elif kernel.workers[kernel.flow_for_order(key).shipper_id].order_id is None:
                self._assign_parcel(kernel, key)
        return True

    def _assign_parcel(self, kernel: KernelProtocol, key: str) -> None:
        profile = kernel.flow_for_order(key)
        worker = kernel.workers[profile.shipper_id]
        if not kernel.worker_eligible(worker, "ship"):
            return
        order = kernel.orders[key]
        order.status = "collecting"
        kernel.assign(worker, order, "shipper", shipper_plan(profile, worker.spec, order.spec))
        kernel.notify_parcel_assigned(key)

    def _dispatch_whole(self, kernel: KernelProtocol, state: WholeState) -> None:
        port = self.whole_ports[state.spec.port_id]
        buffers = sorted(k for k in port.buffer_ids if kernel.place_free(k))
        if not buffers:
            self._whole_wait(kernel, state, "buffer_busy")
            return
        workers = [
            kernel.workers[k]
            for k in sorted(port.shipper_ids)
            if kernel.workers[k].order_id is None
            and kernel.worker_eligible(kernel.workers[k], "ship")
        ]
        if not workers:
            self._whole_wait(kernel, state, "shipper_busy")
            return
        worker, buffer = workers[0], buffers[0]
        cargo = kernel.ledger.contents(state.spec.hu_id).container.recipe
        source = self.whole_places[self.whole_sources[state.spec.job_id]]
        steps = whole_plan(
            self.whole_profile,
            state.spec,
            cargo,
            source,
            self.whole_places[buffer],
            port,
            worker.spec,
        )
        self._admit_whole(kernel, state, worker, buffer, steps)

    def _admit_whole(
        self,
        kernel: KernelProtocol,
        state: WholeState,
        worker: HumanState,
        buffer: str,
        steps: list[HumanStep],
    ) -> None:
        key = state.spec.job_id
        if worker.node != worker.spec.home:
            raise RuntimeError("Whole shipper must begin at its actual home")
        resources = (
            "whole:worker:" + worker.spec.actor_id,
            "whole:place:" + buffer,
            "whole:hu:" + state.spec.hu_id,
        )
        if any(r in kernel.leases for r in resources):
            raise RuntimeError("Whole admission lost atomic resource ownership")
        claim = kernel.ledger.reserve_hu(
            "whole:" + key, key, kernel.ledger.revision, state.spec.hu_id
        )
        state.actor_id, state.buffer_owner_id, state.admitted_tick = (
            worker.spec.actor_id,
            buffer,
            kernel.tick,
        )
        state.status, state.wait_reason = "approaching", None
        worker.order_id, worker.task, worker.steps, worker.waiting_since = (
            key,
            "whole",
            steps,
            kernel.tick,
        )
        kernel.leases.update((r, key) for r in resources)
        self.emit_whole_event(kernel, "inventory_claim_acquired", key, inventory_claim=claim)
        for resource in resources:
            self.emit_whole_event(kernel, "whole_resource_acquired", key, resource_id=resource)
        kernel.emit("whole_admitted", key, worker=worker)

    def _whole_wait(self, kernel: KernelProtocol, state: WholeState, reason: str | None) -> None:
        if state.wait_reason != reason:
            state.wait_reason = reason
            kernel.emit("whole_wait_changed", state.spec.job_id)

    def step_gate_override(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep
    ) -> bool | None:
        if worker.task != "whole":
            return None
        state = self.whole_orders[str(worker.order_id)]
        if step.kind == "whole_pick_buffer":
            return self._reserve_port(kernel, state, worker)
        if step.kind == "whole_service":
            state.service_started_tick, state.status = kernel.tick, "service"
        return True

    def _reserve_port(self, kernel: KernelProtocol, state: WholeState, worker: HumanState) -> bool:
        port = self.whole_ports[state.spec.port_id]
        resource = "port:" + port.port_id
        if resource in kernel.leases or not kernel.has_owner_capacity(port.shipped_owner):
            self._whole_wait(
                kernel, state, "port_busy" if resource in kernel.leases else "shipped_capacity"
            )
            return False
        approach = sum(s.duration for s in worker.steps[:2])
        duration = worker.steps[2].duration
        if not outbound_window(port, kernel.tick + approach, duration):
            self._port_wake(kernel, state, approach, duration)
            self._whole_wait(kernel, state, "service_window")
            return False
        key = state.spec.job_id
        state.port_reserved_tick = kernel.tick
        self._whole_wait(kernel, state, None)
        for name in (resource, shipped_resource(port, key)):
            kernel.leases[name] = key
            self.emit_whole_event(kernel, "whole_resource_acquired", key, resource_id=name)
        return True

    def _port_wake(
        self, kernel: KernelProtocol, state: WholeState, approach: int, duration: int
    ) -> None:
        port = self.whole_ports[state.spec.port_id]
        candidates = [
            a - approach
            for a, b in port.windows
            if a - approach > kernel.tick and a + duration <= b
        ]
        if candidates:
            wake = min(candidates), state.spec.job_id
            if wake not in self.whole_wakes:
                self.whole_wakes.add(wake)
                heapq.heappush(kernel.pending, (wake[0], "whole_wake", wake[1]))

    def on_human_effect(self, kernel: KernelProtocol, order_id: str, kind: str) -> bool:
        if order_id not in self.whole_orders:
            return False
        state = self.whole_orders[order_id]
        if kind == "whole_pick_slot":
            self._move_whole(kernel, state, "actor:" + str(state.actor_id), "whole_picked")
            state.picked_tick, state.status = kernel.tick, "carrying"
        elif kind == "whole_place_buffer":
            self._move_whole(kernel, state, str(state.buffer_owner_id), "whole_buffered")
            state.buffered_tick, state.status = kernel.tick, "buffered"
        elif kind == "whole_pick_buffer":
            self._move_whole(kernel, state, "actor:" + str(state.actor_id), "whole_buffer_picked")
            state.buffer_picked_tick, state.status = kernel.tick, "carrying"
            self._release_whole(kernel, state, "whole:place:" + str(state.buffer_owner_id))
        elif kind == "whole_service":
            self._ship_whole(kernel, state)
        kernel.emit("whole_state_changed", order_id)
        return True

    def _move_whole(
        self, kernel: KernelProtocol, state: WholeState, owner: str, event: str
    ) -> None:
        key = state.spec.job_id
        delta = kernel.ledger.transfer_whole_hu(
            key + ":" + event,
            kernel.ledger.revision,
            state.spec.hu_id,
            owner,
            claim_id="whole:" + key,
        )
        kernel.emit(event, key, delta=delta)

    def _ship_whole(self, kernel: KernelProtocol, state: WholeState) -> None:
        key, port = state.spec.job_id, self.whole_ports[state.spec.port_id]
        delta = kernel.ledger.ship_whole_hu(
            key + ":ship",
            kernel.ledger.revision,
            state.spec.hu_id,
            port.shipped_owner,
            claim_id="whole:" + key,
        )
        state.shipped_tick, state.status = kernel.tick, "returning"
        kernel.emit("whole_shipped", key, delta=delta)
        self.emit_whole_event(
            kernel, "inventory_claim_released", key, released_claim_id="whole:" + key
        )
        for resource in (
            "port:" + port.port_id,
            "whole:hu:" + state.spec.hu_id,
            shipped_resource(port, key),
        ):
            self._release_whole(kernel, state, resource)

    def _release_whole(self, kernel: KernelProtocol, state: WholeState, resource: str) -> None:
        if kernel.leases.get(resource) != state.spec.job_id:
            raise RuntimeError("Whole job released another owner's resource")
        del kernel.leases[resource]
        self.emit_whole_event(
            kernel, "whole_resource_released", state.spec.job_id, resource_id=resource
        )

    def on_task_finished(self, kernel: KernelProtocol, worker: HumanState) -> bool:
        if worker.task != "whole" or worker.steps:
            return False
        state = self.whole_orders[str(worker.order_id)]
        state.returned_tick, state.status = kernel.tick, "complete"
        self._release_whole(kernel, state, "whole:worker:" + str(state.actor_id))
        kernel.emit("whole_returned", state.spec.job_id, worker=worker)
        worker.stop_waiting(kernel.tick)
        worker.order_id, worker.task = None, "idle"
        return True

    def on_emit(
        self,
        kernel: KernelProtocol,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> bool:
        if order_id not in self.whole_orders:
            return False
        self.emit_whole_event(kernel, kind, order_id, worker=worker, delta=delta)
        return True

    def emit_whole_event(
        self,
        kernel: KernelProtocol,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
        inventory_claim: StockClaim | None = None,
        released_claim_id: str | None = None,
        resource_id: str | None = None,
    ) -> None:
        state = self.whole_orders[order_id]
        kernel.events.append(
            WholeFlowEvent(
                len(kernel.events),
                kernel.tick,
                kind,
                order_id,
                actor_id=worker.spec.actor_id if worker else state.actor_id,
                operation=worker.operation if worker else None,
                delta=delta,
                inventory_claim=inventory_claim,
                released_claim_id=released_claim_id,
                resource_id=resource_id,
                whole_order=state.view(kernel.tick),
            )
        )

    def is_complete(self, kernel: KernelProtocol) -> bool:
        return all(s.status == "complete" for s in self.whole_orders.values())

    def on_check(self, kernel: KernelProtocol) -> bool:
        kernel.check_base_world()
        self.check_shipped_capacity(kernel)
        owners, claims = check_whole_world(
            self.whole_orders,
            self.whole_ports,
            self.whole_sources,
            kernel.workers,
            kernel.leases,
            kernel.ledger,
            kernel.tick,
            frozenset(
                s.offer.definition.hu_id
                for s in self.receipt.receipts.values()
                if s.placed_tick is None
            ),
        )
        additional_owners, additional_claims = kernel.additional_whole_ownership()
        if owners.keys() & additional_owners.keys() or claims & additional_claims:
            raise RuntimeError("Additional whole ownership overlaps existing physical work")
        owners.update(additional_owners)
        claims |= additional_claims
        check_receipt_world(
            self.receipt.receipt_profile,
            self.receipt.receipts,
            kernel.workers,
            kernel.leases,
            kernel.ledger,
            kernel.orders,
            self.receipt.pick_claims,
            kernel.tick,
            whole_owners=owners,
            whole_claims=claims,
        )
        return True

    def on_observe(
        self, kernel: KernelProtocol, snapshot: FlowSnapshot, tick: int
    ) -> WholeFlowSnapshot:
        base = native_receipt_snapshot(snapshot)
        return WholeFlowSnapshot(
            base.tick,
            base.stock,
            base.balance,
            base.workers,
            base.orders,
            base.leases,
            base.belt,
            base.last_seq,
            base.cart,
            base.inventory,
            base.receipts,
            tuple(s.view(tick) for s in self.whole_orders.values()),
        )


__all__ = ["WholeHUSubsystem", "native_whole_snapshot"]

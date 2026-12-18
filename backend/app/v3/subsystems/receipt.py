"""Receipt subsystem (`mro_depth=1`) composed onto SimulationKernel."""

from __future__ import annotations

import heapq
from typing import TYPE_CHECKING

from app.v3.kernel.protocols import BaseSubsystem
from app.v3.light_flow_models import FlowOrder, FlowSnapshot
from app.v3.light_flow_state import HumanState, HumanStep, OrderState
from app.v3.receipt_flow_invariants import check_receipt_world
from app.v3.receipt_flow_models import (
    ReceiptFlowEvent,
    ReceiptFlowProfile,
    ReceiptFlowSnapshot,
    ReceiptPort,
)
from app.v3.receipt_flow_plan import receipt_plan, receipt_window, window_wake
from app.v3.receipt_flow_state import ReceiptState
from app.v3.stock_claims import StockClaim
from app.v3.stock_commands import ReceiveHUCommand, TransferHUCommand
from app.v3.stock_models import StockDelta, StockOwner

if TYPE_CHECKING:
    from app.v3.simulation_kernel_types import KernelProtocol


def native_receipt_snapshot(value: FlowSnapshot) -> ReceiptFlowSnapshot:
    if not isinstance(value, ReceiptFlowSnapshot):
        raise RuntimeError("Receipt flow requires native receipt snapshots")
    return value


class ReceiptSubsystem(BaseSubsystem):
    """Composable inbound receipt processing and unit-pick reservation layer."""

    def __init__(self, profile: ReceiptFlowProfile) -> None:
        self.receipt_profile = profile
        self.receipts: dict[str, ReceiptState] = {
            o.definition.receipt_id: ReceiptState(o)
            for o in sorted(profile.receipts, key=lambda o: o.definition.receipt_id)
        }
        self.receipt_ports: dict[str, ReceiptPort] = {p.port_id: p for p in profile.ports}
        self.receipt_places = {p.owner_id: p for p in profile.places}
        self.future_hus: dict[str, ReceiptState] = {
            s.offer.definition.hu_id: s for s in self.receipts.values()
        }
        self.owner_specs: dict[str, StockOwner] = {
            o.owner_id: o for o in profile.flow.stock.owners + profile.flow.owners
        }
        self.pick_claims: dict[str, str] = {}
        self.receipt_wakes: set[tuple[int, str]] = set()

    def on_initial_calendar(self, kernel: KernelProtocol) -> None:
        for key, state in self.receipts.items():
            if state.offer.arrival_tick < kernel.horizon:
                heapq.heappush(kernel.pending, (state.offer.arrival_tick, "receipt_arrival", key))

    def on_calendar_event(self, kernel: KernelProtocol, kind: str, key: str) -> bool:
        if kind != "receipt_arrival":
            return False
        self.receipts[key].status = "waiting"
        kernel.emit("receipt_arrived", key)
        return True

    def on_dispatch_external(self, kernel: KernelProtocol) -> None:
        if kernel.tick >= kernel.horizon:
            return
        waiting = sorted(
            (s for s in self.receipts.values() if s.status == "waiting"),
            key=lambda s: (s.offer.arrival_tick, s.offer.definition.receipt_id),
        )
        for state in waiting:
            self._dispatch_receipt(kernel, state)

    def is_place_free(self, kernel: KernelProtocol, owner_id: str) -> bool:
        return "receipt:place:" + owner_id not in kernel.leases

    def _dispatch_receipt(self, kernel: KernelProtocol, state: ReceiptState) -> None:
        port = self.receipt_ports[state.offer.port_id]
        if not kernel.place_free(state.offer.slot_owner_id):
            self._receipt_wait(kernel, state, "slot_busy")
            return
        buffers = sorted(key for key in port.buffer_ids if kernel.place_free(key))
        if not buffers:
            self._receipt_wait(kernel, state, "buffer_busy")
            return
        workers = [
            kernel.workers[key]
            for key in sorted(port.receiver_ids)
            if kernel.workers[key].order_id is None
            and kernel.worker_eligible(kernel.workers[key], "receive")
        ]
        if not workers:
            self._receipt_wait(kernel, state, "receiver_busy")
            return
        for worker in workers:
            steps = receipt_plan(
                self.receipt_profile,
                state.offer,
                port,
                self.receipt_places[buffers[0]],
                worker.spec,
            )
            if receipt_window(
                port, kernel.tick + steps[0].duration, port.service_tick, kernel.horizon
            ):
                self._admit_receipt(kernel, state, worker, buffers[0], steps)
                return
            self._window_wake(kernel, state, port, steps[0].duration)
        self._receipt_wait(kernel, state, "service_window")

    def _window_wake(
        self, kernel: KernelProtocol, state: ReceiptState, port: ReceiptPort, approach: int
    ) -> None:
        wake = window_wake(port, kernel.tick, approach, kernel.horizon)
        key = state.offer.definition.receipt_id
        if wake is not None and (wake, key) not in self.receipt_wakes:
            self.receipt_wakes.add((wake, key))
            heapq.heappush(kernel.pending, (wake, "receipt_wake", key))

    def _admit_receipt(
        self,
        kernel: KernelProtocol,
        state: ReceiptState,
        worker: HumanState,
        buffer: str,
        steps: list[HumanStep],
    ) -> None:
        if worker.node != worker.spec.home:
            raise RuntimeError("Receipt receiver did not return to its declared home")
        key = state.offer.definition.receipt_id
        resources = (
            "receipt:worker:" + worker.spec.actor_id,
            "receipt:place:" + buffer,
            "receipt:place:" + state.offer.slot_owner_id,
            "receipt:hu:" + state.offer.definition.hu_id,
        )
        if any(resource in kernel.leases for resource in resources):
            raise RuntimeError("Receipt atomic resource set changed during dispatch")
        state.actor_id, state.buffer_owner_id, state.admitted_tick = (
            worker.spec.actor_id,
            buffer,
            kernel.tick,
        )
        state.status, state.wait_reason = "approaching", None
        worker.order_id, worker.task, worker.steps = key, "receipt", steps
        worker.waiting_since = kernel.tick
        kernel.leases.update((resource, key) for resource in resources)
        for resource in resources:
            self.emit_receipt_event(kernel, "receipt_resource_acquired", key, resource_id=resource)
        kernel.emit("receipt_admitted", key, worker=worker)

    def _receipt_wait(
        self, kernel: KernelProtocol, state: ReceiptState, reason: str | None
    ) -> None:
        if state.wait_reason != reason:
            state.wait_reason = reason
            kernel.emit("receipt_wait_changed", state.offer.definition.receipt_id)

    def step_gate_override(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep
    ) -> bool | None:
        if worker.task != "receipt":
            return None
        if worker.order_id is None:
            raise RuntimeError("Receipt worker lacks its job")
        state = self.receipts[worker.order_id]
        if step.kind != "receipt_service":
            return True
        port = self.receipt_ports[state.offer.port_id]
        if not receipt_window(port, kernel.tick, step.duration, kernel.horizon):
            self._receipt_wait(kernel, state, "service_window")
            self._window_wake(kernel, state, port, 0)
            return False
        resource = "receipt:port:" + port.port_id
        if resource in kernel.leases:
            self._receipt_wait(kernel, state, "port_busy")
            return False
        kernel.leases[resource] = worker.order_id
        state.status = "service"
        self._receipt_wait(kernel, state, None)
        self.emit_receipt_event(
            kernel, "receipt_resource_acquired", worker.order_id, resource_id=resource
        )
        return True

    def on_human_effect(self, kernel: KernelProtocol, order_id: str, kind: str) -> bool:
        if order_id not in self.receipts:
            return False
        state = self.receipts[order_id]
        if kind == "receipt_approach":
            state.status = "awaiting_service"
        elif kind == "receipt_service":
            self._credit_receipt(kernel, state)
        elif kind == "receipt_place_buffer":
            self._move_receipt(kernel, state, state.buffer_owner_id, "receipt_buffered")
            state.status = "buffered"
        elif kind == "receipt_pick_buffer":
            self._move_receipt(
                kernel, state, "actor:" + str(state.actor_id), "receipt_buffer_picked"
            )
            self._release_receipt(kernel, state, "receipt:place:" + str(state.buffer_owner_id))
            state.buffer_released = True
            state.status = "carrying"
        elif kind == "receipt_place_slot":
            self._putaway_receipt(kernel, state)
        kernel.emit("receipt_state_changed", order_id)
        return True

    def _credit_receipt(self, kernel: KernelProtocol, state: ReceiptState) -> None:
        key, definition = state.offer.definition.receipt_id, state.offer.definition
        delta = kernel.ledger.apply_once(
            ReceiveHUCommand(
                key + ":receive",
                kernel.ledger.revision,
                kernel.tick,
                definition,
                "actor:" + str(state.actor_id),
            )
        )
        state.credited_tick, state.status = kernel.tick, "carrying"
        kernel.emit("receipt_credited", key, delta=delta)
        claim = kernel.ledger.reserve_hu(
            "receipt:" + key, key, kernel.ledger.revision, definition.hu_id
        )
        self.emit_receipt_event(kernel, "inventory_claim_acquired", key, inventory_claim=claim)
        self._release_receipt(kernel, state, "receipt:port:" + state.offer.port_id)

    def _move_receipt(
        self,
        kernel: KernelProtocol,
        state: ReceiptState,
        owner_id: str | None,
        event: str,
    ) -> None:
        if owner_id is None:
            raise RuntimeError("Receipt movement lacks an actual destination")
        key = state.offer.definition.receipt_id
        delta = kernel.ledger.apply_once(
            TransferHUCommand(
                key + ":" + event,
                kernel.ledger.revision,
                kernel.tick,
                state.offer.definition.hu_id,
                owner_id,
                "receipt:" + key,
            )
        )
        kernel.emit(event, key, delta=delta)

    def _putaway_receipt(self, kernel: KernelProtocol, state: ReceiptState) -> None:
        key = state.offer.definition.receipt_id
        self._move_receipt(kernel, state, state.offer.slot_owner_id, "receipt_putaway")
        state.placed_tick, state.status = kernel.tick, "returning"
        kernel.ledger.release_claim("receipt:" + key, key)
        self.emit_receipt_event(
            kernel, "inventory_claim_released", key, released_claim_id="receipt:" + key
        )
        self._release_receipt(kernel, state, "receipt:place:" + state.offer.slot_owner_id)
        self._release_receipt(kernel, state, "receipt:hu:" + state.offer.definition.hu_id)

    def _release_receipt(self, kernel: KernelProtocol, state: ReceiptState, resource: str) -> None:
        key = state.offer.definition.receipt_id
        if kernel.leases.get(resource) != key:
            raise RuntimeError("Receipt released a resource owned by another job")
        del kernel.leases[resource]
        self.emit_receipt_event(kernel, "receipt_resource_released", key, resource_id=resource)

    def on_task_finished(self, kernel: KernelProtocol, worker: HumanState) -> bool:
        if worker.task != "receipt" or worker.steps:
            return False
        if worker.order_id is None:
            raise RuntimeError("Receipt return lacks its actual job")
        state = self.receipts[worker.order_id]
        state.returned_tick, state.status = kernel.tick, "complete"
        self._release_receipt(kernel, state, "receipt:worker:" + worker.spec.actor_id)
        kernel.emit("receipt_returned", worker.order_id, worker=worker)
        worker.stop_waiting(kernel.tick)
        worker.order_id, worker.task = None, "idle"
        return True

    def is_order_ready(self, kernel: KernelProtocol, order: OrderState) -> bool:
        receipt = self.future_hus.get(order.spec.source_hu)
        if receipt is not None and receipt.placed_tick is None:
            return False
        contents = kernel.ledger.contents(order.spec.source_hu)
        if self.owner_specs[contents.container.owner_id].kind != "slot":
            return False
        ids = {p.unit_id for p in order.spec.carrier_placements}
        if not ids <= {u.token.unit_id for u in contents.units}:
            return False
        return not any(
            claim.container_id == order.spec.source_hu
            and (claim.whole_hu or bool(ids.intersection(claim.unit_ids)))
            for claim in kernel.ledger.claims
        )

    def on_order_admitting(self, kernel: KernelProtocol, order: OrderState) -> None:
        key = order.spec.order_id
        claim = kernel.ledger.reserve_units(
            "pick:" + key,
            key,
            kernel.ledger.revision,
            order.spec.source_hu,
            tuple(p.unit_id for p in order.spec.carrier_placements),
        )
        self.pick_claims[key] = claim.claim_id
        self.emit_receipt_event(kernel, "inventory_claim_acquired", key, inventory_claim=claim)

    def on_pick_stock(self, kernel: KernelProtocol, order: FlowOrder) -> StockDelta | None:
        claim = self.pick_claims[order.order_id]
        delta = kernel.ledger.pick(
            order.order_id + ":pick",
            kernel.ledger.revision,
            order.source_hu,
            order.carrier_id,
            order.carrier_placements,
            claim_id=claim,
        )
        del self.pick_claims[order.order_id]
        self.emit_receipt_event(
            kernel, "inventory_claim_released", order.order_id, released_claim_id=claim
        )
        return delta

    def on_emit(
        self,
        kernel: KernelProtocol,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> bool:
        if order_id not in self.receipts:
            return False
        self.emit_receipt_event(kernel, kind, order_id, worker=worker, delta=delta)
        return True

    def emit_receipt_event(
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
        state = self.receipts.get(order_id)
        kernel.events.append(
            ReceiptFlowEvent(
                len(kernel.events),
                kernel.tick,
                kind,
                order_id,
                actor_id=worker.spec.actor_id if worker else (state.actor_id if state else None),
                operation=worker.operation if worker else None,
                delta=delta,
                receipt=state.view(kernel.tick) if state else None,
                inventory_claim=inventory_claim,
                released_claim_id=released_claim_id,
                resource_id=resource_id,
            )
        )

    def is_complete(self, kernel: KernelProtocol) -> bool:
        return all(
            s.status == "complete" or s.offer.arrival_tick >= kernel.horizon
            for s in self.receipts.values()
        )

    def on_check(self, kernel: KernelProtocol) -> bool:
        kernel.check_base_world()
        check_receipt_world(
            self.receipt_profile,
            self.receipts,
            kernel.workers,
            kernel.leases,
            kernel.ledger,
            kernel.orders,
            self.pick_claims,
            kernel.tick,
        )
        return True

    def on_observe(
        self, kernel: KernelProtocol, snapshot: FlowSnapshot, tick: int
    ) -> ReceiptFlowSnapshot:
        return ReceiptFlowSnapshot(
            snapshot.tick,
            snapshot.stock,
            snapshot.balance,
            snapshot.workers,
            snapshot.orders,
            snapshot.leases,
            snapshot.belt,
            snapshot.last_seq,
            snapshot.cart,
            kernel.ledger.inventory_snapshot(),
            tuple(s.view(tick) for s in self.receipts.values()),
        )


__all__ = ["ReceiptSubsystem", "native_receipt_snapshot"]

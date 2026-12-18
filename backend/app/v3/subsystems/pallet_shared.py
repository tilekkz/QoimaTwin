"""Pallet shared subsystem (`mro_depth=1`) composed onto SimulationKernel."""

from __future__ import annotations

import heapq
from typing import TYPE_CHECKING

from app.v3.kernel.protocols import BaseSubsystem
from app.v3.light_flow_models import FlowSnapshot
from app.v3.light_flow_state import HumanState, HumanStep
from app.v3.pallet_shared_invariants import check_shared
from app.v3.pallet_shared_models import PalletSharedEvent, PalletSharedSnapshot
from app.v3.pallet_shared_observe import snapshot as pallet_snapshot
from app.v3.pallet_shared_observe import vehicle_view
from app.v3.stock_claims import StockClaim
from app.v3.stock_models import StockDelta
from app.v3.subsystems.whole_hu import native_whole_snapshot

if TYPE_CHECKING:
    from app.v3.pallet_shared_engine import PalletSharedEngine
    from app.v3.simulation_kernel_types import KernelProtocol


class PalletSharedSubsystem(BaseSubsystem):
    """Local PALLET operations composed on SimulationKernel."""

    def __init__(self, owner: PalletSharedEngine) -> None:
        self._owner = owner

    def on_initial_calendar(self, kernel: KernelProtocol) -> None:
        for key, state in self._owner.pallet_jobs.items():
            heapq.heappush(kernel.pending, (state.spec.ready_tick, "pallet_arrival", key))

    def on_calendar_event(self, kernel: KernelProtocol, kind: str, key: str) -> bool:
        if kind != "pallet_arrival":
            return False
        self._owner.pallet_jobs[key].status = "waiting"
        kernel.emit("pallet_arrived", key)
        return True

    def on_dispatch_external(self, kernel: KernelProtocol) -> None:
        worker = kernel.workers["F01"]
        if kernel.tick >= kernel.horizon or worker.order_id is not None:
            return
        if worker.spec.available_tick > kernel.tick or self._owner.vehicle.job_id is not None:
            return
        waiting = [s for s in self._owner.pallet_jobs.values() if s.status == "waiting"]
        if waiting:
            self._admit_pallet(
                kernel, min(waiting, key=lambda s: (s.spec.ready_tick, s.spec.job_id))
            )

    def _admit_pallet(self, kernel: KernelProtocol, state: object) -> None:
        from app.v3.pallet_shared_state import PalletJobState

        assert isinstance(state, PalletJobState)
        o = self._owner
        p, worker = o.pallet_profile, kernel.workers["F01"]
        if any(r in kernel.leases for r in o.pallet_resources):
            state.wait_reason = "resources"
            return
        if any(c.container_id == p.hu_id for c in kernel.ledger.claims):
            state.wait_reason = "inventory_claim"
            return
        if kernel.ledger.contents(p.hu_id).container.owner_id != p.platform_id:
            state.wait_reason = "platform_custody"
            return
        key = state.spec.job_id
        claim = kernel.ledger.reserve_hu("pallet:" + key, key, kernel.ledger.revision, p.hu_id)
        kernel.leases.update((resource, key) for resource in o.pallet_resources)
        o.vehicle.job_id = key
        state.admitted_tick, state.status, state.wait_reason = kernel.tick, "active", None
        worker.order_id, worker.task = key, "pallet_cycle"
        worker.steps = [
            HumanStep(f"pallet:{op.ordinal}:{op.kind}", p.driver_anchor, op.duration_ticks)
            for op in o.plan
        ]
        worker.waiting_since = kernel.tick
        self.emit_pallet_event(kernel, "inventory_claim_acquired", key, claim=claim)
        for resource in o.pallet_resources:
            self.emit_pallet_event(kernel, "pallet_resource_acquired", key, resource=resource)
        kernel.emit("pallet_cycle_started", key, worker=worker)

    def on_human_effect(self, kernel: KernelProtocol, order_id: str, kind: str) -> bool:
        o = self._owner
        if order_id not in o.pallet_jobs:
            return False
        state, p = o.pallet_jobs[order_id], o.pallet_profile
        op = o.plan[state.completed_steps]
        if kind != f"pallet:{op.ordinal}:{op.kind}":
            raise RuntimeError("PALLET completion differs from the proved paid plan")
        o.vehicle.pose = op.end_pose
        state.completed_steps += 1
        if op.kind in {"attach", "release"}:
            owner = p.vehicle_owner_id if op.kind == "attach" else p.platform_id
            delta = kernel.ledger.transfer_whole_hu(
                order_id + ":" + op.kind,
                kernel.ledger.revision,
                p.hu_id,
                owner,
                claim_id="pallet:" + order_id,
            )
            if op.kind == "attach":
                state.attached_tick = kernel.tick
            else:
                state.released_tick = kernel.tick
            kernel.emit("pallet_" + op.kind + "_completed", order_id, delta=delta)
        return True

    def on_task_finished(self, kernel: KernelProtocol, worker: HumanState) -> bool:
        o = self._owner
        if worker.task != "pallet_cycle" or worker.steps:
            return False
        key = worker.order_id
        if key is None:
            raise RuntimeError("PALLET driver has no admitted job")
        state = o.pallet_jobs[key]
        kernel.ledger.release_claim("pallet:" + key, key)
        self.emit_pallet_event(kernel, "inventory_claim_released", key, released="pallet:" + key)
        for resource in o.pallet_resources:
            if kernel.leases.pop(resource, None) != key:
                raise RuntimeError("PALLET safe return lost a required reservation")
            self.emit_pallet_event(kernel, "pallet_resource_released", key, resource=resource)
        state.completed_tick, state.status = kernel.tick, "complete"
        o.vehicle.job_id = None
        kernel.finish_task_base(worker)
        kernel.emit("pallet_cycle_completed", key, worker=worker)
        return True

    def is_place_free(self, kernel: KernelProtocol, owner_id: str) -> bool:
        return "slot:" + owner_id not in kernel.leases

    def additional_whole_ownership(
        self, kernel: KernelProtocol
    ) -> tuple[dict[str, str], frozenset[str]]:
        return check_shared(self._owner)

    def is_complete(self, kernel: KernelProtocol) -> bool:
        return all(s.status == "complete" for s in self._owner.pallet_jobs.values())

    def on_observe(
        self, kernel: KernelProtocol, snapshot: FlowSnapshot, tick: int
    ) -> PalletSharedSnapshot:
        return pallet_snapshot(self._owner, native_whole_snapshot(snapshot))

    def on_emit(
        self,
        kernel: KernelProtocol,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> bool:
        if order_id not in self._owner.pallet_jobs:
            return False
        self.emit_pallet_event(kernel, kind, order_id, worker=worker, delta=delta)
        return True

    def emit_pallet_event(
        self,
        kernel: KernelProtocol,
        kind: str,
        key: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
        claim: StockClaim | None = None,
        released: str | None = None,
        resource: str | None = None,
    ) -> None:
        o = self._owner
        kernel.events.append(
            PalletSharedEvent(
                len(kernel.events),
                kernel.tick,
                kind,
                key,
                actor_id="F01",
                operation=worker.operation if worker else None,
                delta=delta,
                inventory_claim=claim,
                released_claim_id=released,
                resource_id=resource,
                pallet_job=o.pallet_jobs[key].view(),
                vehicle=vehicle_view(o, kernel.tick),
            )
        )


__all__ = ["PalletSharedSubsystem"]

"""Relocation subsystem (`mro_depth=1`) composed onto SimulationKernel."""

from __future__ import annotations

import heapq
from typing import TYPE_CHECKING

from app.v3 import coordinator_observe
from app.v3 import relocation_invariants as invariants
from app.v3 import relocation_observe as observe
from app.v3 import relocation_runtime as runtime
from app.v3.coordinator_models import CoordinatorSnapshot
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.light_flow_models import FlowSnapshot
from app.v3.light_flow_state import HumanState, HumanStep
from app.v3.stock_models import StockDelta

if TYPE_CHECKING:
    from app.v3.relocation_engine import RelocationEngine
    from app.v3.simulation_kernel_types import KernelProtocol


class RelocationSubsystem(BaseSubsystem):
    """Opt-in N1 HU relocation composed cleanly onto CoordinatorEngine's kernel."""

    def __init__(self, owner: RelocationEngine) -> None:
        self._owner = owner

    def on_initial_calendar(self, kernel: KernelProtocol) -> None:
        for key, state in self._owner.relocations.items():
            heapq.heappush(kernel.pending, (state.plan.job.arrival_tick, "relocation_arrival", key))

    def on_calendar_event(self, kernel: KernelProtocol, kind: str, key: str) -> bool:
        if kind != "relocation_arrival":
            return False
        state = self._owner.relocations[key]
        state.status = "waiting"
        self._owner._relocation_event("relocation_arrived", state)
        return True

    def on_before_finish_due(self, kernel: KernelProtocol) -> None:
        invariants.check_runtime(self._owner, due=True)

    def on_dispatch_external(self, kernel: KernelProtocol) -> None:
        invariants.check_authority(self._owner)
        runtime.dispatch(self._owner)

    def is_place_free(self, kernel: KernelProtocol, owner_id: str) -> bool:
        return "relocation:place:" + owner_id not in kernel.leases

    def on_human_effect(self, kernel: KernelProtocol, order_id: str, kind: str) -> bool:
        if order_id not in self._owner.relocations:
            return False
        runtime.completed(self._owner, self._owner.relocations[order_id], kind)
        return True

    def on_zero_step_done(
        self, kernel: KernelProtocol, worker: HumanState, step: HumanStep
    ) -> bool:
        if worker.order_id not in self._owner.relocations:
            return False
        runtime.completed(self._owner, self._owner.relocations[str(worker.order_id)], step.kind)
        return True

    def on_task_finished(self, kernel: KernelProtocol, worker: HumanState) -> bool:
        if worker.task != "relocation":
            return False
        runtime.finish(self._owner, worker)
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
        if order_id not in self._owner.relocations:
            return False
        self._owner._relocation_event(
            kind, self._owner.relocations[order_id], worker=worker, delta=delta
        )
        return True

    def is_complete(self, kernel: KernelProtocol) -> bool:
        return all(s.returned_tick is not None for s in self._owner.relocations.values())

    def on_settled_observation(self, kernel: KernelProtocol) -> bool:
        if not self._owner.relocations:
            return False
        coord = self._owner.kernel
        if (
            coord.business_tick is None
            and coordinator_observe.business_complete(coord)
            and all(s.placed_tick is not None for s in self._owner.relocations.values())
        ):
            coord.business_tick = kernel.tick
        idle = coordinator_observe.resources_idle(coord)
        if idle and not coord.was_idle:
            coord.resource_tick = kernel.tick
        elif not idle:
            coord.resource_tick = None
        coord.was_idle = idle
        kernel.settled_observation_base()
        return True

    def on_observe(
        self, kernel: KernelProtocol, snapshot: FlowSnapshot, tick: int
    ) -> CoordinatorSnapshot:
        assert isinstance(snapshot, CoordinatorSnapshot)
        return observe.snapshot(self._owner, snapshot) if self._owner.relocations else snapshot

    def on_check(self, kernel: KernelProtocol) -> bool:
        if not self._owner.relocations:
            return False
        invariants.check_world(self._owner)
        return True


__all__ = ["RelocationSubsystem"]

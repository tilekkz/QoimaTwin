"""Opt-in N1 composes with CoordinatorEngine over its calendar, ledger, and worker objects."""

from __future__ import annotations

import heapq
from collections.abc import Callable

from app.v3 import coordinator_observe
from app.v3 import relocation_invariants as invariants
from app.v3 import relocation_observe as observe
from app.v3 import relocation_runtime as runtime
from app.v3.conveyor_models import ConveyorSource
from app.v3.coordinator_engine import CoordinatorEngine
from app.v3.coordinator_models import (
    CoordinatorOutcome,
    CoordinatorProfile,
    CoordinatorSnapshot,
    StaffViolation,
)
from app.v3.coordinator_packing_models import PackingState, UnitContext
from app.v3.coordinator_state import RoleState
from app.v3.coordinator_units_state import UnitState
from app.v3.light_flow_belt import FlowBelt
from app.v3.light_flow_engine import LightFlowEngine
from app.v3.light_flow_models import FlowEvent, FlowProfile, FlowSnapshot
from app.v3.light_flow_state import HumanState, HumanStep, OrderState
from app.v3.receipt_flow_models import ReceiptFlowProfile, ReceiptPlace
from app.v3.receipt_flow_state import ReceiptState
from app.v3.relocation_models import RelocationProfile
from app.v3.relocation_plan import plan_relocations
from app.v3.staff_registry_models import WorkerCapability
from app.v3.stock_claims import StockClaim
from app.v3.stock_ledger import StockLedger
from app.v3.stock_models import StockDelta, StockOwner
from app.v3.whole_flow_models import WholeHUPort
from app.v3.whole_flow_state import WholeState


class _RelocationExtension:
    """Lifecycle extension binding RelocationEngine behavior to a CoordinatorEngine kernel."""

    def __init__(self, owner: RelocationEngine) -> None:
        self._owner = owner

    def on_initial_calendar(self, engine: CoordinatorEngine) -> None:
        for key, state in self._owner.relocations.items():
            heapq.heappush(engine.pending, (state.plan.job.arrival_tick, "relocation_arrival", key))

    def on_calendar_event(self, engine: CoordinatorEngine, kind: str, key: str) -> bool:
        if kind != "relocation_arrival":
            return False
        state = self._owner.relocations[key]
        state.status = "waiting"
        self._owner._relocation_event("relocation_arrived", state)
        return True

    def on_before_finish_due(self, engine: CoordinatorEngine) -> None:
        invariants.check_runtime(self._owner, due=True)

    def on_dispatch_external(self, engine: CoordinatorEngine) -> None:
        invariants.check_authority(self._owner)
        runtime.dispatch(self._owner)

    def is_place_free(self, engine: CoordinatorEngine, owner_id: str) -> bool:
        return "relocation:place:" + owner_id not in engine.leases

    def on_human_effect(self, engine: CoordinatorEngine, order_id: str, kind: str) -> bool:
        if order_id not in self._owner.relocations:
            return False
        runtime.completed(self._owner, self._owner.relocations[order_id], kind)
        return True

    def on_zero_step_done(
        self, engine: CoordinatorEngine, worker: HumanState, step: HumanStep
    ) -> bool:
        if worker.order_id not in self._owner.relocations:
            return False
        runtime.completed(self._owner, self._owner.relocations[str(worker.order_id)], step.kind)
        return True

    def on_task_finished(self, engine: CoordinatorEngine, worker: HumanState) -> bool:
        if worker.task != "relocation":
            return False
        runtime.finish(self._owner, worker)
        return True

    def on_emit(
        self,
        engine: CoordinatorEngine,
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

    def is_complete(self, engine: CoordinatorEngine) -> bool:
        return all(s.returned_tick is not None for s in self._owner.relocations.values())

    def on_settled_observation(self, engine: CoordinatorEngine) -> bool:
        if not self._owner.relocations:
            return False
        if (
            engine.business_tick is None
            and coordinator_observe.business_complete(engine)
            and all(s.placed_tick is not None for s in self._owner.relocations.values())
        ):
            engine.business_tick = engine.tick
        idle = coordinator_observe.resources_idle(engine)
        if idle and not engine.was_idle:
            engine.resource_tick = engine.tick
        elif not idle:
            engine.resource_tick = None
        engine.was_idle = idle
        LightFlowEngine._settled_observation(engine)
        return True

    def on_observe(
        self, engine: CoordinatorEngine, base: CoordinatorSnapshot
    ) -> CoordinatorSnapshot:
        return observe.snapshot(self._owner, base) if self._owner.relocations else base

    def on_check(self, engine: CoordinatorEngine) -> bool:
        if not self._owner.relocations:
            return False
        invariants.check_world(self._owner)
        return True


class RelocationEngine:
    """Composition-based N1 relocation simulation engine wrapping CoordinatorEngine."""

    def __init__(
        self,
        profile: RelocationProfile,
        conveyor: ConveyorSource,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
    ) -> None:
        plans = plan_relocations(profile)
        self.relocation_profile = profile
        self.relocation_authority = invariants.authority(profile)
        self.plan_authority = repr(plans)
        self.relocations = {p.job.job_id: observe.RelocationState(p) for p in plans}
        self.derived_sources: dict[str, str] = {}
        self.kernel = CoordinatorEngine(
            profile.coordinator,
            conveyor,
            on_tick_settled=on_tick_settled,
            extension=_RelocationExtension(self),
        )
        self.kernel.whole_places.update((p.target.owner_id, p.target) for p in plans)

    def run(self, horizon_tick: int, end_tick: int) -> CoordinatorOutcome:
        invariants.check_authority(self)
        if type(horizon_tick) is not int or any(
            s.plan.job.arrival_tick >= horizon_tick for s in self.relocations.values()
        ):
            raise ValueError("RELOCATION_ARRIVAL_OUTSIDE_HORIZON")
        base = self.kernel.run(horizon_tick, end_tick)
        return observe.outcome(base) if self.relocations else base

    @property
    def coordinator(self) -> CoordinatorProfile:
        return self.kernel.coordinator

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
    def receipts(self) -> dict[str, ReceiptState]:
        return self.kernel.receipts

    @property
    def receipt_profile(self) -> ReceiptFlowProfile:
        return self.kernel.receipt_profile

    @property
    def whole_orders(self) -> dict[str, WholeState]:
        return self.kernel.whole_orders

    @property
    def whole_ports(self) -> dict[str, WholeHUPort]:
        return self.kernel.whole_ports

    @property
    def whole_places(self) -> dict[str, ReceiptPlace]:
        return self.kernel.whole_places

    @property
    def whole_sources(self) -> dict[str, str]:
        return self.kernel.whole_sources

    @property
    def pick_claims(self) -> dict[str, str]:
        return self.kernel.pick_claims

    @property
    def capabilities(self) -> dict[str, WorkerCapability]:
        return self.kernel.capabilities

    @property
    def pending(self) -> list[tuple[int, str, str]]:
        return self.kernel.pending

    @property
    def leases(self) -> dict[str, str]:
        return self.kernel.leases

    @property
    def events(self) -> list[FlowEvent]:
        return self.kernel.events

    @property
    def tick(self) -> int:
        return self.kernel.tick

    @property
    def horizon(self) -> int:
        return self.kernel.horizon

    @horizon.setter
    def horizon(self, value: int) -> None:
        self.kernel.horizon = value

    @property
    def end_cap(self) -> int:
        return self.kernel.end_cap

    @property
    def belt(self) -> FlowBelt:
        return self.kernel.belt

    @property
    def used(self) -> bool:
        return self.kernel.used

    @property
    def role_states(self) -> dict[str, RoleState]:
        return self.kernel.role_states

    @property
    def packing_states(self) -> dict[str, PackingState]:
        return self.kernel.packing_states

    @property
    def unit_contexts(self) -> dict[str, UnitContext]:
        return self.kernel.unit_contexts

    @property
    def unit_states(self) -> dict[str, UnitState]:
        return self.kernel.unit_states

    @property
    def owner_specs(self) -> dict[str, StockOwner]:
        return self.kernel.owner_specs

    @property
    def violations(self) -> list[StaffViolation]:
        return self.kernel.violations

    @property
    def business_tick(self) -> int | None:
        return self.kernel.business_tick

    @business_tick.setter
    def business_tick(self, value: int | None) -> None:
        self.kernel.business_tick = value

    @property
    def resource_tick(self) -> int | None:
        return self.kernel.resource_tick

    @resource_tick.setter
    def resource_tick(self, value: int | None) -> None:
        self.kernel.resource_tick = value

    @property
    def was_idle(self) -> bool:
        return self.kernel.was_idle

    @was_idle.setter
    def was_idle(self, value: bool) -> None:
        self.kernel.was_idle = value

    def _place_free(self, owner_id: str) -> bool:
        return self.kernel._place_free(owner_id)

    def _worker_eligible(self, worker: HumanState, role: str) -> bool:
        return self.kernel._worker_eligible(worker, role)

    def _check_shipped_capacity(self) -> None:
        self.kernel._check_shipped_capacity()

    def _check(self) -> None:
        self.kernel._check()

    def _relocation_event(
        self,
        kind: str,
        state: observe.RelocationState,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
        claim: StockClaim | None = None,
        released: str | None = None,
        resource: str | None = None,
    ) -> None:
        self.kernel.events.append(
            observe.RelocationEvent(
                len(self.kernel.events),
                self.kernel.tick,
                kind,
                state.plan.job.job_id,
                actor_id=state.plan.job.actor_id,
                operation=worker.operation if worker else None,
                delta=delta,
                inventory_claim=claim,
                released_claim_id=released,
                resource_id=resource,
                relocation=state.view(),
            )
        )

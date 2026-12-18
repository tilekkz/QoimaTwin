"""Opt-in N1 composes with CoordinatorEngine via RelocationSubsystem on SimulationKernel."""

from __future__ import annotations

from collections.abc import Callable, Sequence

from app.v3 import relocation_invariants as invariants
from app.v3 import relocation_observe as observe
from app.v3.conveyor_models import ConveyorSource
from app.v3.coordinator_engine import CoordinatorEngine
from app.v3.coordinator_models import (
    CoordinatorOutcome,
    CoordinatorProfile,
    StaffViolation,
)
from app.v3.coordinator_packing_models import PackingState, UnitContext
from app.v3.coordinator_state import RoleState
from app.v3.coordinator_units_state import UnitState
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.light_flow_belt import FlowBelt
from app.v3.light_flow_models import FlowEvent, FlowProfile, FlowSnapshot
from app.v3.light_flow_state import HumanState, OrderState
from app.v3.receipt_flow_models import ReceiptFlowProfile, ReceiptPlace
from app.v3.receipt_flow_state import ReceiptState
from app.v3.relocation_models import RelocationProfile
from app.v3.relocation_plan import plan_relocations
from app.v3.staff_registry_models import WorkerCapability
from app.v3.stock_claims import StockClaim
from app.v3.stock_ledger import StockLedger
from app.v3.stock_models import StockDelta, StockOwner
from app.v3.subsystems.relocation import RelocationSubsystem
from app.v3.whole_flow_models import WholeHUPort
from app.v3.whole_flow_state import WholeState


class RelocationEngine:
    """Composition-based N1 relocation simulation engine wrapping CoordinatorEngine."""

    def __init__(
        self,
        profile: RelocationProfile,
        conveyor: ConveyorSource,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
        extra_subsystems: Sequence[BaseSubsystem] = (),
    ) -> None:
        plans = plan_relocations(profile)
        self.relocation_profile = profile
        self.relocation_authority = invariants.authority(profile)
        self.plan_authority = repr(plans)
        self.relocations = {p.job.job_id: observe.RelocationState(p) for p in plans}
        self.derived_sources: dict[str, str] = {}
        self.relocation_subsystem = RelocationSubsystem(self)
        self.kernel = CoordinatorEngine(
            profile.coordinator,
            conveyor,
            on_tick_settled=on_tick_settled,
            extra_subsystems=(self.relocation_subsystem, *extra_subsystems),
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

"""Flat CoordinatorEngine (`mro_depth=1`) composed on SimulationKernel."""

from __future__ import annotations

from collections.abc import Callable, Sequence

from app.v3 import coordinator_observe as observe
from app.v3 import coordinator_units_shipping as unit_shipping
from app.v3.belt_models import BeltEvent
from app.v3.belt_state import RunningCarrier
from app.v3.conveyor_models import ConveyorPayload, ConveyorSource
from app.v3.coordinator_events import unit_event
from app.v3.coordinator_models import (
    CoordinatorEvent,
    CoordinatorOutcome,
    CoordinatorProfile,
    CoordinatorSnapshot,
    StaffViolation,
)
from app.v3.coordinator_packing_models import PackingState, UnitContext
from app.v3.coordinator_state import RoleState
from app.v3.coordinator_units import order_views, preflight_units
from app.v3.coordinator_units_state import UnitState
from app.v3.coordinator_units_validate import validate_resources
from app.v3.coordinator_validation import validate_horizon, validate_profile
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.kernel.simulation_kernel import SimulationKernel
from app.v3.light_flow_belt import FlowBelt
from app.v3.light_flow_models import (
    FlowCart,
    FlowCartView,
    FlowEvent,
    FlowProfile,
    FlowSnapshot,
)
from app.v3.light_flow_state import CartState, HumanState, HumanStep, OrderState
from app.v3.receipt_flow_models import ReceiptFlowProfile, ReceiptPlace, ReceiptPort
from app.v3.receipt_flow_state import ReceiptState
from app.v3.staff_registry_values import ROLES
from app.v3.stock_ledger import StockLedger
from app.v3.stock_models import StockDelta, StockOwner
from app.v3.subsystems.receipt import ReceiptSubsystem
from app.v3.subsystems.staffing_coordinator import StaffingCoordinatorSubsystem
from app.v3.subsystems.whole_hu import WholeHUSubsystem
from app.v3.whole_flow_models import WholeFlowProfile, WholeHUPort
from app.v3.whole_flow_state import WholeState
from app.v3.whole_flow_validate import _validate_whole_flow, validate_whole_flow


def _native(value: FlowSnapshot) -> CoordinatorSnapshot:
    if not isinstance(value, CoordinatorSnapshot):
        raise RuntimeError("COORDINATOR_SNAPSHOT_REQUIRED")
    return value


class CoordinatorEngine:
    """Single-clock coordinator engine delegating physics & staffing via SimulationKernel."""

    def __init__(
        self,
        profile: CoordinatorProfile,
        conveyor: ConveyorSource,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
        extra_subsystems: Sequence[BaseSubsystem] = (),
    ) -> None:
        validate_profile(profile)
        validate_resources(profile, conveyor)
        self._init_coordinator_state(profile)
        self._init_coordinator_kernel(profile, conveyor, on_tick_settled, extra_subsystems)

    def _init_coordinator_state(self, profile: CoordinatorProfile) -> None:
        self.unit_profiles = order_views(profile)
        self.unit_states: dict[str, UnitState] = {}
        self.coordinator = profile
        self.role_states = {i.intent_id: RoleState(i) for i in profile.intents}
        self.role_stations = {s.station_id: s for s in profile.stations}
        self.capabilities = {w.actor_id: w for w in profile.registry.workers}
        self.primary_bindings = {
            b.station_id: b.primary_actor_id for b in profile.registry.station_bindings
        }
        self.station_bindings: dict[str, str] = {}
        self.unit_contexts: dict[str, UnitContext] = {}
        self.packing_states: dict[str, PackingState] = {}
        self.packing_waits: dict[str, str] = {}
        self.violations: list[StaffViolation] = []
        self.role_names = ROLES
        self.role_totals = dict.fromkeys((*ROLES, "transition", "unavailable"), 0)
        self.exposure_tick = 0
        self.business_tick: int | None = None
        self.resource_tick: int | None = 0
        self.was_idle = True

    def _init_coordinator_kernel(
        self,
        profile: CoordinatorProfile,
        conveyor: ConveyorSource,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None,
        extra_subsystems: Sequence[BaseSubsystem],
    ) -> None:
        ledger = (
            validate_whole_flow(profile.world, conveyor)
            if profile.unit_resources is None
            else _validate_whole_flow(
                profile.world,
                conveyor,
                unit_validator=self._preflight_units,
                picker_home_at_cart=False,
            )
        )
        self.receipt_subsystem = ReceiptSubsystem(profile.world.receipts)
        self.whole_subsystem = WholeHUSubsystem(profile.world, self.receipt_subsystem)
        self.staffing_subsystem = StaffingCoordinatorSubsystem(self, self.whole_subsystem)
        self.kernel = SimulationKernel(
            profile.world.receipts.flow,
            conveyor,
            ledger,
            on_tick_settled=on_tick_settled,
            subsystems=(
                self.receipt_subsystem,
                self.whole_subsystem,
                self.staffing_subsystem,
                *extra_subsystems,
            ),
        )
        self.kernel.belt.hooks = self
        if type(self)._dispatch_round is not CoordinatorEngine._dispatch_round:
            self.kernel._dispatch_round_override = self._dispatch_round

    def _preflight_units(
        self,
        flow: FlowProfile,
        conveyor: ConveyorSource,
        ledger: StockLedger,
    ) -> None:
        preflight_units(self.unit_profiles, conveyor, ledger)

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

    def run(self, horizon_tick: int, end_tick: int) -> CoordinatorOutcome:
        validate_horizon(self.coordinator, horizon_tick, end_tick)
        if type(horizon_tick) is not int or any(
            o.spec.arrival_tick >= horizon_tick for o in self.whole_orders.values()
        ):
            raise ValueError("Every whole outbound arrival must be an integer within [0,H)")
        result = self.kernel.run(horizon_tick, end_tick)
        snapshots = tuple(_native(s) for s in result.checkpoints)
        staffing = "violated" if self.violations else "valid" if self._roles_done() else "partial"
        return CoordinatorOutcome(
            result.status,
            result.events,
            _native(result.at_horizon),
            _native(result.at_end),
            snapshots,
            self.business_tick,
            self.resource_tick if observe.resources_idle(self) else None,
            result.at_end.tick,
            staffing,
            tuple(self.violations),
        )

    def _flow_for_order(self, order_id: str) -> FlowProfile:
        return self.kernel.flow_for_order(order_id)

    def _cart_specs(self) -> tuple[FlowCart, ...]:
        return self.kernel._cart_specs()

    def _cart_resource(self, cart_id: str) -> str:
        return self.kernel.cart_resource(cart_id)

    def _cart_view(self, cart_id: str) -> FlowCartView:
        return self.kernel._cart_view(cart_id)

    def _dispatch_round(self) -> None:
        self.kernel._dispatch_round_core()

    def _start_step(self, worker: HumanState) -> None:
        self.kernel._start_step(worker)

    def _payload(self, identity: str, order_id: str, kind: str) -> ConveyorPayload:
        return self.kernel.payload(identity, order_id, kind)

    def _relocate_material(self, transaction_id: str, container: str, owner: str) -> StockDelta:
        return self.kernel.relocate_material(transaction_id, container, owner)

    def _port_resource_id(self, order_id: str | None = None) -> str:
        return self.kernel.port_resource_id(order_id)

    def _place_free(self, owner_id: str) -> bool:
        return self.kernel.place_free(owner_id)

    def _worker_eligible(self, worker: HumanState, role: str) -> bool:
        return self.kernel.worker_eligible(worker, role)

    def _has_owner_capacity(self, owner_id: str) -> bool:
        return self.kernel.has_owner_capacity(owner_id)

    def _order_ready(self, order: OrderState) -> bool:
        return self.kernel.order_ready(order)

    def _order_admitting(self, order: OrderState) -> None:
        self.kernel.order_admitting(order)

    def _assign(
        self, worker: HumanState, order: OrderState, task: str, steps: list[HumanStep]
    ) -> None:
        self.kernel.assign(worker, order, task, steps)

    def _start_operation(self, worker: HumanState, step: HumanStep) -> None:
        self.kernel.start_operation(worker, step)

    def _finish_operation(self, worker: HumanState) -> None:
        self.kernel.finish_operation(worker)

    def _relocate(self, kind: str, order_id: str, container: str, owner: str) -> None:
        self.kernel.relocate(kind, order_id, container, owner)

    def _check_shipped_capacity(self) -> None:
        self.whole_subsystem.check_shipped_capacity(self.kernel)

    def _parcel_reservations(self, owner_id: str) -> int:
        return unit_shipping.parcel_reservations(self, owner_id)

    def _emit(
        self,
        kind: str,
        order_id: str,
        *,
        worker: HumanState | None = None,
        delta: StockDelta | None = None,
    ) -> None:
        self.kernel.emit(kind, order_id, worker=worker, delta=delta)

    def station_ready(self, state: RunningCarrier, stage: str) -> bool:
        return self.kernel.station_ready(state, stage)

    def station_started(self, state: RunningCarrier, stage: str) -> None:
        self.kernel.station_started(state, stage)

    def station_finished(self, state: RunningCarrier, stage: str) -> None:
        self.kernel.station_finished(state, stage)

    def output_ready(self, state: RunningCarrier) -> None:
        self.kernel.output_ready(state)

    def belt_event(self, event: BeltEvent) -> None:
        self.kernel.belt_event(event)

    def _packing_event(
        self, kind: str, state: PackingState, *, resources: tuple[str, ...] = ()
    ) -> None:
        unit_event(
            self, kind, state.order_id, worker=self.workers[state.actor_id], resources=resources
        )

    def _staff_event(
        self,
        kind: str,
        state: RoleState | None = None,
        *,
        worker: HumanState | None = None,
        actor: str | None = None,
    ) -> None:
        key = state.intent.intent_id if state else "availability:" + str(actor)
        self.events.append(
            CoordinatorEvent(
                len(self.events),
                self.tick,
                kind,
                key,
                actor_id=worker.spec.actor_id
                if worker
                else state.intent.actor_id
                if state
                else actor,
                operation=worker.operation if worker else None,
                work_kind="role_intent" if state else "availability",
                role_view=state.view() if state else None,
            )
        )

    def _violation(self, actor: str, reason: str, intent: str | None = None) -> None:
        value = StaffViolation(self.tick, actor, reason, intent)
        if value not in self.violations:
            self.violations.append(value)

    def _roles_done(self) -> bool:
        return all(s.status in {"restored", "rejected"} for s in self.role_states.values())

    def _check(self) -> None:
        self.kernel.check()

    def _observe(self, tick: int) -> CoordinatorSnapshot:
        return _native(self.kernel.observe(tick))

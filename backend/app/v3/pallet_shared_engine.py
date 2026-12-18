"""Flat PalletSharedEngine (`mro_depth=1`) composed on SimulationKernel."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path

from app.storage.canonical_json import canonical_bytes
from app.v3.conveyor_models import ConveyorSource
from app.v3.flow_profile_wire import record
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.kernel.simulation_kernel import SimulationKernel
from app.v3.light_flow_belt import FlowBelt
from app.v3.light_flow_models import FlowEvent, FlowProfile, FlowSnapshot
from app.v3.light_flow_state import HumanState, OrderState
from app.v3.mesh_proof_fixture import LocalGeometryProof
from app.v3.pallet_cycle_proof import validate_proof
from app.v3.pallet_shared_authority import binding_bytes, check_authority, type_bytes
from app.v3.pallet_shared_inputs import validate_inputs
from app.v3.pallet_shared_models import (
    PalletSharedOutcome,
    PalletSharedProfile,
    PalletSharedSnapshot,
)
from app.v3.pallet_shared_plan import resource_ids, shared_plan
from app.v3.pallet_shared_state import PalletJobState, PalletVehicleState
from app.v3.receipt_flow_models import ReceiptFlowProfile, ReceiptPlace, ReceiptPort
from app.v3.receipt_flow_state import ReceiptState
from app.v3.stock_ledger import StockLedger
from app.v3.stock_models import StockOwner
from app.v3.subsystems.pallet_shared import PalletSharedSubsystem
from app.v3.subsystems.receipt import ReceiptSubsystem
from app.v3.subsystems.whole_hu import WholeHUSubsystem
from app.v3.whole_flow_models import WholeFlowProfile, WholeHUPort
from app.v3.whole_flow_state import WholeState
from app.v3.whole_flow_validate import validate_whole_flow


def native(value: FlowSnapshot) -> PalletSharedSnapshot:
    if not isinstance(value, PalletSharedSnapshot):
        raise RuntimeError("Shared PALLET requires its distinct native snapshot")
    return value


class PalletSharedEngine:
    """Single-clock shared PALLET engine composed on SimulationKernel."""

    def __init__(
        self,
        profile: PalletSharedProfile,
        conveyor: ConveyorSource,
        proof_root: Path,
        proof: LocalGeometryProof,
        *,
        on_tick_settled: Callable[[FlowSnapshot, int], None] | None = None,
        extra_subsystems: Sequence[BaseSubsystem] = (),
    ) -> None:
        validate_inputs(profile, proof)
        self.pallet_profile = profile
        self.binding_bytes = binding_bytes(profile)
        self.world_bytes = canonical_bytes(record(profile.world))
        self.world_type_bytes = type_bytes(profile.world)
        self.profile_sha256 = sha256(canonical_bytes(record(profile))).hexdigest()
        self.proof = validate_proof(proof_root, proof)
        self.plan, self.bridge = shared_plan(profile, proof_root)
        self.proof_bytes = canonical_bytes(asdict(self.proof))
        self.plan_bytes = canonical_bytes(record(self.plan))
        self.pallet_jobs = {
            j.job_id: PalletJobState(j)
            for j in sorted(profile.jobs, key=lambda j: (j.ready_tick, j.job_id))
        }
        self.vehicle = PalletVehicleState(self.plan[0].start_pose)
        self.pallet_resources = resource_ids(profile, self.bridge)
        self.resource_bytes = canonical_bytes(record(self.pallet_resources))
        self.bridge_bytes = canonical_bytes(record(self.bridge))

        ledger = validate_whole_flow(profile.world, conveyor)
        self.receipt_subsystem = ReceiptSubsystem(profile.world.receipts)
        self.whole_subsystem = WholeHUSubsystem(profile.world, self.receipt_subsystem)
        self.pallet_subsystem = PalletSharedSubsystem(self)
        self.kernel = SimulationKernel(
            profile.world.receipts.flow,
            conveyor,
            ledger,
            on_tick_settled=on_tick_settled,
            subsystems=(
                self.receipt_subsystem,
                self.whole_subsystem,
                self.pallet_subsystem,
                *extra_subsystems,
            ),
        )
        self.token_bytes = canonical_bytes(
            record(tuple(u.token for u in self.ledger.contents(profile.hu_id).units))
        )
        self._check()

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

    def run(self, horizon_tick: int, end_tick: int) -> PalletSharedOutcome:
        check_authority(self)
        if type(horizon_tick) is not int or any(
            j.spec.ready_tick >= horizon_tick for j in self.pallet_jobs.values()
        ):
            raise ValueError("Every shared local PALLET offer must arrive strictly before H")
        if type(horizon_tick) is not int or any(
            o.spec.arrival_tick >= horizon_tick for o in self.whole_orders.values()
        ):
            raise ValueError("Every whole outbound arrival must be an integer within [0,H)")
        result = self.kernel.run(horizon_tick, end_tick)
        return PalletSharedOutcome(
            result.status,
            result.events,
            native(result.at_horizon),
            native(result.at_end),
            tuple(native(s) for s in result.checkpoints),
            self.bridge,
            geometry_proof=self.proof,
            profile_sha256=self.profile_sha256,
            requested_end_tick_limit=end_tick,
        )

    def _place_free(self, owner_id: str) -> bool:
        return self.kernel.place_free(owner_id)

    def _check(self) -> None:
        self.kernel.check()

    def _observe(self, tick: int) -> PalletSharedSnapshot:
        return native(self.kernel.observe(tick))

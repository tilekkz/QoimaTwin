"""Concurrent assignments must bind actual workers, carts and stock custody."""

from dataclasses import replace
from fractions import Fraction as F
from typing import Literal

import pytest

from app.v3.conveyor_models import ConveyorSource
from app.v3.coordinator_engine import CoordinatorEngine
from app.v3.coordinator_models import CoordinatorProfile
from app.v3.kernel.protocols import BaseSubsystem
from app.v3.simulation_kernel_types import KernelProtocol
from tests.v3.test_coordinator_multi_fixtures import multi_profile
from tests.v3.test_receipt_flow_fixtures import SECOND, receipt_conveyor

FaultKind = Literal["cart_lease", "cart_operation", "picker_assignment", "picked_tick", "cart_spec"]


class _FaultInjectionSubsystem(BaseSubsystem):
    def __init__(self, fault: FaultKind) -> None:
        self.fault = fault
        self.engine: CoordinatorEngine | None = None

    def on_check(self, kernel: KernelProtocol) -> bool:
        if kernel.tick == (87 if self.fault == "picked_tick" else 84) * SECOND:
            if self.fault == "cart_lease":
                del kernel.leases["cart:CART02"]
            elif self.fault == "cart_operation":
                kernel.carts["CART02"].operation = None
            elif self.fault == "picked_tick":
                assert self.engine is not None
                self.engine.unit_states["O2"].picked_tick = True
            elif self.fault == "cart_spec":
                cart = kernel.carts["CART02"]
                cart.spec = replace(cart.spec, width_m=F(".1"))
            else:
                kernel.workers["P02"].order_id = "O1"
        return False


class DamagedConcurrentWorld(CoordinatorEngine):
    def __init__(
        self,
        profile: CoordinatorProfile,
        conveyor: ConveyorSource,
        fault: FaultKind,
    ) -> None:
        self._injector = _FaultInjectionSubsystem(fault)
        super().__init__(profile, conveyor, extra_subsystems=(self._injector,))
        self._injector.engine = self


@pytest.mark.parametrize(
    "fault", ["cart_lease", "cart_operation", "picker_assignment", "picked_tick", "cart_spec"]
)
def test_concurrent_physical_assignment_cannot_drift(fault: FaultKind) -> None:
    engine = DamagedConcurrentWorld(
        multi_profile(candidate=False, two_carts=True), receipt_conveyor(), fault
    )
    with pytest.raises(RuntimeError):
        cap = (87 if fault == "picked_tick" else 84) * SECOND
        engine.run(cap, cap)

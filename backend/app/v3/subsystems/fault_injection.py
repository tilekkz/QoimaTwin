"""Deterministic fault injection plugin for stress-testing V3 control/resilience."""

from __future__ import annotations

import heapq
from dataclasses import dataclass
from typing import TYPE_CHECKING

from app.v3.kernel.protocols import BaseSubsystem

if TYPE_CHECKING:
    from app.v3.simulation_kernel_types import KernelProtocol


@dataclass(frozen=True, slots=True)
class FaultWindow:
    """Scheduled resource unavailability interval `[start_tick, end_tick)`."""

    resource_id: str
    start_tick: int
    end_tick: int
    reason: str = "injected_fault"

    def __post_init__(self) -> None:
        if not self.resource_id:
            raise ValueError("resource_id must be non-empty")
        if self.start_tick < 0 or self.end_tick <= self.start_tick:
            raise ValueError("Require 0 <= start_tick < end_tick")


class FaultInjectionSubsystem(BaseSubsystem):
    """Composable fault plugin blocking target slots/places across scheduled windows."""

    def __init__(self, *windows: FaultWindow) -> None:
        self.windows = tuple(windows)
        self._by_resource: dict[str, FaultWindow] = {w.resource_id: w for w in self.windows}
        self.active_faults: dict[str, FaultWindow] = {}
        self.triggered_count = 0
        self.cleared_count = 0

    def on_initial_calendar(self, kernel: KernelProtocol) -> None:
        for window in self.windows:
            heapq.heappush(kernel.pending, (window.start_tick, "fault_start", window.resource_id))
            heapq.heappush(kernel.pending, (window.end_tick, "fault_end", window.resource_id))

    def on_calendar_event(self, kernel: KernelProtocol, kind: str, key: str) -> bool:
        if kind == "fault_start":
            win = self._by_resource[key]
            self.active_faults[key] = win
            self.triggered_count += 1
            kernel.emit("fault_injected", f"fault:{key}")
            return True
        if kind == "fault_end":
            self.active_faults.pop(key, None)
            self.cleared_count += 1
            kernel.emit("fault_cleared", f"fault:{key}")
            return True
        return False

    def is_place_free(self, kernel: KernelProtocol, owner_id: str) -> bool:
        return owner_id not in self.active_faults


__all__ = ["FaultInjectionSubsystem", "FaultWindow"]

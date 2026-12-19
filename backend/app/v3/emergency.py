"""Unified global emergency-stop coordination across Control Mode and AMR fleet."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Protocol

if TYPE_CHECKING:
    from fastapi import FastAPI

    from app.v3.control_commands import ControlCommandStore


class FleetHaltProtocol(Protocol):
    """Minimal fleet adapter contract required by global emergency stop."""

    def halt_all_robots(self, *, reason: str) -> tuple[list[str], list[str]]: ...


def resolve_fleet_adapter(app: FastAPI) -> FleetHaltProtocol | None:
    """Resolve the mounted VDA 5050 fleet adapter from FastAPI app state, if present."""
    integrations = getattr(app.state, "integrations", None)
    adapter: FleetHaltProtocol | None = getattr(integrations, "fleet_adapter", None)
    return adapter


def trigger_global_emergency_stop(
    reason: str,
    actor: str,
    actor_role: str | None = None,
    *,
    control_store: ControlCommandStore | None = None,
    fleet_adapter: FleetHaltProtocol | None = None,
) -> dict[str, Any]:
    """Halt robots first, then atomically persist Control Mode E-STOP with best-effort audit."""
    halted: list[str] = []
    failed: list[str] = []
    if fleet_adapter is not None:
        halted, failed = fleet_adapter.halt_all_robots(reason=reason)
    control_state: dict[str, Any] | None = None
    if control_store is not None:
        control_state = control_store.trigger_emergency_stop(
            reason=reason, actor=actor, actor_role=actor_role
        )
    audit_ok = bool(control_state.get("audit_ok", True)) if control_state is not None else True
    payload: dict[str, Any] = dict(control_state) if control_state is not None else {}
    payload.update(
        {
            "control_emergency_stop": control_state,
            "fleet_available": fleet_adapter is not None,
            "halted_robots": halted,
            "failed_robots": failed,
            "audit_ok": audit_ok,
        }
    )
    return payload


__all__ = [
    "FleetHaltProtocol",
    "resolve_fleet_adapter",
    "trigger_global_emergency_stop",
]

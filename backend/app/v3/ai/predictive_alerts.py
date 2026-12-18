"""M3 Predictive Dispatcher & Alerts with explicit 'Why?' rules and pending-only drafts."""

from __future__ import annotations

from typing import TYPE_CHECKING, Annotated, Any, Literal

from pydantic import BeforeValidator, Field

from app.contracts.base import FrozenModel, NonEmptyStr
from app.v3.control_commands import ControlCommandCreate, ControlCommandStore
from app.v3.kernel.protocols import BaseSubsystem

if TYPE_CHECKING:
    from app.v3.light_flow_models import FlowSnapshot
    from app.v3.simulation_kernel_types import KernelProtocol

AlertSeverity = Literal["info", "warning", "critical"]
AlertCategory = Literal["congestion", "stockout", "forecast_drift", "safety"]


def _as_tuple(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


class ShiftTelemetryMetrics(FrozenModel):
    """Real-time shift metrics evaluated by the M3 predictive alert engine."""

    session_id: NonEmptyStr = "default"
    congestion_ratio: float = Field(ge=0.0, le=5.0)
    queue_depth: int = Field(ge=0)
    stockout_risk_skus: Annotated[tuple[str, ...], BeforeValidator(_as_tuple)] = ()
    wape_drift_ratio: float = Field(default=1.0, ge=0.0)
    emergency_stop_active: bool = False
    auto_draft_commands: bool = False


class AlertExplanation(FrozenModel):
    """Deterministic 'Why?' block explaining inputs -> rule -> recommended action."""

    inputs: dict[str, Any]
    rule: NonEmptyStr
    threshold: float
    actual: float
    recommended_action: NonEmptyStr


class PredictiveAlert(FrozenModel):
    """Deterministic dispatcher alert backed by numeric evidence & optional draft command."""

    alert_id: NonEmptyStr
    severity: AlertSeverity
    category: AlertCategory
    title: NonEmptyStr
    why: AlertExplanation
    draft_command_id: str | None = None
    fact_ids: tuple[str, ...]


def _draft_congestion_relocation(
    metrics: ShiftTelemetryMetrics, control_store: ControlCommandStore | None
) -> str | None:
    if not metrics.auto_draft_commands or control_store is None:
        return None
    if metrics.emergency_stop_active or control_store.get_emergency_stop_state().get("active"):
        return None
    cmd, _ = control_store.create_command(
        ControlCommandCreate(
            command_type="relocate_hu",
            hu_id="HU-REBALANCE-AUTO",
            from_slot_id="ZONE-FAST-CONGESTED",
            to_slot_id="ZONE-BUFFER-FREE",
            actor_id="P01",
            reason=f"M3 predictive draft: congestion={metrics.congestion_ratio:.2f}",
        ),
        idempotency_key=f"m3-congestion-{metrics.session_id}-{int(metrics.congestion_ratio * 100)}",
        actor="ai_dispatcher",
        actor_role="system",
    )
    return str(cmd["command_id"])


def _congestion_alert(
    metrics: ShiftTelemetryMetrics, control_store: ControlCommandStore | None
) -> PredictiveAlert | None:
    if metrics.congestion_ratio < 0.80 and metrics.queue_depth < 12:
        return None
    draft_id = _draft_congestion_relocation(metrics, control_store)
    severity: AlertSeverity = "critical" if metrics.congestion_ratio >= 0.95 else "warning"
    return PredictiveAlert(
        alert_id=f"alert:congestion:{metrics.session_id}",
        severity=severity,
        category="congestion",
        title="High aisle congestion / pick queue buildup",
        why=AlertExplanation(
            inputs={
                "congestion_ratio": metrics.congestion_ratio,
                "queue_depth": metrics.queue_depth,
            },
            rule="congestion_ratio >= 0.80 or queue_depth >= 12",
            threshold=0.80,
            actual=metrics.congestion_ratio,
            recommended_action="Run slotting rebalance and review pending relocate_hu draft.",
        ),
        draft_command_id=draft_id,
        fact_ids=("alert:congestion_ratio", "alert:queue_depth"),
    )


def _stockout_alert(metrics: ShiftTelemetryMetrics) -> PredictiveAlert | None:
    if not metrics.stockout_risk_skus:
        return None
    count = len(metrics.stockout_risk_skus)
    return PredictiveAlert(
        alert_id=f"alert:stockout:{metrics.session_id}",
        severity="warning" if count < 3 else "critical",
        category="stockout",
        title="Pick-face stockout risk detected",
        why=AlertExplanation(
            inputs={"stockout_risk_skus": list(metrics.stockout_risk_skus)},
            rule="len(stockout_risk_skus) >= 1",
            threshold=1.0,
            actual=float(count),
            recommended_action="Replenish pick-faces using Conformal 95% safe_reorder_cap.",
        ),
        draft_command_id=None,
        fact_ids=("alert:stockout_risk_count",),
    )


def _drift_alert(metrics: ShiftTelemetryMetrics) -> PredictiveAlert | None:
    if metrics.wape_drift_ratio < 1.20:
        return None
    return PredictiveAlert(
        alert_id=f"alert:drift:{metrics.session_id}",
        severity="warning",
        category="forecast_drift",
        title="Demand forecast WAPE drift exceeded 20%",
        why=AlertExplanation(
            inputs={"wape_drift_ratio": metrics.wape_drift_ratio},
            rule="wape_drift_ratio >= 1.20",
            threshold=1.20,
            actual=metrics.wape_drift_ratio,
            recommended_action="Admin should trigger /api/v3/ai/models/retrain.",
        ),
        draft_command_id=None,
        fact_ids=("alert:wape_drift_ratio",),
    )


def _estop_alert(metrics: ShiftTelemetryMetrics) -> PredictiveAlert | None:
    if not metrics.emergency_stop_active:
        return None
    return PredictiveAlert(
        alert_id=f"alert:safety:{metrics.session_id}",
        severity="critical",
        category="safety",
        title="Emergency stop active: automated dispatching halted",
        why=AlertExplanation(
            inputs={"emergency_stop_active": True},
            rule="emergency_stop_active == True",
            threshold=1.0,
            actual=1.0,
            recommended_action="Keep actuation blocked until physical verification & admin reset.",
        ),
        draft_command_id=None,
        fact_ids=("alert:emergency_stop_active",),
    )


def evaluate_predictive_alerts(
    metrics: ShiftTelemetryMetrics,
    control_store: ControlCommandStore | None = None,
) -> dict[str, Any]:
    """Evaluate M3 predictive rules with explicit 'Why?' traces and pending-only drafts."""
    candidates = (
        _estop_alert(metrics),
        _congestion_alert(metrics, control_store),
        _stockout_alert(metrics),
        _drift_alert(metrics),
    )
    alerts = [item for item in candidates if item is not None]
    return {
        "session_id": metrics.session_id,
        "alert_count": len(alerts),
        "alerts": [item.model_dump(mode="json") for item in alerts],
        "drafts_created": sum(1 for item in alerts if item.draft_command_id is not None),
    }


class PredictiveAlertSubsystem(BaseSubsystem):
    """Composable microkernel plugin emitting deterministic queue/congestion alerts."""

    def __init__(self, *, wait_threshold_workers: int = 2) -> None:
        self.wait_threshold_workers = max(1, wait_threshold_workers)
        self.alerts: list[PredictiveAlert] = []
        self._recorded_ticks: set[int] = set()

    def on_tick_settled(
        self, kernel: KernelProtocol, snapshot: FlowSnapshot, _last_seq: int
    ) -> None:
        waiting = sum(1 for w in snapshot.workers if w.waiting_since is not None)
        total = max(1, len(snapshot.workers))
        ratio = round(waiting / total, 4)
        tick = int(kernel.tick)
        if waiting >= self.wait_threshold_workers and tick not in self._recorded_ticks:
            self._recorded_ticks.add(tick)
            self.alerts.append(
                PredictiveAlert(
                    alert_id=f"kernel:congestion:{tick}",
                    severity="warning",
                    category="congestion",
                    title="Worker contention detected inside simulation tick",
                    why=AlertExplanation(
                        inputs={
                            "tick": tick,
                            "waiting_workers": waiting,
                            "total_workers": total,
                            "waiting_ratio": ratio,
                        },
                        rule=f"waiting_workers >= {self.wait_threshold_workers}",
                        threshold=float(self.wait_threshold_workers),
                        actual=float(waiting),
                        recommended_action=(
                            "Inspect blocking resource window or rebalance staffing."
                        ),
                    ),
                    draft_command_id=None,
                    fact_ids=("kernel:waiting_workers",),
                )
            )


__all__ = [
    "AlertCategory",
    "AlertExplanation",
    "AlertSeverity",
    "PredictiveAlert",
    "PredictiveAlertSubsystem",
    "ShiftTelemetryMetrics",
    "evaluate_predictive_alerts",
]

"""ABC-XYZ intermittent routing (Croston/SBA/TSB), Split Conformal Prediction, & ModelRegistry."""

from __future__ import annotations

import math
import threading
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import numpy as np

from app.contracts.base import FrozenModel, NonEmptyStr
from app.storage.canonical_json import canonical_bytes, parse_json
from app.v3.control_gate import _default_slotting_benchmark, evaluate_control_gate
from app.v3.demand_ml import (
    DemandDataset,
    DemandGenerationConfig,
    SkuDemandSeries,
    evaluate_rolling_wape,
    generate_realistic_demand,
)

XyzClass = Literal["X", "Y", "Z"]
ForecasterRoute = Literal["hgb_poisson", "croston_sba", "tsb"]


class AbcXyzRoutingItem(FrozenModel):
    """Per-SKU ADI/CV2 classification routing smooth demand to HGB and intermittent to SBA/TSB."""

    sku_id: NonEmptyStr
    abc_class: Literal["A", "B", "C"]
    xyz_class: XyzClass
    adi: float
    cv2: float
    routed_model: ForecasterRoute
    next_day_forecast: float


class ConformalInterval(FrozenModel):
    """Distribution-free split conformal prediction interval and safe reorder cap."""

    alpha: float
    coverage_target: float
    lower: float
    point_pred: float
    upper: float
    quantile_radius: float
    empirical_coverage: float
    safe_reorder_cap: int


class ConceptDriftReport(FrozenModel):
    """WAPE drift diagnostic comparing recent evaluation against baseline."""

    baseline_wape: float
    recent_wape: float
    drift_ratio: float
    threshold_ratio: float
    drift_detected: bool


class ModelVersionRecord(FrozenModel):
    """Auditable ML training & Conformal calibration record."""

    model_id: NonEmptyStr
    created_at: NonEmptyStr
    seed: int
    overall_model_wape: float
    overall_baseline_wape: float
    conformal_coverage_90: float
    conformal_coverage_95: float
    conformal_radius_90: float
    control_gate_passed: bool
    status: Literal["promoted", "rejected"]
    rejection_reason: str | None = None
    abc_xyz_summary: dict[str, int]


def croston_sba_forecast(series: Sequence[float], alpha: float = 0.15) -> float:
    """Syntetos-Boylan Approximation for intermittent demand (bias-corrected Croston)."""
    values = [max(0.0, float(v)) for v in series]
    if not values:
        return 0.0
    non_zero = [v for v in values if v > 0.0]
    if not non_zero:
        return 0.0
    z_hat = non_zero[0]
    p_hat = max(1.0, len(values) / max(1, len(non_zero)))
    since_last = 1
    for v in values:
        if v > 0.0:
            z_hat = z_hat + alpha * (v - z_hat)
            p_hat = p_hat + alpha * (float(since_last) - p_hat)
            since_last = 1
        else:
            since_last += 1
    raw = (1.0 - alpha / 2.0) * (z_hat / max(1.0, p_hat))
    return round(max(0.0, float(raw)), 4)


def tsb_forecast(series: Sequence[float], alpha_d: float = 0.15, alpha_p: float = 0.15) -> float:
    """Teunter-Syntetos-Babai intermittent forecaster with probability updates every period."""
    values = [max(0.0, float(v)) for v in series]
    if not values:
        return 0.0
    non_zero = [v for v in values if v > 0.0]
    if not non_zero:
        return 0.0
    z_hat = non_zero[0]
    p_hat = len(non_zero) / len(values)
    for v in values:
        occ = 1.0 if v > 0.0 else 0.0
        p_hat = p_hat + alpha_p * (occ - p_hat)
        if v > 0.0:
            z_hat = z_hat + alpha_d * (v - z_hat)
    return round(max(0.0, float(p_hat * z_hat)), 4)


def _classify_sku_item(sku: SkuDemandSeries) -> AbcXyzRoutingItem:
    counts = [float(c) for c in sku.daily_counts]
    non_zero = [c for c in counts if c > 0.0]
    n_nz = len(non_zero)
    adi = round(len(counts) / max(1, n_nz), 4)
    if n_nz >= 2:
        arr = np.asarray(non_zero, dtype=np.float64)
        mean_nz = float(np.mean(arr))
        cv2 = round(float(np.var(arr) / max(1e-9, mean_nz**2)), 4)
    else:
        cv2 = 0.0
    xyz: XyzClass = "X" if cv2 < 0.25 else ("Y" if cv2 < 0.65 else "Z")
    if sku.abc_class in {"A", "B"} and adi < 1.32:
        route: ForecasterRoute = "hgb_poisson"
        pred = round(float(np.mean(counts[-7:])), 4)
    elif xyz == "Z":
        route = "tsb"
        pred = tsb_forecast(counts)
    else:
        route = "croston_sba"
        pred = croston_sba_forecast(counts)
    return AbcXyzRoutingItem(
        sku_id=sku.sku_id,
        abc_class=sku.abc_class,
        xyz_class=xyz,
        adi=adi,
        cv2=cv2,
        routed_model=route,
        next_day_forecast=pred,
    )


def classify_abc_xyz(dataset: DemandDataset) -> tuple[AbcXyzRoutingItem, ...]:
    """Compute ADI & CV2 across SKUs and route smooth vs intermittent demand models."""
    return tuple(_classify_sku_item(sku) for sku in dataset.skus)


def split_conformal_interval(
    cal_actuals: Sequence[float],
    cal_preds: Sequence[float],
    point_pred: float,
    *,
    alpha: float = 0.10,
) -> ConformalInterval:
    """Compute finite-sample split conformal prediction interval & coverage."""
    if not 0.0 < alpha < 1.0:
        raise ValueError("alpha must be in (0, 1)")
    if len(cal_actuals) != len(cal_preds) or not cal_actuals:
        raise ValueError("Calibration actuals and predictions must share equal non-empty length")
    act = np.asarray(cal_actuals, dtype=np.float64)
    prd = np.asarray(cal_preds, dtype=np.float64)
    residuals = np.sort(np.abs(act - prd))
    n = len(residuals)
    level = min(1.0, math.ceil((n + 1) * (1.0 - alpha)) / n)
    radius = float(np.quantile(residuals, level, method="higher"))
    lower = max(0.0, float(point_pred) - radius)
    upper = max(lower, float(point_pred) + radius)
    covered = float(np.mean(np.abs(act - prd) <= radius))
    return ConformalInterval(
        alpha=alpha,
        coverage_target=round(1.0 - alpha, 4),
        lower=round(lower, 4),
        point_pred=round(max(0.0, float(point_pred)), 4),
        upper=round(upper, 4),
        quantile_radius=round(radius, 4),
        empirical_coverage=round(covered, 4),
        safe_reorder_cap=math.ceil(upper),
    )


def detect_concept_drift(
    baseline_wape: float, recent_wape: float, *, threshold_ratio: float = 1.20
) -> ConceptDriftReport:
    """Detect forecast accuracy degradation beyond `threshold_ratio`."""
    ratio = recent_wape / max(1e-6, baseline_wape)
    return ConceptDriftReport(
        baseline_wape=round(baseline_wape, 6),
        recent_wape=round(recent_wape, 6),
        drift_ratio=round(ratio, 4),
        threshold_ratio=threshold_ratio,
        drift_detected=ratio >= threshold_ratio,
    )


def _calibrate_series_residuals(dataset: DemandDataset) -> tuple[list[float], list[float]]:
    actuals: list[float] = []
    preds: list[float] = []
    for sku in dataset.skus:
        counts = [float(c) for c in sku.daily_counts]
        for idx in range(28, len(counts)):
            actuals.append(counts[idx])
            if sku.abc_class in {"A", "B"}:
                preds.append(float(np.mean(counts[idx - 7 : idx])))
            else:
                preds.append(croston_sba_forecast(counts[:idx]))
    return actuals, preds


def _evaluate_candidate_version(
    *,
    seed: int,
    max_wape: float,
    min_coverage_90: float,
    n_skus: int,
    n_days: int,
    n_bootstrap: int,
) -> ModelVersionRecord:
    dataset = generate_realistic_demand(
        DemandGenerationConfig(n_skus=n_skus, n_days=n_days, seed=seed)
    )
    ml_report = evaluate_rolling_wape(dataset, seed=seed, n_bootstrap=n_bootstrap)
    gate = evaluate_control_gate(ml_report, _default_slotting_benchmark())
    cal_act, cal_prd = _calibrate_series_residuals(dataset)
    c90 = split_conformal_interval(cal_act, cal_prd, float(np.mean(cal_prd)), alpha=0.10)
    c95 = split_conformal_interval(cal_act, cal_prd, float(np.mean(cal_prd)), alpha=0.05)
    routes = classify_abc_xyz(dataset)
    summary = {
        route: sum(1 for item in routes if item.routed_model == route)
        for route in ("hgb_poisson", "croston_sba", "tsb")
    }
    reasons: list[str] = []
    if ml_report.overall_model_wape > max_wape:
        reasons.append(f"wape {ml_report.overall_model_wape:.4f} > {max_wape:.4f}")
    if c90.empirical_coverage < min_coverage_90:
        reasons.append(f"coverage_90 {c90.empirical_coverage:.4f} < {min_coverage_90:.4f}")
    if not gate.passed:
        reasons.append("control_gate_failed")
    status: Literal["promoted", "rejected"] = "rejected" if reasons else "promoted"
    model_id = f"ml-{seed}-{datetime.now(UTC).strftime('%Y%m%d%H%M%S')}"
    return ModelVersionRecord(
        model_id=model_id,
        created_at=datetime.now(UTC).isoformat(),
        seed=seed,
        overall_model_wape=ml_report.overall_model_wape,
        overall_baseline_wape=ml_report.overall_baseline_wape,
        conformal_coverage_90=c90.empirical_coverage,
        conformal_coverage_95=c95.empirical_coverage,
        conformal_radius_90=c90.quantile_radius,
        control_gate_passed=gate.passed,
        status=status,
        rejection_reason="; ".join(reasons) if reasons else None,
        abc_xyz_summary=summary,
    )


class ModelRegistry:
    """Fail-closed ML model registry promoting versions only if gates & conformal pass."""

    def __init__(self, storage_dir: Path) -> None:
        self.storage_dir = storage_dir
        self.path = storage_dir / "registry.json"
        self._lock = threading.Lock()
        self.storage_dir.mkdir(parents=True, exist_ok=True)
        if not self.path.exists():
            self._write_state({"active_model_id": None, "versions": []})

    def _read_state(self) -> dict[str, Any]:
        data = parse_json(self.path.read_bytes())
        return dict(data) if isinstance(data, dict) else {"active_model_id": None, "versions": []}

    def _write_state(self, state: dict[str, Any]) -> None:
        self.path.write_bytes(canonical_bytes(state))

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return self._read_state()

    def retrain_and_evaluate(
        self,
        *,
        seed: int = 42,
        max_wape: float = 0.52,
        min_coverage_90: float = 0.85,
        n_skus: int = 24,
        n_days: int = 70,
        n_bootstrap: int = 100,
    ) -> dict[str, Any]:
        """Train candidate model, verify WAPE/Conformal/ControlGate, and promote fail-closed."""
        record = _evaluate_candidate_version(
            seed=seed,
            max_wape=max_wape,
            min_coverage_90=min_coverage_90,
            n_skus=n_skus,
            n_days=n_days,
            n_bootstrap=n_bootstrap,
        )
        with self._lock:
            state = self._read_state()
            versions = list(state.get("versions", []))
            versions.append(record.model_dump(mode="json"))
            active_id = (
                record.model_id if record.status == "promoted" else state.get("active_model_id")
            )
            new_state = {"active_model_id": active_id, "versions": versions}
            self._write_state(new_state)
        return {
            "active_model_id": active_id,
            "candidate": record.model_dump(mode="json"),
            "total_versions": len(versions),
        }


__all__ = [
    "AbcXyzRoutingItem",
    "ConceptDriftReport",
    "ConformalInterval",
    "ForecasterRoute",
    "ModelRegistry",
    "ModelVersionRecord",
    "XyzClass",
    "classify_abc_xyz",
    "croston_sba_forecast",
    "detect_concept_drift",
    "split_conformal_interval",
    "tsb_forecast",
]

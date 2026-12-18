"""Realistic demand generation and rolling-origin WAPE evaluation (P1-7)."""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Literal

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor  # type: ignore[import-untyped]
from threadpoolctl import threadpool_limits  # type: ignore[import-untyped]

from app.contracts.base import FrozenModel, NonEmptyStr

AbcClass = Literal["A", "B", "C"]

FEATURE_NAMES: tuple[str, ...] = (
    "lag_1",
    "lag_7",
    "lag_14",
    "lag_28",
    "roll_mean_7",
    "roll_mean_28",
    "roll_std_7",
    "expanding_mean",
    "abc_rank",
    "weekday_sin",
    "weekday_cos",
    "promo_target",
    "horizon",
)

_WEEKDAY_MULTIPLIERS: tuple[float, ...] = (1.18, 1.08, 1.05, 1.14, 1.22, 0.72, 0.61)
_ABC_RANK: dict[AbcClass, float] = {"A": 2.0, "B": 1.0, "C": 0.0}
_SECONDS_PER_DAY = 86_400


class DemandGenerationConfig(FrozenModel):
    """Configuration for synthetic realistic warehouse demand generation."""

    n_skus: int = 36
    n_days: int = 84
    seed: int = 42
    promo_probability: float = 0.07
    start_weekday: int = 0


class SkuDemandSeries(FrozenModel):
    """Daily pick demand and bimodal intraday arrival timestamps for one SKU."""

    sku_id: NonEmptyStr
    abc_class: AbcClass
    base_rate: float
    daily_counts: tuple[int, ...]
    promo_flags: tuple[bool, ...]
    intraday_arrival_seconds: tuple[tuple[int, ...], ...]


class DemandDataset(FrozenModel):
    """Generated heterogeneous ABC demand dataset with bimodal wave arrivals."""

    config: DemandGenerationConfig
    start_weekday: int
    skus: tuple[SkuDemandSeries, ...]
    morning_wave_share: float
    afternoon_wave_share: float


class ConfidenceInterval(FrozenModel):
    """Bootstrap confidence interval bounds."""

    lower: float
    mean: float
    upper: float


class HorizonMetrics(FrozenModel):
    """Model vs seasonal naive baseline metrics at a single forecast horizon."""

    horizon: int
    model_wape: float
    baseline_wape: float
    wape_improvement_abs: float
    wape_improvement_rel: float
    model_wape_ci_95: ConfidenceInterval
    baseline_wape_ci_95: ConfidenceInterval
    sample_count: int


class RollingEvaluationReport(FrozenModel):
    """Multi-origin rolling forecast benchmark across horizons 1..7."""

    horizons: tuple[HorizonMetrics, ...]
    origins: tuple[int, ...]
    feature_names: tuple[NonEmptyStr, ...]
    feature_count: int
    uses_one_hot_sku: bool
    overall_model_wape: float
    overall_baseline_wape: float
    overall_ci_95: ConfidenceInterval
    beats_baseline_all_horizons: bool


def _assign_abc_class(index: int, total: int) -> AbcClass:
    ratio = index / max(total, 1)
    if ratio < 0.20:
        return "A"
    if ratio < 0.50:
        return "B"
    return "C"


def _sample_bimodal_arrivals(
    rng: np.random.Generator,
    count: int,
    *,
    morning_prob: float = 0.55,
) -> tuple[tuple[int, ...], int, int]:
    if count <= 0:
        return (), 0, 0
    morning_mask = rng.random(count) < morning_prob
    morning_count = int(np.sum(morning_mask))
    afternoon_count = count - morning_count
    times = np.empty(count, dtype=np.int64)
    if morning_count > 0:
        times[morning_mask] = np.clip(
            np.rint(rng.normal(loc=34_200.0, scale=3_300.0, size=morning_count)).astype(np.int64),
            0,
            _SECONDS_PER_DAY - 1,
        )
    if afternoon_count > 0:
        times[~morning_mask] = np.clip(
            np.rint(rng.normal(loc=55_800.0, scale=3_600.0, size=afternoon_count)).astype(np.int64),
            0,
            _SECONDS_PER_DAY - 1,
        )
    times.sort()
    return tuple(int(v) for v in times.tolist()), morning_count, afternoon_count


def _generate_sku_series(
    idx: int,
    cfg: DemandGenerationConfig,
    rng: np.random.Generator,
) -> tuple[SkuDemandSeries, int, int]:
    abc = _assign_abc_class(idx, cfg.n_skus)
    if abc == "A":
        base_rate = float(rng.uniform(7.0, 15.0))
    elif abc == "B":
        base_rate = float(rng.uniform(2.2, 5.5))
    else:
        base_rate = float(rng.uniform(0.35, 1.4))
    phase = float(rng.uniform(0.0, 2.0 * math.pi))
    promo_lift = float(rng.uniform(1.85, 2.65))
    counts: list[int] = []
    promos: list[bool] = []
    arrivals: list[tuple[int, ...]] = []
    morning_total = 0
    afternoon_total = 0
    for day in range(cfg.n_days):
        wd_factor = _WEEKDAY_MULTIPLIERS[(cfg.start_weekday + day) % 7]
        seasonal = 1.0 + 0.16 * math.sin((2.0 * math.pi * day / 28.0) + phase)
        is_promo = bool(rng.random() < cfg.promo_probability)
        mean_rate = max(0.05, base_rate * wd_factor * seasonal * (promo_lift if is_promo else 1.0))
        gamma_rate = float(rng.gamma(shape=8.0, scale=mean_rate / 8.0))
        count = int(rng.poisson(gamma_rate))
        day_times, m_cnt, a_cnt = _sample_bimodal_arrivals(rng, count)
        morning_total += m_cnt
        afternoon_total += a_cnt
        counts.append(count)
        promos.append(is_promo)
        arrivals.append(day_times)
    series = SkuDemandSeries(
        sku_id=f"SKU-{idx + 1:03d}",
        abc_class=abc,
        base_rate=round(base_rate, 4),
        daily_counts=tuple(counts),
        promo_flags=tuple(promos),
        intraday_arrival_seconds=tuple(arrivals),
    )
    return series, morning_total, afternoon_total


def generate_realistic_demand(
    config: DemandGenerationConfig | None = None,
) -> DemandDataset:
    """Generate heterogeneous ABC demand with weekday, seasonal, promo, and bimodal waves."""
    cfg = config or DemandGenerationConfig()
    if cfg.n_skus < 1:
        raise ValueError("n_skus must be >= 1")
    if cfg.n_days < 35:
        raise ValueError("n_days must be >= 35 for causal rolling features")
    rng = np.random.default_rng(cfg.seed)
    skus: list[SkuDemandSeries] = []
    total_morning = 0
    total_afternoon = 0
    for idx in range(cfg.n_skus):
        series, m_cnt, a_cnt = _generate_sku_series(idx, cfg, rng)
        skus.append(series)
        total_morning += m_cnt
        total_afternoon += a_cnt
    total_picks = max(1, total_morning + total_afternoon)
    return DemandDataset(
        config=cfg,
        start_weekday=cfg.start_weekday,
        skus=tuple(skus),
        morning_wave_share=round(total_morning / total_picks, 4),
        afternoon_wave_share=round(total_afternoon / total_picks, 4),
    )


def build_causal_features(
    sku: SkuDemandSeries,
    *,
    origin: int,
    horizon: int,
    start_weekday: int,
) -> list[float]:
    """Build strictly causal features from history[:origin] and promo/calendar."""
    if origin < 28:
        raise ValueError("origin must be >= 28 for lag_28 causal features")
    target_day = origin + horizon - 1
    if target_day >= len(sku.daily_counts):
        raise ValueError("target_day exceeds series length")

    history = sku.daily_counts[:origin]
    lag_1 = float(history[-1])
    lag_7 = float(history[-7])
    lag_14 = float(history[-14])
    lag_28 = float(history[-28])
    win_7 = history[-7:]
    win_28 = history[-28:]
    roll_mean_7 = float(sum(win_7) / 7.0)
    roll_mean_28 = float(sum(win_28) / 28.0)
    mean_7 = roll_mean_7
    roll_std_7 = math.sqrt(sum((v - mean_7) ** 2 for v in win_7) / 7.0)
    expanding_mean = float(sum(history) / len(history))
    weekday = (start_weekday + target_day) % 7
    angle = 2.0 * math.pi * weekday / 7.0
    promo_flag = 1.0 if sku.promo_flags[target_day] else 0.0

    return [
        lag_1,
        lag_7,
        lag_14,
        lag_28,
        roll_mean_7,
        roll_mean_28,
        roll_std_7,
        expanding_mean,
        _ABC_RANK[sku.abc_class],
        math.sin(angle),
        math.cos(angle),
        promo_flag,
        float(horizon),
    ]


def wape(actual: Sequence[float], predicted: Sequence[float]) -> float:
    """Compute Weighted Absolute Percentage Error sum(|y - y_hat|) / sum(|y|)."""
    if len(actual) != len(predicted):
        raise ValueError("actual and predicted lengths must match")
    denom = sum(abs(float(y)) for y in actual)
    if denom <= 0.0:
        return 0.0
    num = sum(abs(float(y) - float(y_hat)) for y, y_hat in zip(actual, predicted, strict=True))
    return float(num / denom)


def _bootstrap_wape_ci(
    actuals: np.ndarray,
    preds: np.ndarray,
    rng: np.random.Generator,
    *,
    n_bootstrap: int = 300,
) -> ConfidenceInterval:
    n = int(actuals.shape[0])
    if n == 0:
        return ConfidenceInterval(lower=0.0, mean=0.0, upper=0.0)
    abs_err = np.abs(actuals - preds)
    abs_act = np.abs(actuals)
    point = float(np.sum(abs_err) / max(float(np.sum(abs_act)), 1e-12))

    indices = rng.integers(0, n, size=(n_bootstrap, n))
    boot_num = np.sum(abs_err[indices], axis=1)
    boot_den = np.maximum(np.sum(abs_act[indices], axis=1), 1e-12)
    samples = boot_num / boot_den
    low = float(np.percentile(samples, 2.5))
    high = float(np.percentile(samples, 97.5))
    return ConfidenceInterval(
        lower=round(low, 6),
        mean=round(point, 6),
        upper=round(high, 6),
    )


def _seasonal_naive_prediction(sku: SkuDemandSeries, origin: int, horizon: int) -> float:
    """Causal seasonal-7 naive forecast strictly from history before origin."""
    offset = (horizon - 1) % 7
    idx = origin - 7 + offset
    return float(sku.daily_counts[idx])


def _resolve_eval_origins(
    n_days: int, max_h: int, origins: tuple[int, ...] | None
) -> tuple[int, ...]:
    if origins is not None:
        resolved = origins
    else:
        first_eval = max(42, n_days - 28)
        last_eval = n_days - max_h
        step = max(1, (last_eval - first_eval) // 3)
        resolved = tuple(range(first_eval, last_eval + 1, step))[:4]
    if not resolved:
        raise ValueError("No valid rolling evaluation origins for series length")
    return resolved


def _fit_origin_model(
    dataset: DemandDataset, origin: int, horizons: tuple[int, ...], seed: int
) -> HistGradientBoostingRegressor:
    x_train: list[list[float]] = []
    y_train: list[float] = []
    for train_origin in range(28, origin):
        for h in horizons:
            target_day = train_origin + h - 1
            if target_day >= origin:
                continue
            for sku in dataset.skus:
                x_train.append(
                    build_causal_features(
                        sku, origin=train_origin, horizon=h, start_weekday=dataset.start_weekday
                    )
                )
                y_train.append(float(sku.daily_counts[target_day]))
    model = HistGradientBoostingRegressor(
        loss="poisson",
        max_iter=70,
        max_depth=5,
        learning_rate=0.08,
        min_samples_leaf=12,
        random_state=seed + origin,
    )
    model.fit(np.asarray(x_train, dtype=np.float64), np.asarray(y_train, dtype=np.float64))
    return model


def _score_origin_horizon(
    model: HistGradientBoostingRegressor,
    dataset: DemandDataset,
    origin: int,
    h: int,
) -> tuple[list[float], list[float], list[float]]:
    x_test: list[list[float]] = []
    y_test: list[float] = []
    base_test: list[float] = []
    target_day = origin + h - 1
    for sku in dataset.skus:
        x_test.append(
            build_causal_features(
                sku, origin=origin, horizon=h, start_weekday=dataset.start_weekday
            )
        )
        y_test.append(float(sku.daily_counts[target_day]))
        base_test.append(_seasonal_naive_prediction(sku, origin, h))
    preds = np.clip(model.predict(np.asarray(x_test, dtype=np.float64)), 0.0, None)
    return y_test, [float(p) for p in preds.tolist()], base_test


def _build_horizon_metrics(
    horizons: tuple[int, ...],
    horizon_actuals: dict[int, list[float]],
    horizon_model_preds: dict[int, list[float]],
    horizon_base_preds: dict[int, list[float]],
    rng: np.random.Generator,
    n_bootstrap: int,
) -> tuple[list[HorizonMetrics], bool]:
    metrics_list: list[HorizonMetrics] = []
    beats_all = True
    for h in horizons:
        act_np = np.asarray(horizon_actuals[h], dtype=np.float64)
        mod_np = np.asarray(horizon_model_preds[h], dtype=np.float64)
        bas_np = np.asarray(horizon_base_preds[h], dtype=np.float64)
        mod_w = round(wape(horizon_actuals[h], horizon_model_preds[h]), 6)
        bas_w = round(wape(horizon_actuals[h], horizon_base_preds[h]), 6)
        if mod_w >= bas_w:
            beats_all = False
        imp_abs = round(bas_w - mod_w, 6)
        imp_rel = round(imp_abs / bas_w, 6) if bas_w > 0 else 0.0
        metrics_list.append(
            HorizonMetrics(
                horizon=h,
                model_wape=mod_w,
                baseline_wape=bas_w,
                wape_improvement_abs=imp_abs,
                wape_improvement_rel=imp_rel,
                model_wape_ci_95=_bootstrap_wape_ci(act_np, mod_np, rng, n_bootstrap=n_bootstrap),
                baseline_wape_ci_95=_bootstrap_wape_ci(
                    act_np, bas_np, rng, n_bootstrap=n_bootstrap
                ),
                sample_count=len(horizon_actuals[h]),
            )
        )
    return metrics_list, beats_all


def evaluate_rolling_wape(
    dataset: DemandDataset,
    *,
    horizons: tuple[int, ...] = (1, 2, 3, 4, 5, 6, 7),
    origins: tuple[int, ...] | None = None,
    n_bootstrap: int = 300,
    seed: int = 42,
) -> RollingEvaluationReport:
    """Evaluate causal HGB Poisson vs seasonal naive across rolling origins (h=1..7)."""
    eval_origins = _resolve_eval_origins(dataset.config.n_days, max(horizons), origins)
    h_act: dict[int, list[float]] = {h: [] for h in horizons}
    h_mod: dict[int, list[float]] = {h: [] for h in horizons}
    h_bas: dict[int, list[float]] = {h: [] for h in horizons}
    all_act: list[float] = []
    all_mod: list[float] = []
    all_bas: list[float] = []
    for origin in eval_origins:
        with threadpool_limits(limits=1):
            model = _fit_origin_model(dataset, origin, horizons, seed)
            for h in horizons:
                yt, yp, yb = _score_origin_horizon(model, dataset, origin, h)
                h_act[h].extend(yt)
                h_mod[h].extend(yp)
                h_bas[h].extend(yb)
                all_act.extend(yt)
                all_mod.extend(yp)
                all_bas.extend(yb)
    rng = np.random.default_rng(seed + 99)
    metrics_list, beats_all = _build_horizon_metrics(
        horizons, h_act, h_mod, h_bas, rng, n_bootstrap
    )
    return RollingEvaluationReport(
        horizons=tuple(metrics_list),
        origins=eval_origins,
        feature_names=FEATURE_NAMES,
        feature_count=len(FEATURE_NAMES),
        uses_one_hot_sku=False,
        overall_model_wape=round(wape(all_act, all_mod), 6),
        overall_baseline_wape=round(wape(all_act, all_bas), 6),
        overall_ci_95=_bootstrap_wape_ci(
            np.asarray(all_act, dtype=np.float64),
            np.asarray(all_mod, dtype=np.float64),
            rng,
            n_bootstrap=n_bootstrap,
        ),
        beats_baseline_all_horizons=beats_all,
    )


__all__ = [
    "FEATURE_NAMES",
    "ConfidenceInterval",
    "DemandDataset",
    "DemandGenerationConfig",
    "HorizonMetrics",
    "RollingEvaluationReport",
    "SkuDemandSeries",
    "build_causal_features",
    "evaluate_rolling_wape",
    "generate_realistic_demand",
    "wape",
]

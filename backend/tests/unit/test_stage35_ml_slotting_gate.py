"""Stage 3.5 tests: P1-7 demand/rolling WAPE, P1-8 slotting, and ControlGate."""

from __future__ import annotations

from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from app.api import create_app
from app.api.auth import (
    ROLE_ADMIN,
    ROLE_OPERATOR,
    ROLE_VIEWER,
    AuthConfig,
    UserCredential,
    hash_password,
)
from app.v3.control_gate import (
    ControlGateThresholds,
    evaluate_control_gate,
)
from app.v3.demand_ml import (
    DemandGenerationConfig,
    build_causal_features,
    evaluate_rolling_wape,
    generate_realistic_demand,
)
from app.v3.slotting_planner import (
    SlottingCellSpec,
    SlottingSkuSpec,
    compute_days_of_cover,
    plan_slotting,
    spearman_rank_correlation,
)


def _auth_config() -> AuthConfig:
    return AuthConfig(
        secret="stage35-secret-at-least-32-bytes-minimum",
        users={
            "viewer": UserCredential(
                username="viewer",
                password_hash=hash_password("viewer-pass"),
                role=ROLE_VIEWER,
            ),
            "operator": UserCredential(
                username="operator",
                password_hash=hash_password("operator-pass"),
                role=ROLE_OPERATOR,
            ),
            "admin": UserCredential(
                username="admin",
                password_hash=hash_password("admin-pass"),
                role=ROLE_ADMIN,
            ),
        },
    )


def test_p1_7_realistic_demand_has_abc_heterogeneity_and_bimodal_waves() -> None:
    dataset = generate_realistic_demand(DemandGenerationConfig(n_skus=30, n_days=45, seed=7))
    a_means = [float(np.mean(sku.daily_counts)) for sku in dataset.skus if sku.abc_class == "A"]
    b_means = [float(np.mean(sku.daily_counts)) for sku in dataset.skus if sku.abc_class == "B"]
    c_means = [float(np.mean(sku.daily_counts)) for sku in dataset.skus if sku.abc_class == "C"]
    assert a_means and b_means and c_means
    assert np.mean(a_means) > np.mean(b_means) > np.mean(c_means)
    assert dataset.morning_wave_share > 0.35
    assert dataset.afternoon_wave_share > 0.30

    # Verify causal features: changing future counts >= origin leaves origin unchanged.
    sku = dataset.skus[0]
    feats_before = build_causal_features(sku, origin=30, horizon=1, start_weekday=0)
    mutated_counts = list(sku.daily_counts)
    mutated_counts[30] = 9999
    mutated_counts[31] = 9999
    mutated = sku.model_copy(update={"daily_counts": tuple(mutated_counts)})
    feats_after = build_causal_features(mutated, origin=30, horizon=1, start_weekday=0)
    assert feats_before == feats_after


def test_p1_7_rolling_wape_beats_baseline_on_all_7_horizons_without_onehot() -> None:
    dataset = generate_realistic_demand(DemandGenerationConfig(n_skus=24, n_days=70, seed=42))
    report = evaluate_rolling_wape(dataset, n_bootstrap=200, seed=42)

    assert report.uses_one_hot_sku is False
    assert report.feature_count == 13
    assert [m.horizon for m in report.horizons] == [1, 2, 3, 4, 5, 6, 7]
    assert len(report.origins) >= 3
    assert report.beats_baseline_all_horizons is True
    for metric in report.horizons:
        assert metric.model_wape < metric.baseline_wape
        assert metric.wape_improvement_abs > 0.0
        assert metric.model_wape_ci_95.lower <= metric.model_wape <= metric.model_wape_ci_95.upper


def test_p1_8_slotting_plans_move_to_free_and_swap_with_high_spearman() -> None:
    assert compute_days_of_cover(100.0, 20.0) == 5.0
    assert compute_days_of_cover(100.0, 0.0) is None
    assert spearman_rank_correlation([1.0, 2.0, 3.0], [10.0, 20.0, 30.0]) == 1.0

    skus = (
        SlottingSkuSpec(sku_id="HOT-1", daily_picks=50.0, unit_volume_m3=0.4, stock_units=250),
        SlottingSkuSpec(sku_id="HOT-2", daily_picks=40.0, unit_volume_m3=0.4, stock_units=160),
        SlottingSkuSpec(sku_id="COLD-1", daily_picks=2.0, unit_volume_m3=0.4, stock_units=100),
    )
    cells = (
        SlottingCellSpec(
            cell_id="FAST-FREE",
            zone="Z1",
            travel_time_s=5.0,
            capacity_m3=1.0,
            occupied_sku_id=None,
        ),
        SlottingCellSpec(
            cell_id="FAST-OCC",
            zone="Z1",
            travel_time_s=8.0,
            capacity_m3=1.0,
            occupied_sku_id="COLD-1",
        ),
        SlottingCellSpec(
            cell_id="SLOW-1",
            zone="Z3",
            travel_time_s=36.0,
            capacity_m3=1.0,
            occupied_sku_id="HOT-1",
        ),
        SlottingCellSpec(
            cell_id="SLOW-2",
            zone="Z3",
            travel_time_s=34.0,
            capacity_m3=1.0,
            occupied_sku_id="HOT-2",
        ),
    )
    plan = plan_slotting(skus, cells, move_cost_s=30.0, swap_cost_s=55.0)
    assert plan.status == "planned"
    assert plan.move_to_free_count >= 1
    assert plan.swap_count >= 1
    assert plan.surrogate_spearman >= 0.80
    assert plan.total_net_gain_s > 0.0
    assert plan.planned_cost_s < plan.baseline_cost_s
    assert all(m.days_of_cover is not None for m in plan.moves)


def test_p1_8_slotting_returns_honest_noop_when_relocation_cost_too_high() -> None:
    skus = (
        SlottingSkuSpec(sku_id="HOT", daily_picks=5.0, unit_volume_m3=0.5, stock_units=50),
        SlottingSkuSpec(sku_id="COLD", daily_picks=4.0, unit_volume_m3=0.5, stock_units=50),
    )
    cells = (
        SlottingCellSpec(
            cell_id="FAST",
            zone="Z1",
            travel_time_s=10.0,
            capacity_m3=1.0,
            occupied_sku_id="COLD",
        ),
        SlottingCellSpec(
            cell_id="SLOW",
            zone="Z2",
            travel_time_s=12.0,
            capacity_m3=1.0,
            occupied_sku_id="HOT",
        ),
    )
    plan = plan_slotting(skus, cells, move_cost_s=500.0, swap_cost_s=500.0)
    assert plan.status == "no-op"
    assert plan.moves == ()
    assert plan.total_net_gain_s == 0.0


def test_control_gate_evaluation_and_http_endpoint(tmp_path: Path) -> None:
    dataset = generate_realistic_demand(DemandGenerationConfig(n_skus=24, n_days=70, seed=42))
    ml_report = evaluate_rolling_wape(dataset, n_bootstrap=150, seed=42)
    noop_skus = (SlottingSkuSpec(sku_id="S1", daily_picks=5.0, unit_volume_m3=0.5, stock_units=50),)
    noop_cells = (
        SlottingCellSpec(
            cell_id="C1",
            zone="Z1",
            travel_time_s=10.0,
            capacity_m3=1.0,
            occupied_sku_id="S1",
        ),
    )
    noop_plan = plan_slotting(noop_skus, noop_cells)
    failed_gate = evaluate_control_gate(ml_report, noop_plan)
    assert failed_gate.passed is False

    app = create_app(store_root=tmp_path / "store", auth=_auth_config())
    client = TestClient(app)

    unauth = client.get("/api/v3/control/gate")
    assert unauth.status_code == 401

    login = client.post(
        "/api/v3/auth/login", json={"username": "viewer", "password": "viewer-pass"}
    )
    assert login.status_code == 200
    token = login.json()["access_token"]
    resp = client.get(
        "/api/v3/control/gate",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["passed"] is True
    assert len(body["checks"]) == 4
    assert all(check["passed"] for check in body["checks"])

    # Tightening threshold fails closed.
    strict_fail = evaluate_control_gate(
        ml_report,
        noop_plan,
        thresholds=ControlGateThresholds(min_surrogate_spearman=0.95),
    )
    assert strict_fail.passed is False

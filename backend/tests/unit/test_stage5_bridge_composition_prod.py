"""Stage 5 tests: Warehouse Builder V3 bridge, P2-11 composition, and production gates."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.api import create_app
from app.v3 import domains
from app.v3.engine_composition import engine_hierarchy_report, mro_depth
from app.v3.relocation_engine import RelocationEngine
from tools.verify_production_gates import run_all_gates


def _demo_warehouse_payload(wid: str = "bridge-demo") -> dict[str, Any]:
    return {
        "warehouse_id": wid,
        "name": "Bridge Demo Warehouse",
        "spec": {
            "spec_id": wid,
            "name": "Bridge Demo Warehouse",
            "building": {"width_x_m": 30.0, "length_z_m": 20.0, "clear_height_m": 6.0},
            "rack_types": {
                "STD": {
                    "label": "STD",
                    "outer_xyz_m": [2.4, 2.5, 1.2],
                    "deck_top_y_m": [0.1, 1.3],
                    "bay_centres_x_m": [-0.6, 0.6],
                    "cell_usable_xyz_m": [1.0, 1.0, 1.0],
                    "front_clearance_m": 0.05,
                    "cell_payload_kg": 500.0,
                    "module_payload_kg": 2000.0,
                    "access": "walk",
                }
            },
            "zones": [
                {
                    "zone_id": "STORAGE",
                    "kind": "storage",
                    "label": "Storage",
                    "rect": {"min": [2.0, 2.0], "max": [28.0, 18.0]},
                }
            ],
            "modules": [
                {
                    "module_id": "M-NEAR",
                    "rack_type": "STD",
                    "zone_id": "STORAGE",
                    "pos_xz": [4.0, 6.0],
                    "yaw_rad": 0.0,
                },
                {
                    "module_id": "M-FAR",
                    "rack_type": "STD",
                    "zone_id": "STORAGE",
                    "pos_xz": [25.0, 15.0],
                    "yaw_rad": 0.0,
                },
            ],
            "ports": [
                {"port_id": "P-OUT", "kind": "outbound", "pos_xz": [0.0, 6.0], "width_m": 3.0}
            ],
            "skus": [
                {
                    "sku_id": "SKU-FAST",
                    "label": "Fast Item",
                    "unit_dims_xyz_m": [0.25, 0.25, 0.25],
                    "unit_mass_kg": 0.5,
                    "handling_unit_dims_xyz_m": [0.5, 0.5, 0.5],
                    "handling_unit_mass_kg": 10.0,
                    "units_per_handling_unit": 20,
                },
                {
                    "sku_id": "SKU-SLOW",
                    "label": "Slow Item",
                    "unit_dims_xyz_m": [0.25, 0.25, 0.25],
                    "unit_mass_kg": 0.5,
                    "handling_unit_dims_xyz_m": [0.5, 0.5, 0.5],
                    "handling_unit_mass_kg": 10.0,
                    "units_per_handling_unit": 10,
                },
            ],
            "stock": [
                {"sku_id": "SKU-SLOW", "slot_id": "M-NEAR:L1:B1", "handling_units": 2},
                {"sku_id": "SKU-FAST", "slot_id": "M-FAR:L1:B2", "handling_units": 2},
            ],
        },
    }


def test_warehouse_v3_bridge_and_slotting_preview_endpoints(tmp_path: Path) -> None:
    app = create_app(store_root=tmp_path / "store", auth=None)
    client = TestClient(app)

    create_resp = client.post("/api/v3/warehouses", json=_demo_warehouse_payload())
    assert create_resp.status_code == 201

    bridge_resp = client.get("/api/v3/warehouses/bridge-demo/v3-bridge")
    assert bridge_resp.status_code == 200
    bridge = bridge_resp.json()
    assert bridge["schema_id"] == "qoima.warehouse-v3-bridge.v1"
    assert bridge["reachable_slot_count"] == 8
    assert bridge["travel_time_summary"]["min_s"] > 0.0

    sim_resp = client.post(
        "/api/v3/warehouses/bridge-demo/simulate-slotting",
        json={"sku_daily_picks": {"SKU-FAST": 60.0, "SKU-SLOW": 2.0}},
    )
    assert sim_resp.status_code == 200
    preview = sim_resp.json()
    plan = preview["slotting_plan"]
    assert plan["status"] == "planned"
    assert plan["total_net_gain_s"] > 0.0
    assert plan["move_to_free_count"] + plan["swap_count"] >= 1

    # Frozen qoima-144x72 template also bridges cleanly into V3 metrics.
    tpl_resp = client.post(
        "/api/v3/warehouses",
        json={"warehouse_id": "tpl-144x72", "name": "Template", "template": "qoima-144x72"},
    )
    assert tpl_resp.status_code == 201
    tpl_bridge = client.get("/api/v3/warehouses/tpl-144x72/v3-bridge")
    assert tpl_bridge.status_code == 200
    assert tpl_bridge.json()["reachable_slot_count"] > 0


def test_p2_11_engine_composition_and_domain_facades() -> None:
    assert mro_depth(RelocationEngine) == 1
    report = engine_hierarchy_report()
    assert report["relocation_engine_depth"] == 1
    assert report["engines"]["RelocationEngine"]["composition_based"] is True
    assert report["max_depth"] <= 4
    assert set(domains.__all__) == {"control", "live", "planning", "simulation"}


def test_production_gates_verifier_passes() -> None:
    report = run_all_gates()
    assert report["passed"] is True
    assert len(report["gates"]) == 10
    assert all(gate["passed"] for gate in report["gates"])

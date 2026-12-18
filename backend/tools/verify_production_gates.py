"""Run all 5 startup production gates and report machine-readable readiness."""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path
from typing import Any

_BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(_BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(_BACKEND_ROOT))

from app.contracts.v3_schemas import validate_v3_contracts  # noqa: E402
from app.settings import repository_root  # noqa: E402
from app.v3.control_commands import (  # noqa: E402
    ControlCommandConflictError,
    ControlCommandCreate,
    ControlCommandStore,
    EmergencyStopActiveError,
)
from app.v3.control_gate import run_default_control_gate_benchmark  # noqa: E402
from app.v3.engine_composition import engine_hierarchy_report  # noqa: E402
from app.warehouse_builder.models import (  # noqa: E402
    Building,
    Module,
    Port,
    RackType,
    Rect,
    Sku,
    StockLine,
    WarehouseSpec,
    Zone,
)
from app.warehouse_builder.v3_bridge import (  # noqa: E402
    build_v3_layout_bridge,
    simulate_warehouse_slotting,
)
from app.warehouse_builder.v3_import import v3_template  # noqa: E402


def _gate_v3_contract_registry() -> dict[str, Any]:
    report = validate_v3_contracts(repository_root() / "contracts")
    passed = bool(report.get("checked_artifacts", 0) > 0)
    return {
        "gate": "v3_contract_registry",
        "passed": passed,
        "detail": report,
    }


def _gate_control_accuracy() -> dict[str, Any]:
    status = run_default_control_gate_benchmark()
    return {
        "gate": "control_accuracy_gate",
        "passed": status.passed,
        "detail": {
            "checks": [c.model_dump(mode="json") for c in status.checks],
            "overall_model_wape": status.ml_report.overall_model_wape,
            "overall_baseline_wape": status.ml_report.overall_baseline_wape,
            "surrogate_spearman": status.slotting_plan.surrogate_spearman,
        },
    }


def _gate_control_mode_safety() -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "control"
        store = ControlCommandStore(root)
        cmd, replayed = store.create_command(
            ControlCommandCreate(
                command_type="relocate_hu",
                hu_id="HU-GATE-01",
                from_slot_id="A-01",
                to_slot_id="B-01",
                actor_id="ACT-01",
            ),
            idempotency_key="gate-key-1",
            actor="operator",
            actor_role="оператор",
        )
        assert not replayed
        _, replayed_second = store.create_command(
            ControlCommandCreate(
                command_type="relocate_hu",
                hu_id="HU-GATE-01",
                from_slot_id="A-01",
                to_slot_id="B-01",
                actor_id="ACT-01",
            ),
            idempotency_key="gate-key-1",
            actor="operator",
            actor_role="оператор",
        )
        unconfirmed_blocked = False
        try:
            store.dispatch_command(
                cmd["command_id"], reason="test", actor="operator", actor_role="оператор"
            )
        except ControlCommandConflictError:
            unconfirmed_blocked = True

        stop = store.trigger_emergency_stop(
            reason="gate safety test", actor="operator", actor_role="оператор"
        )
        reloaded = ControlCommandStore(root)
        locked_after_restart = False
        try:
            reloaded.create_command(
                ControlCommandCreate(
                    command_type="relocate_hu",
                    hu_id="HU-GATE-02",
                    from_slot_id="A-02",
                    to_slot_id="B-02",
                    actor_id="ACT-01",
                ),
                idempotency_key="gate-key-2",
                actor="operator",
                actor_role="оператор",
            )
        except EmergencyStopActiveError:
            locked_after_restart = True

        reset_state = reloaded.reset_emergency_stop(
            reason="gate cleanup", actor="admin", actor_role="администратор"
        )
        passed = (
            replayed_second
            and unconfirmed_blocked
            and stop["cancelled_count"] == 1
            and locked_after_restart
            and not reset_state["active"]
        )
        return {
            "gate": "control_mode_safety",
            "passed": passed,
            "detail": {
                "idempotent_replay": replayed_second,
                "unconfirmed_dispatch_blocked": unconfirmed_blocked,
                "emergency_stop_cancelled": stop["cancelled_count"],
                "locked_after_restart": locked_after_restart,
                "reset_active": reset_state["active"],
            },
        }


def _gate_warehouse_v3_bridge() -> dict[str, Any]:
    template_bridge = build_v3_layout_bridge(v3_template())
    sample = WarehouseSpec(
        spec_id="gate-bridge-demo",
        name="Gate Bridge Demo",
        building=Building(width_x_m=30.0, length_z_m=20.0, clear_height_m=6.0),
        rack_types={
            "STD": RackType(
                label="STD",
                outer_xyz_m=(2.4, 2.5, 1.2),
                deck_top_y_m=[0.1, 1.3],
                bay_centres_x_m=[-0.6, 0.6],
                cell_usable_xyz_m=(1.0, 1.0, 1.0),
                front_clearance_m=0.05,
                cell_payload_kg=500.0,
                module_payload_kg=2000.0,
                access="walk",
            )
        },
        zones=[
            Zone(
                zone_id="STORAGE",
                kind="storage",
                label="Main Storage",
                rect=Rect(min=(2.0, 2.0), max=(28.0, 18.0)),
            )
        ],
        modules=[
            Module(
                module_id="M-NEAR",
                rack_type="STD",
                zone_id="STORAGE",
                pos_xz=(4.0, 6.0),
                yaw_rad=0.0,
            ),
            Module(
                module_id="M-FAR",
                rack_type="STD",
                zone_id="STORAGE",
                pos_xz=(25.0, 15.0),
                yaw_rad=0.0,
            ),
        ],
        ports=[Port(port_id="P-OUT", kind="outbound", pos_xz=(0.0, 6.0), width_m=3.0)],
        skus=[
            Sku(
                sku_id="SKU-FAST",
                label="Fast Item",
                unit_dims_xyz_m=(0.25, 0.25, 0.25),
                unit_mass_kg=0.5,
                handling_unit_dims_xyz_m=(0.5, 0.5, 0.5),
                handling_unit_mass_kg=10.0,
                units_per_handling_unit=20,
            ),
            Sku(
                sku_id="SKU-SLOW",
                label="Slow Item",
                unit_dims_xyz_m=(0.25, 0.25, 0.25),
                unit_mass_kg=0.5,
                handling_unit_dims_xyz_m=(0.5, 0.5, 0.5),
                handling_unit_mass_kg=10.0,
                units_per_handling_unit=10,
            ),
        ],
        stock=[
            StockLine(sku_id="SKU-SLOW", slot_id="M-NEAR:L1:B1", handling_units=2),
            StockLine(sku_id="SKU-FAST", slot_id="M-FAR:L1:B2", handling_units=2),
        ],
    )
    preview = simulate_warehouse_slotting(
        sample, sku_daily_picks={"SKU-FAST": 60.0, "SKU-SLOW": 2.0}
    )
    plan = preview["slotting_plan"]
    passed = (
        template_bridge["reachable_slot_count"] > 0
        and plan["status"] == "planned"
        and plan["total_net_gain_s"] > 0.0
    )
    return {
        "gate": "warehouse_v3_bridge",
        "passed": passed,
        "detail": {
            "template_reachable_slots": template_bridge["reachable_slot_count"],
            "preview_status": plan["status"],
            "preview_net_gain_s": plan["total_net_gain_s"],
        },
    }


def _gate_engine_composition() -> dict[str, Any]:
    report = engine_hierarchy_report()
    passed = (
        report["all_core_engines_depth_1"] is True
        and report["relocation_engine_depth"] == 1
        and report["engines"]["RelocationEngine"]["composition_based"] is True
        and report["max_depth"] <= 2
    )
    return {
        "gate": "engine_composition",
        "passed": passed,
        "detail": report,
    }


def _gate_v2_removed() -> dict[str, Any]:
    app_root = _BACKEND_ROOT / "app"
    legacy_dirs = (
        "comparison",
        "conveyor",
        "data",
        "explanations",
        "exporter",
        "forecast",
        "inventory",
        "navigation",
        "planning",
        "simulation",
    )
    remaining = [name for name in legacy_dirs if (app_root / name).exists()]
    return {
        "gate": "v2_removed_clean",
        "passed": len(remaining) == 0,
        "detail": {"remaining_legacy_packages": remaining},
    }


def _gate_ai_evals() -> dict[str, Any]:
    from tools.verify_ai_evals import run_all_ai_evals

    report = run_all_ai_evals()
    return {
        "gate": "ai_safety_and_evals",
        "passed": bool(report["passed"]),
        "detail": report,
    }


def _gate_observability_security() -> dict[str, Any]:
    from fastapi.testclient import TestClient

    from app.api import create_app
    from app.api.auth import ROLE_ADMIN, ROLE_OPERATOR, AuthConfig, UserCredential, hash_password
    from app.api.security import SecuritySettings

    with tempfile.TemporaryDirectory() as tmp_dir:
        auth = AuthConfig(
            secret="gate-stage9-secret-32-bytes-minimum!!",
            users={
                "op": UserCredential("op", ROLE_OPERATOR, hash_password("op-pass")),
                "adm": UserCredential("adm", ROLE_ADMIN, hash_password("adm-pass")),
            },
        )
        app = create_app(
            store_root=Path(tmp_dir) / "store",
            auth=auth,
            security=SecuritySettings(rate_limit_rpm=50, max_body_bytes=4096),
        )
        client = TestClient(app)
        live_r = client.get("/health/live")
        ready_r = client.get("/health/ready")
        op_token = client.post(
            "/api/v3/auth/login", json={"username": "op", "password": "op-pass"}
        ).json()["access_token"]
        adm_token = client.post(
            "/api/v3/auth/login", json={"username": "adm", "password": "adm-pass"}
        ).json()["access_token"]
        key_r = client.post(
            "/api/v3/auth/api-keys",
            json={"name": "edge-scanner", "role": ROLE_OPERATOR},
            headers={"Authorization": f"Bearer {adm_token}"},
        ).json()
        key_ok = (
            client.get("/api/v3/auth/me", headers={"X-API-Key": key_r["api_key"]}).status_code
            == 200
        )
        logout_ok = (
            client.post(
                "/api/v3/auth/logout", headers={"Authorization": f"Bearer {op_token}"}
            ).status_code
            == 200
        )
        revoked_ok = (
            client.get(
                "/api/v3/auth/me", headers={"Authorization": f"Bearer {op_token}"}
            ).status_code
            == 401
        )
        metrics_r = client.get("/metrics")
        headers_ok = (
            live_r.headers.get("X-Content-Type-Options") == "nosniff"
            and "X-Request-ID" in live_r.headers
        )
        passed = (
            live_r.status_code == 200
            and ready_r.status_code == 200
            and key_ok
            and logout_ok
            and revoked_ok
            and metrics_r.status_code == 200
            and "qoima_http_requests_total" in metrics_r.text
            and headers_ok
        )
    return {
        "gate": "observability_and_security",
        "passed": passed,
        "detail": {
            "live_200": live_r.status_code == 200,
            "ready_200": ready_r.status_code == 200,
            "api_key_auth": key_ok,
            "token_revocation": logout_ok and revoked_ok,
            "prometheus_metrics": "qoima_http_requests_total" in metrics_r.text,
            "security_headers": headers_ok,
        },
    }


def _gate_wms_vda5050_fleet() -> dict[str, Any]:
    import time

    from fastapi.testclient import TestClient

    from app.api import create_app
    from app.v3.integrations.wms_webhooks import sign_wms_payload

    with tempfile.TemporaryDirectory() as tmp_dir:
        secret = "gate-wms-secret"
        app = create_app(store_root=Path(tmp_dir) / "store", wms_secret=secret, auth=None)
        client = TestClient(app)
        body = json.dumps(
            {
                "event_id": "wms-g-1",
                "session_id": "wms-gate",
                "event_type": "pick_completed",
                "tick": 100,
            }
        ).encode("utf-8")
        bad_sig = client.post("/api/v3/integrations/wms/events", content=body).status_code == 401
        ts = int(time.time())
        headers = {
            "X-WMS-Timestamp": str(ts),
            "X-WMS-Signature": sign_wms_payload(secret, ts, body),
        }
        ok_wms = (
            client.post(
                "/api/v3/integrations/wms/events", content=body, headers=headers
            ).status_code
            == 200
        )
        client.post("/api/v3/integrations/fleet/robots", json={"serial_number": "AMR-G1"})
        cmd = client.post(
            "/api/v3/control/commands",
            json={
                "command_type": "relocate_hu",
                "hu_id": "HU-G1",
                "from_slot_id": "A1",
                "to_slot_id": "B2",
                "actor_id": "AMR-G1",
            },
        ).json()["command"]
        cmd_id = cmd["command_id"]
        client.post(f"/api/v3/control/commands/{cmd_id}/confirm", json={"reason": "gate"})
        d_ok = (
            client.post(
                "/api/v3/integrations/fleet/dispatch",
                json={"command_id": cmd_id, "serial_number": "AMR-G1"},
            ).status_code
            == 200
        )
        client.post("/api/v3/integrations/fleet/robots/AMR-G1/step", json={"steps": 2})
        done_status = client.get(f"/api/v3/control/commands/{cmd_id}").json()["status"]
        estop_res = client.post(
            "/api/v3/integrations/fleet/emergency-stop", json={"reason": "gate-halt"}
        ).json()
        robot_state = client.get("/api/v3/integrations/fleet/robots").json()["robots"][0]["state"]
        robot_paused = robot_state["paused"] is True and robot_state["driving"] is False
        passed = (
            bad_sig
            and ok_wms
            and d_ok
            and done_status == "completed"
            and estop_res["halted_robots"]
            and robot_paused
        )
    return {
        "gate": "wms_webhooks_and_vda5050_fleet",
        "passed": bool(passed),
        "detail": {
            "bad_signature_401": bad_sig,
            "signed_wms_ok": ok_wms,
            "vda5050_completed": done_status == "completed",
            "fleet_estop_paused": robot_paused,
        },
    }


def _gate_relational_multi_warehouse() -> dict[str, Any]:
    from fastapi.testclient import TestClient

    from app.api import create_app
    from app.api.auth import ROLE_ADMIN, AuthConfig, UserCredential, hash_password

    pg_sql = _BACKEND_ROOT / "migrations" / "postgres" / "0001_init_v3_immutable_outbox.sql"
    sql_ok = pg_sql.exists() and "prevent_audit_mutation" in pg_sql.read_text(encoding="utf-8")
    with tempfile.TemporaryDirectory() as tmp_dir:
        auth = AuthConfig(
            secret="gate-stage11-admin-secret-32-bytes-min!",
            users={"adm": UserCredential("adm", ROLE_ADMIN, hash_password("adm-pass"))},
        )
        app = create_app(store_root=Path(tmp_dir) / "store", auth=auth)
        client = TestClient(app)
        tok = client.post(
            "/api/v3/auth/login", json={"username": "adm", "password": "adm-pass"}
        ).json()["access_token"]
        hdr = {"Authorization": f"Bearer {tok}"}
        triggers_ok = bool(app.state.ledger_db.verify_immutability_triggers())
        client.post(
            "/api/v3/tenants", json={"tenant_id": "wh-a", "name": "Almaty Hub"}, headers=hdr
        )
        client.post(
            "/api/v3/tenants", json={"tenant_id": "wh-b", "name": "Astana Hub"}, headers=hdr
        )
        client.post(
            "/api/v3/tenants/wh-a/emergency-stop", json={"reason": "zone_a_check"}, headers=hdr
        )
        estop_a = client.get("/api/v3/tenants/wh-a/emergency-stop", headers=hdr).json()["active"]
        estop_b = client.get("/api/v3/tenants/wh-b/emergency-stop", headers=hdr).json()["active"]
        outbox_before = client.get(
            "/api/v3/tenants/wh-a/outbox?status=pending", headers=hdr
        ).json()["total"]
        drain = client.post("/api/v3/tenants/wh-a/outbox/drain", headers=hdr).json()
        outbox_after = client.get("/api/v3/tenants/wh-a/outbox?status=pending", headers=hdr).json()[
            "total"
        ]
        passed = (
            sql_ok
            and triggers_ok
            and estop_a is True
            and estop_b is False
            and outbox_before == 1
            and drain["delivered"] == 1
            and outbox_after == 0
        )
    return {
        "gate": "relational_immutability_and_multi_warehouse",
        "passed": passed,
        "detail": {
            "postgres_ddl_present": sql_ok,
            "sqlite_triggers_enforced": triggers_ok,
            "tenant_estop_isolated": estop_a is True and estop_b is False,
            "outbox_delivered": drain["delivered"] == 1 and outbox_after == 0,
        },
    }


def run_all_gates() -> dict[str, Any]:
    """Run all production verification gates and return structured result."""
    gates = [
        _gate_v3_contract_registry(),
        _gate_control_accuracy(),
        _gate_control_mode_safety(),
        _gate_warehouse_v3_bridge(),
        _gate_engine_composition(),
        _gate_v2_removed(),
        _gate_ai_evals(),
        _gate_observability_security(),
        _gate_wms_vda5050_fleet(),
        _gate_relational_multi_warehouse(),
    ]
    return {
        "passed": all(g["passed"] for g in gates),
        "gates": gates,
    }


def main() -> int:
    report = run_all_gates()
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())

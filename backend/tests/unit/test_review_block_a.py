"""Regression tests for audit Block A blockers (FIX-1 through FIX-5)."""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import create_app
from app.v3.control_commands import attach_control_routes


def test_fix1_control_estop_halts_emulated_robots(tmp_path: Path) -> None:
    app = create_app(store_root=tmp_path / "store")
    client = TestClient(app)

    reg = client.post(
        "/api/v3/integrations/fleet/robots",
        json={"manufacturer": "QoimaRobotics", "serial_number": "AMR-E1"},
    )
    assert reg.status_code == 201

    resp = client.post(
        "/api/v3/control/emergency-stop",
        json={"reason": "conveyor_jam"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["active"] is True
    assert body["fleet_available"] is True
    assert "QoimaRobotics/AMR-E1" in body["halted_robots"]

    history = app.state.integrations.mqtt_bus.history("uagv/v2/QoimaRobotics/AMR-E1/instantActions")
    assert history, "Expected stop instantAction published for AMR-E1"
    action_types = [act["action_type"] for act in history[-1][1]["actions"]]
    assert "emergencyStop" in action_types or "startPause" in action_types

    estop_state = client.get("/api/v3/control/emergency-stop")
    assert estop_state.status_code == 200
    assert estop_state.json()["active"] is True

    robots = client.get("/api/v3/integrations/fleet/robots").json()["robots"]
    assert robots[0]["state"]["safety_state"]["e_stop"] == "MANUAL"


def test_fix1_control_estop_without_fleet_adapter(tmp_path: Path) -> None:
    app = FastAPI()
    attach_control_routes(app, tmp_path / "control")
    client = TestClient(app)

    resp = client.post(
        "/api/v3/control/emergency-stop",
        json={"reason": "manual_panel_trip"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["active"] is True
    assert body["halted_robots"] == []
    assert body["fleet_available"] is False

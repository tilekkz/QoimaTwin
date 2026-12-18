"""Regression tests for audit Block A blockers (FIX-1 through FIX-5)."""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import create_app
from app.api.auth import (
    ROLE_ADMIN,
    ROLE_OPERATOR,
    AuthConfig,
    UserCredential,
    hash_password,
    verify_token,
)
from app.v3.control_commands import attach_control_routes
from app.v3.integrations.wms_webhooks import sign_wms_payload


def test_fix1_control_estop_halts_emulated_robots(tmp_path: Path) -> None:
    app = create_app(store_root=tmp_path / "store", auth=None)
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
    action_types = [act["actionType"] for act in history[-1][1]["actions"]]
    assert "startPause" in action_types and "cancelOrder" in action_types

    estop_state = client.get("/api/v3/control/emergency-stop")
    assert estop_state.status_code == 200
    assert estop_state.json()["active"] is True

    robots = client.get("/api/v3/integrations/fleet/robots").json()["robots"]
    assert robots[0]["state"]["paused"] is True
    assert robots[0]["state"]["driving"] is False
    assert robots[0]["state"]["orderId"] == ""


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


def test_fix2_estop_succeeds_when_audit_log_corrupted(tmp_path: Path) -> None:
    store_root = tmp_path / "store"
    app = create_app(store_root=store_root, auth=None)
    client = TestClient(app)

    assert (
        client.post(
            "/api/v3/integrations/fleet/robots",
            json={"manufacturer": "QoimaRobotics", "serial_number": "AMR-C1"},
        ).status_code
        == 201
    )
    created = client.post(
        "/api/v3/control/commands",
        json={
            "command_type": "relocate_hu",
            "hu_id": "HU-CORRUPT-1",
            "from_slot_id": "A-01",
            "to_slot_id": "B-01",
            "actor_id": "AMR-C1",
        },
    )
    assert created.status_code == 201

    audit_file = store_root / "control" / "commands.jsonl"
    audit_file.write_text(
        audit_file.read_text(encoding="utf-8") + "{corrupted-json\n",
        encoding="utf-8",
    )

    resp = client.post("/api/v3/control/emergency-stop", json={"reason": "sensor_trip"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["active"] is True
    assert body["audit_ok"] is False
    assert "QoimaRobotics/AMR-C1" in body["halted_robots"]
    history = app.state.integrations.mqtt_bus.history("uagv/v2/QoimaRobotics/AMR-C1/instantActions")
    assert history
    assert client.get("/api/v3/control/emergency-stop").json()["active"] is True


def test_fix2_estop_isolates_failing_robot_handler(tmp_path: Path) -> None:
    app = create_app(store_root=tmp_path / "store", auth=None)
    client = TestClient(app)

    for serial in ("AMR-BAD", "AMR-GOOD"):
        assert (
            client.post(
                "/api/v3/integrations/fleet/robots",
                json={"manufacturer": "QoimaRobotics", "serial_number": serial},
            ).status_code
            == 201
        )

    def _explode(_topic: str, _payload: dict[str, Any]) -> None:
        raise RuntimeError("bus error")

    app.state.integrations.mqtt_bus.subscribe(
        "uagv/v2/QoimaRobotics/AMR-BAD/instantActions", _explode
    )

    resp = client.post("/api/v3/control/emergency-stop", json={"reason": "zone_breach"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["active"] is True
    assert "QoimaRobotics/AMR-GOOD" in body["halted_robots"]
    assert "QoimaRobotics/AMR-BAD" in body["failed_robots"]
    good_history = app.state.integrations.mqtt_bus.history(
        "uagv/v2/QoimaRobotics/AMR-GOOD/instantActions"
    )
    assert good_history


def test_fix2_estop_is_idempotent_on_repeat_call(tmp_path: Path) -> None:
    client = TestClient(create_app(store_root=tmp_path / "store", auth=None))

    first = client.post("/api/v3/control/emergency-stop", json={"reason": "first_trip"})
    assert first.status_code == 200
    first_body = first.json()
    assert first_body["active"] is True

    second = client.post("/api/v3/control/emergency-stop", json={"reason": "second_trip"})
    assert second.status_code == 200
    second_body = second.json()
    assert second_body["active"] is True
    assert second_body["triggered_at"] == first_body["triggered_at"]
    assert second_body["reason"] == "first_trip"
    assert client.get("/api/v3/control/audit").json()["total"] == 1


def test_fix3_auth_config_rejects_placeholder_and_short_secrets() -> None:
    import base64
    import hashlib
    import hmac
    import json
    import time

    users = {"admin": UserCredential("admin", ROLE_ADMIN, hash_password("admin-pw"))}
    for bad_secret in (
        "change-me-in-production-32bytes",
        "change-me-in-production",
        "too-short-secret",
        "changeme",
    ):
        with pytest.raises(ValueError):
            AuthConfig(secret=bad_secret, users=users)

    strong_cfg = AuthConfig(secret="a-strong-production-secret-at-least-32-bytes!", users=users)
    payload_bytes = json.dumps(
        {
            "sub": "admin",
            "role": ROLE_ADMIN,
            "jti": "forged-01",
            "iat": int(time.time()),
            "exp": int(time.time()) + 3600,
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    enc_payload = base64.urlsafe_b64encode(payload_bytes).rstrip(b"=").decode("ascii")
    forged_sig = hmac.new(
        b"change-me-in-production-32bytes", enc_payload.encode("ascii"), hashlib.sha256
    ).digest()
    enc_sig = base64.urlsafe_b64encode(forged_sig).rstrip(b"=").decode("ascii")
    forged_token = f"{enc_payload}.{enc_sig}"
    assert verify_token(strong_cfg, forged_token) is None


def test_fix4_default_app_enforces_auth_fail_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("QOIMA_AUTH_DISABLED", raising=False)
    monkeypatch.delenv("QOIMA_AUTH_REQUIRED", raising=False)
    monkeypatch.setenv("QOIMA_AUTH_SECRET", "default-fail-closed-secret-at-least-32-bytes!")
    monkeypatch.setenv(
        "QOIMA_AUTH_USERS_JSON",
        json.dumps([{"username": "op1", "role": ROLE_OPERATOR, "password": "op-password"}]),
    )
    app = create_app(store_root=tmp_path / "store")
    client = TestClient(app)

    assert client.get("/api/v3/control/commands").status_code == 401


def test_fix4_explicit_disable_logs_warning_and_blocks_anonymous_admin_ops(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("QOIMA_AUTH_DISABLED", "1")
    with caplog.at_level(logging.WARNING, logger="app.api"):
        app = create_app(store_root=tmp_path / "store")
    assert any("QOIMA_AUTH_DISABLED" in rec.getMessage() for rec in caplog.records)

    client = TestClient(app)
    assert client.get("/api/v3/auth/api-keys").status_code in {401, 403}
    assert client.post(
        "/api/v3/auth/api-keys",
        json={"name": "edge-key", "role": ROLE_OPERATOR},
    ).status_code in {401, 403}
    assert client.post(
        "/api/v3/control/emergency-stop/reset", json={"reason": "r"}
    ).status_code in {
        401,
        403,
    }
    assert client.post("/api/v3/ai/models/retrain", json={}).status_code in {401, 403}
    assert client.post(
        "/api/v3/tenants", json={"tenant_id": "wh-1", "name": "Hub"}
    ).status_code in {
        401,
        403,
    }
    assert client.post(
        "/api/v3/tenants/wh-1/emergency-stop/reset",
        json={"reason": "r"},
    ).status_code in {401, 403}


def test_fix5_wms_empty_secret_rejected_unless_dev_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    payload = json.dumps(
        {
            "event_id": "wms-empty-1",
            "session_id": "wms-test",
            "event_type": "pick_completed",
            "tick": 100,
        }
    ).encode("utf-8")

    monkeypatch.delenv("QOIMA_WMS_ALLOW_UNSIGNED", raising=False)
    app = create_app(store_root=tmp_path / "store1", wms_secret="", auth=None)
    client = TestClient(app)
    assert client.post("/api/v3/integrations/wms/events", content=payload).status_code == 401

    monkeypatch.setenv("QOIMA_WMS_ALLOW_UNSIGNED", "1")
    with caplog.at_level(logging.WARNING, logger="app.v3.integrations.wms_webhooks"):
        resp = client.post("/api/v3/integrations/wms/events", content=payload)
    assert resp.status_code == 200
    assert any("QOIMA_WMS_ALLOW_UNSIGNED" in rec.getMessage() for rec in caplog.records)


def test_fix5_wms_hmac_only_without_bearer_and_replay_protection(tmp_path: Path) -> None:
    wms_secret = "wms-shared-production-secret-key"
    auth_cfg = AuthConfig(
        secret="auth-secret-for-wms-hmac-tests-32-bytes!",
        users={"op1": UserCredential("op1", ROLE_OPERATOR, hash_password("op-pass"))},
    )
    client = TestClient(
        create_app(store_root=tmp_path / "store", wms_secret=wms_secret, auth=auth_cfg)
    )

    raw = json.dumps(
        {
            "event_id": "wms-hmac-1",
            "session_id": "wms-live",
            "event_type": "stock_moved",
            "tick": 500,
        }
    ).encode("utf-8")
    now = int(time.time())

    # Old timestamp (> 300s skew) -> 401.
    stale_ts = now - 301
    stale_hdrs = {
        "X-WMS-Timestamp": str(stale_ts),
        "X-WMS-Signature": sign_wms_payload(wms_secret, stale_ts, raw),
    }
    assert (
        client.post("/api/v3/integrations/wms/events", content=raw, headers=stale_hdrs).status_code
        == 401
    )

    # Bad signature -> 401.
    bad_hdrs = {"X-WMS-Timestamp": str(now), "X-WMS-Signature": "sha256=badsignature"}
    assert (
        client.post("/api/v3/integrations/wms/events", content=raw, headers=bad_hdrs).status_code
        == 401
    )

    # Valid HMAC WITHOUT Bearer token succeeds (200).
    good_hdrs = {
        "X-WMS-Timestamp": str(now),
        "X-WMS-Signature": sign_wms_payload(wms_secret, now, raw),
    }
    ok = client.post("/api/v3/integrations/wms/events", content=raw, headers=good_hdrs)
    assert ok.status_code == 200
    assert ok.json()["idempotent_replay"] is False

    # Replaying exact same (timestamp, signature) pair is rejected (401).
    assert (
        client.post("/api/v3/integrations/wms/events", content=raw, headers=good_hdrs).status_code
        == 401
    )

    # Retrying same event_id with a fresh timestamp and signature succeeds idempotently.
    retry_ts = now + 1
    retry_hdrs = {
        "X-WMS-Timestamp": str(retry_ts),
        "X-WMS-Signature": sign_wms_payload(wms_secret, retry_ts, raw),
    }
    replay = client.post("/api/v3/integrations/wms/events", content=raw, headers=retry_hdrs)
    assert replay.status_code == 200
    assert replay.json()["idempotent_replay"] is True

    # GET endpoint still requires Bearer token.
    assert client.get("/api/v3/integrations/wms/events").status_code == 401

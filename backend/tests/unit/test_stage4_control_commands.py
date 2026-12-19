"""Stage 4 tests: N-6 Control Mode command lifecycle, idempotency, emergency stop, RBAC, tamper."""

from __future__ import annotations

from pathlib import Path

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


def _auth_config() -> AuthConfig:
    return AuthConfig(
        secret="stage4-control-secret-at-least-32-bytes!",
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


def _login(client: TestClient, username: str, password: str) -> dict[str, str]:
    resp = client.post("/api/v3/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200
    token = resp.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


def _sample_command(hu_id: str = "HU-101") -> dict[str, str]:
    return {
        "command_type": "relocate_hu",
        "hu_id": hu_id,
        "from_slot_id": "A-01-01",
        "to_slot_id": "B-02-03",
        "actor_id": "REACH-01",
        "reason": "slotting optimization",
    }


def test_control_command_lifecycle_confirmation_and_idempotency(tmp_path: Path) -> None:
    app = create_app(store_root=tmp_path / "store", auth=None)
    client = TestClient(app)

    # First creation with Idempotency-Key returns 201; replay returns 200 with same ID.
    headers = {"Idempotency-Key": "req-001"}
    r1 = client.post("/api/v3/control/commands", json=_sample_command(), headers=headers)
    assert r1.status_code == 201
    cmd = r1.json()["command"]
    assert r1.json()["idempotent_replay"] is False
    assert cmd["status"] == "pending"
    cmd_id = cmd["command_id"]

    r_replay = client.post("/api/v3/control/commands", json=_sample_command(), headers=headers)
    assert r_replay.status_code == 200
    assert r_replay.json()["idempotent_replay"] is True
    assert r_replay.json()["command"]["command_id"] == cmd_id

    # Reusing the same Idempotency-Key with a different payload must return 409 Conflict.
    r_conflict = client.post(
        "/api/v3/control/commands",
        json=_sample_command(hu_id="HU-999"),
        headers=headers,
    )
    assert r_conflict.status_code == 409

    # Dispatching directly from pending without confirmation must be refused (409).
    r_premature = client.post(f"/api/v3/control/commands/{cmd_id}/dispatch")
    assert r_premature.status_code == 409

    # Unknown command yields 404.
    assert client.get("/api/v3/control/commands/cmd-missing").status_code == 404

    # Happy path: pending -> confirmed -> dispatched -> completed.
    r_conf = client.post(f"/api/v3/control/commands/{cmd_id}/confirm", json={"reason": "ok"})
    assert r_conf.status_code == 200
    assert r_conf.json()["command"]["status"] == "confirmed"

    r_disp = client.post(f"/api/v3/control/commands/{cmd_id}/dispatch", json={"reason": "go"})
    assert r_disp.status_code == 200
    assert r_disp.json()["command"]["status"] == "dispatched"

    r_comp = client.post(
        f"/api/v3/control/commands/{cmd_id}/complete",
        json={"outcome": "completed", "reason": "verified"},
    )
    assert r_comp.status_code == 200
    assert r_comp.json()["command"]["status"] == "completed"

    # Second command cancelled from pending.
    r2 = client.post("/api/v3/control/commands", json=_sample_command(hu_id="HU-102"))
    cmd2_id = r2.json()["command"]["command_id"]
    r_cancel = client.post(f"/api/v3/control/commands/{cmd2_id}/cancel")
    assert r_cancel.status_code == 200
    assert r_cancel.json()["command"]["status"] == "cancelled"

    audit = client.get("/api/v3/control/audit")
    assert audit.status_code == 200
    assert audit.json()["total"] == 6


def test_emergency_stop_cancels_aborts_and_persists_across_restart(tmp_path: Path) -> None:
    store_root = tmp_path / "store"
    auth = _auth_config()
    app = create_app(store_root=store_root, auth=auth)
    client = TestClient(app)
    op_h = _login(client, "operator", "operator-pass")

    c_pending = client.post(
        "/api/v3/control/commands", json=_sample_command(hu_id="HU-P"), headers=op_h
    ).json()["command"]["command_id"]
    c_confirmed = client.post(
        "/api/v3/control/commands", json=_sample_command(hu_id="HU-C"), headers=op_h
    ).json()["command"]["command_id"]
    c_dispatched = client.post(
        "/api/v3/control/commands", json=_sample_command(hu_id="HU-D"), headers=op_h
    ).json()["command"]["command_id"]

    assert (
        client.post(f"/api/v3/control/commands/{c_confirmed}/confirm", headers=op_h).status_code
        == 200
    )
    assert (
        client.post(f"/api/v3/control/commands/{c_dispatched}/confirm", headers=op_h).status_code
        == 200
    )
    assert (
        client.post(f"/api/v3/control/commands/{c_dispatched}/dispatch", headers=op_h).status_code
        == 200
    )

    stop = client.post(
        "/api/v3/control/emergency-stop", json={"reason": "aisle obstruction"}, headers=op_h
    )
    assert stop.status_code == 200
    stop_body = stop.json()
    assert stop_body["active"] is True
    assert stop_body["cancelled_count"] == 2
    assert stop_body["aborted_count"] == 1

    assert (
        client.get(f"/api/v3/control/commands/{c_pending}", headers=op_h).json()["status"]
        == "cancelled"
    )
    assert (
        client.get(f"/api/v3/control/commands/{c_confirmed}", headers=op_h).json()["status"]
        == "cancelled"
    )
    assert (
        client.get(f"/api/v3/control/commands/{c_dispatched}", headers=op_h).json()["status"]
        == "aborted"
    )

    # Locked with 423 while active.
    assert (
        client.post(
            "/api/v3/control/commands", json=_sample_command(hu_id="HU-NEW"), headers=op_h
        ).status_code
        == 423
    )

    # Fresh app instance pointing to same store keeps 423 emergency stop active.
    restarted_client = TestClient(create_app(store_root=store_root, auth=auth))
    admin_h = _login(restarted_client, "admin", "admin-pass")
    assert (
        restarted_client.get("/api/v3/control/emergency-stop", headers=admin_h).json()["active"]
        is True
    )
    assert (
        restarted_client.post(
            "/api/v3/control/commands", json=_sample_command(hu_id="HU-NEW2"), headers=admin_h
        ).status_code
        == 423
    )

    # Resetting restores normal command creation.
    reset = restarted_client.post(
        "/api/v3/control/emergency-stop/reset", json={"reason": "aisle cleared"}, headers=admin_h
    )
    assert reset.status_code == 200
    assert reset.json()["active"] is False
    resumed = restarted_client.post(
        "/api/v3/control/commands", json=_sample_command(hu_id="HU-RESUMED"), headers=admin_h
    )
    assert resumed.status_code == 201


def test_control_mode_rbac_and_hash_chain_tamper_detection(tmp_path: Path) -> None:
    store_root = tmp_path / "store"
    app = create_app(store_root=store_root, auth=_auth_config())
    client = TestClient(app)

    assert client.get("/api/v3/control/commands").status_code == 401
    assert client.post("/api/v3/control/commands", json=_sample_command()).status_code == 401

    viewer_h = _login(client, "viewer", "viewer-pass")
    op_h = _login(client, "operator", "operator-pass")
    admin_h = _login(client, "admin", "admin-pass")

    # Viewer is read-only.
    assert client.get("/api/v3/control/commands", headers=viewer_h).status_code == 200
    assert (
        client.post(
            "/api/v3/control/commands", json=_sample_command(), headers=viewer_h
        ).status_code
        == 403
    )

    # Operator can create, confirm, dispatch, and trigger emergency stop, but NOT reset it.
    created = client.post("/api/v3/control/commands", json=_sample_command(), headers=op_h)
    assert created.status_code == 201
    cmd_id = created.json()["command"]["command_id"]
    assert (
        client.post(f"/api/v3/control/commands/{cmd_id}/confirm", headers=op_h).status_code == 200
    )
    assert (
        client.post(f"/api/v3/control/commands/{cmd_id}/dispatch", headers=op_h).status_code == 200
    )

    assert (
        client.post(
            "/api/v3/control/emergency-stop",
            json={"reason": "operator stop"},
            headers=op_h,
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v3/control/emergency-stop/reset",
            json={"reason": "unauthorized reset"},
            headers=op_h,
        ).status_code
        == 403
    )

    # Only admin can reset emergency stop.
    assert (
        client.post(
            "/api/v3/control/emergency-stop/reset",
            json={"reason": "admin cleared"},
            headers=admin_h,
        ).status_code
        == 200
    )

    # Tamper commands.jsonl and confirm fail-closed HTTP 500 on audit and commands reads.
    audit_file = store_root / "control" / "commands.jsonl"
    raw = audit_file.read_text(encoding="utf-8")
    tampered = raw.replace("HU-101", "HU-TAMPERED", 1)
    assert tampered != raw
    audit_file.write_text(tampered, encoding="utf-8")

    unsafe_client = TestClient(app, raise_server_exceptions=False)
    assert unsafe_client.get("/api/v3/control/audit", headers=viewer_h).status_code == 500
    assert unsafe_client.get("/api/v3/control/commands", headers=viewer_h).status_code == 500

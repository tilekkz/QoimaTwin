"""Stage 11 tests: DB immutability triggers, transactional outbox, & multi-warehouse isolation."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.api import create_app
from app.api.auth import (
    ROLE_ADMIN,
    ROLE_OPERATOR,
    AuthConfig,
    UserCredential,
    hash_password,
)
from app.storage.ledger_db import LedgerDatabase


def test_db_immutability_triggers_and_outbox_retry(tmp_path: Path) -> None:
    db = LedgerDatabase(tmp_path / "ledger.sqlite3")
    assert db.verify_immutability_triggers() is True

    db.create_tenant("wh-almaty", "Almaty DC", region="kz-south")
    res = db.set_tenant_emergency_stop(
        "wh-almaty", active=True, reason="sensor_trip", actor="op1", actor_role=ROLE_OPERATOR
    )
    assert res["active"] is True

    # Direct SQL tamper attempt must be aborted by engine triggers.
    with sqlite3.connect(str(db.db_path)) as conn:
        with pytest.raises(sqlite3.IntegrityError, match="immutable"):
            conn.execute("UPDATE control_audit_events SET actor = 'evil'")
        with pytest.raises(sqlite3.IntegrityError, match="immutable"):
            conn.execute("DELETE FROM control_audit_events")

    dec = db.append_tenant_decision(
        "wh-almaty", action="confirmed", plan_id="plan-1", reason="net_gain_positive", author="op1"
    )
    assert dec["action"] == "confirmed"
    with sqlite3.connect(str(db.db_path)) as conn, pytest.raises(sqlite3.IntegrityError):
        conn.execute("UPDATE advisory_decisions SET action = 'rejected'")

    # Outbox retry on transient publisher failure, then delivery on retry.
    assert len(db.list_outbox("wh-almaty", status="pending")) == 2

    def _flaky_pub(_ev: dict[str, object]) -> None:
        raise RuntimeError("broker temporarily unreachable")

    failed = db.drain_outbox("wh-almaty", _flaky_pub)
    assert failed["failed"] == 2 and failed["delivered"] == 0
    pending = db.list_outbox("wh-almaty", status="pending")
    assert all(row["attempts"] == 1 and "unreachable" in str(row["last_error"]) for row in pending)

    delivered_ids: list[str] = []
    ok = db.drain_outbox("wh-almaty", lambda ev: delivered_ids.append(str(ev["event_id"])))
    assert ok == {"tenant_id": "wh-almaty", "delivered": 2, "failed": 0}
    assert len(delivered_ids) == 2
    assert db.list_outbox("wh-almaty", status="pending") == []


def test_multi_warehouse_tenant_isolation_rbac_and_sse(tmp_path: Path) -> None:
    auth = AuthConfig(
        secret="stage11-tenant-secret-32-bytes-minimum!!",
        users={
            "op": UserCredential("op", ROLE_OPERATOR, hash_password("op-pw")),
            "adm": UserCredential("adm", ROLE_ADMIN, hash_password("adm-pw")),
        },
    )
    client = TestClient(create_app(store_root=tmp_path / "store", auth=auth))
    oh = {
        "Authorization": "Bearer "
        + client.post("/api/v3/auth/login", json={"username": "op", "password": "op-pw"}).json()[
            "access_token"
        ]
    }
    ah = {
        "Authorization": "Bearer "
        + client.post("/api/v3/auth/login", json={"username": "adm", "password": "adm-pw"}).json()[
            "access_token"
        ]
    }

    # Creating tenants requires ROLE_ADMIN.
    assert (
        client.post(
            "/api/v3/tenants", json={"tenant_id": "wh-1", "name": "Hub 1"}, headers=oh
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/v3/tenants", json={"tenant_id": "wh-1", "name": "Hub 1"}, headers=ah
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/api/v3/tenants", json={"tenant_id": "wh-2", "name": "Hub 2"}, headers=ah
        ).status_code
        == 201
    )

    # Triggering E-STOP on wh-1 leaves wh-2 completely unaffected.
    assert (
        client.post(
            "/api/v3/tenants/wh-1/emergency-stop", json={"reason": "forklift_stop"}, headers=oh
        ).status_code
        == 200
    )
    assert client.get("/api/v3/tenants/wh-1/emergency-stop", headers=oh).json()["active"] is True
    assert client.get("/api/v3/tenants/wh-2/emergency-stop", headers=oh).json()["active"] is False

    # Drain wh-1 outbox -> live SSE frame emitted on tenant-wh-1.
    drain = client.post("/api/v3/tenants/wh-1/outbox/drain", headers=oh).json()
    assert drain["delivered"] == 1
    sse = client.get("/api/v3/live/sessions/tenant-wh-1/stream?from_seq=0&follow=false", headers=oh)
    assert sse.status_code == 200 and "tenant_estop_changed" in sse.text

    # Reset requires ROLE_ADMIN (403 for operator, 200 for admin).
    assert (
        client.post(
            "/api/v3/tenants/wh-1/emergency-stop/reset",
            json={"reason": "cleared"},
            headers=oh,
        ).status_code
        == 403
    )
    reset = client.post(
        "/api/v3/tenants/wh-1/emergency-stop/reset", json={"reason": "cleared"}, headers=ah
    )
    assert reset.status_code == 200 and reset.json()["active"] is False

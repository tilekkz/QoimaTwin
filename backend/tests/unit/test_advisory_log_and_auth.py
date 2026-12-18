"""Tests for N-5 append-only advisory log and N-4 token auth + RBAC roles."""

from __future__ import annotations

import copy
import time
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.api import create_app
from app.api.auth import (
    ROLE_ADMIN,
    ROLE_OPERATOR,
    ROLE_VIEWER,
    AuthConfig,
    AuthUser,
    UserCredential,
    hash_password,
    issue_token,
    verify_token,
)
from app.api.context import Job, Json
from app.storage.canonical_json import parse_json
from app.v3.advisory_log import ADVISORY_LOG_SCHEMA, GENESIS_SHA256


class _IdleProcessor:
    async def execute(self, job: Job) -> Json:
        return {"status": "complete"}


def _decision_payload(
    *,
    action: str = "confirmed",
    plan_status: str = "planned",
    evaluation_status: str = "evaluated",
    net_saving_ticks: int | None = 85_439_995,
) -> dict[str, Any]:
    hex_a = "a" * 64
    hex_b = "b" * 64
    hex_c = "c" * 64
    hex_d = "d" * 64
    hex_e = "e" * 64
    return {
        "action": action,
        "reason": "Operator agrees with relocation",
        "planning_id": hex_a,
        "request_id": hex_b,
        "plan_id": hex_c,
        "semantic_bundle_id": hex_d,
        "manifest_sha256": hex_e,
        "plan_status": plan_status,
        "selection_reason": "NET_COST_IMPROVEMENT"
        if plan_status == "planned"
        else "NET_COST_NOT_BETTER",
        "evaluation_index": 0,
        "evaluation_status": evaluation_status,
        "evaluation_reasons": ["NET_COST_IMPROVEMENT"]
        if plan_status == "planned"
        else ["NET_COST_NOT_BETTER"],
        "hu_id": "v3:HU:initial:DEMO_113:01",
        "from_slot_id": "v3:slot:STANDARD_W:004:L1:B1",
        "to_slot_id": "v3:slot:FLEX_W:003:L1:B1",
        "actor_id": "S01",
        "offer_id": "offer-1",
        "net_saving_ticks": net_saving_ticks,
        "relocation_ticks": 196_160_001,
        "author": "spoofed-author",
    }


def _auth_config() -> AuthConfig:
    return AuthConfig(
        secret="test-secret-key-for-n4-at-least-32-bytes!",
        users={
            "viewer1": UserCredential("viewer1", ROLE_VIEWER, hash_password("pass-viewer")),
            "op1": UserCredential("op1", ROLE_OPERATOR, hash_password("pass-op")),
            "admin1": UserCredential("admin1", ROLE_ADMIN, hash_password("pass-admin")),
        },
        static_tokens={"static-op-token": AuthUser("static-op", ROLE_OPERATOR)},
        token_ttl_s=3600,
    )


def test_advisory_log_append_only_chain_and_export(tmp_path: Path) -> None:
    app = create_app(tmp_path / "store", processor=_IdleProcessor(), auth=None)
    with TestClient(app) as client:
        r1 = client.post("/api/v3/advisory-decisions", json=_decision_payload())
        assert r1.status_code == 201
        e1 = r1.json()
        assert e1["seq"] == 0
        assert e1["prev_entry_sha256"] == GENESIS_SHA256
        assert e1["mode"] == "advisory"
        assert e1["local_only"] is False
        assert e1["commands_sent"] is False

        r2 = client.post(
            "/api/v3/advisory-decisions",
            json=_decision_payload(
                action="rejected", plan_status="no-op", net_saving_ticks=-55_360_003
            ),
        )
        assert r2.status_code == 201
        e2 = r2.json()
        assert e2["seq"] == 1
        assert e2["prev_entry_sha256"] == e1["entry_sha256"]

        listing = client.get(f"/api/v3/advisory-decisions?planning_id={'a' * 64}")
        assert listing.status_code == 200
        assert listing.json()["total"] == 2
        assert listing.json()["chain_head_sha256"] == e2["entry_sha256"]

        exported = client.get("/api/v3/advisory-decisions/export")
        assert exported.status_code == 200
        exp = exported.json()
        assert exp["schema_version"] == ADVISORY_LOG_SCHEMA
        assert exp["mode"] == "advisory"
        assert exp["commands_sent"] is False
        assert len(exp["decisions"]) == 2

        # Confirming a no-op plan must be rejected with 422
        bad = client.post(
            "/api/v3/advisory-decisions",
            json=_decision_payload(action="confirmed", plan_status="no-op", net_saving_ticks=-10),
        )
        assert bad.status_code == 422

        # Append-only: PUT / PATCH / DELETE are not allowed
        assert client.put("/api/v3/advisory-decisions", json={}).status_code == 405
        assert client.patch("/api/v3/advisory-decisions", json={}).status_code == 405
        assert client.delete("/api/v3/advisory-decisions").status_code == 405


def test_advisory_log_detects_retroactive_tampering(tmp_path: Path) -> None:
    app = create_app(tmp_path / "store", processor=_IdleProcessor(), auth=None)
    with TestClient(app, raise_server_exceptions=False) as client:
        assert (
            client.post("/api/v3/advisory-decisions", json=_decision_payload()).status_code == 201
        )
        log_path = tmp_path / "store" / "advisory-log" / "decisions.jsonl"
        row = parse_json(log_path.read_bytes().splitlines()[0])
        row["reason"] = "tampered retroactively"
        import json

        log_path.write_text(json.dumps(row) + "\n", encoding="utf-8")

        assert client.get("/api/v3/advisory-decisions").status_code == 500
        assert (
            client.post("/api/v3/advisory-decisions", json=_decision_payload()).status_code == 500
        )


def test_auth_tokens_and_rbac_roles(tmp_path: Path) -> None:
    cfg = _auth_config()
    app = create_app(tmp_path / "store", processor=_IdleProcessor(), auth=cfg)
    with TestClient(app) as client:
        # Public health routes remain accessible without a token
        assert client.get("/health").status_code == 200
        assert client.get("/api/health").status_code == 200

        # All other routes require a bearer token (401)
        assert client.get("/api/catalog").status_code == 401
        assert client.get("/api/v3/warehouses").status_code == 401
        assert client.get("/api/v3/advisory-decisions").status_code == 401
        assert (
            client.post("/api/v3/advisory-decisions", json=_decision_payload()).status_code == 401
        )
        assert client.get("/api/v3/auth/me").status_code == 401

        # Invalid login returns 401
        assert (
            client.post(
                "/api/v3/auth/login", json={"username": "viewer1", "password": "wrong"}
            ).status_code
            == 401
        )

        # Log in as viewer ("наблюдатель")
        v_login = client.post(
            "/api/v3/auth/login", json={"username": "viewer1", "password": "pass-viewer"}
        )
        assert v_login.status_code == 200
        v_token = v_login.json()["access_token"]
        assert v_login.json()["role"] == ROLE_VIEWER
        v_hdr = {"Authorization": f"Bearer {v_token}"}

        assert client.get("/api/v3/auth/me", headers=v_hdr).json() == {
            "authenticated": True,
            "username": "viewer1",
            "role": ROLE_VIEWER,
        }
        assert client.get("/api/v3/warehouses", headers=v_hdr).status_code == 200
        assert client.get("/api/v3/advisory-decisions", headers=v_hdr).status_code == 200
        # Viewer cannot submit decisions or mutate warehouses (403)
        assert (
            client.post(
                "/api/v3/advisory-decisions", headers=v_hdr, json=_decision_payload()
            ).status_code
            == 403
        )
        assert (
            client.post(
                "/api/v3/warehouses",
                headers=v_hdr,
                json={"warehouse_id": "wh1", "template": "qoima-144x72"},
            ).status_code
            == 403
        )

        # Log in as operator ("оператор")
        op_login = client.post(
            "/api/v3/auth/login", json={"username": "op1", "password": "pass-op"}
        )
        assert op_login.status_code == 200
        op_hdr = {"Authorization": f"Bearer {op_login.json()['access_token']}"}
        created = client.post(
            "/api/v3/advisory-decisions", headers=op_hdr, json=_decision_payload()
        )
        assert created.status_code == 201
        # Authenticated user overrides any spoofed body.author
        assert created.json()["author"] == "op1"
        assert created.json()["author_role"] == ROLE_OPERATOR

        # Admin ("администратор")
        admin_login = client.post(
            "/api/v3/auth/login", json={"username": "admin1", "password": "pass-admin"}
        )
        assert admin_login.status_code == 200
        assert admin_login.json()["role"] == ROLE_ADMIN
        admin_hdr = {"Authorization": f"Bearer {admin_login.json()['access_token']}"}
        assert client.get("/api/v3/auth/me", headers=admin_hdr).json()["role"] == ROLE_ADMIN

        # Static token works and tampered/expired tokens fail
        assert (
            client.get(
                "/api/v3/auth/me", headers={"Authorization": "Bearer static-op-token"}
            ).json()["username"]
            == "static-op"
        )
        expired = issue_token(cfg, AuthUser("op1", ROLE_OPERATOR), now=int(time.time()) - 10_000)
        assert verify_token(cfg, expired) is None
        assert (
            client.get(
                "/api/v3/auth/me", headers={"Authorization": f"Bearer {expired}"}
            ).status_code
            == 401
        )
        tampered = copy.copy(v_token)[:-4] + "AAAA"
        assert (
            client.get(
                "/api/v3/auth/me", headers={"Authorization": f"Bearer {tampered}"}
            ).status_code
            == 401
        )

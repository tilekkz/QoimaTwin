"""Stage 9 tests: Observability (/metrics, probes, JSON logs), Security & Tokens."""

from __future__ import annotations

import json
import logging
from pathlib import Path

import pytest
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
from app.api.security import SecuritySettings


def _build_secured_client(tmp_path: Path, *, rpm: int = 120, max_body: int = 2048) -> TestClient:
    auth = AuthConfig(
        secret="stage9-hardening-secret-32-bytes-minimum!",
        users={
            "viewer": UserCredential("viewer", ROLE_VIEWER, hash_password("vp1")),
            "operator": UserCredential("operator", ROLE_OPERATOR, hash_password("op1")),
            "admin": UserCredential("admin", ROLE_ADMIN, hash_password("ap1")),
        },
    )
    app = create_app(
        store_root=tmp_path / "store",
        auth=auth,
        security=SecuritySettings(rate_limit_rpm=rpm, max_body_bytes=max_body),
    )
    return TestClient(app)


def test_probes_prometheus_metrics_and_structured_logs(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    client = _build_secured_client(tmp_path)
    with caplog.at_level(logging.INFO, logger="qoima.access"):
        live = client.get("/health/live", headers={"X-Request-ID": "trace-req-001"})
        ready = client.get("/health/ready")
    assert live.status_code == 200
    assert live.json() == {"status": "alive", "service": "qoimatwin-v3"}
    assert live.headers["X-Request-ID"] == "trace-req-001"
    assert live.headers["X-Content-Type-Options"] == "nosniff"
    assert live.headers["X-Frame-Options"] == "DENY"
    assert live.headers["Referrer-Policy"] == "no-referrer"
    assert ready.status_code == 200 and ready.json()["status"] == "ready"

    parsed_logs = [
        json.loads(rec.getMessage()) for rec in caplog.records if rec.name == "qoima.access"
    ]
    assert any(row["request_id"] == "trace-req-001" and row["status"] == 200 for row in parsed_logs)

    metrics = client.get("/metrics")
    assert metrics.status_code == 200
    assert "qoima_http_requests_total" in metrics.text
    assert "qoima_http_request_duration_seconds_bucket" in metrics.text
    assert "qoima_emergency_stop_active" in metrics.text
    assert "qoima_live_sessions_active" in metrics.text


def test_rate_limit_429_and_body_size_guard_413(tmp_path: Path) -> None:
    client = _build_secured_client(tmp_path, rpm=3, max_body=256)
    tok = client.post(
        "/api/v3/auth/login", json={"username": "operator", "password": "op1"}
    ).json()["access_token"]
    auth_h = {"Authorization": f"Bearer {tok}"}

    # 1 login consumed 1st slot, 2nd & 3rd succeed, 4th trips 429.
    assert client.get("/api/v3/auth/me", headers=auth_h).status_code == 200
    assert client.get("/api/v3/auth/me", headers=auth_h).status_code == 200
    limited = client.get("/api/v3/auth/me", headers=auth_h)
    assert limited.status_code == 429
    assert limited.json()["error"]["code"] == "rate_limit_exceeded"
    assert int(limited.headers["Retry-After"]) >= 1

    # Probes & /metrics stay exempt from rate limiting.
    assert client.get("/health/live").status_code == 200
    assert "qoima_rate_limit_rejected_total 1" in client.get("/metrics").text

    # Oversized POST body rejected cleanly with 413.
    big_payload = {"question": "x" * 512}
    oversized = client.post("/api/v3/ai/explain", json=big_payload, headers=auth_h)
    assert oversized.status_code == 413
    assert oversized.json()["error"]["code"] == "payload_too_large"


def test_token_logout_revocation_and_scoped_api_key_lifecycle(tmp_path: Path) -> None:
    client = _build_secured_client(tmp_path)
    op_tok = client.post(
        "/api/v3/auth/login", json={"username": "operator", "password": "op1"}
    ).json()["access_token"]
    adm_tok = client.post(
        "/api/v3/auth/login", json={"username": "admin", "password": "ap1"}
    ).json()["access_token"]

    # Logout immediately revokes the bearer token.
    assert (
        client.post(
            "/api/v3/auth/logout", headers={"Authorization": f"Bearer {op_tok}"}
        ).status_code
        == 200
    )
    assert (
        client.get("/api/v3/auth/me", headers={"Authorization": f"Bearer {op_tok}"}).status_code
        == 401
    )

    # Non-admin cannot create or list API keys; Admin creates, uses via X-API-Key, & revokes.
    v_tok = client.post(
        "/api/v3/auth/login", json={"username": "viewer", "password": "vp1"}
    ).json()["access_token"]
    assert (
        client.get(
            "/api/v3/auth/api-keys", headers={"Authorization": f"Bearer {v_tok}"}
        ).status_code
        == 403
    )

    created = client.post(
        "/api/v3/auth/api-keys",
        json={"name": "amr-gateway", "role": ROLE_OPERATOR},
        headers={"Authorization": f"Bearer {adm_tok}"},
    )
    assert created.status_code == 201
    key_data = created.json()
    raw_key = key_data["api_key"]
    assert raw_key.startswith("qmk_")

    # List endpoint must NEVER leak raw api_key or key_hash.
    listing = client.get(
        "/api/v3/auth/api-keys", headers={"Authorization": f"Bearer {adm_tok}"}
    ).json()
    assert listing["total"] == 1
    assert "api_key" not in listing["api_keys"][0]
    assert "key_hash" not in listing["api_keys"][0]

    # Key authenticates via X-API-Key AND Bearer.
    assert (
        client.get("/api/v3/auth/me", headers={"X-API-Key": raw_key}).json()["authenticated"]
        is True
    )
    assert (
        client.get("/api/v3/auth/me", headers={"Authorization": f"Bearer {raw_key}"}).json()[
            "authenticated"
        ]
        is True
    )

    # Revoking key immediately blocks further access.
    del_resp = client.delete(
        f"/api/v3/auth/api-keys/{key_data['key_id']}",
        headers={"Authorization": f"Bearer {adm_tok}"},
    )
    assert del_resp.status_code == 200
    assert client.get("/api/v3/auth/me", headers={"X-API-Key": raw_key}).status_code == 401

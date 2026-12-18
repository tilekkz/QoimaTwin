"""Regression tests for audit Block B fixes (FIX-6 and FIX-7)."""

from __future__ import annotations

import asyncio
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api import create_app
from app.api.auth import ROLE_ADMIN, AuthConfig, UserCredential, hash_password
from app.api.security import SecuritySettings


def test_fix6_auth_from_env_rejects_zero_users(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("QOIMA_AUTH_SECRET", "valid-auth-secret-at-least-32-bytes-long!")
    monkeypatch.delenv("QOIMA_AUTH_USERS_JSON", raising=False)
    monkeypatch.delenv("QOIMA_AUTH_TOKENS_JSON", raising=False)

    with pytest.raises(ValueError, match="no users configured"):
        AuthConfig.from_env()


def test_fix7_untrusted_xff_cannot_bypass_rate_limit(tmp_path: Path) -> None:
    client = TestClient(
        create_app(
            store_root=tmp_path / "store",
            auth=None,
            security=SecuritySettings(rate_limit_rpm=2),
        )
    )
    assert client.get("/api/v3/auth/me", headers={"X-Forwarded-For": "1.1.1.1"}).status_code == 200
    assert client.get("/api/v3/auth/me", headers={"X-Forwarded-For": "2.2.2.2"}).status_code == 200
    limited = client.get("/api/v3/auth/me", headers={"X-Forwarded-For": "3.3.3.3"})
    assert limited.status_code == 429


def test_fix7_trusted_proxy_uses_xff(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("QOIMA_TRUSTED_PROXIES", "10.0.0.0/8, 127.0.0.1")
    settings = SecuritySettings.from_env()
    assert settings.trusted_proxies == ("10.0.0.0/8", "127.0.0.1")

    app = create_app(
        store_root=tmp_path / "store",
        auth=None,
        security=SecuritySettings(rate_limit_rpm=1, trusted_proxies=("10.0.0.0/8",)),
    )

    async def _run() -> tuple[int, int, int]:
        transport = httpx.ASGITransport(app=app, client=("10.0.0.5", 12345))
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
            r1 = await c.get("/api/v3/auth/me", headers={"X-Forwarded-For": "203.0.113.10"})
            r2 = await c.get("/api/v3/auth/me", headers={"X-Forwarded-For": "203.0.113.11"})
            r3 = await c.get("/api/v3/auth/me", headers={"X-Forwarded-For": "203.0.113.10"})
            return r1.status_code, r2.status_code, r3.status_code

    s1, s2, s3 = asyncio.run(_run())
    assert (s1, s2, s3) == (200, 200, 429)


def test_fix7_estop_trigger_exempt_from_rate_limit_but_reset_is_not(tmp_path: Path) -> None:
    auth = AuthConfig(
        secret="fix7-rate-limit-estop-secret-at-least-32-bytes!",
        users={"admin": UserCredential("admin", ROLE_ADMIN, hash_password("ap1"))},
    )
    client = TestClient(
        create_app(
            store_root=tmp_path / "store",
            auth=auth,
            security=SecuritySettings(rate_limit_rpm=2),
        )
    )
    tok = client.post("/api/v3/auth/login", json={"username": "admin", "password": "ap1"}).json()[
        "access_token"
    ]
    ah = {"Authorization": f"Bearer {tok}"}

    assert client.get("/api/v3/auth/me", headers=ah).status_code == 200
    assert client.get("/api/v3/auth/me", headers=ah).status_code == 429

    assert (
        client.post(
            "/api/v3/control/emergency-stop", json={"reason": "belt_jam"}, headers=ah
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v3/integrations/fleet/emergency-stop", json={"reason": "zone_trip"}, headers=ah
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/v3/control/emergency-stop/reset", json={"reason": "try_reset"}, headers=ah
        ).status_code
        == 429
    )

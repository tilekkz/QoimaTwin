"""Regression tests for audit Block B fixes (FIX-6 and FIX-7)."""

from __future__ import annotations

import asyncio
import os
import sqlite3
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api import create_app
from app.api.auth import ROLE_ADMIN, AuthConfig, UserCredential, hash_password
from app.api.security import SecuritySettings
from app.errors import InvalidInputError
from app.storage.ledger_db import LedgerDatabase, open_ledger_backend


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


class _FakePgCursor:
    def __init__(self, inner: sqlite3.Cursor) -> None:
        self._inner = inner

    def fetchone(self) -> dict[str, Any] | None:
        row = self._inner.fetchone()
        return dict(row) if row is not None else None

    def fetchall(self) -> list[dict[str, Any]]:
        return [dict(r) for r in self._inner.fetchall()]


class _FakePgConnection:
    """In-memory SQLite-backed psycopg 3 connection test double for FIX-8 offline CI."""

    def __init__(self, shared: sqlite3.Connection) -> None:
        self._conn = shared
        self.executed_sql: list[str] = []

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> _FakePgCursor:
        import psycopg.errors

        self.executed_sql.append(sql)
        normalized = sql.strip()
        if (
            "CREATE TABLE IF NOT EXISTS tenants" in normalized
            and "prevent_audit_mutation" in normalized
        ):
            from app.storage.ledger_db import _DDL_TABLES, _DDL_TRIGGERS

            self._conn.executescript(_DDL_TABLES)
            self._conn.executescript(_DDL_TRIGGERS)
            return _FakePgCursor(self._conn.execute("SELECT 1 WHERE 0"))
        if normalized in {"BEGIN", "SAVEPOINT sp_upd", "SAVEPOINT sp_del"}:
            return _FakePgCursor(self._conn.execute("SELECT 1 WHERE 0"))
        if normalized in {"ROLLBACK TO SAVEPOINT sp_upd", "ROLLBACK TO SAVEPOINT sp_del"}:
            return _FakePgCursor(self._conn.execute("SELECT 1 WHERE 0"))
        stmt = normalized.replace("%s", "?").replace("CAST(? AS jsonb)", "?")
        bound = tuple(int(v) if isinstance(v, bool) else v for v in params)
        try:
            return _FakePgCursor(self._conn.execute(stmt, bound))
        except sqlite3.IntegrityError as exc:
            raise psycopg.errors.IntegrityError(str(exc)) from exc

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()

    def close(self) -> None:
        pass


def test_fix8_open_ledger_backend_selects_sqlite_or_postgres(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("QOIMA_DATABASE_URL", raising=False)
    sqlite_backend = open_ledger_backend(db_path=tmp_path / "ledger.sqlite3")
    assert isinstance(sqlite_backend, LedgerDatabase)

    with pytest.raises(InvalidInputError, match="Unsupported"):
        open_ledger_backend(
            db_path=tmp_path / "ledger.sqlite3", database_url="mysql://user:pw@localhost/db"
        )

    shared = sqlite3.connect(":memory:", check_same_thread=False)
    shared.row_factory = sqlite3.Row
    import psycopg

    monkeypatch.setattr(
        psycopg,
        "connect",
        lambda *_a, **_kw: _FakePgConnection(shared),
    )
    from app.storage.ledger_pg import PostgresLedgerDatabase

    pg_backend = open_ledger_backend(
        db_path=tmp_path / "unused.sqlite3",
        database_url="postgresql://qoima:secret@localhost:5432/qoimatwin",
    )
    assert isinstance(pg_backend, PostgresLedgerDatabase)
    shared.close()


@pytest.mark.pg
def test_fix8_postgres_ledger_backend_contract(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.storage.ledger_pg import PostgresLedgerDatabase

    real_dsn = os.environ.get("QOIMA_TEST_DATABASE_URL", "").strip()
    shared: sqlite3.Connection | None = None
    if not real_dsn:
        shared = sqlite3.connect(":memory:", check_same_thread=False)
        shared.row_factory = sqlite3.Row
        import psycopg

        monkeypatch.setattr(
            psycopg,
            "connect",
            lambda *_a, **_kw: _FakePgConnection(shared),
        )
        dsn = "postgresql://qoima:test@localhost:5432/qoimatwin"
    else:
        dsn = real_dsn

    db = PostgresLedgerDatabase(dsn)
    assert db.verify_immutability_triggers() is True

    tid = "wh-pg-1"
    db.create_tenant(tid, "PG Warehouse")
    tenants = db.list_tenants()
    assert any(t["tenant_id"] == tid for t in tenants)

    estop = db.set_tenant_emergency_stop(
        tid, active=True, reason="pg_estop_test", actor="op1", actor_role="оператор"
    )
    assert estop["active"] is True
    assert db.get_tenant_emergency_stop(tid)["active"] is True

    dec = db.append_tenant_decision(
        tid, action="confirmed", plan_id="plan-pg-1", reason="net_gain", author="op1"
    )
    assert dec["action"] == "confirmed"
    pending = db.list_outbox(tid, status="pending")
    assert len(pending) == 2

    delivered: list[str] = []
    res = db.drain_outbox(tid, lambda ev: delivered.append(str(ev["event_id"])), limit=10)
    assert res == {"tenant_id": tid, "delivered": 2, "failed": 0}
    assert len(delivered) == 2
    assert db.list_outbox(tid, status="pending") == []
    if shared is not None:
        shared.close()

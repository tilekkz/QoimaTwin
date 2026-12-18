"""PostgreSQL 16 integration suite (`@pytest.mark.pg`).

Runs against real PostgreSQL 16 when `QOIMA_TEST_DATABASE_URL` is set (CI service
container), and against an offline SQLite-backed psycopg 3 double otherwise.
"""

from __future__ import annotations

import os
import sqlite3
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import psycopg
import pytest
from psycopg import errors as pg_errors

from app.storage.ledger_pg import PostgresLedgerDatabase
from tests.unit.test_review_block_b import _FakePgConnection


class _FileBackedFakePgConnection(_FakePgConnection):
    """Offline psycopg 3 double backed by a per-connection SQLite WAL handle."""

    def __init__(self, db_path: Path, lock: threading.Lock) -> None:
        conn = sqlite3.connect(str(db_path), timeout=30.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=30000")
        super().__init__(conn)
        self._lock = lock

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> Any:
        with self._lock:
            return super().execute(sql, params)

    def commit(self) -> None:
        with self._lock:
            super().commit()

    def rollback(self) -> None:
        with self._lock:
            super().rollback()

    def close(self) -> None:
        self._conn.close()


def _configure_pg_dsn(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> tuple[str, bool]:
    real_dsn = os.environ.get("QOIMA_TEST_DATABASE_URL", "").strip()
    if real_dsn:
        return real_dsn, True
    db_path = tmp_path / "fake_pg.sqlite3"
    lock = threading.Lock()
    monkeypatch.setattr(
        psycopg,
        "connect",
        lambda *_a, **_kw: _FileBackedFakePgConnection(db_path, lock),
    )
    return "postgresql://qoima:test@localhost:5432/qoimatwin", False


@pytest.mark.pg
def test_pg_immutability_triggers_block_update_and_delete(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    dsn, is_live = _configure_pg_dsn(monkeypatch, tmp_path)
    db = PostgresLedgerDatabase(dsn)
    assert db.verify_immutability_triggers() is True
    if not is_live:
        return
    tid = f"wh-imm-{uuid.uuid4().hex[:8]}"
    db.create_tenant(tid, "Immutability Warehouse")
    db.append_tenant_decision(
        tid, action="confirmed", plan_id="p-imm-1", reason="check", author="admin"
    )
    with psycopg.connect(dsn) as conn:
        conn.execute("SAVEPOINT sp_adv_upd")
        with pytest.raises(pg_errors.IntegrityError):
            conn.execute(
                "UPDATE advisory_decisions SET reason = 'tamper' WHERE tenant_id = %s",
                (tid,),
            )
        conn.execute("ROLLBACK TO SAVEPOINT sp_adv_upd")
        conn.execute("SAVEPOINT sp_adv_del")
        with pytest.raises(pg_errors.IntegrityError):
            conn.execute("DELETE FROM advisory_decisions WHERE tenant_id = %s", (tid,))
        conn.execute("ROLLBACK TO SAVEPOINT sp_adv_del")


@pytest.mark.pg
def test_pg_concurrent_outbox_drain_delivers_exactly_once(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    dsn, _is_live = _configure_pg_dsn(monkeypatch, tmp_path)
    db_a = PostgresLedgerDatabase(dsn)
    db_b = PostgresLedgerDatabase(dsn)
    tid = f"wh-conc-{uuid.uuid4().hex[:8]}"
    db_a.create_tenant(tid, "Concurrent Outbox WH")
    for idx in range(6):
        db_a.append_tenant_decision(
            tid,
            action="confirmed",
            plan_id=f"plan-{idx}",
            reason="batch_test",
            author="op1",
        )
    expected_ids = {ev["event_id"] for ev in db_a.list_outbox(tid, status="pending")}
    assert len(expected_ids) == 6

    delivered_lock = threading.Lock()
    delivered_ids: list[str] = []

    def _worker(backend: PostgresLedgerDatabase) -> None:
        def _publish(ev: dict[str, Any]) -> None:
            with delivered_lock:
                delivered_ids.append(str(ev["event_id"]))

        for _ in range(10):
            res = backend.drain_outbox(tid, _publish, limit=2, claim_timeout_s=60.0)
            if res["delivered"] == 0 and res["failed"] == 0:
                break

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(_worker, db_a)
        f2 = pool.submit(_worker, db_b)
        f1.result()
        f2.result()

    assert len(delivered_ids) == len(expected_ids)
    assert set(delivered_ids) == expected_ids
    assert db_a.list_outbox(tid, status="pending") == []


@pytest.mark.pg
def test_pg_stale_in_flight_outbox_reclaim_and_tenant_isolation(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    dsn, _is_live = _configure_pg_dsn(monkeypatch, tmp_path)
    db = PostgresLedgerDatabase(dsn)
    tid_a = f"wh-iso-a-{uuid.uuid4().hex[:8]}"
    tid_b = f"wh-iso-b-{uuid.uuid4().hex[:8]}"
    db.create_tenant(tid_a, "Tenant A")
    db.create_tenant(tid_b, "Tenant B")
    db.append_tenant_decision(tid_a, action="confirmed", plan_id="p-a", reason="a", author="op")
    db.append_tenant_decision(tid_b, action="rejected", plan_id="p-b", reason="b", author="op")

    outbox_a = db.list_outbox(tid_a, status="pending")
    outbox_b = db.list_outbox(tid_b, status="pending")
    assert {e["tenant_id"] for e in outbox_a} == {tid_a}
    assert {e["tenant_id"] for e in outbox_b} == {tid_b}

    stale_time = (datetime.now(UTC) - timedelta(seconds=120)).isoformat()
    target_id = outbox_a[0]["event_id"]
    with db._connect() as conn:
        conn.execute(
            "UPDATE outbox_events SET status = 'in_flight', claimed_at = %s, "
            "claim_token = 'stale' WHERE event_id = %s",
            (stale_time, target_id),
        )
    reclaimed: list[str] = []
    db.drain_outbox(tid_a, lambda ev: reclaimed.append(str(ev["event_id"])), claim_timeout_s=30)
    assert target_id in reclaimed


@pytest.mark.pg
def test_pg_listen_notify_on_outbox_insert(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    dsn, is_live = _configure_pg_dsn(monkeypatch, tmp_path)
    db = PostgresLedgerDatabase(dsn)
    if not is_live:
        sql_text = db.migration_path.read_text(encoding="utf-8")
        assert "pg_notify('qoima_live_events'" in sql_text
        assert "trg_outbox_notify" in sql_text
        return
    tid = f"wh-ntf-{uuid.uuid4().hex[:8]}"
    db.create_tenant(tid, "Notify Warehouse")
    with psycopg.connect(dsn, autocommit=True) as listener:
        listener.execute("LISTEN qoima_live_events")
        db.append_tenant_decision(
            tid, action="confirmed", plan_id="p-ntf", reason="notify", author="op"
        )
        received = list(listener.notifies(timeout=2.0, stop_after=1))
    assert len(received) >= 1
    assert received[0].channel == "qoima_live_events"
    assert tid in received[0].payload

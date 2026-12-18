"""Regression tests for audit Block C fixes (FIX-13 through FIX-17)."""

from __future__ import annotations

import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from app.storage.ledger_db import LedgerDatabase


def test_fix13_concurrent_drain_delivers_each_event_exactly_once(tmp_path: Path) -> None:
    db = LedgerDatabase(tmp_path / "ledger.sqlite3")
    db.create_tenant("t1", "Concurrent DC")
    for idx in range(20):
        db.append_tenant_decision(
            "t1", action="confirmed", plan_id=f"p-{idx}", reason="race", author="op"
        )

    lock = threading.Lock()
    delivered_ids: list[str] = []

    def _publish(ev: dict[str, Any]) -> None:
        time.sleep(0.01)
        with lock:
            delivered_ids.append(str(ev["event_id"]))

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(db.drain_outbox, "t1", _publish, limit=20)
        f2 = pool.submit(db.drain_outbox, "t1", _publish, limit=20)
        r1 = f1.result()
        r2 = f2.result()

    assert r1["delivered"] + r2["delivered"] == 20
    assert r1["failed"] == 0 and r2["failed"] == 0
    assert len(delivered_ids) == 20
    assert len(set(delivered_ids)) == 20
    assert db.list_outbox("t1", status="pending") == []


def test_fix13_stale_in_flight_event_reclaimed_after_timeout(tmp_path: Path) -> None:
    db = LedgerDatabase(tmp_path / "ledger.sqlite3")
    db.create_tenant("t1", "Stale DC")
    db.append_tenant_decision("t1", action="confirmed", plan_id="p-stale", reason="r", author="op")

    old_ts = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()
    conn = sqlite3.connect(str(db.db_path))
    try:
        conn.execute(
            "UPDATE outbox_events SET status = 'in_flight', claimed_at = ?, claim_token = 'old'",
            (old_ts,),
        )
        conn.commit()
    finally:
        conn.close()

    delivered_ids: list[str] = []
    res = db.drain_outbox(
        "t1",
        lambda ev: delivered_ids.append(str(ev["event_id"])),
        limit=10,
        claim_timeout_s=10.0,
    )
    assert res == {"tenant_id": "t1", "delivered": 1, "failed": 0}
    assert len(delivered_ids) == 1
    assert db.list_outbox("t1", status="delivered")[0]["event_id"] == delivered_ids[0]

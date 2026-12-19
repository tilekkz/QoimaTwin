"""Hypothesis property tests for LedgerDatabase immutability, isolation, and outbox delivery."""

from __future__ import annotations

import sqlite3
import tempfile
from pathlib import Path

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from app.storage.ledger_db import LedgerDatabase

_ACTIONS = st.sampled_from(["confirmed", "rejected", "deferred"])
_OPS = st.lists(
    st.one_of(
        st.tuples(st.just("decision"), _ACTIONS),
        st.tuples(st.just("estop"), st.booleans()),
    ),
    min_size=1,
    max_size=12,
)


@pytest.mark.property
@settings(max_examples=20, deadline=None)
@given(ops=_OPS)
def test_property_immutability_triggers_block_update_and_delete(
    ops: list[tuple[str, str | bool]],
) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        db = LedgerDatabase(Path(tmp) / "ledger.sqlite3")
        db.create_tenant("wh-prop", "Property DC")
        has_decision = False
        has_audit = False
        for idx, (kind, value) in enumerate(ops):
            if kind == "decision":
                assert isinstance(value, str)
                db.append_tenant_decision(
                    "wh-prop", action=value, plan_id=f"p-{idx}", reason="r", author="op"
                )
                has_decision = True
            else:
                assert isinstance(value, bool)
                db.set_tenant_emergency_stop(
                    "wh-prop", active=value, reason=f"r-{idx}", actor="op", actor_role="оператор"
                )
                has_audit = True

        conn = sqlite3.connect(str(db.db_path))
        try:
            if has_decision:
                with pytest.raises(sqlite3.IntegrityError):
                    conn.execute("UPDATE advisory_decisions SET reason = 'tampered'")
                with pytest.raises(sqlite3.IntegrityError):
                    conn.execute("DELETE FROM advisory_decisions")
            if has_audit:
                with pytest.raises(sqlite3.IntegrityError):
                    conn.execute("UPDATE control_audit_events SET actor = 'tampered'")
                with pytest.raises(sqlite3.IntegrityError):
                    conn.execute("DELETE FROM control_audit_events")
        finally:
            conn.close()


@pytest.mark.property
@settings(max_examples=20, deadline=None)
@given(ops=_OPS)
def test_property_tenant_isolation_never_leaks_across_tenants(
    ops: list[tuple[str, str | bool]],
) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        db = LedgerDatabase(Path(tmp) / "ledger.sqlite3")
        db.create_tenant("wh-a", "Warehouse A")
        db.create_tenant("wh-b", "Warehouse B")
        for idx, (kind, value) in enumerate(ops):
            if kind == "decision":
                assert isinstance(value, str)
                db.append_tenant_decision(
                    "wh-a", action=value, plan_id=f"p-{idx}", reason="r", author="op"
                )
            else:
                assert isinstance(value, bool)
                db.set_tenant_emergency_stop("wh-a", active=value, reason="r", actor="op")

        assert db.get_tenant_emergency_stop("wh-b")["active"] is False
        assert db.list_outbox("wh-b") == []
        assert len(db.list_outbox("wh-a", status="pending")) == len(ops)


@pytest.mark.property
@settings(max_examples=20, deadline=None)
@given(
    n_events=st.integers(min_value=1, max_value=15),
    batch_limit=st.integers(min_value=1, max_value=6),
)
def test_property_outbox_events_delivered_exactly_once(
    n_events: int,
    batch_limit: int,
) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        db = LedgerDatabase(Path(tmp) / "ledger.sqlite3")
        db.create_tenant("wh-out", "Outbox DC")
        for idx in range(n_events):
            db.append_tenant_decision(
                "wh-out",
                action="confirmed",
                plan_id=f"plan-{idx}",
                reason="prop",
                author="op",
            )
        delivered_ids: list[str] = []
        while db.list_outbox("wh-out", status="pending"):
            res = db.drain_outbox(
                "wh-out",
                lambda ev: delivered_ids.append(str(ev["event_id"])),
                limit=batch_limit,
            )
            assert res["failed"] == 0
        assert len(delivered_ids) == n_events
        assert len(set(delivered_ids)) == n_events
        assert db.list_outbox("wh-out", status="pending") == []

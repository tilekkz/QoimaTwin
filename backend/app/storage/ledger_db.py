"""Relational ledger with SQLite WAL, DB-level immutability triggers, & transactional outbox."""

from __future__ import annotations

import hashlib
import os
import sqlite3
import threading
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Final, Protocol

from app.errors import AppError, InvalidInputError
from app.storage.canonical_json import canonical_bytes, parse_json

GENESIS_SHA256: Final[str] = "0" * 64

_DDL_TABLES: Final[str] = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS tenants (
    tenant_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    region TEXT NOT NULL DEFAULT 'eu-central',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_emergency_stops (
    tenant_id TEXT PRIMARY KEY REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    active INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT 'system',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS advisory_decisions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    decision_id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    action TEXT NOT NULL CHECK (action IN ('confirmed', 'rejected', 'deferred')),
    plan_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    author TEXT NOT NULL,
    prev_sha256 TEXT NOT NULL,
    entry_sha256 TEXT NOT NULL,
    recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS control_audit_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL,
    actor TEXT NOT NULL,
    actor_role TEXT,
    payload_json TEXT NOT NULL,
    prev_sha256 TEXT NOT NULL,
    entry_sha256 TEXT NOT NULL,
    recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_events (
    event_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id) ON DELETE RESTRICT,
    aggregate_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'in_flight', 'delivered', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    claimed_at TEXT,
    claim_token TEXT,
    created_at TEXT NOT NULL,
    delivered_at TEXT
);
"""

_DDL_TRIGGERS: Final[str] = """
CREATE TRIGGER IF NOT EXISTS trg_advisory_no_update
BEFORE UPDATE ON advisory_decisions
BEGIN
    SELECT RAISE(ABORT, 'immutable ledger table advisory_decisions forbids UPDATE');
END;

CREATE TRIGGER IF NOT EXISTS trg_advisory_no_delete
BEFORE DELETE ON advisory_decisions
BEGIN
    SELECT RAISE(ABORT, 'immutable ledger table advisory_decisions forbids DELETE');
END;

CREATE TRIGGER IF NOT EXISTS trg_control_audit_no_update
BEFORE UPDATE ON control_audit_events
BEGIN
    SELECT RAISE(ABORT, 'immutable ledger table control_audit_events forbids UPDATE');
END;

CREATE TRIGGER IF NOT EXISTS trg_control_audit_no_delete
BEFORE DELETE ON control_audit_events
BEGIN
    SELECT RAISE(ABORT, 'immutable ledger table control_audit_events forbids DELETE');
END;
"""


class TenantNotFoundError(AppError):
    code = "tenant_not_found"
    http_status = 404


class TenantConflictError(AppError):
    code = "tenant_conflict"
    http_status = 409


class LedgerBackend(Protocol):
    """Unified relational ledger interface backed by SQLite WAL or PostgreSQL 16."""

    def create_tenant(
        self,
        tenant_id: str,
        name: str,
        *,
        region: str = "eu-central",
        timezone: str = "UTC",
    ) -> dict[str, Any]: ...

    def list_tenants(self) -> list[dict[str, Any]]: ...

    def get_tenant_emergency_stop(self, tenant_id: str) -> dict[str, Any]: ...

    def set_tenant_emergency_stop(
        self,
        tenant_id: str,
        *,
        active: bool,
        reason: str,
        actor: str,
        actor_role: str | None = None,
    ) -> dict[str, Any]: ...

    def append_tenant_decision(
        self,
        tenant_id: str,
        *,
        action: str,
        plan_id: str,
        reason: str,
        author: str,
    ) -> dict[str, Any]: ...

    def list_outbox(
        self, tenant_id: str | None = None, *, status: str | None = None
    ) -> list[dict[str, Any]]: ...

    def drain_outbox(
        self,
        tenant_id: str,
        publisher: Callable[[dict[str, Any]], None],
        *,
        limit: int = 50,
        claim_timeout_s: float = 60.0,
    ) -> dict[str, Any]: ...

    def verify_immutability_triggers(self) -> bool: ...


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _chain_sha(payload: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_bytes(payload)).hexdigest()


class LedgerDatabase:
    """Thread-safe SQLite WAL relational store with triggers & transactional outbox."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        with self._connect() as conn:
            conn.executescript(_DDL_TABLES)
            conn.executescript(_DDL_TRIGGERS)
            self._ensure_outbox_claim_columns(conn)

    @staticmethod
    def _ensure_outbox_claim_columns(conn: sqlite3.Connection) -> None:
        cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(outbox_events)").fetchall()}
        if "claimed_at" not in cols:
            conn.execute("ALTER TABLE outbox_events ADD COLUMN claimed_at TEXT")
        if "claim_token" not in cols:
            conn.execute("ALTER TABLE outbox_events ADD COLUMN claim_token TEXT")

    def _open_conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = self._open_conn()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _require_tenant(self, conn: sqlite3.Connection, tenant_id: str) -> None:
        row = conn.execute(
            "SELECT tenant_id FROM tenants WHERE tenant_id = ?",
            (tenant_id,),
        ).fetchone()
        if row is None:
            raise TenantNotFoundError(f"Unknown warehouse tenant {tenant_id!r}")

    def create_tenant(
        self,
        tenant_id: str,
        name: str,
        *,
        region: str = "eu-central",
        timezone: str = "UTC",
    ) -> dict[str, Any]:
        """Create an isolated warehouse tenant with clear E-STOP state."""
        now = _now_iso()
        with self._lock, self._connect() as conn:
            existing = conn.execute(
                "SELECT 1 FROM tenants WHERE tenant_id = ?", (tenant_id,)
            ).fetchone()
            if existing is not None:
                raise TenantConflictError(f"Tenant {tenant_id!r} already exists")
            conn.execute(
                "INSERT INTO tenants(tenant_id, name, region, timezone, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (tenant_id, name.strip(), region.strip(), timezone.strip(), now),
            )
            conn.execute(
                "INSERT INTO tenant_emergency_stops"
                "(tenant_id, active, reason, updated_by, updated_at) "
                "VALUES (?, 0, '', 'system', ?)",
                (tenant_id, now),
            )
        return {
            "tenant_id": tenant_id,
            "name": name.strip(),
            "region": region.strip(),
            "timezone": timezone.strip(),
            "created_at": now,
            "emergency_stop_active": False,
        }

    def list_tenants(self) -> list[dict[str, Any]]:
        """List all warehouse tenants with live E-STOP flag and pending outbox count."""
        sql = """
        SELECT t.tenant_id, t.name, t.region, t.timezone, t.created_at,
               COALESCE(e.active, 0) AS estop_active,
               (SELECT COUNT(*) FROM outbox_events o
                 WHERE o.tenant_id = t.tenant_id AND o.status = 'pending') AS pending_outbox
        FROM tenants t
        LEFT JOIN tenant_emergency_stops e ON e.tenant_id = t.tenant_id
        ORDER BY t.created_at ASC, t.tenant_id ASC
        """
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql).fetchall()
        return [
            {
                "tenant_id": r["tenant_id"],
                "name": r["name"],
                "region": r["region"],
                "timezone": r["timezone"],
                "created_at": r["created_at"],
                "emergency_stop_active": bool(r["estop_active"]),
                "pending_outbox_count": int(r["pending_outbox"]),
            }
            for r in rows
        ]

    def get_tenant_emergency_stop(self, tenant_id: str) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            self._require_tenant(conn, tenant_id)
            row = conn.execute(
                "SELECT tenant_id, active, reason, updated_by, updated_at "
                "FROM tenant_emergency_stops WHERE tenant_id = ?",
                (tenant_id,),
            ).fetchone()
        assert row is not None
        return {
            "tenant_id": row["tenant_id"],
            "active": bool(row["active"]),
            "reason": row["reason"],
            "updated_by": row["updated_by"],
            "updated_at": row["updated_at"],
        }

    def _insert_outbox_row(
        self,
        conn: sqlite3.Connection,
        *,
        outbox_id: str,
        tenant_id: str,
        aggregate_type: str,
        aggregate_id: str,
        event_type: str,
        payload_text: str,
        now: str,
    ) -> None:
        conn.execute(
            "INSERT INTO outbox_events(event_id, tenant_id, aggregate_type, aggregate_id, "
            "event_type, payload_json, status, attempts, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)",
            (outbox_id, tenant_id, aggregate_type, aggregate_id, event_type, payload_text, now),
        )

    def _insert_control_audit_row(
        self,
        conn: sqlite3.Connection,
        *,
        event_id: str,
        tenant_id: str,
        event_type: str,
        actor: str,
        actor_role: str | None,
        payload_text: str,
        payload: dict[str, Any],
        now: str,
    ) -> None:
        prev_row = conn.execute(
            "SELECT entry_sha256 FROM control_audit_events WHERE tenant_id = ? "
            "ORDER BY seq DESC LIMIT 1",
            (tenant_id,),
        ).fetchone()
        prev_sha = str(prev_row["entry_sha256"]) if prev_row else GENESIS_SHA256
        entry_sha = _chain_sha(
            {
                "id": event_id,
                "tenant": tenant_id,
                "type": event_type,
                "p": payload,
                "prev": prev_sha,
            }
        )
        conn.execute(
            "INSERT INTO control_audit_events(event_id, tenant_id, event_type, actor, "
            "actor_role, payload_json, prev_sha256, entry_sha256, recorded_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                event_id,
                tenant_id,
                event_type,
                actor,
                actor_role,
                payload_text,
                prev_sha,
                entry_sha,
                now,
            ),
        )

    def _append_control_audit_and_outbox(
        self,
        conn: sqlite3.Connection,
        *,
        tenant_id: str,
        aggregate_type: str,
        event_type: str,
        actor: str,
        actor_role: str | None,
        payload: dict[str, Any],
        now: str,
    ) -> tuple[str, str]:
        event_id, outbox_id = f"aud-{uuid.uuid4().hex[:12]}", f"out-{uuid.uuid4().hex[:12]}"
        payload_text = canonical_bytes(payload).decode("utf-8")
        self._insert_control_audit_row(
            conn,
            event_id=event_id,
            tenant_id=tenant_id,
            event_type=event_type,
            actor=actor,
            actor_role=actor_role,
            payload_text=payload_text,
            payload=payload,
            now=now,
        )
        self._insert_outbox_row(
            conn,
            outbox_id=outbox_id,
            tenant_id=tenant_id,
            aggregate_type=aggregate_type,
            aggregate_id=tenant_id,
            event_type=event_type,
            payload_text=payload_text,
            now=now,
        )
        return event_id, outbox_id

    def set_tenant_emergency_stop(
        self,
        tenant_id: str,
        *,
        active: bool,
        reason: str,
        actor: str,
        actor_role: str | None = None,
    ) -> dict[str, Any]:
        """Atomically update tenant E-STOP, append immutable audit row, & enqueue outbox."""
        now = _now_iso()
        clean_reason = reason.strip()
        payload = {"active": active, "reason": clean_reason, "tenant_id": tenant_id}
        with self._lock, self._connect() as conn:
            self._require_tenant(conn, tenant_id)
            conn.execute(
                "UPDATE tenant_emergency_stops SET active = ?, reason = ?, updated_by = ?, "
                "updated_at = ? WHERE tenant_id = ?",
                (1 if active else 0, clean_reason, actor, now, tenant_id),
            )
            event_id, outbox_id = self._append_control_audit_and_outbox(
                conn,
                tenant_id=tenant_id,
                aggregate_type="emergency_stop",
                event_type="tenant_estop_changed",
                actor=actor,
                actor_role=actor_role,
                payload=payload,
                now=now,
            )
        return {
            "tenant_id": tenant_id,
            "active": active,
            "reason": clean_reason,
            "updated_by": actor,
            "updated_at": now,
            "audit_event_id": event_id,
            "outbox_event_id": outbox_id,
        }

    def _insert_advisory_and_outbox(
        self,
        conn: sqlite3.Connection,
        *,
        tenant_id: str,
        dec_id: str,
        outbox_id: str,
        payload: dict[str, Any],
        now: str,
    ) -> str:
        prev_row = conn.execute(
            "SELECT entry_sha256 FROM advisory_decisions WHERE tenant_id = ? "
            "ORDER BY seq DESC LIMIT 1",
            (tenant_id,),
        ).fetchone()
        prev_sha = str(prev_row["entry_sha256"]) if prev_row else GENESIS_SHA256
        entry_sha = _chain_sha({**payload, "prev": prev_sha})
        conn.execute(
            "INSERT INTO advisory_decisions"
            "(decision_id, tenant_id, action, plan_id, reason, "
            "author, prev_sha256, entry_sha256, recorded_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                dec_id,
                tenant_id,
                payload["action"],
                payload["plan_id"],
                payload["reason"],
                payload["author"],
                prev_sha,
                entry_sha,
                now,
            ),
        )
        conn.execute(
            "INSERT INTO outbox_events(event_id, tenant_id, aggregate_type, aggregate_id, "
            "event_type, payload_json, status, attempts, created_at) "
            "VALUES (?, ?, 'advisory_decision', ?, 'advisory_decision_recorded', "
            "?, 'pending', 0, ?)",
            (outbox_id, tenant_id, dec_id, canonical_bytes(payload).decode("utf-8"), now),
        )
        return entry_sha

    def append_tenant_decision(
        self,
        tenant_id: str,
        *,
        action: str,
        plan_id: str,
        reason: str,
        author: str,
    ) -> dict[str, Any]:
        """Atomically append immutable advisory decision & enqueue outbox event."""
        if action not in {"confirmed", "rejected", "deferred"}:
            raise InvalidInputError(f"Invalid decision action {action!r}")
        now = _now_iso()
        dec_id = f"dec-{uuid.uuid4().hex[:12]}"
        outbox_id = f"out-{uuid.uuid4().hex[:12]}"
        payload = {
            "decision_id": dec_id,
            "tenant_id": tenant_id,
            "action": action,
            "plan_id": plan_id,
            "reason": reason.strip(),
            "author": author,
        }
        with self._lock, self._connect() as conn:
            self._require_tenant(conn, tenant_id)
            entry_sha = self._insert_advisory_and_outbox(
                conn,
                tenant_id=tenant_id,
                dec_id=dec_id,
                outbox_id=outbox_id,
                payload=payload,
                now=now,
            )
        return {
            **payload,
            "entry_sha256": entry_sha,
            "outbox_event_id": outbox_id,
            "recorded_at": now,
        }

    def list_outbox(
        self, tenant_id: str | None = None, *, status: str | None = None
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if tenant_id is not None:
            clauses.append("tenant_id = ?")
            params.append(tenant_id)
        if status is not None:
            clauses.append("status = ?")
            params.append(status)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = (
            f"SELECT event_id, tenant_id, aggregate_type, aggregate_id, event_type, "
            f"payload_json, status, attempts, last_error, created_at, delivered_at "
            f"FROM outbox_events {where} ORDER BY created_at ASC, event_id ASC"
        )
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, tuple(params)).fetchall()
        return [
            {
                "event_id": r["event_id"],
                "tenant_id": r["tenant_id"],
                "aggregate_type": r["aggregate_type"],
                "aggregate_id": r["aggregate_id"],
                "event_type": r["event_type"],
                "payload": parse_json(str(r["payload_json"]).encode("utf-8")),
                "status": r["status"],
                "attempts": int(r["attempts"]),
                "last_error": r["last_error"],
                "created_at": r["created_at"],
                "delivered_at": r["delivered_at"],
            }
            for r in rows
        ]

    def _claim_outbox_batch(
        self, tenant_id: str, *, limit: int, claim_timeout_s: float
    ) -> tuple[str, list[sqlite3.Row]]:
        now = datetime.now(UTC)
        cutoff_iso = (now - timedelta(seconds=max(0.0, claim_timeout_s))).isoformat()
        claim_token = uuid.uuid4().hex
        with self._lock, self._connect() as conn:
            self._require_tenant(conn, tenant_id)
            conn.execute(
                "UPDATE outbox_events SET status = 'pending', claimed_at = NULL, "
                "claim_token = NULL "
                "WHERE tenant_id = ? AND status = 'in_flight' AND claimed_at <= ?",
                (tenant_id, cutoff_iso),
            )
            rows = conn.execute(
                "UPDATE outbox_events SET status = 'in_flight', claimed_at = ?, claim_token = ? "
                "WHERE event_id IN ("
                "SELECT event_id FROM outbox_events WHERE tenant_id = ? AND status = 'pending' "
                "ORDER BY created_at ASC, event_id ASC LIMIT ?"
                ") AND status = 'pending' "
                "RETURNING event_id, tenant_id, event_type, payload_json",
                (now.isoformat(), claim_token, tenant_id, max(1, limit)),
            ).fetchall()
        return claim_token, rows

    def drain_outbox(
        self,
        tenant_id: str,
        publisher: Callable[[dict[str, Any]], None],
        *,
        limit: int = 50,
        claim_timeout_s: float = 60.0,
    ) -> dict[str, Any]:
        """Claim pending outbox events atomically and deliver without double-delivery."""
        claim_token, rows = self._claim_outbox_batch(
            tenant_id, limit=limit, claim_timeout_s=claim_timeout_s
        )
        delivered, failed = 0, 0
        for r in rows:
            event = {
                "event_id": r["event_id"],
                "tenant_id": r["tenant_id"],
                "event_type": r["event_type"],
                "payload": parse_json(str(r["payload_json"]).encode("utf-8")),
            }
            try:
                publisher(event)
            except Exception as exc:
                failed += 1
                self._release_outbox_row(r["event_id"], claim_token, error=str(exc)[:240])
            else:
                delivered += 1
                self._complete_outbox_row(r["event_id"], claim_token)
        return {"tenant_id": tenant_id, "delivered": delivered, "failed": failed}

    def _complete_outbox_row(self, event_id: str, claim_token: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE outbox_events SET status = 'delivered', attempts = attempts + 1, "
                "delivered_at = ?, claimed_at = NULL, claim_token = NULL "
                "WHERE event_id = ? AND claim_token = ?",
                (_now_iso(), event_id, claim_token),
            )

    def _release_outbox_row(self, event_id: str, claim_token: str, *, error: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE outbox_events SET status = 'pending', attempts = attempts + 1, "
                "last_error = ?, claimed_at = NULL, claim_token = NULL "
                "WHERE event_id = ? AND claim_token = ?",
                (error, event_id, claim_token),
            )

    def verify_immutability_triggers(self) -> bool:
        """Probe SQLite trigger enforcement by asserting UPDATE & DELETE fail inside rollback."""
        conn = self._open_conn()
        try:
            conn.execute("BEGIN")
            tid = f"__probe_{uuid.uuid4().hex[:8]}"
            now = _now_iso()
            conn.execute(
                "INSERT INTO tenants(tenant_id, name, created_at) VALUES (?, 'probe', ?)",
                (tid, now),
            )
            conn.execute(
                "INSERT INTO control_audit_events(event_id, tenant_id, event_type, actor, "
                "actor_role, payload_json, prev_sha256, entry_sha256, recorded_at) "
                "VALUES (?, ?, 'probe', 'sys', 'sys', '{}', ?, ?, ?)",
                (f"ev-{tid}", tid, GENESIS_SHA256, "a" * 64, now),
            )
            update_blocked = False
            delete_blocked = False
            try:
                conn.execute(
                    "UPDATE control_audit_events SET actor = 'tamper' WHERE tenant_id = ?", (tid,)
                )
            except sqlite3.IntegrityError:
                update_blocked = True
            try:
                conn.execute("DELETE FROM control_audit_events WHERE tenant_id = ?", (tid,))
            except sqlite3.IntegrityError:
                delete_blocked = True
            conn.rollback()
            return update_blocked and delete_blocked
        finally:
            conn.close()


def open_ledger_backend(*, db_path: Path, database_url: str | None = None) -> LedgerBackend:
    """Instantiate PostgreSQL 16 ledger when QOIMA_DATABASE_URL is set, else SQLite WAL."""
    raw_url = database_url if database_url is not None else os.environ.get("QOIMA_DATABASE_URL", "")
    url = raw_url.strip()
    if not url or url.startswith("sqlite:"):
        return LedgerDatabase(db_path)
    if url.startswith(("postgresql://", "postgres://")):
        from app.storage.ledger_pg import PostgresLedgerDatabase

        return PostgresLedgerDatabase(url)
    scheme = url.split(":", 1)[0]
    raise InvalidInputError(f"Unsupported ledger database URL scheme {scheme!r}")


__all__ = [
    "GENESIS_SHA256",
    "LedgerBackend",
    "LedgerDatabase",
    "TenantConflictError",
    "TenantNotFoundError",
    "open_ledger_backend",
]

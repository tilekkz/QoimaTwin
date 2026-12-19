"""PostgreSQL 16 LedgerBackend implementation using psycopg 3 & DDL triggers."""

from __future__ import annotations

import threading
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import psycopg
from psycopg import errors as pg_errors
from psycopg.rows import dict_row

from app.errors import InvalidInputError
from app.storage.canonical_json import canonical_bytes, parse_json
from app.storage.ledger_db import (
    GENESIS_SHA256,
    TenantConflictError,
    TenantNotFoundError,
    _chain_sha,
)

PgConnection = psycopg.Connection[dict[str, Any]]


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _as_iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _decode_jsonb(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    parsed = parse_json(str(value).encode("utf-8"))
    if isinstance(parsed, dict):
        return parsed
    raise ValueError("Outbox JSONB payload must be an object")


def _default_pg_migration() -> Path:
    return (
        Path(__file__).resolve().parents[2]
        / "migrations"
        / "postgres"
        / "0001_init_v3_immutable_outbox.sql"
    )


class PostgresLedgerDatabase:
    """Thread-safe PostgreSQL 16 ledger enforcing immutability triggers & outbox."""

    def __init__(self, dsn: str, *, migration_path: Path | None = None) -> None:
        self.dsn = dsn
        self.migration_path = migration_path or _default_pg_migration()
        self._lock = threading.Lock()
        ddl_sql = self.migration_path.read_text(encoding="utf-8")
        with self._connect() as conn:
            conn.execute(ddl_sql)

    @contextmanager
    def _connect(self) -> Iterator[PgConnection]:
        conn = psycopg.connect(self.dsn, row_factory=dict_row)
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _require_tenant(self, conn: PgConnection, tenant_id: str) -> None:
        row = conn.execute(
            "SELECT tenant_id FROM tenants WHERE tenant_id = %s", (tenant_id,)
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
        now = _now_iso()
        with self._lock, self._connect() as conn:
            existing = conn.execute(
                "SELECT 1 FROM tenants WHERE tenant_id = %s", (tenant_id,)
            ).fetchone()
            if existing is not None:
                raise TenantConflictError(f"Tenant {tenant_id!r} already exists")
            conn.execute(
                "INSERT INTO tenants(tenant_id, name, region, timezone, created_at) "
                "VALUES (%s, %s, %s, %s, %s)",
                (tenant_id, name.strip(), region.strip(), timezone.strip(), now),
            )
            conn.execute(
                "INSERT INTO tenant_emergency_stops"
                "(tenant_id, active, reason, updated_by, updated_at) "
                "VALUES (%s, %s, '', 'system', %s)",
                (tenant_id, False, now),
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
        sql = (
            "SELECT t.tenant_id, t.name, t.region, t.timezone, t.created_at, "
            "COALESCE(e.active, FALSE) AS estop_active, "
            "(SELECT COUNT(*) FROM outbox_events o "
            "WHERE o.tenant_id = t.tenant_id AND o.status = 'pending') AS pending_outbox "
            "FROM tenants t "
            "LEFT JOIN tenant_emergency_stops e ON e.tenant_id = t.tenant_id "
            "ORDER BY t.created_at ASC, t.tenant_id ASC"
        )
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql).fetchall()
        return [
            {
                "tenant_id": str(r["tenant_id"]),
                "name": str(r["name"]),
                "region": str(r["region"]),
                "timezone": str(r["timezone"]),
                "created_at": _as_iso(r["created_at"]),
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
                "FROM tenant_emergency_stops WHERE tenant_id = %s",
                (tenant_id,),
            ).fetchone()
        assert row is not None
        return {
            "tenant_id": str(row["tenant_id"]),
            "active": bool(row["active"]),
            "reason": str(row["reason"]),
            "updated_by": str(row["updated_by"]),
            "updated_at": _as_iso(row["updated_at"]),
        }

    def _insert_outbox_row(
        self,
        conn: PgConnection,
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
            "VALUES (%s, %s, %s, %s, %s, CAST(%s AS jsonb), 'pending', 0, %s)",
            (outbox_id, tenant_id, aggregate_type, aggregate_id, event_type, payload_text, now),
        )

    def _insert_control_audit_row(
        self,
        conn: PgConnection,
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
            "SELECT entry_sha256 FROM control_audit_events WHERE tenant_id = %s "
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
            "VALUES (%s, %s, %s, %s, %s, CAST(%s AS jsonb), %s, %s, %s)",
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

    def _insert_control_audit_and_outbox(
        self,
        conn: PgConnection,
        *,
        tenant_id: str,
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
            aggregate_type="emergency_stop",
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
        now = _now_iso()
        clean_reason = reason.strip()
        payload = {"active": active, "reason": clean_reason, "tenant_id": tenant_id}
        with self._lock, self._connect() as conn:
            self._require_tenant(conn, tenant_id)
            conn.execute(
                "UPDATE tenant_emergency_stops SET active = %s, reason = %s, updated_by = %s, "
                "updated_at = %s WHERE tenant_id = %s",
                (active, clean_reason, actor, now, tenant_id),
            )
            event_id, outbox_id = self._insert_control_audit_and_outbox(
                conn,
                tenant_id=tenant_id,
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
        conn: PgConnection,
        *,
        tenant_id: str,
        dec_id: str,
        outbox_id: str,
        payload: dict[str, Any],
        now: str,
    ) -> str:
        prev_row = conn.execute(
            "SELECT entry_sha256 FROM advisory_decisions WHERE tenant_id = %s "
            "ORDER BY seq DESC LIMIT 1",
            (tenant_id,),
        ).fetchone()
        prev_sha = str(prev_row["entry_sha256"]) if prev_row else GENESIS_SHA256
        entry_sha = _chain_sha({**payload, "prev": prev_sha})
        conn.execute(
            "INSERT INTO advisory_decisions(decision_id, tenant_id, action, plan_id, "
            "reason, author, prev_sha256, entry_sha256, recorded_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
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
        self._insert_outbox_row(
            conn,
            outbox_id=outbox_id,
            tenant_id=tenant_id,
            aggregate_type="advisory_decision",
            aggregate_id=dec_id,
            event_type="advisory_decision_recorded",
            payload_text=canonical_bytes(payload).decode("utf-8"),
            now=now,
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
        if action not in {"confirmed", "rejected", "deferred"}:
            raise InvalidInputError(f"Invalid decision action {action!r}")
        now = _now_iso()
        dec_id, outbox_id = f"dec-{uuid.uuid4().hex[:12]}", f"out-{uuid.uuid4().hex[:12]}"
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
            clauses.append("tenant_id = %s")
            params.append(tenant_id)
        if status is not None:
            clauses.append("status = %s")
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
                "event_id": str(r["event_id"]),
                "tenant_id": str(r["tenant_id"]),
                "aggregate_type": str(r["aggregate_type"]),
                "aggregate_id": str(r["aggregate_id"]),
                "event_type": str(r["event_type"]),
                "payload": _decode_jsonb(r["payload_json"]),
                "status": str(r["status"]),
                "attempts": int(r["attempts"]),
                "last_error": r["last_error"],
                "created_at": _as_iso(r["created_at"]),
                "delivered_at": _as_iso(r["delivered_at"]),
            }
            for r in rows
        ]

    def _claim_outbox_batch(
        self, tenant_id: str, *, limit: int, claim_timeout_s: float
    ) -> tuple[str, list[dict[str, Any]]]:
        now = datetime.now(UTC)
        cutoff_iso = (now - timedelta(seconds=max(0.0, claim_timeout_s))).isoformat()
        claim_token = uuid.uuid4().hex
        with self._lock, self._connect() as conn:
            self._require_tenant(conn, tenant_id)
            conn.execute(
                "UPDATE outbox_events SET status = 'pending', claimed_at = NULL, "
                "claim_token = NULL "
                "WHERE tenant_id = %s AND status = 'in_flight' AND claimed_at <= %s",
                (tenant_id, cutoff_iso),
            )
            rows = conn.execute(
                "UPDATE outbox_events SET status = 'in_flight', claimed_at = %s, claim_token = %s "
                "WHERE event_id IN ("
                "SELECT event_id FROM outbox_events WHERE tenant_id = %s AND status = 'pending' "
                "ORDER BY created_at ASC, event_id ASC LIMIT %s FOR UPDATE SKIP LOCKED"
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
        claim_token, rows = self._claim_outbox_batch(
            tenant_id, limit=limit, claim_timeout_s=claim_timeout_s
        )
        delivered, failed = 0, 0
        for r in rows:
            event = {
                "event_id": str(r["event_id"]),
                "tenant_id": str(r["tenant_id"]),
                "event_type": str(r["event_type"]),
                "payload": _decode_jsonb(r["payload_json"]),
            }
            try:
                publisher(event)
            except Exception as exc:
                failed += 1
                self._release_outbox_row(str(r["event_id"]), claim_token, error=str(exc)[:240])
            else:
                delivered += 1
                self._complete_outbox_row(str(r["event_id"]), claim_token)
        return {"tenant_id": tenant_id, "delivered": delivered, "failed": failed}

    def _complete_outbox_row(self, event_id: str, claim_token: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE outbox_events SET status = 'delivered', attempts = attempts + 1, "
                "delivered_at = %s, claimed_at = NULL, claim_token = NULL "
                "WHERE event_id = %s AND claim_token = %s",
                (_now_iso(), event_id, claim_token),
            )

    def _release_outbox_row(self, event_id: str, claim_token: str, *, error: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE outbox_events SET status = 'pending', attempts = attempts + 1, "
                "last_error = %s, claimed_at = NULL, claim_token = NULL "
                "WHERE event_id = %s AND claim_token = %s",
                (error, event_id, claim_token),
            )

    def verify_immutability_triggers(self) -> bool:
        conn = psycopg.connect(self.dsn, row_factory=dict_row)
        try:
            conn.execute("BEGIN")
            tid = f"__probe_{uuid.uuid4().hex[:8]}"
            now = _now_iso()
            conn.execute(
                "INSERT INTO tenants(tenant_id, name, created_at) VALUES (%s, 'probe', %s)",
                (tid, now),
            )
            conn.execute(
                "INSERT INTO control_audit_events(event_id, tenant_id, event_type, actor, "
                "actor_role, payload_json, prev_sha256, entry_sha256, recorded_at) "
                "VALUES (%s, %s, 'probe', 'sys', 'sys', CAST(%s AS jsonb), %s, %s, %s)",
                (f"ev-{tid}", tid, "{}", GENESIS_SHA256, "a" * 64, now),
            )
            update_blocked = self._probe_mutation(
                conn,
                "sp_upd",
                "UPDATE control_audit_events SET actor = 'tamper' WHERE tenant_id = %s",
                tid,
            )
            delete_blocked = self._probe_mutation(
                conn,
                "sp_del",
                "DELETE FROM control_audit_events WHERE tenant_id = %s",
                tid,
            )
            conn.rollback()
            return update_blocked and delete_blocked
        finally:
            conn.close()

    @staticmethod
    def _probe_mutation(conn: PgConnection, savepoint: str, sql: str, tid: str) -> bool:
        conn.execute(f"SAVEPOINT {savepoint}")
        try:
            conn.execute(sql, (tid,))
        except pg_errors.IntegrityError:
            conn.execute(f"ROLLBACK TO SAVEPOINT {savepoint}")
            return True
        return False


__all__ = ["PostgresLedgerDatabase"]

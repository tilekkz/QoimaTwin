# ADR 0111 — Relational Immutability Triggers, Transactional Outbox & Multi-Warehouse Isolation

- **Status:** Accepted
- **Date:** 2026-12-18
- **Stage:** 11 (Relational Persistence, Audit Immutability, & Multi-Tenant Warehouse Isolation)

## Context
Scaling QoimaTwin V3 across multiple autonomous warehouse facilities requires strict per-tenant isolation (especially Emergency Stop boundaries), engine-enforced audit immutability rather than conventions alone, atomic DB-state + live-event outbox publishing, and production PostgreSQL 16 deployment artifacts.

## Decision
1. **PostgreSQL 16 Migration (`backend/migrations/postgres/0001_init_v3_immutable_outbox.sql`) & Stack (`docker-compose.yml`)**:
   - Defines `tenants`, `tenant_emergency_stops`, hash-chained `advisory_decisions` & `control_audit_events`, and `outbox_events` with `PL/pgSQL` `prevent_audit_mutation()` triggers (`BEFORE UPDATE OR DELETE`) and `pg_notify('qoima_live_events', ...)` multi-worker SSE trigger.
2. **Executable Relational Store (`app/storage/ledger_db.py`)**:
   - SQLite WAL database enforcing foreign keys and real SQL triggers (`trg_advisory_no_update`, `trg_advisory_no_delete`, `trg_control_audit_no_update`, `trg_control_audit_no_delete`) that raise `sqlite3.IntegrityError` on mutation attempts.
   - Atomically writes state change + audit chain + `outbox_events` within a single SQL transaction and drains pending outbox items with retry/delivery tracking into `LiveShiftHub`.
3. **Multi-Warehouse Tenant API (`app/v3/multi_warehouse.py`)**:
   - Exposes `/api/v3/tenants/*` with admin-gated tenant creation and E-STOP resets, isolated per-tenant E-STOP state, and atomic advisory-decision logging + outbox drain.

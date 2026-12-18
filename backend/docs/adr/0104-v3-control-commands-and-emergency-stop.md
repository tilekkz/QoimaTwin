# ADR 0104: Control Mode Commands, Confirmation, Idempotency, and Emergency Stop (N-6)

## Status
Accepted

## Context
Once recommendations pass `ControlGate` (`ADR 0103`), physical execution enters Control Mode (`N-6`), where every command must guard against duplicate dispatch, unconfirmed execution, partial crashes, tampering, and runaway motion during emergencies.

## Decision
1. Added `app/v3/control_commands.py`:
   - Explicit finite state machine: `pending -> confirmed -> dispatched -> completed | failed`, plus `cancelled` from `pending|confirmed` and `aborted` from `dispatched`.
   - `POST /api/v3/control/commands/{id}/dispatch` strictly requires `confirmed` status and refuses `pending` commands with HTTP `409`.
   - `Idempotency-Key` support on `POST /api/v3/control/commands`: returns HTTP `201` on creation, HTTP `200` (`idempotent_replay=true`) on identical payload retry, and HTTP `409` on payload mismatch.
   - Persistent SHA-256 hash-chained append-only audit log (`commands.jsonl` with `os.fsync`) rejecting any retroactive edits or truncation with `ArtifactCorruption` (HTTP `500`).
   - Hard persistent `emergency-stop.json` (`POST /api/v3/control/emergency-stop`) cancelling all `pending|confirmed` commands, aborting all `dispatched` commands, locking `/commands`, `/confirm`, and `/dispatch` with HTTP `423 Locked` across restarts until reset.
2. Enforced RBAC in `app/api/auth.py` and `control_commands.py`:
   - `VIEWER` (`наблюдатель`) is read-only (`403` on mutations).
   - `OPERATOR` (`оператор`) can create, confirm, dispatch, complete, cancel, and trigger emergency stop, but receives `403` on `/api/v3/control/emergency-stop/reset`.
   - Only `ADMIN` (`администратор`) can reset an active emergency stop.

"""N-6: Control Mode command API with confirmation, idempotency, and emergency stop."""

from __future__ import annotations

import logging
import os
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final, Literal

from fastapi import APIRouter, FastAPI, Header, Query, Request
from fastapi.responses import JSONResponse

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import AppError, InvalidInputError
from app.storage.artifacts import ArtifactCorruption
from app.storage.canonical_json import canonical_bytes, parse_json, sha256_hex
from app.storage.redis_state import RedisControlCoordinator

CONTROL_AUDIT_SCHEMA: Final[str] = "qoima.v3.control-audit.v1"
EMERGENCY_STOP_SCHEMA: Final[str] = "qoima.v3.emergency-stop.v1"
GENESIS_SHA256: Final[str] = "0" * 64
logger = logging.getLogger(__name__)

CommandType = Literal["relocate_hu", "dispatch_pick", "move_to_free", "swap_slots"]
CommandStatus = Literal[
    "pending",
    "confirmed",
    "dispatched",
    "completed",
    "failed",
    "cancelled",
    "aborted",
]


class ControlCommandNotFoundError(AppError):
    code = "control_command_not_found"
    http_status = 404


class ControlCommandConflictError(AppError):
    code = "control_command_conflict"
    http_status = 409


class EmergencyStopActiveError(AppError):
    code = "emergency_stop_active"
    http_status = 423


class ControlUnauthorizedError(AppError):
    code = "unauthorized"
    http_status = 401


class ControlForbiddenError(AppError):
    code = "forbidden"
    http_status = 403


class ControlCommandCreate(FrozenModel):
    """Strict command creation payload submitted to Control Mode."""

    command_type: CommandType
    hu_id: NonEmptyStr
    from_slot_id: NonEmptyStr
    to_slot_id: NonEmptyStr
    actor_id: NonEmptyStr
    plan_id: str | None = None
    reason: str = ""


class CommandTransitionRequest(FrozenModel):
    """Optional audit reason supplied on command state transitions."""

    reason: str = ""


class CommandCompleteRequest(FrozenModel):
    """Completion or failure payload for an active dispatched command."""

    outcome: Literal["completed", "failed"] = "completed"
    reason: str = ""


class EmergencyStopRequest(FrozenModel):
    """Mandatory reason for activating global emergency stop."""

    reason: NonEmptyStr


class EmergencyStopResetRequest(FrozenModel):
    """Optional audit reason when administrator resets emergency stop."""

    reason: str = ""


def _now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _default_emergency_stop() -> dict[str, Any]:
    return {
        "schema_version": EMERGENCY_STOP_SCHEMA,
        "active": False,
        "triggered_at": None,
        "triggered_by": None,
        "triggered_role": None,
        "reason": None,
        "cancelled_command_ids": [],
        "aborted_command_ids": [],
        "reset_at": None,
        "reset_by": None,
        "reset_role": None,
        "reset_reason": None,
    }


def _actor_identity(request: Request) -> tuple[str, str | None]:
    user = getattr(request.state, "user", None)
    if user is None:
        return "operator", None
    return str(user.username), str(user.role)


class ControlCommandStore:
    """Persistent hash-chained Control Mode command store and emergency stop."""

    def __init__(
        self,
        root: Path,
        *,
        redis_coordinator: RedisControlCoordinator | None = None,
    ) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.events_path = self.root / "commands.jsonl"
        self.emergency_path = self.root / "emergency-stop.json"
        self.redis_coordinator = redis_coordinator
        self._lock = threading.Lock()
        self._cached_offset = 0
        self._cached_mtime_ns = -1
        self._cached_seq = 0
        self._cached_head_sha = GENESIS_SHA256
        self._cached_commands: dict[str, dict[str, Any]] = {}
        self._cached_idempotency: dict[str, tuple[str, str]] = {}

    def _reset_cache(self) -> None:
        self._cached_offset = 0
        self._cached_mtime_ns = -1
        self._cached_seq = 0
        self._cached_head_sha = GENESIS_SHA256
        self._cached_commands = {}
        self._cached_idempotency = {}

    def _verify_and_apply_lines(
        self,
        raw_lines: list[bytes],
        *,
        start_seq: int,
        start_prev: str,
        commands: dict[str, dict[str, Any]],
        idempotency: dict[str, tuple[str, str]],
    ) -> tuple[int, str]:
        seq = start_seq
        expected_prev = start_prev
        try:
            for line in raw_lines:
                if not line:
                    raise ValueError("empty line in control audit log")
                row = parse_json(line)
                if not isinstance(row, dict):
                    raise ValueError("control audit row must be a JSON object")
                if row.get("seq") != seq:
                    raise ValueError(f"non-contiguous seq at index {seq}")
                if row.get("prev_entry_sha256") != expected_prev:
                    raise ValueError(f"hash chain mismatch at seq {seq}")
                recorded_sha = row.get("entry_sha256")
                if not isinstance(recorded_sha, str):
                    raise ValueError(f"missing entry_sha256 at seq {seq}")
                computed_sha = sha256_hex({k: v for k, v in row.items() if k != "entry_sha256"})
                if computed_sha != recorded_sha:
                    raise ValueError(f"entry_sha256 tampered at seq {seq}")
                self._apply_control_event(row, commands, idempotency)
                expected_prev = recorded_sha
                seq += 1
        except (ValueError, TypeError, KeyError, OSError, ArtifactCorruption) as exc:
            raise ArtifactCorruption("Control command audit log integrity check failed") from exc
        return seq, expected_prev

    def _sync_cache(self) -> None:
        if not self.events_path.exists():
            self._reset_cache()
            return
        st = self.events_path.stat()
        if st.st_size == self._cached_offset and st.st_mtime_ns == self._cached_mtime_ns:
            return
        if self._cached_mtime_ns >= 0 and st.st_size > self._cached_offset:
            with self.events_path.open("rb") as handle:
                handle.seek(self._cached_offset)
                tail_lines = handle.read().splitlines()
            seq, head = self._verify_and_apply_lines(
                tail_lines,
                start_seq=self._cached_seq,
                start_prev=self._cached_head_sha,
                commands=self._cached_commands,
                idempotency=self._cached_idempotency,
            )
            self._cached_seq, self._cached_head_sha = seq, head
            self._cached_offset, self._cached_mtime_ns = st.st_size, st.st_mtime_ns
            return
        commands: dict[str, dict[str, Any]] = {}
        idempotency: dict[str, tuple[str, str]] = {}
        try:
            raw_lines = self.events_path.read_bytes().splitlines()
            seq, head = self._verify_and_apply_lines(
                raw_lines,
                start_seq=0,
                start_prev=GENESIS_SHA256,
                commands=commands,
                idempotency=idempotency,
            )
        except Exception:
            self._reset_cache()
            raise
        self._cached_commands, self._cached_idempotency = commands, idempotency
        self._cached_seq, self._cached_head_sha = seq, head
        self._cached_offset, self._cached_mtime_ns = st.st_size, st.st_mtime_ns

    def _append_events_cached(
        self,
        specs: list[tuple[str, str | None, dict[str, Any], str, str | None]],
    ) -> list[dict[str, Any]]:
        if not specs:
            return []
        seq = self._cached_seq
        prev_sha = self._cached_head_sha
        appended: list[dict[str, Any]] = []
        raw_chunks: list[bytes] = []
        for event_type, command_id, payload, actor, actor_role in specs:
            core: dict[str, Any] = {
                "seq": seq,
                "event_type": event_type,
                "recorded_at": _now_iso(),
                "actor": actor,
                "actor_role": actor_role,
                "prev_entry_sha256": prev_sha,
                "command_id": command_id,
                "payload": payload,
            }
            content_sha = sha256_hex(core)
            entry: dict[str, Any] = {**core, "entry_id": f"ctrl-{seq:06d}-{content_sha[:12]}"}
            entry["entry_sha256"] = sha256_hex(entry)
            prev_sha = str(entry["entry_sha256"])
            seq += 1
            appended.append(entry)
            raw_chunks.append(canonical_bytes(entry) + b"\n")
        with self.events_path.open("ab") as handle:
            handle.write(b"".join(raw_chunks))
            handle.flush()
            os.fsync(handle.fileno())
        for entry in appended:
            self._apply_control_event(entry, self._cached_commands, self._cached_idempotency)
        st = self.events_path.stat()
        self._cached_seq, self._cached_head_sha = seq, prev_sha
        self._cached_offset, self._cached_mtime_ns = st.st_size, st.st_mtime_ns
        return appended

    def _read_emergency_stop(self) -> dict[str, Any]:
        if not self.emergency_path.exists():
            return _default_emergency_stop()
        try:
            raw = parse_json(self.emergency_path.read_bytes())
        except (ValueError, TypeError, OSError) as exc:
            raise ArtifactCorruption("Emergency stop state file corrupted") from exc
        if not isinstance(raw, dict) or not isinstance(raw.get("active"), bool):
            raise ArtifactCorruption("Emergency stop state schema invalid")
        return raw

    def _write_emergency_stop(self, state: dict[str, Any]) -> None:
        tmp_path = self.emergency_path.with_suffix(".json.tmp")
        encoded = canonical_bytes(state) + b"\n"
        with tmp_path.open("wb") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, self.emergency_path)

    def _read_and_verify_events(self) -> list[dict[str, Any]]:
        if not self.events_path.exists():
            return []
        entries: list[dict[str, Any]] = []
        expected_prev = GENESIS_SHA256
        try:
            raw_lines = self.events_path.read_bytes().splitlines()
            for idx, line in enumerate(raw_lines):
                if not line:
                    raise ValueError("empty line in control audit log")
                row = parse_json(line)
                if not isinstance(row, dict):
                    raise ValueError("control audit row must be a JSON object")
                if row.get("seq") != idx:
                    raise ValueError(f"non-contiguous seq at index {idx}")
                if row.get("prev_entry_sha256") != expected_prev:
                    raise ValueError(f"hash chain mismatch at seq {idx}")
                recorded_sha = row.get("entry_sha256")
                if not isinstance(recorded_sha, str):
                    raise ValueError(f"missing entry_sha256 at seq {idx}")
                computed_sha = sha256_hex({k: v for k, v in row.items() if k != "entry_sha256"})
                if computed_sha != recorded_sha:
                    raise ValueError(f"entry_sha256 tampered at seq {idx}")
                expected_prev = recorded_sha
                entries.append(row)
        except (ValueError, TypeError, KeyError, OSError) as exc:
            raise ArtifactCorruption("Control command audit log integrity check failed") from exc
        return entries

    @staticmethod
    def _build_created_record(
        cmd_id: str, payload: dict[str, Any], ts: Any, actor: Any
    ) -> dict[str, Any]:
        return {
            "command_id": cmd_id,
            "command_type": payload["command_type"],
            "hu_id": payload["hu_id"],
            "from_slot_id": payload["from_slot_id"],
            "to_slot_id": payload["to_slot_id"],
            "actor_id": payload["actor_id"],
            "plan_id": payload.get("plan_id"),
            "reason": payload.get("reason", ""),
            "status": "pending",
            "created_at": ts,
            "created_by": actor,
            "updated_at": ts,
            "confirmed_at": None,
            "confirmed_by": None,
            "dispatched_at": None,
            "dispatched_by": None,
            "completed_at": None,
            "cancelled_at": None,
            "aborted_at": None,
            "idempotency_key": payload.get("idempotency_key"),
        }

    def _apply_control_event(
        self,
        ev: dict[str, Any],
        commands: dict[str, dict[str, Any]],
        idempotency_index: dict[str, tuple[str, str]],
    ) -> None:
        ev_type, cmd_id, payload = ev.get("event_type"), ev.get("command_id"), ev.get("payload")
        if not isinstance(payload, dict):
            raise ArtifactCorruption("Control event payload must be an object")
        ts, actor = ev.get("recorded_at"), ev.get("actor")
        if ev_type == "command_created" and isinstance(cmd_id, str):
            commands[cmd_id] = self._build_created_record(cmd_id, payload, ts, actor)
            idem_key, payload_sha = payload.get("idempotency_key"), payload.get("payload_sha256")
            if isinstance(idem_key, str) and isinstance(payload_sha, str):
                idempotency_index[idem_key] = (cmd_id, payload_sha)
            return
        if not isinstance(cmd_id, str):
            return
        transitions = {
            "command_confirmed": ("confirmed", "confirmed_at", "confirmed_by"),
            "command_dispatched": ("dispatched", "dispatched_at", "dispatched_by"),
            "command_completed": (payload.get("outcome", "completed"), "completed_at", None),
            "command_cancelled": ("cancelled", "cancelled_at", None),
            "command_aborted": ("aborted", "aborted_at", None),
        }
        spec = transitions.get(str(ev_type))
        if spec is not None:
            cmd = commands[cmd_id]
            cmd["status"], cmd[spec[1]], cmd["updated_at"] = spec[0], ts, ts
            if spec[2] is not None:
                cmd[spec[2]] = actor

    def _rebuild_state(
        self, events: list[dict[str, Any]]
    ) -> tuple[dict[str, dict[str, Any]], dict[str, tuple[str, str]]]:
        commands: dict[str, dict[str, Any]] = {}
        idempotency_index: dict[str, tuple[str, str]] = {}
        for ev in events:
            self._apply_control_event(ev, commands, idempotency_index)
        return commands, idempotency_index

    def _append_events(
        self,
        existing_events: list[dict[str, Any]],
        specs: list[tuple[str, str | None, dict[str, Any], str, str | None]],
    ) -> list[dict[str, Any]]:
        if not specs:
            return []
        seq = len(existing_events)
        prev_sha = existing_events[-1]["entry_sha256"] if existing_events else GENESIS_SHA256
        appended: list[dict[str, Any]] = []
        raw_chunks: list[bytes] = []
        for event_type, command_id, payload, actor, actor_role in specs:
            core: dict[str, Any] = {
                "seq": seq,
                "event_type": event_type,
                "recorded_at": _now_iso(),
                "actor": actor,
                "actor_role": actor_role,
                "prev_entry_sha256": prev_sha,
                "command_id": command_id,
                "payload": payload,
            }
            content_sha = sha256_hex(core)
            entry: dict[str, Any] = {
                **core,
                "entry_id": f"ctrl-{seq:06d}-{content_sha[:12]}",
            }
            entry["entry_sha256"] = sha256_hex(entry)
            prev_sha = str(entry["entry_sha256"])
            seq += 1
            appended.append(entry)
            raw_chunks.append(canonical_bytes(entry) + b"\n")

        with self.events_path.open("ab") as handle:
            handle.write(b"".join(raw_chunks))
            handle.flush()
            os.fsync(handle.fileno())
        return appended

    def create_command(
        self,
        body: ControlCommandCreate,
        *,
        idempotency_key: str | None,
        actor: str,
        actor_role: str | None,
    ) -> tuple[dict[str, Any], bool]:
        normalized_key: str | None = None
        if idempotency_key is not None:
            normalized_key = idempotency_key.strip()
            if not normalized_key:
                raise InvalidInputError("Idempotency-Key header cannot be blank")

        payload_dict = body.model_dump(mode="json")
        payload_sha = sha256_hex(payload_dict)

        with self._lock:
            estop = self._read_effective_estop()
            self._sync_cache()

            if normalized_key is not None and normalized_key in self._cached_idempotency:
                existing_id, existing_sha = self._cached_idempotency[normalized_key]
                if existing_sha != payload_sha:
                    raise ControlCommandConflictError(
                        "Idempotency-Key already used with a different payload"
                    )
                if estop["active"]:
                    raise EmergencyStopActiveError("Control Mode locked: emergency stop is active")
                return dict(self._cached_commands[existing_id]), True

            if estop["active"]:
                raise EmergencyStopActiveError("Control Mode locked: emergency stop is active")

            command_id = f"cmd-{self._cached_seq:06d}-{payload_sha[:12]}"
            event_payload: dict[str, Any] = {
                **payload_dict,
                "payload_sha256": payload_sha,
                "idempotency_key": normalized_key,
            }
            self._append_events_cached(
                [("command_created", command_id, event_payload, actor, actor_role)]
            )
            return dict(self._cached_commands[command_id]), False

    def _transition_command(
        self,
        command_id: str,
        *,
        expected_statuses: set[str],
        event_type: str,
        payload: dict[str, Any],
        actor: str,
        actor_role: str | None,
        require_estop_clear: bool,
    ) -> dict[str, Any]:
        with self._lock:
            if require_estop_clear:
                estop = self._read_effective_estop()
                if estop["active"]:
                    raise EmergencyStopActiveError("Control Mode locked: emergency stop is active")
            self._sync_cache()
            cmd = self._cached_commands.get(command_id)
            if cmd is None:
                raise ControlCommandNotFoundError(f"Unknown command_id: {command_id}")
            if cmd["status"] not in expected_statuses:
                allowed = ", ".join(sorted(expected_statuses))
                raise ControlCommandConflictError(
                    f"Command {command_id} in status '{cmd['status']}' (expected one of: {allowed})"
                )
            self._append_events_cached([(event_type, command_id, payload, actor, actor_role)])
            return dict(self._cached_commands[command_id])

    def confirm_command(
        self,
        command_id: str,
        *,
        reason: str,
        actor: str,
        actor_role: str | None,
    ) -> dict[str, Any]:
        return self._transition_command(
            command_id,
            expected_statuses={"pending"},
            event_type="command_confirmed",
            payload={"reason": reason.strip()},
            actor=actor,
            actor_role=actor_role,
            require_estop_clear=True,
        )

    def dispatch_command(
        self,
        command_id: str,
        *,
        reason: str,
        actor: str,
        actor_role: str | None,
    ) -> dict[str, Any]:
        return self._transition_command(
            command_id,
            expected_statuses={"confirmed"},
            event_type="command_dispatched",
            payload={"reason": reason.strip()},
            actor=actor,
            actor_role=actor_role,
            require_estop_clear=True,
        )

    def complete_command(
        self,
        command_id: str,
        *,
        outcome: Literal["completed", "failed"],
        reason: str,
        actor: str,
        actor_role: str | None,
    ) -> dict[str, Any]:
        return self._transition_command(
            command_id,
            expected_statuses={"dispatched"},
            event_type="command_completed",
            payload={"outcome": outcome, "reason": reason.strip()},
            actor=actor,
            actor_role=actor_role,
            require_estop_clear=False,
        )

    def cancel_command(
        self,
        command_id: str,
        *,
        reason: str,
        actor: str,
        actor_role: str | None,
    ) -> dict[str, Any]:
        return self._transition_command(
            command_id,
            expected_statuses={"pending", "confirmed"},
            event_type="command_cancelled",
            payload={"reason": reason.strip()},
            actor=actor,
            actor_role=actor_role,
            require_estop_clear=False,
        )

    def _collect_estop_specs(
        self,
        commands: dict[str, dict[str, Any]],
        *,
        clean_reason: str,
        actor: str,
        actor_role: str | None,
    ) -> tuple[list[tuple[str, str | None, dict[str, Any], str, str | None]], list[str], list[str]]:
        specs: list[tuple[str, str | None, dict[str, Any], str, str | None]] = []
        cancelled_ids: list[str] = []
        aborted_ids: list[str] = []
        reason_payload = {"reason": f"emergency_stop: {clean_reason}"}
        for cmd_id, cmd in commands.items():
            if cmd["status"] in {"pending", "confirmed"}:
                cancelled_ids.append(cmd_id)
                specs.append(("command_cancelled", cmd_id, reason_payload, actor, actor_role))
            elif cmd["status"] == "dispatched":
                aborted_ids.append(cmd_id)
                specs.append(("command_aborted", cmd_id, reason_payload, actor, actor_role))
        specs.append(
            (
                "emergency_stop_triggered",
                None,
                {
                    "reason": clean_reason,
                    "cancelled_command_ids": cancelled_ids,
                    "aborted_command_ids": aborted_ids,
                },
                actor,
                actor_role,
            )
        )
        return specs, cancelled_ids, aborted_ids

    def _read_effective_estop(self) -> dict[str, Any]:
        if self.redis_coordinator is not None:
            shared = self.redis_coordinator.read_emergency_stop()
            if shared is not None:
                return shared
        return self._read_emergency_stop()

    def _read_estop_safe(self) -> dict[str, Any]:
        try:
            return self._read_effective_estop()
        except ArtifactCorruption:
            return _default_emergency_stop()

    def _sync_estop_to_redis(self, state: dict[str, Any]) -> bool:
        if self.redis_coordinator is None:
            return True
        return self.redis_coordinator.write_emergency_stop(state)

    def _trigger_estop_locked(
        self, *, clean_reason: str, actor: str, actor_role: str | None
    ) -> dict[str, Any]:
        current = self._read_estop_safe()
        if current.get("active") is True:
            return {
                **current,
                "cancelled_count": len(current.get("cancelled_command_ids", [])),
                "aborted_count": len(current.get("aborted_command_ids", [])),
                "audit_ok": bool(current.get("audit_ok", True)),
                "redis_sync_ok": bool(current.get("redis_sync_ok", True)),
            }
        state: dict[str, Any] = {
            "schema_version": EMERGENCY_STOP_SCHEMA,
            "active": True,
            "triggered_at": _now_iso(),
            "triggered_by": actor,
            "triggered_role": actor_role,
            "reason": clean_reason,
            "cancelled_command_ids": [],
            "aborted_command_ids": [],
            "reset_at": None,
            "reset_by": None,
            "reset_role": None,
            "reset_reason": None,
        }
        self._write_emergency_stop(state)
        redis_ok = self._sync_estop_to_redis(state)
        cancelled_ids, aborted_ids, audit_ok = self._best_effort_cancel_and_audit(
            state, clean_reason=clean_reason, actor=actor, actor_role=actor_role
        )
        if audit_ok:
            self._sync_estop_to_redis(state)
        return {
            **state,
            "cancelled_count": len(cancelled_ids),
            "aborted_count": len(aborted_ids),
            "audit_ok": audit_ok,
            "redis_sync_ok": redis_ok,
        }

    def _best_effort_cancel_and_audit(
        self,
        state: dict[str, Any],
        *,
        clean_reason: str,
        actor: str,
        actor_role: str | None,
    ) -> tuple[list[str], list[str], bool]:
        try:
            self._sync_cache()
            specs, cancelled_ids, aborted_ids = self._collect_estop_specs(
                self._cached_commands, clean_reason=clean_reason, actor=actor, actor_role=actor_role
            )
            self._append_events_cached(specs)
            state["cancelled_command_ids"] = cancelled_ids
            state["aborted_command_ids"] = aborted_ids
            self._write_emergency_stop(state)
            return cancelled_ids, aborted_ids, True
        except Exception:
            logger.exception("Emergency stop audit update failed; emergency flag remains active")
            return [], [], False

    def trigger_emergency_stop(
        self,
        *,
        reason: str,
        actor: str,
        actor_role: str | None,
    ) -> dict[str, Any]:
        clean_reason = reason.strip()
        with self._lock:
            if self.redis_coordinator is None:
                return self._trigger_estop_locked(
                    clean_reason=clean_reason, actor=actor, actor_role=actor_role
                )
            with self.redis_coordinator.acquire_lock():
                return self._trigger_estop_locked(
                    clean_reason=clean_reason, actor=actor, actor_role=actor_role
                )

    def _reset_estop_locked(
        self, *, clean_reason: str, actor: str, actor_role: str | None
    ) -> dict[str, Any]:
        current = self._read_effective_estop()
        self._sync_cache()
        self._append_events_cached(
            [("emergency_stop_reset", None, {"reason": clean_reason}, actor, actor_role)]
        )
        updated: dict[str, Any] = {
            **current,
            "schema_version": EMERGENCY_STOP_SCHEMA,
            "active": False,
            "reset_at": _now_iso(),
            "reset_by": actor,
            "reset_role": actor_role,
            "reset_reason": clean_reason,
        }
        self._write_emergency_stop(updated)
        if self.redis_coordinator is not None:
            self.redis_coordinator.clear_emergency_stop(updated)
        return updated

    def reset_emergency_stop(
        self,
        *,
        reason: str,
        actor: str,
        actor_role: str | None,
    ) -> dict[str, Any]:
        clean_reason = reason.strip()
        with self._lock:
            if self.redis_coordinator is None:
                return self._reset_estop_locked(
                    clean_reason=clean_reason, actor=actor, actor_role=actor_role
                )
            with self.redis_coordinator.acquire_lock():
                return self._reset_estop_locked(
                    clean_reason=clean_reason, actor=actor, actor_role=actor_role
                )

    def get_emergency_stop_state(self) -> dict[str, Any]:
        with self._lock:
            return self._read_effective_estop()

    def list_commands(self, *, status: str | None = None) -> dict[str, Any]:
        with self._lock:
            estop = self._read_effective_estop()
            self._sync_cache()
            items = [
                dict(cmd)
                for cmd in self._cached_commands.values()
                if status is None or cmd["status"] == status
            ]
            head_sha = self._cached_head_sha
        return {
            "emergency_stop_active": estop["active"],
            "total": len(items),
            "chain_head_sha256": head_sha,
            "commands": items,
        }

    def get_command(self, command_id: str) -> dict[str, Any]:
        with self._lock:
            self._sync_cache()
            cmd = self._cached_commands.get(command_id)
        if cmd is None:
            raise ControlCommandNotFoundError(f"Unknown command_id: {command_id}")
        return dict(cmd)

    def get_audit(self) -> dict[str, Any]:
        with self._lock:
            estop = self._read_effective_estop()
            events = self._read_and_verify_events()
        head_sha = events[-1]["entry_sha256"] if events else GENESIS_SHA256
        return {
            "schema_version": CONTROL_AUDIT_SCHEMA,
            "emergency_stop_active": estop["active"],
            "total": len(events),
            "chain_head_sha256": head_sha,
            "events": events,
        }


def _register_command_read_create_routes(router: APIRouter, store: ControlCommandStore) -> None:
    @router.post("/commands")
    def create_control_command(
        body: ControlCommandCreate,
        request: Request,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    ) -> JSONResponse:
        actor, actor_role = _actor_identity(request)
        cmd, replayed = store.create_command(
            body, idempotency_key=idempotency_key, actor=actor, actor_role=actor_role
        )
        return JSONResponse(
            {"idempotent_replay": replayed, "command": cmd},
            status_code=200 if replayed else 201,
        )

    @router.get("/commands")
    def list_control_commands(status: str | None = Query(default=None)) -> dict[str, Any]:
        return store.list_commands(status=status)

    @router.get("/commands/{command_id}")
    def get_control_command(command_id: str) -> dict[str, Any]:
        return store.get_command(command_id)


def _register_confirm_dispatch_routes(router: APIRouter, store: ControlCommandStore) -> None:
    @router.post("/commands/{command_id}/confirm")
    def confirm_control_command(
        command_id: str,
        request: Request,
        body: CommandTransitionRequest | None = None,
    ) -> dict[str, Any]:
        actor, actor_role = _actor_identity(request)
        reason = body.reason if body is not None else ""
        return {
            "command": store.confirm_command(
                command_id, reason=reason, actor=actor, actor_role=actor_role
            )
        }

    @router.post("/commands/{command_id}/dispatch")
    def dispatch_control_command(
        command_id: str,
        request: Request,
        body: CommandTransitionRequest | None = None,
    ) -> dict[str, Any]:
        actor, actor_role = _actor_identity(request)
        reason = body.reason if body is not None else ""
        return {
            "command": store.dispatch_command(
                command_id, reason=reason, actor=actor, actor_role=actor_role
            )
        }


def _register_command_lifecycle_routes(router: APIRouter, store: ControlCommandStore) -> None:
    _register_confirm_dispatch_routes(router, store)

    @router.post("/commands/{command_id}/complete")
    def complete_control_command(
        command_id: str,
        request: Request,
        body: CommandCompleteRequest,
    ) -> dict[str, Any]:
        actor, actor_role = _actor_identity(request)
        return {
            "command": store.complete_command(
                command_id,
                outcome=body.outcome,
                reason=body.reason,
                actor=actor,
                actor_role=actor_role,
            )
        }

    @router.post("/commands/{command_id}/cancel")
    def cancel_control_command(
        command_id: str,
        request: Request,
        body: CommandTransitionRequest | None = None,
    ) -> dict[str, Any]:
        actor, actor_role = _actor_identity(request)
        reason = body.reason if body is not None else ""
        return {
            "command": store.cancel_command(
                command_id, reason=reason, actor=actor, actor_role=actor_role
            )
        }


def _register_emergency_routes(router: APIRouter, store: ControlCommandStore) -> None:
    @router.post("/emergency-stop")
    def trigger_emergency_stop(
        body: EmergencyStopRequest,
        request: Request,
    ) -> dict[str, Any]:
        from app.v3.emergency import resolve_fleet_adapter, trigger_global_emergency_stop

        actor, actor_role = _actor_identity(request)
        fleet_adapter = resolve_fleet_adapter(request.app)
        return trigger_global_emergency_stop(
            reason=body.reason,
            actor=actor,
            actor_role=actor_role,
            control_store=store,
            fleet_adapter=fleet_adapter,
        )

    @router.post("/emergency-stop/reset")
    def reset_emergency_stop(
        request: Request,
        body: EmergencyStopResetRequest | None = None,
    ) -> dict[str, Any]:
        from app.api.auth import ROLE_ADMIN

        user = getattr(request.state, "user", None)
        if user is None:
            raise ControlUnauthorizedError("Authentication required")
        if user.role != ROLE_ADMIN:
            raise ControlForbiddenError("Administrator role required")
        actor, actor_role = _actor_identity(request)
        reason = body.reason if body is not None else ""
        return store.reset_emergency_stop(reason=reason, actor=actor, actor_role=actor_role)

    @router.get("/emergency-stop")
    def get_emergency_stop() -> dict[str, Any]:
        return store.get_emergency_stop_state()

    @router.get("/audit")
    def get_control_audit() -> dict[str, Any]:
        return store.get_audit()


def attach_control_routes(
    app: FastAPI,
    root: Path,
    *,
    redis_coordinator: RedisControlCoordinator | None = None,
) -> ControlCommandStore:
    """Register N-6 Control Mode command lifecycle and emergency-stop endpoints."""
    store = ControlCommandStore(root, redis_coordinator=redis_coordinator)
    router = APIRouter(prefix="/api/v3/control", tags=["v3-control"])
    _register_command_read_create_routes(router, store)
    _register_command_lifecycle_routes(router, store)
    _register_emergency_routes(router, store)
    app.include_router(router)
    return store


__all__ = [
    "CONTROL_AUDIT_SCHEMA",
    "EMERGENCY_STOP_SCHEMA",
    "CommandCompleteRequest",
    "CommandStatus",
    "CommandTransitionRequest",
    "CommandType",
    "ControlCommandConflictError",
    "ControlCommandCreate",
    "ControlCommandNotFoundError",
    "ControlCommandStore",
    "ControlForbiddenError",
    "EmergencyStopActiveError",
    "EmergencyStopRequest",
    "EmergencyStopResetRequest",
    "attach_control_routes",
]

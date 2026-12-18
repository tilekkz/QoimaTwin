"""N-5: append-only, hash-chained operator advisory decision log."""

from __future__ import annotations

import os
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Final, Literal

from fastapi import APIRouter, FastAPI, Query, Request
from pydantic import Field, StringConstraints

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import InvalidInputError
from app.storage.artifacts import ArtifactCorruption
from app.storage.canonical_json import canonical_bytes, parse_json, sha256_hex

ADVISORY_LOG_SCHEMA: Final[str] = "qoima.v3.advisory-log.v1"
GENESIS_SHA256: Final[str] = "0" * 64
HexSha256 = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]


class AdvisoryDecisionCreate(FrozenModel):
    """Strict payload submitted by an operator to record a recommendation decision."""

    action: Literal["confirmed", "rejected"]
    reason: str = ""
    planning_id: HexSha256
    request_id: HexSha256
    plan_id: HexSha256
    semantic_bundle_id: HexSha256
    manifest_sha256: HexSha256
    plan_status: Literal["planned", "no-op", "infeasible"]
    selection_reason: NonEmptyStr
    evaluation_index: Annotated[int, Field(ge=0)]
    evaluation_status: Literal["evaluated", "infeasible", "not_evaluable"]
    evaluation_reasons: list[str]
    hu_id: NonEmptyStr
    from_slot_id: NonEmptyStr
    to_slot_id: NonEmptyStr
    actor_id: NonEmptyStr
    offer_id: str | None = None
    net_saving_ticks: int | None = None
    relocation_ticks: int | None = None
    author: str | None = None


def _now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


class AdvisoryDecisionStore:
    """Append-only JSONL store with SHA-256 hash chaining preventing retroactive edits."""

    def __init__(self, root: Path) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "decisions.jsonl"
        self._lock = threading.Lock()

    def _read_and_verify(self) -> list[dict[str, Any]]:
        if not self.path.exists():
            return []
        entries: list[dict[str, Any]] = []
        expected_prev = GENESIS_SHA256
        try:
            raw_lines = self.path.read_bytes().splitlines()
            for idx, line in enumerate(raw_lines):
                if not line:
                    raise ValueError("empty line in append-only log")
                row = parse_json(line)
                if not isinstance(row, dict):
                    raise ValueError("log row must be a JSON object")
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
            raise ArtifactCorruption("Advisory decision log integrity check failed") from exc
        return entries

    def _build_entry(
        self,
        body: AdvisoryDecisionCreate,
        *,
        seq: int,
        prev_sha: str,
        clean_author: str,
        author_role: str | None,
    ) -> dict[str, Any]:
        core: dict[str, Any] = {
            "seq": seq,
            "recorded_at": _now_iso(),
            "author": clean_author,
            "author_role": author_role,
            "prev_entry_sha256": prev_sha,
            "action": body.action,
            "reason": body.reason.strip(),
            "planning_id": body.planning_id,
            "request_id": body.request_id,
            "plan_id": body.plan_id,
            "semantic_bundle_id": body.semantic_bundle_id,
            "manifest_sha256": body.manifest_sha256,
            "plan_status": body.plan_status,
            "selection_reason": body.selection_reason,
            "evaluation_index": body.evaluation_index,
            "evaluation_status": body.evaluation_status,
            "evaluation_reasons": list(body.evaluation_reasons),
            "hu_id": body.hu_id,
            "from_slot_id": body.from_slot_id,
            "to_slot_id": body.to_slot_id,
            "actor_id": body.actor_id,
            "offer_id": body.offer_id,
            "net_saving_ticks": body.net_saving_ticks,
            "relocation_ticks": body.relocation_ticks,
            "mode": "advisory",
            "local_only": False,
            "commands_sent": False,
        }
        content_sha = sha256_hex(core)
        entry: dict[str, Any] = {**core, "entry_id": f"srv-{seq:06d}-{content_sha[:12]}"}
        entry["entry_sha256"] = sha256_hex(entry)
        return entry

    def append(
        self,
        body: AdvisoryDecisionCreate,
        *,
        author: str,
        author_role: str | None,
    ) -> dict[str, Any]:
        if body.action == "confirmed" and (
            body.plan_status != "planned"
            or body.evaluation_status != "evaluated"
            or body.net_saving_ticks is None
            or body.net_saving_ticks <= 0
        ):
            raise InvalidInputError("Cannot confirm an unselected or unprofitable evaluation")
        clean_author = author.strip() or "operator"
        with self._lock:
            existing = self._read_and_verify()
            prev_sha = existing[-1]["entry_sha256"] if existing else GENESIS_SHA256
            entry = self._build_entry(
                body,
                seq=len(existing),
                prev_sha=prev_sha,
                clean_author=clean_author,
                author_role=author_role,
            )
            encoded = canonical_bytes(entry) + b"\n"
            with self.path.open("ab") as handle:
                handle.write(encoded)
                handle.flush()
                os.fsync(handle.fileno())
            return dict(entry)

    def list(self, planning_id: str | None = None, plan_id: str | None = None) -> dict[str, Any]:
        with self._lock:
            entries = self._read_and_verify()
        head_sha = entries[-1]["entry_sha256"] if entries else GENESIS_SHA256
        filtered = [
            row
            for row in entries
            if (planning_id is None or row["planning_id"] == planning_id)
            and (plan_id is None or row["plan_id"] == plan_id)
        ]
        return {
            "schema_version": ADVISORY_LOG_SCHEMA,
            "total": len(filtered),
            "chain_head_sha256": head_sha,
            "decisions": filtered,
        }

    def export(self, planning_id: str | None = None) -> dict[str, Any]:
        listing = self.list(planning_id=planning_id)
        return {
            "schema_version": ADVISORY_LOG_SCHEMA,
            "exported_at": _now_iso(),
            "mode": "advisory",
            "local_only": False,
            "commands_sent": False,
            "plan": None,
            "chain_head_sha256": listing["chain_head_sha256"],
            "decisions": listing["decisions"],
        }


def attach_advisory_log_routes(app: FastAPI, root: Path) -> AdvisoryDecisionStore:
    store = AdvisoryDecisionStore(root)
    router = APIRouter(prefix="/api/v3/advisory-decisions", tags=["Advisory log"])

    @router.post("", status_code=201)
    async def append_decision(body: AdvisoryDecisionCreate, request: Request) -> dict[str, Any]:
        user = getattr(request.state, "user", None)
        if user is not None:
            author = str(user.username)
            author_role: str | None = str(user.role)
        else:
            author = (body.author or "").strip() or "operator"
            author_role = None
        return store.append(body, author=author, author_role=author_role)

    @router.get("")
    async def list_decisions(
        planning_id: Annotated[str | None, Query(pattern=r"^[0-9a-f]{64}$")] = None,
        plan_id: Annotated[str | None, Query(pattern=r"^[0-9a-f]{64}$")] = None,
    ) -> dict[str, Any]:
        return store.list(planning_id=planning_id, plan_id=plan_id)

    @router.get("/export")
    async def export_decisions(
        planning_id: Annotated[str | None, Query(pattern=r"^[0-9a-f]{64}$")] = None,
    ) -> dict[str, Any]:
        return store.export(planning_id=planning_id)

    app.include_router(router)
    return store

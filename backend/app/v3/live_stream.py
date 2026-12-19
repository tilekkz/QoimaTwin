"""N-3: live shift SSE event stream in coordinator event_chunks schema + startup checkpoint."""

from __future__ import annotations

import asyncio
import threading
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Annotated, Any, Final, Literal

from fastapi import APIRouter, FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import Field, StringConstraints

from app.contracts.base import FrozenModel
from app.errors import InvalidInputError
from app.storage.canonical_json import canonical_bytes

SESSION_ID_RE: Final[str] = r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$"
SessionId = Annotated[str, StringConstraints(pattern=SESSION_ID_RE)]
_REQUIRED_EVENT_KEYS: Final[frozenset[str]] = frozenset(
    {"seq", "tick", "kind", "actor_id", "order_id", "operation", "belt_event"}
)


def _validate_checkpoint(checkpoint: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(checkpoint, dict):
        raise InvalidInputError("Live checkpoint must be a JSON object")
    tick = checkpoint.get("tick")
    workers = checkpoint.get("workers")
    carts = checkpoint.get("carts")
    if type(tick) is not int or tick < 0:
        raise InvalidInputError("Live checkpoint tick must be a nonnegative integer")
    if not isinstance(workers, list) or not isinstance(carts, list):
        raise InvalidInputError("Live checkpoint requires workers and carts arrays")
    for w in workers:
        if (
            not isinstance(w, dict)
            or not isinstance(w.get("actor_id"), str)
            or not w["actor_id"]
            or not isinstance(w.get("node"), str)
            or not w["node"]
        ):
            raise InvalidInputError("Live checkpoint worker requires non-empty actor_id and node")
    for c in carts:
        if (
            not isinstance(c, dict)
            or not isinstance(c.get("cart_id"), str)
            or not c["cart_id"]
            or not isinstance(c.get("node"), str)
            or not c["node"]
        ):
            raise InvalidInputError("Live checkpoint cart requires non-empty cart_id and node")
    return dict(checkpoint)


def _validate_event(event: dict[str, Any], expected_seq: int, min_tick: int) -> dict[str, Any]:
    if not isinstance(event, dict) or not _REQUIRED_EVENT_KEYS.issubset(event.keys()):
        raise InvalidInputError("Live event is missing required coordinator event fields")
    seq = event["seq"]
    tick = event["tick"]
    kind = event["kind"]
    if type(seq) is not int or seq != expected_seq:
        raise InvalidInputError(f"Live event seq must equal {expected_seq} (got {seq!r})")
    if type(tick) is not int or tick < min_tick:
        raise InvalidInputError(f"Live event tick must be >= {min_tick} (got {tick!r})")
    if not isinstance(kind, str) or not kind:
        raise InvalidInputError("Live event kind must be a non-empty string")
    return dict(event)


class LiveSessionCreate(FrozenModel):
    session_id: SessionId
    source_kind: Literal["simulation", "wms"] = "simulation"
    checkpoint: dict[str, Any]
    initial_events: list[dict[str, Any]] = Field(default_factory=list)


class LiveEventBatch(FrozenModel):
    events: list[dict[str, Any]] = Field(min_length=1)


@dataclass
class _SessionState:
    session_id: str
    source_kind: Literal["simulation", "wms"]
    checkpoint: dict[str, Any]
    events: list[dict[str, Any]] = field(default_factory=list)
    subscribers: dict[int, tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]] = field(
        default_factory=dict
    )


def _sse_frame(event_name: str, payload: Any, *, event_id: int | None = None) -> bytes:
    lines: list[str] = []
    if event_id is not None:
        lines.append(f"id: {event_id}")
    lines.append(f"event: {event_name}")
    lines.append("data: " + canonical_bytes(payload).decode("utf-8"))
    return ("\n".join(lines) + "\n\n").encode("utf-8")


class LiveShiftHub:
    """In-process session hub supporting immediate SSE push for simulation or WMS feeds."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, _SessionState] = {}
        self._next_sub_id = 0

    def list_sessions(self) -> list[dict[str, Any]]:
        with self._lock:
            return [
                {
                    "session_id": s.session_id,
                    "source_kind": s.source_kind,
                    "checkpoint_tick": s.checkpoint["tick"],
                    "event_count": len(s.events),
                    "last_seq": s.events[-1]["seq"] if s.events else -1,
                }
                for s in self._sessions.values()
            ]

    def create_session(self, body: LiveSessionCreate) -> dict[str, Any]:
        checkpoint = _validate_checkpoint(body.checkpoint)
        validated_events: list[dict[str, Any]] = []
        min_tick = int(checkpoint["tick"])
        for idx, ev in enumerate(body.initial_events):
            clean = _validate_event(ev, idx, min_tick)
            min_tick = clean["tick"]
            validated_events.append(clean)
        with self._lock:
            if body.session_id in self._sessions:
                raise HTTPException(409, f"Live session {body.session_id!r} already exists")
            self._sessions[body.session_id] = _SessionState(
                session_id=body.session_id,
                source_kind=body.source_kind,
                checkpoint=checkpoint,
                events=validated_events,
            )
            return {
                "session_id": body.session_id,
                "source_kind": body.source_kind,
                "checkpoint_tick": checkpoint["tick"],
                "event_count": len(validated_events),
                "last_seq": validated_events[-1]["seq"] if validated_events else -1,
            }

    def get_checkpoint(self, session_id: str) -> dict[str, Any]:
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None:
                raise HTTPException(404, f"Unknown live session {session_id!r}")
            return {
                "session_id": session.session_id,
                "source_kind": session.source_kind,
                "checkpoint": dict(session.checkpoint),
            }

    def publish_events(self, session_id: str, events: list[dict[str, Any]]) -> dict[str, Any]:
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None:
                raise HTTPException(404, f"Unknown live session {session_id!r}")
            next_seq = len(session.events)
            min_tick = session.events[-1]["tick"] if session.events else session.checkpoint["tick"]
            validated: list[dict[str, Any]] = []
            for raw_ev in events:
                clean = _validate_event(raw_ev, next_seq, min_tick)
                next_seq += 1
                min_tick = clean["tick"]
                validated.append(clean)
            session.events.extend(validated)
            subscribers = list(session.subscribers.values())
        for loop, queue in subscribers:
            for item in validated:
                loop.call_soon_threadsafe(queue.put_nowait, item)
        return {
            "session_id": session_id,
            "ingested": len(validated),
            "last_seq": next_seq - 1,
        }

    def subscribe(
        self, session_id: str, start_seq: int
    ) -> tuple[int, dict[str, Any], list[dict[str, Any]], asyncio.Queue[dict[str, Any]]]:
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None:
                raise HTTPException(404, f"Unknown live session {session_id!r}")
            self._next_sub_id += 1
            sub_id = self._next_sub_id
            session.subscribers[sub_id] = (loop, queue)
            backlog = [dict(ev) for ev in session.events if ev["seq"] >= start_seq]
            checkpoint = dict(session.checkpoint)
        return sub_id, checkpoint, backlog, queue

    def unsubscribe(self, session_id: str, sub_id: int) -> None:
        with self._lock:
            session = self._sessions.get(session_id)
            if session is not None:
                session.subscribers.pop(sub_id, None)

    def append_external_event(
        self,
        session_id: str,
        *,
        source_kind: Literal["simulation", "wms"] = "wms",
        kind: str,
        tick: int,
        actor_id: str | None = None,
        order_id: str | None = None,
        operation: dict[str, Any] | None = None,
        belt_event: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Auto-create session if missing and atomically append a monotonic live event."""
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None:
                session = _SessionState(
                    session_id=session_id,
                    source_kind=source_kind,
                    checkpoint={"tick": 0, "workers": [], "carts": []},
                )
                self._sessions[session_id] = session
            next_seq = len(session.events)
            last_tick = session.events[-1]["tick"] if session.events else session.checkpoint["tick"]
            clean = _validate_event(
                {
                    "seq": next_seq,
                    "tick": max(int(last_tick), int(tick)),
                    "kind": kind,
                    "actor_id": actor_id,
                    "order_id": order_id,
                    "operation": operation,
                    "belt_event": belt_event,
                },
                next_seq,
                int(last_tick),
            )
            session.events.append(clean)
            subscribers = list(session.subscribers.values())
        for loop, queue in subscribers:
            loop.call_soon_threadsafe(queue.put_nowait, dict(clean))
        return {
            "session_id": session_id,
            "seq": next_seq,
            "tick": clean["tick"],
            "event_count": next_seq + 1,
        }


def _resolve_start_seq(from_seq: int | None, last_event_id: str | None) -> int:
    if from_seq is not None:
        return from_seq
    if last_event_id is None:
        return 0
    try:
        parsed = int(last_event_id.strip())
    except ValueError as exc:
        raise InvalidInputError("Invalid Last-Event-ID header") from exc
    if parsed < -1:
        raise InvalidInputError("Last-Event-ID must be >= -1")
    return parsed + 1


async def _stream_sse_events(
    hub: LiveShiftHub,
    session_id: str,
    request: Request,
    *,
    start_seq: int,
    follow: bool,
    timeout_s: float,
    pace_speed: float,
) -> AsyncIterator[bytes]:
    sub_id, checkpoint, backlog, queue = hub.subscribe(session_id, start_seq)
    sent_seq = start_seq - 1
    prev_tick: int | None = None
    try:
        if start_seq == 0:
            yield _sse_frame("checkpoint", {"checkpoint": checkpoint})
            prev_tick = int(checkpoint["tick"])
        for ev in backlog:
            if ev["seq"] > sent_seq:
                if pace_speed > 0.0 and prev_tick is not None and ev["tick"] > prev_tick:
                    delay = min(0.25, (ev["tick"] - prev_tick) / (1_000_000.0 * pace_speed))
                    await asyncio.sleep(delay)
                prev_tick = int(ev["tick"])
                sent_seq = ev["seq"]
                yield _sse_frame("coordinator_event", ev, event_id=sent_seq)
        if not follow:
            return
        while True:
            if await request.is_disconnected():
                return
            try:
                ev = await asyncio.wait_for(queue.get(), timeout=timeout_s)
            except TimeoutError:
                return
            if ev["seq"] > sent_seq:
                sent_seq = ev["seq"]
                yield _sse_frame("coordinator_event", ev, event_id=sent_seq)
    finally:
        hub.unsubscribe(session_id, sub_id)


def _register_session_crud_routes(router: APIRouter, hub: LiveShiftHub) -> None:
    @router.get("")
    async def list_sessions() -> dict[str, Any]:
        return {"sessions": hub.list_sessions()}

    @router.post("", status_code=201)
    async def create_session(body: LiveSessionCreate) -> dict[str, Any]:
        return hub.create_session(body)

    @router.get("/{session_id}/checkpoint")
    async def get_checkpoint(session_id: SessionId) -> dict[str, Any]:
        return hub.get_checkpoint(session_id)

    @router.post("/{session_id}/events", status_code=202)
    async def publish_events(session_id: SessionId, body: LiveEventBatch) -> dict[str, Any]:
        return hub.publish_events(session_id, body.events)


def _open_sse_body(
    hub: LiveShiftHub,
    session_id: str,
    request: Request,
    *,
    start_seq: int,
    follow: bool,
    timeout_s: float,
    pace_speed: float,
) -> AsyncIterator[bytes]:
    from app.v3.live_stream_redis import RedisLiveShiftHub

    if isinstance(hub, RedisLiveShiftHub):
        return hub.stream_events(
            session_id,
            request,
            start_seq=start_seq,
            follow=follow,
            timeout_s=timeout_s,
            pace_speed=pace_speed,
        )
    return _stream_sse_events(
        hub,
        session_id,
        request,
        start_seq=start_seq,
        follow=follow,
        timeout_s=timeout_s,
        pace_speed=pace_speed,
    )


def attach_live_stream_routes(
    app: FastAPI,
    *,
    redis_client: Any | None = None,
    redis_url: str | None = None,
) -> LiveShiftHub:
    hub: LiveShiftHub
    if redis_client is not None:
        from app.v3.live_stream_redis import RedisLiveShiftHub

        hub = RedisLiveShiftHub(redis_client, redis_url=redis_url)
    else:
        hub = LiveShiftHub()
    router = APIRouter(prefix="/api/v3/live/sessions", tags=["Live shift SSE"])
    _register_session_crud_routes(router, hub)

    @router.get("/{session_id}/stream")
    async def stream_events(
        session_id: SessionId,
        request: Request,
        from_seq: Annotated[int | None, Query(ge=0)] = None,
        follow: bool = True,
        timeout_s: Annotated[float, Query(ge=0.05, le=300.0)] = 30.0,
        pace_speed: Annotated[float, Query(ge=0.0, le=1000.0)] = 0.0,
        last_event_id: Annotated[str | None, Header(alias="Last-Event-ID")] = None,
    ) -> StreamingResponse:
        start_seq = _resolve_start_seq(from_seq, last_event_id)
        body = _open_sse_body(
            hub,
            session_id,
            request,
            start_seq=start_seq,
            follow=follow,
            timeout_s=timeout_s,
            pace_speed=pace_speed,
        )
        return StreamingResponse(
            body,
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    app.include_router(router)
    app.state.live_hub = hub
    return hub

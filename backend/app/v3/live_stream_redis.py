"""Redis-backed `LiveShiftHub` enabling multi-worker SSE fan-out via Pub/Sub."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import contextmanager
from typing import Any, Literal

from fastapi import HTTPException, Request

from app.storage.canonical_json import canonical_bytes, parse_json
from app.v3.live_stream import (
    LiveSessionCreate,
    LiveShiftHub,
    _sse_frame,
    _validate_checkpoint,
    _validate_event,
)

logger = logging.getLogger(__name__)


def _decode_obj(raw: str | bytes) -> dict[str, Any]:
    data = raw.encode("utf-8") if isinstance(raw, str) else raw
    parsed = parse_json(data)
    if not isinstance(parsed, dict):
        raise ValueError("Expected JSON object in Redis live stream")
    return dict(parsed)


class RedisLiveShiftHub(LiveShiftHub):
    """Multi-worker `LiveShiftHub` storing sessions in Redis and fanning out via Pub/Sub."""

    def __init__(
        self,
        client: Any,
        *,
        redis_url: str | None = None,
        key_prefix: str = "qoima:live",
        max_events: int = 10_000,
    ) -> None:
        super().__init__()
        self.client = client
        self.redis_url = redis_url
        self.key_prefix = key_prefix
        self.max_events = max(100, max_events)
        self._sessions_key = f"{key_prefix}:sessions"

    def _events_key(self, session_id: str) -> str:
        return f"{self.key_prefix}:events:{session_id}"

    def _channel_key(self, session_id: str) -> str:
        return f"{self.key_prefix}:ch:{session_id}"

    def _lock_key(self, session_id: str) -> str:
        return f"{self.key_prefix}:lock:{session_id}"

    @contextmanager
    def _session_lock(self, session_id: str) -> Any:
        lock = self.client.lock(self._lock_key(session_id), timeout=5.0, blocking_timeout=5.0)
        acquired = lock.acquire(blocking=True)
        try:
            yield
        finally:
            if acquired:
                try:
                    lock.release()
                except Exception:
                    logger.warning("Failed to release Redis live lock for %s", session_id)

    def _read_session_meta(self, session_id: str) -> dict[str, Any] | None:
        raw = self.client.hget(self._sessions_key, session_id)
        return _decode_obj(raw) if raw is not None else None

    def _write_session_meta(self, session_id: str, meta: dict[str, Any]) -> None:
        self.client.hset(self._sessions_key, session_id, canonical_bytes(meta).decode("utf-8"))

    def _read_events(self, session_id: str, start_seq: int = 0) -> list[dict[str, Any]]:
        raw_items = self.client.lrange(self._events_key(session_id), 0, -1)
        events = [_decode_obj(item) for item in raw_items]
        return [ev for ev in events if int(ev["seq"]) >= start_seq]

    def _append_and_publish(self, session_id: str, events: list[dict[str, Any]]) -> None:
        ekey = self._events_key(session_id)
        channel = self._channel_key(session_id)
        for ev in events:
            encoded = canonical_bytes(ev).decode("utf-8")
            self.client.rpush(ekey, encoded)
            self.client.publish(channel, encoded)
        if self.max_events > 0:
            self.client.ltrim(ekey, -self.max_events, -1)

    def list_sessions(self) -> list[dict[str, Any]]:
        raw_map = self.client.hgetall(self._sessions_key)
        sessions: list[dict[str, Any]] = []
        for sid, raw_meta in sorted(raw_map.items()):
            meta = _decode_obj(raw_meta)
            events = self._read_events(str(sid))
            sessions.append(
                {
                    "session_id": str(sid),
                    "source_kind": meta["source_kind"],
                    "checkpoint_tick": meta["checkpoint"]["tick"],
                    "event_count": int(meta.get("event_count", len(events))),
                    "last_seq": int(meta.get("last_seq", events[-1]["seq"] if events else -1)),
                }
            )
        return sessions

    def create_session(self, body: LiveSessionCreate) -> dict[str, Any]:
        checkpoint = _validate_checkpoint(body.checkpoint)
        validated: list[dict[str, Any]] = []
        min_tick = int(checkpoint["tick"])
        for idx, ev in enumerate(body.initial_events):
            clean = _validate_event(ev, idx, min_tick)
            min_tick = clean["tick"]
            validated.append(clean)
        with self._session_lock(body.session_id):
            if self._read_session_meta(body.session_id) is not None:
                raise HTTPException(409, f"Live session {body.session_id!r} already exists")
            last_seq = validated[-1]["seq"] if validated else -1
            meta: dict[str, Any] = {
                "session_id": body.session_id,
                "source_kind": body.source_kind,
                "checkpoint": checkpoint,
                "event_count": len(validated),
                "last_seq": last_seq,
                "last_tick": validated[-1]["tick"] if validated else int(checkpoint["tick"]),
            }
            self._write_session_meta(body.session_id, meta)
            if validated:
                self._append_and_publish(body.session_id, validated)
        return {
            "session_id": body.session_id,
            "source_kind": body.source_kind,
            "checkpoint_tick": checkpoint["tick"],
            "event_count": len(validated),
            "last_seq": last_seq,
        }

    def get_checkpoint(self, session_id: str) -> dict[str, Any]:
        meta = self._read_session_meta(session_id)
        if meta is None:
            raise HTTPException(404, f"Unknown live session {session_id!r}")
        return {
            "session_id": session_id,
            "source_kind": meta["source_kind"],
            "checkpoint": dict(meta["checkpoint"]),
        }

    def publish_events(self, session_id: str, events: list[dict[str, Any]]) -> dict[str, Any]:
        with self._session_lock(session_id):
            meta = self._read_session_meta(session_id)
            if meta is None:
                raise HTTPException(404, f"Unknown live session {session_id!r}")
            next_seq = int(meta["last_seq"]) + 1
            min_tick = int(meta["last_tick"])
            validated: list[dict[str, Any]] = []
            for raw_ev in events:
                clean = _validate_event(raw_ev, next_seq, min_tick)
                next_seq += 1
                min_tick = int(clean["tick"])
                validated.append(clean)
            self._append_and_publish(session_id, validated)
            meta["event_count"] = int(meta["event_count"]) + len(validated)
            meta["last_seq"] = next_seq - 1
            meta["last_tick"] = min_tick
            self._write_session_meta(session_id, meta)
        self._fanout_local(session_id, validated)
        return {
            "session_id": session_id,
            "ingested": len(validated),
            "last_seq": next_seq - 1,
        }

    def _fanout_local(self, session_id: str, events: list[dict[str, Any]]) -> None:
        with self._lock:
            session = self._sessions.get(session_id)
            subscribers = list(session.subscribers.values()) if session is not None else []
        for loop, queue in subscribers:
            for item in events:
                loop.call_soon_threadsafe(queue.put_nowait, dict(item))

    def _default_meta(
        self, session_id: str, source_kind: Literal["simulation", "wms"]
    ) -> dict[str, Any]:
        return {
            "session_id": session_id,
            "source_kind": source_kind,
            "checkpoint": {"tick": 0, "workers": [], "carts": []},
            "event_count": 0,
            "last_seq": -1,
            "last_tick": 0,
        }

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
        with self._session_lock(session_id):
            meta = self._read_session_meta(session_id) or self._default_meta(
                session_id, source_kind
            )
            next_seq, last_tick = int(meta["last_seq"]) + 1, int(meta["last_tick"])
            raw = {
                "seq": next_seq,
                "tick": max(last_tick, int(tick)),
                "kind": kind,
                "actor_id": actor_id,
                "order_id": order_id,
                "operation": operation,
                "belt_event": belt_event,
            }
            clean = _validate_event(raw, next_seq, last_tick)
            self._append_and_publish(session_id, [clean])
            meta["event_count"] = int(meta["event_count"]) + 1
            meta["last_seq"], meta["last_tick"] = next_seq, int(clean["tick"])
            self._write_session_meta(session_id, meta)
        self._fanout_local(session_id, [clean])
        return {
            "session_id": session_id,
            "seq": next_seq,
            "tick": clean["tick"],
            "event_count": next_seq + 1,
        }

    async def stream_events(
        self,
        session_id: str,
        request: Request,
        *,
        start_seq: int,
        follow: bool,
        timeout_s: float,
        pace_speed: float,
    ) -> AsyncIterator[bytes]:
        if not self.redis_url:
            async for frame in self._stream_from_local(
                session_id, request, start_seq=start_seq, follow=follow, timeout_s=timeout_s
            ):
                yield frame
            return
        async for frame in self._stream_from_redis_pubsub(
            session_id,
            request,
            start_seq=start_seq,
            follow=follow,
            timeout_s=timeout_s,
            pace_speed=pace_speed,
        ):
            yield frame

    async def _stream_from_local(
        self,
        session_id: str,
        request: Request,
        *,
        start_seq: int,
        follow: bool,
        timeout_s: float,
    ) -> AsyncIterator[bytes]:
        meta = self._read_session_meta(session_id)
        if meta is None:
            raise HTTPException(404, f"Unknown live session {session_id!r}")
        backlog = self._read_events(session_id, start_seq)
        sent_seq = start_seq - 1
        if start_seq == 0:
            yield _sse_frame("checkpoint", {"checkpoint": meta["checkpoint"]})
        for ev in backlog:
            if int(ev["seq"]) > sent_seq:
                sent_seq = int(ev["seq"])
                yield _sse_frame("coordinator_event", ev, event_id=sent_seq)
        if not follow:
            return
        _ = request
        await asyncio.sleep(min(timeout_s, 0.05))

    async def _iter_backlog(
        self,
        meta: dict[str, Any],
        backlog: list[dict[str, Any]],
        *,
        start_seq: int,
        pace_speed: float,
    ) -> AsyncIterator[tuple[int, bytes]]:
        sent_seq = start_seq - 1
        prev_tick: int | None = None
        if start_seq == 0:
            prev_tick = int(meta["checkpoint"]["tick"])
            yield sent_seq, _sse_frame("checkpoint", {"checkpoint": meta["checkpoint"]})
        for ev in backlog:
            if int(ev["seq"]) <= sent_seq:
                continue
            if pace_speed > 0.0 and prev_tick is not None and ev["tick"] > prev_tick:
                await asyncio.sleep(
                    min(0.25, (ev["tick"] - prev_tick) / (1_000_000.0 * pace_speed))
                )
            prev_tick, sent_seq = int(ev["tick"]), int(ev["seq"])
            yield sent_seq, _sse_frame("coordinator_event", ev, event_id=sent_seq)

    async def _stream_from_redis_pubsub(
        self,
        session_id: str,
        request: Request,
        *,
        start_seq: int,
        follow: bool,
        timeout_s: float,
        pace_speed: float,
    ) -> AsyncIterator[bytes]:
        import redis.asyncio as aioredis

        meta = self._read_session_meta(session_id)
        if meta is None:
            raise HTTPException(404, f"Unknown live session {session_id!r}")
        assert self.redis_url is not None
        async_client: Any = aioredis.Redis.from_url(self.redis_url, decode_responses=True)
        pubsub = async_client.pubsub()
        channel = self._channel_key(session_id)
        sent_seq = start_seq - 1
        try:
            await pubsub.subscribe(channel)
            backlog = self._read_events(session_id, start_seq)
            async for seq, frame in self._iter_backlog(
                meta, backlog, start_seq=start_seq, pace_speed=pace_speed
            ):
                sent_seq = max(sent_seq, seq)
                yield frame
            if not follow:
                return
            loop = asyncio.get_running_loop()
            deadline = loop.time() + timeout_s
            while loop.time() < deadline and not await request.is_disconnected():
                msg = await pubsub.get_message(
                    ignore_subscribe_messages=True,
                    timeout=min(0.5, max(0.05, deadline - loop.time())),
                )
                if msg is None or not isinstance(msg.get("data"), (str, bytes)):
                    continue
                ev = _decode_obj(msg["data"])
                if int(ev["seq"]) > sent_seq:
                    sent_seq = int(ev["seq"])
                    yield _sse_frame("coordinator_event", ev, event_id=sent_seq)
        finally:
            await pubsub.unsubscribe(channel)
            await pubsub.aclose()
            await async_client.aclose()


__all__ = ["RedisLiveShiftHub"]

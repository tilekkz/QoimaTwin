"""Shared Redis state helpers for multi-worker rate limiting, E-STOP, and locks."""

from __future__ import annotations

import logging
import os
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, Protocol

import redis

from app.storage.canonical_json import canonical_bytes, parse_json

logger = logging.getLogger(__name__)

_SLIDING_WINDOW_LUA = """
local key = KEYS[1]
local now_ms = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local max_requests = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now_ms - window_ms)
local count = redis.call('ZCARD', key)
if count >= max_requests then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local retry_ms = window_ms
    if oldest[2] then
        retry_ms = math.max(1000, math.floor(tonumber(oldest[2]) + window_ms - now_ms) + 1000)
    end
    return {0, 0, math.floor(retry_ms / 1000)}
end
redis.call('ZADD', key, now_ms, member)
redis.call('PEXPIRE', key, window_ms)
return {1, math.max(0, max_requests - count - 1), 0}
"""


class RateLimiter(Protocol):
    """Protocol implemented by in-process and Redis-backed sliding-window limiters."""

    def check(self, client_key: str, *, now: float | None = None) -> tuple[bool, int, int]: ...


def redis_url_from_env() -> str | None:
    """Return configured `QOIMA_REDIS_URL` or `None` when running in single-worker mode."""
    raw = os.environ.get("QOIMA_REDIS_URL", "").strip()
    return raw or None


def open_redis_client(url: str) -> Any:
    """Create a synchronous Redis client with bounded network timeouts."""
    return redis.Redis.from_url(
        url,
        decode_responses=True,
        socket_timeout=2.0,
        socket_connect_timeout=2.0,
    )


class RedisSlidingWindowRateLimiter:
    """Atomic Redis sorted-set sliding-window rate limiter shared across API workers."""

    def __init__(
        self,
        max_requests: int,
        *,
        client: Any,
        window_s: float = 60.0,
        key_prefix: str = "qoima:rl",
    ) -> None:
        self.max_requests = max_requests
        self.window_s = window_s
        self.client = client
        self.key_prefix = key_prefix
        self._script = client.register_script(_SLIDING_WINDOW_LUA)

    def check(self, client_key: str, *, now: float | None = None) -> tuple[bool, int, int]:
        if self.max_requests <= 0:
            return True, self.max_requests, 0
        now_ms = int((time.time() if now is None else now) * 1000)
        window_ms = max(1000, int(self.window_s * 1000))
        member = f"{now_ms}-{uuid.uuid4().hex[:8]}"
        key = f"{self.key_prefix}:{client_key}"
        try:
            res = self._script(
                keys=[key],
                args=[now_ms, window_ms, self.max_requests, member],
            )
            return bool(int(res[0])), int(res[1]), int(res[2])
        except Exception:
            logger.warning(
                "Redis rate limiter unavailable for %s; failing open", client_key, exc_info=True
            )
            return True, self.max_requests, 0


class RedisControlCoordinator:
    """Shared E-STOP state and best-effort distributed lock backed by Redis."""

    def __init__(self, client: Any, *, key_prefix: str = "qoima") -> None:
        self.client = client
        self.key_prefix = key_prefix
        self._estop_key = f"{key_prefix}:estop:state"
        self._lock_key = f"{key_prefix}:control:lock"

    @contextmanager
    def acquire_lock(self, timeout_s: float = 5.0) -> Iterator[bool]:
        lock_obj: Any = None
        acquired = False
        try:
            lock_obj = self.client.lock(
                self._lock_key, timeout=timeout_s, blocking_timeout=timeout_s
            )
            acquired = bool(lock_obj.acquire(blocking=True))
        except Exception:
            logger.warning("Redis control lock unavailable; continuing locally", exc_info=True)
            lock_obj = None
        try:
            yield acquired
        finally:
            if lock_obj is not None and acquired:
                try:
                    lock_obj.release()
                except Exception:
                    logger.warning("Redis control lock release failed", exc_info=True)

    def read_emergency_stop(self) -> dict[str, Any] | None:
        try:
            raw = self.client.get(self._estop_key)
        except Exception:
            logger.warning("Failed to read E-STOP state from Redis", exc_info=True)
            return None
        if raw is None:
            return None
        try:
            parsed = parse_json(str(raw).encode("utf-8"))
        except Exception:
            logger.warning("Corrupted E-STOP JSON in Redis; falling back to disk", exc_info=True)
            return None
        return dict(parsed) if isinstance(parsed, dict) else None

    def write_emergency_stop(self, payload: dict[str, Any]) -> bool:
        try:
            encoded = canonical_bytes(payload).decode("utf-8")
            self.client.set(self._estop_key, encoded)
            return True
        except Exception:
            logger.exception("Failed to sync E-STOP state to Redis")
            return False

    def clear_emergency_stop(self, payload: dict[str, Any]) -> bool:
        return self.write_emergency_stop(payload)


__all__ = [
    "RateLimiter",
    "RedisControlCoordinator",
    "RedisSlidingWindowRateLimiter",
    "open_redis_client",
    "redis_url_from_env",
]

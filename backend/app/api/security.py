"""Security hardening middleware: rate limiting (429), body cap (413), & headers."""

from __future__ import annotations

import ipaddress
import os
import threading
import time
from collections import defaultdict, deque
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Annotated, Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BeforeValidator

from app.contracts.base import FrozenModel
from app.storage.redis_state import RateLimiter, RedisSlidingWindowRateLimiter

if TYPE_CHECKING:
    from app.api.observability import MetricsRegistry

_EXEMPT_RATE_PATHS: frozenset[str] = frozenset(
    {"/health", "/api/health", "/health/live", "/health/ready", "/metrics"}
)
_EXEMPT_ESTOP_PATHS: frozenset[str] = frozenset(
    {"/api/v3/control/emergency-stop", "/api/v3/integrations/fleet/emergency-stop"}
)
_BODY_METHODS: frozenset[str] = frozenset({"POST", "PUT", "PATCH"})
IpNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network


def _as_tuple(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


class SecuritySettings(FrozenModel):
    """Runtime security parameters loaded from env or supplied explicitly."""

    rate_limit_rpm: int = 600
    max_body_bytes: int = 2_097_152
    trusted_proxies: Annotated[tuple[str, ...], BeforeValidator(_as_tuple)] = ()

    @classmethod
    def from_env(cls) -> SecuritySettings:
        rpm_raw = os.environ.get("QOIMA_RATE_LIMIT_RPM", "").strip()
        body_raw = os.environ.get("QOIMA_MAX_BODY_BYTES", "").strip()
        proxies_raw = os.environ.get("QOIMA_TRUSTED_PROXIES", "").strip()
        rpm = max(0, int(rpm_raw)) if rpm_raw else 600
        max_bytes = max(1024, int(body_raw)) if body_raw else 2_097_152
        proxies = tuple(p.strip() for p in proxies_raw.split(",") if p.strip())
        return cls(rate_limit_rpm=rpm, max_body_bytes=max_bytes, trusted_proxies=proxies)


class SlidingWindowRateLimiter:
    """Thread-safe 60-second sliding-window rate limiter keyed by client identity."""

    def __init__(self, max_requests: int, window_s: float = 60.0) -> None:
        self.max_requests = max_requests
        self.window_s = window_s
        self._lock = threading.Lock()
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def check(self, client_key: str, *, now: float | None = None) -> tuple[bool, int, int]:
        if self.max_requests <= 0:
            return True, self.max_requests, 0
        current = time.monotonic() if now is None else now
        cutoff = current - self.window_s
        with self._lock:
            bucket = self._hits[client_key]
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if len(bucket) >= self.max_requests:
                retry_after = max(1, int(bucket[0] + self.window_s - current) + 1)
                return False, 0, retry_after
            bucket.append(current)
            remaining = max(0, self.max_requests - len(bucket))
        return True, remaining, 0


def _apply_security_headers(response: Response) -> Response:
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("Permissions-Policy", "geolocation=(), microphone=(), camera=()")
    if "cache-control" not in {k.lower() for k in response.headers}:
        response.headers["Cache-Control"] = "no-store"
    return response


def _security_error(
    status_code: int, code: str, message: str, *, headers: dict[str, str] | None = None
) -> Response:
    resp = JSONResponse(
        {"status": "failed", "error": {"code": code, "message": message}},
        status_code=status_code,
        headers=headers,
    )
    return _apply_security_headers(resp)


def _parse_trusted_networks(entries: tuple[str, ...]) -> tuple[IpNetwork, ...]:
    return tuple(
        ipaddress.ip_network(entry.strip(), strict=False) for entry in entries if entry.strip()
    )


def _is_trusted_proxy(host: str, networks: tuple[IpNetwork, ...]) -> bool:
    if not networks:
        return False
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return any(ip in net for net in networks)


def _client_key(request: Request, trusted_networks: tuple[IpNetwork, ...] = ()) -> str:
    peer = request.client.host if request.client is not None else "local"
    if _is_trusted_proxy(peer, trusted_networks):
        forwarded = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        if forwarded:
            return forwarded
    return peer


def _is_rate_limit_exempt(method: str, path: str) -> bool:
    if path in _EXEMPT_RATE_PATHS:
        return True
    if method != "POST":
        return False
    if path in _EXEMPT_ESTOP_PATHS:
        return True
    return path.startswith("/api/v3/tenants/") and path.endswith("/emergency-stop")


async def _body_exceeds_limit(request: Request, max_bytes: int) -> bool:
    if request.method not in _BODY_METHODS:
        return False
    raw_len = request.headers.get("content-length")
    if raw_len is not None:
        try:
            if int(raw_len) > max_bytes:
                return True
        except ValueError:
            return True
    body = await request.body()
    return len(body) > max_bytes


def attach_security_middleware(
    app: FastAPI,
    settings: SecuritySettings | None = None,
    *,
    metrics: MetricsRegistry | None = None,
    rate_limiter: RateLimiter | None = None,
    redis_client: Any | None = None,
) -> RateLimiter:
    """Attach body-size guard, sliding-window rate limit, and security response headers."""
    cfg = settings or SecuritySettings.from_env()
    limiter: RateLimiter
    if rate_limiter is not None:
        limiter = rate_limiter
    elif redis_client is not None:
        limiter = RedisSlidingWindowRateLimiter(cfg.rate_limit_rpm, client=redis_client)
    else:
        limiter = SlidingWindowRateLimiter(cfg.rate_limit_rpm)
    trusted_networks = _parse_trusted_networks(cfg.trusted_proxies)

    @app.middleware("http")
    async def harden_http(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        if await _body_exceeds_limit(request, cfg.max_body_bytes):
            return _security_error(
                413, "payload_too_large", f"Request body exceeds {cfg.max_body_bytes} bytes"
            )
        if not _is_rate_limit_exempt(request.method, request.url.path):
            allowed, remaining, retry_after = limiter.check(_client_key(request, trusted_networks))
            if not allowed:
                if metrics is not None:
                    metrics.inc_rate_limit_rejected()
                hdrs = {
                    "Retry-After": str(retry_after),
                    "X-RateLimit-Limit": str(cfg.rate_limit_rpm),
                    "X-RateLimit-Remaining": "0",
                }
                return _security_error(
                    429, "rate_limit_exceeded", "Rate limit exceeded", headers=hdrs
                )
            resp = await call_next(request)
            resp.headers.setdefault("X-RateLimit-Limit", str(cfg.rate_limit_rpm))
            resp.headers.setdefault("X-RateLimit-Remaining", str(remaining))
            return _apply_security_headers(resp)
        return _apply_security_headers(await call_next(request))

    return limiter


__all__ = [
    "SecuritySettings",
    "SlidingWindowRateLimiter",
    "attach_security_middleware",
]

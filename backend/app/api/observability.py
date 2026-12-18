"""Observability: Prometheus /metrics, k8s /health/live & /health/ready, JSON access logs."""

from __future__ import annotations

import logging
import re
import threading
import time
import uuid
from collections import defaultdict
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse, Response

from app.storage.canonical_json import canonical_bytes

if TYPE_CHECKING:
    from app.v3.control_commands import ControlCommandStore
    from app.v3.live_stream import LiveShiftHub

_HISTOGRAM_BUCKETS: tuple[float, ...] = (
    0.005,
    0.01,
    0.025,
    0.05,
    0.1,
    0.25,
    0.5,
    1.0,
    2.5,
    5.0,
    10.0,
)
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_ACCESS_LOG = logging.getLogger("qoima.access")


def _esc_label(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "")


class MetricsRegistry:
    """Thread-safe in-memory Prometheus metrics collector for V3 API requests."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._requests_total: dict[tuple[str, str, int], int] = defaultdict(int)
        self._bucket_counts: dict[tuple[str, str, float], int] = defaultdict(int)
        self._inf_counts: dict[tuple[str, str], int] = defaultdict(int)
        self._duration_sums: dict[tuple[str, str], float] = defaultdict(float)
        self.rate_limit_rejected_total = 0
        self.auth_failures_total = 0

    def observe_request(self, method: str, path: str, status: int, duration_s: float) -> None:
        with self._lock:
            self._requests_total[(method, path, status)] += 1
            self._inf_counts[(method, path)] += 1
            self._duration_sums[(method, path)] += max(0.0, duration_s)
            for bound in _HISTOGRAM_BUCKETS:
                if duration_s <= bound:
                    self._bucket_counts[(method, path, bound)] += 1

    def inc_rate_limit_rejected(self) -> None:
        with self._lock:
            self.rate_limit_rejected_total += 1

    def inc_auth_failure(self) -> None:
        with self._lock:
            self.auth_failures_total += 1

    def render_prometheus(self, extra_gauges: dict[str, float] | None = None) -> str:
        lines: list[str] = [
            "# HELP qoima_http_requests_total Total HTTP requests handled.",
            "# TYPE qoima_http_requests_total counter",
        ]
        with self._lock:
            for (m, p, s), cnt in sorted(self._requests_total.items()):
                lines.append(
                    f'qoima_http_requests_total{{method="{_esc_label(m)}",'
                    f'path="{_esc_label(p)}",status="{s}"}} {cnt}'
                )
            self._append_hist_lines(lines)
            rl = self.rate_limit_rejected_total
            af = self.auth_failures_total
        lines.extend(
            [
                "# HELP qoima_rate_limit_rejected_total Requests rejected with HTTP 429.",
                "# TYPE qoima_rate_limit_rejected_total counter",
                f"qoima_rate_limit_rejected_total {rl}",
                "# HELP qoima_auth_failures_total Unauthorized/forbidden requests (401/403).",
                "# TYPE qoima_auth_failures_total counter",
                f"qoima_auth_failures_total {af}",
            ]
        )
        for name, val in sorted((extra_gauges or {}).items()):
            lines.append(f"# TYPE {name} gauge")
            lines.append(f"{name} {val}")
        return "\n".join(lines) + "\n"

    def _append_hist_lines(self, lines: list[str]) -> None:
        lines.append("# HELP qoima_http_request_duration_seconds HTTP latency seconds.")
        lines.append("# TYPE qoima_http_request_duration_seconds histogram")
        for (m, p), total_cnt in sorted(self._inf_counts.items()):
            lm, lp = _esc_label(m), _esc_label(p)
            for bound in _HISTOGRAM_BUCKETS:
                cnt = self._bucket_counts.get((m, p, bound), 0)
                lines.append(
                    f'qoima_http_request_duration_seconds_bucket{{method="{lm}",'
                    f'path="{lp}",le="{bound}"}} {cnt}'
                )
            lines.append(
                f'qoima_http_request_duration_seconds_bucket{{method="{lm}",'
                f'path="{lp}",le="+Inf"}} {total_cnt}'
            )
            dur_sum = self._duration_sums.get((m, p), 0.0)
            lines.append(
                f"qoima_http_request_duration_seconds_sum"
                f'{{method="{lm}",path="{lp}"}} {dur_sum:.6f}'
            )
            lines.append(
                f"qoima_http_request_duration_seconds_count"
                f'{{method="{lm}",path="{lp}"}} {total_cnt}'
            )


def _check_readiness(
    store_root: Path, control_store: ControlCommandStore | None
) -> tuple[bool, dict[str, Any]]:
    store_ok = store_root.exists() and store_root.is_dir()
    control_ok = True
    if control_store is not None:
        try:
            control_store.get_audit()
        except Exception:
            control_ok = False
    ready = store_ok and control_ok
    return ready, {"store_dir": store_ok, "control_audit": control_ok}


def register_observability_routes(
    app: FastAPI,
    *,
    metrics: MetricsRegistry,
    store_root: Path,
    control_store: ControlCommandStore | None = None,
    live_hub: LiveShiftHub | None = None,
) -> None:
    """Register k8s /health/live, /health/ready and Prometheus /metrics endpoints."""

    @app.get("/health/live")
    async def health_live() -> dict[str, str]:
        return {"status": "alive", "service": "qoimatwin-v3"}

    @app.get("/health/ready")
    async def health_ready() -> JSONResponse:
        ready, checks = _check_readiness(store_root, control_store)
        body = {"status": "ready" if ready else "not_ready", "checks": checks}
        return JSONResponse(body, status_code=200 if ready else 503)

    @app.get("/metrics")
    async def prometheus_metrics() -> PlainTextResponse:
        estop = 0.0
        if control_store is not None:
            estop = 1.0 if control_store.get_emergency_stop_state().get("active") else 0.0
        sessions = float(len(live_hub.list_sessions())) if live_hub is not None else 0.0
        text = metrics.render_prometheus(
            {
                "qoima_emergency_stop_active": estop,
                "qoima_live_sessions_active": sessions,
            }
        )
        return PlainTextResponse(text, media_type="text/plain; version=0.0.4; charset=utf-8")


def attach_request_telemetry_middleware(app: FastAPI, *, metrics: MetricsRegistry) -> None:
    """Assign X-Request-ID, record Prometheus metrics, and emit JSON access logs."""

    @app.middleware("http")
    async def track_request(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        incoming_id = request.headers.get("x-request-id", "").strip()
        req_id = incoming_id if _REQUEST_ID_RE.match(incoming_id) else uuid.uuid4().hex[:16]
        request.state.request_id = req_id
        started = time.perf_counter()
        response = await call_next(request)
        duration_s = max(0.0, time.perf_counter() - started)
        route = request.scope.get("route")
        route_path = getattr(route, "path", request.url.path)
        metrics.observe_request(request.method, route_path, response.status_code, duration_s)
        if response.status_code in {401, 403}:
            metrics.inc_auth_failure()
        log_record = {
            "request_id": req_id,
            "method": request.method,
            "path": route_path,
            "status": response.status_code,
            "duration_ms": round(duration_s * 1000.0, 3),
        }
        _ACCESS_LOG.info(canonical_bytes(log_record).decode("utf-8"))
        response.headers["X-Request-ID"] = req_id
        return response


__all__ = [
    "MetricsRegistry",
    "attach_request_telemetry_middleware",
    "register_observability_routes",
]

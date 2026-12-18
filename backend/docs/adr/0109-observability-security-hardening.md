# ADR 0109 — Observability, Security Hardening, Prometheus Metrics, and Token/API-Key Lifecycle

- **Status:** Accepted
- **Date:** 2026-12-18
- **Stage:** 9 (Production Hardening & Telemetry)

## Context
Running QoimaTwin V3 behind Kubernetes/load balancers and alongside autonomous floor scanners/robotics adapters requires defense-in-depth HTTP hardening (rate limiting, request size bounds, security headers), Kubernetes readiness/liveness separation, Prometheus telemetry, traceable JSON access logs (`X-Request-ID`), immediate bearer-token revocation (`logout`), and scoped SHA-256-hashed machine API keys (`qmk_...`).

## Decision
1. **Token Revocation & Machine API Keys (`app/api/token_store.py`, `app/api/auth.py`)**:
   - `issue_token()` embeds a unique `jti`; `POST /api/v3/auth/logout` records the SHA-256 token digest in `revoked_tokens.json` with automatic TTL pruning.
   - Admin-only `POST / GET / DELETE /api/v3/auth/api-keys` provisions `qmk_<8hex>_<32hex>` service credentials verified in constant time against stored SHA-256 hashes (raw key returned once at creation only).
2. **HTTP Security Middleware (`app/api/security.py`)**:
   - Enforces `QOIMA_MAX_BODY_BYTES` (default 2 MiB -> HTTP `413 payload_too_large`), 60-second sliding-window rate limits per client (`QOIMA_RATE_LIMIT_RPM` -> HTTP `429 rate_limit_exceeded` + `Retry-After` / `X-RateLimit-*`), and OWASP response headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, default `Cache-Control: no-store`).
3. **Observability & Probes (`app/api/observability.py`)**:
   - Outermost telemetry middleware assigns/propagates `X-Request-ID`, records `qoima_http_requests_total`, `qoima_http_request_duration_seconds` histograms, `qoima_rate_limit_rejected_total`, `qoima_auth_failures_total`, and emits canonical JSON access logs.
   - Exposes `GET /health/live`, `GET /health/ready` (checks writable artifact root and control audit log integrity), and `GET /metrics` (Prometheus text exposition v0.0.4 with live `qoima_emergency_stop_active` and `qoima_live_sessions_active` gauges).

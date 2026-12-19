"""N-4: stateless bearer-token authentication and RBAC roles for QoimaTwin HTTP routes."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

from app.api.token_store import ApiKeyCreateRequest, TokenRevocationAndKeyStore
from app.contracts.base import FrozenModel, NonEmptyStr
from app.storage.canonical_json import canonical_bytes, parse_json

if TYPE_CHECKING:
    pass

ROLE_VIEWER: Final[str] = "наблюдатель"
ROLE_OPERATOR: Final[str] = "оператор"
ROLE_ADMIN: Final[str] = "администратор"
VALID_ROLES: Final[frozenset[str]] = frozenset({ROLE_VIEWER, ROLE_OPERATOR, ROLE_ADMIN})
_WEAK_SECRET_LITERALS: Final[frozenset[str]] = frozenset(
    {"changeme", "secret", "default", "replace-me"}
)
_MIN_SECRET_BYTES: Final[int] = 32
PUBLIC_PATHS: Final[frozenset[str]] = frozenset(
    {"/health", "/api/health", "/health/live", "/health/ready", "/metrics", "/api/v3/auth/login"}
)
HMAC_ONLY_PATHS: Final[frozenset[str]] = frozenset({"/api/v3/integrations/wms/events"})


def _validate_secret(secret: str) -> None:
    stripped = secret.strip()
    if not stripped:
        raise ValueError("AuthConfig secret must be non-empty")
    lowered = stripped.lower()
    if lowered.startswith("change-me") or lowered in _WEAK_SECRET_LITERALS:
        raise ValueError("AuthConfig secret cannot use a placeholder or default value")
    if len(secret.encode("utf-8")) < _MIN_SECRET_BYTES:
        raise ValueError(f"AuthConfig secret must be at least {_MIN_SECRET_BYTES} bytes")


class LoginRequest(FrozenModel):
    username: NonEmptyStr
    password: NonEmptyStr


@dataclass(frozen=True, slots=True)
class AuthUser:
    username: str
    role: str


@dataclass(frozen=True, slots=True)
class UserCredential:
    username: str
    role: str
    password_hash: str


def hash_password(password: str, salt: bytes | None = None) -> str:
    """Hash a password with scrypt (`scrypt$<hex_salt>$<hex_dk>`)."""
    raw_salt = secrets.token_bytes(16) if salt is None else salt
    dk = hashlib.scrypt(password.encode("utf-8"), salt=raw_salt, n=2**14, r=8, p=1)
    return f"scrypt${raw_salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    parts = stored.split("$")
    if len(parts) != 3 or parts[0] != "scrypt":
        return False
    try:
        salt = bytes.fromhex(parts[1])
        expected = bytes.fromhex(parts[2])
    except ValueError:
        return False
    actual = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1)
    return hmac.compare_digest(actual, expected)


def _b64_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


@dataclass(frozen=True, slots=True)
class AuthConfig:
    """Runtime authentication configuration loaded from env or supplied explicitly."""

    secret: str
    users: dict[str, UserCredential] = field(default_factory=dict)
    static_tokens: dict[str, AuthUser] = field(default_factory=dict)
    token_ttl_s: int = 8 * 3600

    def __post_init__(self) -> None:
        _validate_secret(self.secret)
        if self.token_ttl_s <= 0:
            raise ValueError("AuthConfig token_ttl_s must be positive")
        if not self.users and not self.static_tokens:
            raise ValueError(
                "AuthConfig requires at least one user or static token (no users configured)"
            )
        for username, cred in self.users.items():
            if cred.username != username or cred.role not in VALID_ROLES:
                raise ValueError(f"Invalid user credential entry for {username!r}")
        for token, user in self.static_tokens.items():
            if not token or user.role not in VALID_ROLES:
                raise ValueError(f"Invalid static token entry for {user.username!r}")

    @classmethod
    def from_env(cls) -> AuthConfig:
        secret = os.environ.get("QOIMA_AUTH_SECRET", "").strip()
        users: dict[str, UserCredential] = {}
        users_raw = os.environ.get("QOIMA_AUTH_USERS_JSON", "").strip()
        if users_raw:
            parsed = json.loads(users_raw)
            if not isinstance(parsed, list):
                raise ValueError("QOIMA_AUTH_USERS_JSON must be a JSON array")
            for row in parsed:
                if not isinstance(row, dict):
                    raise ValueError("QOIMA_AUTH_USERS_JSON items must be objects")
                username = str(row["username"])
                role = str(row["role"])
                if role not in VALID_ROLES:
                    raise ValueError(f"Unsupported role {role!r}")
                if "password_hash" in row:
                    pw_hash = str(row["password_hash"])
                elif "password" in row:
                    pw_hash = hash_password(str(row["password"]))
                else:
                    raise ValueError(f"User {username!r} requires password or password_hash")
                users[username] = UserCredential(
                    username=username, role=role, password_hash=pw_hash
                )
        static_tokens: dict[str, AuthUser] = {}
        tokens_raw = os.environ.get("QOIMA_AUTH_TOKENS_JSON", "").strip()
        if tokens_raw:
            parsed_tokens = json.loads(tokens_raw)
            if not isinstance(parsed_tokens, dict):
                raise ValueError("QOIMA_AUTH_TOKENS_JSON must be a JSON object")
            for token, info in parsed_tokens.items():
                if not isinstance(info, dict):
                    raise ValueError("QOIMA_AUTH_TOKENS_JSON values must be objects")
                role = str(info["role"])
                if role not in VALID_ROLES:
                    raise ValueError(f"Unsupported token role {role!r}")
                static_tokens[str(token)] = AuthUser(username=str(info["username"]), role=role)
        ttl_raw = os.environ.get("QOIMA_AUTH_TTL_S", "").strip()
        ttl_s = int(ttl_raw) if ttl_raw else 8 * 3600
        return cls(secret=secret, users=users, static_tokens=static_tokens, token_ttl_s=ttl_s)


def issue_token(config: AuthConfig, user: AuthUser, *, now: int | None = None) -> str:
    if user.role not in VALID_ROLES:
        raise ValueError(f"Unsupported role {user.role!r}")
    issued_at = int(time.time()) if now is None else now
    payload = {
        "sub": user.username,
        "role": user.role,
        "jti": secrets.token_hex(12),
        "iat": issued_at,
        "exp": issued_at + config.token_ttl_s,
    }
    encoded_payload = _b64_encode(canonical_bytes(payload))
    sig = hmac.new(
        config.secret.encode("utf-8"), encoded_payload.encode("ascii"), hashlib.sha256
    ).digest()
    return f"{encoded_payload}.{_b64_encode(sig)}"


def verify_token(config: AuthConfig, token: str, *, now: int | None = None) -> AuthUser | None:
    if not token:
        return None
    for candidate, user in config.static_tokens.items():
        if hmac.compare_digest(token, candidate):
            return user
    parts = token.split(".")
    if len(parts) != 2:
        return None
    encoded_payload, encoded_sig = parts
    try:
        expected_sig = hmac.new(
            config.secret.encode("utf-8"), encoded_payload.encode("ascii"), hashlib.sha256
        ).digest()
        actual_sig = _b64_decode(encoded_sig)
        if not hmac.compare_digest(actual_sig, expected_sig):
            return None
        payload = parse_json(_b64_decode(encoded_payload))
    except (ValueError, TypeError, UnicodeEncodeError):
        return None
    if not isinstance(payload, dict):
        return None
    sub, role, exp = payload.get("sub"), payload.get("role"), payload.get("exp")
    if not isinstance(sub, str) or not sub or role not in VALID_ROLES or type(exp) is not int:
        return None
    current = int(time.time()) if now is None else now
    if exp <= current:
        return None
    return AuthUser(username=sub, role=role)


def _auth_error(status_code: int, code: str, message: str) -> JSONResponse:
    headers = {"WWW-Authenticate": "Bearer"} if status_code == 401 else None
    return JSONResponse(
        {"status": "failed", "error": {"code": code, "message": message}},
        status_code=status_code,
        headers=headers,
    )


def _resolve_request_user(
    request: Request, auth: AuthConfig, token_store: TokenRevocationAndKeyStore | None
) -> tuple[AuthUser | None, str | None, str]:
    api_key = request.headers.get("x-api-key", "").strip()
    if api_key and token_store is not None:
        matched = token_store.verify_api_key(api_key)
        if matched is None:
            return None, None, "Invalid or revoked API key"
        return AuthUser(username=matched[0], role=matched[1]), None, ""
    header = request.headers.get("authorization", "")
    parts = header.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None, None, "Missing bearer token"
    raw_token = parts[1].strip()
    if raw_token.startswith("qmk_") and token_store is not None:
        matched = token_store.verify_api_key(raw_token)
        if matched is None:
            return None, None, "Invalid or revoked API key"
        return AuthUser(username=matched[0], role=matched[1]), None, ""
    if token_store is not None and token_store.is_token_revoked(raw_token):
        return None, None, "Bearer token has been revoked"
    user = verify_token(auth, raw_token)
    if user is None:
        return None, None, "Invalid or expired bearer token"
    return user, raw_token, ""


def _register_auth_middleware(
    app: FastAPI, auth: AuthConfig, token_store: TokenRevocationAndKeyStore | None
) -> None:
    @app.middleware("http")
    async def enforce_auth(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        path = request.url.path
        if request.method == "OPTIONS" or path in PUBLIC_PATHS:
            return await call_next(request)
        if request.method == "POST" and path in HMAC_ONLY_PATHS:
            return await call_next(request)
        user, raw_token, err_msg = _resolve_request_user(request, auth, token_store)
        if user is None:
            return _auth_error(401, "unauthorized", err_msg)
        request.state.user = user
        request.state.raw_token = raw_token
        if request.method not in {"GET", "HEAD", "OPTIONS"} and user.role == ROLE_VIEWER:
            return _auth_error(403, "forbidden", "Viewer role is read-only")
        admin_only = (
            path.startswith("/api/v3/admin")
            or path.startswith("/api/v3/auth/api-keys")
            or (path == "/api/v3/tenants" and request.method == "POST")
            or (path.startswith("/api/v3/tenants/") and path.endswith("/emergency-stop/reset"))
            or path == "/api/v3/control/emergency-stop/reset"
            or path == "/api/v3/ai/models/retrain"
        )
        if admin_only and user.role != ROLE_ADMIN:
            return _auth_error(403, "forbidden", "Administrator role required")
        return await call_next(request)


def _require_admin_user(request: Request) -> tuple[AuthUser | None, Response | None]:
    user = getattr(request.state, "user", None)
    if not isinstance(user, AuthUser):
        return None, _auth_error(401, "unauthorized", "Authentication required")
    if user.role != ROLE_ADMIN:
        return None, _auth_error(403, "forbidden", "Administrator role required")
    return user, None


def _register_token_management_routes(
    app: FastAPI, token_store: TokenRevocationAndKeyStore | None
) -> None:
    @app.post("/api/v3/auth/logout")
    async def logout(request: Request) -> Response:
        raw_token = getattr(request.state, "raw_token", None)
        if token_store is None or not isinstance(raw_token, str) or not raw_token:
            return _auth_error(400, "invalid_request", "Active bearer token required for logout")
        prefix = token_store.revoke_token(raw_token)
        return JSONResponse({"revoked": True, "token_digest_prefix": prefix})

    @app.get("/api/v3/auth/api-keys")
    async def list_api_keys(request: Request) -> Response:
        _, err = _require_admin_user(request)
        if err is not None:
            return err
        keys = token_store.list_api_keys() if token_store is not None else []
        return JSONResponse({"api_keys": keys, "total": len(keys)})

    @app.post("/api/v3/auth/api-keys", status_code=201)
    async def create_api_key(body: ApiKeyCreateRequest, request: Request) -> Response:
        user, err = _require_admin_user(request)
        if err is not None or user is None:
            return err or _auth_error(401, "unauthorized", "Authentication required")
        if token_store is None:
            return _auth_error(503, "auth_disabled", "Token store unavailable")
        created = token_store.create_api_key(
            name=body.name, role=body.role, created_by=user.username
        )
        return JSONResponse(created, status_code=201)

    @app.delete("/api/v3/auth/api-keys/{key_id}")
    async def revoke_api_key(key_id: str, request: Request) -> Response:
        _, err = _require_admin_user(request)
        if err is not None:
            return err
        if token_store is None:
            return _auth_error(503, "auth_disabled", "Token store unavailable")
        return JSONResponse({"api_key": token_store.revoke_api_key(key_id)})


def attach_auth(
    app: FastAPI,
    auth: AuthConfig | None,
    *,
    token_store: TokenRevocationAndKeyStore | None = None,
) -> None:
    @app.get("/health")
    @app.get("/api/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/api/v3/auth/login")
    async def login(body: LoginRequest) -> Response:
        if auth is None:
            return _auth_error(503, "auth_disabled", "Authentication is not configured")
        cred = auth.users.get(body.username)
        if cred is None or not verify_password(body.password, cred.password_hash):
            return _auth_error(401, "unauthorized", "Invalid username or password")
        token = issue_token(auth, AuthUser(username=cred.username, role=cred.role))
        return JSONResponse(
            {
                "access_token": token,
                "token_type": "bearer",
                "username": cred.username,
                "role": cred.role,
                "expires_in": auth.token_ttl_s,
            }
        )

    @app.get("/api/v3/auth/me")
    async def me(request: Request) -> dict[str, Any]:
        user = getattr(request.state, "user", None)
        if user is None:
            return {"authenticated": False, "username": None, "role": None}
        return {"authenticated": True, "username": user.username, "role": user.role}

    _register_token_management_routes(app, token_store)
    if auth is not None:
        _register_auth_middleware(app, auth, token_store)

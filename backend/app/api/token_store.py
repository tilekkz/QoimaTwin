"""Persistent token revocation & scoped SHA-256-hashed machine API key store."""

from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import AppError, InvalidInputError
from app.storage.canonical_json import canonical_bytes, parse_json


class ApiKeyNotFoundError(AppError):
    code = "api_key_not_found"
    http_status = 404


class ApiKeyCreateRequest(FrozenModel):
    """Admin-only scoped machine API key creation payload."""

    name: NonEmptyStr
    role: NonEmptyStr


def _hash_secret(raw_value: str) -> str:
    return hashlib.sha256(raw_value.encode("utf-8")).hexdigest()


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


class TokenRevocationAndKeyStore:
    """Thread-safe file store for revoked bearer tokens and hashed machine API keys."""

    def __init__(self, storage_dir: Path, *, valid_roles: frozenset[str] | None = None) -> None:
        self.storage_dir = storage_dir
        self.revoked_path = storage_dir / "revoked_tokens.json"
        self.keys_path = storage_dir / "api_keys.json"
        self.valid_roles = valid_roles or frozenset({"наблюдатель", "оператор", "администратор"})
        self._lock = threading.Lock()
        self.storage_dir.mkdir(parents=True, exist_ok=True)
        if not self.revoked_path.exists():
            self.revoked_path.write_bytes(canonical_bytes({}))
        if not self.keys_path.exists():
            self.keys_path.write_bytes(canonical_bytes([]))

    def _read_revoked(self, current_ts: int) -> dict[str, int]:
        raw = parse_json(self.revoked_path.read_bytes())
        if not isinstance(raw, dict):
            return {}
        return {str(k): int(v) for k, v in raw.items() if int(v) > current_ts}

    def revoke_token(
        self, raw_token: str, *, exp_ts: int | None = None, now: int | None = None
    ) -> str:
        """Persist SHA-256 digest of a bearer token so it can no longer authenticate."""
        if not raw_token:
            raise InvalidInputError("Token cannot be empty")
        current = int(time.time()) if now is None else now
        expiry = exp_ts if exp_ts is not None else current + 8 * 3600
        digest = _hash_secret(raw_token)
        with self._lock:
            revoked = self._read_revoked(current)
            revoked[digest] = max(expiry, revoked.get(digest, 0))
            self.revoked_path.write_bytes(canonical_bytes(revoked))
        return digest[:16]

    def is_token_revoked(self, raw_token: str, *, now: int | None = None) -> bool:
        """Return True when raw_token hash appears in the active revocation set."""
        if not raw_token:
            return False
        current = int(time.time()) if now is None else now
        digest = _hash_secret(raw_token)
        with self._lock:
            revoked = self._read_revoked(current)
        return any(hmac.compare_digest(digest, candidate) for candidate in revoked)

    def _read_keys(self) -> list[dict[str, Any]]:
        raw = parse_json(self.keys_path.read_bytes())
        return list(raw) if isinstance(raw, list) else []

    def create_api_key(self, *, name: str, role: str, created_by: str) -> dict[str, Any]:
        """Generate a `qmk_...` key, store only its SHA-256 hash, and return raw key once."""
        if role not in self.valid_roles:
            raise InvalidInputError(f"Unsupported role {role!r}")
        key_id = f"qmk-{secrets.token_hex(4)}"
        raw_key = f"qmk_{key_id[4:]}_{secrets.token_hex(16)}"
        record: dict[str, Any] = {
            "key_id": key_id,
            "name": name.strip(),
            "role": role,
            "key_hash": _hash_secret(raw_key),
            "prefix": raw_key[:12],
            "created_at": _now_iso(),
            "created_by": created_by,
            "revoked": False,
            "revoked_at": None,
        }
        with self._lock:
            keys = self._read_keys()
            keys.append(record)
            self.keys_path.write_bytes(canonical_bytes(keys))
        public = {k: v for k, v in record.items() if k != "key_hash"}
        return {**public, "api_key": raw_key}

    def verify_api_key(self, raw_key: str) -> tuple[str, str] | None:
        """Return `(username, role)` if `raw_key` matches an active SHA-256 record."""
        if not raw_key.startswith("qmk_"):
            return None
        digest = _hash_secret(raw_key)
        with self._lock:
            keys = self._read_keys()
        for row in keys:
            if row.get("revoked"):
                continue
            stored = str(row.get("key_hash", ""))
            if stored and hmac.compare_digest(digest, stored):
                return (f"apikey:{row['name']}", str(row["role"]))
        return None

    def list_api_keys(self) -> list[dict[str, Any]]:
        """List non-sensitive metadata for all provisioned API keys (never hashes/secrets)."""
        with self._lock:
            keys = self._read_keys()
        return [{k: v for k, v in row.items() if k != "key_hash"} for row in keys]

    def revoke_api_key(self, key_id: str) -> dict[str, Any]:
        """Mark an existing API key as revoked."""
        with self._lock:
            keys = self._read_keys()
            target: dict[str, Any] | None = None
            for row in keys:
                if row.get("key_id") == key_id:
                    row["revoked"] = True
                    row["revoked_at"] = _now_iso()
                    target = {k: v for k, v in row.items() if k != "key_hash"}
                    break
            if target is None:
                raise ApiKeyNotFoundError(f"Unknown API key {key_id!r}")
            self.keys_path.write_bytes(canonical_bytes(keys))
        return target


__all__ = [
    "ApiKeyCreateRequest",
    "ApiKeyNotFoundError",
    "TokenRevocationAndKeyStore",
]

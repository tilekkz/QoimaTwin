"""Regression tests for audit Block B fixes (FIX-6 and FIX-7)."""

from __future__ import annotations

import pytest

from app.api.auth import AuthConfig


def test_fix6_auth_from_env_rejects_zero_users(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("QOIMA_AUTH_SECRET", "valid-auth-secret-at-least-32-bytes-long!")
    monkeypatch.delenv("QOIMA_AUTH_USERS_JSON", raising=False)
    monkeypatch.delenv("QOIMA_AUTH_TOKENS_JSON", raising=False)

    with pytest.raises(ValueError, match="no users configured"):
        AuthConfig.from_env()

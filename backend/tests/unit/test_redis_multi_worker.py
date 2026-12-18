"""Unit and `@pytest.mark.redis` multi-worker tests for Redis-backed shared state."""

from __future__ import annotations

import os
import threading
import uuid
from collections import defaultdict
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.api import create_app
from app.api.__main__ import validate_worker_config
from app.api.auth import ROLE_ADMIN, AuthConfig, UserCredential, hash_password
from app.api.security import SecuritySettings
from app.storage.redis_state import RedisControlCoordinator, open_redis_client
from app.v3.control_commands import ControlCommandStore
from app.v3.live_stream import LiveSessionCreate
from app.v3.live_stream_redis import RedisLiveShiftHub


class _FakeLock:
    def __init__(self, lock: threading.Lock) -> None:
        self._lock = lock

    def acquire(self, blocking: bool = True) -> bool:
        return self._lock.acquire(blocking=blocking)

    def release(self) -> None:
        self._lock.release()


class _FakeRedis:
    """Thread-safe in-memory Redis double implementing the subset used by QoimaTwin."""

    def __init__(self) -> None:
        self._mutex = threading.Lock()
        self._kv: dict[str, str] = {}
        self._hashes: dict[str, dict[str, str]] = defaultdict(dict)
        self._lists: dict[str, list[str]] = defaultdict(list)
        self._zsets: dict[str, list[tuple[int, str]]] = defaultdict(list)
        self._locks: dict[str, threading.Lock] = defaultdict(threading.Lock)
        self.published: list[tuple[str, str]] = []
        self.fail_on_ops = False

    def _guard(self) -> None:
        if self.fail_on_ops:
            raise ConnectionError("Simulated Redis outage")

    def get(self, key: str) -> str | None:
        self._guard()
        with self._mutex:
            return self._kv.get(key)

    def set(self, key: str, value: str) -> bool:
        self._guard()
        with self._mutex:
            self._kv[key] = value
        return True

    def hget(self, name: str, key: str) -> str | None:
        self._guard()
        with self._mutex:
            return self._hashes[name].get(key)

    def hset(self, name: str, key: str, value: str) -> int:
        self._guard()
        with self._mutex:
            self._hashes[name][key] = value
        return 1

    def hgetall(self, name: str) -> dict[str, str]:
        self._guard()
        with self._mutex:
            return dict(self._hashes.get(name, {}))

    def rpush(self, name: str, value: str) -> int:
        self._guard()
        with self._mutex:
            self._lists[name].append(value)
            return len(self._lists[name])

    def ltrim(self, name: str, start: int, end: int) -> bool:
        self._guard()
        with self._mutex:
            items = self._lists[name]
            stop = None if end == -1 else end + 1
            self._lists[name] = items[start:stop]
        return True

    def lrange(self, name: str, start: int, end: int) -> list[str]:
        self._guard()
        with self._mutex:
            items = self._lists.get(name, [])
            stop = None if end == -1 else end + 1
            return list(items[start:stop])

    def publish(self, channel: str, message: str) -> int:
        self._guard()
        with self._mutex:
            self.published.append((channel, message))
        return 1

    def lock(self, name: str, *, timeout: float = 5.0, blocking_timeout: float = 5.0) -> _FakeLock:
        _ = (timeout, blocking_timeout)
        self._guard()
        with self._mutex:
            return _FakeLock(self._locks[name])

    def register_script(self, _lua: str) -> Any:
        def _run(*, keys: list[str], args: list[Any]) -> list[int]:
            self._guard()
            key = keys[0]
            now_ms, window_ms, max_req, member = (
                int(args[0]),
                int(args[1]),
                int(args[2]),
                str(args[3]),
            )
            cutoff = now_ms - window_ms
            with self._mutex:
                bucket = [(ts, m) for ts, m in self._zsets[key] if ts > cutoff]
                if len(bucket) >= max_req:
                    oldest = min(ts for ts, _ in bucket)
                    retry_s = max(1, int((oldest + window_ms - now_ms) / 1000) + 1)
                    self._zsets[key] = bucket
                    return [0, 0, retry_s]
                bucket.append((now_ms, member))
                self._zsets[key] = bucket
                return [1, max(0, max_req - len(bucket)), 0]

        return _run

    def close(self) -> None:
        return None


def _make_redis_for_test() -> tuple[Any, str | None]:
    url = os.environ.get("QOIMA_TEST_REDIS_URL", "").strip()
    if url:
        client = open_redis_client(url)
        return client, url
    return _FakeRedis(), None


def _admin_auth() -> AuthConfig:
    return AuthConfig(
        secret="redis-multi-worker-secret-at-least-32-bytes!",
        users={"admin": UserCredential("admin", ROLE_ADMIN, hash_password("pw-admin"))},
    )


@pytest.mark.redis
def test_redis_shared_rate_limit_and_estop_across_two_apps(tmp_path: Path) -> None:
    client, redis_url = _make_redis_for_test()
    auth = _admin_auth()
    try:
        app_a = create_app(
            store_root=tmp_path / "worker-a",
            auth=auth,
            security=SecuritySettings(rate_limit_rpm=3),
            redis_client=client,
            redis_url=redis_url,
        )
        app_b = create_app(
            store_root=tmp_path / "worker-b",
            auth=auth,
            security=SecuritySettings(rate_limit_rpm=3),
            redis_client=client,
            redis_url=redis_url,
        )
        ca, cb = TestClient(app_a), TestClient(app_b)
        tok = ca.post(
            "/api/v3/auth/login", json={"username": "admin", "password": "pw-admin"}
        ).json()["access_token"]
        ah = {"Authorization": f"Bearer {tok}"}

        # Combined budget = 3 across both workers (login used 1).
        assert cb.get("/api/v3/auth/me", headers=ah).status_code == 200
        assert ca.get("/api/v3/auth/me", headers=ah).status_code == 200
        assert cb.get("/api/v3/auth/me", headers=ah).status_code == 429

        # E-STOP triggered on A is exempt from 429 and immediately visible on B.
        stop = ca.post("/api/v3/control/emergency-stop", json={"reason": "shared_trip"}, headers=ah)
        assert stop.status_code == 200
        assert stop.json()["active"] is True
        assert stop.json()["redis_sync_ok"] is True

        # A third worker sharing Redis with a higher rate limit sees E-STOP active & returns 423.
        app_c = create_app(
            store_root=tmp_path / "worker-c",
            auth=auth,
            security=SecuritySettings(rate_limit_rpm=50),
            redis_client=client,
            redis_url=redis_url,
        )
        cc = TestClient(app_c)
        assert cc.get("/api/v3/control/emergency-stop", headers=ah).json()["active"] is True
        blocked = cc.post(
            "/api/v3/control/commands",
            json={
                "command_type": "relocate_hu",
                "hu_id": "HU-1",
                "from_slot_id": "A1",
                "to_slot_id": "B1",
                "actor_id": "OP1",
            },
            headers=ah,
        )
        assert blocked.status_code == 423
        reset = cc.post(
            "/api/v3/control/emergency-stop/reset", json={"reason": "clear"}, headers=ah
        )
        assert reset.status_code == 200
        assert reset.json()["active"] is False
    finally:
        if hasattr(client, "flushdb"):
            client.flushdb()
        client.close()


def test_redis_outage_fails_safe_for_emergency_stop(tmp_path: Path) -> None:
    fake = _FakeRedis()
    fake.fail_on_ops = True
    coord = RedisControlCoordinator(fake)
    store = ControlCommandStore(tmp_path / "control", redis_coordinator=coord)

    res = store.trigger_emergency_stop(reason="redis_down", actor="op1", actor_role="оператор")
    assert res["active"] is True
    assert res["redis_sync_ok"] is False
    assert store.get_emergency_stop_state()["active"] is True


@pytest.mark.redis
def test_redis_live_shift_hub_cross_instance_visibility() -> None:
    client, redis_url = _make_redis_for_test()
    prefix = f"qoima:test:live:{uuid.uuid4().hex[:8]}"
    try:
        hub_a = RedisLiveShiftHub(client, redis_url=redis_url, key_prefix=prefix)
        hub_b = RedisLiveShiftHub(client, redis_url=redis_url, key_prefix=prefix)
        hub_a.create_session(
            LiveSessionCreate(
                session_id="shift-mw-1",
                source_kind="wms",
                checkpoint={"tick": 0, "workers": [], "carts": []},
            )
        )
        hub_a.append_external_event("shift-mw-1", kind="order_arrived", tick=100, order_id="ORD-1")

        sessions_b = hub_b.list_sessions()
        assert len(sessions_b) == 1
        assert sessions_b[0]["session_id"] == "shift-mw-1"
        assert sessions_b[0]["event_count"] == 1
        assert sessions_b[0]["last_seq"] == 0
        if isinstance(client, _FakeRedis):
            assert any("shift-mw-1" in ch for ch, _ in client.published)
    finally:
        if hasattr(client, "flushdb"):
            client.flushdb()
        client.close()


def test_validate_worker_config_enforces_redis_url(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("QOIMA_REDIS_URL", raising=False)
    validate_worker_config(1)
    with pytest.raises(ValueError, match="QOIMA_REDIS_URL"):
        validate_worker_config(2)

    monkeypatch.setenv("QOIMA_REDIS_URL", "redis://127.0.0.1:6379/0")
    validate_worker_config(2)

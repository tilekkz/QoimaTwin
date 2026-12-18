"""Tests for Stage 3: N-3 live SSE stream, P1-9 API/LLM hardening, and P2-10 compact bundles."""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import MutableMapping
from hashlib import sha256
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api import create_app
from app.api.auth import ROLE_OPERATOR, ROLE_VIEWER, AuthConfig, AuthUser
from app.api.context import Job, Json
from app.contracts.v3_schemas import validate_v3_payload
from app.explanations.errors import ExplanationError
from app.explanations.models import ComparisonFacts, Fact
from app.explanations.provider import _decode
from app.storage.artifacts import ArtifactCorruption, ArtifactStore
from app.storage.canonical_json import canonical_bytes, parse_json, sha256_hex
from app.v3.coordinator_compact_store import (
    COMPACT_BUNDLE_VERSION,
    read_compact_inputs,
    reconstruct_compact_snapshot,
    write_compact_coordinator_run,
)


class _IdleProcessor:
    async def execute(self, job: Job) -> Json:
        return {"status": "complete"}


def _event(seq: int, tick: int, kind: str, *, actor_id: str | None = None) -> dict[str, Any]:
    return {
        "seq": seq,
        "tick": tick,
        "kind": kind,
        "actor_id": actor_id,
        "order_id": "O1",
        "operation": None,
        "belt_event": None,
    }


def _checkpoint() -> dict[str, Any]:
    return {
        "tick": 0,
        "workers": [{"actor_id": "P01", "node": "v3:service:CART_PARK"}],
        "carts": [{"cart_id": "CART01", "node": "v3:service:CART_PARK"}],
    }


def _parse_sse(raw: str) -> list[dict[str, Any]]:
    frames: list[dict[str, Any]] = []
    for block in raw.strip().split("\n\n"):
        if not block.strip():
            continue
        frame: dict[str, Any] = {}
        for line in block.splitlines():
            key, _, val = line.partition(": ")
            frame[key] = val
        if "data" in frame:
            frame["data"] = parse_json(frame["data"])
        frames.append(frame)
    return frames


def test_live_sse_checkpoint_events_reconnect_and_rbac(tmp_path: Path, contracts_dir: Path) -> None:
    cfg = AuthConfig(
        secret="stage3-live-secret",
        static_tokens={
            "viewer-tok": AuthUser("v1", ROLE_VIEWER),
            "op-tok": AuthUser("o1", ROLE_OPERATOR),
        },
    )
    app = create_app(tmp_path / "store", processor=_IdleProcessor(), auth=cfg)
    op_hdr = {"Authorization": "Bearer op-tok"}
    vw_hdr = {"Authorization": "Bearer viewer-tok"}

    with TestClient(app) as client:
        # Unauthenticated rejected; viewer cannot create session or publish events
        assert client.get("/api/v3/live/sessions").status_code == 401
        assert (
            client.post(
                "/api/v3/live/sessions",
                headers=vw_hdr,
                json={"session_id": "s1", "checkpoint": _checkpoint()},
            ).status_code
            == 403
        )

        ev0 = _event(0, 0, "order_arrived")
        ev1 = _event(1, 5_000_000, "picked", actor_id="P01")
        validate_v3_payload(contracts_dir, "coordinator-run", "event_record", ev0)
        validate_v3_payload(contracts_dir, "coordinator-run", "event_record", ev1)

        created = client.post(
            "/api/v3/live/sessions",
            headers=op_hdr,
            json={
                "session_id": "shift-01",
                "source_kind": "simulation",
                "checkpoint": _checkpoint(),
                "initial_events": [ev0],
            },
        )
        assert created.status_code == 201
        assert (
            client.post(
                "/api/v3/live/sessions/shift-01/events",
                headers=vw_hdr,
                json={"events": [ev1]},
            ).status_code
            == 403
        )
        pushed = client.post(
            "/api/v3/live/sessions/shift-01/events",
            headers=op_hdr,
            json={"events": [ev1]},
        )
        assert pushed.status_code == 202
        assert pushed.json()["last_seq"] == 1

        chk = client.get("/api/v3/live/sessions/shift-01/checkpoint", headers=vw_hdr)
        assert chk.status_code == 200
        validate_v3_payload(
            contracts_dir,
            "coordinator-run",
            "checkpoint_response",
            {"checkpoint": chk.json()["checkpoint"]},
        )

        stream = client.get("/api/v3/live/sessions/shift-01/stream?follow=false", headers=vw_hdr)
        assert stream.status_code == 200
        assert stream.headers["content-type"].startswith("text/event-stream")
        frames = _parse_sse(stream.text)
        assert [f["event"] for f in frames] == [
            "checkpoint",
            "coordinator_event",
            "coordinator_event",
        ]
        assert frames[1]["id"] == "0"
        assert frames[2]["id"] == "1"
        validate_v3_payload(contracts_dir, "coordinator-run", "event_record", frames[2]["data"])

        # Reconnect with Last-Event-ID: 0 resumes strictly from seq 1 without duplicating seq 0
        resumed = client.get(
            "/api/v3/live/sessions/shift-01/stream?follow=false",
            headers={**vw_hdr, "Last-Event-ID": "0"},
        )
        resumed_frames = _parse_sse(resumed.text)
        assert len(resumed_frames) == 1
        assert resumed_frames[0]["id"] == "1"


def test_live_sse_push_latency_under_one_second(tmp_path: Path) -> None:
    app = create_app(tmp_path / "store", processor=_IdleProcessor())

    async def _run() -> float:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            res = await client.post(
                "/api/v3/live/sessions",
                json={"session_id": "live-push", "checkpoint": _checkpoint()},
            )
            assert res.status_code == 201

        received_at: float | None = None
        pushed_at = 0.0
        disconnect_event = asyncio.Event()
        stream_started = asyncio.Event()

        async def receive() -> dict[str, Any]:
            await disconnect_event.wait()
            return {"type": "http.disconnect"}

        async def send(message: MutableMapping[str, Any]) -> None:
            nonlocal received_at
            if message["type"] == "http.response.start":
                stream_started.set()
            elif message["type"] == "http.response.body":
                body = bytes(message.get("body", b""))
                if b"order_arrived" in body and received_at is None:
                    received_at = time.perf_counter()
                    disconnect_event.set()

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/api/v3/live/sessions/live-push/stream",
            "raw_path": b"/api/v3/live/sessions/live-push/stream",
            "query_string": b"follow=true&timeout_s=2.0",
            "headers": [],
            "server": ("127.0.0.1", 8000),
            "client": ("127.0.0.1", 12345),
        }

        async def _push() -> None:
            nonlocal pushed_at
            await stream_started.wait()
            await asyncio.sleep(0.05)
            pushed_at = time.perf_counter()
            app.state.live_hub.publish_events("live-push", [_event(0, 1_000_000, "order_arrived")])

        await asyncio.gather(app(scope, receive, send), _push())
        assert received_at is not None
        return received_at - pushed_at

    latency = asyncio.run(_run())
    assert latency < 1.0


def test_parallel_reads_do_not_stall_catalog_and_hash_cache_works(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = ArtifactStore(tmp_path / "store", min_cache_age_ns=0)
    payload = canonical_bytes({"hello": "world", "data": "x" * 1024})
    digest = store.put_bytes("run_files", payload)
    assert store.cache_stats()["hits"] == 0
    assert store.read_bytes("run_files", digest) == payload
    assert store.cache_stats()["misses"] == 1
    assert store.read_bytes("run_files", digest) == payload
    assert store.cache_stats()["hits"] == 1

    # Tampering size or content still triggers ArtifactCorruption
    p = store.path("run_files", digest)
    p.write_bytes(b"corrupted-length")
    with pytest.raises(ArtifactCorruption):
        store.read_bytes("run_files", digest)

    # 10 parallel slow reads must not stall /api/catalog > 50 ms
    app = create_app(tmp_path / "api_store", processor=_IdleProcessor())

    def _slow_raw_file(_store: Any, _run_id: str, _artifact_id: str) -> bytes:
        time.sleep(0.15)
        return b"{}"

    monkeypatch.setattr("app.api.routes.raw_file", _slow_raw_file)

    async def _measure() -> float:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            slow_tasks = [
                asyncio.create_task(client.get(f"/api/runs/{'a' * 64}/files/{'b' * 64}"))
                for _ in range(10)
            ]
            await asyncio.sleep(0.02)
            t0 = time.perf_counter()
            cat = await client.get("/api/catalog")
            elapsed = time.perf_counter() - t0
            assert cat.status_code == 200
            await asyncio.gather(*slow_tasks)
            return elapsed

    catalog_elapsed = asyncio.run(_measure())
    assert catalog_elapsed < 0.05


def test_llm_observation_rejects_unverified_numbers() -> None:
    facts = ComparisonFacts(
        items=(
            Fact(fact_id="baseline.orders", value=100),
            Fact(fact_id="candidate.orders", value=120),
            Fact(fact_id="improvement_ratio", value=0.2),
        ),
    )

    def _resp(text: str, fact_ids: list[str]) -> httpx.Response:
        body = {
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {
                        "content": json.dumps(
                            {"observations": [{"text": text, "fact_ids": fact_ids}]}
                        )
                    },
                }
            ]
        }
        return httpx.Response(200, json=body)

    valid = _decode(
        _resp(
            "Baseline processed 100 orders; candidate reached 120 orders (+20%).",
            ["baseline.orders", "candidate.orders", "improvement_ratio"],
        ),
        facts,
        api_key=None,
    )
    assert len(valid.observations) == 1

    with pytest.raises(ExplanationError, match="invalid_response"):
        _decode(
            _resp("Candidate saved 9999 seconds.", ["candidate.orders"]),
            facts,
            api_key=None,
        )


def test_compact_v3_bundle_scale_shared_inputs_and_seek_parity(tmp_path: Path) -> None:
    # Build a 1-hour coordinator-shaped run: 61 checkpoints (0..3600s) and 120 orders
    static_orders = [
        {"order_id": f"O{i:04d}", "sku_id": f"DEMO_{(i % 200) + 1:03d}", "status": "released"}
        for i in range(120)
    ]
    static_slots = {
        f"v3:slot:S{i:04d}": {"sku": f"DEMO_{(i % 200) + 1:03d}", "qty": 10} for i in range(800)
    }
    checkpoints: list[dict[str, Any]] = []
    for m in range(61):
        tick = m * 60_000_000
        checkpoints.append(
            {
                "tick": tick,
                "last_seq": m * 5,
                "workers": [
                    {"actor_id": f"P{w:02d}", "node": f"N_{m % 10}_{w}"} for w in range(1, 25)
                ],
                "carts": [{"cart_id": "CART01", "node": f"N_{m % 5}"}],
                "orders": static_orders,
                "slots": static_slots,
                "belt": {"arrived": m * 2, "completed": m},
            }
        )
    events = [
        {
            "seq": i,
            "tick": (i // 5) * 60_000_000,
            "kind": "picked" if i % 2 else "order_arrived",
            "actor_id": f"P{(i % 24) + 1:02d}",
            "order_id": f"O{i % 120:04d}",
            "operation": None,
            "belt_event": None,
        }
        for i in range(300)
    ]
    run = {
        "run_id": "a" * 64,
        "engine_version": "qoima-coordinator-0.1.0",
        "input_hash": "b" * 64,
        "registry_common_hash": "c" * 64,
        "outcome": {
            "events": events,
            "checkpoints": checkpoints,
            "at_horizon": checkpoints[-1],
            "at_end": checkpoints[-1],
        },
    }
    shared_inputs = canonical_bytes({"layout": ["x" * 2048 for _ in range(500)]})
    expected_input_sha = sha256(shared_inputs).hexdigest()
    run["input_hash"] = expected_input_sha

    shared_dir = tmp_path / "shared-inputs"
    b1 = tmp_path / "run1"
    b2 = tmp_path / "run2"
    m1 = write_compact_coordinator_run(run, b1, inputs=shared_inputs, shared_inputs_dir=shared_dir)
    write_compact_coordinator_run(
        {**run, "run_id": "d" * 64}, b2, inputs=shared_inputs, shared_inputs_dir=shared_dir
    )
    assert m1["schema_version"] == COMPACT_BUNDLE_VERSION
    assert len(list(shared_dir.glob("*.json.gz"))) == 1
    assert read_compact_inputs(b1, shared_dir) == shared_inputs

    total_bytes = sum(p.stat().st_size for p in b1.rglob("*") if p.is_file())
    assert total_bytes < 200 * 1024 * 1024

    # Seek pattern 10 -> 80 -> 20 -> 80 (10m, 50m, 20m, 50m within 60m horizon)
    for idx in (10, 50, 20, 50):
        expected = checkpoints[idx]
        restored = reconstruct_compact_snapshot(b1, int(expected["tick"]))
        assert sha256_hex(restored) == sha256_hex(expected)
        assert restored == expected


def test_live_stream_pace_speed_and_cli_compact_flag(tmp_path: Path) -> None:
    from app.v3.cli import build_parser

    args = build_parser().parse_args(
        [
            "simulate-coordinator",
            "--profile",
            "p.json",
            "--out",
            str(tmp_path / "out"),
            "--format",
            "compact",
            "--shared-inputs",
            str(tmp_path / "shared"),
        ]
    )
    assert args.output_format == "compact"
    assert args.shared_inputs == tmp_path / "shared"

    app = create_app(tmp_path / "store", processor=_IdleProcessor())
    with TestClient(app) as client:
        assert (
            client.post(
                "/api/v3/live/sessions",
                json={
                    "session_id": "paced-01",
                    "checkpoint": _checkpoint(),
                    "initial_events": [
                        _event(0, 0, "order_arrived"),
                        _event(1, 500_000, "picked", actor_id="P01"),
                    ],
                },
            ).status_code
            == 201
        )
        res = client.get("/api/v3/live/sessions/paced-01/stream?follow=false&pace_speed=100")
        assert res.status_code == 200
        frames = _parse_sse(res.text)
        assert [f["event"] for f in frames] == [
            "checkpoint",
            "coordinator_event",
            "coordinator_event",
        ]

"""Regression tests for audit Block C fixes (FIX-13 through FIX-17)."""

from __future__ import annotations

import json
import shutil
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from app.storage.ledger_db import LedgerDatabase


def test_fix13_concurrent_drain_delivers_each_event_exactly_once(tmp_path: Path) -> None:
    db = LedgerDatabase(tmp_path / "ledger.sqlite3")
    db.create_tenant("t1", "Concurrent DC")
    for idx in range(20):
        db.append_tenant_decision(
            "t1", action="confirmed", plan_id=f"p-{idx}", reason="race", author="op"
        )

    lock = threading.Lock()
    delivered_ids: list[str] = []

    def _publish(ev: dict[str, Any]) -> None:
        time.sleep(0.01)
        with lock:
            delivered_ids.append(str(ev["event_id"]))

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(db.drain_outbox, "t1", _publish, limit=20)
        f2 = pool.submit(db.drain_outbox, "t1", _publish, limit=20)
        r1 = f1.result()
        r2 = f2.result()

    assert r1["delivered"] + r2["delivered"] == 20
    assert r1["failed"] == 0 and r2["failed"] == 0
    assert len(delivered_ids) == 20
    assert len(set(delivered_ids)) == 20
    assert db.list_outbox("t1", status="pending") == []


def test_fix13_stale_in_flight_event_reclaimed_after_timeout(tmp_path: Path) -> None:
    db = LedgerDatabase(tmp_path / "ledger.sqlite3")
    db.create_tenant("t1", "Stale DC")
    db.append_tenant_decision("t1", action="confirmed", plan_id="p-stale", reason="r", author="op")

    old_ts = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()
    conn = sqlite3.connect(str(db.db_path))
    try:
        conn.execute(
            "UPDATE outbox_events SET status = 'in_flight', claimed_at = ?, claim_token = 'old'",
            (old_ts,),
        )
        conn.commit()
    finally:
        conn.close()

    delivered_ids: list[str] = []
    res = db.drain_outbox(
        "t1",
        lambda ev: delivered_ids.append(str(ev["event_id"])),
        limit=10,
        claim_timeout_s=10.0,
    )
    assert res == {"tenant_id": "t1", "delivered": 1, "failed": 0}
    assert len(delivered_ids) == 1
    assert db.list_outbox("t1", status="delivered")[0]["event_id"] == delivered_ids[0]


def test_fix14_copilot_reports_unknown_and_degraded_without_stores(tmp_path: Path) -> None:
    from app.v3.ai.copilot import ChatRequest, CopilotContext, run_chat
    from app.v3.ai.incident_rag import HybridIncidentIndex
    from app.v3.ai.ml_conformal import ModelRegistry
    from app.v3.ai.provider import AIClient, AISettings

    ctx = CopilotContext(
        ai_client=AIClient(AISettings(provider="cache_only"), cache_dir=tmp_path / "cache"),
        rag=HybridIncidentIndex(storage_path=tmp_path / "rag" / "incidents.jsonl"),
        model_registry=ModelRegistry(storage_dir=tmp_path / "models"),
        live_hub=None,
        control_store=None,
    )
    resp = run_chat(
        ctx,
        ChatRequest(
            message="What is emergency stop and live shift status?",
            tools=("get_emergency_stop", "get_live_snapshot"),
            include_rag=False,
        ),
    )
    facts_by_id = {f["fact_id"]: f["value"] for f in resp["measured_facts"]}
    assert facts_by_id["control:estop_active"] == "unknown"
    assert facts_by_id["live:session_count"] == "unknown"
    assert facts_by_id["live:total_events"] == "unknown"
    assert resp["degraded"] is True
    assert set(resp["degraded_sources"]) == {"control_store", "live_hub"}


def test_fix15_missing_frontend_fixtures_partial_and_strict_error(
    tmp_path: Path, contracts_dir: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from app.cli import main as cli_main
    from app.contracts.loader import ContractError
    from app.contracts.v3_schemas import validate_v3_contracts

    isolated_contracts = tmp_path / "isolated" / "contracts"
    shutil.copytree(contracts_dir, isolated_contracts)

    report = validate_v3_contracts(isolated_contracts)
    assert report["status"] == "passed_partial"
    assert report["skipped"] == ["frontend fixtures missing"]

    with pytest.raises(ContractError, match="frontend fixtures missing"):
        validate_v3_contracts(isolated_contracts, strict=True)

    assert cli_main(["validate-contracts", "--contracts-dir", str(isolated_contracts)]) == 0
    partial_out = json.loads(capsys.readouterr().out)
    assert partial_out["status"] == "passed_partial"
    assert partial_out["skipped"] == ["frontend fixtures missing"]

    assert (
        cli_main(["validate-contracts", "--contracts-dir", str(isolated_contracts), "--strict"])
        == 1
    )
    strict_out = json.loads(capsys.readouterr().out)
    assert strict_out["status"] == "failed"


def test_fix16_auth_from_env_rejects_missing_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.api.auth import ROLE_OPERATOR, AuthConfig

    monkeypatch.delenv("QOIMA_AUTH_SECRET", raising=False)
    monkeypatch.setenv(
        "QOIMA_AUTH_USERS_JSON",
        json.dumps([{"username": "op1", "role": ROLE_OPERATOR, "password": "op-password"}]),
    )
    with pytest.raises(ValueError, match="secret"):
        AuthConfig.from_env()


def test_fix17_non_ascii_bearer_token_returns_401(tmp_path: Path) -> None:
    from fastapi.testclient import TestClient

    from app.api import create_app
    from app.api.auth import ROLE_OPERATOR, AuthConfig, UserCredential, hash_password, verify_token

    cfg = AuthConfig(
        secret="fix17-non-ascii-token-secret-32-bytes-min!",
        users={"op1": UserCredential("op1", ROLE_OPERATOR, hash_password("op-pass"))},
    )
    assert verify_token(cfg, "тест.тест") is None

    client = TestClient(
        create_app(store_root=tmp_path / "store", auth=cfg), raise_server_exceptions=False
    )
    raw_header = "Bearer тест.тест".encode()
    resp = client.get("/api/v3/control/commands", headers=[(b"authorization", raw_header)])
    assert resp.status_code == 401

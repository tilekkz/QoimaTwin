"""Stage 12 tests: Concurrency bursts, idempotency, chaos tamper detection, & multi-AMR E-STOP."""

from __future__ import annotations

import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi.testclient import TestClient

from app.api import create_app
from app.storage.ledger_db import LedgerDatabase
from app.v3.control_commands import ControlCommandCreate, ControlCommandStore
from app.v3.integrations.wms_webhooks import sign_wms_payload


def test_concurrent_control_command_idempotency_and_hash_chain(tmp_path: Path) -> None:
    store = ControlCommandStore(tmp_path / "control")
    shared_payload = ControlCommandCreate(
        command_type="relocate_hu",
        hu_id="HU-SHARED",
        from_slot_id="A1",
        to_slot_id="B1",
        actor_id="P01",
    )

    def _submit_shared(_idx: int) -> str:
        cmd, _ = store.create_command(
            shared_payload,
            idempotency_key="burst-shared-key",
            actor="worker",
            actor_role="operator",
        )
        return str(cmd["command_id"])

    def _submit_unique(idx: int) -> str:
        cmd, replayed = store.create_command(
            ControlCommandCreate(
                command_type="move_to_free",
                hu_id=f"HU-U-{idx}",
                from_slot_id="S1",
                to_slot_id=f"F-{idx}",
                actor_id="P02",
            ),
            idempotency_key=f"uniq-{idx}",
            actor="worker",
            actor_role="operator",
        )
        assert replayed is False
        return str(cmd["command_id"])

    with ThreadPoolExecutor(max_workers=12) as pool:
        shared_ids = list(pool.map(_submit_shared, range(12)))
        unique_ids = list(pool.map(_submit_unique, range(12)))

    assert len(set(shared_ids)) == 1
    assert len(set(unique_ids)) == 12
    assert store.list_commands()["total"] == 13
    audit = store.get_audit()
    assert audit["total"] == 13 and len(audit["chain_head_sha256"]) == 64


def test_concurrent_ledger_db_outbox_and_multi_tenant_isolation(tmp_path: Path) -> None:
    db = LedgerDatabase(tmp_path / "ledger.sqlite3")
    db.create_tenant("wh-alpha", "Alpha DC")
    db.create_tenant("wh-beta", "Beta DC")

    def _write_decision(idx: int) -> str:
        row = db.append_tenant_decision(
            "wh-alpha",
            action="confirmed",
            plan_id=f"plan-{idx}",
            reason="concurrent_load",
            author="load-worker",
        )
        return str(row["decision_id"])

    with ThreadPoolExecutor(max_workers=10) as pool:
        dec_ids = list(pool.map(_write_decision, range(20)))
    assert len(set(dec_ids)) == 20

    db.set_tenant_emergency_stop("wh-alpha", active=True, reason="chaos_stop", actor="safety")
    assert db.get_tenant_emergency_stop("wh-alpha")["active"] is True
    assert db.get_tenant_emergency_stop("wh-beta")["active"] is False
    assert db.verify_immutability_triggers() is True

    drained = db.drain_outbox("wh-alpha", lambda _ev: None, limit=50)
    assert drained == {"tenant_id": "wh-alpha", "delivered": 21, "failed": 0}
    assert db.list_outbox("wh-alpha", status="pending") == []


def test_chaos_audit_tamper_flips_readiness_probe_to_503(tmp_path: Path) -> None:
    app = create_app(store_root=tmp_path / "store", auth=None)
    client = TestClient(app)

    created = client.post(
        "/api/v3/control/commands",
        json={
            "command_type": "dispatch_pick",
            "hu_id": "HU-CHAOS-1",
            "from_slot_id": "A1",
            "to_slot_id": "PK01",
            "actor_id": "P01",
        },
    )
    assert created.status_code == 201
    assert client.get("/health/ready").status_code == 200

    # Inject bit-flip tamper into persisted commands.jsonl audit log -> /health/ready fails closed!
    audit_file = tmp_path / "store" / "control" / "commands.jsonl"
    raw = audit_file.read_text(encoding="utf-8")
    audit_file.write_text(raw.replace("HU-CHAOS-1", "HU-TAMPERD"), encoding="utf-8")

    degraded_ready = client.get("/health/ready")
    assert degraded_ready.status_code == 503
    assert degraded_ready.json()["status"] == "not_ready"
    assert degraded_ready.json()["checks"]["control_audit"] is False


def test_concurrent_wms_webhook_burst_and_ai_cache_stability(tmp_path: Path) -> None:
    secret = "chaos-wms-secret"
    app = create_app(store_root=tmp_path / "store", wms_secret=secret, auth=None)
    client = TestClient(app)

    def _send_wms(idx: int) -> int:
        ev_id = f"burst-ev-{idx % 8}"
        body = json.dumps(
            {
                "event_id": ev_id,
                "session_id": "wms-burst",
                "event_type": "stock_moved",
                "tick": 10_000 + (idx % 8) * 1_000,
                "sku_id": "SKU-HOT-1",
            }
        ).encode("utf-8")
        ts = int(time.time()) - idx
        headers = {
            "X-WMS-Timestamp": str(ts),
            "X-WMS-Signature": sign_wms_payload(secret, ts, body),
        }
        return int(
            client.post(
                "/api/v3/integrations/wms/events", content=body, headers=headers
            ).status_code
        )

    def _ask_ai(idx: int) -> int:
        resp = client.post(
            "/api/v3/ai/explain",
            json={
                "facts": [{"fact_id": "m:queue", "value": idx % 3}],
                "question": "Summarize queue count.",
            },
        )
        assert resp.json()["ai_observations"]
        return int(resp.status_code)

    with ThreadPoolExecutor(max_workers=8) as pool:
        wms_codes = list(pool.map(_send_wms, range(16)))
        ai_codes = list(pool.map(_ask_ai, range(8)))

    assert all(c == 200 for c in wms_codes)
    assert all(c == 200 for c in ai_codes)
    assert client.get("/api/v3/integrations/wms/events").json()["total"] == 8


def test_concurrent_vda5050_multi_amr_dispatch_and_global_estop(tmp_path: Path) -> None:
    client = TestClient(create_app(store_root=tmp_path / "store", auth=None))
    serials = ("AMR-A", "AMR-B", "AMR-C")
    cmd_ids: dict[str, str] = {}

    for s in serials:
        assert (
            client.post("/api/v3/integrations/fleet/robots", json={"serial_number": s}).status_code
            == 201
        )
        cmd = client.post(
            "/api/v3/control/commands",
            json={
                "command_type": "relocate_hu",
                "hu_id": f"HU-{s}",
                "from_slot_id": "DOCK-IN",
                "to_slot_id": f"RACK-{s}",
                "actor_id": s,
            },
        ).json()["command"]
        cmd_id = str(cmd["command_id"])
        cmd_ids[s] = cmd_id
        client.post(f"/api/v3/control/commands/{cmd_id}/confirm", json={})
        assert (
            client.post(
                "/api/v3/integrations/fleet/dispatch",
                json={"command_id": cmd_id, "serial_number": s},
            ).status_code
            == 200
        )

    # Complete AMR-A first, then trip fleet E-STOP while AMR-B & AMR-C are still dispatched!
    client.post("/api/v3/integrations/fleet/robots/AMR-A/step", json={"steps": 2})
    assert (
        client.get(f"/api/v3/control/commands/{cmd_ids['AMR-A']}").json()["status"] == "completed"
    )

    estop = client.post(
        "/api/v3/integrations/fleet/emergency-stop", json={"reason": "multi_amr_chaos"}
    )
    assert estop.status_code == 200
    assert len(estop.json()["halted_robots"]) == 3
    assert client.get(f"/api/v3/control/commands/{cmd_ids['AMR-B']}").json()["status"] == "aborted"
    assert client.get(f"/api/v3/control/commands/{cmd_ids['AMR-C']}").json()["status"] == "aborted"

    robots = client.get("/api/v3/integrations/fleet/robots").json()["robots"]
    assert all(r["state"]["paused"] is True and r["state"]["driving"] is False for r in robots)
    assert all(r["state"]["orderId"] == "" for r in robots)

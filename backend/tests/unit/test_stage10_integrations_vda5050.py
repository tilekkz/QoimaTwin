"""Stage 10 tests: HMAC WMS webhooks -> Live SSE, VDA 5050 fleet adapter, & AMR emulator."""

from __future__ import annotations

import json
import time
from pathlib import Path

from fastapi.testclient import TestClient

from app.api import create_app
from app.v3.integrations.wms_webhooks import sign_wms_payload


def test_wms_signed_webhooks_dedup_and_live_sse(tmp_path: Path) -> None:
    secret = "wms-shared-secret"
    app = create_app(store_root=tmp_path / "store", wms_secret=secret, auth=None)
    client = TestClient(app)

    payload = {
        "event_id": "wms-ev-001",
        "session_id": "wms-floor-1",
        "event_type": "pick_completed",
        "tick": 250_000,
        "sku_id": "SKU-HOT-1",
        "slot_id": "C-FAST-01",
        "actor_id": "P01",
        "quantity": 12.0,
    }
    raw = json.dumps(payload).encode("utf-8")

    # Unsigned or tampered webhook is rejected with 401.
    assert client.post("/api/v3/integrations/wms/events", content=raw).status_code == 401
    bad_headers = {"X-WMS-Timestamp": str(int(time.time())), "X-WMS-Signature": "sha256=deadbeef"}
    assert (
        client.post("/api/v3/integrations/wms/events", content=raw, headers=bad_headers).status_code
        == 401
    )

    # Valid signature ingests once and replays idempotently.
    ts = int(time.time())
    headers = {"X-WMS-Timestamp": str(ts), "X-WMS-Signature": sign_wms_payload(secret, ts, raw)}
    first = client.post("/api/v3/integrations/wms/events", content=raw, headers=headers)
    assert first.status_code == 200
    assert first.json()["idempotent_replay"] is False
    assert first.json()["record"]["seq"] == 0

    retry_ts = ts + 1
    retry_headers = {
        "X-WMS-Timestamp": str(retry_ts),
        "X-WMS-Signature": sign_wms_payload(secret, retry_ts, raw),
    }
    replay = client.post("/api/v3/integrations/wms/events", content=raw, headers=retry_headers)
    assert replay.status_code == 200
    assert replay.json()["idempotent_replay"] is True

    # Event is live inside LiveShiftHub & SSE endpoint.
    sse = client.get("/api/v3/live/sessions/wms-floor-1/stream?from_seq=0&follow=false")
    assert sse.status_code == 200
    assert "wms:pick_completed" in sse.text
    assert client.get("/api/v3/integrations/wms/events").json()["total"] == 1


def test_vda5050_dispatch_emulator_completion_and_emergency_stop(tmp_path: Path) -> None:
    app = create_app(store_root=tmp_path / "store", auth=None)
    client = TestClient(app)

    # Register AMR robot -> creates in-process emulator & publishes initial HOME state.
    reg = client.post(
        "/api/v3/integrations/fleet/robots",
        json={"manufacturer": "QoimaRobotics", "serial_number": "AMR-01", "initial_node": "DOCK-1"},
    )
    assert reg.status_code == 201

    # Unconfirmed N-6 command cannot be dispatched over VDA 5050.
    created = client.post(
        "/api/v3/control/commands",
        json={
            "command_type": "relocate_hu",
            "hu_id": "HU-42",
            "from_slot_id": "AISLE-01",
            "to_slot_id": "FAST-02",
            "actor_id": "AMR-01",
        },
    )
    assert created.status_code == 201
    cmd_id = created.json()["command"]["command_id"]
    assert (
        client.post(
            "/api/v3/integrations/fleet/dispatch",
            json={"command_id": cmd_id, "serial_number": "AMR-01"},
        ).status_code
        == 409
    )

    # Confirm -> dispatch VDA 5050 order -> step emulator twice -> auto-completes N-6 command.
    assert client.post(f"/api/v3/control/commands/{cmd_id}/confirm", json={}).status_code == 200
    disp = client.post(
        "/api/v3/integrations/fleet/dispatch",
        json={"command_id": cmd_id, "serial_number": "AMR-01"},
    )
    assert disp.status_code == 200
    assert len(disp.json()["vda5050_order"]["nodes"]) == 2
    assert client.get(f"/api/v3/control/commands/{cmd_id}").json()["status"] == "dispatched"

    step1 = client.post("/api/v3/integrations/fleet/robots/AMR-01/step", json={"steps": 1}).json()
    assert step1["state"]["lastNodeId"] == "AISLE-01"
    assert step1["state"]["driving"] is True

    step2 = client.post("/api/v3/integrations/fleet/robots/AMR-01/step", json={"steps": 1}).json()
    assert step2["state"]["lastNodeId"] == "FAST-02"
    assert step2["state"]["orderCompleted"] is True
    assert client.get(f"/api/v3/control/commands/{cmd_id}").json()["status"] == "completed"

    # Fleet E-STOP sets N-6 E-STOP AND sends standard VDA 5050 startPause + cancelOrder.
    estop = client.post(
        "/api/v3/integrations/fleet/emergency-stop",
        json={"reason": "operator_aisle_incursion"},
    )
    assert estop.status_code == 200
    assert "QoimaRobotics/AMR-01" in estop.json()["halted_robots"]
    robots = client.get("/api/v3/integrations/fleet/robots").json()["robots"]
    assert robots[0]["state"]["paused"] is True
    assert robots[0]["state"]["driving"] is False
    assert robots[0]["state"]["orderId"] == ""
    assert client.get("/api/v3/control/emergency-stop").json()["active"] is True

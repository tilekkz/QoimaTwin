# ADR 0110 — External WMS Signed Webhooks & VDA 5050 v2/v3 AMR Fleet Integration

- **Status:** Accepted
- **Date:** 2026-12-18
- **Stage:** 10 (WMS Live Ingestion & Robotics Fleet Protocol)

## Context
Connecting QoimaTwin V3 to real warehouse floors requires (1) tamper-evident real-time WMS event ingestion flowing directly into the live SSE shift twin (`LiveShiftHub`) and (2) an industry-standard robotics orchestration protocol (VDA 5050 v2.1/v3.0) synchronized with N-6 command safety and physical Emergency Stop.

## Decision
1. **External WMS HMAC-SHA256 Webhooks (`app/v3/integrations/wms_webhooks.py`)**:
   - Validates `X-WMS-Timestamp` replay window (`+-300s`) and constant-time `X-WMS-Signature` (`sha256=<hmac>`).
   - Deduplicates by `event_id` in append-only JSONL storage and forwards monotonic events into `LiveShiftHub` (`source_kind="wms"`), making live WMS events immediately streamable via `/api/v3/live/sessions/{session_id}/stream`.
2. **VDA 5050 Fleet Adapter & In-Process AMR Emulator (`vda5050.py`, `amr_emulator.py`)**:
   - Translates confirmed N-6 `ControlCommandStore` relocation commands into typed `Vda5050Order` messages (`uagv/v2/<mfr>/<serial>/order`).
   - Streams `Vda5050State` updates back to `LiveShiftHub` (`amr-fleet`) and auto-completes N-6 commands upon robot `order_completed=True`.
   - Synchronizes `/api/v3/integrations/fleet/emergency-stop` with N-6 E-STOP + `Vda5050InstantAction(emergencyStop, cancelOrder)` across all registered robots, halting `EmulatedAmrRobot` immediately (`e_stop="MANUAL"`).

"""HMAC-SHA256 signed external WMS webhook ingestor forwarding to LiveShiftHub SSE."""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from pydantic import Field

from app.contracts.base import FrozenModel, NonEmptyStr
from app.errors import AppError
from app.storage.canonical_json import canonical_bytes, parse_json
from app.v3.live_stream import LiveShiftHub

logger = logging.getLogger(__name__)

WmsEventType = Literal[
    "receipt_arrived",
    "pick_completed",
    "stock_moved",
    "order_released",
    "slot_blocked",
]


class WmsSignatureError(AppError):
    code = "invalid_webhook_signature"
    http_status = 401


class WmsWebhookPayload(FrozenModel):
    """Canonical external WMS event payload authenticated via HMAC-SHA256."""

    event_id: NonEmptyStr
    session_id: NonEmptyStr = "wms-live"
    event_type: WmsEventType
    tick: int = Field(ge=0)
    sku_id: str | None = None
    hu_id: str | None = None
    slot_id: str | None = None
    actor_id: str | None = None
    quantity: float | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


def sign_wms_payload(secret: str, timestamp: int, raw_body: bytes) -> str:
    """Compute canonical `sha256=<hex>` signature over `<timestamp>.<raw_body>`."""
    msg = f"{timestamp}.".encode("ascii") + raw_body
    digest = hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def verify_wms_signature(
    secret: str,
    timestamp_header: str | None,
    signature_header: str | None,
    raw_body: bytes,
    *,
    max_skew_s: int = 300,
    now: int | None = None,
    allow_unsigned: bool | None = None,
) -> tuple[int, str] | None:
    """Verify webhook HMAC-SHA256 signature and timestamp replay window."""
    normalized_secret = secret.strip()
    if normalized_secret == "":
        dev_unsigned = (
            allow_unsigned
            if allow_unsigned is not None
            else os.environ.get("QOIMA_WMS_ALLOW_UNSIGNED", "").lower() in {"1", "true", "yes"}
        )
        if dev_unsigned:
            logger.warning(
                "SECURITY WARNING: QOIMA_WMS_ALLOW_UNSIGNED=1 — accepting unsigned WMS webhook"
            )
            return None
        raise WmsSignatureError("WMS webhook secret is not configured")
    if not timestamp_header or not signature_header:
        raise WmsSignatureError("Missing X-WMS-Timestamp or X-WMS-Signature header")
    try:
        ts = int(timestamp_header.strip())
    except ValueError as exc:
        raise WmsSignatureError("Invalid X-WMS-Timestamp header") from exc
    current = int(time.time()) if now is None else now
    if abs(current - ts) > max_skew_s:
        raise WmsSignatureError("WMS webhook timestamp outside allowed replay window")
    expected = sign_wms_payload(normalized_secret, ts, raw_body)
    normalized_sig = signature_header.strip().lower()
    if not hmac.compare_digest(normalized_sig, expected.lower()):
        raise WmsSignatureError("WMS webhook HMAC-SHA256 signature mismatch")
    return ts, normalized_sig


class WmsWebhookIngestor:
    """Deduplicating JSONL-backed WMS webhook receiver pushing frames to LiveShiftHub."""

    def __init__(
        self,
        storage_path: Path,
        live_hub: LiveShiftHub | None = None,
        *,
        secret: str = "",
    ) -> None:
        self.path = storage_path
        self.live_hub = live_hub
        self.secret = secret
        self._lock = threading.Lock()
        self._seen: dict[str, dict[str, Any]] = {}
        self._seen_signatures: dict[tuple[int, str], int] = {}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._load_existing()

    def verify_and_record_request(
        self,
        timestamp_header: str | None,
        signature_header: str | None,
        raw_body: bytes,
        *,
        max_skew_s: int = 300,
        now: int | None = None,
    ) -> None:
        verified = verify_wms_signature(
            self.secret,
            timestamp_header,
            signature_header,
            raw_body,
            max_skew_s=max_skew_s,
            now=now,
        )
        if verified is None:
            return
        ts, sig = verified
        current = int(time.time()) if now is None else now
        with self._lock:
            expired = [
                k
                for k, seen_ts in self._seen_signatures.items()
                if abs(current - seen_ts) > max_skew_s
            ]
            for k in expired:
                self._seen_signatures.pop(k, None)
            if (ts, sig) in self._seen_signatures:
                raise WmsSignatureError("WMS webhook signature replay detected")
            self._seen_signatures[(ts, sig)] = ts

    def _load_existing(self) -> None:
        if not self.path.exists():
            return
        for line in self.path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            row = parse_json(line.encode("utf-8"))
            if isinstance(row, dict) and isinstance(row.get("event_id"), str):
                self._seen[row["event_id"]] = row

    def ingest(self, payload: WmsWebhookPayload) -> dict[str, Any]:
        """Store unique WMS event, forward into LiveShiftHub SSE, or replay idempotently."""
        with self._lock:
            existing = self._seen.get(payload.event_id)
            if existing is not None:
                return {"idempotent_replay": True, "record": dict(existing)}
            live_meta: dict[str, Any] = {"seq": None, "tick": payload.tick}
            if self.live_hub is not None:
                live_meta = self.live_hub.append_external_event(
                    payload.session_id,
                    source_kind="wms",
                    kind=f"wms:{payload.event_type}",
                    tick=payload.tick,
                    actor_id=payload.actor_id or "WMS",
                    order_id=payload.hu_id or payload.sku_id,
                    operation={
                        "slot_id": payload.slot_id,
                        "sku_id": payload.sku_id,
                        "quantity": payload.quantity,
                        "metadata": payload.metadata,
                    },
                )
            record = {
                "event_id": payload.event_id,
                "session_id": payload.session_id,
                "event_type": payload.event_type,
                "tick": live_meta["tick"],
                "seq": live_meta["seq"],
                "sku_id": payload.sku_id,
                "hu_id": payload.hu_id,
                "slot_id": payload.slot_id,
                "actor_id": payload.actor_id,
                "quantity": payload.quantity,
                "received_at": datetime.now(UTC).isoformat(),
            }
            self._seen[payload.event_id] = record
            with self.path.open("ab") as handle:
                handle.write(canonical_bytes(record) + b"\n")
        return {"idempotent_replay": False, "record": dict(record)}

    def list_events(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._seen.values())


__all__ = [
    "WmsEventType",
    "WmsSignatureError",
    "WmsWebhookIngestor",
    "WmsWebhookPayload",
    "sign_wms_payload",
    "verify_wms_signature",
]

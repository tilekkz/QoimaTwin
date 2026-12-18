"""P0-1 fresh-run verifier: validate a generated V3 coordinator run and live warehouse API."""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from hashlib import sha256
from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient

_BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(_BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(_BACKEND_ROOT))

from app.contracts.loader import ContractError  # noqa: E402
from app.contracts.v3_schemas import load_v3_registry, validate_v3_payload_with_schema  # noqa: E402
from app.settings import default_contracts_dir  # noqa: E402
from app.storage.canonical_json import parse_json  # noqa: E402
from app.warehouse_builder.api import attach_warehouse_routes  # noqa: E402


def _resolve_run_dir(run_dir: Path) -> Path:
    if (run_dir / "manifest.json").is_file():
        return run_dir
    nested = run_dir / "run"
    if (nested / "manifest.json").is_file():
        return nested
    raise ContractError(f"manifest.json not found in {run_dir} or {nested}")


def _check_member_bytes(path: Path, expected_bytes: int, expected_sha: str, label: str) -> bytes:
    if not path.is_file():
        raise ContractError(f"{label}: missing file at {path}")
    raw = path.read_bytes()
    if len(raw) != expected_bytes:
        raise ContractError(f"{label}: byte length {len(raw)} != expected {expected_bytes}")
    actual_sha = sha256(raw).hexdigest()
    if actual_sha != expected_sha:
        raise ContractError(f"{label}: SHA-256 {actual_sha} != expected {expected_sha}")
    return raw


def verify_run_and_warehouse(run_dir: Path, contracts_dir: Path) -> dict[str, Any]:
    """Validate fresh coordinator run bundle and live warehouse HTTP responses against schemas."""
    registry = load_v3_registry(contracts_dir)
    coord_schema: dict[str, Any] = registry["coordinator-run"]["schema"]
    wh_schema: dict[str, Any] = registry["warehouse"]["schema"]

    resolved = _resolve_run_dir(run_dir)
    manifest = parse_json((resolved / "manifest.json").read_bytes())
    validate_v3_payload_with_schema(coord_schema, "transport_manifest", manifest, "manifest.json")

    event_count = 0
    for chunk in manifest["event_chunks"]:
        raw = _check_member_bytes(
            resolved / chunk["path"], chunk["bytes"], chunk["sha256"], chunk["path"]
        )
        events = parse_json(raw)
        if not isinstance(events, list):
            raise ContractError(f"{chunk['path']}: expected JSON array of events")
        for idx, event in enumerate(events):
            validate_v3_payload_with_schema(
                coord_schema, "event_record", event, f"{chunk['path']}[{idx}]"
            )
            event_count += 1

    snapshots = manifest["snapshot_chunks"]
    indices = sorted({0, len(snapshots) - 1})
    for idx in indices:
        snap_desc = snapshots[idx]
        raw = _check_member_bytes(
            resolved / snap_desc["path"],
            snap_desc["bytes"],
            snap_desc["sha256"],
            snap_desc["path"],
        )
        snapshot_payload = parse_json(raw)
        validate_v3_payload_with_schema(
            coord_schema, "checkpoint_payload", snapshot_payload, snap_desc["path"]
        )

    with tempfile.TemporaryDirectory() as tmp:
        app = FastAPI()
        attach_warehouse_routes(app, Path(tmp) / "warehouses")
        client = TestClient(app)
        created = client.post(
            "/api/v3/warehouses",
            json={"warehouse_id": "ci-wh", "name": "CI Warehouse", "template": "qoima-144x72"},
        )
        if created.status_code != 201:
            raise ContractError(f"POST /api/v3/warehouses failed: {created.status_code}")
        validate_v3_payload_with_schema(
            wh_schema,
            "detail_response",
            client.get("/api/v3/warehouses/ci-wh").json(),
            "GET /api/v3/warehouses/ci-wh",
        )
        validate_v3_payload_with_schema(
            wh_schema,
            "compiled_response",
            client.get("/api/v3/warehouses/ci-wh/compiled").json(),
            "GET /api/v3/warehouses/ci-wh/compiled",
        )

    return {
        "status": "passed",
        "run_dir": str(resolved),
        "run_id": manifest["run_id"],
        "event_chunks": len(manifest["event_chunks"]),
        "events_validated": event_count,
        "snapshot_chunks": len(snapshots),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify generated V3 run against contract schemas")
    parser.add_argument("--run-dir", type=Path, required=True)
    parser.add_argument("--contracts-dir", type=Path, default=default_contracts_dir())
    args = parser.parse_args(argv)
    try:
        report = verify_run_and_warehouse(args.run_dir, args.contracts_dir.resolve())
    except Exception as exc:
        print(json.dumps({"status": "failed", "error": str(exc)}, ensure_ascii=False, indent=2))
        return 1
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

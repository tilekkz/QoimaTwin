"""P1-6: export a stored V3 coordinator run as a test fixture plus the backend's own KPI timeline.

Run from backend/ with its venv, while the API serves the same store:
  PYTHONPATH=. .venv/Scripts/python.exe ../frontend/tools/export-run-parity-v3.py --store <store-root> --run <run_id>

Writes frontend/tests/fixtures/coordinator-run/:
  api/...            the exact HTTP responses the twin page reads (manifest, status, event chunks);
                     checkpoint.json keeps only the fields coordinatorRun.ts reads (worker/cart start nodes)
  backend-kpis.json  backend settled-state KPIs after every distinct event tick

The KPIs come from the backend's settled-state reducer (the same Journal + snapshot that
GET /replay uses), applied once over the whole journal and checked against every stored
capture. They do not come from the frontend timeline. Definitions (from CoordinatorSnapshot):
  orders_arrived  orders whose status is not "unreleased"
  picked          unit_progress rows with picked_tick set
  packed          packing rows with packed_tick set
  on_belt         belt.arrived - belt.completed
  shipped         orders with shipped_tick set
  workers_busy    workers with a current operation
"""

import argparse
import asyncio
import json
import urllib.request
from collections import defaultdict
from hashlib import sha256
from pathlib import Path

from app.storage.artifacts import ArtifactStore
from app.storage.canonical_json import canonical_bytes, parse_json
from app.v3.api_coordinator_readers import _request_context
from app.v3.api_coordinator_registry import CoordinatorRegistry
from app.v3.conveyor_source import load_conveyor_source
from app.v3.coordinator_engine import CoordinatorEngine
from app.v3.coordinator_native_decode import encode
from app.v3.coordinator_profile import compile_coordinator_profile
from app.v3.coordinator_run import build_coordinator_run
from app.v3.coordinator_run_schema import PUBLICATION_VERSION, TRANSPORT_VERSION
from app.v3.coordinator_run_validation import Journal
from app.v3.coordinator_seek_state import snapshot
from app.v3.coordinator_transport_schema import EVENT_CHUNK_TICKS
from app.v3.flow_profile_sources import _pinned_reference
from app.v3.inputs import load_v3_bundle
from app.v3.settings import default_inputs

OUT = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "coordinator-run"


def kpis(s: dict) -> dict:
    return {
        "orders_arrived": sum(o["status"] != "unreleased" for o in s["orders"]),
        "picked": sum(u["picked_tick"] is not None for u in s["unit_progress"]),
        "packed": sum(p["packed_tick"] is not None for p in s["packing"]),
        "on_belt": s["belt"]["arrived"] - s["belt"]["completed"],
        "shipped": sum(o["shipped_tick"] is not None for o in s["orders"]),
        "workers_busy": sum(w["operation"] is not None for w in s["workers"]),
    }


def _timeline_from_outcome(inputs, outcome) -> list:
    _, source, _ = _pinned_reference()
    journal = Journal(inputs.profile, source, outcome, inputs.horizon_tick)
    captures = {s.tick: s for s in (*outcome.checkpoints, outcome.at_horizon, outcome.at_end)}
    events, cursor, rows = outcome.events, 0, []
    for boundary in sorted({0, *captures, *(e.tick for e in events)}):
        if boundary > outcome.at_end.tick:
            break
        while cursor < len(events) and events[cursor].tick <= boundary:
            journal.apply(events[cursor])
            cursor += 1
        if boundary in captures:
            journal.check(captures[boundary])
        state = snapshot(journal, boundary, cursor - 1)
        journal.check(state)
        row = kpis(json.loads(json.dumps(encode(state))))
        if not rows or rows[-1][1] != row:
            rows.append([boundary, row])
    return rows


def backend_timeline(store_root: str, run_id: str) -> list:
    store = ArtifactStore(Path(store_root))
    frozen = asyncio.run(CoordinatorRegistry(store, default_inputs()).get())
    context = _request_context(store, run_id, frozen)
    return _timeline_from_outcome(context.inputs, context.outcome)


def fetch(url: str):
    with urllib.request.urlopen(url, timeout=600) as r:
        return json.loads(r.read())


def _write_json(p: Path, v) -> None:
    p.write_text(json.dumps(v, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8", newline="\n")


def export_from_profile(profile_path: Path, out_dir: Path) -> None:
    document = parse_json(profile_path.read_bytes())
    bundle = load_v3_bundle(default_inputs())
    conveyor = load_conveyor_source(bundle)
    compiled = compile_coordinator_profile(bundle, conveyor, document)
    outcome = CoordinatorEngine(compiled.profile, conveyor).run(compiled.horizon_tick, compiled.end_tick)
    run = build_coordinator_run(compiled, outcome)
    projected = run["outcome"]

    api = out_dir / "api"
    (api / "files").mkdir(parents=True, exist_ok=True)

    # Chunk events identically to coordinator_transport._events
    groups: dict[int, list] = defaultdict(list)
    for ev in projected["events"]:
        groups[ev["tick"] // EVENT_CHUNK_TICKS].append(ev)
    event_chunks = []
    for idx, chunk_rows in sorted(groups.items()):
        raw = canonical_bytes(chunk_rows)
        digest = sha256(raw).hexdigest()
        event_chunks.append({
            "path": f"events/{idx:08d}.json",
            "bytes": len(raw),
            "sha256": digest,
            "start_tick": idx * EVENT_CHUNK_TICKS,
            "end_tick": (idx + 1) * EVENT_CHUNK_TICKS,
            "first_seq": chunk_rows[0]["seq"],
            "last_seq": chunk_rows[-1]["seq"],
        })
        (api / "files" / f"{digest}.json").write_bytes(raw + b"\n")

    # Build snapshot descriptors matching coordinator_transport._snapshots
    points: dict[int, tuple[dict, list[str]]] = {}
    for role in ("checkpoint", "at_horizon", "at_end"):
        values = projected["checkpoints"] if role == "checkpoint" else [projected[role]]
        for point in values:
            tick = point["tick"]
            if tick not in points:
                points[tick] = (point, [])
            points[tick][1].append(role)
    snapshot_chunks = []
    for tick, (point, roles) in sorted(points.items()):
        raw = canonical_bytes(point)
        snapshot_chunks.append({
            "path": f"snapshots/{tick:016d}.json",
            "bytes": len(raw),
            "sha256": sha256(raw).hexdigest(),
            "tick": tick,
            "last_seq": point["last_seq"],
            "roles": roles,
        })

    run_id = run["run_id"]
    manifest = {
        "run_id": run_id,
        "transport": {
            "transport_version": TRANSPORT_VERSION,
            "schema_version": PUBLICATION_VERSION,
            "engine_version": run["engine_version"],
            "run_id": run_id,
            "input_hash": run["input_hash"],
            "registry_common_hash": run["registry_common_hash"],
            "event_chunks": event_chunks,
            "snapshot_chunks": snapshot_chunks,
        },
    }
    status = {
        "status": run["status"],
        "run_id": run_id,
        "native_run_id": run_id,
        "input_hash": run["input_hash"],
        "registry_common_hash": run["registry_common_hash"],
        "business_complete_tick": projected["business_complete_tick"],
        "resource_drained_tick": projected["resource_drained_tick"],
        "observation_end_tick": projected["observation_end_tick"],
        "staffing_status": projected["staffing_status"],
        "constraint_violations": projected["constraint_violations"],
        "metrics": run["metrics"],
        "operational_admission": False,
        "capabilities": {
            "captured_checkpoints": True,
            "observed_events": True,
            "arbitrary_seek": False,
            "interpolation": False,
            "full_v3": False,
            "frontend_adapter": False,
            "human_contact_proof": False,
        },
        "manifest": f"/api/v3/coordinator-runs/{run_id}/manifest",
    }
    first_point = sorted(points.items())[0][1][0]
    checkpoint_out = {
        "checkpoint": {
            "tick": first_point["tick"],
            "workers": [{"actor_id": w["actor_id"], "node": w["node"]} for w in first_point["workers"]],
            "carts": [{"cart_id": c["cart_id"], "node": c["node"]} for c in first_point["carts"]],
        }
    }
    _write_json(api / "manifest.json", manifest)
    _write_json(api / "status.json", status)
    _write_json(api / "checkpoint.json", checkpoint_out)

    rows = _timeline_from_outcome(compiled, outcome)
    _write_json(out_dir / "backend-kpis.json", {
        "run_id": run_id,
        "observation_end_tick": status["observation_end_tick"],
        "source": "backend settled-state reducer (Journal + snapshot, as GET /replay), checked against stored captures",
        "change_points": rows,
    })
    print(f"Exported {run_id} to {out_dir} ({len(rows)} KPI change points)")


def main() -> None:
    a = argparse.ArgumentParser()
    a.add_argument("--store")
    a.add_argument("--run")
    a.add_argument("--profile", type=Path, help="run CoordinatorEngine directly on a V3 coordinator profile JSON")
    a.add_argument("--out", type=Path, default=OUT, help="output fixture directory (default: tests/fixtures/coordinator-run)")
    a.add_argument("--api", default="http://127.0.0.1:8000/api/v3/coordinator-runs")
    a.add_argument("--skip-http", action="store_true", help="only recompute backend-kpis.json")
    args = a.parse_args()

    if args.profile is not None:
        export_from_profile(args.profile, args.out)
        return

    if not args.store or not args.run:
        a.error("either --profile or both --store and --run are required")

    out_dir = args.out
    root, api = f"{args.api}/{args.run}", out_dir / "api"
    (api / "files").mkdir(parents=True, exist_ok=True)

    if not args.skip_http:
        manifest, status = fetch(root + "/manifest"), fetch(root)
        _write_json(api / "manifest.json", manifest)
        _write_json(api / "status.json", status)
        for chunk in manifest["transport"]["event_chunks"]:
            _write_json(api / "files" / f"{chunk['sha256']}.json", fetch(f"{root}/files/{chunk['sha256']}"))
        first = manifest["transport"]["snapshot_chunks"][0]["tick"]
        point = fetch(f"{root}/checkpoint?tick={first}")["checkpoint"]
        _write_json(api / "checkpoint.json", {"checkpoint": {
            "tick": point["tick"],
            "workers": [{"actor_id": w["actor_id"], "node": w["node"]} for w in point["workers"]],
            "carts": [{"cart_id": c["cart_id"], "node": c["node"]} for c in point["carts"]],
        }})
    status = json.loads((api / "status.json").read_text(encoding="utf-8"))
    rows = backend_timeline(args.store, args.run)
    _write_json(out_dir / "backend-kpis.json", {
        "run_id": args.run,
        "observation_end_tick": status["observation_end_tick"],
        "source": "backend settled-state reducer (Journal + snapshot, as GET /replay), checked against stored captures",
        "change_points": rows,
    })
    print(len(rows), "KPI change points")


if __name__ == "__main__":
    main()

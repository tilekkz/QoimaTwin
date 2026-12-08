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
from pathlib import Path

from app.storage.artifacts import ArtifactStore
from app.v3.api_coordinator_readers import _request_context
from app.v3.api_coordinator_registry import CoordinatorRegistry
from app.v3.coordinator_native_decode import encode
from app.v3.coordinator_run_validation import Journal
from app.v3.coordinator_seek_state import snapshot
from app.v3.flow_profile_sources import _pinned_reference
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


def backend_timeline(store_root: str, run_id: str) -> list:
    store = ArtifactStore(Path(store_root))
    frozen = asyncio.run(CoordinatorRegistry(store, default_inputs()).get())
    context = _request_context(store, run_id, frozen)
    inputs, outcome = context.inputs, context.outcome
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


def fetch(url: str):
    with urllib.request.urlopen(url, timeout=600) as r:
        return json.loads(r.read())


def main() -> None:
    a = argparse.ArgumentParser()
    a.add_argument("--store", required=True)
    a.add_argument("--run", required=True)
    a.add_argument("--api", default="http://127.0.0.1:8000/api/v3/coordinator-runs")
    a.add_argument("--skip-http", action="store_true", help="only recompute backend-kpis.json")
    args = a.parse_args()
    root, api = f"{args.api}/{args.run}", OUT / "api"
    (api / "files").mkdir(parents=True, exist_ok=True)

    def write(p: Path, v) -> None:
        p.write_text(json.dumps(v, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")

    if not args.skip_http:
        manifest, status = fetch(root + "/manifest"), fetch(root)
        write(api / "manifest.json", manifest)
        write(api / "status.json", status)
        for chunk in manifest["transport"]["event_chunks"]:
            write(api / "files" / f"{chunk['sha256']}.json", fetch(f"{root}/files/{chunk['sha256']}"))
        first = manifest["transport"]["snapshot_chunks"][0]["tick"]
        point = fetch(f"{root}/checkpoint?tick={first}")["checkpoint"]
        write(api / "checkpoint.json", {"checkpoint": {
            "tick": point["tick"],
            "workers": [{"actor_id": w["actor_id"], "node": w["node"]} for w in point["workers"]],
            "carts": [{"cart_id": c["cart_id"], "node": c["node"]} for c in point["carts"]],
        }})
    status = json.loads((api / "status.json").read_text(encoding="utf-8"))
    rows = backend_timeline(args.store, args.run)
    write(OUT / "backend-kpis.json", {
        "run_id": args.run,
        "observation_end_tick": status["observation_end_tick"],
        "source": "backend settled-state reducer (Journal + snapshot, as GET /replay), checked against stored captures",
        "change_points": rows,
    })
    print(len(rows), "KPI change points")


if __name__ == "__main__":
    main()

"""Bit-exact Golden SHA-256 & performance oracle across all V3 simulation engines."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path
from typing import Any

_BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(_BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(_BACKEND_ROOT))

from app.v3.coordinator_engine import CoordinatorEngine  # noqa: E402
from app.v3.engine_composition import mro_depth  # noqa: E402
from app.v3.light_flow_engine import LightFlowEngine  # noqa: E402
from app.v3.pallet_cycle_proof import certified_geometry  # noqa: E402
from app.v3.pallet_shared_engine import PalletSharedEngine  # noqa: E402
from app.v3.receipt_flow_engine import ReceiptFlowEngine  # noqa: E402
from app.v3.relocation_engine import RelocationEngine  # noqa: E402
from app.v3.whole_flow_engine import WholeFlowEngine  # noqa: E402
from tests.v3.test_belt_runtime import source_catalog  # noqa: E402
from tests.v3.test_coordinator_fixtures import staffing_profile  # noqa: E402
from tests.v3.test_coordinator_multi_fixtures import multi_profile  # noqa: E402
from tests.v3.test_light_flow_fixtures import hand_profile  # noqa: E402
from tests.v3.test_pallet_cycle_clock import SOURCE as PALLET_SOURCE  # noqa: E402
from tests.v3.test_pallet_shared_fixtures import shared_profile  # noqa: E402
from tests.v3.test_receipt_flow_fixtures import (  # noqa: E402
    SECOND,
    receipt_conveyor,
    receipt_hand_profile,
)
from tests.v3.test_relocation_runtime_fixtures import relocation_hand  # noqa: E402
from tests.v3.test_whole_flow_fixtures import whole_hand_profile  # noqa: E402


def _digest_run(engine: Any, horizon_tick: int, end_tick: int) -> dict[str, Any]:
    t0 = time.perf_counter()
    outcome = engine.run(horizon_tick, end_tick)
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 3)

    payload = repr(
        (
            outcome.status,
            outcome.events,
            outcome.at_horizon,
            outcome.at_end,
            outcome.checkpoints,
            engine.ledger.balance(),
            engine.ledger.snapshot().locations,
        )
    )
    sha = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    return {
        "engine_class": type(engine).__name__,
        "mro_depth": mro_depth(type(engine)),
        "status": outcome.status,
        "event_count": len(outcome.events),
        "at_end_tick": outcome.at_end.tick,
        "digest_sha256": sha,
        "elapsed_ms": elapsed_ms,
    }


def capture_golden_manifest() -> dict[str, Any]:
    """Run all 6 V3 engines on canonical fixtures and compute deterministic SHA-256 digests."""
    proven = certified_geometry(PALLET_SOURCE)
    cases: list[tuple[str, Any, int, int]] = [
        (
            "light_flow",
            LightFlowEngine(hand_profile(), source_catalog()),
            195_000_000,
            220_000_000,
        ),
        (
            "receipt_flow",
            ReceiptFlowEngine(receipt_hand_profile(), receipt_conveyor()),
            300 * SECOND,
            400 * SECOND,
        ),
        (
            "whole_flow",
            WholeFlowEngine(whole_hand_profile("SMALL_CARTON"), receipt_conveyor()),
            100 * SECOND,
            200 * SECOND,
        ),
        (
            "coordinator_roles",
            CoordinatorEngine(staffing_profile(), receipt_conveyor()),
            200 * SECOND,
            200 * SECOND,
        ),
        (
            "coordinator_multi",
            CoordinatorEngine(multi_profile(), receipt_conveyor()),
            300 * SECOND,
            400 * SECOND,
        ),
        (
            "pallet_shared",
            PalletSharedEngine(
                shared_profile(proven.mesh_sha256), receipt_conveyor(), PALLET_SOURCE, proven
            ),
            20_000_000,
            30_000_000,
        ),
        (
            "relocation",
            RelocationEngine(relocation_hand(), receipt_conveyor()),
            10 * SECOND,
            20 * SECOND,
        ),
    ]
    results = {name: _digest_run(eng, h, end) for name, eng, h, end in cases}
    return {"cases": results}


def verify_against_manifest(manifest_path: Path) -> dict[str, Any]:
    """Compare live engine SHA-256 digests against a recorded golden baseline."""
    expected = json.loads(manifest_path.read_text(encoding="utf-8"))["cases"]
    actual = capture_golden_manifest()["cases"]
    mismatches: list[dict[str, Any]] = []
    comparisons: dict[str, Any] = {}
    for name, exp in expected.items():
        act = actual.get(name)
        matched = act is not None and act["digest_sha256"] == exp["digest_sha256"]
        if not matched:
            mismatches.append({"case": name, "expected": exp, "actual": act})
        base_ms = max(float(exp.get("elapsed_ms", 0.0)), 0.001)
        cur_ms = float(act["elapsed_ms"]) if act is not None else 0.0
        comparisons[name] = {
            "matched": matched,
            "mro_depth_before": exp["mro_depth"],
            "mro_depth_after": act["mro_depth"] if act is not None else None,
            "baseline_ms": round(base_ms, 3),
            "current_ms": round(cur_ms, 3),
            "speed_ratio": round(cur_ms / base_ms, 3),
        }
    return {
        "passed": len(mismatches) == 0 and set(expected) == set(actual),
        "mismatches": mismatches,
        "comparisons": comparisons,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--record", type=Path, help="Record golden baseline JSON to path")
    parser.add_argument("--verify", type=Path, help="Verify live engines against baseline JSON")
    args = parser.parse_args()

    if args.record is not None:
        manifest = capture_golden_manifest()
        args.record.parent.mkdir(parents=True, exist_ok=True)
        args.record.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        print(json.dumps(manifest, indent=2))
        return 0

    if args.verify is not None:
        report = verify_against_manifest(args.verify)
        print(json.dumps(report, indent=2))
        return 0 if report["passed"] else 1

    print(json.dumps(capture_golden_manifest(), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

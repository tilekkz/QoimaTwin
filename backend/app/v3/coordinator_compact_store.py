"""P2-10: compact V3 coordinator bundles via shared compressed inputs and delta snapshots."""

from __future__ import annotations

import copy
import gzip
from collections import defaultdict
from hashlib import sha256
from pathlib import Path
from typing import Any, Final

from app.storage.artifacts import ArtifactCorruption
from app.storage.canonical_json import canonical_bytes, parse_json, sha256_hex
from app.v3.coordinator_transport_schema import EVENT_CHUNK_TICKS

COMPACT_BUNDLE_VERSION: Final[str] = "qoima-coordinator-compact-bundle-0.2.0"


def diff_snapshot(base: dict[str, Any], target: dict[str, Any]) -> dict[str, Any]:
    """Compute a minimal reversible JSON patch transforming `base` into `target`."""
    set_fields: dict[str, Any] = {}
    nested_diffs: dict[str, Any] = {}
    deleted = sorted(key for key in base if key not in target)
    for key, target_val in target.items():
        if key not in base:
            set_fields[key] = target_val
            continue
        base_val = base[key]
        if base_val == target_val:
            continue
        if isinstance(base_val, dict) and isinstance(target_val, dict):
            nested_diffs[key] = diff_snapshot(base_val, target_val)
        else:
            set_fields[key] = target_val
    return {"set": set_fields, "del": deleted, "nested": nested_diffs}


def apply_snapshot_delta(base: dict[str, Any], delta: dict[str, Any]) -> dict[str, Any]:
    """Apply a patch created by `diff_snapshot` without mutating `base`."""
    out = copy.deepcopy(base)
    for key in delta["del"]:
        out.pop(key, None)
    for key, value in delta["set"].items():
        out[key] = copy.deepcopy(value)
    for key, sub_delta in delta["nested"].items():
        if key not in out or not isinstance(out[key], dict):
            raise ArtifactCorruption(f"Invalid delta target key {key!r}")
        out[key] = apply_snapshot_delta(out[key], sub_delta)
    return out


class SharedInputsStore:
    """Content-addressed gzipped input dictionary shared across V3 runs."""

    def __init__(self, root: Path) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def put_inputs(self, inputs: bytes) -> dict[str, Any]:
        digest = sha256(inputs).hexdigest()
        target = self.root / f"{digest}.json.gz"
        if not target.exists():
            compressed = gzip.compress(inputs, compresslevel=6)
            tmp = self.root / f".{digest}.tmp"
            tmp.write_bytes(compressed)
            tmp.replace(target)
        return {
            "input_hash": digest,
            "raw_bytes": len(inputs),
            "compressed_bytes": target.stat().st_size,
            "path": target.name,
        }

    def read_inputs(self, input_hash: str) -> bytes:
        target = self.root / f"{input_hash}.json.gz"
        if not target.is_file():
            raise ArtifactCorruption(f"Missing shared inputs {input_hash}")
        raw = gzip.decompress(target.read_bytes())
        if sha256(raw).hexdigest() != input_hash:
            raise ArtifactCorruption(f"Shared inputs hash mismatch for {input_hash}")
        return raw


def _collect_points(outcome: dict[str, Any]) -> list[tuple[int, dict[str, Any], list[str]]]:
    points: dict[int, tuple[dict[str, Any], list[str]]] = {}
    for role in ("checkpoint", "at_horizon", "at_end"):
        values = outcome["checkpoints"] if role == "checkpoint" else [outcome[role]]
        for point in values:
            tick = point["tick"]
            if tick not in points:
                points[tick] = (point, [])
            points[tick][1].append(role)
    return [(tick, pt, roles) for tick, (pt, roles) in sorted(points.items())]


def _write_event_chunks(outcome: dict[str, Any], out_dir: Path) -> list[dict[str, Any]]:
    groups: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for event in outcome["events"]:
        groups[event["tick"] // EVENT_CHUNK_TICKS].append(event)
    event_chunks: list[dict[str, Any]] = []
    for idx, rows in sorted(groups.items()):
        rel = f"events/{idx:08d}.json.gz"
        raw = canonical_bytes(rows)
        gz = gzip.compress(raw, compresslevel=6)
        (out_dir / rel).write_bytes(gz)
        event_chunks.append(
            {
                "path": rel,
                "bytes": len(gz),
                "raw_bytes": len(raw),
                "sha256": sha256(raw).hexdigest(),
                "start_tick": idx * EVENT_CHUNK_TICKS,
                "end_tick": (idx + 1) * EVENT_CHUNK_TICKS,
                "first_seq": rows[0]["seq"],
                "last_seq": rows[-1]["seq"],
            }
        )
    return event_chunks


def _write_snapshot_chunks(
    outcome: dict[str, Any], out_dir: Path, keyframe_every: int
) -> list[dict[str, Any]]:
    snapshot_chunks: list[dict[str, Any]] = []
    prev_point: dict[str, Any] | None = None
    last_keyframe_tick: int | None = None
    for idx, (tick, point, roles) in enumerate(_collect_points(outcome)):
        full_sha = sha256_hex(point)
        is_full = idx % keyframe_every == 0 or prev_point is None or last_keyframe_tick is None
        rel = f"snapshots/{tick:016d}.json.gz"
        if is_full:
            payload: dict[str, Any] = {"encoding": "full", "snapshot": point}
            encoding, base_tick, last_keyframe_tick = "full", None, tick
        else:
            assert prev_point is not None
            payload = {
                "encoding": "delta",
                "base_tick": prev_point["tick"],
                "delta": diff_snapshot(prev_point, point),
            }
            encoding, base_tick = "delta", prev_point["tick"]
        raw = canonical_bytes(payload)
        gz = gzip.compress(raw, compresslevel=6)
        (out_dir / rel).write_bytes(gz)
        snapshot_chunks.append(
            {
                "path": rel,
                "bytes": len(gz),
                "sha256": sha256(raw).hexdigest(),
                "full_sha256": full_sha,
                "tick": tick,
                "last_seq": point["last_seq"],
                "roles": roles,
                "encoding": encoding,
                "base_tick": base_tick,
            }
        )
        prev_point = point
    return snapshot_chunks


def write_compact_coordinator_run(
    run: dict[str, Any],
    out_dir: Path,
    *,
    inputs: bytes,
    shared_inputs_dir: Path,
    keyframe_every: int = 10,
) -> dict[str, Any]:
    """Write a V3 coordinator run with deduplicated gzipped inputs and delta snapshots."""
    if keyframe_every < 1:
        raise ValueError("keyframe_every must be >= 1")
    out_dir.mkdir(parents=True, exist_ok=True)
    input_ref = SharedInputsStore(shared_inputs_dir).put_inputs(inputs)
    outcome = run["outcome"]
    (out_dir / "events").mkdir(parents=True, exist_ok=True)
    (out_dir / "snapshots").mkdir(parents=True, exist_ok=True)
    manifest: dict[str, Any] = {
        "schema_version": COMPACT_BUNDLE_VERSION,
        "run_id": run["run_id"],
        "engine_version": run["engine_version"],
        "input_hash": run["input_hash"],
        "registry_common_hash": run["registry_common_hash"],
        "shared_inputs": input_ref,
        "event_chunks": _write_event_chunks(outcome, out_dir),
        "snapshot_chunks": _write_snapshot_chunks(outcome, out_dir, keyframe_every),
    }
    (out_dir / "compact-manifest.json").write_bytes(canonical_bytes(manifest))
    return manifest


def reconstruct_compact_snapshot(bundle_dir: Path, tick: int) -> dict[str, Any]:
    """Reconstruct and SHA-256-verify the exact snapshot at `tick` from delta chunks."""
    manifest = parse_json((bundle_dir / "compact-manifest.json").read_bytes())
    chunks: list[dict[str, Any]] = manifest["snapshot_chunks"]
    by_tick = {row["tick"]: idx for idx, row in enumerate(chunks)}
    if tick not in by_tick:
        raise ArtifactCorruption(f"Unknown compact snapshot tick {tick}")
    target_idx = by_tick[tick]
    base_idx = target_idx
    while base_idx >= 0 and chunks[base_idx]["encoding"] != "full":
        base_idx -= 1
    if base_idx < 0:
        raise ArtifactCorruption("Compact snapshot delta chain has no full base")

    def _load_chunk(row: dict[str, Any]) -> dict[str, Any]:
        raw = gzip.decompress((bundle_dir / row["path"]).read_bytes())
        if sha256(raw).hexdigest() != row["sha256"]:
            raise ArtifactCorruption(f"Compact chunk hash mismatch: {row['path']}")
        data = parse_json(raw)
        if not isinstance(data, dict):
            raise ArtifactCorruption(f"Compact chunk must be an object: {row['path']}")
        return data

    current = dict(_load_chunk(chunks[base_idx])["snapshot"])
    for idx in range(base_idx + 1, target_idx + 1):
        row = chunks[idx]
        chunk = _load_chunk(row)
        if row["encoding"] == "full":
            current = dict(chunk["snapshot"])
        else:
            if chunk["base_tick"] != current["tick"]:
                raise ArtifactCorruption("Compact snapshot delta base_tick mismatch")
            current = apply_snapshot_delta(current, chunk["delta"])
    if sha256_hex(current) != chunks[target_idx]["full_sha256"]:
        raise ArtifactCorruption(f"Reconstructed snapshot hash mismatch at tick {tick}")
    return current


def read_compact_inputs(bundle_dir: Path, shared_inputs_dir: Path) -> bytes:
    manifest = parse_json((bundle_dir / "compact-manifest.json").read_bytes())
    return SharedInputsStore(shared_inputs_dir).read_inputs(manifest["shared_inputs"]["input_hash"])

"""Determinism regression test verifying all 7 V3 golden engine cases match twice & baseline."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from typing import Any


def _load_capture_golden_manifest() -> Any:
    tool_path = Path(__file__).resolve().parents[2] / "tools" / "verify_engine_golden.py"
    spec = importlib.util.spec_from_file_location("verify_engine_golden_mod", tool_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.capture_golden_manifest


def test_v3_all_seven_engines_are_deterministic_and_match_baseline() -> None:
    capture = _load_capture_golden_manifest()
    baseline_path = Path(__file__).resolve().parents[1] / "golden" / "engines-baseline.json"
    baseline_cases = json.loads(baseline_path.read_text(encoding="utf-8"))["cases"]

    first_cases = capture()["cases"]
    second_cases = capture()["cases"]

    assert set(first_cases) == set(baseline_cases)
    assert set(second_cases) == set(baseline_cases)
    assert len(baseline_cases) == 7

    for case_name, expected in baseline_cases.items():
        d1 = first_cases[case_name]["digest_sha256"]
        d2 = second_cases[case_name]["digest_sha256"]
        assert d1 == d2, f"Non-deterministic digest for {case_name}: {d1} != {d2}"
        assert d1 == expected["digest_sha256"], (
            f"Golden baseline mismatch for {case_name}: {d1} != {expected['digest_sha256']}"
        )

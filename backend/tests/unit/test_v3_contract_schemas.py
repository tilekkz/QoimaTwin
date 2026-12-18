"""Unit and negative regression tests for the 4 versioned V3 HTTP contract schemas (N-2)."""

from __future__ import annotations

import copy
import json
import shutil
from hashlib import sha256
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.contracts.loader import ContractError
from app.contracts.v3_schemas import (
    REGISTRY_VERSION,
    V3_CONTRACT_IDS,
    load_v3_registry,
    validate_v3_contracts,
    validate_v3_payload,
)
from app.storage.canonical_json import parse_json
from app.v3.api_relocation_pair import _records
from app.v3.api_relocation_pair_worker import STREAM_VERSION
from app.warehouse_builder.api import attach_warehouse_routes


def _fixtures_root(contracts_dir: Path) -> Path:
    return contracts_dir.parent / "frontend" / "tests" / "fixtures"


def _copy_v3_dir(contracts_dir: Path, tmp_path: Path) -> Path:
    shutil.copytree(contracts_dir / "v3", tmp_path / "v3")
    return tmp_path


def _sample_relocation_bundle() -> tuple[dict[str, Any], dict[str, Any]]:
    digest_a = "a" * 64
    digest_b = "b" * 64
    digest_c = "c" * 64
    catalog_raw = b'{"catalog":true}'
    catalog_sha = sha256(catalog_raw).hexdigest()
    inputs_desc = {"path": "inputs.json", "bytes": 16, "sha256": digest_a}
    catalog_desc = {"path": "catalog.json", "bytes": len(catalog_raw), "sha256": catalog_sha}
    snap_desc = {
        "path": "snapshots/0000000000000000.json",
        "bytes": 10,
        "sha256": digest_b,
        "tick": 0,
        "last_seq": -1,
    }
    header = {
        "record_type": "header",
        "schema_version": STREAM_VERSION,
        "pair_id": digest_c,
        "arm": "baseline",
        "native_run_id": digest_a,
        "input_hash": digest_a,
        "pair_input_hash": digest_b,
        "common_input_hash": digest_c,
        "registry_common_hash": digest_a,
        "origin": "verified_saved_native_pair",
        "transport_manifest": {
            "schema_version": "qoima-relocation-run-0.1.0",
            "transport_version": "qoima-relocation-run-bundle-0.1.0",
            "engine_version": "qoima-manual-relocation-proposal-1",
            "run_id": digest_a,
            "input_hash": digest_a,
            "common_input_hash": digest_c,
            "registry_common_hash": digest_a,
            "inputs": inputs_desc,
            "catalog": catalog_desc,
            "event_chunks": [],
            "snapshot_chunks": [snap_desc],
        },
        "stream_descriptors": [
            {"path": "manifest.json", "bytes": 120, "sha256": digest_b},
            catalog_desc,
            {"path": "snapshots/0000000000000000.json", "bytes": 10, "sha256": digest_b},
        ],
    }
    ndjson_lines = b"".join(_records({"header": header, "members": ((catalog_desc, catalog_raw),)}))
    lines = [parse_json(line) for line in ndjson_lines.splitlines()]
    assert len(lines) == 2
    return lines[0], lines[1]


def test_v3_registry_and_fixtures_validate(contracts_dir: Path) -> None:
    registry = load_v3_registry(contracts_dir)
    assert tuple(registry.keys()) == V3_CONTRACT_IDS
    report = validate_v3_contracts(contracts_dir)
    assert report["registry_version"] == REGISTRY_VERSION
    assert set(report["contracts"].keys()) == set(V3_CONTRACT_IDS)
    assert report["checked_artifacts"] >= 2


def test_live_warehouse_builder_http_responses_match_schema(
    contracts_dir: Path, tmp_path: Path
) -> None:
    app = FastAPI()
    attach_warehouse_routes(app, tmp_path / "warehouses")
    client = TestClient(app)

    created = client.post(
        "/api/v3/warehouses",
        json={"warehouse_id": "wh-test", "name": "Test WH", "template": "qoima-144x72"},
    )
    assert created.status_code == 201

    detail = client.get("/api/v3/warehouses/wh-test").json()
    validate_v3_payload(contracts_dir, "warehouse", "detail_response", detail)

    versions = client.get("/api/v3/warehouses/wh-test/versions").json()
    assert len(versions) == 1
    validate_v3_payload(contracts_dir, "warehouse", "version_entry", versions[0])

    compiled = client.get("/api/v3/warehouses/wh-test/compiled").json()
    validate_v3_payload(contracts_dir, "warehouse", "compiled_response", compiled)


def test_relocation_pair_ndjson_records_match_schema(contracts_dir: Path) -> None:
    header_rec, file_rec = _sample_relocation_bundle()
    validate_v3_payload(contracts_dir, "relocation-pair-ndjson", "header_record", header_rec)
    validate_v3_payload(contracts_dir, "relocation-pair-ndjson", "file_record", file_rec)


@pytest.mark.parametrize(
    ("contract_id", "def_name", "mutator"),
    [
        (
            "coordinator-run",
            "status_response",
            lambda d: d.pop("observation_end_tick"),
        ),
        (
            "coordinator-run",
            "status_response",
            lambda d: d.__setitem__("unexpected_field", 123),
        ),
        (
            "offer-plan",
            "result_response",
            lambda d: d.__setitem__("domain", "unversioned-domain"),
        ),
        (
            "offer-plan",
            "result_response",
            lambda d: d.__setitem__("extra_field", True),
        ),
    ],
)
def test_mutated_coordinator_or_offer_plan_fails_schema(
    contracts_dir: Path,
    contract_id: str,
    def_name: str,
    mutator: Any,
) -> None:
    fixtures = _fixtures_root(contracts_dir)
    if contract_id == "coordinator-run":
        path = fixtures / "coordinator-run" / "api" / "status.json"
    else:
        path = fixtures / "offer-plan" / "evaluated-noop" / "api" / "result.json"
    if not path.is_file():
        pytest.skip(f"Fixture not present: {path}")
    payload = copy.deepcopy(parse_json(path.read_bytes()))
    mutator(payload)
    with pytest.raises(ContractError, match="schema violation"):
        validate_v3_payload(contracts_dir, contract_id, def_name, payload)


def test_mutated_offer_plan_decision_net_saving_fails_schema(contracts_dir: Path) -> None:
    fixtures = _fixtures_root(contracts_dir)
    result_path = fixtures / "offer-plan" / "evaluated-noop" / "api" / "result.json"
    if not result_path.is_file():
        pytest.skip("Offer-plan fixture not present")
    plan_id = parse_json(result_path.read_bytes())["plan_id"]
    decision_path = result_path.parent / "files" / f"{plan_id}.json"
    decision = copy.deepcopy(parse_json(decision_path.read_bytes()))
    decision["evaluations"][0]["cost"].pop("net_saving_ticks")
    with pytest.raises(ContractError, match="schema violation"):
        validate_v3_payload(contracts_dir, "offer-plan", "decision_document", decision)


def test_mutated_warehouse_and_relocation_pair_fail_schema(
    contracts_dir: Path, tmp_path: Path
) -> None:
    app = FastAPI()
    attach_warehouse_routes(app, tmp_path / "warehouses")
    client = TestClient(app)
    client.post(
        "/api/v3/warehouses",
        json={"warehouse_id": "wh-neg", "name": "Neg WH", "template": "qoima-144x72"},
    )
    compiled = client.get("/api/v3/warehouses/wh-neg/compiled").json()
    compiled.pop("spec_sha256")
    with pytest.raises(ContractError, match="schema violation"):
        validate_v3_payload(contracts_dir, "warehouse", "compiled_response", compiled)

    header_rec, file_rec = _sample_relocation_bundle()
    header_rec.pop("record_type")
    with pytest.raises(ContractError, match="schema violation"):
        validate_v3_payload(contracts_dir, "relocation-pair-ndjson", "header_record", header_rec)
    file_rec["unexpected"] = "nope"
    with pytest.raises(ContractError, match="schema violation"):
        validate_v3_payload(contracts_dir, "relocation-pair-ndjson", "file_record", file_rec)


def test_schema_edit_without_registry_bump_fails_ci(contracts_dir: Path, tmp_path: Path) -> None:
    copied = _copy_v3_dir(contracts_dir, tmp_path)
    schema_path = copied / "v3" / "warehouse.v1.schema.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    schema["title"] = "Edited silently without updating registry"
    schema_path.write_text(json.dumps(schema, indent=2), encoding="utf-8")
    with pytest.raises(ContractError, match="schema_sha256 mismatch"):
        load_v3_registry(copied)


def test_missing_registry_or_contract_entry_fails(contracts_dir: Path, tmp_path: Path) -> None:
    with pytest.raises(ContractError, match=r"registry\.json"):
        load_v3_registry(tmp_path)

    copied = _copy_v3_dir(contracts_dir, tmp_path)
    reg_path = copied / "v3" / "registry.json"
    reg = json.loads(reg_path.read_text(encoding="utf-8"))
    reg["contracts"].pop("warehouse")
    reg_path.write_text(json.dumps(reg, indent=2), encoding="utf-8")
    with pytest.raises(ContractError, match="contract set mismatch"):
        load_v3_registry(copied)

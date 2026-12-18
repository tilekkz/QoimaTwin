"""Versioned JSON Schema Draft 2020-12 registry and validator for the 4 V3 HTTP contracts."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Final

import jsonschema

from app.contracts.loader import ContractError
from app.storage.canonical_json import parse_json, sha256_hex
from app.warehouse_builder.compile import compile_warehouse
from app.warehouse_builder.v3_import import v3_template

V3_CONTRACT_IDS: Final[tuple[str, ...]] = (
    "coordinator-run",
    "offer-plan",
    "warehouse",
    "relocation-pair-ndjson",
)
REGISTRY_VERSION: Final[str] = "qoima-v3-contract-registry-1"
_ENTRY_FIELDS: Final[frozenset[str]] = frozenset(
    {"schema_version", "schema_file", "api_prefix", "schema_sha256"}
)


def _read_v3_json(path: Path) -> Any:
    try:
        return parse_json(path.read_bytes())
    except FileNotFoundError as exc:
        raise ContractError(f"v3/{path.name}: file not found in {path.parent}") from exc
    except json.JSONDecodeError as exc:
        raise ContractError(
            f"v3/{path.name}: invalid JSON at line {exc.lineno}: {exc.msg}"
        ) from exc
    except ValueError as exc:
        raise ContractError(f"v3/{path.name}: {exc}") from exc


def _load_schema(schema_path: Path, contract_id: str, entry: dict[str, Any]) -> dict[str, Any]:
    schema = _read_v3_json(schema_path)
    if not isinstance(schema, dict):
        raise ContractError(f"v3/{schema_path.name}: schema root must be a JSON object")
    try:
        jsonschema.Draft202012Validator.check_schema(schema)
    except jsonschema.SchemaError as exc:
        raise ContractError(f"v3/{schema_path.name}: invalid JSON Schema: {exc.message}") from exc
    if schema.get("x-contract-id") != contract_id:
        raise ContractError(
            f"v3/{schema_path.name}: x-contract-id mismatch (expected {contract_id!r})"
        )
    if schema.get("x-contract-version") != entry["schema_version"]:
        raise ContractError(
            f"v3/{schema_path.name}: x-contract-version mismatch "
            f"(expected {entry['schema_version']!r})"
        )
    actual_sha = sha256_hex(schema)
    if actual_sha != entry["schema_sha256"]:
        raise ContractError(
            f"v3/{schema_path.name}: schema_sha256 mismatch against registry.json "
            f"(got {actual_sha}, expected {entry['schema_sha256']}); "
            "bump schema_version and update registry.json when modifying a contract schema"
        )
    return schema


def load_v3_registry(contracts_dir: Path) -> dict[str, dict[str, Any]]:
    """Load `contracts/v3/registry.json`, verify all 4 schemas, and return keyed metadata."""
    v3_dir = contracts_dir / "v3"
    registry_path = v3_dir / "registry.json"
    registry = _read_v3_json(registry_path)
    if not isinstance(registry, dict) or registry.get("schema_version") != REGISTRY_VERSION:
        raise ContractError(f"v3/registry.json: schema_version must be {REGISTRY_VERSION!r}")
    contracts = registry.get("contracts")
    if not isinstance(contracts, dict):
        raise ContractError("v3/registry.json: 'contracts' must be an object")
    expected_ids = set(V3_CONTRACT_IDS)
    actual_ids = set(contracts.keys())
    if actual_ids != expected_ids:
        missing = sorted(expected_ids - actual_ids)
        extra = sorted(actual_ids - expected_ids)
        raise ContractError(
            f"v3/registry.json: contract set mismatch (missing={missing}, extra={extra})"
        )
    loaded: dict[str, dict[str, Any]] = {}
    for cid in V3_CONTRACT_IDS:
        entry = contracts[cid]
        if not isinstance(entry, dict) or set(entry.keys()) != _ENTRY_FIELDS:
            raise ContractError(f"v3/registry.json: entry {cid!r} has invalid fields")
        for field_name in _ENTRY_FIELDS:
            if not isinstance(entry[field_name], str) or not entry[field_name]:
                raise ContractError(f"v3/registry.json: {cid}.{field_name} must be non-empty str")
        schema_file = entry["schema_file"]
        if "/" in schema_file or "\\" in schema_file:
            raise ContractError(f"v3/registry.json: {cid}.schema_file must be a filename")
        schema = _load_schema(v3_dir / schema_file, cid, entry)
        loaded[cid] = {**entry, "schema": schema}
    return loaded


def _def_validator(schema: dict[str, Any], def_name: str, context: str) -> Any:
    defs = schema.get("$defs")
    if not isinstance(defs, dict) or def_name not in defs:
        raise ContractError(f"{context}: missing $defs/{def_name} in schema")
    subschema = {
        "$schema": schema.get("$schema", "https://json-schema.org/draft/2020-12/schema"),
        "$defs": defs,
        "$ref": f"#/$defs/{def_name}",
    }
    return jsonschema.Draft202012Validator(subschema)


def validate_v3_payload_with_schema(
    schema: dict[str, Any], def_name: str, payload: Any, context: str
) -> None:
    """Validate a Python JSON-compatible value against `#/$defs/<def_name>` in a loaded schema."""
    validator = _def_validator(schema, def_name, context)
    errors = sorted(validator.iter_errors(payload), key=str)
    if errors:
        first = errors[0]
        location = "/".join(str(part) for part in first.absolute_path)
        raise ContractError(f"{context}: schema violation at '{location}': {first.message}")


def validate_v3_payload(contracts_dir: Path, contract_id: str, def_name: str, payload: Any) -> None:
    """Load the pinned V3 schema for `contract_id` and validate `payload` against `def_name`."""
    registry = load_v3_registry(contracts_dir)
    if contract_id not in registry:
        raise ContractError(f"Unknown V3 contract id: {contract_id!r}")
    schema: dict[str, Any] = registry[contract_id]["schema"]
    validate_v3_payload_with_schema(schema, def_name, payload, f"{contract_id}#{def_name}")


def _check_canonical_sha256(parsed: Any, expected_sha: str, label: str) -> None:
    actual = sha256_hex(parsed)
    if actual != expected_sha:
        raise ContractError(f"{label}: SHA-256 mismatch (got {actual}, expected {expected_sha})")


def _validate_coordinator_fixtures(fixtures_dir: Path, schema: dict[str, Any]) -> int:
    checked = 0
    for run_name in ("coordinator-run", "coordinator-run-b"):
        api_dir = fixtures_dir / run_name / "api"
        if not api_dir.is_dir():
            continue
        manifest = _read_v3_json(api_dir / "manifest.json")
        validate_v3_payload_with_schema(
            schema, "manifest_response", manifest, f"{run_name}/api/manifest.json"
        )
        status = _read_v3_json(api_dir / "status.json")
        validate_v3_payload_with_schema(
            schema, "status_response", status, f"{run_name}/api/status.json"
        )
        checkpoint = _read_v3_json(api_dir / "checkpoint.json")
        validate_v3_payload_with_schema(
            schema, "checkpoint_response", checkpoint, f"{run_name}/api/checkpoint.json"
        )
        checked += 3
        for chunk in manifest["transport"]["event_chunks"]:
            digest = chunk["sha256"]
            chunk_path = api_dir / "files" / f"{digest}.json"
            if not chunk_path.is_file():
                raise ContractError(f"{run_name}/api/files/{digest}.json: missing event chunk")
            events = _read_v3_json(chunk_path)
            _check_canonical_sha256(events, digest, f"{run_name}/api/files/{digest}.json")
            if not isinstance(events, list):
                raise ContractError(f"{run_name}/api/files/{digest}.json: expected event list")
            for idx, ev in enumerate(events):
                validate_v3_payload_with_schema(
                    schema, "event_record", ev, f"{run_name}/files/{digest}.json[{idx}]"
                )
            checked += 1
    return checked


def _validate_offer_plan_fixtures(fixtures_dir: Path, schema: dict[str, Any]) -> int:
    checked = 0
    offer_dir = fixtures_dir / "offer-plan"
    if not offer_dir.is_dir():
        return 0
    for case_dir in sorted(offer_dir.iterdir()):
        api_dir = case_dir / "api"
        if not api_dir.is_dir():
            continue
        result = _read_v3_json(api_dir / "result.json")
        validate_v3_payload_with_schema(
            schema, "result_response", result, f"offer-plan/{case_dir.name}/result.json"
        )
        plan_id = result["plan_id"]
        dec_path = api_dir / "files" / f"{plan_id}.json"
        if not dec_path.is_file():
            raise ContractError(f"offer-plan/{case_dir.name}: missing decision file {plan_id}.json")
        decision = _read_v3_json(dec_path)
        _check_canonical_sha256(decision, plan_id, f"offer-plan/{case_dir.name}/{plan_id}.json")
        validate_v3_payload_with_schema(
            schema, "decision_document", decision, f"offer-plan/{case_dir.name}/{plan_id}.json"
        )
        checked += 2
    return checked


def _validate_warehouse_contracts(fixtures_dir: Path, schema: dict[str, Any]) -> int:
    spec = v3_template()
    dumped = spec.model_dump(mode="json")
    validate_v3_payload_with_schema(schema, "spec", dumped, "warehouse/v3_template")
    compiled = compile_warehouse(spec)
    validate_v3_payload_with_schema(
        schema, "compiled_response", compiled, "warehouse/v3_template/compiled"
    )
    checked = 2
    builder_spec = fixtures_dir / "builder" / "qoima-144x72.spec.json"
    if builder_spec.is_file():
        validate_v3_payload_with_schema(
            schema,
            "spec",
            _read_v3_json(builder_spec),
            "builder/qoima-144x72.spec.json",
        )
        checked += 1
    return checked


def validate_v3_contracts(contracts_dir: Path, *, strict: bool = False) -> dict[str, Any]:
    """Validate the 4 versioned V3 JSON Schemas, live warehouse output, and frontend fixtures."""
    registry = load_v3_registry(contracts_dir)
    fixtures_dir = contracts_dir.parent / "frontend" / "tests" / "fixtures"
    checked = _validate_warehouse_contracts(fixtures_dir, registry["warehouse"]["schema"])
    skipped: list[str] = []
    if fixtures_dir.is_dir():
        checked += _validate_coordinator_fixtures(
            fixtures_dir, registry["coordinator-run"]["schema"]
        )
        checked += _validate_offer_plan_fixtures(fixtures_dir, registry["offer-plan"]["schema"])
    else:
        skipped.append("frontend fixtures missing")
        if strict:
            raise ContractError("Strict contract validation failed: frontend fixtures missing")
    return {
        "status": "passed_partial" if skipped else "passed",
        "skipped": skipped,
        "registry_version": REGISTRY_VERSION,
        "contracts": {cid: registry[cid]["schema_version"] for cid in V3_CONTRACT_IDS},
        "checked_artifacts": checked,
    }

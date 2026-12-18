# ADR0100: Versioned JSON Schemas for the 4 V3 HTTP Contracts (`N-2`)

Status: Accepted for V3 contract governance and CI enforcement.

## Context

The V3 frontend (`frontend/src/adaptive-v3/**` and `frontend/src/native-v3/**`) depends on four backend HTTP contract families:

1. `coordinator-run` (`/api/v3/coordinator-runs/*`) — `0.2.0`
2. `offer-plan` (`/api/v3/offer-plans/*`) — `0.1.0`
3. `warehouse` (`/api/v3/warehouses/*`) — `1`
4. `relocation-pair-ndjson` (`/api/v3/relocation-pairs/*/arms/*/bundle`) — `0.1.0`

Previously, only legacy V2 contracts (`layout.schema.json`, `actors.schema.json`, `run.schema.json`, `scenario.schema.json`) lived under `contracts/` and were checked by `python -m app.cli validate-contracts`.

## Decision

1. Publish Draft 2020-12 JSON Schemas for all four V3 contracts under `contracts/v3/`:
   - `coordinator-run.v0.2.0.schema.json`
   - `offer-plan.v0.1.0.schema.json`
   - `warehouse.v1.schema.json`
   - `relocation-pair-ndjson.v0.1.0.schema.json`
2. Pin all four contracts in `contracts/v3/registry.json` (`qoima-v3-contract-registry-1`) with each contract's `schema_version`, `schema_file`, `api_prefix`, and canonical JSON `schema_sha256` (`sha256_hex(parsed_schema)` so LF/CRLF line endings produce identical hashes on Ubuntu and Windows).
3. Wire `validate_v3_contracts(contracts_dir)` into `python -m app.cli validate-contracts`:
   - Checks `registry.json` completeness, Draft 2020-12 validity, `x-contract-id`/`x-contract-version` headers, and canonical `schema_sha256`.
   - Validates live `warehouse_builder` output (`v3_template()` + `compile_warehouse()`) and all committed V3 frontend fixtures (`coordinator-run`, `coordinator-run-b`, `offer-plan/*`, `builder/qoima-144x72.spec.json`) plus file SHA-256 bindings.

## Backwards-Compatibility Rule

Renaming, removing, or changing the type/semantics of any contract field without publishing a new schema version (and updating `registry.json` + frontend fixtures + frontend adapters) fails `validate-contracts` and CI. Additive changes still require updating the versioned schema and `registry.json` deliberately.

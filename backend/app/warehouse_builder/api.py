"""/api/v3/warehouses: create, edit, version, fork and inspect warehouse twins.

Storage: <root>/<warehouse_id>/meta.json plus one immutable v<NNNN>.json per version.
Every edit writes a new version; If-Match (expected head version) guards concurrent
edits. Edits only need to satisfy the schema: semantic problems (overlaps, unreachable
slots, overfilled cells) are allowed mid-edit and reported by /validation.
"""

from __future__ import annotations

import json
import os
import threading
from collections import OrderedDict
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, FastAPI, Header, HTTPException, Query
from fastapi import Path as PathParam
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.warehouse_builder.compile import compile_warehouse, spec_hash
from app.warehouse_builder.models import WarehouseSpec
from app.warehouse_builder.v3_bridge import (
    SimulateSlottingRequest,
    build_v3_layout_bridge,
    simulate_warehouse_slotting,
)
from app.warehouse_builder.v3_import import v3_template

TEMPLATES = {"qoima-144x72": v3_template}
COLLECTIONS: dict[str, str] = {
    "zones": "zone_id",
    "modules": "module_id",
    "rack_rows": "row_id",
    "ports": "port_id",
    "stations": "station_id",
    "staff": "actor_id",
    "equipment": "equipment_id",
    "skus": "sku_id",
    "stock": "sku_id@slot_id",
}
Collection = Literal[
    "zones", "modules", "rack_rows", "ports", "stations", "staff", "equipment", "skus", "stock"
]
WID_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$"
WarehouseId = Annotated[str, PathParam(pattern=WID_PATTERN)]
IfMatch = Annotated[int | None, Header()]


class CreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    warehouse_id: Annotated[str, Field(pattern=WID_PATTERN)]
    name: str = ""
    template: Literal["qoima-144x72"] | None = None
    spec: dict[str, Any] | None = None


class ReplaceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    spec: dict[str, Any]
    message: str = ""


class ForkRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    warehouse_id: Annotated[str, Field(pattern=WID_PATTERN)]
    name: str = ""
    version: int | None = None


def _read(path: Path) -> dict[str, Any]:
    value: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return value


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


class Store:
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock = threading.Lock()
        self._compiled: OrderedDict[str, dict[str, Any]] = OrderedDict()

    def _dir(self, wid: str) -> Path:
        return self.root / wid

    def meta(self, wid: str) -> dict[str, Any]:
        path = self._dir(wid) / "meta.json"
        if not path.is_file():
            raise HTTPException(404, f"warehouse {wid!r} not found")
        return _read(path)

    def list(self) -> list[dict[str, Any]]:
        return [
            self.meta(p.name) for p in sorted(self.root.iterdir()) if (p / "meta.json").is_file()
        ]

    def version(self, wid: str, version: int | None = None) -> dict[str, Any]:
        meta = self.meta(wid)
        v = meta["head"] if version is None else version
        path = self._dir(wid) / f"v{v:04d}.json"
        if not path.is_file():
            raise HTTPException(404, f"version {v} of {wid!r} not found")
        return _read(path)

    def spec(self, wid: str, version: int | None = None) -> WarehouseSpec:
        return WarehouseSpec.model_validate(self.version(wid, version)["spec"])

    @staticmethod
    def _write(path: Path, value: Any) -> None:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, path)

    def create(
        self, wid: str, name: str, spec: WarehouseSpec, parent: dict[str, Any] | None
    ) -> dict[str, Any]:
        with self.lock:
            if (self._dir(wid) / "meta.json").exists():
                raise HTTPException(409, f"warehouse {wid!r} already exists")
            self._dir(wid).mkdir(parents=True, exist_ok=True)
            self._write(
                self._dir(wid) / "meta.json",
                {
                    "warehouse_id": wid,
                    "name": name or spec.name,
                    "head": 0,
                    "parent": parent,
                    "created_at": _now(),
                },
            )
        message = (
            "created"
            if parent is None
            else f"forked from {parent['warehouse_id']} v{parent['version']}"
        )
        return self.commit(wid, spec, message, None)

    def commit(
        self, wid: str, spec: WarehouseSpec, message: str, expected: int | None
    ) -> dict[str, Any]:
        spec = spec.model_copy(update={"spec_id": wid})
        with self.lock:
            meta = self.meta(wid)
            if expected is not None and expected != meta["head"]:
                raise HTTPException(409, f"head is v{meta['head']}, edit was based on v{expected}")
            v = meta["head"] + 1
            record = {
                "warehouse_id": wid,
                "version": v,
                "message": message,
                "created_at": _now(),
                "spec_sha256": spec_hash(spec),
                "spec": spec.model_dump(mode="json"),
            }
            self._write(self._dir(wid) / f"v{v:04d}.json", record)
            self._write(self._dir(wid) / "meta.json", {**meta, "head": v})
        compiled = self.compiled(spec)
        return {
            "warehouse_id": wid,
            "version": v,
            "spec_sha256": record["spec_sha256"],
            "valid": compiled["valid"],
            "issues": len(compiled["issues"]),
        }

    def compiled(self, spec: WarehouseSpec) -> dict[str, Any]:
        key = spec_hash(spec)
        with self.lock:
            if key in self._compiled:
                self._compiled.move_to_end(key)
                return self._compiled[key]
        result = compile_warehouse(spec)
        with self.lock:
            self._compiled[key] = result
            while len(self._compiled) > 8:
                self._compiled.popitem(last=False)
        return result


def _key(collection: str, item: dict[str, Any]) -> str:
    if collection == "stock":
        return f"{item['sku_id']}@{item['slot_id']}"
    return str(item[COLLECTIONS[collection]])


def _validated(data: dict[str, Any]) -> WarehouseSpec:
    try:
        return WarehouseSpec.model_validate(data)
    except ValidationError as exc:
        problems = "; ".join(
            f"{'.'.join(map(str, e['loc']))}: {e['msg']}" for e in exc.errors()[:8]
        )
        raise HTTPException(422, f"spec schema: {problems}") from exc


def _filter(items: list[dict[str, Any]], **filters: Any) -> list[dict[str, Any]]:
    return [i for i in items if all(v is None or i.get(k) == v for k, v in filters.items())]


def _diff(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for col in COLLECTIONS:
        ia, ib = {_key(col, i): i for i in a[col]}, {_key(col, i): i for i in b[col]}
        out[col] = {
            "added": sorted(ib.keys() - ia.keys()),
            "removed": sorted(ia.keys() - ib.keys()),
            "changed": sorted(k for k in ia.keys() & ib.keys() if ia[k] != ib[k]),
        }
    for field in ("building", "rack_types", "traffic", "name"):
        out[field] = {"changed": a[field] != b[field]}
    return out


def _objects(spec: WarehouseSpec, c: dict[str, Any], zone_id: str | None) -> dict[str, Any]:
    return {
        "zones": [z.model_dump(mode="json") for z in spec.zones if zone_id in (None, z.zone_id)],
        "modules": _filter(c["modules"], zone_id=zone_id),
        "stations": _filter(c["stations"], zone_id=zone_id),
        "ports": c["ports"],
        "equipment": _filter(
            [e.model_dump(mode="json") for e in spec.equipment], home_zone=zone_id
        ),
    }


def _items(spec: WarehouseSpec, slots: list[dict[str, Any]]) -> list[dict[str, Any]]:
    zone_of = {s["slot_id"]: s["zone_id"] for s in slots}
    out = []
    for sku in spec.skus:
        lines = [ln for ln in spec.stock if ln.sku_id == sku.sku_id]
        hu = sum(ln.handling_units for ln in lines)
        locations = [
            {
                "slot_id": ln.slot_id,
                "handling_units": ln.handling_units,
                "zone_id": zone_of.get(ln.slot_id),
            }
            for ln in lines
        ]
        out.append(
            {
                **sku.model_dump(mode="json"),
                "handling_units": hu,
                "units": hu * sku.units_per_handling_unit,
                "locations": locations,
            }
        )
    return out


def _spec_routes(r: APIRouter, store: Store) -> None:
    @r.get("")
    async def list_warehouses() -> list[dict[str, Any]]:
        return store.list()

    @r.post("", status_code=201)
    async def create(body: CreateRequest) -> dict[str, Any]:
        if (body.template is None) == (body.spec is None):
            raise HTTPException(422, "give exactly one of template or spec")
        spec = TEMPLATES[body.template]() if body.template else _validated(body.spec or {})
        return store.create(body.warehouse_id, body.name, spec, None)

    @r.get("/{wid}")
    async def get(wid: WarehouseId, version: int | None = None) -> dict[str, Any]:
        return {"meta": store.meta(wid), **store.version(wid, version)}

    @r.put("/{wid}")
    async def replace(
        wid: WarehouseId, body: ReplaceRequest, if_match: IfMatch = None
    ) -> dict[str, Any]:
        return store.commit(wid, _validated(body.spec), body.message or "replaced", if_match)

    @r.get("/{wid}/versions")
    async def versions(wid: WarehouseId) -> list[dict[str, Any]]:
        head = store.meta(wid)["head"]
        return [
            {k: v for k, v in store.version(wid, n).items() if k != "spec"}
            for n in range(1, head + 1)
        ]

    @r.post("/{wid}/variants", status_code=201)
    async def fork(wid: WarehouseId, body: ForkRequest) -> dict[str, Any]:
        record = store.version(wid, body.version)
        name = body.name or f"{store.meta(wid)['name']} (variant)"
        spec = WarehouseSpec.model_validate(record["spec"])
        parent = {"warehouse_id": wid, "version": record["version"]}
        return store.create(body.warehouse_id, name, spec, parent)

    @r.get("/{wid}/diff")
    async def diff(wid: WarehouseId, base: int, target: int | None = None) -> dict[str, Any]:
        return _diff(store.version(wid, base)["spec"], store.version(wid, target)["spec"])


def _view_routes(r: APIRouter, store: Store) -> None:
    """Derived, read-only views: computed from the spec, never stored."""

    @r.get("/{wid}/compiled")
    async def compiled(wid: WarehouseId, version: int | None = None) -> dict[str, Any]:
        return store.compiled(store.spec(wid, version))

    @r.get("/{wid}/validation")
    async def validation(wid: WarehouseId, version: int | None = None) -> dict[str, Any]:
        issues = store.compiled(store.spec(wid, version))["issues"]
        errors = sum(i["severity"] == "error" for i in issues)
        return {"valid": errors == 0, "errors": errors, "issues": issues}

    @r.get("/{wid}/volume")
    async def volume(wid: WarehouseId, version: int | None = None) -> dict[str, Any]:
        result: dict[str, Any] = store.compiled(store.spec(wid, version))["volume"]
        return result

    @r.get("/{wid}/objects")
    async def objects(
        wid: WarehouseId, version: int | None = None, zone_id: str | None = None
    ) -> dict[str, Any]:
        spec = store.spec(wid, version)
        return _objects(spec, store.compiled(spec), zone_id)

    @r.get("/{wid}/items")
    async def items(wid: WarehouseId, version: int | None = None) -> list[dict[str, Any]]:
        spec = store.spec(wid, version)
        return _items(spec, store.compiled(spec)["slots"])

    @r.get("/{wid}/v3-bridge")
    async def v3_bridge(wid: WarehouseId, version: int | None = None) -> dict[str, Any]:
        return build_v3_layout_bridge(store.spec(wid, version))

    @r.post("/{wid}/simulate-slotting")
    async def simulate_slotting(
        wid: WarehouseId, body: SimulateSlottingRequest | None = None
    ) -> dict[str, Any]:
        req = body or SimulateSlottingRequest()
        return simulate_warehouse_slotting(
            store.spec(wid, req.version),
            sku_daily_picks=req.sku_daily_picks,
            walk_speed_mps=req.walk_speed_mps,
            forklift_speed_mps=req.forklift_speed_mps,
            move_cost_s=req.move_cost_s,
            swap_cost_s=req.swap_cost_s,
            max_moves=req.max_moves,
        )


def _read_routes(r: APIRouter, store: Store) -> None:
    @r.get("/{wid}/slots")
    async def slots(
        wid: WarehouseId,
        version: int | None = None,
        zone_id: str | None = None,
        rack_type: str | None = None,
        reserve: bool | None = None,
        reachable: bool | None = None,
        occupied: bool | None = None,
        limit: Annotated[int, Query(ge=1, le=5000)] = 1000,
        offset: Annotated[int, Query(ge=0)] = 0,
    ) -> dict[str, Any]:
        found = _filter(
            store.compiled(store.spec(wid, version))["slots"],
            zone_id=zone_id,
            rack_type=rack_type,
            reserve=reserve,
            reachable=reachable,
        )
        if occupied is not None:
            found = [s for s in found if bool(s.get("stock")) is occupied]
        return {"total": len(found), "items": found[offset : offset + limit]}

    @r.get("/{wid}/{collection}")
    async def list_items(
        wid: WarehouseId,
        collection: Collection,
        version: int | None = None,
        zone_id: str | None = None,
        kind: str | None = None,
        role: str | None = None,
    ) -> list[dict[str, Any]]:
        found = _filter(store.version(wid, version)["spec"][collection], kind=kind, role=role)
        if zone_id is not None:
            found = [i for i in found if zone_id in (i.get("zone_id"), i.get("home_zone"))]
        return found


def _edit_routes(r: APIRouter, store: Store) -> None:
    @r.post("/{wid}/{collection}", status_code=201)
    async def add_item(
        wid: WarehouseId, collection: Collection, item: dict[str, Any], if_match: IfMatch = None
    ) -> dict[str, Any]:
        data = store.version(wid)["spec"]
        try:
            key = _key(collection, item)
        except KeyError as exc:
            raise HTTPException(422, f"{collection} item needs {COLLECTIONS[collection]}") from exc
        if any(_key(collection, i) == key for i in data[collection]):
            raise HTTPException(409, f"{collection} {key!r} already exists")
        data[collection] = [*data[collection], item]
        return store.commit(wid, _validated(data), f"add {collection} {key}", if_match)

    @r.put("/{wid}/{collection}/{item_id}")
    async def replace_item(
        wid: WarehouseId,
        collection: Collection,
        item_id: str,
        item: dict[str, Any],
        if_match: IfMatch = None,
    ) -> dict[str, Any]:
        data = store.version(wid)["spec"]
        try:
            same = _key(collection, item) == item_id
        except KeyError:
            same = False
        if not same:
            raise HTTPException(422, f"item key must equal {item_id!r}")
        if not any(_key(collection, i) == item_id for i in data[collection]):
            raise HTTPException(404, f"{collection} {item_id!r} not found")
        data[collection] = [item if _key(collection, i) == item_id else i for i in data[collection]]
        return store.commit(wid, _validated(data), f"update {collection} {item_id}", if_match)

    @r.delete("/{wid}/{collection}/{item_id}")
    async def delete_item(
        wid: WarehouseId, collection: Collection, item_id: str, if_match: IfMatch = None
    ) -> dict[str, Any]:
        data = store.version(wid)["spec"]
        kept = [i for i in data[collection] if _key(collection, i) != item_id]
        if len(kept) == len(data[collection]):
            raise HTTPException(404, f"{collection} {item_id!r} not found")
        data[collection] = kept
        return store.commit(wid, _validated(data), f"delete {collection} {item_id}", if_match)


def create_warehouse_router(store: Store) -> APIRouter:
    r = APIRouter(prefix="/api/v3/warehouses", tags=["Warehouse builder"])
    # Specific paths first: the generic /{wid}/{collection} routes must not shadow them.
    _spec_routes(r, store)
    _view_routes(r, store)
    _read_routes(r, store)
    _edit_routes(r, store)
    return r


def attach_warehouse_routes(app: FastAPI, root: Path) -> Store:
    store = Store(root)
    app.include_router(create_warehouse_router(store))
    return store

"""Build a WarehouseSpec from the frozen V3 144x72 proposal documents (template "qoima-144x72").

Imported as-is: envelope, zones, ports, rack families and all 132 placed modules.
Not imported (yet): conveyor line and packing stations, so the derived traffic grid
treats the packing zone floor as open. Mapping choices are listed in MAPPING below.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from app.settings import repository_root
from app.warehouse_builder.models import Building, Module, Port, RackType, Rect, WarehouseSpec, Zone

SOURCE = Path("backend/data/v3-proposal/docs/v3/contract-proposals")
VEHICLE_CARGO = {"PALLET_LOAD", "HEAVY_BOX", "IBC", "DRUM", "LONG_BUNDLE"}
MAPPING = {
    "zone_kind": (
        "circulation->aisle, staging STAGE_IN_*->inbound, STAGE_OUT_*->outbound, else same"
    ),
    "rack_access": (
        "HEAVY and LONG need a forklift; SMALL, STANDARD, FLEX are walk; "
        "upper STANDARD/LONG levels are reserve served by forklift"
    ),
    "port_vehicle": "a port admits the forklift when it accepts pallet-class cargo",
}
FORKLIFT_FAMILIES = {"HEAVY", "LONG"}
RESERVE_UPPER = {"STANDARD", "LONG"}


def _load(name: str, root: Path) -> Any:
    return json.loads((root / SOURCE / name).read_text(encoding="utf-8"))


def _zone_kind(zone: dict[str, Any]) -> str:
    kind, zid = zone["kind"], zone["zone_id"]
    if kind == "circulation":
        return "aisle"
    if kind == "staging":
        return (
            "inbound"
            if zid.startswith("STAGE_IN")
            else "outbound"
            if zid.startswith("STAGE_OUT")
            else "buffer"
        )
    return kind if kind in {"storage", "reserve", "packing"} else "other"


def _rack_type(family: str, d: dict[str, Any]) -> RackType:
    return RackType(
        label=family,
        outer_xyz_m=tuple(d["outer"]),
        operating_height_m=d.get("operating_height"),
        deck_top_y_m=list(d["levels"]),
        bay_centres_x_m=list(d["bays"]),
        cell_usable_xyz_m=tuple(d["usable"]),
        front_clearance_m=0.05,
        cell_payload_kg=d["payload"],
        module_payload_kg=d["module_payload"],
        access="forklift" if family in FORKLIFT_FAMILIES else "walk",
        reserve_levels=list(range(2, len(d["levels"]) + 1)) if family in RESERVE_UPPER else [],
    )


def _port(p: dict[str, Any]) -> Port:
    return Port(
        port_id=p["port_id"],
        kind=p["direction"],
        pos_xz=(p["world_pos"][0], p["world_pos"][2]),
        width_m=p["clear_width_m"],
        vehicle=bool(VEHICLE_CARGO & set(p["allowed_cargo_archetype_ids"])),
    )


def v3_template(root: Path | None = None) -> WarehouseSpec:
    root = root or repository_root()
    envelope = _load("layout-v3.envelope.json", root)
    zones = _load("layout-v3.zones.json", root)["zones"]
    storage = _load("storage-slots-v3.json", root)
    ports = (
        _load("ports-v3.inbound.json", root)["ports"]
        + _load("ports-v3.outbound.json", root)["ports"]
    )

    rack_types = {f: _rack_type(f, d) for f, d in sorted(storage["module_definitions"].items())}
    extent = envelope["extent_m"]
    return WarehouseSpec(
        spec_id="qoima-144x72-v3",
        name="Qoima V3 144x72 (imported proposal)",
        building=Building(
            width_x_m=extent["x"], length_z_m=extent["z"], clear_height_m=extent["y"]
        ),
        rack_types=rack_types,
        zones=[
            Zone(
                zone_id=z["zone_id"],
                kind=_zone_kind(z),
                label=z.get("label", ""),
                rect=Rect(
                    min=tuple(z["floor_bounds_xz_m"]["min"]),
                    max=tuple(z["floor_bounds_xz_m"]["max"]),
                ),
            )
            for z in zones
        ],
        modules=[
            Module(
                module_id=m["module_id"],
                rack_type=m["family"],
                zone_id=m["zone_id"],
                pos_xz=(m["world_pos"][0], m["world_pos"][2]),
                yaw_rad=m["yaw_rad"],
            )
            for m in storage["modules"]
        ],
        ports=[_port(p) for p in ports],
    )

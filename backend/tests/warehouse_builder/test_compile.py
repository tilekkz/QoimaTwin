"""WarehouseSpec compiler: V3 round trip, hand-checked arithmetic and one test per issue code."""

from __future__ import annotations

import json
import math
from typing import Any

import pytest

from app.settings import repository_root
from app.warehouse_builder.compile import compile_warehouse, expand_modules, spec_hash
from app.warehouse_builder.models import WarehouseSpec
from app.warehouse_builder.v3_import import SOURCE, v3_template

RACK = {
    "outer_xyz_m": [2.0, 2.0, 1.0],
    "deck_top_y_m": [0.1, 1.1],
    "bay_centres_x_m": [-0.5, 0.5],
    "cell_usable_xyz_m": [0.9, 0.8, 0.9],
    "cell_payload_kg": 100,
    "module_payload_kg": 300,
    "access": "walk",
}
BOX = {
    "sku_id": "box",
    "unit_dims_xyz_m": [0.5, 0.5, 0.5],
    "unit_mass_kg": 10,
    "handling_unit_dims_xyz_m": [0.5, 0.5, 0.5],
    "handling_unit_mass_kg": 10,
}


V3 = tuple[dict[str, Any], dict[str, Any]]


def mod(mid: str, x: float, z: float, yaw: float = 0.0, rack: str = "R") -> dict[str, Any]:
    return {"module_id": mid, "rack_type": rack, "zone_id": "S", "pos_xz": [x, z], "yaw_rad": yaw}


def tiny(**changes: Any) -> WarehouseSpec:
    """20 x 10 m hall, one storage zone, one walk rack facing +Z, one port on the north wall."""
    base = {
        "spec_id": "tiny",
        "name": "tiny",
        "building": {"width_x_m": 20, "length_z_m": 10, "clear_height_m": 5},
        "rack_types": {"R": RACK},
        "zones": [{"zone_id": "S", "kind": "storage", "rect": {"min": [0, 0], "max": [20, 10]}}],
        "modules": [mod("M1", 10, 3)],
        "ports": [{"port_id": "P", "kind": "inbound", "pos_xz": [10, 10], "width_m": 3}],
        "skus": [BOX],
    }
    base.update(changes)
    return WarehouseSpec.model_validate(base)


def codes(spec: WarehouseSpec) -> set[str]:
    return {i["code"] for i in compile_warehouse(spec)["issues"]}


# --- V3 round trip ------------------------------------------------------------------------------


@pytest.fixture(scope="module")
def v3() -> V3:
    source = json.loads(
        (repository_root() / SOURCE / "storage-slots-v3.json").read_text(encoding="utf-8")
    )
    return source, compile_warehouse(v3_template())


def test_v3_counts_and_validity(v3: V3) -> None:
    source, compiled = v3
    assert len(compiled["modules"]) == len(source["modules"]) == 132
    assert len(compiled["slots"]) == len(source["slots"]) == 776
    assert compiled["valid"], compiled["issues"][:5]
    assert all(s["reachable"] for s in compiled["slots"])


def test_v3_every_slot_matches_source_geometry(v3: V3) -> None:
    source, compiled = v3
    ours = {s["slot_id"].replace("v3:module:", "v3:slot:"): s for s in compiled["slots"]}
    assert set(ours) == {s["slot_id"] for s in source["slots"]}
    for s in source["slots"]:
        o = ours[s["slot_id"]]
        for key in ("min", "max"):
            assert o["usable_bounds"][key] == pytest.approx(
                s["usable_bounds_world"][key], abs=1e-6
            ), s["slot_id"]
        assert o["bin_anchor"] == pytest.approx(s["bin_anchor"], abs=1e-6)
        assert o["usable_volume_m3"] == pytest.approx(s["usable_volume_m3"], abs=1e-9)
        assert o["reserve"] == s["reserve_only"], s["slot_id"]
        assert o["cell_payload_kg"] == s["max_payload_kg"]


def test_v3_module_bounds_and_volume(v3: V3) -> None:
    source, compiled = v3
    by_id = {m["module_id"]: m for m in compiled["modules"]}
    for m in source["modules"]:
        for key in ("min", "max"):
            assert by_id[m["module_id"]]["outer_bounds"][key] == pytest.approx(
                m["operating_bounds_world"][key], abs=1e-6
            )
    usable = sum(s["usable_volume_m3"] for s in source["slots"])
    assert compiled["volume"]["all"]["usable_volume_m3"] == pytest.approx(usable, abs=1e-6)
    assert compiled["volume"]["floor_area_m2"] == 144 * 72
    assert compiled["volume"]["gross_volume_m3"] == 144 * 72 * 8


def test_compile_is_deterministic() -> None:
    assert compile_warehouse(v3_template()) == compile_warehouse(v3_template())
    assert spec_hash(v3_template()) == spec_hash(v3_template())


# --- Arithmetic and traffic ---


def test_volume_and_fill_by_hand() -> None:
    c = compile_warehouse(tiny(stock=[{"sku_id": "box", "slot_id": "M1:L1:B1"}]))
    assert c["valid"], c["issues"]
    v = c["volume"]["all"]
    cell = 0.9 * 0.8 * 0.9
    assert v["slots"] == 4
    assert v["usable_volume_m3"] == pytest.approx(4 * cell)
    assert v["stock_volume_m3"] == pytest.approx(0.125)
    assert v["fill_ratio"] == pytest.approx(0.125 / (4 * cell), abs=1e-6)
    assert c["volume"]["rack_footprint_m2"] == 2.0
    assert c["volume"]["stock_mass_kg"] == 10


def test_slot_geometry_respects_yaw() -> None:
    c = compile_warehouse(tiny(modules=[mod("M1", 10, 5, math.pi / 2)]))
    slot = next(s for s in c["slots"] if s["slot_id"] == "M1:L1:B1")
    # yaw +90 deg: local front +Z becomes world +X and local bay x=-0.5 becomes world z=5.5
    assert slot["usable_bounds"]["max"][0] == pytest.approx(10 + 0.5 - 0.05)
    assert slot["bin_anchor"][2] == pytest.approx(5.5)


def test_distance_to_port_is_a_grid_path() -> None:
    slot = next(s for s in compile_warehouse(tiny())["slots"] if s["slot_id"] == "M1:L1:B1")
    straight = math.dist(slot["access_point_xz"], (10, 10))
    assert slot["reachable"]
    assert straight - 1.0 <= slot["distance_to_port_m"] <= straight * 1.2 + 1.0


def test_row_expansion_matches_explicit_modules() -> None:
    row = tiny(
        modules=[],
        rack_rows=[
            {
                "row_id": "row",
                "rack_type": "R",
                "zone_id": "S",
                "start_xz": [4, 3],
                "count": 3,
                "pitch_m": 2.0,
            }
        ],
    )
    expanded = expand_modules(row)
    assert [m.module_id for m, _ in expanded] == ["row:001", "row:002", "row:003"]
    assert [m.pos_xz for m, _ in expanded] == [(4, 3), (6, 3), (8, 3)]
    assert compile_warehouse(row)["valid"]


def test_narrow_aisle_blocks_forklift_but_not_people() -> None:
    """A rack faces a 1.5 m aisle closed by a wall of racks.

    Wide enough to walk, too narrow for the forklift.
    """
    wall = [mod(f"W{i}", 4 + 2 * i, 4.0) for i in range(7)]  # occupies z 3.5..4.5, x 3..17
    for access, reachable in (("walk", True), ("forklift", False)):
        spec = tiny(
            rack_types={"R": RACK, "T": {**RACK, "access": access}},
            modules=[mod("B", 10, 1.5, rack="T"), *wall],
        )
        c = compile_warehouse(spec)
        b = [s for s in c["slots"] if s["module_id"] == "B"]
        assert b and all(s["access"] == access and s["reachable"] is reachable for s in b), (
            access,
            b[0],
        )
        assert ("SLOT_UNREACHABLE" in {i["code"] for i in c["issues"]}) is not reachable


def test_walled_in_rack_is_unreachable_for_people_too() -> None:
    ring = [
        mod("N", 10, 6.0, math.pi),
        mod("Wl", 7.5, 4.5, math.pi / 2),
        mod("Wr", 12.5, 4.5, -math.pi / 2),
    ]
    spec = tiny(
        rack_types={"R": {**RACK, "outer_xyz_m": [3.0, 2.0, 1.0]}},
        modules=[mod("B", 10, 3.0), *ring],
    )
    unreachable = {
        i["entity"] for i in compile_warehouse(spec)["issues"] if i["code"] == "SLOT_UNREACHABLE"
    }
    assert {f"B:L{lv}:B{b}" for lv in (1, 2) for b in (1, 2)} <= unreachable


# --- One check per issue code --------------------------------------------------------------------


@pytest.mark.parametrize(
    ("change", "code"),
    [
        ({"modules": [mod("M1", 10, 3), mod("M2", 10.5, 3)]}, "MODULE_OVERLAP"),
        ({"modules": [mod("M1", 19.5, 3)]}, "MODULE_OUT_OF_BUILDING"),
        ({"modules": [mod("M1", 10, 3, rack="NOPE")]}, "UNKNOWN_RACK_TYPE"),
        ({"modules": [{**mod("M1", 10, 3), "zone_id": "X"}]}, "UNKNOWN_ZONE"),
        (
            {
                "zones": [
                    {"zone_id": "S", "kind": "storage", "rect": {"min": [0, 0], "max": [10, 10]}}
                ]
            },
            "MODULE_OUTSIDE_ZONE",
        ),
        (
            {
                "zones": [
                    {"zone_id": "S", "kind": "storage", "rect": {"min": [0, 0], "max": [20, 10]}},
                    {"zone_id": "T", "kind": "buffer", "rect": {"min": [5, 5], "max": [8, 8]}},
                ]
            },
            "ZONE_OVERLAP",
        ),
        (
            {
                "zones": [
                    {"zone_id": "S", "kind": "storage", "rect": {"min": [0, 0], "max": [25, 10]}}
                ]
            },
            "ZONE_OUT_OF_BUILDING",
        ),
        (
            {"building": {"width_x_m": 20, "length_z_m": 10, "clear_height_m": 1.5}},
            "MODULE_ABOVE_CLEAR_HEIGHT",
        ),
        ({"rack_types": {"R": {**RACK, "bay_centres_x_m": [-0.6, 0.6]}}}, "CELL_OUTSIDE_RACK"),
        ({"rack_types": {"R": {**RACK, "bay_centres_x_m": [-0.3, 0.3]}}}, "CELLS_OVERLAP"),
        ({"rack_types": {"R": {**RACK, "reserve_levels": [3]}}}, "UNKNOWN_LEVEL"),
        (
            {"ports": [{"port_id": "P", "kind": "inbound", "pos_xz": [10, 5], "width_m": 3}]},
            "PORT_NOT_ON_WALL",
        ),
        (
            {"ports": [{"port_id": "P", "kind": "inbound", "pos_xz": [10, 10], "width_m": 0.5}]},
            "PORT_TOO_NARROW",
        ),
        ({"ports": []}, "NO_PORTS"),
        (
            {
                "stations": [
                    {
                        "station_id": "ST",
                        "kind": "packing",
                        "pos_xz": [10, 3],
                        "footprint_xz_m": [1, 1],
                    }
                ]
            },
            "STATION_OVERLAP",
        ),
        (
            {
                "staff": [
                    {
                        "actor_id": "a",
                        "role": "picker",
                        "home_zone": "S",
                        "shift_start_s": 100,
                        "shift_end_s": 50,
                    }
                ]
            },
            "SHIFT_INVALID",
        ),
        (
            {
                "staff": [
                    {"actor_id": "a", "role": "picker", "home_zone": "S"},
                    {"actor_id": "a", "role": "packer", "home_zone": "S"},
                ]
            },
            "DUPLICATE_ID",
        ),
        (
            {"equipment": [{"equipment_id": "f1", "kind": "forklift", "home_zone": "NOWHERE"}]},
            "UNKNOWN_ZONE",
        ),
        ({"stock": [{"sku_id": "ghost", "slot_id": "M1:L1:B1"}]}, "STOCK_UNKNOWN_SKU"),
        ({"stock": [{"sku_id": "box", "slot_id": "M1:L9:B1"}]}, "STOCK_UNKNOWN_SLOT"),
        (
            {"stock": [{"sku_id": "box", "slot_id": "M1:L1:B1", "handling_units": 2}]},
            "STOCK_OVER_CELL_CAPACITY",
        ),
    ],
)
def test_issue_codes(change: dict[str, Any], code: str) -> None:
    assert code in codes(tiny(**change))


def test_stock_fit_payload_and_rack_rules() -> None:
    big = {
        "sku_id": "big",
        "unit_dims_xyz_m": [1, 1, 1],
        "unit_mass_kg": 150,
        "handling_unit_dims_xyz_m": [1, 1, 1],
        "handling_unit_mass_kg": 150,
        "rack_types": ["OTHER"],
    }
    found = codes(tiny(skus=[big], stock=[{"sku_id": "big", "slot_id": "M1:L1:B1"}]))
    assert {
        "STOCK_DOES_NOT_FIT",
        "STOCK_OVER_CELL_PAYLOAD",
        "STOCK_RACK_TYPE_NOT_ALLOWED",
        "UNKNOWN_RACK_TYPE",
    } <= found
    heavy = {**BOX, "sku_id": "h", "unit_mass_kg": 90, "handling_unit_mass_kg": 90}
    stock = [{"sku_id": "h", "slot_id": f"M1:L{lv}:B{b}"} for lv in (1, 2) for b in (1, 2)]
    assert "MODULE_OVER_PAYLOAD" in codes(tiny(skus=[heavy], stock=stock))  # 4 x 90 kg > 300 kg


def test_handling_unit_may_turn_90_degrees_to_fit() -> None:
    shallow = {**RACK, "cell_usable_xyz_m": [0.9, 0.8, 0.6]}
    deep = {**BOX, "sku_id": "d", "handling_unit_dims_xyz_m": [0.5, 0.5, 0.85]}  # fits only turned
    assert "STOCK_DOES_NOT_FIT" not in codes(
        tiny(rack_types={"R": shallow}, skus=[deep], stock=[{"sku_id": "d", "slot_id": "M1:L1:B1"}])
    )
    huge = {
        **BOX,
        "sku_id": "u",
        "handling_unit_dims_xyz_m": [0.95, 0.5, 0.85],
    }  # too big either way
    assert "STOCK_DOES_NOT_FIT" in codes(
        tiny(rack_types={"R": shallow}, skus=[huge], stock=[{"sku_id": "u", "slot_id": "M1:L1:B1"}])
    )

"""Bridge connecting Warehouse Builder specs to V3 travel metrics and slotting simulation."""

from __future__ import annotations

import math
from collections.abc import Mapping
from statistics import median
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from app.errors import InvalidInputError
from app.v3.slotting_planner import (
    SlottingCellSpec,
    SlottingPlan,
    SlottingSkuSpec,
    plan_slotting,
)
from app.warehouse_builder.compile import compile_warehouse
from app.warehouse_builder.models import WarehouseSpec

BRIDGE_SCHEMA_ID = "qoima.warehouse-v3-bridge.v1"
SLOTTING_PREVIEW_SCHEMA_ID = "qoima.warehouse-v3-slotting-preview.v1"


class SimulateSlottingRequest(BaseModel):
    """Parameters for previewing V3 slotting over a Warehouse Builder spec."""

    model_config = ConfigDict(extra="forbid")

    version: int | None = None
    sku_daily_picks: dict[str, float] | None = None
    walk_speed_mps: float = Field(default=1.25, gt=0.0)
    forklift_speed_mps: float = Field(default=2.6, gt=0.0)
    move_cost_s: float = Field(default=30.0, ge=0.0)
    swap_cost_s: float = Field(default=55.0, ge=0.0)
    max_moves: int = Field(default=20, ge=1, le=200)


def _round4(value: float) -> float:
    return round(float(value), 4)


def _project_bridged_slot(
    slot: dict[str, Any], *, walk_speed_mps: float, forklift_speed_mps: float
) -> tuple[dict[str, Any], float | None, bool]:
    access = str(slot["access"])
    speed = walk_speed_mps if access == "walk" else forklift_speed_mps
    dist_m = slot.get("distance_to_port_m")
    is_reachable = bool(slot["reachable"]) and isinstance(dist_m, (int, float))
    travel_time_s = (
        _round4(2.0 * float(dist_m) / speed) if is_reachable and dist_m is not None else None
    )
    entry = {
        "slot_id": slot["slot_id"],
        "module_id": slot["module_id"],
        "zone_id": slot["zone_id"],
        "rack_type": slot["rack_type"],
        "access": access,
        "reserve": bool(slot["reserve"]),
        "reachable": is_reachable,
        "distance_to_port_m": dist_m,
        "travel_time_s": travel_time_s,
        "usable_volume_m3": float(slot["usable_volume_m3"]),
        "stock": list(slot.get("stock", [])),
    }
    return entry, travel_time_s if is_reachable else None, bool(slot["reserve"])


def _summarize_travel_times(travel_times: list[float]) -> dict[str, float | int | None]:
    if not travel_times:
        return {"count": 0, "min_s": None, "median_s": None, "mean_s": None, "max_s": None}
    return {
        "count": len(travel_times),
        "min_s": _round4(min(travel_times)),
        "median_s": _round4(median(travel_times)),
        "mean_s": _round4(sum(travel_times) / len(travel_times)),
        "max_s": _round4(max(travel_times)),
    }


def build_v3_layout_bridge(
    spec: WarehouseSpec,
    *,
    walk_speed_mps: float = 1.25,
    forklift_speed_mps: float = 2.6,
) -> dict[str, Any]:
    """Compile a WarehouseSpec and project port distances into V3 travel metrics."""
    if walk_speed_mps <= 0.0 or forklift_speed_mps <= 0.0:
        raise InvalidInputError("walk_speed_mps and forklift_speed_mps must be > 0")
    compiled = compile_warehouse(spec)
    bridged_slots: list[dict[str, Any]] = []
    travel_times: list[float] = []
    pick_face_count = 0
    reserve_count = 0
    for slot in compiled["slots"]:
        entry, travel_time_s, is_reserve = _project_bridged_slot(
            slot, walk_speed_mps=walk_speed_mps, forklift_speed_mps=forklift_speed_mps
        )
        bridged_slots.append(entry)
        if travel_time_s is not None:
            travel_times.append(travel_time_s)
        reserve_count += int(is_reserve)
        pick_face_count += int(not is_reserve)
    return {
        "schema_id": BRIDGE_SCHEMA_ID,
        "spec_id": compiled["spec_id"],
        "spec_sha256": compiled["spec_sha256"],
        "valid": compiled["valid"],
        "issues": compiled["issues"],
        "reachable_slot_count": len(travel_times),
        "unreachable_slot_count": len(bridged_slots) - len(travel_times),
        "pick_face_count": pick_face_count,
        "reserve_count": reserve_count,
        "travel_time_summary": _summarize_travel_times(travel_times),
        "traffic": compiled["traffic"],
        "zones": [{"zone_id": z.zone_id, "kind": z.kind, "label": z.label} for z in spec.zones],
        "ports": compiled["ports"],
        "slots": bridged_slots,
    }


def _collect_pick_slotting_inputs(
    spec: WarehouseSpec,
    pick_slots: list[dict[str, Any]],
    picks_map: Mapping[str, float],
) -> tuple[list[SlottingSkuSpec], list[SlottingCellSpec]]:
    skus_by_id = {sku.sku_id: sku for sku in spec.skus}
    primary_slot_for_sku: dict[str, str] = {}
    sku_units: dict[str, float] = {}
    cell_occupied_sku: dict[str, str | None] = {}
    for slot in pick_slots:
        slot_id, stock_lines = str(slot["slot_id"]), slot["stock"]
        if not stock_lines:
            cell_occupied_sku[slot_id] = None
            continue
        lead = max(stock_lines, key=lambda item: int(item.get("handling_units", 0)))
        sku_id = str(lead["sku_id"])
        hu_count = float(lead.get("handling_units", 0))
        up_hu = float(skus_by_id[sku_id].units_per_handling_unit) if sku_id in skus_by_id else 1.0
        sku_units[sku_id] = sku_units.get(sku_id, 0.0) + max(0.0, hu_count * up_hu)
        cell_occupied_sku[slot_id] = sku_id if sku_id not in primary_slot_for_sku else None
        primary_slot_for_sku.setdefault(sku_id, slot_id)
    cell_specs = [
        SlottingCellSpec(
            cell_id=str(s["slot_id"]),
            zone=str(s["zone_id"]),
            travel_time_s=float(s["travel_time_s"]),
            capacity_m3=max(0.01, float(s["usable_volume_m3"])),
            occupied_sku_id=cell_occupied_sku[str(s["slot_id"])],
            is_pick_face=True,
        )
        for s in pick_slots
    ]
    slot_vol = {c.cell_id: c.capacity_m3 for c in cell_specs}
    sku_specs: list[SlottingSkuSpec] = []
    for sku_id, slot_id in sorted(primary_slot_for_sku.items()):
        sku_def = skus_by_id.get(sku_id)
        raw_vol = math.prod(sku_def.handling_unit_dims_xyz_m) if sku_def is not None else 0.1
        unit_vol = max(1e-4, min(float(raw_vol), slot_vol[slot_id]))
        sku_specs.append(
            SlottingSkuSpec(
                sku_id=sku_id,
                daily_picks=max(0.0, float(picks_map.get(sku_id, 10.0))),
                unit_volume_m3=unit_vol,
                stock_units=sku_units.get(sku_id, 1.0),
            )
        )
    return sku_specs, cell_specs


def _empty_slotting_plan() -> SlottingPlan:
    return SlottingPlan(
        status="no-op",
        moves=(),
        move_to_free_count=0,
        swap_count=0,
        surrogate_spearman=1.0,
        total_gross_saving_s=0.0,
        total_relocation_cost_s=0.0,
        total_net_gain_s=0.0,
        baseline_cost_s=0.0,
        planned_cost_s=0.0,
        reason="Warehouse has no stocked pick-face SKUs",
    )


def simulate_warehouse_slotting(
    spec: WarehouseSpec,
    *,
    sku_daily_picks: Mapping[str, float] | None = None,
    walk_speed_mps: float = 1.25,
    forklift_speed_mps: float = 2.6,
    move_cost_s: float = 30.0,
    swap_cost_s: float = 55.0,
    max_moves: int = 20,
) -> dict[str, Any]:
    """Run V3 slotting planner directly over a Warehouse Builder spec."""
    bridge = build_v3_layout_bridge(
        spec, walk_speed_mps=walk_speed_mps, forklift_speed_mps=forklift_speed_mps
    )
    pick_slots = [
        s
        for s in bridge["slots"]
        if s["reachable"] and s["travel_time_s"] is not None and not s["reserve"]
    ]
    sku_specs, cell_specs = _collect_pick_slotting_inputs(spec, pick_slots, sku_daily_picks or {})
    plan = (
        _empty_slotting_plan()
        if not sku_specs
        else plan_slotting(
            sku_specs,
            cell_specs,
            move_cost_s=move_cost_s,
            swap_cost_s=swap_cost_s,
            max_moves=max_moves,
        )
    )
    return {
        "schema_id": SLOTTING_PREVIEW_SCHEMA_ID,
        "spec_id": bridge["spec_id"],
        "spec_sha256": bridge["spec_sha256"],
        "valid": bridge["valid"],
        "reachable_pick_faces": len(pick_slots),
        "stocked_skus": len(sku_specs),
        "travel_time_summary": bridge["travel_time_summary"],
        "slotting_plan": plan.model_dump(mode="json"),
    }


__all__ = [
    "BRIDGE_SCHEMA_ID",
    "SLOTTING_PREVIEW_SCHEMA_ID",
    "SimulateSlottingRequest",
    "build_v3_layout_bridge",
    "simulate_warehouse_slotting",
]

"""WarehouseSpec v1: the editable description of a warehouse twin.

Units are metres, kilograms and seconds. Runtime axes: X across, Y up, Z along; the
origin is the minimum floor corner. A module's local +Z is its front (the aisle side);
world = pos + (x*cos(yaw) + z*sin(yaw), y, -x*sin(yaw) + z*cos(yaw)), the same
transform the V3 storage generator uses, so V3 layouts import without conversion.

Everything here is authored input. Slots, volumes, traffic grids and reachability
are derived by compile.py and never stored in the spec.
"""

from __future__ import annotations

import math
from typing import Annotated, Final, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints

SCHEMA_ID: Final = "qoima.warehouse-spec.v1"

Id = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$")]
Real = Annotated[float, Field(allow_inf_nan=False)]
Positive = Annotated[float, Field(gt=0, allow_inf_nan=False)]
NonNegative = Annotated[float, Field(ge=0, allow_inf_nan=False)]
XZ = tuple[Real, Real]
Size3 = tuple[Positive, Positive, Positive]


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Rect(Model):
    min: XZ
    max: XZ


def _ordered(rect: Rect) -> Rect:
    if not (rect.min[0] < rect.max[0] and rect.min[1] < rect.max[1]):
        raise ValueError("rect min must be strictly below max on X and Z")
    return rect


OrderedRect = Annotated[Rect, AfterValidator(_ordered)]


class Building(Model):
    width_x_m: Positive
    length_z_m: Positive
    clear_height_m: Positive


class RackType(Model):
    """One storage module family; cells are every level x bay combination."""

    label: str = ""
    outer_xyz_m: Size3
    operating_height_m: Positive | None = None
    deck_top_y_m: Annotated[list[NonNegative], Field(min_length=1)]
    bay_centres_x_m: Annotated[list[Real], Field(min_length=1)]
    cell_usable_xyz_m: Size3
    front_clearance_m: NonNegative = 0.05
    cell_payload_kg: Positive
    module_payload_kg: Positive
    max_handling_units_per_cell: Annotated[int, Field(ge=1)] = 1
    access: Literal["walk", "forklift"]
    reserve_levels: list[Annotated[int, Field(ge=1)]] = []
    reserve_access: Literal["walk", "forklift"] = "forklift"


ZoneKind = Literal[
    "storage",
    "reserve",
    "inbound",
    "outbound",
    "packing",
    "buffer",
    "charging",
    "office",
    "aisle",
    "other",
]


class Zone(Model):
    zone_id: Id
    kind: ZoneKind
    label: str = ""
    rect: OrderedRect


class Module(Model):
    module_id: Id
    rack_type: Id
    zone_id: Id
    pos_xz: XZ
    yaw_rad: Real = 0.0


class RackRow(Model):
    """count modules from start_xz, spaced pitch_m along direction_rad (0 = +X, pi/2 = +Z)."""

    row_id: Id
    rack_type: Id
    zone_id: Id
    start_xz: XZ
    count: Annotated[int, Field(ge=1, le=500)]
    pitch_m: Positive
    direction_rad: Real = 0.0
    yaw_rad: Real = 0.0


class Port(Model):
    port_id: Id
    kind: Literal["inbound", "outbound"]
    pos_xz: XZ
    width_m: Positive
    vehicle: bool = True


class Station(Model):
    station_id: Id
    kind: Literal["packing", "induction", "charging", "conveyor", "workcell", "other"]
    zone_id: Id | None = None
    pos_xz: XZ
    yaw_rad: Real = 0.0
    footprint_xz_m: tuple[Positive, Positive]
    height_m: Positive = 1.0
    blocks_traffic: bool = True


class StaffMember(Model):
    actor_id: Id
    role: Literal["picker", "packer", "receiver", "shipper", "driver", "supervisor", "other"]
    name: str = ""
    home_zone: Id
    shift_start_s: NonNegative = 0
    shift_end_s: Positive = 8 * 3600


class Equipment(Model):
    equipment_id: Id
    kind: Literal["forklift", "amr", "agv", "arm", "drone", "charger", "cart", "other"]
    home_zone: Id
    model_asset: str = ""


class Sku(Model):
    sku_id: Id
    label: str = ""
    unit_dims_xyz_m: Size3
    unit_mass_kg: Positive
    handling_unit_dims_xyz_m: Size3
    handling_unit_mass_kg: Positive
    units_per_handling_unit: Annotated[int, Field(ge=1)] = 1
    rack_types: list[Id] = []


class StockLine(Model):
    sku_id: Id
    slot_id: Id
    handling_units: Annotated[int, Field(ge=1)] = 1


class Traffic(Model):
    """Clearance radii for the derived traffic grids (body half-width + safety margin)."""

    grid_m: Annotated[float, Field(ge=0.1, le=1.0)] = 0.25
    walk_radius_m: Positive = 0.4
    forklift_radius_m: Positive = 1.0
    access_reach_m: Positive = 1.2


class WarehouseSpec(Model):
    schema_id: Literal["qoima.warehouse-spec.v1"] = SCHEMA_ID
    spec_id: Id
    name: str
    building: Building
    rack_types: dict[Id, RackType] = {}
    zones: list[Zone] = []
    modules: list[Module] = []
    rack_rows: list[RackRow] = []
    ports: list[Port] = []
    stations: list[Station] = []
    staff: list[StaffMember] = []
    equipment: list[Equipment] = []
    skus: list[Sku] = []
    stock: list[StockLine] = []
    traffic: Traffic = Traffic()


def world(
    local: tuple[float, float, float], pos: tuple[float, float], yaw: float
) -> tuple[float, float, float]:
    x, y, z = local
    c, s = math.cos(yaw), math.sin(yaw)
    return (pos[0] + x * c + z * s, y, pos[1] - x * s + z * c)

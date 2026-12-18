"""Derive everything measurable from a WarehouseSpec: modules, slots, traffic, volume, issues.

Deterministic and pure: the same spec always yields the same result. Nothing here is
estimated or invented; every number is geometry or arithmetic over the authored spec.

Traffic model (documented assumption, not a vendor rule): the floor is rasterised at
traffic.grid_m. A cell is free for a mode when its centre is farther than the mode's
clearance radius from every blocking footprint and from the building walls. Free cells
are 8-connected (diagonals only when both side cells are free). A slot is reachable
when the access point in front of its bay, at the mode's radius from the rack face,
lies near a free cell connected to a port open to that mode. Distances are grid
shortest paths (Dijkstra, step g or g*sqrt(2)) to the nearest such port.
"""

from __future__ import annotations

import hashlib
import heapq
import itertools
import math
from collections import Counter, defaultdict
from typing import Any

import numpy as np

from app.storage.canonical_json import canonical_bytes
from app.warehouse_builder.models import Module, Port, RackType, Sku, WarehouseSpec, world

EPS = 1e-6
Issue = dict[str, Any]
Poly = list[tuple[float, float]]


def spec_hash(spec: WarehouseSpec) -> str:
    return hashlib.sha256(canonical_bytes(spec.model_dump(mode="json"))).hexdigest()


def expand_modules(spec: WarehouseSpec) -> list[tuple[Module, str]]:
    """Explicit modules plus rack rows unrolled as <row_id>:<nnn>, in authored order."""
    out = [(m, "module") for m in spec.modules]
    for row in spec.rack_rows:
        dx, dz = math.cos(row.direction_rad), math.sin(row.direction_rad)
        for i in range(row.count):
            pos = (row.start_xz[0] + i * row.pitch_m * dx, row.start_xz[1] + i * row.pitch_m * dz)
            out.append(
                (
                    Module(
                        module_id=f"{row.row_id}:{i + 1:03d}",
                        rack_type=row.rack_type,
                        zone_id=row.zone_id,
                        pos_xz=pos,
                        yaw_rad=row.yaw_rad,
                    ),
                    f"row:{row.row_id}",
                )
            )
    return out


def _corners(pos: tuple[float, float], yaw: float, w: float, d: float) -> Poly:
    pts = [
        world((sx * w / 2, 0, sz * d / 2), pos, yaw)
        for sx, sz in ((-1, -1), (1, -1), (1, 1), (-1, 1))
    ]
    return [(p[0], p[2]) for p in pts]


def overlap(a: Poly, b: Poly) -> bool:
    """Separating-axis test for convex quads; touching edges do not count as overlap."""
    for poly in (a, b):
        for i in range(4):
            (x1, z1), (x2, z2) = poly[i], poly[(i + 1) % 4]
            nx, nz = z1 - z2, x2 - x1
            tol = EPS * math.hypot(nx, nz)
            pa = [nx * x + nz * z for x, z in a]
            pb = [nx * x + nz * z for x, z in b]
            if max(pa) <= min(pb) + tol or max(pb) <= min(pa) + tol:
                return False
    return True


def _round(v: float) -> float:
    return round(v, 6)


def _box(
    lo: tuple[float, float, float],
    hi: tuple[float, float, float],
    pos: tuple[float, float],
    yaw: float,
) -> dict[str, list[float]]:
    pts = [
        world((x, y, z), pos, yaw)
        for x in (lo[0], hi[0])
        for y in (lo[1], hi[1])
        for z in (lo[2], hi[2])
    ]
    return {
        "min": [_round(min(p[i] for p in pts)) for i in range(3)],
        "max": [_round(max(p[i] for p in pts)) for i in range(3)],
    }


def _rect_distance(X: np.ndarray, Z: np.ndarray, poly: Poly) -> np.ndarray:
    """Euclidean distance from points to a rotated rectangle (0 inside)."""
    (x0, z0), (x1, z1), _, (x3, z3) = poly
    ux, uz, vx, vz = x1 - x0, z1 - z0, x3 - x0, z3 - z0
    lu, lv = math.hypot(ux, uz), math.hypot(vx, vz)
    dx, dz = X - x0, Z - z0
    s = (dx * ux + dz * uz) / lu
    t = (dx * vx + dz * vz) / lv
    return np.hypot(np.maximum(np.maximum(-s, s - lu), 0), np.maximum(np.maximum(-t, t - lv), 0))


class Grid:
    """Clearance-inflated occupancy grid for one traffic mode."""

    def __init__(self, spec: WarehouseSpec, obstacles: list[Poly], radius: float):
        g = spec.traffic.grid_m
        self.g, self.radius = g, radius
        self.nx = max(1, math.ceil(spec.building.width_x_m / g))
        self.nz = max(1, math.ceil(spec.building.length_z_m / g))
        X, Z = np.meshgrid(
            (np.arange(self.nx) + 0.5) * g, (np.arange(self.nz) + 0.5) * g, indexing="ij"
        )
        free = (
            (radius <= X)
            & (spec.building.width_x_m - radius >= X)
            & (radius <= Z)
            & (spec.building.length_z_m - radius >= Z)
        )
        for poly in obstacles:
            px, pz = [p[0] for p in poly], [p[1] for p in poly]
            i0, i1 = (
                max(0, int((min(px) - radius) / g)),
                min(self.nx, int((max(px) + radius) / g) + 1),
            )
            k0, k1 = (
                max(0, int((min(pz) - radius) / g)),
                min(self.nz, int((max(pz) + radius) / g) + 1),
            )
            if i0 < i1 and k0 < k1:
                free[i0:i1, k0:k1] &= (
                    _rect_distance(X[i0:i1, k0:k1], Z[i0:i1, k0:k1], poly) > radius
                )
        self.free = free

    def nearest_free(self, x: float, z: float, within: float) -> tuple[int, int] | None:
        """Free cell whose centre is closest to (x, z), at most `within` metres away."""
        steps = int(within / self.g) + 1
        ci, ck = int(x // self.g), int(z // self.g)
        best: tuple[float, int, int] | None = None
        for i in range(max(0, ci - steps), min(self.nx, ci + steps + 1)):
            for k in range(max(0, ck - steps), min(self.nz, ck + steps + 1)):
                if self.free[i, k]:
                    d = math.hypot((i + 0.5) * self.g - x, (k + 0.5) * self.g - z)
                    if d <= within and (best is None or (d, i, k) < best):
                        best = (d, i, k)
        return None if best is None else (best[1], best[2])

    def distances(self, sources: list[tuple[int, int]]) -> np.ndarray:
        """Multi-source Dijkstra over free cells; inf where unreachable."""
        dist = np.full((self.nx, self.nz), np.inf)
        heap = [(0.0, i, k) for i, k in sorted(set(sources))]
        for _, i, k in heap:
            dist[i, k] = 0.0
        heapq.heapify(heap)
        g, free, diag = self.g, self.free, self.g * math.sqrt(2)
        nx, nz = self.nx, self.nz
        while heap:
            d, i, k = heapq.heappop(heap)
            if d > dist[i, k]:
                continue
            for di, dk in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                a, b = i + di, k + dk
                if not (0 <= a < nx and 0 <= b < nz) or not free[a, b]:
                    continue
                if di and dk and not (free[a, k] and free[i, b]):
                    continue
                nd = d + (diag if di and dk else g)
                if nd < dist[a, b] - EPS:
                    dist[a, b] = nd
                    heapq.heappush(heap, (nd, a, b))
        return dist


def compile_warehouse(spec: WarehouseSpec) -> dict[str, Any]:
    b = _Build(spec)
    b.check_ids()
    b.check_rack_types()
    b.check_zones()
    b.place_modules()
    b.place_stations()
    grids, dist = b.traffic()
    b.check_people()
    b.place_stock()
    b.issues.sort(key=lambda i: (i["severity"] != "error", i["code"], i["entity"]))
    return {
        "schema_id": "qoima.warehouse-compiled.v1",
        "spec_id": spec.spec_id,
        "spec_sha256": spec_hash(spec),
        "modules": b.modules,
        "slots": b.slots,
        "stations": b.stations,
        "ports": b.ports,
        "traffic": {
            mode: {
                "grid_m": g.g,
                "clearance_radius_m": g.radius,
                "nx": g.nx,
                "nz": g.nz,
                "free_cells": int(g.free.sum()),
                "reachable_cells": int(np.isfinite(dist[mode]).sum()),
            }
            for mode, g in grids.items()
        },
        "volume": _volume(spec, b.modules, b.slots),
        "issues": b.issues,
        "valid": not any(i["severity"] == "error" for i in b.issues),
    }


class _Build:
    """One compilation pass; each method is one stage and appends to `issues`."""

    def __init__(self, spec: WarehouseSpec):
        self.spec = spec
        self.issues: list[Issue] = []
        self.W, self.L = spec.building.width_x_m, spec.building.length_z_m
        self.zones = {z.zone_id: z for z in spec.zones}
        self.expanded = expand_modules(spec)
        self.modules: list[dict[str, Any]] = []
        self.slots: list[dict[str, Any]] = []
        self.stations: list[dict[str, Any]] = []
        self.ports: list[dict[str, Any]] = []
        self.footprints: list[tuple[str, Poly]] = []
        self.station_polys: list[tuple[str, Poly]] = []
        self.fronts: dict[str, tuple[float, float, tuple[float, float], float]] = {}

    def issue(
        self, code: str, entity: str, message: str, severity: str = "error", **values: Any
    ) -> None:
        self.issues.append(
            {"code": code, "severity": severity, "entity": entity, "message": message, **values}
        )

    def inside(self, poly: Poly) -> bool:
        return all(-EPS <= x <= self.W + EPS and -EPS <= z <= self.L + EPS for x, z in poly)

    def dupes(self, kind: str, ids: list[str]) -> None:
        for sid, n in sorted(Counter(ids).items()):
            if n > 1:
                self.issue("DUPLICATE_ID", sid, f"{kind} id used {n} times", kind=kind)

    def check_ids(self) -> None:
        s = self.spec
        self.dupes("zone", [z.zone_id for z in s.zones])
        self.dupes("module", [m.module_id for m, _ in self.expanded])
        self.dupes("port", [p.port_id for p in s.ports])
        self.dupes("station", [st.station_id for st in s.stations])
        self.dupes("staff", [a.actor_id for a in s.staff])
        self.dupes("equipment", [e.equipment_id for e in s.equipment])
        self.dupes("sku", [k.sku_id for k in s.skus])

    def check_rack_types(self) -> None:
        """Cells must fit inside the module and must not overlap each other."""
        for tid, rdef in sorted(self.spec.rack_types.items()):
            w, h, d = rdef.outer_xyz_m
            top = rdef.operating_height_m or h
            ux, uy, uz = rdef.cell_usable_xyz_m
            if any(abs(b) + ux / 2 > w / 2 + EPS for b in rdef.bay_centres_x_m):
                self.issue("CELL_OUTSIDE_RACK", tid, "a bay cell sticks out of the rack width")
            if uz + rdef.front_clearance_m > d + EPS:
                self.issue(
                    "CELL_OUTSIDE_RACK", tid, "cell depth plus front clearance exceeds rack depth"
                )
            if max(rdef.deck_top_y_m) + uy > top + EPS:
                self.issue(
                    "CELL_OUTSIDE_RACK", tid, "top level cell is higher than the rack", top_m=top
                )
            bays, levels = sorted(rdef.bay_centres_x_m), sorted(rdef.deck_top_y_m)
            if any(b2 - b1 < ux - EPS for b1, b2 in itertools.pairwise(bays)):
                self.issue("CELLS_OVERLAP", tid, "neighbouring bays overlap")
            if any(l2 - l1 < uy - EPS for l1, l2 in itertools.pairwise(levels)):
                self.issue("CELLS_OVERLAP", tid, "neighbouring levels overlap")
            if any(lv > len(rdef.deck_top_y_m) for lv in rdef.reserve_levels):
                self.issue("UNKNOWN_LEVEL", tid, "reserve level beyond the rack's levels")

    def check_zones(self) -> None:
        for z in self.spec.zones:
            if (
                z.rect.min[0] < -EPS
                or z.rect.min[1] < -EPS
                or z.rect.max[0] > self.W + EPS
                or z.rect.max[1] > self.L + EPS
            ):
                self.issue("ZONE_OUT_OF_BUILDING", z.zone_id, "zone rectangle leaves the building")
        zs = sorted(self.spec.zones, key=lambda z: z.zone_id)
        for i, a in enumerate(zs):
            for b in zs[i + 1 :]:
                if (
                    min(a.rect.max[0], b.rect.max[0]) - max(a.rect.min[0], b.rect.min[0]) > EPS
                    and min(a.rect.max[1], b.rect.max[1]) - max(a.rect.min[1], b.rect.min[1]) > EPS
                ):
                    self.issue("ZONE_OVERLAP", f"{a.zone_id}|{b.zone_id}", "zones overlap")

    def place_modules(self) -> None:
        for m, source in self.expanded:
            rt = self.spec.rack_types.get(m.rack_type)
            if rt is None:
                self.issue(
                    "UNKNOWN_RACK_TYPE", m.module_id, f"rack type {m.rack_type!r} is not defined"
                )
                continue
            w, h, d = rt.outer_xyz_m
            top = rt.operating_height_m or h
            poly = _corners(m.pos_xz, m.yaw_rad, w, d)
            self.footprints.append((m.module_id, poly))
            self.check_module(m, poly, top)
            zone = self.zones.get(m.zone_id)
            self.modules.append(
                {
                    "module_id": m.module_id,
                    "rack_type": m.rack_type,
                    "zone_id": m.zone_id,
                    "source": source,
                    "pos_xz": [_round(m.pos_xz[0]), _round(m.pos_xz[1])],
                    "yaw_rad": _round(m.yaw_rad % math.tau),
                    "footprint_xz": [[_round(x), _round(z)] for x, z in poly],
                    "outer_bounds": _box(
                        (-w / 2, 0, -d / 2), (w / 2, top, d / 2), m.pos_xz, m.yaw_rad
                    ),
                    "footprint_m2": _round(w * d),
                    "module_payload_kg": rt.module_payload_kg,
                }
            )
            self.add_slots(m, rt, bool(zone and zone.kind == "reserve"))
        self.dupes("slot", [s["slot_id"] for s in self.slots])
        for i, (ida, pa) in enumerate(self.footprints):
            for idb, pb in self.footprints[i + 1 :]:
                if overlap(pa, pb):
                    self.issue("MODULE_OVERLAP", f"{ida}|{idb}", "module footprints overlap")

    def check_module(self, m: Module, poly: Poly, top: float) -> None:
        if m.zone_id not in self.zones:
            self.issue("UNKNOWN_ZONE", m.module_id, f"zone {m.zone_id!r} is not defined")
        if not self.inside(poly):
            self.issue(
                "MODULE_OUT_OF_BUILDING", m.module_id, "module footprint leaves the building"
            )
        if top > self.spec.building.clear_height_m + EPS:
            self.issue(
                "MODULE_ABOVE_CLEAR_HEIGHT",
                m.module_id,
                "module is taller than the clear height",
                height_m=top,
            )
        zone = self.zones.get(m.zone_id)
        if zone and not all(
            zone.rect.min[0] - EPS <= x <= zone.rect.max[0] + EPS
            and zone.rect.min[1] - EPS <= z <= zone.rect.max[1] + EPS
            for x, z in poly
        ):
            self.issue(
                "MODULE_OUTSIDE_ZONE", m.module_id, f"module footprint leaves zone {m.zone_id}"
            )

    def add_slots(self, m: Module, rt: RackType, reserve_zone: bool) -> None:
        d = rt.outer_xyz_m[2]
        ux, uy, uz = rt.cell_usable_xyz_m
        front = d / 2 - rt.front_clearance_m
        for bi, bx in enumerate(rt.bay_centres_x_m, 1):
            for li, y0 in enumerate(rt.deck_top_y_m, 1):
                reserve = reserve_zone or li in rt.reserve_levels
                sid = f"{m.module_id}:L{li}:B{bi}"
                self.fronts[sid] = (bx, d / 2, m.pos_xz, m.yaw_rad)
                anchor = world((bx, y0, front - uz / 2), m.pos_xz, m.yaw_rad)
                self.slots.append(
                    {
                        "slot_id": sid,
                        "module_id": m.module_id,
                        "zone_id": m.zone_id,
                        "rack_type": m.rack_type,
                        "level": li,
                        "bay": bi,
                        "usable_dimensions_xyz_m": list(rt.cell_usable_xyz_m),
                        "usable_bounds": _box(
                            (bx - ux / 2, y0, front - uz),
                            (bx + ux / 2, y0 + uy, front),
                            m.pos_xz,
                            m.yaw_rad,
                        ),
                        "usable_volume_m3": _round(ux * uy * uz),
                        "bin_anchor": [_round(v) for v in anchor],
                        "cell_payload_kg": rt.cell_payload_kg,
                        "max_handling_units": rt.max_handling_units_per_cell,
                        "reserve": reserve,
                        "access": rt.reserve_access if reserve else rt.access,
                    }
                )

    def place_stations(self) -> None:
        for st in self.spec.stations:
            poly = _corners(st.pos_xz, st.yaw_rad, *st.footprint_xz_m)
            sid = st.station_id
            if st.zone_id is not None and st.zone_id not in self.zones:
                self.issue("UNKNOWN_ZONE", sid, f"zone {st.zone_id!r} is not defined")
            if not self.inside(poly):
                self.issue("STATION_OUT_OF_BUILDING", sid, "station footprint leaves the building")
            if st.blocks_traffic:
                for mid, mp in self.footprints:
                    if overlap(poly, mp):
                        self.issue("STATION_OVERLAP", f"{sid}|{mid}", "station overlaps a module")
                for other, sp in self.station_polys:
                    if overlap(poly, sp):
                        self.issue("STATION_OVERLAP", f"{sid}|{other}", "stations overlap")
                self.station_polys.append((sid, poly))
            self.stations.append(
                {
                    "station_id": sid,
                    "kind": st.kind,
                    "zone_id": st.zone_id,
                    "footprint_xz": [[_round(x), _round(z)] for x, z in poly],
                    "height_m": st.height_m,
                    "blocks_traffic": st.blocks_traffic,
                }
            )

    def traffic(self) -> tuple[dict[str, Grid], dict[str, np.ndarray]]:
        tr = self.spec.traffic
        obstacles = [p for _, p in self.footprints] + [p for _, p in self.station_polys]
        grids = {
            "walk": Grid(self.spec, obstacles, tr.walk_radius_m),
            "forklift": Grid(self.spec, obstacles, tr.forklift_radius_m),
        }
        sources: dict[str, list[tuple[int, int]]] = {"walk": [], "forklift": []}
        for p in self.spec.ports:
            self.place_port(p, grids, sources)
        if not self.spec.ports:
            self.issue(
                "NO_PORTS", self.spec.spec_id, "the warehouse has no ports, nothing is reachable"
            )
        dist = {mode: grids[mode].distances(sources[mode]) for mode in grids}
        for s in self.slots:
            bx, half_d, pos, yaw = self.fronts[s["slot_id"]]
            grid = grids[s["access"]]
            ax, _, az = world((bx, 0, half_d + grid.radius + grid.g / 2), pos, yaw)
            cell = grid.nearest_free(ax, az, tr.access_reach_m)
            d = float(dist[s["access"]][cell]) if cell is not None else math.inf
            s["access_point_xz"] = [_round(ax), _round(az)]
            s["reachable"] = math.isfinite(d)
            s["distance_to_port_m"] = _round(d) if math.isfinite(d) else None
            if not s["reachable"]:
                self.issue(
                    "SLOT_UNREACHABLE",
                    s["slot_id"],
                    f"no {s['access']} path from a port to this cell",
                    access=s["access"],
                )
        return grids, dist

    def place_port(
        self, p: Port, grids: dict[str, Grid], sources: dict[str, list[tuple[int, int]]]
    ) -> None:
        tr = self.spec.traffic
        wall = min(p.pos_xz[0], self.W - p.pos_xz[0], p.pos_xz[1], self.L - p.pos_xz[1])
        if wall > 0.5 + EPS:
            self.issue(
                "PORT_NOT_ON_WALL",
                p.port_id,
                "port is not on a building wall",
                distance_m=_round(wall),
            )
        if p.width_m < 2 * tr.walk_radius_m:
            self.issue("PORT_TOO_NARROW", p.port_id, "port is narrower than a walking person needs")
        elif p.vehicle and p.width_m < 2 * tr.forklift_radius_m:
            self.issue("PORT_TOO_NARROW", p.port_id, "port is narrower than the forklift clearance")
        open_to: list[str] = []
        for mode, grid in grids.items():
            if mode == "forklift" and not p.vehicle:
                continue
            cell = grid.nearest_free(p.pos_xz[0], p.pos_xz[1], grid.radius + 1.0)
            if cell is None:
                self.issue("PORT_BLOCKED", p.port_id, f"no free {mode} floor at the port")
            else:
                sources[mode].append(cell)
                open_to.append(mode)
        self.ports.append(
            {
                "port_id": p.port_id,
                "kind": p.kind,
                "vehicle": p.vehicle,
                "pos_xz": list(p.pos_xz),
                "open_to": open_to,
            }
        )

    def check_people(self) -> None:
        for person in self.spec.staff:
            if person.home_zone not in self.zones:
                self.issue(
                    "UNKNOWN_ZONE",
                    person.actor_id,
                    f"home zone {person.home_zone!r} is not defined",
                )
            if person.shift_end_s <= person.shift_start_s:
                self.issue("SHIFT_INVALID", person.actor_id, "shift ends before it starts")
        for e in self.spec.equipment:
            if e.home_zone not in self.zones:
                self.issue(
                    "UNKNOWN_ZONE", e.equipment_id, f"home zone {e.home_zone!r} is not defined"
                )
        for item in self.spec.skus:
            for t in item.rack_types:
                if t not in self.spec.rack_types:
                    self.issue(
                        "UNKNOWN_RACK_TYPE", item.sku_id, f"allowed rack type {t!r} is not defined"
                    )

    def place_stock(self) -> None:
        skus = {k.sku_id: k for k in self.spec.skus}
        by_slot = {s["slot_id"]: s for s in self.slots}
        used: dict[str, list[tuple[Sku, int]]] = defaultdict(list)
        for line in self.spec.stock:
            sku, slot = skus.get(line.sku_id), by_slot.get(line.slot_id)
            ref = f"{line.sku_id}@{line.slot_id}"
            if sku is None:
                self.issue("STOCK_UNKNOWN_SKU", ref, "stock refers to an undefined SKU")
            if slot is None:
                self.issue("STOCK_UNKNOWN_SLOT", ref, "stock refers to a slot that does not exist")
            if sku is None or slot is None:
                continue
            used[line.slot_id].append((sku, line.handling_units))
            self.check_fit(ref, sku, slot)
        module_mass: dict[str, float] = defaultdict(float)
        for sid, lines in sorted(used.items()):
            slot = by_slot[sid]
            hu = sum(n for _, n in lines)
            mass = sum(k.handling_unit_mass_kg * n for k, n in lines)
            module_mass[slot["module_id"]] += mass
            if hu > slot["max_handling_units"]:
                self.issue(
                    "STOCK_OVER_CELL_CAPACITY",
                    sid,
                    "more handling units than the cell holds",
                    got=hu,
                )
            if mass > slot["cell_payload_kg"] + EPS:
                self.issue(
                    "STOCK_OVER_CELL_PAYLOAD", sid, "cell payload exceeded", mass_kg=_round(mass)
                )
            slot["stock"] = [{"sku_id": k.sku_id, "handling_units": n} for k, n in lines]
            slot["stock_mass_kg"] = _round(mass)
            slot["stock_volume_m3"] = _round(
                sum(math.prod(k.handling_unit_dims_xyz_m) * n for k, n in lines)
            )
        for row in self.modules:
            if module_mass[row["module_id"]] > row["module_payload_kg"] + EPS:
                self.issue(
                    "MODULE_OVER_PAYLOAD",
                    row["module_id"],
                    "module payload exceeded",
                    mass_kg=_round(module_mass[row["module_id"]]),
                )

    def check_fit(self, ref: str, sku: Sku, slot: dict[str, Any]) -> None:
        hx, hy, hz = sku.handling_unit_dims_xyz_m
        ux, uy, uz = slot["usable_dimensions_xyz_m"]
        if not (
            hy <= uy + EPS
            and ((hx <= ux + EPS and hz <= uz + EPS) or (hz <= ux + EPS and hx <= uz + EPS))
        ):
            self.issue(
                "STOCK_DOES_NOT_FIT", ref, "handling unit is larger than the cell (yaw 0 or 90 deg)"
            )
        if sku.rack_types and slot["rack_type"] not in sku.rack_types:
            self.issue(
                "STOCK_RACK_TYPE_NOT_ALLOWED",
                ref,
                f"SKU is not allowed in rack type {slot['rack_type']}",
            )


def _volume(
    spec: WarehouseSpec, modules: list[dict[str, Any]], slots: list[dict[str, Any]]
) -> dict[str, Any]:
    b = spec.building

    def summary(sel: list[dict[str, Any]]) -> dict[str, Any]:
        usable = sum(s["usable_volume_m3"] for s in sel)
        occupied = sum(s.get("stock_volume_m3", 0) for s in sel)
        return {
            "slots": len(sel),
            "slots_with_stock": sum(1 for s in sel if s.get("stock")),
            "usable_volume_m3": _round(usable),
            "stock_volume_m3": _round(occupied),
            "fill_ratio": _round(occupied / usable) if usable else None,
        }

    by_zone: dict[str, list[dict[str, Any]]] = defaultdict(list)
    by_type: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for s in slots:
        by_zone[s["zone_id"]].append(s)
        by_type[s["rack_type"]].append(s)
    return {
        "floor_area_m2": _round(b.width_x_m * b.length_z_m),
        "gross_volume_m3": _round(b.width_x_m * b.length_z_m * b.clear_height_m),
        "rack_footprint_m2": _round(sum(m["footprint_m2"] for m in modules)),
        "modules": len(modules),
        "all": summary(slots),
        "active": summary([s for s in slots if not s["reserve"]]),
        "reserve": summary([s for s in slots if s["reserve"]]),
        "by_zone": {z: summary(v) for z, v in sorted(by_zone.items())},
        "by_rack_type": {t: summary(v) for t, v in sorted(by_type.items())},
        "stock_mass_kg": _round(sum(s.get("stock_mass_kg", 0) for s in slots)),
    }

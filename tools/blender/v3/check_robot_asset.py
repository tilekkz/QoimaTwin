"""Independent acceptance check for V3 robot GLBs against assets/v3/specs/robots.dimensions.json.

blender --background --factory-startup --python tools/blender/v3/check_robot_asset.py -- robot-amr [robot-arm ...]

It never trusts the builder: the GLB is re-imported into an empty scene and measured there.
The builder's .stats.json is used only for source-part names/bounds and must match the GLB
(sha256). Writes assets/v3/iterations/robots-models/checks.json and exits 1 on any failure.
"""
import hashlib
import json
import math
from pathlib import Path
import sys

import bpy

ROOT = Path(__file__).resolve().parents[3]
SPEC = json.loads((ROOT / "assets/v3/specs/robots.dimensions.json").read_text(encoding="utf-8"))
ACCENT_LINEAR = [((c / 255 + .055) / 1.055) ** 2.4 for c in (0x27, 0x4C, 0xB6)]


def runtime(v):  # Blender Z-up -> runtime Y-up, +Z forward
    return [v[0], v[2], -v[1]]


def ancestors(node):
    while node.parent:
        node = node.parent
        yield node


def base_color(mat):
    node = mat.node_tree and next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    return list(node.inputs["Base Color"].default_value)[:3] if node else list(mat.diffuse_color)[:3]


def check_asset(asset_id):
    spec = SPEC["assets"][asset_id]
    common = SPEC["common_checks"]
    out = {"asset_id": asset_id, "checks": [], "measured": {}}

    def check(name, ok, **values):
        out["checks"].append({"name": name, "passed": bool(ok), **values})

    glb = ROOT / "frontend/public/models/v3" / f"{asset_id}.glb"
    stats_path = ROOT / "assets/v3/blender" / f"{asset_id}.stats.json"
    if not glb.is_file() or not stats_path.is_file():
        check("files-exist", False, glb=glb.is_file(), stats=stats_path.is_file())
        out["passed"] = False
        return out
    stats = json.loads(stats_path.read_text(encoding="utf-8"))
    check("stats-match-glb", stats.get("sha256") == hashlib.sha256(glb.read_bytes()).hexdigest())

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(glb))
    objs = list(bpy.context.scene.objects)
    meshes = [o for o in objs if o.type == "MESH"]
    by_name = {o.name: o for o in objs}

    # Geometry: bounds, finiteness, triangles, degenerate faces.
    pts, tris, degenerate = [], 0, 0
    for o in meshes:
        m = o.data
        m.calc_loop_triangles()
        world = [o.matrix_world @ v.co for v in m.vertices]
        pts += [runtime(p) for p in world]
        for t in m.loop_triangles:
            tris += 1
            a, b, c = (world[i] for i in t.vertices)
            if (b - a).cross(c - a).length < 1e-9:
                degenerate += 1
    check("finite-geometry", bool(pts) and all(math.isfinite(c) for p in pts for c in p))
    if not pts:
        out["passed"] = False
        return out
    lo = [min(p[i] for p in pts) for i in range(3)]
    hi = [max(p[i] for p in pts) for i in range(3)]
    dims = [hi[i] - lo[i] for i in range(3)]
    out["measured"].update(bounds_min=lo, bounds_max=hi, dimensions_xyz_m=dims, triangles=tris)

    if "dimensions_xyz_m" in spec:
        tol = spec["tolerance_ratio"]
        for axis, want, got in zip("XYZ", spec["dimensions_xyz_m"], dims):
            check(f"dimension-{axis}", abs(got - want) <= want * tol, want=want, got=round(got, 4), tolerance_ratio=tol)
    if "span_m" in spec:
        span = max(dims[0], dims[2])
        check("drone-span", abs(span - spec["span_m"]) <= spec["span_m"] * spec["span_tolerance_ratio"], want=spec["span_m"], got=round(span, 4))
        check("drone-height", dims[1] <= spec["max_height_m"], max=spec["max_height_m"], got=round(dims[1], 4))

    check("origin-on-floor", abs(lo[1]) <= common["origin_floor_tolerance_m"], min_y=round(lo[1], 5))
    for axis in (0, 2):
        centre = (lo[axis] + hi[axis]) / 2
        check(f"origin-centred-{'XYZ'[axis]}", abs(centre) <= dims[axis] * common["origin_centre_tolerance_ratio"], centre=round(centre, 4))

    check("triangle-budget", tris <= spec["max_triangles"], max=spec["max_triangles"], got=tris)
    check("degenerate-triangles", tris > 0 and degenerate / tris <= common["max_degenerate_triangle_ratio"], degenerate=degenerate)
    check("runtime-mesh-budget", len(meshes) <= spec["max_runtime_meshes"], max=spec["max_runtime_meshes"], got=len(meshes))
    mats = {s.material for o in meshes for s in o.material_slots if s.material}
    check("material-budget", len(mats) <= spec["max_materials"], max=spec["max_materials"], got=len(mats))
    check("source-detail", stats.get("source_meshes", 0) >= spec["min_source_parts"], min=spec["min_source_parts"], got=stats.get("source_meshes"))
    check("robot-accent-colour", any(max(abs(a - b) for a, b in zip(base_color(m), ACCENT_LINEAR)) <= .03 for m in mats))
    check("unit-root-scale", all(max(abs(s - 1) for s in o.scale) < 1e-6 for o in objs if o.parent is None))

    # Articulation: pivots/slides must exist with the declared axis and actually carry geometry.
    def moving(node):
        return any(c.type == "MESH" for c in node.children_recursive)
    for name, axis in spec["required_pivots"].items():
        node = by_name.get(name)
        check(f"pivot-{name}", node is not None and node.get("rotation_axis_runtime") == axis and moving(node),
              want_axis=axis, got_axis=node.get("rotation_axis_runtime") if node else None, carries_mesh=bool(node and moving(node)))
    for name, slide in spec["required_slides"].items():
        node = by_name.get(name)
        ok = (node is not None and node.get("translation_axis_runtime") == slide["axis"]
              and float(node.get("travel_m", 0)) >= slide["min_travel_m"] and moving(node))
        check(f"slide-{name}", ok, want=slide, got_axis=node.get("translation_axis_runtime") if node else None,
              travel_m=node.get("travel_m") if node else None)
    for name in spec["required_anchors"]:
        check(f"anchor-{name}", name in by_name)

    # Export integrity: pivot world positions in the GLB equal the builder's report (1 mm).
    for name, info in (stats.get("pivots") or {}).items():
        node = by_name.get(name)
        if node:
            got = runtime(node.matrix_world.translation)
            check(f"pivot-export-{name}", max(abs(a - b) for a, b in zip(got, info["position_runtime"])) <= .001)

    if asset_id == "robot-arm":
        chain = spec["pivot_chain"]
        check("arm-pivot-chain", all(by_name.get(a) and by_name.get(b) and by_name[a] in set(ancestors(by_name[b]))
                                     for a, b in zip(chain, chain[1:])), chain=chain)
        shoulder, flange = by_name.get("j2_shoulder"), by_name.get("tool_flange")
        if shoulder and flange:
            reach = (flange.matrix_world.translation - shoulder.matrix_world.translation).length
            check("arm-reach", abs(reach - spec["reach_m"]) <= spec["reach_m"] * spec["reach_tolerance_ratio"], want=spec["reach_m"], got=round(reach, 4))
        housing = next((c for c in stats.get("components", []) if c["name"].startswith("arm_base_housing")), None)
        if housing:
            b = housing["bounds_runtime"]
            d = max(b["max"][0] - b["min"][0], b["max"][2] - b["min"][2])
            check("arm-base-diameter", abs(d - spec["base_diameter_m"]) <= spec["base_diameter_m"] * spec["base_diameter_tolerance_ratio"],
                  want=spec["base_diameter_m"], got=round(d, 4))
        else:
            check("arm-base-diameter", False, reason="source component arm_base_housing* missing")
        mount = by_name.get("base_mount")
        height = runtime(mount.matrix_world.translation)[1] if mount else None
        check("arm-pedestal-height", height is not None and abs(height - spec["pedestal_height_m"]) <= .01,
              want=spec["pedestal_height_m"], got=round(height, 4) if height is not None else None)

    out["passed"] = all(c["passed"] for c in out["checks"])
    return out


def main():
    ids = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else list(SPEC["assets"])
    reports = [check_asset(i) for i in ids]
    target = ROOT / "assets/v3/iterations/robots-models/checks.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    previous = json.loads(target.read_text(encoding="utf-8")) if target.is_file() else {}
    previous.update({r["asset_id"]: r for r in reports})
    target.write_text(json.dumps(previous, indent=2) + "\n", encoding="utf-8")
    for r in reports:
        failed = [c["name"] for c in r["checks"] if not c["passed"]]
        print(f"ROBOT_CHECK {r['asset_id']} {'PASS' if r.get('passed') else 'FAIL'} {failed}")
    sys.exit(0 if all(r.get("passed") for r in reports) else 1)


main()

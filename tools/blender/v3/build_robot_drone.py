"""Indoor inventory quadcopter with continuous prop guards and landing skids."""
import math

import bpy

from v3_common import PALETTE, anchor, beam, box, cylinder, finish, group, material, pivot, reset, xyz


def prop_guard(name, x, z, mat, root):
    """Watertight rectangular-profile ring with real flight clearance."""
    count = 24
    vertices = [xyz((x + radius * math.cos(i * math.tau / count), y,
                     z + radius * math.sin(i * math.tau / count)))
                for y in (.195, .244) for radius in (.122, .134) for i in range(count)]
    faces = []
    for i in range(count):
        j = (i + 1) % count
        inner_low = (i, j)
        outer_low = (i + count, j + count)
        inner_high = (i + 2 * count, j + 2 * count)
        outer_high = (i + 3 * count, j + 3 * count)
        faces.extend((inner_low + inner_high[::-1], outer_high + outer_low[::-1],
                      (inner_low[0], *outer_low, inner_low[1]),
                      (inner_high[0], inner_high[1], *outer_high[::-1])))
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    ring = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(ring)
    ring.parent = root
    mesh.materials.append(mat)
    bevel = ring.modifiers.new("Guard edge relief", "BEVEL")
    bevel.width = .002
    bevel.segments = 1


def build():
    root = group("robot-drone")
    dark = material("Drone charcoal", PALETTE["charcoal"])
    shell = material("Drone offwhite", PALETTE["offwhite"])
    blue = material("Drone cobalt", "#274CB6")
    lens = material("Drone amber", PALETTE["driver"])

    box("central_carbon_frame", (0, .167, 0), (.182, .067, .275), dark, root, .018)
    box("avionics_canopy", (0, .213, .004), (.162, .064, .261), shell, root, .018)
    box("battery_tray", (0, .126, -.023), (.129, .030, .207), blue, root)
    for i, (sx, sz) in enumerate(((-1, 1), (1, 1), (1, -1), (-1, -1)), start=1):
        x, z = sx * .246, sz * .246
        beam(f"x_frame_boom_{i}", (sx * .053, .172, sz * .070),
             (x, .172, z), .052, dark, root)
        beam(f"guard_inner_bracket_{i}", (sx * .147, .173, sz * .147),
             (sx * .157, .205, sz * .157), .024, blue, root)
        beam(f"guard_outer_spoke_{i}", (x, .168, z), (x + sx * .127, .181, z), .022, dark, root)
        box(f"guard_outer_mount_{i}", (x + sx * .124, .197, z), (.014, .046, .028), blue, root, .003)
        prop_guard(f"propeller_guard_{i}", x, z, blue, root)
        cylinder(f"motor_stator_{i}", (x, .190, z), .034, .055, dark, root, vertices=20)
        prop = pivot(f"prop_{i}", (x, .221, z), root, "Y")
        cylinder(f"motor_rotor_{i}", (0, -.004, 0), .025, .011, shell, prop, vertices=16)
        cylinder(f"propeller_boss_{i}", (0, .006, 0), .020, .018, shell, prop, vertices=16)
        for spin in (-1, 1):
            blade = box(f"propeller_blade_{i}_{spin}", (spin * .059, .001, spin * .006),
                        (.104, .009, .026), shell, prop, .003)
            blade.rotation_euler.z = (-1 if i % 2 else 1) * .15
            blade.rotation_euler.x = spin * .19

    for sign, side in ((-1, "left"), (1, "right")):
        box(f"landing_skid_{side}", (sign * .103, .012, 0), (.026, .024, .350), dark, root)
        for z in (-.100, .100):
            beam(f"landing_strut_{side}_{z}", (sign * .104, .019, z),
                 (sign * .063, .155, z), .025, dark, root)
        box(f"dock_terminal_{side}", (sign * .042, .086, -.015), (.038, .011, .082), lens, root, .002)
    box("dock_contact_bridge", (0, .107, -.015), (.142, .032, .091), dark, root)
    anchor("dock_contact", (0, .0805, -.015), root, "dual_contact_plane")

    box("camera_gimbal_yoke", (0, .138, .133), (.082, .063, .047), dark, root)
    cylinder("camera_gimbal_trunnion", (0, .119, .151), .028, .092, blue, root, "X", 16)
    box("camera_body", (0, .119, .161), (.063, .050, .059), dark, root, .008)
    cylinder("camera_lens_rim", (0, .119, .194), .022, .018, shell, root, "Z", 20)
    cylinder("camera_lens", (0, .119, .201), .016, .009, dark, root, "Z", 20)
    anchor("camera_front", (0, .119, .2055), root, "inventory_camera")
    cylinder("lidar_shoe", (0, .246, .035), .051, .020, dark, root, vertices=24)
    cylinder("lidar_scan_window", (0, .263, .035), .046, .020, dark, root, vertices=24)
    cylinder("lidar_top_cap", (0, .275, .035), .049, .009, blue, root, vertices=24)
    anchor("lidar_top", (0, .263, .035), root, "range_sensor")
    box("beacon_handle_base", (0, .246, -.081), (.082, .023, .050), dark, root)
    box("beacon_bar", (0, .264, -.081), (.063, .026, .029), lens, root, .006)
    anchor("status_beacon", (0, .265, -.081), root, "status_indicator")
    return root


if __name__ == "__main__":
    reset()
    finish("robot-drone", build())

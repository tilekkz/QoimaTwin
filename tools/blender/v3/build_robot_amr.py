"""Three-tier collaborative picking cart with recessed end scanners."""
import math

import bpy

from v3_common import PALETTE, anchor, beam, box, cylinder, finish, group, material, pivot, reset, xyz


def deck(name, y, height, width, length, radius, mat, root):
    """Extrude a rounded rectangle in the floor plane."""
    perimeter = []
    for index, (sx, sz) in enumerate(((1, 1), (-1, 1), (-1, -1), (1, -1))):
        for segment in range(5):
            angle = (index + segment / 4) * math.pi / 2
            perimeter.append((sx * (width / 2 - radius) + radius * math.cos(angle),
                              sz * (length / 2 - radius) + radius * math.sin(angle)))
    count = len(perimeter)
    vertices = [xyz((x, level, z)) for level in (y - height / 2, y + height / 2)
                for x, z in perimeter]
    faces = [tuple(reversed(range(count))), tuple(range(count, 2 * count))]
    for i in range(count):
        j = (i + 1) % count
        faces.append((i, j, j + count, i + count))
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], [tuple(reversed(face)) for face in faces])
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.parent = root
    mesh.materials.append(mat)
    bevel = obj.modifiers.new("Edge relief", "BEVEL")
    bevel.width = .003
    bevel.segments = 1


def build():
    root = group("robot-amr")
    dark = material("AMR charcoal", PALETTE["charcoal"])
    shell = material("AMR offwhite", PALETTE["offwhite"])
    blue = material("AMR cobalt", "#274CB6")
    deck("underride_bumper", .154, .034, .58, .80, .085, dark, root)
    deck("perimeter_status_light", .247, .024, .574, .794, .08, blue, root)
    deck("upper_shell_cap", .278, .038, .58, .80, .085, shell, root)
    box("battery_and_drive_enclosure", (0, .187, 0), (.38, .12, .61), dark, root)
    for sign, side in ((-1, "left"), (1, "right")):
        box(f"side_fairing_{side}", (sign * .242, .190, 0), (.086, .111, .614), shell, root, .014)
        for sense, end in ((1, "front"), (-1, "rear")):
            box(f"corner_fairing_{end}_{side}", (sign * .167, .189, sense * .356),
                (.113, .11, .070), shell, root, .012)
            x, z = sign * .190, sense * .260
            cylinder(f"caster_socket_{end}_{side}", (x, .113, z), .049, .089, dark, root, vertices=16)
            swivel = pivot(f"caster_swivel_{end}_{side}", (x, .065, z), root, "Y")
            roller = pivot(f"caster_roll_{end}_{side}", (0, -.029, -.014), swivel, "X")
            cylinder(f"caster_tread_{end}_{side}", (0, 0, 0), .036, .035, dark, roller, "X", 16)
            cylinder(f"caster_hub_{end}_{side}", (sign * .019, 0, 0), .015, .005, dark, roller, "X", 12)
        wheel = pivot(f"wheel_drive_{side}", (sign * .232, .075, 0), root, "X")
        box(f"traction_bearing_mount_{side}", (sign * .177, .105, 0), (.040, .111, .088), dark, root)
        cylinder(f"traction_tyre_{side}", (0, 0, 0), .075, .071, dark, wheel, "X", 24)
        cylinder(f"traction_hub_{side}", (sign * .038, 0, 0), .041, .009, dark, wheel, "X", 12)
        for z in (-.013, .013):
            box(f"hub_fastener_{side}_{z}", (sign * .044, 0, z), (.008, .012, .009), dark, wheel, .001)
    for sign, end in ((1, "front"), (-1, "rear")):
        box(f"scanner_recess_{end}", (0, .188, sign * .320), (.173, .105, .040), dark, root)
        cylinder(f"lidar_head_{end}", (0, .190, sign * .352), .038, .044, blue, root, vertices=20)
        cylinder(f"lidar_window_{end}", (0, .193, sign * .352), .041, .018, dark, root, vertices=20)
        anchor(f"lidar_{end}", (0, .193, sign * .393), root, "range_sensor")
    box("column_shoe", (0, .326, -.210), (.23, .068, .22), blue, root)
    box("rear_column", (0, .846, -.224), (.160, 1.034, .11), dark, root, .014)
    box("rear_column_cover", (0, .848, -.279), (.130, .97, .031), shell, root)
    for slot, y in enumerate((.440, .725, 1.010), start=1):
        box(f"shelf_{slot}_deck", (0, y, -.008), (.442, .037, .448), shell, root)
        box(f"shelf_{slot}_front_lip", (0, y + .025, .211), (.442, .035, .016), blue, root)
        for sign, side in ((-1, "left"), (1, "right")):
            box(f"shelf_{slot}_rail_{side}", (sign * .209, y + .023, -.009),
                (.021, .035, .435), dark, root, .004)
            beam(f"shelf_{slot}_gusset_{side}", (sign * .065, y - .097, -.206),
                 (sign * .141, y - .017, -.029), .027, dark, root)
        anchor(f"tote_slot_{slot}", (0, y + .0185, -.008), root, "tote_support")
    beam("operator_display_support", (0, 1.190, -.209), (0, 1.198, -.032), .049, dark, root)
    screen = box("operator_display_bezel", (0, 1.190, .001), (.264, .151, .040), dark, root)
    glass = box("operator_display_glass", (0, 1.200, .023), (.228, .117, .013), blue, root, .003)
    screen.rotation_euler.x = glass.rotation_euler.x = -.45
    anchor("operator_screen", (0, 1.200, .030), root, "operator_interface")
    cylinder("beacon_socket", (0, 1.364, -.224), .050, .032, dark, root, vertices=16)
    cylinder("beacon_lens", (0, 1.412, -.224), .037, .076, blue, root, vertices=16)
    anchor("status_beacon", (0, 1.412, -.224), root, "status_indicator")
    return root


if __name__ == "__main__":
    reset()
    finish("robot-amr", build())

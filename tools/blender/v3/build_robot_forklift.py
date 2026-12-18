"""Autonomous stacker with fixed support legs and a guided lift carriage."""
import bpy

from v3_common import PALETTE, anchor, box, cylinder, finish, group, material, pivot, reset, xyz


def fork_blade(side, x, mat, carriage):
    # Bevelled heel-to-toe profile. The upper toe remains a pallet support surface.
    profile = [(-.034, 0), (-.034, 1.020), (-.012, 1.150),
               (.018, 1.150), (.032, 1.040), (.032, 0)]
    vertices = [xyz((x + offset, y, z)) for offset in (-.061, .061) for y, z in profile]
    count = len(profile)
    faces = [tuple(range(count)), tuple(reversed(range(count, 2 * count)))]
    for i in range(count):
        j = (i + 1) % count
        faces.append((j, i, i + count, j + count))
    mesh = bpy.data.meshes.new(f"fork_blade_{side}")
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    blade = bpy.data.objects.new(mesh.name, mesh)
    bpy.context.collection.objects.link(blade)
    blade.parent = carriage
    mesh.materials.append(mat)
    bevel = blade.modifiers.new("Forged edge bevel", "BEVEL")
    bevel.width = .004
    bevel.segments = 1


def build():
    root = group("robot-forklift")
    dark = material("Stacker charcoal", PALETTE["charcoal"])
    shell = material("Stacker offwhite", PALETTE["offwhite"])
    blue = material("Stacker cobalt", "#274CB6")
    bearing = material("Stacker petrol", PALETTE["petrol"])
    lens = material("Stacker amber", PALETTE["driver"])

    box("drive_upper_bumper", (0, .307, -.748), (.98, .062, 1.004), dark, root, .021)
    box("drive_forward_sill", (0, .181, -.489), (.98, .214, .486), dark, root, .035)
    box("powertrain_lower_frame", (0, .340, -.604), (.873, .202, .836), dark, root, .018)
    box("powertrain_cover", (0, .683, -.663), (.916, .560, .985), shell, root, .054)
    box("service_hood", (0, .995, -.647), (.914, .118, .870), blue, root, .038)
    box("powertrain_rear_access", (0, .638, -1.158), (.634, .349, .062), blue, root, .021)
    box("mast_buttress", (0, .414, -.183), (.725, .349, .358), dark, root, .026)
    drive = pivot("wheel_drive", (0, .147, -.874), root, "X")
    cylinder("drive_tyre", (0, 0, 0), .147, .162, dark, drive, "X", 24)
    for sign, side in ((-1, "left"), (1, "right")):
        box(f"drive_wheel_well_sill_{side}", (sign * .301, .181, -1.002),
            (.378, .214, .493), dark, root, .028)
        cylinder(f"drive_hub_{side}", (sign * .085, 0, 0), .086, .016, dark, drive, "X", 12)
        # Fixed support legs pass outside the lifting forks.
        box(f"load_leg_{side}", (sign * .402, .119, .370), (.172, .139, 1.298), dark, root, .013)
        box(f"load_roller_shoe_{side}", (sign * .402, .169, 1.087), (.181, .078, .186), blue, root, .008)
        for offset in (-.068, .068):
            box(f"load_roller_fork_{side}_{offset}", (sign * .402 + offset, .102, 1.110),
                (.027, .108, .125), dark, root, .006)
        roller = pivot(f"wheel_load_{side}", (sign * .402, .064, 1.105), root, "X")
        cylinder(f"load_roller_tread_{side}", (0, 0, 0), .064, .097, bearing, roller, "X", 20)
        for outer in (-.051, .051):
            cylinder(f"load_roller_axle_{side}_{outer}", (outer, 0, 0), .025, .012, bearing, roller, "X", 12)
        x = sign * .484
        box(f"safety_scanner_mount_{side}", (sign * .449, .446, -.427), (.071, .102, .156), dark, root)
        box(f"safety_scanner_window_{side}", (x, .445, -.424), (.032, .062, .117), lens, root)
        anchor(f"safety_scanner_{side}", (sign * .500, .445, -.424), root, "safety_scanner")
        box(f"service_panel_{side}", (sign * .453, .707, -.699), (.019, .210, .477), blue, root)
        for index in range(4):
            box(f"service_vent_{side}_{index}", (sign * .464, .652 + index * .036, -.767),
                (.009, .010, .205), dark, root, .002)
        # Channel faces flank a real guide gap, centred at x=±.284.
        for edge in (-.045, .045):
            box(f"mast_channel_flange_{side}_{edge}", (sign * .284 + edge, 1.135, -.053),
                (.023, 1.982, .140), bearing, root, .004)
        box(f"mast_channel_web_{side}", (sign * .284, 1.135, -.116),
            (.112, 1.982, .026), bearing, root, .004)
        chain_x = sign * .187
        box(f"mast_chain_core_{side}", (chain_x, 1.183, -.082),
            (.034, 1.780, .025), dark, root, .003)
        for link in range(13):
            box(f"chain_link_plate_{side}_{link:02}", (chain_x, .334 + link * .137, -.063),
                (.047, .069, .014), bearing, root, .003)
        cylinder(f"head_chain_sheave_{side}", (chain_x, 2.070, -.075),
                 .056, .050, dark, root, "X", 16)

    box("mast_foot_crossmember", (0, .199, -.165), (.657, .099, .131), bearing, root)
    box("mast_head_crossmember", (0, 2.133, -.074), (.694, .089, .194), dark, root, .015)
    cylinder("hydraulic_barrel", (0, .728, -.096), .058, .916, dark, root, vertices=20)
    cylinder("hydraulic_ram", (0, 1.610, -.096), .031, .913, shell, root, vertices=16)
    cylinder("hydraulic_gland", (0, 1.179, -.096), .063, .048, bearing, root, vertices=16)
    cylinder("beacon_base", (0, 2.177, -.074), .054, .018, dark, root, vertices=16)
    cylinder("beacon_lens", (0, 2.218, -.074), .040, .064, lens, root, vertices=16)
    anchor("status_beacon", (0, 2.218, -.074), root, "status_indicator")
    box("front_lidar_support", (0, .118, -.050), (.130, .076, .276), dark, root, .004)
    for end, y, z in (("front", .143, .120), ("rear", .249, -1.187)):
        box(f"lidar_pod_{end}", (0, y - .024, z), (.152, .043, .118), dark, root, .010)
        cylinder(f"lidar_optics_{end}", (0, y, z), .061, .032, blue, root, vertices=20)
        anchor(f"lidar_{end}", (0, y, z + (.061 if end == "front" else -.061)),
               root, "range_sensor")

    carriage = group("fork_carriage", root, (0, .079, .100))
    carriage["translation_axis_runtime"] = "Y"
    carriage["travel_m"] = 1.07
    # Lower crossbar arches over the fixed legs in bind and leaves their outside rollers free.
    box("carriage_lower_crossbar", (0, .151, .011), (.670, .115, .093), dark, carriage)
    box("backrest_top_bar", (0, .605, .019), (.690, .048, .049), blue, carriage)
    for sign, side in ((-1, "left"), (1, "right")):
        box(f"carriage_guide_shoe_{side}", (sign * .284, .155, -.145),
            (.052, .091, .093), bearing, carriage, .003)
        box(f"carriage_guide_bridge_{side}", (sign * .284, .158, -.067),
            (.057, .063, .113), dark, carriage, .003)
        box(f"backrest_stile_{side}", (sign * .322, .402, .019),
            (.048, .428, .048), blue, carriage, .006)
        box(f"fork_heel_{side}", (sign * .217, .086, .025),
            (.122, .226, .069), dark, carriage, .007)
        fork_blade(side, sign * .217, dark, carriage)
    for x in (-.211, -.106, 0, .106, .211):
        box(f"backrest_grille_{x}", (x, .405, .020), (.022, .404, .029), blue, carriage, .003)
    anchor("pallet_seat", (0, .033, .607), carriage, "pallet_support")
    return root


if __name__ == "__main__":
    reset()
    finish("robot-forklift", build())

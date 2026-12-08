"""Low-profile rear-wall AMR charging station with exposed floor contacts."""
from v3_common import PALETTE, anchor, box, finish, group, material, reset


def build():
    root = group("robot-charger")
    dark = material("Charger charcoal", PALETTE["charcoal"])
    shell = material("Charger offwhite", PALETTE["offwhite"])
    blue = material("Charger cobalt", "#274CB6")
    contacts = material("Charger contacts", PALETTE["tan"], .55, .45)

    box("wall_side_base_foot", (0, .027, -.160), (.490, .054, .300), dark, root, .021)
    box("wall_side_back_shell", (0, .151, -.277), (.467, .229, .061), shell, root, .015)
    box("charging_electronics_enclosure", (0, .154, -.167), (.446, .220, .186), dark, root, .021)
    box("service_lid", (0, .268, -.167), (.482, .044, .279), shell, root, .014)
    box("vent_lower_sill", (0, .075, -.060), (.458, .057, .043), shell, root, .007)
    box("status_panel", (0, .227, -.056), (.455, .062, .052), shell, root, .011)
    for side, x in (("left", -.219), ("right", .219)):
        box(f"vent_side_cheek_{side}", (x, .158, -.057), (.028, .111, .046), shell, root)
    for index in range(4):
        louver = box(f"vent_louver_{index}", (0, .120 + index * .024, -.059),
                     (.425, .012, .058), shell, root, .003)
        louver.rotation_euler.x = -.24
    box("status_indicator_recess", (0, .226, -.030), (.172, .028, .009), dark, root, .005)
    box("blue_status_light", (0, .226, -.024), (.128, .010, .010), blue, root, .003)

    box("docking_floor_plate", (0, .012, .120), (.388, .024, .380), dark, root, .010)
    box("contact_insulator", (0, .027, .139), (.235, .015, .204), blue, root, .006)
    for side, x in (("left", -.060), ("right", .060)):
        box(f"contact_pad_{side}", (x, .038, .139), (.067, .010, .143), contacts, root, .003)
        box(f"dock_guide_{side}", (x * 2.78, .027, .112), (.018, .013, .302), dark, root, .004)
    anchor("dock_contact", (0, .043, .139), root, "dual_contact_plane")
    anchor("status_beacon", (0, .226, -.019), root, "status_indicator")
    return root


if __name__ == "__main__":
    reset()
    finish("robot-charger", build())

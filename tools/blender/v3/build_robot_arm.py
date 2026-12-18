"""Six-axis collaborative arm with pedestal and four-cup vacuum head."""
from v3_common import PALETTE, anchor, box, cylinder, finish, group, material, pivot, reset


def build():
    root = group("robot-arm")
    dark = material("Arm charcoal", PALETTE["charcoal"])
    shell = material("Arm offwhite", PALETTE["offwhite"])
    blue = material("Arm cobalt", "#274CB6")

    # Balance the rear edge of the floor plate against the forward cup plane.
    pedestal_z = -.57925
    box("pedestal_floor_plate", (0, .023, pedestal_z), (.400, .046, .421), dark, root, .013)
    box("pedestal_column", (0, .302, pedestal_z), (.145, .525, .152), dark, root, .014)
    box("pedestal_cover", (0, .310, pedestal_z + .074), (.103, .420, .020), shell, root)
    box("pedestal_mount_plate", (0, .577, pedestal_z), (.232, .046, .232), dark, root)
    for x in (-.151, .151):
        for z in (-.158, .158):
            cylinder(f"floor_bolt_{x}_{z}", (x, .054, pedestal_z + z), .016, .017,
                     shell, root, vertices=8)
    cylinder("arm_base_housing", (0, .624, pedestal_z), .100, .048, dark, root, vertices=32)
    anchor("base_mount", (0, .600, pedestal_z), root, "pedestal_mount")

    j1 = pivot("j1_base", (0, .650, pedestal_z), root, "Y")
    cylinder("base_yaw_ring", (0, .014, 0), .092, .027, blue, j1, vertices=28)
    cylinder("base_yaw_turret", (0, .051, 0), .085, .055, shell, j1, vertices=24)
    box("shoulder_pedestal_yoke", (0, .098, 0), (.123, .101, .115), shell, j1, .016)
    for x in (-.072, .072):
        box(f"shoulder_yoke_cheek_{x}", (x, .130, 0), (.024, .088, .095), shell, j1, .007)

    j2 = pivot("j2_shoulder", (0, .178, 0), j1, "X")
    cylinder("shoulder_motor", (0, 0, 0), .075, .134, shell, j2, "X", 24)
    for x in (-.082, .082):
        cylinder(f"shoulder_trim_{x}", (x, 0, 0), .057, .020, blue, j2, "X", 24)
    cylinder("upper_arm_socket", (0, 0, .090), .051, .081, shell, j2, "Z", 20)
    cylinder("upper_arm_tube", (0, 0, .282), .043, .383, shell, j2, "Z", 20)
    cylinder("upper_arm_terminal", (0, 0, .477), .050, .099, shell, j2, "Z", 20)

    j3 = pivot("j3_elbow", (0, 0, .550), j2, "X")
    cylinder("elbow_motor", (0, 0, 0), .061, .117, shell, j3, "X", 24)
    for x in (-.063, .063):
        cylinder(f"elbow_trim_{x}", (x, 0, 0), .051, .022, blue, j3, "X", 20)
    cylinder("forearm_socket", (0, 0, .083), .045, .075, shell, j3, "Z", 20)
    cylinder("forearm_tube", (0, 0, .251), .035, .294, shell, j3, "Z", 20)
    cylinder("forearm_terminal", (0, 0, .412), .042, .095, shell, j3, "Z", 20)

    j4 = pivot("j4_wrist_1", (0, 0, .485), j3, "X")
    cylinder("wrist_pitch_housing", (0, 0, 0), .048, .090, shell, j4, "X", 20)
    for x in (-.048, .048):
        cylinder(f"wrist_pitch_ring_{x}", (x, 0, 0), .038, .017, blue, j4, "X", 16)
    cylinder("wrist_link", (0, 0, .056), .030, .097, shell, j4, "Z", 16)

    j5 = pivot("j5_wrist_2", (0, 0, .115), j4, "Y")
    cylinder("wrist_yaw_housing", (0, 0, 0), .044, .069, shell, j5, vertices=20)
    cylinder("wrist_yaw_ring", (0, .040, 0), .038, .019, blue, j5, vertices=16)
    cylinder("wrist_yaw_outlet", (0, 0, .046), .029, .079, shell, j5, "Z", 16)

    j6 = pivot("j6_wrist_3", (0, 0, .085), j5, "Z")
    cylinder("wrist_roll_collar", (0, 0, .008), .037, .025, blue, j6, "Z", 20)
    cylinder("wrist_roll_output", (0, 0, .034), .042, .032, dark, j6, "Z", 20)
    cylinder("iso_tool_flange", (0, 0, .057), .046, .016, dark, j6, "Z", 20)
    anchor("tool_flange", (0, 0, .065), j6, "tool_mount")
    box("vacuum_frame_bridge", (0, 0, .076), (.253, .037, .028), dark, j6, .005)
    for x in (-.102, .102):
        box(f"vacuum_frame_crossmember_{x}", (x, 0, .078), (.032, .171, .026), dark, j6)
        for y in (-.059, .059):
            cylinder(f"vacuum_stem_{x}_{y}", (x, y, .098), .016, .028, dark, j6, "Z", 12)
            cylinder(f"vacuum_bellows_{x}_{y}", (x, y, .112), .023, .015, dark, j6, "Z", 16)
            cylinder(f"vacuum_cup_lip_{x}_{y}", (x, y, .126), .030, .016, dark, j6, "Z", 20)
    anchor("tool_tcp", (0, 0, .134), j6, "vacuum_cup_plane")
    return root


if __name__ == "__main__":
    reset()
    finish("robot-arm", build())

"""Render one labelled articulation contact sheet from an editable robot .blend."""
import argparse
import math
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import bpy
from mathutils import Quaternion, Vector
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from v3_common import ROOT, PALETTE, box, material, runtime_xyz, xyz


def configure(size):
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.resolution_x = scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform = "Standard"
    scene.view_settings.exposure = .7
    shading = scene.display.shading
    shading.light = "STUDIO"
    shading.color_type = "MATERIAL"
    # Camera-space labels should not cast shadows across the model.
    shading.show_shadows = False
    shading.show_cavity = True
    shading.cavity_type = "BOTH"
    shading.show_specular_highlight = False
    shading.background_type = "WORLD"
    if scene.world is None:
        scene.world = bpy.data.worlds.new("Pose QA world")
    scene.world.color = (.48, .49, .48)
    box("Pose QA floor", (0, -.012, 0), (18, .020, 18),
        material("Pose QA neutral floor", (.65, .66, .64)), bevel=0)
    camera = bpy.data.objects.new("Pose QA camera", bpy.data.cameras.new("Pose QA camera"))
    scene.collection.objects.link(camera)
    scene.camera = camera
    camera.data.type = "ORTHO"
    camera.data.clip_start = .001
    label = bpy.data.curves.new("Pose QA title", "FONT")
    label.align_y = "CENTER"
    label.materials.append(material("Pose QA lettering", PALETTE["charcoal"]))
    caption = bpy.data.objects.new("Pose QA title", label)
    scene.collection.objects.link(caption)
    caption.parent = camera
    header = box("Pose QA title bar", (0, 0, 0), (1, 1, 1),
                 material("Pose QA paper", PALETTE["offwhite"]), bevel=0)
    header.parent = camera
    return scene, camera, caption, header


def rotate(node, degrees):
    axis = "XYZ".index(node["rotation_axis_runtime"])
    node.rotation_mode = "QUATERNION"
    node.rotation_quaternion = Quaternion(xyz(tuple(i == axis for i in range(3))),
                                          math.radians(degrees))


def camera_plan(asset_id, node):
    x, y, z = runtime_xyz(node.matrix_world.translation)
    if asset_id in {"robot-amr", "robot-forklift"} and node.get("pivot_id"):
        side = -1 if x < 0 else 1
        if node.name == "wheel_drive":
            return (0, .135, z), (.26, .12, -1), .61
        return (x, y + .030, z), (side, .14, .34 if z >= 0 else -.34), (
            .265 if asset_id == "robot-amr" else .365)
    if asset_id == "robot-amr":
        return (0, .75, 0), (1, .50, 1.30), 1.90
    if asset_id == "robot-forklift":
        return (0, 1.10, 0), (1.2, .61, 1.45), 3.13
    if asset_id == "robot-arm":
        return (0, .56, -.02), (1.55, .90, 1), 1.98
    if asset_id == "robot-drone":
        return (0, .16, 0), (.43, 1.80, 1), 1.10
    return (0, .11, 0), (1.20, .68, 1.40), .81


def pickup_reference():
    bpy.context.view_layer.update()
    x, y, z = runtime_xyz(bpy.data.objects["tool_tcp"].matrix_world.translation)
    cardboard = material("Pose QA cardboard", PALETTE["tan"])
    steel = material("Pose QA conveyor", PALETTE["petrol"])
    belt = material("Pose QA belt", PALETTE["charcoal"])
    parts = [
        box("Pose QA carton", (x, y - .065, z), (.33, .130, .32), cardboard),
        box("Pose QA conveyor belt", (x, y - .147, z), (.91, .034, .44), belt),
    ]
    for offset in (-.36, .36):
        parts.append(box("Pose QA conveyor foot", (x + offset, (y - .164) / 2, z),
                         (.060, y - .164, .36), steel))
    return parts


def render(asset_id, size, output):
    if not bpy.app.background:
        raise RuntimeError("Run pose QA in background Blender only")
    roots = [obj for obj in bpy.context.scene.objects if obj.get("asset_id") == asset_id]
    if len(roots) != 1:
        raise ValueError("Open the matching editable robot .blend before rendering")
    root = roots[0]
    joints = sorted((obj for obj in root.children_recursive
                     if obj.get("pivot_id") or obj.get("translation_axis_runtime")),
                    key=lambda obj: (not obj.name.startswith("wheel"), obj.name))
    tiles = [(f"{asset_id}  /  BIND" if joints else f"{asset_id}  /  DOCK CONTACT", root, 0)]
    for joint in joints:
        if joint.get("translation_axis_runtime"):
            travel = joint["travel_m"]
            tiles.append((f"{joint.name}  +{travel:.2f} m", joint, travel))
            continue
        angle = -30 if joint.name in {"prop_2", "prop_4"} else 30
        if joint.name.startswith(("wheel_", "caster_")):
            angle = 45
        tiles.append((f"{joint.name}  {angle:+d} deg", joint, angle))
    if asset_id == "robot-arm":
        tiles.append(("BOX PICKUP  /  TCP DOWN", root, True))
    scene, camera, caption, header = configure(size)
    columns = min(len(tiles), 4 if len(tiles) > 9 else 3)
    rows = math.ceil(len(tiles) / columns)
    sheet = np.ones((rows * size, columns * size, 4), dtype=np.float32)
    sheet[:, :, :3] = .88
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".pose-tiles-", dir=output) as scratch:
        for index, (title, node, delta) in enumerate(tiles):
            location = node.location.copy()
            mode = node.rotation_mode
            euler = node.rotation_euler.copy()
            quaternion = node.rotation_quaternion.copy()
            target, direction, scale = camera_plan(asset_id, node)
            reference = []
            if delta is True:
                for name, degrees in (("j1_base", 16), ("j2_shoulder", -18),
                                      ("j3_elbow", 62), ("j4_wrist_1", 46), ("j6_wrist_3", 12)):
                    rotate(bpy.data.objects[name], degrees)
                reference = pickup_reference()
            elif node.get("translation_axis_runtime"):
                node.location += xyz((0, delta, 0))
            elif node.get("pivot_id"):
                rotate(node, delta)
            target = xyz(target)
            camera.location = target + xyz(direction).normalized() * max(1, scale * 3)
            camera.rotation_euler = (target - camera.location).to_track_quat("-Z", "Y").to_euler()
            camera.data.ortho_scale = scale
            caption.data.body = title
            caption.data.size = scale * .044
            caption.location = Vector((-scale * .46, scale * .451, -.10))
            header.location = (0, scale * .453, -.115)
            header.scale = (scale * 1.001, scale * .097, .006)
            scene.render.filepath = str(Path(scratch) / "tile.png")
            bpy.ops.render.render(write_still=True)
            image = bpy.data.images.load(scene.render.filepath, check_existing=False)
            pixels = np.empty(size * size * 4, dtype=np.float32)
            image.pixels.foreach_get(pixels)
            bpy.data.images.remove(image)
            row, col = divmod(index, columns)
            ymin, xmin = (rows - 1 - row) * size, col * size
            sheet[ymin:ymin + size, xmin:xmin + size] = pixels.reshape(size, size, 4)
            node.location = location
            node.rotation_mode = mode
            node.rotation_euler = euler
            node.rotation_quaternion = quaternion
            for obj in reference:
                bpy.data.objects.remove(obj, do_unlink=True)
    result = bpy.data.images.new(f"Poses {asset_id}", columns * size, rows * size, alpha=True)
    result.pixels.foreach_set(sheet.ravel())
    result.filepath_raw = str(output / f"poses-{asset_id}.png")
    result.file_format = "PNG"
    result.save()
    print(f"ROBOT_POSES {asset_id} {len(tiles)} tiles {result.filepath_raw}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("asset_id")
    parser.add_argument("--size", type=int, default=550, help="Pixels per pose tile")
    parser.add_argument("--out", type=Path, default=ROOT / "assets/v3/iterations/robots-models")
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    render(args.asset_id, args.size, args.out.resolve())

#!/usr/bin/env python3
"""Checks that Blender's cameras see what the JS core says they see.

    python3 blender/tests/parity_test.py

Node writes takes files with the picture position the core expects for every joint (make_parity.mjs), Blender
builds each take with build.py and projects the same joints through its own cameras. They must agree to within
half a percent of the picture. Covers roll, handheld shake, coverage cameras and 16:9, 9:16 and 2.39:1.
Renders nothing. Uses the Blender named by REHEARSAL_BLENDER, else "blender" on PATH. Exit code 0 on success.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TOLERANCE = 0.005


def inside_blender():
    import bpy
    from bpy_extras.object_utils import world_to_camera_view
    from mathutils import Vector

    sys.path.insert(0, os.path.join(HERE, "..", "rehearsal_takes"))
    import build

    folder = sys.argv[sys.argv.index("--") + 1]
    worst, total = 0.0, 0
    for name in sorted(os.listdir(folder)):
        if not name.endswith(".json"):
            continue
        with open(os.path.join(folder, name), encoding="utf-8") as fh:
            meta = json.load(fh)
        take = meta["takes"][0]
        built = build.build_take(take, meta, clear=True)
        scene = bpy.context.scene
        file_worst, by_cam = 0.0, {}
        for e in take["expect"]:
            cam = built["cameras"][e["camera"]]
            scene.camera = cam
            if scene.frame_current != e["frame"]:
                scene.frame_set(e["frame"])
            bpy.context.view_layer.update()
            co = world_to_camera_view(scene, cam, Vector(build.to_world(e["p"])))
            err = max(abs(co.x - e["u"]), abs((1.0 - co.y) - e["v"]))
            file_worst = max(file_worst, err)
            by_cam[e["camera"]] = max(by_cam.get(e["camera"], 0.0), err)
            total += 1
        print("PARITY %s: %d points, worst error %.5f of the picture (%s)" % (
            name, len(take["expect"]), file_worst, ", ".join("%s %.4f" % kv for kv in sorted(by_cam.items()))))
        worst = max(worst, file_worst)
    print("PARITY total %d points, worst %.5f (limit %.3f)" % (total, worst, TOLERANCE))
    sys.exit(0 if total and worst <= TOLERANCE else 1)


def main():
    import shutil
    import subprocess
    import tempfile

    blender = os.environ.get("REHEARSAL_BLENDER") or "blender"
    node = os.environ.get("REHEARSAL_NODE") or "node"
    tmp = tempfile.mkdtemp(prefix="rehearsal-takes-parity-")
    try:
        subprocess.run([node, os.path.join(HERE, "make_parity.mjs"), tmp], check=True, stdout=subprocess.DEVNULL)
        p = subprocess.run([blender, "-b", "--factory-startup", "-P", os.path.abspath(__file__), "--", tmp],
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=600)
        out = p.stdout.decode("utf-8", "replace")
        lines = [l for l in out.splitlines() if l.startswith("PARITY")]
        print("\n".join(lines) if lines else out[-3000:])
        print("ok" if p.returncode == 0 else "FAIL: Blender and the JS core disagree on where things are in the picture")
        return p.returncode
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    try:
        import bpy  # noqa: F401
    except ImportError:
        sys.exit(main())
    inside_blender()

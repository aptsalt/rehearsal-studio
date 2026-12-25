# SPDX-License-Identifier: MIT
"""Headless check of the Rehearsal Takes interface.

    blender -b --factory-startup --python blender/tests/ui_register_test.py

Registers the add-on, checks the panel, operators and state, drives the
operators against a small fixture (no rendering, no real takes.js), then
unregisters and checks nothing is left behind. Exits non-zero on failure.
"""

import json
import os
import shutil
import sys
import tempfile
import traceback
import types

import addon_utils
import bpy

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))  # <repo>/blender

MODULE = "rehearsal_takes"
OPERATORS = ("explore_takes", "use_take", "stop_job", "refresh_takes", "load_take", "view_camera", "play_cut")
TYPES = ("REHEARSAL_PT_takes", "REHEARSAL_UL_takes") + tuple("REHEARSAL_OT_" + n for n in OPERATORS)

checks = 0


def check(cond, text):
    global checks
    checks += 1
    if not cond:
        raise AssertionError(text)


def run(op, **kwargs):
    """Call an operator; a reported error raises RuntimeError in scripts."""
    try:
        return op(**kwargs), ""
    except RuntimeError as exc:
        return {"CANCELLED"}, str(exc)


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(text)


def fixture(tmp):
    scene_file = os.path.join(tmp, "project", "scene.json")
    scene = {
        "schema": "rehearsal-studio/0.2",
        "shots": [{"id": "s1aaaa", "name": "Asha walks in"}, {"id": "s2bbbb", "name": "The offer"}],
    }
    write(scene_file, json.dumps(scene))

    def take(tid, label, score, verdict, cams):
        return {
            "id": tid, "label": label, "why": "Shows the whole room so the walk reads.", "score": score,
            "parts": {"setup": "Wide master", "move": "Slow push in", "cuts": "Single camera", "blocking": "as blocked"},
            "shot": {},
            "baked": {
                "frames": 13, "props": [], "actors": [], "limbs": [],
                "cameras": [{"id": c, "name": n, "frames": []} for c, n in cams],
                "cuts": [{"t": 0, "camera": cams[0][0]}] + ([{"t": 0.5, "camera": cams[1][0]}] if len(cams) > 1 else []),
            },
            "media": {"cameras": {}, "cut": None, "sheet": None, "blend": None},
            "review": {"verdict": verdict, "note": "Clean read" if verdict else "", "by": "reviewer" if verdict else ""},
            "picked": False,
        }

    takes = {
        "schema": "rehearsal-takes/0.1", "shotId": "s1aaaa", "shotName": "Asha walks in",
        "aspect": "16:9", "fps": 12, "width": 640, "height": 360, "duration": 1,
        "takes": [
            take("T01", "Wide master, slow push in", 0.82, "keep", [("A", "Master"), ("B", "Close")]),
            take("T02", "Low angle, locked", 0.61, None, [("A", "Master")]),
        ],
    }
    write(os.path.join(tmp, "project", "media", "takes", "s1aaaa", "takes.json"), json.dumps(takes))
    return scene_file


def fake_repo(tmp, name, script):
    repo = os.path.join(tmp, name)
    write(os.path.join(repo, "scripts", "takes.js"), script)
    return repo


def fake_build_module(calls):
    """Stands in for build.py so the test does not depend on the real builder."""
    mod = types.ModuleType(MODULE + ".build")

    def build_take(take, meta, clear=True):
        calls.append((take["id"], meta, clear))
        scene = bpy.context.scene
        if clear:
            for ob in list(scene.objects):
                bpy.data.objects.remove(ob, do_unlink=True)
            scene.timeline_markers.clear()
        cams = {}
        for cam in take["baked"]["cameras"]:
            ob = bpy.data.objects.new("Cam_" + cam["id"], bpy.data.cameras.new("Cam_" + cam["id"]))
            scene.collection.objects.link(ob)
            cams[cam["id"]] = ob
        scene.frame_start, scene.frame_end = 1, take["baked"]["frames"]
        for cut in take["baked"]["cuts"]:
            marker = scene.timeline_markers.new(cut["camera"], frame=1 + round(cut["t"] * meta["fps"]))
            marker.camera = cams[cut["camera"]]

    mod.build_take = build_take
    return mod


def main(tmp):
    # --- register ---------------------------------------------------------
    addon_utils.enable(MODULE, default_set=True, persistent=False, handle_error=None)
    import rehearsal_takes
    from rehearsal_takes import ui

    check(rehearsal_takes.bl_info["blender"] <= (4, 0, 0), "bl_info must allow Blender 4.0")
    check(MODULE in bpy.context.preferences.addons, "add-on is not enabled")
    for name in TYPES:
        check(hasattr(bpy.types, name), "missing type " + name)
    for name in OPERATORS:
        check(getattr(bpy.ops.rehearsal, name).get_rna_type() is not None, "missing operator rehearsal." + name)
    panel = bpy.types.REHEARSAL_PT_takes
    check((panel.bl_space_type, panel.bl_region_type, panel.bl_category) == ("VIEW_3D", "UI", "Rehearsal"),
          "panel must sit in the 3D viewport sidebar, tab Rehearsal")
    wm = bpy.context.window_manager
    check(hasattr(wm, "rehearsal_takes"), "state missing on the window manager")
    state = wm.rehearsal_takes
    prefs = bpy.context.preferences.addons[MODULE].preferences
    check(hasattr(prefs, "repo_path") and hasattr(prefs, "node_path"), "preferences need repo and node paths")

    # --- manifest ---------------------------------------------------------
    manifest = open(os.path.join(os.path.dirname(rehearsal_takes.__file__), "blender_manifest.toml"), encoding="utf-8").read()
    try:
        import tomllib

        data = tomllib.loads(manifest)
        check(data["id"] == MODULE and data["type"] == "add-on", "manifest id or type is wrong")
        check(data["version"] == ".".join(str(n) for n in rehearsal_takes.bl_info["version"]),
              "manifest version must match bl_info")
        check(len(data["tagline"]) <= 64 and data["tagline"][-1].isalnum(), "tagline: 64 characters, no end punctuation")
    except ImportError:
        check('id = "rehearsal_takes"' in manifest, "manifest id is wrong")

    # --- scene and takes are read from disk -------------------------------
    scene_file = fixture(tmp)
    state.scene_file = scene_file
    items, error = ui.load_shots(scene_file)
    check(error == "" and [i[0] for i in items] == ["s1aaaa", "s2bbbb"], "shot chooser should list both shots")
    check(ui.current_shot(state) == "s1aaaa", "first shot should be chosen")
    check(len(state.takes) == 2, "two takes expected, got %d" % len(state.takes))
    first = state.takes[0]
    check((first.take_id, first.label, first.verdict) == ("T01", "Wide master, slow push in", "keep"), "take row is wrong")
    check(abs(first.score - 0.82) < 1e-6 and first.why and "Wide master" in first.parts, "score, why or parts missing")
    check(not first.rendered, "take without media must show as not rendered")
    state.shot = "s2bbbb"
    check(len(state.takes) == 0 and "Explore takes" in state.takes_note, "shot without takes should say what to do")
    state.shot = "s1aaaa"
    check(len(state.takes) == 2, "takes should come back with the shot")

    # --- load take, cameras, cut ------------------------------------------
    calls = []
    fake = fake_build_module(calls)
    real = sys.modules.get(MODULE + ".build")
    sys.modules[MODULE + ".build"] = fake
    had_attr = getattr(rehearsal_takes, "build", None)
    rehearsal_takes.build = fake
    try:
        state.take_index = 0
        result, error = run(bpy.ops.rehearsal.load_take)
        check(result == {"FINISHED"}, "load take failed: " + error)
        check(len(calls) == 1 and calls[0][0] == "T01" and calls[0][2] is True, "build_take(take, meta, clear=True) not called")
        meta = calls[0][1]
        check(meta["fps"] == 12 and meta["shotId"] == "s1aaaa" and "takes" not in meta, "meta should be the file header")
        check(state.loaded_take == "T01" and [c.cam_id for c in state.cameras] == ["A", "B"], "camera buttons not set")
        scene = bpy.context.scene
        check(scene.camera is not None and scene.camera.name == "Cam_A", "cut should start on camera A")
        result, error = run(bpy.ops.rehearsal.view_camera, camera="B")
        check(result == {"FINISHED"} and scene.camera.name == "Cam_B", "camera B should become active")
        result, error = run(bpy.ops.rehearsal.view_camera, camera="D")
        check(result == {"CANCELLED"} and "Camera D" in state.status and state.status_error, "missing camera needs a clear error")
        result, error = run(bpy.ops.rehearsal.play_cut)
        check(result == {"FINISHED"} and scene.camera.name == "Cam_A" and scene.frame_current == scene.frame_start,
              "play cut should go back to the first cut camera")
        check(ui.cut_camera(scene, scene.frame_end).name == "Cam_B", "markers should bind camera B after the cut")
    finally:
        sys.modules.pop(MODULE + ".build", None)
        if real is not None:
            sys.modules[MODULE + ".build"] = real
        if had_attr is not None:
            rehearsal_takes.build = had_attr
        elif hasattr(rehearsal_takes, "build"):
            del rehearsal_takes.build

    # --- node and repo errors are plain -----------------------------------
    prefs.repo_path = os.path.join(tmp, "nowhere")
    result, error = run(bpy.ops.rehearsal.explore_takes)
    check(result == {"CANCELLED"} and "repo not found" in state.status and "preferences" in state.status,
          "missing repo needs a clear error, got: " + state.status)

    ok_repo = fake_repo(tmp, "repo-ok", "console.log('ARGS ' + JSON.stringify(process.argv.slice(2)));\n")
    prefs.repo_path = ok_repo
    prefs.node_path = os.path.join(tmp, "no-such-node")
    result, error = run(bpy.ops.rehearsal.explore_takes)
    check(result == {"CANCELLED"} and "Node.js not found" in state.status and state.status_error,
          "missing node needs a clear error, got: " + state.status)
    check(not ui.job_running(), "no job may be left after an error")

    # --- real subprocess, only when node is on this machine ---------------
    prefs.node_path = ""
    node, _error = ui.find_node()
    if node:
        args_repo = fake_repo(
            tmp, "repo-args",
            "import {writeFileSync} from 'node:fs';\n"
            "writeFileSync(new URL('../args.json', import.meta.url), JSON.stringify(process.argv.slice(2)));\n"
            "console.log('explored');\n",
        )
        write(os.path.join(args_repo, "package.json"), '{"type": "module"}')
        prefs.repo_path = args_repo
        state.count, state.blocking, state.render = 4, True, False
        result, error = run(bpy.ops.rehearsal.explore_takes)
        check(result == {"FINISHED"}, "explore takes failed: " + error + " " + state.status)
        args = json.load(open(os.path.join(args_repo, "args.json"), encoding="utf-8"))
        check(args == [scene_file, "--shot", "s1aaaa", "--count", "4", "--blocking", "--no-render"],
              "wrong CLI arguments: %r" % args)
        check("2 takes ready" in state.status and not state.status_error, "status after explore: " + state.status)

        state.render = True
        run(bpy.ops.rehearsal.explore_takes)
        args = json.load(open(os.path.join(args_repo, "args.json"), encoding="utf-8"))
        check(args[-2:] == ["--blender", bpy.app.binary_path], "rendering should use this Blender: %r" % args)

        state.take_index = 1
        result, error = run(bpy.ops.rehearsal.use_take)
        args = json.load(open(os.path.join(args_repo, "args.json"), encoding="utf-8"))
        check(result == {"FINISHED"} and args == [scene_file, "--shot", "s1aaaa", "--pick", "T02"],
              "wrong pick arguments: %r" % args)

        bad_repo = fake_repo(tmp, "repo-bad", "console.error('Unknown option --pick');\nprocess.exit(2);\n")
        prefs.repo_path = bad_repo
        result, error = run(bpy.ops.rehearsal.use_take)
        check(result == {"CANCELLED"} and "Unknown option --pick" in state.status and "exit 2" in state.status
              and state.status_error, "CLI error must reach the panel, got: " + state.status)
        check(not ui.job_running(), "no job may be left after a failed run")
    else:
        print("ui_register_test: node not found, subprocess checks skipped")

    # --- unregister -------------------------------------------------------
    addon_utils.disable(MODULE, default_set=True, handle_error=None)
    check(not hasattr(bpy.types.WindowManager, "rehearsal_takes"), "state left on the window manager")
    for name in TYPES:
        check(not hasattr(bpy.types, name), "type left registered: " + name)
    check(MODULE not in bpy.context.preferences.addons, "add-on still enabled")

    # --- registers a second time (reload path) -----------------------------
    addon_utils.enable(MODULE, default_set=True, persistent=False, handle_error=None)
    check(hasattr(bpy.types, "REHEARSAL_PT_takes"), "second register failed")
    addon_utils.disable(MODULE, default_set=True, handle_error=None)
    check(not hasattr(bpy.types, "REHEARSAL_PT_takes"), "second unregister failed")

    # --- a prop on a lower, wider prop starts at that prop's top -------------
    from rehearsal_takes import build
    desk = {"label": "Table", "x": 0.2, "y": 0.5, "w": 1.2, "d": 0.8, "h": 0.75, "rot": 0}
    lamp = {"label": "Desk lamp", "x": 0.62, "y": 0.22, "w": 0.14, "d": 0.14, "h": 1.2, "rot": 0}
    away = dict(lamp, x=3.0)
    check(build._stands_on(lamp, [desk, lamp]) == 0.75, "a lamp on the desk does not start at the desk top")
    check(build._stands_on(away, [desk, away]) == 0.0, "a lamp beside the desk does not stand on the floor")
    check(build._stands_on(desk, [desk, lamp]) == 0.0, "the desk does not stand on the floor")
    chair = {"label": "Chair", "x": 0.2, "y": 0.7, "w": 0.5, "d": 0.5, "h": 0.9, "rot": 0}
    check(build._stands_on(chair, [desk, chair]) == 0.0, "a chair tucked under the desk does not stand on the floor")


if __name__ == "__main__":
    tmp = tempfile.mkdtemp(prefix="rehearsal-ui-test-")
    code = 0
    try:
        main(tmp)
        print("ui_register_test: OK (%d checks, Blender %s)" % (checks, bpy.app.version_string))
    except Exception:
        traceback.print_exc()
        print("ui_register_test: FAILED after %d checks" % checks)
        code = 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    sys.exit(code)

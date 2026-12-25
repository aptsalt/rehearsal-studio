# SPDX-License-Identifier: MIT
"""Side panel, operators and preferences for Rehearsal Takes.

No scene maths lives here. Takes are generated and baked by the Node CLI
(scripts/takes.js); this file only runs that CLI, lists what takes.json
holds, and asks build.py to build the selected take.
"""

import collections
import glob
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import textwrap
import threading
import time

import bpy
from bpy.props import (
    BoolProperty,
    CollectionProperty,
    EnumProperty,
    FloatProperty,
    IntProperty,
    StringProperty,
)
from bpy.types import AddonPreferences, Operator, Panel, PropertyGroup, UIList

CAMERA_IDS = ("A", "B", "C", "D", "E")
NO_SHOT = "NONE"


# --------------------------------------------------------------------------
# Paths: repo, node, scene.json, takes.json
# --------------------------------------------------------------------------

def _prefs(context=None):
    context = context or bpy.context
    addon = context.preferences.addons.get(__package__)
    return addon.preferences if addon else None


def _is_repo(path):
    return bool(path) and os.path.isfile(os.path.join(path, "scripts", "takes.js"))


def repo_candidates(context=None):
    """Places to look for the Rehearsal Studio repo, best first."""
    prefs = _prefs(context)
    out = []
    if prefs and prefs.repo_path.strip():
        out.append(os.path.abspath(bpy.path.abspath(prefs.repo_path.strip())))
        return out  # an explicit setting is never silently replaced
    if os.environ.get("REHEARSAL_REPO"):
        out.append(os.path.abspath(os.environ["REHEARSAL_REPO"]))
    # <repo>/blender/rehearsal_takes/ui.py when the add-on runs from a checkout
    out.append(os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))
    return out


def find_repo(context=None):
    """Return (repo_path, error). Exactly one of them is empty."""
    tried = repo_candidates(context)
    for path in tried:
        if _is_repo(path):
            return path, ""
    return "", (
        "Rehearsal Studio repo not found at %s. Set the repo folder in the "
        "add-on preferences. It must contain scripts/takes.js." % tried[0]
    )


def find_node(context=None):
    """Return (node_path, error). Exactly one of them is empty."""
    prefs = _prefs(context)
    wanted = (prefs.node_path.strip() if prefs else "") or os.environ.get("REHEARSAL_NODE", "") or "node"
    found = shutil.which(wanted)
    if not found and wanted == "node":
        # Blender started from a desktop launcher often has a short PATH.
        home = os.path.expanduser("~")
        extra = ["/usr/local/bin/node", "/opt/homebrew/bin/node", os.path.join(home, ".volta", "bin", "node")]
        extra += sorted(glob.glob(os.path.join(home, ".nvm", "versions", "node", "*", "bin", "node")), reverse=True)
        extra += [r"C:\Program Files\nodejs\node.exe"]
        found = next((p for p in extra if os.path.isfile(p)), None)
    if found:
        return found, ""
    return "", (
        "Node.js not found (%s). Install Node 18 or later, or set the Node "
        "path in the add-on preferences." % wanted
    )


def scene_path(state):
    raw = state.scene_file.strip()
    return os.path.abspath(bpy.path.abspath(raw)) if raw else ""


def takes_path(scene_file, shot_id):
    if not re.match(r"^[A-Za-z0-9_-]+$", str(shot_id)):    # the id becomes a folder name
        raise ValueError("Shot id %r cannot be used as a folder name. Use letters, numbers, - and _ only." % (shot_id,))
    return os.path.join(os.path.dirname(scene_file), "media", "takes", shot_id, "takes.json")


def read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


# --------------------------------------------------------------------------
# Shot chooser (dynamic enum; Blender needs the strings kept alive)
# --------------------------------------------------------------------------

_shot_cache = {"key": None, "items": [(NO_SHOT, "No shots", "Choose a scene.json first")], "error": ""}


def load_shots(path):
    """Return (items, error) for the shot enum, cached on path and mtime."""
    try:
        key = (path, os.path.getmtime(path)) if path else (path, 0)
    except OSError:
        key = (path, -1)
    if _shot_cache["key"] == key:
        return _shot_cache["items"], _shot_cache["error"]
    items, error = [], ""
    if not path:
        error = ""
    elif key[1] == -1:
        error = "scene.json not found. Choose the scene file again."
    else:
        try:
            shots = read_json(path).get("shots") or []
            for i, shot in enumerate(shots):
                shot_id = str(shot.get("id") or i + 1)
                name = str(shot.get("name") or "Shot %d" % (i + 1))
                items.append((shot_id, "%d. %s" % (i + 1, name), "Shot %d, id %s" % (i + 1, shot_id), i))
            if not items:
                error = "This scene has no shots. Block a shot in Rehearsal Studio first."
        except (OSError, ValueError, AttributeError) as exc:
            error = "Could not read scene.json: %s" % exc
    if not items:
        items = [(NO_SHOT, "No shots", "Choose a scene.json with at least one shot", 0)]
    _shot_cache.update(key=key, items=items, error=error)
    return items, error


def _shot_items(self, _context):
    return load_shots(scene_path(self))[0]


def current_shot(state):
    """The chosen shot id, or "" when there is none."""
    items, _error = load_shots(scene_path(state))
    ids = [item[0] for item in items]
    try:
        value = state.shot
    except TypeError:
        value = ""
    if value not in ids:
        value = ids[0]
    return "" if value == NO_SHOT else value


# --------------------------------------------------------------------------
# State
# --------------------------------------------------------------------------

class RehearsalTakeItem(PropertyGroup):
    take_id: StringProperty()
    label: StringProperty()
    why: StringProperty()
    parts: StringProperty()
    score: FloatProperty()
    verdict: StringProperty()
    note: StringProperty()
    by: StringProperty()
    picked: BoolProperty()
    rendered: BoolProperty()


class RehearsalCameraItem(PropertyGroup):
    cam_id: StringProperty()
    label: StringProperty()


def _on_scene_change(self, context):
    self.status = ""
    self.status_error = False
    reload_takes(self)


def _on_shot_change(self, context):
    reload_takes(self)


class RehearsalTakesState(PropertyGroup):
    scene_file: StringProperty(
        name="Scene",
        description="The scene.json written by Rehearsal Studio",
        subtype="FILE_PATH",
        update=_on_scene_change,
    )
    shot: EnumProperty(
        name="Shot",
        description="The shot to explore takes for",
        items=_shot_items,
        update=_on_shot_change,
    )
    count: IntProperty(
        name="Takes",
        description="How many different takes to generate",
        default=6, min=1, max=12,
    )
    blocking: BoolProperty(
        name="Vary blocking",
        description="Also try a different blocking of the actors, not only cameras and cuts",
        default=False,
    )
    render: BoolProperty(
        name="Render previews",
        description="Render every take from every camera in a second Blender running in the background. "
                    "Turn off to get the takes faster and watch them in this viewport only",
        default=True,
    )
    clear_scene: BoolProperty(
        name="Clear scene first",
        description="Remove what is in the current Blender scene before building the take",
        default=True,
    )
    takes: CollectionProperty(type=RehearsalTakeItem)
    take_index: IntProperty(name="Take", description="The selected take")
    takes_note: StringProperty()
    cameras: CollectionProperty(type=RehearsalCameraItem)
    loaded_take: StringProperty()
    status: StringProperty()
    status_error: BoolProperty()


def get_state(context=None):
    return (context or bpy.context).window_manager.rehearsal_takes


def selected_take(state):
    if 0 <= state.take_index < len(state.takes):
        return state.takes[state.take_index]
    return None


def set_status(state, text, error=False):
    state.status = text
    state.status_error = error


def reload_takes(state):
    """Fill the take list from takes.json. Returns the number of takes."""
    keep = selected_take(state)
    keep_id = keep.take_id if keep else ""
    state.takes.clear()
    state.takes_note = ""
    scene_file, shot_id = scene_path(state), current_shot(state)
    if not scene_file or not shot_id:
        return 0
    try:
        path = takes_path(scene_file, shot_id)
    except ValueError as exc:
        state.takes_note = str(exc)
        return 0
    if not os.path.isfile(path):
        state.takes_note = "No takes for this shot yet. Press Explore takes."
        return 0
    try:
        data = read_json(path)
        takes = data.get("takes") or []
    except (OSError, ValueError, AttributeError) as exc:
        state.takes_note = "Could not read takes.json: %s" % exc
        return 0
    for take in takes:
        item = state.takes.add()
        item.take_id = str(take.get("id", ""))
        item.label = str(take.get("label", ""))
        item.why = str(take.get("why", ""))
        parts = take.get("parts") or {}
        item.parts = " / ".join(str(parts[k]) for k in ("setup", "move", "cuts", "blocking") if parts.get(k))
        try:
            item.score = float(take.get("score") or 0)
        except (TypeError, ValueError):
            item.score = 0
        review = take.get("review") or {}
        item.verdict = str(review.get("verdict") or "")
        item.note = str(review.get("note") or "")
        item.by = str(review.get("by") or "")
        item.picked = bool(take.get("picked"))
        media = take.get("media") or {}
        item.rendered = bool(media.get("cut") or media.get("sheet"))
    index = next((i for i, item in enumerate(state.takes) if item.take_id == keep_id), 0)
    state.take_index = index
    if not takes:
        state.takes_note = "takes.json holds no takes. Press Explore takes."
    return len(state.takes)


def read_take(state, take_id):
    """Return (take, meta) from takes.json. Raises ValueError with a plain message."""
    scene_file, shot_id = scene_path(state), current_shot(state)
    path = takes_path(scene_file, shot_id)
    try:
        data = read_json(path)
    except (OSError, ValueError) as exc:
        raise ValueError("Could not read %s: %s" % (path, exc))
    take = next((t for t in data.get("takes") or [] if t.get("id") == take_id), None)
    if take is None:
        raise ValueError("Take %s is no longer in takes.json. Press Refresh." % take_id)
    meta = {key: value for key, value in data.items() if key != "takes"}
    meta["takesFile"] = path
    meta["sceneFile"] = scene_file
    return take, meta


# --------------------------------------------------------------------------
# Background job: one Node process at a time, read on a thread
# --------------------------------------------------------------------------

class Job:
    def __init__(self, args, cwd):
        self.args = args
        self.lines = collections.deque(maxlen=200)
        self.started = time.time()
        self.stopped = False
        kwargs = {}
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        else:
            kwargs["start_new_session"] = True  # so Stop also ends the Blender that Node starts
        self.proc = subprocess.Popen(
            args, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace", **kwargs
        )
        self.thread = threading.Thread(target=self._read, daemon=True)
        self.thread.start()

    def _read(self):
        for line in self.proc.stdout:
            line = line.strip()
            if line:
                self.lines.append(line)

    def running(self):
        return self.proc.poll() is None

    def last_line(self):
        return self.lines[-1] if self.lines else ""

    def tail(self, count=3):
        return " | ".join(list(self.lines)[-count:])

    def elapsed(self):
        return int(time.time() - self.started)

    def finish(self):
        self.thread.join(timeout=2)
        try:
            self.proc.stdout.close()
        except OSError:
            pass
        return self.proc.returncode

    def stop(self):
        self.stopped = True
        if not self.running():
            return
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(self.proc.pid)], capture_output=True)
            else:
                os.killpg(self.proc.pid, signal.SIGTERM)
        except (OSError, ProcessLookupError):
            self.proc.terminate()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


_job = None


def job_running():
    return _job is not None


def _redraw(context):
    wm = context.window_manager
    for window in wm.windows:
        for area in window.screen.areas:
            if area.type == "VIEW_3D":
                area.tag_redraw()


def cli_args(context, state, extra):
    """Return (args, repo, error) for a scripts/takes.js call."""
    repo, error = find_repo(context)
    if error:
        return None, "", error
    node, error = find_node(context)
    if error:
        return None, "", error
    scene_file = scene_path(state)
    if not scene_file or not os.path.isfile(scene_file):
        return None, "", "Choose the scene.json from Rehearsal Studio first."
    shot_id = current_shot(state)
    if not shot_id:
        return None, "", load_shots(scene_file)[1] or "Choose a shot first."
    args = [node, os.path.join(repo, "scripts", "takes.js"), scene_file, "--shot", shot_id] + extra
    return args, repo, ""


class JobOperator:
    """Runs one takes.js call without freezing Blender.

    With a window: a modal timer polls the process. Headless: waits for it.
    Subclasses give job_args(), working_text and done().
    """

    _timer = None

    @classmethod
    def poll(cls, context):
        return not job_running()

    def job_args(self, context, state):
        raise NotImplementedError

    def done(self, context, state, job):
        raise NotImplementedError

    def execute(self, context):
        global _job
        state = get_state(context)
        if _job is not None:
            self.report({"ERROR"}, "Another job is still running. Wait for it or press Stop.")
            return {"CANCELLED"}
        args, repo, error = self.job_args(context, state)
        if error:
            set_status(state, error, True)
            self.report({"ERROR"}, error)
            return {"CANCELLED"}
        try:
            _job = Job(args, repo)
        except OSError as exc:
            error = "Could not start Node (%s): %s. Check the Node path in the add-on preferences." % (args[0], exc)
            set_status(state, error, True)
            self.report({"ERROR"}, error)
            return {"CANCELLED"}
        set_status(state, self.working_text)
        if bpy.app.background or context.window is None:
            while _job.running():
                time.sleep(0.1)
            return self._finish(context)
        wm = context.window_manager
        self._timer = wm.event_timer_add(0.4, window=context.window)
        wm.modal_handler_add(self)
        return {"RUNNING_MODAL"}

    def modal(self, context, event):
        if event.type != "TIMER" or _job is None:
            return {"PASS_THROUGH"}
        state = get_state(context)
        if _job.running():
            line = _job.last_line()
            text = "%s %d s" % (self.working_text, _job.elapsed())
            set_status(state, "%s. %s" % (text, line) if line else text)
            _redraw(context)
            return {"PASS_THROUGH"}
        self._remove_timer(context)
        result = self._finish(context)
        _redraw(context)
        return result

    def cancel(self, context):
        # Blender is closing or loading a file: do not leave the process behind.
        global _job
        self._remove_timer(context)
        if _job is not None:
            _job.stop()
            _job = None

    def _remove_timer(self, context):
        if self._timer is not None:
            context.window_manager.event_timer_remove(self._timer)
            self._timer = None

    def _finish(self, context):
        global _job
        job, _job = _job, None
        code = job.finish()
        state = get_state(context)
        if job.stopped:
            set_status(state, "Stopped.")
            reload_takes(state)
            return {"CANCELLED"}
        if code != 0:
            error = "%s failed (exit %s). %s" % (self.bl_label, code, job.tail() or "No output from Node.")
            set_status(state, error, True)
            self.report({"ERROR"}, error)
            reload_takes(state)
            return {"CANCELLED"}
        self.done(context, state, job)
        return {"FINISHED"}


class REHEARSAL_OT_explore_takes(JobOperator, Operator):
    bl_idname = "rehearsal.explore_takes"
    bl_label = "Explore takes"
    bl_description = "Generate different takes of this shot: camera setups, moves and multi-camera cuts"
    working_text = "Exploring takes"

    def job_args(self, context, state):
        extra = ["--count", str(state.count)]
        if state.blocking:
            extra.append("--blocking")
        if state.render:
            if bpy.app.binary_path:
                extra += ["--blender", bpy.app.binary_path]
        else:
            extra.append("--no-render")
        return cli_args(context, state, extra)

    def done(self, context, state, job):
        count = reload_takes(state)
        if count:
            set_status(state, "%d takes ready. Select one and press Load take." % count)
        else:
            set_status(state, "Node finished but wrote no takes. %s" % job.tail(), True)


class REHEARSAL_OT_use_take(JobOperator, Operator):
    bl_idname = "rehearsal.use_take"
    bl_label = "Use this take"
    bl_description = "Write this take's cameras, cuts and blocking back into scene.json"
    working_text = "Writing take to scene.json"

    take_id: StringProperty(options={"SKIP_SAVE"})

    @classmethod
    def poll(cls, context):
        return not job_running() and selected_take(get_state(context)) is not None

    def job_args(self, context, state):
        take = selected_take(state)
        self._take = self.take_id or (take.take_id if take else "")
        if not self._take:
            return None, "", "Select a take first."
        return cli_args(context, state, ["--pick", self._take])

    def done(self, context, state, job):
        reload_takes(state)
        set_status(state, "Take %s is now the shot in scene.json." % self._take)


class REHEARSAL_OT_stop_job(Operator):
    bl_idname = "rehearsal.stop_job"
    bl_label = "Stop"
    bl_description = "Stop the running job"

    @classmethod
    def poll(cls, context):
        return job_running()

    def execute(self, context):
        if _job is not None:
            _job.stop()  # the modal operator sees it end on its next tick
        return {"FINISHED"}


class REHEARSAL_OT_refresh_takes(Operator):
    bl_idname = "rehearsal.refresh_takes"
    bl_label = "Refresh"
    bl_description = "Read the shots and takes from disk again"

    def execute(self, context):
        state = get_state(context)
        _shot_cache["key"] = None
        reload_takes(state)
        return {"FINISHED"}


# --------------------------------------------------------------------------
# Build, cameras, playback
# --------------------------------------------------------------------------

def find_camera(scene, cam_id):
    """Find the camera object build.py made for camera A..E."""
    cams = [ob for ob in scene.objects if ob.type == "CAMERA"]
    for key in ("rehearsal_camera_id", "rehearsal_camera", "camera_id"):
        for ob in cams:
            if str(ob.get(key, "")) == cam_id:
                return ob
    for ob in cams:
        if ob.name == cam_id:
            return ob
    for ob in cams:  # "Cam_A", "Camera A Master", "A Master", "take.cam.A"
        tokens = [t for t in re.split(r"[^A-Za-z0-9]+", ob.name) if t]
        if cam_id in tokens or any(re.fullmatch(r"(?i:cam|camera)" + cam_id, t) for t in tokens):
            return ob
    return None


def _view(context):
    space = context.space_data
    return space if space is not None and space.type == "VIEW_3D" else None


def _look_through(context, camera):
    """Point this viewport at one camera, or at the cut when camera is None."""
    space = _view(context)
    if space is None:
        return
    space.use_local_camera = camera is not None
    if camera is not None:
        space.camera = camera
    if space.region_3d is not None:
        space.region_3d.view_perspective = "CAMERA"


def cut_camera(scene, frame):
    """The camera the timeline markers bind at this frame."""
    best = None
    for marker in scene.timeline_markers:
        if marker.camera is not None and marker.frame <= frame and (best is None or marker.frame >= best.frame):
            best = marker
    return best.camera if best else None


def viewing(context):
    """Camera id this viewport looks through, or "" when it follows the cut."""
    space = _view(context)
    if space is None or not space.use_local_camera or space.camera is None:
        return ""
    scene = context.scene
    return next((cid for cid in CAMERA_IDS if find_camera(scene, cid) == space.camera), "")


class REHEARSAL_OT_load_take(Operator):
    bl_idname = "rehearsal.load_take"
    bl_label = "Load take"
    bl_description = "Build the selected take in the current scene: actors, props, cameras and cut markers"
    bl_options = {"REGISTER", "UNDO"}

    take_id: StringProperty(options={"SKIP_SAVE"})

    @classmethod
    def poll(cls, context):
        return selected_take(get_state(context)) is not None

    def execute(self, context):
        state = get_state(context)
        item = selected_take(state)
        take_id = self.take_id or (item.take_id if item else "")
        try:
            take, meta = read_take(state, take_id)
        except ValueError as exc:
            return self._fail(state, str(exc))
        if not take.get("baked"):
            return self._fail(state, "Take %s has no baked data. Press Explore takes again." % take_id)
        try:
            from . import build
        except ImportError as exc:
            return self._fail(state, "The take builder (build.py) is missing from the add-on: %s" % exc)
        try:
            build.build_take(take, meta, clear=state.clear_scene)
        except Exception as exc:  # the builder is another module; show what it said
            import traceback

            traceback.print_exc()
            return self._fail(state, "Could not build take %s: %s" % (take_id, exc))

        state.cameras.clear()
        for cam in (take["baked"].get("cameras") or [])[: len(CAMERA_IDS)]:
            entry = state.cameras.add()
            entry.cam_id = str(cam.get("id", ""))
            entry.label = str(cam.get("name") or "")
        state.loaded_take = take_id
        scene = context.scene
        scene.frame_set(scene.frame_start)
        first = cut_camera(scene, scene.frame_start)
        if first is not None:
            scene.camera = first
        _look_through(context, None)
        set_status(state, "Take %s loaded. Play the cut or look through a camera." % take_id)
        return {"FINISHED"}

    def _fail(self, state, text):
        set_status(state, text, True)
        self.report({"ERROR"}, text)
        return {"CANCELLED"}


class REHEARSAL_OT_view_camera(Operator):
    bl_idname = "rehearsal.view_camera"
    bl_label = "Look through camera"
    bl_description = "Make this the active camera and look through it. The cut markers stay in place"
    bl_options = {"REGISTER", "UNDO"}

    camera: StringProperty(name="Camera", default="A")

    def execute(self, context):
        scene = context.scene
        cam = find_camera(scene, self.camera)
        if cam is None:
            text = "Camera %s is not in this scene. Press Load take first." % self.camera
            set_status(get_state(context), text, True)
            self.report({"ERROR"}, text)
            return {"CANCELLED"}
        scene.camera = cam
        # Markers move scene.camera again on the next frame; the viewport's own
        # camera keeps this view on the chosen one while it plays.
        _look_through(context, cam)
        return {"FINISHED"}


class REHEARSAL_OT_play_cut(Operator):
    bl_idname = "rehearsal.play_cut"
    bl_label = "Play cut"
    bl_description = "Play the take from the start with the markers switching cameras"

    def execute(self, context):
        scene = context.scene
        screen = context.screen
        if screen is not None and screen.is_animation_playing:
            bpy.ops.screen.animation_cancel(restore_frame=False)
            return {"FINISHED"}
        _look_through(context, None)
        scene.frame_set(scene.frame_start)
        first = cut_camera(scene, scene.frame_start)
        if first is not None:
            scene.camera = first
        if screen is not None and not bpy.app.background:
            bpy.ops.screen.animation_play()
        return {"FINISHED"}


# --------------------------------------------------------------------------
# Interface
# --------------------------------------------------------------------------

def _verdict_icon(item):
    if item.picked:
        return "SOLO_ON"
    if item.verdict == "keep":
        return "CHECKMARK"
    if item.verdict == "drop":
        return "X"
    return "DOT"


def _wrapped(layout, context, text, icon="NONE", alert=False):
    region = context.region
    scale = context.preferences.system.ui_scale or 1
    chars = max(24, int(((region.width if region else 300) - 40) / (6.5 * scale)))
    col = layout.column(align=True)
    col.alert = alert
    col.scale_y = 0.85
    # The icon takes about four characters of the first line; reserve them so
    # Blender does not cut that line short with "...".
    indent = " " * 4 if icon != "NONE" else ""
    lines = textwrap.wrap(text, chars, initial_indent=indent)[:8]
    for i, line in enumerate(lines):
        col.label(text=line.strip() if i == 0 else line, icon=icon if i == 0 else "NONE")


class REHEARSAL_UL_takes(UIList):
    def draw_item(self, context, layout, data, item, icon, active_data, active_propname, index):
        row = layout.row(align=True)
        row.active = item.verdict != "drop"
        row.label(text="%s  %s" % (item.take_id, item.label), icon=_verdict_icon(item))
        sub = row.row(align=True)
        sub.alignment = "RIGHT"
        sub.label(text="%.2f" % item.score, icon="FILE_MOVIE" if item.rendered else "NONE")


class REHEARSAL_PT_takes(Panel):
    bl_idname = "REHEARSAL_PT_takes"
    bl_label = "Takes"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Rehearsal"

    def draw(self, context):
        layout = self.layout
        state = get_state(context)
        busy = job_running()
        scene_file = scene_path(state)

        col = layout.column()
        col.enabled = not busy
        col.prop(state, "scene_file", text="")
        if not scene_file:
            col.label(text="Choose the scene.json from Rehearsal Studio", icon="INFO")
        else:
            _items, error = load_shots(scene_file)
            if error:
                _wrapped(col, context, error, icon="ERROR", alert=True)
            else:
                row = col.row(align=True)
                row.prop(state, "shot", text="")
                row.operator("rehearsal.refresh_takes", text="", icon="FILE_REFRESH")

        box = layout.box()
        col = box.column()
        col.enabled = not busy
        row = col.row(align=True)
        row.prop(state, "count")
        row.prop(state, "blocking", toggle=True)
        col.prop(state, "render")
        row = box.row(align=True)
        row.scale_y = 1.3
        if busy:
            row.operator("rehearsal.stop_job", icon="CANCEL")
        else:
            row.operator("rehearsal.explore_takes", icon="VIEW_CAMERA")
        if state.status:
            _wrapped(box, context, state.status, icon="ERROR" if state.status_error else "INFO", alert=state.status_error)

        if not len(state.takes):
            if state.takes_note:
                _wrapped(layout, context, state.takes_note)
            return

        layout.template_list("REHEARSAL_UL_takes", "", state, "takes", state, "take_index", rows=4)
        item = selected_take(state)
        if item is None:
            return
        box = layout.box()
        if item.why:
            _wrapped(box, context, item.why)
        if item.parts:
            _wrapped(box, context, item.parts, icon="CAMERA_DATA")
        if item.picked:
            box.label(text="In use in scene.json", icon="SOLO_ON")
        if item.verdict or item.note:
            verdict = {"keep": "Keep", "drop": "Drop"}.get(item.verdict, "Note")
            by = " (%s)" % item.by if item.by else ""
            note = ": %s" % item.note if item.note else ""
            _wrapped(box, context, "%s%s%s" % (verdict, by, note), icon=_verdict_icon(item))
        if not item.rendered:
            box.label(text="Not rendered yet", icon="TIME")

        row = layout.row(align=True)
        row.scale_y = 1.3
        row.operator("rehearsal.load_take", icon="IMPORT")
        row.prop(state, "clear_scene", text="", icon="TRASH")

        if state.loaded_take:
            loaded = layout.column(align=True)
            loaded.label(text="Loaded: take %s" % state.loaded_take)
            now = viewing(context)
            row = loaded.row(align=True)
            for cam in state.cameras:
                op = row.operator("rehearsal.view_camera", text=cam.cam_id, depress=(now == cam.cam_id))
                op.camera = cam.cam_id
            playing = context.screen is not None and context.screen.is_animation_playing
            loaded.operator(
                "rehearsal.play_cut",
                text="Pause" if playing else "Play cut",
                icon="PAUSE" if playing else "PLAY",
                depress=(now == "" and playing),
            )

        row = layout.row()
        row.scale_y = 1.3
        row.enabled = not busy
        row.operator("rehearsal.use_take", icon="CHECKMARK")


class RehearsalTakesPreferences(AddonPreferences):
    bl_idname = __package__

    repo_path: StringProperty(
        name="Repo folder",
        description="The Rehearsal Studio folder that contains scripts/takes.js. "
                    "Leave empty when the add-on runs from inside the repo",
        subtype="DIR_PATH",
    )
    node_path: StringProperty(
        name="Node path",
        description="The Node.js program, version 18 or later. Leave empty to use node from PATH",
        subtype="FILE_PATH",
    )

    def draw(self, context):
        layout = self.layout
        layout.prop(self, "repo_path")
        repo, error = find_repo(context)
        layout.label(text=error or "Using %s" % repo, icon="ERROR" if error else "CHECKMARK")
        layout.prop(self, "node_path")
        node, error = find_node(context)
        layout.label(text=error or "Using %s" % node, icon="ERROR" if error else "CHECKMARK")


CLASSES = (
    RehearsalTakeItem,
    RehearsalCameraItem,
    RehearsalTakesState,
    RehearsalTakesPreferences,
    REHEARSAL_OT_explore_takes,
    REHEARSAL_OT_use_take,
    REHEARSAL_OT_stop_job,
    REHEARSAL_OT_refresh_takes,
    REHEARSAL_OT_load_take,
    REHEARSAL_OT_view_camera,
    REHEARSAL_OT_play_cut,
    REHEARSAL_UL_takes,
    REHEARSAL_PT_takes,
)


def register():
    for cls in CLASSES:
        bpy.utils.register_class(cls)
    bpy.types.WindowManager.rehearsal_takes = bpy.props.PointerProperty(type=RehearsalTakesState)


def unregister():
    global _job
    if _job is not None:
        _job.stop()
        _job = None
    del bpy.types.WindowManager.rehearsal_takes
    for cls in reversed(CLASSES):
        bpy.utils.unregister_class(cls)
    _shot_cache["key"] = None

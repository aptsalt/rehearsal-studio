# Renders one built take: a clip per camera, the cut assembled from those clips' frames, a contact sheet
# and the .blend file.
#
# Every camera is rendered once to a JPEG sequence in a scratch folder. ffmpeg then makes the per-camera
# mp4s, cut.mp4 (the same frames picked by the cut list, so nothing is rendered twice and the cut is frame
# exact) and sheet.jpg. The scratch folder is removed afterwards.
#
# RENDER ENGINE, as measured on an aarch64 Linux machine with an NVIDIA GPU (Blender 4.0.2 from apt):
#   Workbench, blender -b            crashes (segfault inside libnvidia-glcore, with or without DISPLAY)
#   EEVEE, blender -b                crashes the same way
#   Workbench on Mesa software GL    works, but only with an X display to borrow:
#                                    __GLX_VENDOR_LIBRARY_NAME=mesa LIBGL_ALWAYS_SOFTWARE=1 DISPLAY=:1
#   Cycles on CPU, low samples       works everywhere, no GL at all
# So the default is Cycles on CPU with few samples and no denoiser: it is the cheapest engine that works
# headless on any machine. Set REHEARSAL_TAKES_ENGINE=workbench (or eevee) where GL is known to work.
# Timings at 640x360, 12 fps, 61 frames: 2 cameras 15.7 s with Cycles (6 samples, 8 threads) against
# 14.9 s with Workbench on Mesa, so Workbench buys nothing here. 1 camera 7 s, 3 cameras 26 s.
# REHEARSAL_TAKES_SAMPLES changes the Cycles sample count.

import os
import re
import shutil
import subprocess
import time

import bpy

try:
    from . import build
except ImportError:                                        # run as plain scripts by cli.py
    import build

FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/Arial.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
]
SHEET_COLUMNS = 5
SHEET_CELL_W = 320


def ffmpeg_bin():
    return os.environ.get("REHEARSAL_FFMPEG") or "ffmpeg"


def pick_engine():
    want = (os.environ.get("REHEARSAL_TAKES_ENGINE") or "").strip().lower()
    if want in ("workbench", "blender_workbench"):
        return "BLENDER_WORKBENCH"
    if want in ("eevee", "blender_eevee", "blender_eevee_next"):
        engines = [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties["engine"].enum_items]
        return "BLENDER_EEVEE_NEXT" if "BLENDER_EEVEE_NEXT" in engines else "BLENDER_EEVEE"
    return "CYCLES"


def setup_engine(scene, engine=None):
    engine = engine or pick_engine()
    if engine == "CYCLES":
        try:
            import addon_utils
            addon_utils.enable("cycles", default_set=False)
        except Exception:
            pass
    scene.render.engine = engine
    try:
        scene.view_settings.view_transform = "Standard"     # keep actor colours as picked
    except TypeError:
        pass
    if engine == "CYCLES":
        c = scene.cycles
        c.device = "CPU"
        c.samples = int(os.environ.get("REHEARSAL_TAKES_SAMPLES") or 6)
        c.use_adaptive_sampling = False
        c.use_denoising = False
        c.max_bounces = 1
        c.diffuse_bounces = 1
        c.glossy_bounces = 0
        c.transmission_bounces = 0
        c.caustics_reflective = False
        c.caustics_refractive = False
        scene.render.use_persistent_data = True
        scene.render.threads_mode = "FIXED"                 # leave room for whatever else the machine runs
        scene.render.threads = max(1, min(8, (os.cpu_count() or 4) // 2))
    elif engine == "BLENDER_WORKBENCH":
        sh = scene.display.shading
        sh.light = "STUDIO"
        sh.color_type = "OBJECT"
        sh.show_shadows = True
        sh.shadow_intensity = 0.25
        sh.show_cavity = True
        scene.display.render_aa = "5"
    return engine


# ---------------------------------------------------------------- ffmpeg helpers

def _font():
    for f in FONT_CANDIDATES:
        if os.path.isfile(f):
            return f
    return None


def _txt(s, limit=60):
    """Text that is safe inside a quoted drawtext value: letters, digits and a few marks only."""
    keep = " .,-_+()/'"
    s = "".join(ch if (ch.isalnum() and ord(ch) < 128) or ch in keep else " " for ch in str(s))
    s = " ".join(s.split())[:limit]
    return s.replace("'", "'\\\\\\''")                     # an apostrophe: close the quote, escaped quote, reopen


def _drawtext(text, size, x="8", y="h-th-8", enable=None, limit=60):
    font = _font()
    parts = ["text='%s'" % _txt(text, limit), "fontsize=%d" % size, "fontcolor=white", "box=1", "boxcolor=black@0.55",
             "boxborderw=4", "x=%s" % x, "y=%s" % y]
    if font:
        parts.insert(0, "fontfile='%s'" % font.replace(":", "\\:"))
    if enable:
        parts.append("enable='%s'" % enable)
    return "drawtext=" + ":".join(parts)


def _run(cmd):
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if p.returncode != 0:
        tail = p.stdout.decode("utf-8", "replace")[-600:]
        raise RuntimeError("ffmpeg failed (%s). Is ffmpeg installed and on PATH? Last output: %s" % (p.returncode, tail))


def _encode(pattern_or_list, fps, out, filters, is_concat=False):
    """Encode an image sequence to a small H.264 mp4 that plays in browsers. Tries with the burnt-in
    labels first, then without them if this ffmpeg has no drawtext."""
    src = ["-f", "concat", "-safe", "0", "-i", pattern_or_list] if is_concat else \
          ["-framerate", "%g" % fps, "-start_number", "0", "-i", pattern_or_list]
    tail = ["-r", "%g" % fps, "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
            "-g", str(max(1, int(round(fps)))), "-movflags", "+faststart", "-an", out]
    base = [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error"] + src
    if filters:
        try:
            _run(base + ["-vf", ",".join(filters)] + tail)
            return
        except RuntimeError:
            pass
    _run(base + tail)


def _frame_path(frames_dir, cam_id, i):
    return os.path.join(frames_dir, cam_id, "%04d.jpg" % i)


def _sheet(take, meta, frames_dir, cam_ids, cam_names, n_frames, cuts, out):
    fps = float(meta.get("fps", 12) or 12)
    w, h = bpy.context.scene.render.resolution_x, bpy.context.scene.render.resolution_y
    cw = SHEET_CELL_W
    ch = build.even(cw * h / w)
    picks = [int(round(k * (n_frames - 1) / (SHEET_COLUMNS - 1))) for k in range(SHEET_COLUMNS)] if n_frames > 1 else [0] * SHEET_COLUMNS

    def live(i):
        cur = cuts[0][1]
        for fr, cid in cuts:
            if fr <= i:
                cur = cid
        return cur

    def make(labels):
        cmd = [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error"]
        chains, tags, layout, n = [], [], [], 0
        for r, cid in enumerate(cam_ids):
            for k, i in enumerate(picks):
                cmd += ["-i", _frame_path(frames_dir, cid, i)]
                f = "[%d:v]scale=%d:%d" % (n, cw, ch)
                if labels:
                    # On a take with several cameras, mark the frames the edit is on at that moment.
                    text = "%s %s  %.1fs%s" % (cid, cam_names.get(cid, ""), i / fps, "  (in the edit)" if len(cam_ids) > 1 and live(i) == cid else "")
                    f += "," + _drawtext(text, 13, "6", "h-th-6")
                chains.append(f + "[c%d]" % n)
                tags.append("[c%d]" % n)
                layout.append("%d_%d" % (k * cw, r * ch))
                n += 1
        graph = ";".join(chains) + ";" + "".join(tags) + "xstack=inputs=%d:layout=%s[g]" % (n, "|".join(layout))
        head = 26
        graph += ";[g]pad=iw:ih+%d:0:%d:color=0x202020" % (head, head)
        if labels:
            title = "%s - %s (%s)" % (take.get("id", ""), take.get("label", ""), meta.get("shotName", ""))
            if len(cam_ids) > 1:
                title += "   one row per camera"
            graph += "," + _drawtext(title, 14, "8", "5", limit=150).replace("box=1:boxcolor=black@0.55:boxborderw=4:", "")
        graph += "[o]"
        _run(cmd + ["-filter_complex", graph, "-map", "[o]", "-frames:v", "1", "-q:v", "3", "-update", "1", out])

    try:
        make(True)
    except RuntimeError:
        make(False)


# ---------------------------------------------------------------- the take

def render_take(take, meta, out_dir, built=None, keep_frames=False):
    """Build and render `take` into out_dir. Returns the take's media object, with paths relative to the
    folder that holds out_dir (the takes.json folder):
      {"cameras": {"A": "T01/A.mp4", ...}, "cut": "T01/cut.mp4", "sheet": "T01/sheet.jpg", "blend": "T01/take.blend"}
    Pass built=<result of build_take> if the take is already built in the current scene."""
    t0 = time.time()
    scene = bpy.context.scene
    meta = build.take_meta(take, meta)
    info = built or build.build_take(take, meta, clear=True)
    cams, n_frames, cuts = info["cameras"], info["frames"], info["cuts"]
    if not cams:
        raise RuntimeError("Take %s has no cameras baked, so there is nothing to render." % take.get("id"))
    fps = float(meta.get("fps", 12) or 12)
    take_id = str(take.get("id") or "take")
    rel = os.path.basename(os.path.normpath(out_dir))
    os.makedirs(out_dir, exist_ok=True)
    frames_dir = os.path.join(out_dir, ".frames")
    shutil.rmtree(frames_dir, ignore_errors=True)

    engine = setup_engine(scene)
    r = scene.render
    r.image_settings.file_format = "JPEG"
    r.image_settings.quality = 92
    r.image_settings.color_mode = "RGB"
    r.use_file_extension = True
    r.use_overwrite = True
    r.film_transparent = False

    cam_ids = list(cams.keys())
    bad = [c for c in cam_ids if not re.match(r"^[A-Za-z0-9_-]{1,20}$", str(c))]
    if bad:                                             # each id is a folder and a file name under out_dir
        raise RuntimeError("Take %s has camera ids that cannot be file names: %r" % (take_id, bad))
    cam_names = {}
    for c in (take.get("baked") or {}).get("cameras") or []:
        cam_names[str(c.get("id"))] = str(c.get("name") or "")

    # Markers bound to cameras would switch the camera mid-render, so they come off while each camera
    # is rendered on its own and go back on before the file is saved.
    build.clear_cut_markers()
    try:
        for cid in cam_ids:
            scene.camera = cams[cid]
            r.filepath = os.path.join(frames_dir, cid, "")
            bpy.ops.render.render(animation=True)
    finally:
        build.bind_cut_markers(take, meta, cams)
        scene.camera = cams.get(cuts[0][1]) or cams[cam_ids[0]]
        scene.frame_set(0)

    media = {"cameras": {}, "cut": None, "sheet": None, "blend": None}
    for cid in cam_ids:
        out = os.path.join(out_dir, "%s.mp4" % cid)
        label = "%s  %s %s" % (take_id, cid, cam_names.get(cid, ""))
        _encode(os.path.join(frames_dir, cid, "%04d.jpg"), fps, out, [_drawtext(label, 14)])
        media["cameras"][cid] = "%s/%s.mp4" % (rel, cid)

    # The cut: for each frame, the frame of whichever camera is live.
    bounds = [(fr, cid) for fr, cid in cuts if cid in cams] or [(0, cam_ids[0])]
    lines, filters = [], []
    for k, (fr, cid) in enumerate(bounds):
        end = (bounds[k + 1][0] if k + 1 < len(bounds) else n_frames) - 1
        if end < fr:
            continue
        for i in range(fr, min(end, n_frames - 1) + 1):
            lines.append("file '%s'\nduration %.6f" % (_frame_path(frames_dir, cid, i).replace("'", "'\\''"), 1.0 / fps))
        filters.append(_drawtext("%s  %s %s" % (take_id, cid, cam_names.get(cid, "")), 14,
                                 enable="between(n,%d,%d)" % (fr, end)))
    list_file = os.path.join(frames_dir, "cut.txt")
    with open(list_file, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    _encode(list_file, fps, os.path.join(out_dir, "cut.mp4"), filters, is_concat=True)
    media["cut"] = "%s/cut.mp4" % rel

    _sheet(take, meta, frames_dir, cam_ids, cam_names, n_frames, bounds, os.path.join(out_dir, "sheet.jpg"))
    media["sheet"] = "%s/sheet.jpg" % rel

    r.filepath = "//"                                      # do not leave a scratch path in the saved file
    blend = os.path.join(out_dir, "take.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend, copy=True, compress=True, check_existing=False)
    for stale in (blend + "1",):
        if os.path.exists(stale):
            os.remove(stale)
    media["blend"] = "%s/take.blend" % rel

    if not keep_frames:
        shutil.rmtree(frames_dir, ignore_errors=True)
    render_take.last = {"engine": engine, "seconds": round(time.time() - t0, 1), "blender": bpy.app.version_string}
    return media


render_take.last = None


# ---------------------------------------------------------------- layout clips for the local AI clip lane

def render_layout(take, meta, out_dir, camera_ids=None):
    """Render clean neutral-clay layout clips of `take`, one mp4 per camera, for LTX Layout-To-Render:
    light grey figures, dark grey props on a dark grey floor, the room's walls (indoors), no labels, no grid, no colour. Each clip has exactly
    baked.frames frames at the file's fps (h264, yuv420p). Returns {camera_id: absolute path}."""
    t0 = time.time()
    scene = bpy.context.scene
    info = build.build_take(take, meta, clear=True, layout=True)
    cams, n_frames = info["cameras"], info["frames"]
    ids = list(cams.keys()) if not camera_ids else list(camera_ids)
    missing = [c for c in ids if c not in cams]
    if missing or not ids:
        raise RuntimeError("Take %s has cameras %s, not %s." % (take.get("id"), ", ".join(cams.keys()) or "none", ", ".join(missing) or "any"))
    fps = float(meta.get("fps", 24) or 24)
    out_dir = os.path.abspath(out_dir)
    os.makedirs(out_dir, exist_ok=True)
    frames_dir = os.path.join(out_dir, ".frames")
    shutil.rmtree(frames_dir, ignore_errors=True)

    setup_engine(scene, "CYCLES")
    c = scene.cycles
    # Direct light only (no bounces) from two hard suns plus a little self-light in the material: that is noise
    # free at a few samples, which only anti-alias the edges. Denoising stays off.
    c.samples = int(os.environ.get("REHEARSAL_LAYOUT_SAMPLES") or 6)
    c.use_denoising = False
    c.max_bounces = 0
    c.diffuse_bounces = 0
    scene.view_settings.view_transform = "Standard"
    r = scene.render
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGB"
    r.image_settings.compression = 1
    r.use_file_extension = True
    r.use_overwrite = True
    r.film_transparent = False

    build.clear_cut_markers()                              # a marker would switch the camera mid-clip
    painter_only = [ob for actor in info.get("actors") or [] for ob in actor["objects"] if ob.get("rehearsal_painter_only")]
    for ob in painter_only:                                # not in the clips; back for the painter's frame
        ob.hide_render = True
    out = {}
    secs = {}
    try:
        for cid in ids:
            t1 = time.time()
            scene.camera = cams[cid]
            r.filepath = os.path.join(frames_dir, cid, "")
            bpy.ops.render.render(animation=True)
            dest = os.path.join(out_dir, "%s.mp4" % cid)
            base = [ffmpeg_bin(), "-y", "-hide_banner", "-loglevel", "error", "-framerate", "%g" % fps, "-start_number", "0",
                    "-i", os.path.join(frames_dir, cid, "%04d.png"), "-frames:v", str(n_frames), "-r", "%g" % fps,
                    "-c:v", "libx264", "-preset", "medium", "-crf", "12", "-pix_fmt", "yuv420p", "-an", dest]
            _run(base)
            shutil.rmtree(os.path.join(frames_dir, cid), ignore_errors=True)
            out[cid] = dest
            secs[cid] = round(time.time() - t1, 1)
        # The painter's frame: frame 0 again with one flat marker colour per actor, so the first-frame prompt can say
        # which figure is who. Same build, same cameras, so it lines up with the clip's first frame exactly.
        for actor in info.get("actors") or []:
            col = actor["paint"]
            for ob in actor["objects"]:
                ob.color = (col[0], col[1], col[2], 1.0)
        # The objects and the walls get their flat colours for these stills only: the clip above shows the same room and
        # the same objects in plain clay.
        for ob in (info.get("props") or []) + (info.get("room") or []):
            col = ob.get("rehearsal_paint")
            if col:
                ob.color = (col[0], col[1], col[2], 1.0)
        for ob in painter_only:
            ob.hide_render = False
        scene.frame_set(0)
        paint = {}
        for cid in ids:
            scene.camera = cams[cid]
            r.filepath = os.path.join(out_dir, "%s-paint.png" % cid)
            bpy.ops.render.render(write_still=True)
            paint[cid] = r.filepath
        # The empty set from the first camera: the same frame without the actors. A set plate is painted from it once
        # per location, so every camera and shot can be given the same room.
        for actor in info.get("actors") or []:
            for ob in actor["objects"]:
                ob.hide_render = True
        scene.camera = cams["A" if "A" in ids else ids[0]]
        r.filepath = os.path.join(out_dir, "set.png")
        bpy.ops.render.render(write_still=True)
        paint["set"] = r.filepath
    finally:
        shutil.rmtree(frames_dir, ignore_errors=True)
    render_layout.last = {"seconds": round(time.time() - t0, 1), "per_camera": secs, "frames": n_frames, "paint": paint}
    return out


render_layout.last = None

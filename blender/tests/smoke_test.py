#!/usr/bin/env python3
"""Smoke test for the Blender side of takes: renders the fixture headless and checks what came out.

    python3 blender/tests/smoke_test.py [--keep]

Uses the Blender named by REHEARSAL_BLENDER, else "blender" on PATH. Works on a copy of the fixture in a
temporary folder, so the repository is not touched. --keep leaves that folder in place and prints it.
Exit code 0 on success. Needs ffmpeg on PATH (ffprobe is used when present).
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CLI = os.path.join(HERE, "..", "rehearsal_takes", "cli.py")
FIXTURE = os.path.join(HERE, "fixtures", "takes.json")


def run_cli(blender, takes, *extra):
    cmd = [blender, "-b", "--factory-startup", "-P", CLI, "--", "render", takes] + list(extra)
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=900)
    return p.returncode, p.stdout.decode("utf-8", "replace")


def check(ok, msg):
    if not ok:
        print("FAIL:", msg)
        sys.exit(1)
    print("ok:  ", msg)


def frame_count(path):
    if not shutil.which("ffprobe"):
        return None
    out = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries",
                          "stream=nb_read_frames", "-of", "csv=p=0", path], stdout=subprocess.PIPE).stdout
    try:
        return int(out.decode().strip().split(",")[0])
    except ValueError:
        return None


def main():
    blender = os.environ.get("REHEARSAL_BLENDER") or "blender"
    check(shutil.which(blender) or os.path.isfile(blender), "Blender found (%s)" % blender)
    check(shutil.which(os.environ.get("REHEARSAL_FFMPEG") or "ffmpeg"), "ffmpeg found")
    keep = "--keep" in sys.argv
    tmp = tempfile.mkdtemp(prefix="rehearsal-takes-smoke-")
    try:
        takes = os.path.join(tmp, "takes.json")
        shutil.copy(FIXTURE, takes)
        before = json.load(open(takes, encoding="utf-8"))

        t0 = time.time()
        code, out = run_cli(blender, takes)
        secs = time.time() - t0
        if code != 0:
            print(out[-3000:])
        check(code == 0, "cli.py render exits 0 (%.1fs for %d take)" % (secs, len(before["takes"])))

        after = json.load(open(takes, encoding="utf-8"))
        for take, src in zip(after["takes"], before["takes"]):
            tid, media = take["id"], take["media"]
            cams = [c["id"] for c in src["baked"]["cameras"]]
            check(sorted(media["cameras"].keys()) == sorted(cams), "%s has a clip for each camera %s" % (tid, cams))
            paths = list(media["cameras"].values()) + [media["cut"], media["sheet"], media["blend"]]
            for rel in paths:
                full = os.path.join(tmp, rel or "missing")
                check(rel and not os.path.isabs(rel) and os.path.isfile(full) and os.path.getsize(full) > 0,
                      "%s exists and is not empty" % rel)
            want = src["baked"]["frames"]
            for rel in list(media["cameras"].values()) + [media["cut"]]:
                n = frame_count(os.path.join(tmp, rel))
                if n is not None:
                    check(n == want, "%s has %d frames" % (rel, want))
            check(take["baked"] == src["baked"] and take["review"] == src["review"], "%s baked data and review untouched" % tid)
            check(not os.path.exists(os.path.join(tmp, tid, ".frames")), "%s scratch frames removed" % tid)
        check(not [f for f in os.listdir(tmp) if f.endswith(".tmp")], "no temp file left beside takes.json")

        code, out = run_cli(blender, takes)
        check(code == 0 and "skipped, already rendered" in out, "second run skips takes that have media")
        code, out = run_cli(blender, takes, "--take", "T99")
        check(code == 2, "unknown --take is a usage error")
        check(not os.path.exists(takes + ".lock"), "the takes file lock is released")

        # A take id is a folder name. One that tries to leave the takes folder is refused, and nothing is written outside.
        inner = os.path.join(tmp, "inner")
        os.makedirs(inner)
        bad = json.loads(json.dumps(before))
        bad["takes"] = bad["takes"][:1]
        bad["takes"][0]["id"] = "../escaped"
        bad_file = os.path.join(inner, "takes.json")
        json.dump(bad, open(bad_file, "w", encoding="utf-8"))
        code, out = run_cli(blender, bad_file)
        check(code == 1 and "may only use letters" in out, "a take id with ../ is refused with a plain message")
        check(not os.path.exists(os.path.join(tmp, "escaped")), "nothing was written outside the takes folder")

        # A stale lock left by a process that is gone does not stop the write-back.
        again = json.loads(json.dumps(before))
        again["takes"] = again["takes"][:1]
        again["takes"][0]["made"] = {"width": 160, "height": 90}      # a take kept from when the shot had another size
        stale_dir = os.path.join(tmp, "stale")
        os.makedirs(stale_dir)
        stale_file = os.path.join(stale_dir, "takes.json")
        json.dump(again, open(stale_file, "w", encoding="utf-8"))
        with open(stale_file + ".lock", "w") as fh:
            fh.write("999999999\n")
        old = time.time() - 60
        os.utime(stale_file + ".lock", (old, old))
        code, out = run_cli(blender, stale_file)
        done = json.load(open(stale_file, encoding="utf-8"))["takes"][0]["media"]["cut"]
        check(code == 0 and done and not os.path.exists(stale_file + ".lock"), "a stale lock is taken over and removed")
        size = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0",
                               os.path.join(stale_dir, again["takes"][0]["id"], "cut.mp4")], capture_output=True, text=True).stdout.strip()
        check(size == "160,90", "a kept take renders at the size it was made at (%s)" % size)
        # The layout command: clean clay clips for the local clip lane, one per camera, exact frame count.
        job = json.loads(json.dumps(before))
        job["takes"] = job["takes"][:1]
        job["width"], job["height"] = 320, 176
        job_file = os.path.join(tmp, "job.json")
        json.dump(job, open(job_file, "w", encoding="utf-8"))
        lay_dir = os.path.join(tmp, "layout")
        want_cams = [c["id"] for c in job["takes"][0]["baked"]["cameras"]]
        want_n = job["takes"][0]["baked"]["frames"]
        tid = job["takes"][0]["id"]

        def run_layout(*extra):
            cmd = [blender, "-b", "--factory-startup", "-P", CLI, "--", "layout", job_file, "--out-dir", lay_dir] + list(extra)
            p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=900)
            return p.returncode, p.stdout.decode("utf-8", "replace")

        code, out = run_layout("--take", tid)
        if code != 0:
            print(out[-3000:])
        line = [l for l in out.splitlines() if l.startswith("LAYOUT ")]
        check(code == 0 and len(line) == 1, "layout exits 0 and prints one LAYOUT line")
        paths = json.loads(line[0][len("LAYOUT "):])
        check(sorted(paths) == sorted(want_cams), "LAYOUT lists every camera %s" % want_cams)
        for cid, pth in paths.items():
            check(os.path.isabs(pth) and os.path.isfile(pth) and os.path.getsize(pth) > 0, "layout %s.mp4 exists" % cid)
            n = frame_count(pth)
            if n is not None:
                check(n == want_n, "layout %s.mp4 has %d frames" % (cid, want_n))
        check(not os.path.exists(os.path.join(lay_dir, ".frames")), "layout scratch frames removed")
        # The painter's frame per camera (one marker colour per actor) and the empty set from the first camera.
        for cid in paths:
            pf = os.path.join(lay_dir, "%s-paint.png" % cid)
            check(os.path.isfile(pf) and os.path.getsize(pf) > 2000, "painter's frame %s-paint.png exists" % cid)
        sf = os.path.join(lay_dir, "set.png")
        check(os.path.isfile(sf) and os.path.getsize(sf) > 2000, "empty set frame set.png exists")
        first = sorted(paths)[0]
        sat = subprocess.run(["ffmpeg", "-v", "error", "-i", os.path.join(lay_dir, "%s-paint.png" % first), "-vf", "scale=64:36,format=rgb24", "-f", "rawvideo", "-"], capture_output=True).stdout
        spread = max((max(sat[i:i + 3]) - min(sat[i:i + 3]) for i in range(0, len(sat) - 2, 3)), default=0)
        check(spread > 60, "the painter's frame has a coloured figure (largest channel spread %d)" % spread)
        gray = subprocess.run(["ffmpeg", "-v", "error", "-i", sf, "-vf", "scale=64:36,format=rgb24", "-f", "rawvideo", "-"], capture_output=True).stdout
        spread = max((max(gray[i:i + 3]) - min(gray[i:i + 3]) for i in range(0, len(gray) - 2, 3)), default=0)
        check(spread < 30, "the empty set frame has no coloured figure (largest channel spread %d)" % spread)
        # The clip and the painter's frame show the same room: with a room in the file, what was open space above the
        # floor becomes wall in both, clay grey in the clip and the look's colour in the painter's frame.
        def strip(path):                                   # the top rows of the first frame, one mean colour
            raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-frames:v", "1", "-vf", "crop=iw:ih/8:0:0,scale=1:1:flags=area,format=rgb24",
                                  "-f", "rawvideo", "-"], capture_output=True).stdout
            return list(raw[:3])
        cid = first
        open_clip = strip(paths[cid])
        frame = job["takes"][0]["baked"]["cameras"][want_cams.index(cid)]["frames"]
        xs, ys = [f["x"] for f in frame], [f["y"] for f in frame]
        job["takes"][0]["baked"]["room"] = {"x0": min(xs + [-5]) - 1, "x1": max(xs + [5]) + 1, "y0": min(ys + [-4]) - 1, "y1": max(ys + [4]) + 1, "h": 6, "colour": "#1f5a5e"}
        json.dump(job, open(job_file, "w", encoding="utf-8"))
        code, out = run_layout("--take", tid, "--cameras", cid)
        clip, paint = strip(os.path.join(lay_dir, cid + ".mp4")), strip(os.path.join(lay_dir, cid + "-paint.png"))
        check(code == 0 and min(clip) > max(open_clip) + 5 and max(clip) - min(clip) < 8, "the layout clip shows the room in clay grey (%s, open space %s)" % (clip, open_clip))
        check(paint[1] - paint[0] > 25, "the painter's frame shows the same room in its wall colour (%s)" % paint)
        code, out = run_layout("--take", tid, "--cameras", "Z")
        check(code == 2 and "Camera Z" in out, "an unknown camera is refused")
        code, out = run_layout("--take", "../x")
        check(code == 2 and "not valid" in out, "a take id with ../ is refused for layout")
        code, out = run_layout("--take", "T99")
        check(code == 2, "an unknown take is refused for layout")
        print("PASS  render took %.1fs" % secs)
    finally:
        if keep:
            print("kept", tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()

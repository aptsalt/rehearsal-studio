# Headless entry point.
#
#   blender -b --factory-startup -P blender/rehearsal_takes/cli.py -- render <takes.json> [--take T01] [--force]
#
# Renders every take that has no media yet (all of them with --force, one with --take) and writes the media
# paths back into takes.json after each take, atomically, so a reader never sees a half-written file and a
# stopped run keeps what it finished. One line per take is printed, starting with "TAKE".
# Exit code 0 when every requested take rendered, 1 when any failed, 2 for a usage error.

import json
import os
import re
import sys
import time
import traceback

import bpy

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import build    # noqa: E402
import render   # noqa: E402

USAGE = "usage: blender -b --factory-startup -P cli.py -- render <takes.json> [--take T01] [--force]  |  layout <job.json> --take T01 --out-dir <dir> [--cameras A,B]"


def read_json(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def write_json_atomic(path, obj):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False)
        fh.write("\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def has_media(take, folder):
    m = take.get("media") or {}
    cut = m.get("cut")
    return bool(cut) and os.path.isfile(os.path.join(folder, cut)) and os.path.getsize(os.path.join(folder, cut)) > 0


ID_OK = re.compile(r"^[A-Za-z0-9_-]{1,40}$")              # a take id is also its folder name


def _alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except (OSError, ValueError, OverflowError):
        return False


class FileLock:
    """<takes.json>.lock, the same lock mcp/store.js updateTakes takes: the file holds the owner's pid and
    is created exclusively. A lock whose owner is no longer running is stale and is taken over."""

    def __init__(self, path, wait=10.0):
        self.path, self.wait, self.held = path + ".lock", wait, False

    def __enter__(self):
        until = time.time() + self.wait
        while True:
            try:
                fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(fd, ("%d\n" % os.getpid()).encode())
                os.close(fd)
                self.held = True
                return self
            except FileExistsError:
                try:
                    with open(self.path, "r") as fh:
                        pids = [int(x) for x in fh.read().split() if x.isdigit()]
                    age = time.time() - os.path.getmtime(self.path)
                except OSError:
                    continue
                if (not any(_alive(p) for p in pids) and age > 0.5) or time.time() > until:
                    try:
                        os.remove(self.path)               # stale, or held far longer than any write takes
                    except OSError:
                        pass
                    continue
                time.sleep(0.025)

    def __exit__(self, *exc):
        if self.held:
            try:
                os.remove(self.path)
            except OSError:
                pass
        return False


def save_media(path, take_id, media, stats):
    """Read the file again, set only this take's media and render stats, and write it back, all under the
    file's lock, so a review or pick made while Blender rendered is kept and none of ours is lost."""
    with FileLock(path):
        fresh = read_json(path)
        for t in fresh.get("takes") or []:
            if str(t.get("id")) == take_id:
                t["media"] = media
                t["render"] = stats
        write_json_atomic(path, fresh)


def cmd_render(args):
    force = "--force" in args
    only = None
    if "--take" in args:
        i = args.index("--take")
        if i + 1 >= len(args):
            print(USAGE)
            return 2
        only = args[i + 1]
    files = [a for k, a in enumerate(args) if not a.startswith("--") and (k == 0 or args[k - 1] != "--take")]
    if len(files) != 1:
        print(USAGE)
        return 2
    path = os.path.abspath(files[0])
    if not os.path.isfile(path):
        print("No takes file at %s. Run scripts/takes.js first, or check the path." % path)
        return 2
    data = read_json(path)
    if not str(data.get("schema", "")).startswith("rehearsal-takes/"):
        print("%s is not a rehearsal-takes file (schema is %r)." % (path, data.get("schema")))
        return 2
    folder = os.path.dirname(path)
    takes = data.get("takes") or []
    if only and not any(str(t.get("id")) == only for t in takes):
        print("No take %s in %s. It has: %s" % (only, path, ", ".join(str(t.get("id")) for t in takes)))
        return 2

    failed, done, t_all = 0, 0, time.time()
    for take in takes:
        tid = str(take.get("id"))
        if only and tid != only:
            continue
        if not ID_OK.match(tid):                            # the id becomes a folder: never let it leave media/takes
            failed += 1
            print("TAKE %r skipped: a take id may only use letters, numbers, - and _. Explore the takes again." % tid)
            continue
        baked = take.get("baked") or {}
        ids = [str(c.get("id")) for c in baked.get("cameras") or []] + [str(c.get("camera")) for c in baked.get("cuts") or []]
        if not all(CAM_OK.match(c) for c in ids):     # camera ids become file names: never let them leave the take folder
            failed += 1
            print("TAKE %s skipped: a camera id may only use letters, numbers, - and _. Explore the takes again." % tid)
            continue
        try:                                             # another run may have explored again since this one started
            now = read_json(path).get("takes") or []
        except Exception:
            now = takes
        if not any(str(t.get("id")) == tid for t in now):
            print("TAKE %s skipped: it is no longer in the takes file" % tid)
            continue
        if not force and has_media(take, folder):
            print("TAKE %s skipped, already rendered" % tid)
            continue
        try:
            bpy.ops.wm.read_factory_settings(use_empty=True)
            media = render.render_take(take, data, os.path.join(folder, tid))
            stats = render.render_take.last or {}
            save_media(path, tid, media, stats)
            done += 1
            print("TAKE %s done in %ss with %s" % (tid, stats.get("seconds"), stats.get("engine")))
        except Exception as e:                              # keep going: the other takes are still worth having
            failed += 1
            traceback.print_exc()
            print("TAKE %s failed: %s" % (tid, e))
        sys.stdout.flush()
    print("TAKES rendered %d, failed %d, %.1fs" % (done, failed, time.time() - t_all))
    return 1 if failed else 0


LAYOUT_USAGE = "usage: blender -b --factory-startup -P cli.py -- layout <job.json> --take T01 --out-dir <dir> [--cameras A,B]"
CAM_OK = re.compile(r"^[A-Za-z0-9_-]{1,20}$")


def cmd_layout(args):
    """Neutral-clay layout clips of one take, one mp4 per camera, for the local Layout-To-Render lane.
    Prints one line: LAYOUT {"A": "<abs path>", ...}. Exit 0 ok, 1 render failure, 2 usage or bad input."""
    opts, files, k = {}, [], 0
    while k < len(args):
        if args[k] in ("--take", "--out-dir", "--cameras"):
            if k + 1 >= len(args):
                print(LAYOUT_USAGE)
                return 2
            opts[args[k]] = args[k + 1]
            k += 2
        elif args[k].startswith("--"):
            print("Unknown option %s. %s" % (args[k], LAYOUT_USAGE))
            return 2
        else:
            files.append(args[k])
            k += 1
    if len(files) != 1 or "--take" not in opts or "--out-dir" not in opts:
        print(LAYOUT_USAGE)
        return 2
    path = os.path.abspath(files[0])
    if not os.path.isfile(path):
        print("No job file at %s. Check the path." % path)
        return 2
    try:
        data = read_json(path)
    except (OSError, ValueError) as e:
        print("Cannot read %s as JSON: %s" % (path, e))
        return 2
    if not str(data.get("schema", "")).startswith("rehearsal-takes/"):
        print("%s is not a rehearsal-takes file (schema is %r)." % (path, data.get("schema")))
        return 2
    tid = opts["--take"]
    if not ID_OK.match(tid):
        print("Take id %r is not valid: use letters, numbers, - and _ only." % tid)
        return 2
    take = next((t for t in data.get("takes") or [] if str(t.get("id")) == tid), None)
    if take is None:
        print("No take %s in %s. It has: %s" % (tid, path, ", ".join(str(t.get("id")) for t in data.get("takes") or [])))
        return 2
    have = [str(c.get("id")) for c in (take.get("baked") or {}).get("cameras") or []]
    want = None
    if "--cameras" in opts:
        want = [c.strip() for c in opts["--cameras"].split(",") if c.strip()]
        bad = [c for c in want if not CAM_OK.match(c) or c not in have]
        if not want or bad:
            print("Camera %s not in take %s. It has: %s" % (", ".join(bad) or "(none given)", tid, ", ".join(have)))
            return 2
    if not have:
        print("Take %s has no cameras baked." % tid)
        return 2
    if not all(CAM_OK.match(c) for c in have):
        print("Take %s has a camera id that is not safe as a file name." % tid)
        return 2
    try:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        paths = render.render_layout(take, data, opts["--out-dir"], want)
    except Exception as e:
        traceback.print_exc()
        print("Layout render failed: %s" % e)
        return 1
    stats = render.render_layout.last or {}
    print("layout %s: %s frames, %s s total, per camera %s" % (tid, stats.get("frames"), stats.get("seconds"), stats.get("per_camera")))
    print("LAYOUT " + json.dumps(paths))
    return 0


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    if argv and argv[0] == "layout":
        return cmd_layout(argv[1:])
    if not argv or argv[0] != "render":
        print(USAGE)
        return 2
    return cmd_render(argv[1:])


if __name__ == "__main__":
    code = main()
    sys.stdout.flush()
    sys.exit(code)

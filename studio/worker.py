"""Rehearsal Studio worker: one job per run, spec written by scripts/studio.js.

usage: python3 studio/worker.py <job.json>
kinds:
  shot   layout video (the app's depth view of the blocked shot) -> Qwen-Image-Edit first frame -> LTX 2.5 layout-to-render clip
  voice  the shot's lines spoken by a say.py voice script, placed at their times on one track
  cut    picked clip + voice per shot -> one MP4 with captions, music bed and the channel logo, plus a contact sheet
Prints "STEP ..." lines for the app, writes the result JSON to spec["out"].
The local lanes are settings: STUDIO_FINISH_DIR (image and video finish scripts), STUDIO_SAY, STUDIO_STT and
STUDIO_STT_PY (voice), and STUDIO_LAPTOP_DIR, STUDIO_LAPTOP_HOME, STUDIO_LAPTOP_L2R and STUDIO_QWEN_REF (second machine).
They are read from studio/local.env (not tracked) when they are not in the environment.
"""
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path



def read_local_env(path):
    """STUDIO_... and COMFY_URL lines (NAME=value) of a settings file, by the same rules as scripts/studio.js."""
    try:
        text = Path(path).read_text(encoding="utf-8")
    except (FileNotFoundError, NotADirectoryError):
        return {}
    out = {}
    for line in text.splitlines():
        m = re.match(r"\s*(STUDIO_[A-Z0-9_]+|COMFY_URL)\s*=\s*(.*?)\s*$", line)
        if m:
            out[m[1]] = re.sub(r"^([\"'])(.*)\1$", r"\2", m[2])
    return out


# A value already in the environment wins, an empty one included.
for _k, _v in read_local_env(os.environ.get("STUDIO_ENV_FILE", Path(__file__).resolve().parent / "local.env")).items():
    os.environ.setdefault(_k, _v)

HOME = Path.home()

def setting(name):
    """A path from the environment, or None when it is not set."""
    v = os.environ.get(name, "").strip()
    return Path(os.path.expanduser(v)) if v else None


FINISH = setting("STUDIO_FINISH_DIR")                       # scripts/studio.js checks it before a job starts
SAY = setting("STUDIO_SAY")
COMFY = os.environ.get("COMFY_URL", "http://127.0.0.1:8188")
STT = setting("STUDIO_STT")                                # say.py checks every take with Whisper on :8891
STT_PY = setting("STUDIO_STT_PY")
FPS = 24

sys.path.insert(0, str(Path(__file__).resolve().parent))
import framecheck  # noqa: E402


def step(msg):
    print("STEP " + msg, flush=True)


def run(cmd, **kw):
    print("$ " + " ".join(str(c) for c in cmd), flush=True)
    subprocess.run([str(c) for c in cmd], check=True, **kw)


def concat_line(path):
    """One line of an ffmpeg concat list; an apostrophe in the path must close and reopen the quotes."""
    return "file '" + str(path).replace("'", "'\\''") + "'\n"


def filter_path(path):
    """A path as a filter option value: escaped for the option, then quoted for the filter graph."""
    v = re.sub(r"([\\':])", r"\\\1", str(path))
    return "'" + v.replace("'", "'\\''") + "'"


def probe(path, entries="format=duration"):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", entries, "-of", "json", str(path)], capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


def duration(path):
    return float(probe(path)["format"]["duration"])


def frame_count(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", str(path)],
                         capture_output=True, text=True, check=True)
    return int(out.stdout.strip().split(",")[0] or 0) if out.stdout.strip() else 0


def expand(p):
    return Path(os.path.expanduser(p)) if p else None


def wait_comfy_idle(limit=3600):
    """The finish scripts refuse to queue while ComfyUI is busy. Wait for other work to finish instead of failing."""
    t0 = time.time()
    while time.time() - t0 < limit:
        try:
            q = json.loads(urllib.request.urlopen(COMFY + "/queue", timeout=10).read())
            if not q.get("queue_running") and not q.get("queue_pending"):
                return
        except Exception as e:  # noqa: BLE001
            raise SystemExit(f"ComfyUI is not answering at {COMFY}: {e}")
        step("waiting for ComfyUI to finish other work")
        time.sleep(20)
    raise SystemExit("ComfyUI stayed busy for an hour. Try again later.")


def mean_luma(png):
    out = subprocess.run(["ffmpeg", "-v", "error", "-i", str(png), "-vf", "scale=64:64,format=gray", "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
    return sum(out) / max(1, len(out))


# ---------- shot: layout -> still -> clip ----------
def job_shot(s):
    if not FINISH:
        raise SystemExit("The generation lane needs its finish scripts. Set STUDIO_FINISH_DIR to the folder that holds them.")
    d = Path(s["dir"]); n = s["take"]; W, H = s["w"], s["h"]
    frames = int(s["seconds"] * FPS) // 8 * 8 + 1
    lay = d / f"take-{n}-layout.mp4"
    step(f"preparing layout ({frames} frames at {FPS} fps, {W}x{H})")
    run(["ffmpeg", "-y", "-v", "error", "-i", s["layout"], "-vf",
         f"fps={FPS},scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},tpad=stop_mode=clone:stop_duration=2",
         "-frames:v", frames, "-an", "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", lay])
    got = frame_count(lay)
    if got != frames:
        raise SystemExit(f"Layout has {got} frames, expected {frames}.")
    f0 = d / f"take-{n}-layout-f0.png"
    run(["ffmpeg", "-y", "-v", "error", "-i", lay, "-frames:v", "1", f0])
    src = f0
    if s.get("paint"):                                        # frame 0 with one marker colour per actor: the still prompt says who is who by colour
        src = d / f"take-{n}-paint.png"
        run(["ffmpeg", "-y", "-v", "error", "-i", s["paint"], "-vf", f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H}", "-frames:v", "1", src])

    first = d / f"take-{n}-first.png"
    expect = s.get("expect") or {}
    report = {"tries": 0, "checked": False, "verdicts": []}
    if s.get("first_frame"):                                  # a first frame somebody already looked at and approved
        step("using the approved first frame")
        run(["ffmpeg", "-y", "-v", "error", "-i", s["first_frame"], "-frames:v", "1", first])
    else:
        # Paint, count the people, paint again with another seed when someone was added or left out. A clip costs
        # several minutes of GPU; a first frame costs one.
        tries, ok = max(1, int(s.get("first_tries") or 1)), False
        for k in range(tries):
            wait_comfy_idle(); step(f"painting the first frame (Qwen-Image-Edit{', try ' + str(k + 1) if k else ''})")
            cand = d / f"take-{n}-first-try{k + 1}.png"
            run([sys.executable, FINISH / "finish_still.py", src, cand, "--prompt", s["still_prompt"], "--seed", s["seed"] + 101 * k, *(["--ref", s["ref"]] if s.get("ref") else [])])
            report["tries"] = k + 1
            v = framecheck.check(cand, expect["first"]) if "first" in expect else None
            if v is None:                                     # no detector on this machine, or nothing to compare with
                ok = True
            else:
                report["checked"] = True
                report["verdicts"].append(v["text"])
                print(f"first frame check, try {k + 1}: {v['text']}", flush=True)
                ok = v["ok"]
            if ok:
                cand.replace(first)
                break
        if not ok:
            why = (f"No clean first frame in {tries} {'try' if tries == 1 else 'tries'}: {report['verdicts'][-1]}. No clip was made. "
                   f"Look at take-{n}-first-try*.png in the shot folder: re-roll with one of them as the approved first frame, or change the look text.")
            Path(s["out"]).write_text(json.dumps({"failed": why, "first": report, "takes": []}))
            raise SystemExit(why)

    clip = d / f"take-{n}.mp4"
    wait_comfy_idle(); step("generating the clip (LTX 2.5 layout-to-render)")
    run([sys.executable, FINISH / "finish_video.py", lay, first, clip, "--prompt", s["video_prompt"], "--seconds", s["seconds"],
         "--w", W, "--h", H, "--seed", s["seed"]])

    step("checking the clip")
    sheet = d / f"take-{n}-qa.png"
    last = max(0, frames - 1)
    pick = f"select='eq(n\\,0)+eq(n\\,{last // 2})+eq(n\\,{last})'"
    run(["ffmpeg", "-y", "-v", "error", "-i", lay, "-i", clip, "-filter_complex",
         f"[0:v]{pick},scale=-2:360,tile=3x1[a];[1:v]{pick},scale=-2:360,tile=3x1[b];[a][b]vstack", "-frames:v", "1", sheet])
    problems = []
    cf = frame_count(clip)
    if abs(cf - frames) > 1:
        problems.append(f"clip has {cf} frames, expected {frames}")
    tmp = d / f"take-{n}-last.png"
    run(["ffmpeg", "-y", "-v", "error", "-sseof", "-0.2", "-i", clip, "-frames:v", "1", tmp])
    if mean_luma(tmp) < 8:
        problems.append("last frame is almost black")
    tmp.unlink(missing_ok=True)
    # The same people count in the middle and at the end: a stranger can walk in after a clean first frame.
    for key, at, label in (("mid", last // 2, "halfway"), ("end", last, "at the end")):
        if key not in expect:
            continue
        run(["ffmpeg", "-y", "-v", "error", "-i", clip, "-vf", f"select='eq(n\\,{at})'", "-frames:v", "1", tmp])
        v = framecheck.check(tmp, expect[key])
        tmp.unlink(missing_ok=True)
        if v is not None:
            report["checked"] = True
            print(f"clip check {label}: {v['text']}", flush=True)
            if not v["ok"]:
                problems.append(f"{v['text']} {label}")
    note = f"Take {n}, seed {s['seed']}, {s['seconds']}s LTX layout-to-render." + (" Check: " + "; ".join(problems) + "." if problems else "")
    return {"note": note, "first": report, "problems": problems, "takes": [
        {"path": str(first), "kind": "still", "target": "qwen-edit", "note": f"First frame, take {n}"},
        {"path": str(clip), "kind": "clip", "target": "ltx-l2r", "note": note},
        {"path": str(sheet), "kind": "still", "target": "qa", "note": f"QA sheet take {n}: layout above, clip below"},
    ]}


# ---------- voice: lines -> one track ----------
def stt_up():
    try:
        urllib.request.urlopen("http://127.0.0.1:8891", timeout=3)
    except urllib.error.HTTPError:
        return True
    except Exception:  # noqa: BLE001
        return False
    return True


def start_stt():
    """Start a private Whisper server for this job if none is running; returns the process to stop afterwards."""
    if stt_up():
        return None
    if not STT or not STT.exists():
        raise SystemExit(f"say.py needs a Whisper server on :8891 and none is running. Start one, or set STUDIO_STT to its script"
                         f" and STUDIO_STT_PY to the Python that runs it. Looked for {STT or 'nothing: STUDIO_STT is not set'}.")
    step("starting Whisper for the pronunciation check")
    p = subprocess.Popen([str(STT_PY or sys.executable), str(STT)], cwd=str(STT.parent), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(120):
        if stt_up():
            return p
        if p.poll() is not None:
            raise SystemExit("The Whisper server stopped while starting.")
        time.sleep(2)
    p.terminate()
    raise SystemExit("The Whisper server did not start within 4 minutes.")


def job_voice(s):
    stt = start_stt()
    try:
        return speak(s)
    finally:
        if stt:
            stt.terminate()
            stt.wait(timeout=30)


def speak(s):
    d = Path(s["dir"]); lines = s["lines"]; dur = float(s["duration"])
    if not SAY or not SAY.exists():
        raise SystemExit(f"The voice lane needs a say.py voice script. Set STUDIO_SAY to its path. Looked for {SAY or 'nothing: STUDIO_SAY is not set'}.")
    n = len(list(d.glob("voice-*.wav"))) + 1
    parts = []
    for i, ln in enumerate(lines):
        step(f"speaking line {i + 1} of {len(lines)} ({s['voice']})")
        txt = d / f"voice-{n}-line{i + 1}.txt"; txt.write_text(ln["text"].strip() + "\n")
        wav = d / f"voice-{n}-line{i + 1}.wav"
        run([sys.executable, SAY, s["voice"], txt, wav], cwd=str(SAY.parent))
        parts.append((float(ln["t"]), wav, duration(wav)))
    notes = []
    for (t, _, ln_d), nxt in zip(parts, parts[1:] + [(dur, None, 0)]):
        if t + ln_d > nxt[0] + 0.05:
            notes.append(f"line at {t:.1f}s runs {t + ln_d - nxt[0]:.1f}s into {'the next line' if nxt[1] else 'the end of the shot'}")
    step("placing lines on the track")
    out = d / f"voice-{n}.wav"
    inputs, chains = [], []
    for i, (t, wav, _) in enumerate(parts):
        inputs += ["-i", wav]
        ms = int(t * 1000)
        chains.append(f"[{i}:a]aresample=48000,aformat=channel_layouts=mono,adelay={ms}:all=1[a{i}]")
    mix = "".join(f"[a{i}]" for i in range(len(parts)))
    total = max(dur, max(t + ln_d for t, _, ln_d in parts))
    run(["ffmpeg", "-y", "-v", "error", *inputs, "-filter_complex",
         ";".join(chains) + f";{mix}amix=inputs={len(parts)}:normalize=0,apad=whole_dur={total:.3f}[o]", "-map", "[o]", "-ar", "48000", out])
    note = f"Voice take {n} ({s['voice']}), {len(parts)} line{'s' if len(parts) > 1 else ''}." + (" Too long: " + "; ".join(notes) + "." if notes else "")
    return {"note": note, "takes": [{"path": str(out), "kind": "voice", "target": s["voice"], "note": note}]}


# ---------- cut: shots -> final mp4 ----------
def ass_time(t):
    h = int(t // 3600); m = int(t % 3600 // 60); sec = t % 60
    return f"{h}:{m:02d}:{sec:05.2f}"


def write_ass(path, s, W, H):
    cap = s["preset"]["captions"]
    size = int(min(W, H) * cap["size"])
    margin = int(H * (0.2 if H > W else 0.08))
    head = ["[Script Info]", "ScriptType: v4.00+", f"PlayResX: {W}", f"PlayResY: {H}", "WrapStyle: 0", "",
            "[V4+ Styles]",
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
            f"Style: Cap,{cap['font']},{size},{cap['colour']},&H000000FF,{cap['outline']},&H64000000,1,0,0,0,100,100,0,0,1,{max(2, size // 14)},0,2,{int(W * 0.08)},{int(W * 0.08)},{margin},1",
            "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"]
    ev, off = [], 0.0
    for sh in s["shots"]:
        ls = sh["lines"]
        for i, ln in enumerate(ls):
            start = off + float(ln["t"])
            words = len(ln["text"].split())
            end = off + min(float(sh["duration"]), float(ls[i + 1]["t"]) if i + 1 < len(ls) else float(ln["t"]) + max(2.0, words * 0.42))
            text = ln["text"].replace("\n", " ").replace("{", "(").replace("}", ")")
            ev.append(f"Dialogue: 0,{ass_time(start)},{ass_time(max(end, start + 0.8))},Cap,,0,0,0,,{text}")
        off += float(sh["duration"])
    Path(path).write_text("\n".join(head + ev) + "\n")
    return len(ev)


def job_cut(s):
    d = Path(s["dir"]); d.mkdir(parents=True, exist_ok=True)
    W, H = s["out_w"], s["out_h"]
    n = len(list(d.glob("cut-*.mp4"))) + 1
    work = d / f"cut-{n}-work"; work.mkdir(exist_ok=True)
    segs, missing, placeholders = [], [], []
    for i, sh in enumerate(s["shots"]):
        step(f"preparing shot {i + 1} of {len(s['shots'])}")
        dur = float(sh["duration"])
        # One input per camera segment of the edit. Every camera's clip starts at shot time 0, so a segment is the
        # same moment trimmed out of its camera's clip (held on the last frame if the clip is shorter).
        inputs, chains = [], []
        for j, g in enumerate(sh["segments"]):
            src = g["clip"] if g["clip"] and Path(g["clip"]).exists() else None
            if not src and g["layout"]:
                src = g["layout"]; placeholders.append(f"shot {i + 1} camera {g['camera']}")
            if src:
                inputs += ["-i", src]
            else:
                inputs += ["-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r=30"]; missing.append(f"shot {i + 1} camera {g['camera']}")
            t0, t1 = float(g["t0"]), float(g["t1"])
            chains.append(f"[{j}:v]fps=30,scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},setsar=1,"
                          f"tpad=stop_mode=clone:stop_duration={dur:.3f},trim=start={t0:.3f}:end={t1:.3f},setpts=PTS-STARTPTS[v{j}]")
        k = len(sh["segments"])
        vcat = "".join(f"[v{j}]" for j in range(k)) + f"concat=n={k}:v=1:a=0[vc]"
        ain = ["-i", sh["voice"]] if sh["voice"] and Path(sh["voice"]).exists() else ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
        seg = work / f"seg{i:03d}.mp4"
        run(["ffmpeg", "-y", "-v", "error", *inputs, *ain, "-filter_complex",
             ";".join(chains) + f";{vcat};[vc]trim=duration={dur:.3f}[v];"
             f"[{k}:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration={dur:.3f},asetpts=PTS-STARTPTS[a]",
             "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-crf", "14", "-preset", "medium", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", seg])
        segs.append(seg)
    step("joining shots")
    lst = work / "list.txt"; lst.write_text("".join(concat_line(p) for p in segs))
    joined = work / "joined.mkv"
    run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", joined])
    total = sum(float(sh["duration"]) for sh in s["shots"])

    step("captions, music and logo")
    ass = work / "captions.ass"; ncap = write_ass(ass, s, W, H)
    pre = s["preset"]; music = expand(pre.get("music")); logo = expand(pre.get("logo"))
    inputs = ["-i", joined]; fc = []; vlast = "0:v"; nin = 1
    if ncap:
        fc.append(f"[{vlast}]ass={filter_path(ass)}[vc]"); vlast = "vc"
    if logo and logo.exists():
        inputs += ["-i", logo]; li = nin; nin += 1; S = int(W * 0.1)
        shape = (f"format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(hypot(X-{S}/2,Y-{S}/2),{S}/2-1),178,0)'" if pre.get("logoRound")
                 else "format=rgba,colorchannelmixer=aa=0.7")
        fc.append(f"[{li}:v]scale={S}:{S},{shape}[lg]")
        fc.append(f"[{vlast}][lg]overlay={int(W * 0.05)}:{int(H * 0.08 if H > W else H * 0.05)}[vl]"); vlast = "vl"
    alast = "0:a"
    if music and music.exists():
        inputs += ["-stream_loop", "-1", "-i", music]; mi = nin; nin += 1
    # Voice is levelled on its own first, then the bed goes in about 22 LU under it, so loudness never lifts the music to the voice.
    fc.append("[0:a]loudnorm=I=-16:TP=-2:LRA=11,aresample=48000[vo]"); alast = "vo"
    if music and music.exists():
        fc.append(f"[{mi}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=duration={total:.3f},loudnorm=I=-38:TP=-9,aresample=48000,"
                  f"afade=t=in:d=0.8,afade=t=out:st={max(0, total - 1.5):.3f}:d=1.5[m]")
        fc.append("[vo][m]amix=inputs=2:normalize=0:duration=first[am]"); alast = "am"
    fc.append(f"[{alast}]alimiter=limit=0.84[af]")
    out = d / f"cut-{n}.mp4"
    vmap = f"[{vlast}]" if vlast != "0:v" else "0:v"
    if vlast == "0:v":
        fc.append("[0:v]null[vn]"); vmap = "[vn]"
    run(["ffmpeg", "-y", "-v", "error", *inputs, "-filter_complex", ";".join(fc), "-map", vmap, "-map", "[af]",
         "-c:v", "libx264", "-crf", "17", "-preset", "slow", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", "-t", f"{total:.3f}", out])

    step("checking the cut")
    sheet = d / f"cut-{n}-sheet.png"
    k = min(12, max(4, int(total)))
    run(["ffmpeg", "-y", "-v", "error", "-i", out, "-vf", f"fps={k / total:.5f},scale=-2:{360 if H > W else 240},tile={min(k, 6)}x{math.ceil(k / 6)}", "-frames:v", "1", sheet])
    problems = []
    got = duration(out)
    if abs(got - total) > 0.2:
        problems.append(f"length {got:.1f}s, expected {total:.1f}s")
    if missing:
        problems.append("black slate for " + ", ".join(missing))
    if placeholders:
        problems.append("blocking video stands in for " + ", ".join(placeholders))
    step("multicam monitor")
    multi = d / f"cut-{n}-multicam.mp4"
    multicam(s, out, multi, work, W, H)
    note = f"Cut {n}: {len(segs)} shots, {got:.1f}s, {W}x{H}, {pre['label']}." + (" Check: " + "; ".join(problems) + "." if problems else "")
    return {"note": note, "takes": [
        {"path": str(out), "kind": "cut", "target": pre["label"], "note": note},
        {"path": str(multi), "kind": "cut", "target": "multicam", "note": f"Multicam {n}: every camera side by side, red frame = the camera the edit is on, last tile = the edit"},
        {"path": str(sheet), "kind": "still", "target": "qa", "note": f"Contact sheet, cut {n}"},
    ]}


FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"


def multicam(s, final, out, work, W, H):
    """Grid of every camera of each shot in sync (3 x 2), the sixth tile is the edit itself. The camera the edit is on
    has a red frame. Shots are joined in order; audio is the final mix."""
    tw, th = (640, 360) if W >= H else (360, 640)
    parts, off = [], 0.0
    for i, sh in enumerate(s["shots"]):
        dur = float(sh["duration"]); cams = sh.get("cams") or []
        inputs, chains, tiles = [], [], []
        for j, c in enumerate(cams[:5]):
            src = c["clip"] if c["clip"] and Path(c["clip"]).exists() else c["layout"]
            inputs += ["-i", src] if src else ["-f", "lavfi", "-i", f"color=c=black:s={tw}x{th}:r=30"]
            label = f"{c['camera']} {c['name']}"[:34].replace(":", " ").replace("'", "")
            live = "+".join(f"between(t,{g['t0']:.3f},{g['t1'] - 0.001:.3f})" for g in sh["segments"] if g["camera"] == c["camera"]) or "0"
            chains.append(f"[{j}:v]fps=30,scale={tw}:{th}:force_original_aspect_ratio=increase,crop={tw}:{th},setsar=1,tpad=stop_mode=clone:stop_duration={dur:.3f},trim=duration={dur:.3f},setpts=PTS-STARTPTS,"
                          f"drawtext=fontfile={FONT}:text='{label}':x=10:y=10:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=6,"
                          f"drawbox=x=0:y=0:w=iw:h=ih:color=red:t=8:enable='{live}'[t{j}]")
            tiles.append(f"[t{j}]")
        k = len(tiles)
        inputs += ["-ss", f"{off:.3f}", "-t", f"{dur:.3f}", "-i", str(final)]
        chains.append(f"[{k}:v]fps=30,scale={tw}:{th}:force_original_aspect_ratio=increase,crop={tw}:{th},setsar=1,setpts=PTS-STARTPTS,"
                      f"drawtext=fontfile={FONT}:text='EDIT':x=10:y=10:fontsize=20:fontcolor=white:box=1:boxcolor=red@0.8:boxborderw=6[edit]")
        while k < 5:                                         # fewer than five cameras: fill the grid with black
            chains.append(f"color=c=black:s={tw}x{th}:r=30:d={dur:.3f}[t{k}]"); tiles.append(f"[t{k}]"); k += 1
        layout = "|".join(f"{(q % 3) * tw}_{(q // 3) * th}" for q in range(6))
        chains.append("".join(tiles) + f"[edit]xstack=inputs=6:layout={layout}[v]")
        part = work / f"multi{i:03d}.mp4"
        run(["ffmpeg", "-y", "-v", "error", *inputs, "-filter_complex", ";".join(chains), "-map", "[v]", "-map", f"{len(cams[:5])}:a?",
             "-t", f"{dur:.3f}", "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k", "-ar", "48000", part])
        parts.append(part); off += dur
    lst = work / "multi.txt"; lst.write_text("".join(concat_line(p) for p in parts))
    run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", "-movflags", "+faststart", out])


# ---------- shot on a second machine (Windows, over ssh): same chain, that machine's scripts ----------
LAPTOP = os.environ.get("STUDIO_LAPTOP", "")                # its ssh host
LAPTOP_DIR = os.environ.get("STUDIO_LAPTOP_DIR", "").rstrip("/")     # where job folders go there, e.g. C:/Users/me/rehearsal
LAPTOP_HOME = os.environ.get("STUDIO_LAPTOP_HOME", "")       # the ssh user's home folder there, e.g. C:/Users/me/ (scp paths start from it)
LAPTOP_L2R = os.environ.get("STUDIO_LAPTOP_L2R", "")         # the folder there that holds the layout-to-render script
LAPTOP_COMFY_TASK = os.environ.get("STUDIO_LAPTOP_COMFY_TASK", "")   # a scheduled task there that starts ComfyUI, if any
QWEN_REF = setting("STUDIO_QWEN_REF")                       # the image-edit script copied to it
LOCK = HOME / ".cache/rehearsal-laptop.lock"


def ssh(cmd, timeout=60, check=True):
    print("ssh$ " + cmd, flush=True)
    r = subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=30", LAPTOP, cmd], capture_output=True, text=True, timeout=timeout)
    out = (r.stdout + r.stderr).replace("\r", "")
    failed = check and r.returncode != 0
    if out.strip():
        print(out[-20000 if failed else -1500:], flush=True)  # a ComfyUI error is one long line with its cause near the start
    if failed:
        raise SystemExit(f"Laptop command failed: {cmd[:80]}")
    return out


def laptop_idle():
    try:
        q = json.loads(ssh("curl -s -m 8 http://127.0.0.1:8188/queue", timeout=30, check=False) or "{}")
        if "queue_running" not in q or "queue_pending" not in q:
            return None                                      # empty or foreign reply: ComfyUI is down, not idle
        return not q["queue_running"] and not q["queue_pending"]
    except Exception:  # noqa: BLE001
        return None                                          # ComfyUI not answering


def laptop_free():
    ssh('curl -s -m 8 -X POST -H "Content-Type: application/json" -d "{\\"unload_models\\":true,\\"free_memory\\":true}" http://127.0.0.1:8188/free', timeout=30, check=False)


def job_shot_laptop(s):
    import fcntl
    unset = [k for k, v in (("STUDIO_LAPTOP", LAPTOP), ("STUDIO_LAPTOP_DIR", LAPTOP_DIR), ("STUDIO_LAPTOP_HOME", LAPTOP_HOME),
                            ("STUDIO_LAPTOP_L2R", LAPTOP_L2R), ("STUDIO_QWEN_REF", QWEN_REF)) if not v]
    if unset:
        raise SystemExit(f"The second machine lane is not set up. Set {', '.join(unset)}.")
    if not LAPTOP_DIR.startswith(LAPTOP_HOME):
        raise SystemExit("STUDIO_LAPTOP_DIR must be inside STUDIO_LAPTOP_HOME.")
    d = Path(s["dir"]); n = s["take"]; W, H = s["w"], s["h"]
    frames = int(s["seconds"] * FPS) // 8 * 8 + 1
    tag = f"{s['job_tag']}-t{n}"                              # unique per project, shot, camera and take
    work = d / f"laptop-{n}"; work.mkdir(parents=True, exist_ok=True)
    step(f"preparing layout for the second machine ({frames} frames, {W}x{H})")
    lay = work / "layout.mp4"
    run(["ffmpeg", "-y", "-v", "error", "-i", s["layout"], "-vf", f"fps={FPS},scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},tpad=stop_mode=clone:stop_duration=2",
         "-frames:v", frames, "-an", "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", lay])
    f0 = work / "layout_first.png"
    run(["ffmpeg", "-y", "-v", "error", "-i", lay, "-frames:v", "1", f0])
    rd = f"{LAPTOP_DIR}/{tag}"; rel = rd[len(LAPTOP_HOME):].lstrip("/")   # scp paths are relative to the home folder
    sw, sh_ = (1344, 768) if W >= H else (768, 1344)
    refs = [f"{rd}/layout_first.png"] + ([f"{rd}/ref.png"] if s.get("ref") else [])
    (work / "edit_first.json").write_text(json.dumps([{"out": f"{rd}/first.png", "refs": refs, "w": sw, "h": sh_, "seed": s["seed"],
                                                        "prompt": s["still_prompt"]}], indent=1))
    (work / "l2r_jobs.json").write_text(json.dumps({"out_dir": f"{rd}/out", "width": W, "height": H, "jobs": [{
        "id": tag, "layout": f"{rd}/layout.mp4", "first": f"{rd}/first.png", "prompt": s["video_prompt"], "seconds": round(frames / FPS, 3), "seed": s["seed"], "strength": 1.0}]}, indent=1))
    LOCK.parent.mkdir(parents=True, exist_ok=True)
    with open(LOCK, "w") as lk:
        step("waiting for the second machine (one job at a time there)")
        fcntl.flock(lk, fcntl.LOCK_EX)
        t0 = up = time.time()                                # up: when its ComfyUI last answered
        while True:
            idle = laptop_idle()
            if idle:
                break
            if idle is not None:
                up = time.time()
            elif time.time() - up > 600:
                raise SystemExit("ComfyUI on the second machine is not answering. Start it there and run the job again.")
            if idle is None and LAPTOP_COMFY_TASK:
                ssh(f"schtasks /run /tn {LAPTOP_COMFY_TASK}", timeout=30, check=False)
            if time.time() - t0 > 4 * 3600:
                raise SystemExit("The second machine stayed busy for 4 hours.")
            step("waiting for the second machine to finish other work")
            time.sleep(30)
        ssh(f'mkdir "{rd}" "{rd}/out"', check=False)
        files = [str(lay), str(f0), str(work / "edit_first.json"), str(work / "l2r_jobs.json"), str(QWEN_REF)]
        if s.get("ref"):
            run(["cp", s["ref"], work / "ref.png"]); files.append(str(work / "ref.png"))
        run(["scp", "-q", *files, f"{LAPTOP}:{rel}/"])
        step("painting the first frame on the second machine (Qwen-Image-Edit)")
        ssh(f'python "{rd}/qwen_ref.py" "{rd}/edit_first.json"', timeout=1800)
        laptop_free()
        step("generating the clip on the second machine (LTX 2.5 layout-to-render)")
        ssh(f'cd /d {LAPTOP_L2R} && python -u ltx25_l2r_tecpu.py "{rd}/l2r_jobs.json"', timeout=5400)
        laptop_free()
    first, clip = d / f"take-{n}-first.png", d / f"take-{n}.mp4"
    run(["scp", "-q", f"{LAPTOP}:{rel}/first.png", first])
    run(["scp", "-q", f"{LAPTOP}:{rel}/out/{tag}.mp4", clip])
    step("checking the clip")
    sheet = d / f"take-{n}-qa.png"; last = frames - 1
    pick = f"select='eq(n\\,0)+eq(n\\,{last // 2})+eq(n\\,{last})'"
    run(["ffmpeg", "-y", "-v", "error", "-i", lay, "-i", clip, "-filter_complex",
         f"[0:v]{pick},scale=-2:360,tile=3x1[a];[1:v]{pick},scale=-2:360,tile=3x1[b];[a][b]vstack", "-frames:v", "1", sheet])
    cf = frame_count(clip)
    note = f"Take {n}, seed {s['seed']}, {frames / FPS:.1f}s on the second machine (LTX layout-to-render {W}x{H})." + (f" Check: clip has {cf} frames, expected {frames}." if abs(cf - frames) > 1 else "")
    return {"note": note, "takes": [
        {"path": str(first), "kind": "still", "target": "qwen-edit-remote", "note": f"First frame, take {n} (second machine)"},
        {"path": str(clip), "kind": "clip", "target": "ltx-l2r-remote", "note": note},
        {"path": str(sheet), "kind": "still", "target": "qa", "note": f"QA sheet take {n}: layout above, clip below"},
    ]}


def main():
    spec = json.loads(Path(sys.argv[1]).read_text())
    res = {"shot": job_shot_laptop if spec.get("target") == "laptop" else job_shot, "voice": job_voice, "cut": job_cut}[spec["kind"]](spec)
    Path(spec["out"]).write_text(json.dumps(res, indent=1))
    print("DONE " + res["note"], flush=True)


if __name__ == "__main__":
    main()

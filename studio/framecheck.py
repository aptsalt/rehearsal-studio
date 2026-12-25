"""Counts the people in a painted frame and compares them with the figures the layout put there.

The first-frame painter adds a stranger, or paints one actor twice, in a large share of frames. A clip made from such a
frame is wasted GPU time, so the worker checks the frame first and paints again with another seed when it fails.

  detect(image)             people found by the RT-DETR detector in the local ComfyUI: [{"box": [u0, v0, u1, v1], "score"}]
                            (fractions of the frame, across and down). None when the detector is not installed.
  judge(expected, found)    pure: which found people match an expected figure, who is extra, who is missing.

usage: python3 studio/framecheck.py <image> <expected.json>     prints the verdict as JSON
       python3 studio/framecheck.py --judge                     reads {"expected": [...], "detections": [...]} on stdin
       python3 studio/framecheck.py --marker <image> <u0,v0,u1,v1> <#rrggbb>   share of that box still in the marker colour
expected: [{"name": "Asha", "box": [u0, v0, u1, v1]}], from figureBox() in src/core/camera.js. "optional": true marks a
figure cut off by the frame edge: it may go undetected, but a detection there is still that figure and not a stranger.
"colour" (and "colourName") is the actor's flat marker colour in the painter's frame: check() fails a frame where that
colour is still there, which means the painter left the mannequin, or part of it, unpainted.
"""
import json
import os
import subprocess
import sys
import time
import urllib.request
import uuid
from pathlib import Path

COMFY = os.environ.get("COMFY_URL", "http://127.0.0.1:8188")
DETECTOR = os.environ.get("STUDIO_DETECTOR", "rt_detr_v4-x-hgnet_fp16.safetensors")
MIN_SCORE = 0.5          # a detection below this is not counted as a person
MIN_AREA = 0.002         # nor is one smaller than this share of the frame
MATCH = 0.3              # share of the smaller box that must overlap for "the same person"
MISSING_AREA = 0.01      # an expected figure smaller than this may go undetected without failing the frame
MARKER_HUE, MARKER_SAT, MARKER_VAL = 15, 0.65, 0.15   # a pixel this close to the marker's hue, this saturated and not black, is unpainted marker
MARKER_SHARE = 0.04      # share of an actor's box in marker colour that fails the frame (clean test frames: up to 0.028; unpainted ones: 0.046 and up)


def _req(path, data=None, headers=None, timeout=60):
    r = urllib.request.Request(COMFY + path, data=data, headers=headers or {})
    with urllib.request.urlopen(r, timeout=timeout) as f:
        return f.read()


def _size(image):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(image)],
                         capture_output=True, text=True, check=True).stdout.strip().split(",")
    return int(out[0]), int(out[1])


def detect(image, timeout=300):
    """People in the picture, or None when this ComfyUI has no detector (the check is then skipped, not failed)."""
    try:
        info = json.loads(_req("/object_info/RTDETR_detect"))
        if "RTDETR_detect" not in info:
            return None
        W, H = _size(image)
        b, p = uuid.uuid4().hex, Path(image)
        body = (f"--{b}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"rs_framecheck.png\"\r\nContent-Type: image/png\r\n\r\n").encode()
        body += p.read_bytes() + f"\r\n--{b}\r\nContent-Disposition: form-data; name=\"overwrite\"\r\n\r\ntrue\r\n--{b}--\r\n".encode()
        name = json.loads(_req("/upload/image", body, {"Content-Type": f"multipart/form-data; boundary={b}"}, timeout=120))["name"]
        graph = {
            "1": {"class_type": "UNETLoader", "inputs": {"unet_name": DETECTOR, "weight_dtype": "default"}},
            "2": {"class_type": "LoadImage", "inputs": {"image": name}},
            "3": {"class_type": "RTDETR_detect", "inputs": {"model": ["1", 0], "image": ["2", 0], "threshold": 0.3, "class_name": "person", "max_detections": 30}},
            "4": {"class_type": "PreviewAny", "inputs": {"source": ["3", 0]}},
        }
        pid = json.loads(_req("/prompt", json.dumps({"prompt": graph, "client_id": uuid.uuid4().hex}).encode(), {"Content-Type": "application/json"}))["prompt_id"]
        t0 = time.time()
        while time.time() - t0 < timeout:
            time.sleep(1)
            h = json.loads(_req(f"/history/{pid}")).get(pid)
            if not h:
                continue
            st = h.get("status", {})
            if st.get("status_str") == "error":
                return None
            if st.get("completed"):
                boxes = json.loads(h["outputs"]["4"]["text"][0])
                boxes = boxes[0] if boxes and isinstance(boxes[0], list) else boxes
                clamp = lambda v: max(0.0, min(1.0, v))  # noqa: E731
                return [{"box": [round(clamp(d["x"] / W), 3), round(clamp(d["y"] / H), 3), round(clamp((d["x"] + d["width"]) / W), 3), round(clamp((d["y"] + d["height"]) / H), 3)],
                         "score": round(float(d.get("score", 0)), 3)} for d in boxes]
        return None
    except Exception as e:  # noqa: BLE001  a check that cannot run must not stop the job
        print(f"frame check could not run: {e}", flush=True)
        return None


def _area(b):
    return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])


def _overlap(a, b):
    inter = _area([max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])])
    small = min(_area(a), _area(b))
    return inter / small if small > 0 else 0.0


def _place(b):
    u = (b[0] + b[2]) / 2
    return "at the left edge" if u < 0.12 else "at the right edge" if u > 0.88 else "on the left" if u < 0.4 else "on the right" if u > 0.6 else "in the middle"


def judge(expected, detections):
    """expected: [{"name", "box"}], detections: [{"box", "score"}]. Each expected figure takes the detection that
    overlaps it most. Returns {"ok", "people", "expected", "extra": [where], "missing": [names], "text"}."""
    found = [d for d in detections if d.get("score", 0) >= MIN_SCORE and _area(d["box"]) >= MIN_AREA]
    pairs = sorted(((_overlap(e["box"], d["box"]), i, j) for i, e in enumerate(expected) for j, d in enumerate(found)), reverse=True)
    got_e, got_d = set(), set()
    for score, i, j in pairs:
        if score < MATCH or i in got_e or j in got_d:
            continue
        got_e.add(i)
        got_d.add(j)
    extra = [_place(d["box"]) for j, d in enumerate(found) if j not in got_d]
    missing = [e["name"] for i, e in enumerate(expected) if i not in got_e and _area(e["box"]) >= MISSING_AREA and not e.get("optional")]
    parts = [f"an extra person {w}" for w in extra] + [f"{n} is not there" for n in missing]
    return {"ok": not parts, "people": len(found), "expected": len(expected), "extra": extra, "missing": missing,
            "text": "; ".join(parts) if parts else f"{len(found)} of {len(expected)} people, each where the layout has one"}


def _hsv(r, g, b):
    mx, mn = max(r, g, b), min(r, g, b)
    d = mx - mn
    if d == 0:
        return 0.0, 0.0, mx / 255
    h = ((g - b) / d) % 6 if mx == r else (b - r) / d + 2 if mx == g else (r - g) / d + 4
    return h * 60, d / mx, mx / 255


def marker_left(image, box, colour, size=48):
    """Share of an actor's box still in that actor's flat marker colour: the painter sometimes leaves the
    mannequin, or its face, unpainted. colour is "#rrggbb"."""
    W, H = _size(image)
    x, y = int(box[0] * W), int(box[1] * H)
    w, h = max(2, int((box[2] - box[0]) * W)), max(2, int((box[3] - box[1]) * H))
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(image), "-vf", f"crop={w}:{h}:{x}:{y},scale={size}:{size}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         capture_output=True, check=True).stdout
    c = colour.lstrip("#")
    hue = _hsv(int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16))[0]
    hit = 0
    for i in range(0, len(raw) - 2, 3):
        h, sat, val = _hsv(raw[i], raw[i + 1], raw[i + 2])
        if sat >= MARKER_SAT and val >= MARKER_VAL and min(abs(h - hue), 360 - abs(h - hue)) <= MARKER_HUE:
            hit += 1
    return hit / max(1, len(raw) // 3)


def check(image, expected):
    """Verdict for one picture, or None when the detector is not available."""
    found = detect(image)
    if found is None:
        return None
    v = judge(expected or [], found)
    v["detections"] = found
    left = []
    for e in expected or []:
        if e.get("colour"):
            share = marker_left(image, e["box"], e["colour"])
            if share >= MARKER_SHARE:
                left.append(f"{e['name']} is still partly a {e.get('colourName') or 'coloured'} mannequin")
    if left:
        v["ok"] = False
        v["unpainted"] = left
        v["text"] = "; ".join(left + ([v["text"]] if v["extra"] or v["missing"] else []))
    return v


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--judge":
        data = json.load(sys.stdin)
        print(json.dumps(judge(data["expected"], data["detections"])))
    elif len(sys.argv) == 5 and sys.argv[1] == "--marker":       # --marker <image> <"u0,v0,u1,v1"> <#rrggbb>
        print(json.dumps({"share": marker_left(sys.argv[2], [float(v) for v in sys.argv[3].split(",")], sys.argv[4]), "limit": MARKER_SHARE}))
    elif len(sys.argv) == 3:
        print(json.dumps(check(sys.argv[1], json.load(open(sys.argv[2])))))
    else:
        sys.exit(__doc__)

# Builds one take from a rehearsal-takes/0.1 file in the current Blender scene.
#
# Blender is a dumb builder here: every position, joint, camera and lens value comes baked from the tested
# JS core (src/core/takes.js). Nothing in this file decides blocking, moves or coverage. The only maths is
# the change of coordinates and a look-at rotation for the cameras.
#
# Scene coordinates: x left -> right, y back(-) -> front(+), h up. Joints are [x, h, y].
# Blender world:     X = x, Y = -y, Z = h.   (Right-handed, so nothing is mirrored.)
# Take frame i (t = i / fps) is Blender frame i. The timeline runs 0 .. frames - 1.
#
# Works headless and from the side panel. Tested on Blender 4.0.2; written to stay compatible with 4.2 - 5.x
# (keyframes go through keyframe_insert first, so layered actions in 4.4+ get their slot the normal way).

import math
import re

import bpy
from mathutils import Quaternion, Vector

COLLECTION = "Rehearsal take"
PREFIX = "RS_"

# Limb thickness in metres, by joint pair. Anything not listed gets DEFAULT_RADIUS.
DEFAULT_RADIUS = 0.05
LIMB_RADIUS = {
    ("hip", "neck"): 0.13,
    ("hip", "hipL"): 0.085, ("hip", "hipR"): 0.085,
    ("hipL", "knL"): 0.075, ("hipR", "knR"): 0.075,
    ("knL", "ftL"): 0.058, ("knR", "ftR"): 0.058,
    ("neck", "shL"): 0.075, ("neck", "shR"): 0.075,
    ("shL", "elL"): 0.05, ("shR", "elR"): 0.05,
    ("elL", "haL"): 0.042, ("elR", "haR"): 0.042,
    ("nose", "noseTip"): 0.028,
    ("neck", "head"): 0.05,
}
HEAD_RADIUS = 0.125
FACE_COLOR = (0.035, 0.04, 0.05)          # a dark face plate with two light eyes, so front and back read at a glance
EYE_COLOR = (0.92, 0.92, 0.88)
FACE_RADIUS, FACE_FORWARD = 0.1, 0.05     # a sphere pushed forward out of the head: what shows is a round dark face
EYE_RADIUS, EYE_FORWARD, EYE_SIDE, EYE_UP = 0.026, 0.135, 0.047, 0.022
DOOR_POST = 0.08                          # props named as openings are built as a frame of this thickness
OPENINGS = ("door", "window", "arch", "gate")
SEATS = ("chair", "stool", "bench", "sofa", "couch")   # these stand on the floor even when tucked under a table
LAMP = re.compile(r"\blamps?\b", re.I)
LEAVES = ("door", "gate")                 # in a layout these are one solid leaf, so the painter draws one door
EXTRA_LIMBS = [("neck", "head")]          # drawn when both joints are baked, so the head sits on a neck

STAGE_W, STAGE_D = 12.0, 8.0              # default stage, grown to hold everything that is baked
FLOOR_COLOR = (0.56, 0.56, 0.54)
GRID_COLOR = (0.44, 0.44, 0.43)
STAGE_LINE_COLOR = (0.30, 0.30, 0.30)
PROP_COLOR = (0.50, 0.42, 0.33)
BACKGROUND = (0.74, 0.75, 0.77)

# The neutral clay look for layout clips fed to an image-to-video model: no colour to bleed into the painted frame.
CLAY_FIGURE = (0.40, 0.40, 0.40)          # linear, light grey
CLAY_PROP = (0.20, 0.20, 0.20)
CLAY_FLOOR = (0.075, 0.075, 0.075)
CLAY_BACKGROUND = (0.03, 0.03, 0.03)
CLAY_WALL = (0.06, 0.06, 0.06)


def to_world(p):
    """Scene [x, h, y] -> Blender (X, Y, Z)."""
    return (p[0], -p[2], p[1])


def _srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def parse_color(value, fallback=(0.6, 0.6, 0.6)):
    """'#rrggbb' or '#rgb' -> linear RGB tuple."""
    try:
        s = str(value).strip().lstrip("#")
        if len(s) == 3:
            s = "".join(ch * 2 for ch in s)
        rgb = [int(s[i:i + 2], 16) / 255 for i in (0, 2, 4)]
        return tuple(_srgb_to_linear(c) for c in rgb)
    except (ValueError, IndexError):
        return fallback


# ---------------------------------------------------------------- scene housekeeping

def clear_take():
    """Remove what an earlier build_take left in this file. Other objects are left alone."""
    scene = bpy.context.scene
    coll = bpy.data.collections.get(COLLECTION)
    if coll:
        for ob in list(coll.objects):
            bpy.data.objects.remove(ob, do_unlink=True)
        bpy.data.collections.remove(coll)
    for m in list(scene.timeline_markers):
        if m.name.startswith(PREFIX):
            scene.timeline_markers.remove(m)
    for blocks in (bpy.data.meshes, bpy.data.cameras, bpy.data.lights, bpy.data.actions, bpy.data.materials):
        for b in list(blocks):
            if b.name.startswith(PREFIX) and b.users == 0:
                blocks.remove(b)


def _collection():
    coll = bpy.data.collections.get(COLLECTION)
    if not coll:
        coll = bpy.data.collections.new(COLLECTION)
        bpy.context.scene.collection.children.link(coll)
    return coll


def _material():
    if _LAYOUT_MODE[0]:
        return _clay_material()
    """One material for everything: it takes its colour from the object colour, so the same objects
    read correctly in Workbench (object colour), EEVEE and Cycles."""
    mat = bpy.data.materials.get(PREFIX + "ObjectColor")
    if mat:
        return mat
    mat = bpy.data.materials.new(PREFIX + "ObjectColor")
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf:
        info = nodes.new("ShaderNodeObjectInfo")
        info.location = (bsdf.location.x - 220, bsdf.location.y)
        links.new(info.outputs["Color"], bsdf.inputs["Base Color"])
        if "Roughness" in bsdf.inputs:
            bsdf.inputs["Roughness"].default_value = 0.75
    return mat


_LAYOUT_MODE = [False]


def _clay_material():
    """Matt clay with a little self-light, so shadows stay readable without a noisy ambient light."""
    mat = bpy.data.materials.get(PREFIX + "Clay")
    if mat:
        return mat
    mat = bpy.data.materials.new(PREFIX + "Clay")
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = next(n for n in nodes if n.type == "BSDF_PRINCIPLED")
    info = nodes.new("ShaderNodeObjectInfo")
    links.new(info.outputs["Color"], bsdf.inputs["Base Color"])
    links.new(info.outputs["Color"], bsdf.inputs["Emission Color"] if "Emission Color" in bsdf.inputs else bsdf.inputs["Emission"])
    bsdf.inputs["Emission Strength"].default_value = 0.3
    bsdf.inputs["Roughness"].default_value = 1.0
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.0
    return mat


def _add(name, data, color=None, parent_coll=None):
    ob = bpy.data.objects.new(PREFIX + name, data)
    (parent_coll or _collection()).objects.link(ob)
    if color is not None:
        ob.color = (color[0], color[1], color[2], 1.0)
    if data is not None and hasattr(data, "materials") and not data.materials:
        data.materials.append(_material())
    return ob


# ---------------------------------------------------------------- meshes (built once, shared)

def _mesh(name, verts, faces, smooth=False):
    me = bpy.data.meshes.new(PREFIX + name)
    me.from_pydata(verts, [], faces)
    me.update()
    if smooth:
        for poly in me.polygons:
            poly.use_smooth = True
    return me


def _sphere_mesh(segments=16, rings=8):
    me = bpy.data.meshes.get(PREFIX + "Sphere")
    if me:
        return me
    verts, faces = [(0, 0, 1)], []
    for r in range(1, rings):
        phi = math.pi * r / rings
        for s in range(segments):
            th = 2 * math.pi * s / segments
            verts.append((math.sin(phi) * math.cos(th), math.sin(phi) * math.sin(th), math.cos(phi)))
    verts.append((0, 0, -1))
    last = len(verts) - 1
    for s in range(segments):
        faces.append((0, 1 + s, 1 + (s + 1) % segments))
    for r in range(rings - 2):
        a, b = 1 + r * segments, 1 + (r + 1) * segments
        for s in range(segments):
            faces.append((a + s, b + s, b + (s + 1) % segments, a + (s + 1) % segments))
    a = 1 + (rings - 2) * segments
    for s in range(segments):
        faces.append((last, a + (s + 1) % segments, a + s))
    return _mesh("Sphere", verts, faces, smooth=True)


def _limb_mesh(segments=12):
    """Open cylinder of radius 1 along +Y from 0 to 1. Joint spheres close the ends, which makes capsules."""
    me = bpy.data.meshes.get(PREFIX + "Limb")
    if me:
        return me
    verts, faces = [], []
    for y in (0.0, 1.0):
        for s in range(segments):
            th = 2 * math.pi * s / segments
            verts.append((math.cos(th), y, math.sin(th)))
    for s in range(segments):
        n = (s + 1) % segments
        faces.append((s, n, segments + n, segments + s))
    return _mesh("Limb", verts, faces, smooth=True)


def _box_mesh():
    """Unit cube centred on the origin."""
    me = bpy.data.meshes.get(PREFIX + "Box")
    if me:
        return me
    v = [(x, y, z) for x in (-0.5, 0.5) for y in (-0.5, 0.5) for z in (-0.5, 0.5)]
    f = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    return _mesh("Box", v, f)


# ---------------------------------------------------------------- keyframes

def _fcurves(id_block):
    ad = id_block.animation_data
    act = ad.action if ad else None
    if act is None:
        return []
    try:
        return list(act.fcurves)                       # Blender up to 4.x
    except AttributeError:                             # Blender 5: layered actions only
        slot = ad.action_slot
        for layer in act.layers:
            for strip in layer.strips:
                bag = strip.channelbag(slot)
                if bag:
                    return list(bag.fcurves)
        return []


def bake_channels(id_block, channels):
    """Write one key per frame, fast. channels: {(data_path, index): [value for each frame]}.
    The first key goes through keyframe_insert so Blender creates the action (and its slot) itself,
    the rest are filled in bulk."""
    paths = sorted({p for p, _ in channels})
    for path in paths:
        for (p, idx), values in channels.items():
            if p != path:
                continue
            cur = getattr(id_block, path)
            if hasattr(cur, "__len__"):
                cur[idx] = values[0]
            else:
                setattr(id_block, path, values[0])
        id_block.keyframe_insert(path, frame=0)
    wanted = {}
    for (p, idx), values in channels.items():
        wanted[(p, idx)] = values
    filled = set()
    for fc in _fcurves(id_block):
        values = wanted.get((fc.data_path, fc.array_index))
        if values is None:
            continue
        n = len(values)
        pts = fc.keyframe_points
        if n > len(pts):
            pts.add(n - len(pts))
        co = [0.0] * (2 * n)
        co[0::2] = [float(i) for i in range(n)]
        co[1::2] = [float(v) for v in values]
        pts.foreach_set("co", co)
        for kp in pts:
            kp.interpolation = "LINEAR"
        fc.update()
        filled.add((fc.data_path, fc.array_index))
    missing = [k for k in wanted if k not in filled]
    if missing:                                        # slow but certain: one keyframe_insert per frame
        n = max(len(wanted[k]) for k in missing)
        for i in range(n):
            for (p, idx) in missing:
                values = wanted[(p, idx)]
                v = values[min(i, len(values) - 1)]
                cur = getattr(id_block, p)
                if hasattr(cur, "__len__"):
                    cur[idx] = v
                else:
                    setattr(id_block, p, v)
            for p in {p for p, _ in missing}:
                id_block.keyframe_insert(p, frame=i)


# ---------------------------------------------------------------- actors

def _radius(a, b):
    return LIMB_RADIUS.get((a, b)) or LIMB_RADIUS.get((b, a)) or DEFAULT_RADIUS


# Layout figures are one smooth body: each limb tapers from the joint nearer the hips to its own thickness, so no
# joint shows as a ball through painted clothes, and the trunk is filled from shoulders to hips.
JOINT_ORDER = ["hip", "neck", "head", "shL", "shR", "hipL", "hipR", "elL", "elR", "knL", "knR", "haL", "haR", "ftL", "ftR"]
NO_TAPER = {("neck", "head"), ("head", "neck")}
TRUNK_SIDES = [("shL", "hipL"), ("shR", "hipR")]
TRUNK_RADIUS = 0.085


def _cone_mesh(r0, r1, segments=12):
    """Open cone along +Y from 0 to 1: radius r0 at the start, r1 at the end."""
    name = "Cone_%03d_%03d" % (round(r0 * 1000), round(r1 * 1000))
    me = bpy.data.meshes.get(PREFIX + name)
    if me:
        return me
    verts, faces = [], []
    for y, r in ((0.0, r0), (1.0, r1)):
        for s in range(segments):
            th = 2 * math.pi * s / segments
            verts.append((r * math.cos(th), y, r * math.sin(th)))
    for s in range(segments):
        n = (s + 1) % segments
        faces.append((s, n, segments + n, segments + s))
    return _mesh(name, verts, faces, smooth=True)


def _build_actor(actor, limbs, n_frames, layout=False, paint=False):
    frames = actor.get("frames") or []
    if not frames:
        return []
    color = (parse_color(actor.get("paint") or actor.get("color")) if paint else CLAY_FIGURE) if layout else parse_color(actor.get("color"))
    name = str(actor.get("name") or actor.get("id") or "Actor")
    have = set(frames[0].get("joints", {}).keys())
    pairs = [(a, b) for a, b in limbs if a in have and b in have]
    pairs += [(a, b) for a, b in EXTRA_LIMBS if a in have and b in have and (a, b) not in pairs]
    if layout:                                             # the nose peg is painted as a rod on the face: keep a bump only
        pairs = [(a, b) for a, b in pairs if "noseTip" not in (a, b)]
        pairs += [(a, b) for a, b in TRUNK_SIDES if a in have and b in have and (a, b) not in pairs]

    # One sphere per joint that a limb touches, sized to the thickest limb there. They are the keyframed
    # objects; limbs hang between them with constraints, so nothing has to be rotated by hand.
    size = {}
    for a, b in pairs:
        r = TRUNK_RADIUS if (a, b) in TRUNK_SIDES else _radius(a, b)
        size[a] = max(size.get(a, 0), r)
        size[b] = max(size.get(b, 0), r)
    if "head" in have:
        size["head"] = HEAD_RADIUS
    elif "nose" in have:
        size["nose"] = HEAD_RADIUS
    if "noseTip" in size:
        size["noseTip"] = 0.03
    if "nose" in size and "head" in have:
        size["nose"] = 0.03
    if layout and "nose" in have and "head" in have:
        size["nose"] = 0.035
    for foot in ("ftL", "ftR"):
        if foot in size:
            size[foot] = 0.07
    for hand in ("haL", "haR"):
        if hand in size:
            size[hand] = 0.05 if layout else 0.055

    made, joint_ob = [], {}
    for j, r in size.items():
        ob = _add("%s_%s" % (name, j), _sphere_mesh(), color)
        ob.scale = (r, r, r * 1.12) if j == "head" else (r, r, r)
        xs, ys, zs = [], [], []
        for i in range(n_frames):
            f = frames[min(i, len(frames) - 1)]
            p = f.get("joints", {}).get(j)
            if p is None:                                  # joint missing on a frame: hold the last one
                p = (xs[-1], zs[-1], -ys[-1]) if xs else (0, 0, 0)
            wx, wy, wz = to_world(p)
            xs.append(wx); ys.append(wy); zs.append(wz)
        bake_channels(ob, {("location", 0): xs, ("location", 1): ys, ("location", 2): zs})
        if layout and j == "nose" and "head" in have:
            ob["rehearsal_painter_only"] = True            # the clip copies it as an object on the face; the still needs it for facing
        joint_ob[j] = ob
        made.append(ob)

    if not layout:
        made += _build_face(name, frames, n_frames)

    rank = {j: i for i, j in enumerate(JOINT_ORDER)}
    for a, b in pairs:
        r = TRUNK_RADIUS if (a, b) in TRUNK_SIDES else _radius(a, b)
        if layout and (a, b) not in NO_TAPER and a in size and b in size:
            # from the joint's own size at the end nearer the hips to the limb's thickness at the far end
            near_a = rank.get(a, 99) <= rank.get(b, 99)
            r0, r1 = (max(r, size[a]), r) if near_a else (r, max(r, size[b]))
            ob = _add("%s_%s-%s" % (name, a, b), _cone_mesh(r0, r1), color)
        else:
            ob = _add("%s_%s-%s" % (name, a, b), _limb_mesh(), color)
            ob.scale = (r, 1.0, r)
        c = ob.constraints.new("COPY_LOCATION")
        c.target = joint_ob[a]
        c = ob.constraints.new("STRETCH_TO")
        c.target = joint_ob[b]
        c.rest_length = 1.0
        c.volume = "NO_VOLUME"
        made.append(ob)
    return made


def _unit(v):
    n = math.sqrt(sum(c * c for c in v))
    return [c / n for c in v] if n > 1e-6 else None


def _build_face(name, frames, n_frames):
    """A dark face plate and two eyes on the front of the head. Where "front" is comes from the baked
    joints (head -> nose, and ear to ear), so this only places things; it decides nothing."""
    first = frames[0].get("joints", {})
    if not all(k in first for k in ("head", "nose", "earL", "earR")):
        return []
    parts = {"face": ([], [], []), "eyeL": ([], [], []), "eyeR": ([], [], [])}
    last = None
    for i in range(n_frames):
        j = frames[min(i, len(frames) - 1)].get("joints", {})
        head, nose, el, er = j.get("head"), j.get("nose"), j.get("earL"), j.get("earR")
        fwd = _unit([nose[k] - head[k] for k in range(3)]) if head and nose else None
        side = _unit([er[k] - el[k] for k in range(3)]) if el and er else None
        if fwd and side:
            up = [fwd[1] * side[2] - fwd[2] * side[1], fwd[2] * side[0] - fwd[0] * side[2], fwd[0] * side[1] - fwd[1] * side[0]]
            if up[1] < 0:                                   # scene points are [x, h, y]: keep "up" pointing up
                up = [-c for c in up]
            last = {
                "face": [head[k] + fwd[k] * FACE_FORWARD for k in range(3)],
                "eyeL": [head[k] + fwd[k] * EYE_FORWARD - side[k] * EYE_SIDE + up[k] * EYE_UP for k in range(3)],
                "eyeR": [head[k] + fwd[k] * EYE_FORWARD + side[k] * EYE_SIDE + up[k] * EYE_UP for k in range(3)],
            }
        if last is None:
            return []
        for key, (xs, ys, zs) in parts.items():
            wx, wy, wz = to_world(last[key])
            xs.append(wx); ys.append(wy); zs.append(wz)
    made = []
    for key, (xs, ys, zs) in parts.items():
        r = FACE_RADIUS if key == "face" else EYE_RADIUS
        ob = _add("%s_%s" % (name, key), _sphere_mesh(), FACE_COLOR if key == "face" else EYE_COLOR)
        ob.scale = (r, r, r * 1.1) if key == "face" else (r, r, r)
        bake_channels(ob, {("location", 0): xs, ("location", 1): ys, ("location", 2): zs})
        made.append(ob)
    return made


# ---------------------------------------------------------------- set

def _extent(baked):
    hw, hd = STAGE_W / 2, STAGE_D / 2
    for p in baked.get("props") or []:
        reach = math.hypot(p.get("w", 1), p.get("d", 1)) / 2
        hw = max(hw, abs(p.get("x", 0)) + reach)
        hd = max(hd, abs(p.get("y", 0)) + reach)
    for a in baked.get("actors") or []:
        for f in a.get("frames") or []:
            hw = max(hw, abs(f.get("x", 0)) + 0.5)
            hd = max(hd, abs(f.get("y", 0)) + 0.5)
    return math.ceil(hw), math.ceil(hd)


def _strip(verts, faces, x0, y0, x1, y1, z):
    i = len(verts)
    verts += [(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)]
    faces.append((i, i + 1, i + 2, i + 3))


def _build_floor(baked, layout=False):
    hw, hd = _extent(baked)
    margin = 6.0 if not layout else 40.0
    made = []
    me = _mesh("Floor", [(-hw - margin, -hd - margin, 0), (hw + margin, -hd - margin, 0),
                         (hw + margin, hd + margin, 0), (-hw - margin, hd + margin, 0)], [(0, 1, 2, 3)])
    made.append(_add("Floor", me, CLAY_FLOOR if layout else FLOOR_COLOR))
    if layout:                                            # a plain floor: grid lines would be painted as tiles
        return made

    verts, faces, t = [], [], 0.012                       # 1 m grid across the stage
    for gx in range(-hw, hw + 1):
        _strip(verts, faces, gx - t, -hd, gx + t, hd, 0.003)
    for gy in range(-hd, hd + 1):
        _strip(verts, faces, -hw, gy - t, hw, gy + t, 0.003)
    made.append(_add("Grid", _mesh("Grid", verts, faces), GRID_COLOR))

    verts, faces, t = [], [], 0.035                       # stage outline
    _strip(verts, faces, -hw - t, -hd - t, hw + t, -hd + t, 0.006)
    _strip(verts, faces, -hw - t, hd - t, hw + t, hd + t, 0.006)
    _strip(verts, faces, -hw - t, -hd, -hw + t, hd, 0.006)
    _strip(verts, faces, hw - t, -hd, hw + t, hd, 0.006)
    made.append(_add("Stage", _mesh("Stage", verts, faces), STAGE_LINE_COLOR))
    return made


def _stands_on(p, props):
    """Height of the top of the lower, wider object a prop stands on (a lamp on a desk), or 0 for the floor. A prop is
    stored as a box from the floor up; drawn that way a desk lamp is a column through the desk."""
    base = 0.0
    if any(word in str(p.get("label") or "").lower() for word in SEATS):
        return base
    x, y, h = float(p.get("x", 0)), float(p.get("y", 0)), float(p.get("h", 1))
    for q in props:
        qh = float(q.get("h", 1))
        if q is p or qh >= h or float(q.get("w", 1)) * float(q.get("d", 1)) <= float(p.get("w", 1)) * float(p.get("d", 1)):
            continue
        a = math.radians(float(q.get("rot", 0)))
        dx, dy = x - float(q.get("x", 0)), y - float(q.get("y", 0))
        lx, ly = dx * math.cos(a) + dy * math.sin(a), -dx * math.sin(a) + dy * math.cos(a)
        if abs(lx) <= float(q.get("w", 1)) / 2 and abs(ly) <= float(q.get("d", 1)) / 2:
            base = max(base, qh)
    return base


def _build_lamp(name, cx, cy, base, height, width, paint):
    """A lamp in clay: a flat foot, a thin stem and an open cone shade, standing at `base` and `height` tall."""
    radius = width * 0.9
    shade = min(height * 0.35, radius * 1.5)
    foot = 0.025
    parts = [("foot", base, foot, width * 0.5, _cone_mesh(1.0, 0.45)),
             ("stem", base + foot, height - foot - shade * 0.5, 0.012, _cone_mesh(1.0, 1.0)),
             ("shade", base + height - shade, shade, radius, _cone_mesh(1.0, 0.4))]
    made = []
    for tag, z, length, r, mesh in parts:
        ob = _add("%s_%s" % (name, tag), mesh, CLAY_PROP)
        ob.location = (cx, cy, z)
        ob.rotation_euler = (math.pi / 2, 0, 0)            # the cone runs along +Y: stand it up
        ob.scale = (r, length, r)
        if paint:
            ob["rehearsal_paint"] = list(parse_color(paint))
        made.append(ob)
    return made


def _build_props(baked, layout=False):
    """Returns the objects made; in layout mode each also carries its marker colour in ob["rehearsal_paint"]."""
    made = []
    for i, p in enumerate(baked.get("props") or []):
        w, d, h = float(p.get("w", 1)), float(p.get("d", 1)), float(p.get("h", 1))
        label = str(p.get("label") or "prop")
        cx, cy = float(p.get("x", 0)), -float(p.get("y", 0))
        turn = -math.radians(float(p.get("rot", 0)))                        # y is flipped, so the turn is too
        # A door, window, arch or gate is an opening, as the app draws it: two posts and a lintel, not a slab.
        frame = any(word in label.lower() for word in OPENINGS) and w > 3 * DOOR_POST and h > 3 * DOOR_POST
        if layout and frame and any(word in label.lower() for word in LEAVES):
            frame = False                                  # a frame was painted as a frame plus a second, panel door: one leaf instead
        t = DOOR_POST
        base = 0.0 if frame else _stands_on(p, baked.get("props") or [])
        if layout and LAMP.search(label):                  # a box here was painted as a box: draw a lamp
            made += _build_lamp("Prop_%02d_%s" % (i + 1, label), cx, cy, base, max(h - base, 0.1), max(w, d), p.get("paint"))
            continue
        pieces = [("L", -(w - t) / 2, h / 2, (t, d, h)), ("R", (w - t) / 2, h / 2, (t, d, h)), ("top", 0.0, h - t / 2, (w, d, t))] \
            if frame else [("", 0.0, (h + base) / 2, (w, d, h - base))]
        for tag, lx, z, scale in pieces:
            ob = _add("Prop_%02d_%s%s" % (i + 1, label, ("_" + tag) if tag else ""), _box_mesh(), CLAY_PROP if layout else PROP_COLOR)
            ob.scale = scale
            ob.location = (cx + lx * math.cos(turn), cy + lx * math.sin(turn), z)
            ob.rotation_euler = (0, 0, turn)
            if layout and p.get("paint"):
                ob["rehearsal_paint"] = list(parse_color(p.get("paint")))
            made.append(ob)
    return made


def _wall_material():
    """Walls show from inside the room only, so a camera standing outside one looks straight through it. They are
    flat self-lit colour: no light falls on them, so no figure throws a shadow there that could be painted as a person."""
    mat = bpy.data.materials.get(PREFIX + "Wall")
    if mat:
        return mat
    mat = bpy.data.materials.new(PREFIX + "Wall")
    mat.use_nodes = True
    if hasattr(mat.cycles, "emission_sampling"):           # not a lamp: sampled as one it puts grain on the floor and the props
        mat.cycles.emission_sampling = "NONE"
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    out = next(n for n in nodes if n.type == "OUTPUT_MATERIAL")
    info = nodes.new("ShaderNodeObjectInfo")
    glow = nodes.new("ShaderNodeEmission")
    links.new(info.outputs["Color"], glow.inputs["Color"])
    geo = nodes.new("ShaderNodeNewGeometry")
    clear = nodes.new("ShaderNodeBsdfTransparent")
    mix = nodes.new("ShaderNodeMixShader")
    links.new(geo.outputs["Backfacing"], mix.inputs[0])
    links.new(glow.outputs[0], mix.inputs[1])
    links.new(clear.outputs[0], mix.inputs[2])
    links.new(mix.outputs[0], out.inputs["Surface"])
    return mat


WALL_SHADE = {"back": 1.0, "left": 0.72, "right": 0.86, "front": 0.72, "ceiling": 0.45}    # one fixed tone per wall, so the corners read


def _build_room(baked):
    """Four walls and a ceiling for a layout, from baked["room"] {x0, x1, y0, y1, h, colour}: clay grey in the clip, the
    look's wall colour (ob["rehearsal_paint"]) in the painter's frame. Both must show them: a clip whose guide video has
    no room keeps the painted walls still while the camera pans, and the door slides off along them. They face inwards
    and cast and take no shadow."""
    room = baked.get("room")
    if not room:
        return []
    x0, x1, y0, y1, h = (float(room[k]) for k in ("x0", "x1", "y0", "y1", "h"))
    col = parse_color(room.get("colour"), (0.2, 0.2, 0.2))
    # scene (x, y) -> Blender (x, -y); every quad is wound so its normal points into the room
    quads = {
        "back": [(x0, -y0, 0), (x1, -y0, 0), (x1, -y0, h), (x0, -y0, h)],
        "front": [(x1, -y1, 0), (x0, -y1, 0), (x0, -y1, h), (x1, -y1, h)],
        "left": [(x0, -y1, 0), (x0, -y0, 0), (x0, -y0, h), (x0, -y1, h)],
        "right": [(x1, -y0, 0), (x1, -y1, 0), (x1, -y1, h), (x1, -y0, h)],
        "ceiling": [(x0, -y0, h), (x1, -y0, h), (x1, -y1, h), (x0, -y1, h)],
    }
    made = []
    for name, verts in quads.items():
        me = bpy.data.meshes.new(PREFIX + "Wall_" + name)
        me.from_pydata(verts, [], [(0, 1, 2, 3)])
        me.update()
        centre = Vector(((x0 + x1) / 2, -(y0 + y1) / 2, h / 2))
        if (centre - Vector(verts[0])).dot(me.polygons[0].normal) < 0:
            me.flip_normals()
        me.materials.append(_wall_material())
        ob = bpy.data.objects.new(PREFIX + "Wall_" + name, me)
        _collection().objects.link(ob)
        k = WALL_SHADE[name]
        ob.color = tuple(c * k for c in CLAY_WALL) + (1.0,)
        ob["rehearsal_paint"] = [c * k for c in col]
        if hasattr(ob, "visible_shadow"):
            ob.visible_shadow = False
        made.append(ob)
    return made


def _build_light(layout=False):
    scene = bpy.context.scene
    if scene.world is None:
        scene.world = bpy.data.worlds.new(PREFIX + "World")
    world = scene.world
    bgc = CLAY_BACKGROUND if layout else BACKGROUND
    world.color = bgc                                # Workbench background
    world.use_nodes = True
    bg = next((n for n in world.node_tree.nodes if n.type == "BACKGROUND"), None)
    if bg:
        bg.inputs[0].default_value = (bgc[0], bgc[1], bgc[2], 1.0)
        bg.inputs[1].default_value = 0.9 if not layout else 1.0
    if layout:
        # The camera sees the dark backdrop, the surfaces are lit by a faint uniform ambient: a bright world would
        # light them with grain. Two hard suns (key and fill) do the modelling, so a few samples are clean.
        nt = world.node_tree
        out = next(n for n in nt.nodes if n.type == "OUTPUT_WORLD")
        cam_ray = nt.nodes.new("ShaderNodeLightPath")
        ambient = nt.nodes.new("ShaderNodeBackground")
        ambient.inputs[0].default_value = (0.5, 0.5, 0.5, 1.0)
        ambient.inputs[1].default_value = 0.0
        mix = nt.nodes.new("ShaderNodeMixShader")
        nt.links.new(cam_ray.outputs["Is Camera Ray"], mix.inputs[0])
        nt.links.new(ambient.outputs[0], mix.inputs[1])
        nt.links.new(bg.outputs[0], mix.inputs[2])
        nt.links.new(mix.outputs[0], out.inputs["Surface"])
        fill = bpy.data.lights.new(PREFIX + "Fill", "SUN")
        fill.energy = 1.1
        fill.angle = math.radians(1)
        fob = _add("Fill", fill)
        fob.rotation_euler = (math.radians(60), 0, math.radians(150))
    sun = bpy.data.lights.new(PREFIX + "Sun", "SUN")
    sun.energy = 2.2 if not layout else 3.0
    sun.angle = math.radians(12 if not layout else 1)
    ob = _add("Sun", sun)
    ob.rotation_euler = (math.radians(48), 0, math.radians(-28))
    return [ob]


# ---------------------------------------------------------------- cameras

def _camera_rotation(cam_pos, target, roll_deg, prev):
    """Look from cam_pos at target with the horizon level, then roll about the view axis.
    Matches makeView in src/core/camera.js: +roll turns the camera's right vector toward its up vector."""
    d = Vector(target) - Vector(cam_pos)
    if d.length < 0.01:
        d = Vector((0, 1, 0))                               # JS falls back to looking toward the back wall (-y)
    q = d.to_track_quat("-Z", "Y")
    if roll_deg:
        q = q @ Quaternion((0, 0, 1), math.radians(roll_deg))
    if prev is not None and q.dot(prev) < 0:                # keep neighbouring keys on the same side
        q.negate()
    return q


def _build_cameras(baked, n_frames):
    cams = {}
    for c in baked.get("cameras") or []:
        frames = c.get("frames") or []
        if not frames:
            continue
        cid = str(c.get("id") or "A")
        data = bpy.data.cameras.new(PREFIX + "Cam_" + cid)
        data.sensor_fit = "AUTO"                            # 36 mm on the long side, as in optics()
        data.sensor_width = 36.0
        data.clip_start, data.clip_end = 0.1, 200.0
        label = str(c.get("name") or "").strip()
        ob = _add("Cam_%s%s" % (cid, (" " + label) if label else ""), data)
        ob.rotation_mode = "QUATERNION"
        ch = {("location", i): [] for i in range(3)}
        ch.update({("rotation_quaternion", i): [] for i in range(4)})
        lens, prev = [], None
        for i in range(n_frames):
            f = frames[min(i, len(frames) - 1)]
            pos = to_world((f.get("x", 0), f.get("h", 1.5), f.get("y", 6)))
            tgt = to_world((f.get("tx", 0), f.get("th", 1.2), f.get("ty", 0)))
            q = _camera_rotation(pos, tgt, f.get("roll", 0) or 0, prev)
            prev = q.copy()
            for k in range(3):
                ch[("location", k)].append(pos[k])
            for k in range(4):
                ch[("rotation_quaternion", k)].append(q[k])
            lens.append(max(1.0, float(f.get("lens", 35) or 35)))
        bake_channels(ob, ch)
        bake_channels(data, {("lens", 0): lens})
        ob["rehearsal_camera_id"] = cid
        cams[cid] = ob
    return cams


def cut_frames(baked, fps):
    """[(blender_frame, camera_id)], starting at frame 0, in order, without repeats of the same frame."""
    out = []
    for c in sorted(baked.get("cuts") or [], key=lambda c: c.get("t", 0)):
        fr = max(0, int(round(float(c.get("t", 0)) * fps)))
        if out and out[-1][0] == fr:
            out[-1] = (fr, str(c.get("camera")))
        else:
            out.append((fr, str(c.get("camera"))))
    cams = [str(c.get("id")) for c in baked.get("cameras") or []]
    out = [(f, c) for f, c in out if c in cams]
    if not out or out[0][0] != 0:
        out.insert(0, (0, out[0][1] if out else (cams[0] if cams else "A")))
    return out


def bind_cut_markers(take, meta, cams=None):
    """Timeline markers bound to cameras, so playing the timeline plays the cut. cams = {id: object} from build_take;
    without it the cameras are looked up in the file, where an earlier take may still have its own."""
    scene = bpy.context.scene
    baked = take.get("baked") or {}
    for m in list(scene.timeline_markers):
        if m.name.startswith(PREFIX):
            scene.timeline_markers.remove(m)
    made = []
    for fr, cid in cut_frames(baked, float(meta.get("fps", 12))):
        cam = (cams or {}).get(cid) or next((o for o in bpy.data.objects if o.get("rehearsal_camera_id") == cid and o.type == "CAMERA"), None)
        if cam is None:
            continue
        m = scene.timeline_markers.new(PREFIX + cid, frame=fr)
        m.camera = cam
        made.append(m)
    return made


def clear_cut_markers():
    scene = bpy.context.scene
    for m in list(scene.timeline_markers):
        if m.name.startswith(PREFIX):
            scene.timeline_markers.remove(m)


# ---------------------------------------------------------------- entry point

def even(n):
    n = int(round(float(n)))
    return max(2, n - (n % 2))


def take_meta(take, data):
    """The takes file's own values for this take: a kept take from before the shot was changed carries the size, rate and
    length it was made at in take["made"]."""
    meta = {key: value for key, value in data.items() if key != "takes"}
    made = take.get("made")
    if isinstance(made, dict):
        meta.update({key: made[key] for key in ("fps", "width", "height", "duration", "aspect") if made.get(key)})
    return meta


def build_take(take, meta, clear=True, layout=False, paint=False):
    """Build `take` (one entry of takes[]) in the current scene. `meta` is the takes file itself
    (fps, width, height, duration). Returns {"cameras": {id: object}, "frames": n, "cuts": [(frame, id)],
    "actors": [{"paint": colour, "objects": [...]}], "props": [objects], "room": [wall objects]}. layout=True builds the neutral clay scene for the clip lane;
    paint=True also gives every actor its marker colour at once (render_layout recolours instead)."""
    if clear:
        clear_take()
    _LAYOUT_MODE[0] = bool(layout)
    scene = bpy.context.scene
    baked = take.get("baked") or {}
    meta = take_meta(take, meta)
    fps = float(meta.get("fps", 12) or 12)
    n_frames = int(baked.get("frames") or round(float(meta.get("duration", 5)) * fps) + 1)

    scene.render.fps = max(1, int(round(fps)))
    scene.render.fps_base = scene.render.fps / fps
    scene.render.resolution_x = even(meta.get("width", 640))
    scene.render.resolution_y = even(meta.get("height", 360))
    scene.render.resolution_percentage = 100
    scene.frame_start, scene.frame_end = 0, max(0, n_frames - 1)
    scene.frame_set(0)

    _build_light(layout)
    _build_floor(baked, layout)
    props = _build_props(baked, layout)
    room = _build_room(baked) if layout else []
    actors = []
    for actor in baked.get("actors") or []:
        made = _build_actor(actor, [tuple(l) for l in baked.get("limbs") or []], n_frames, layout, paint)
        actors.append({"paint": parse_color(actor.get("paint") or actor.get("color")), "objects": made})
    cams = _build_cameras(baked, n_frames)

    cuts = cut_frames(baked, fps)
    bind_cut_markers(take, meta, cams)
    first = cams.get(cuts[0][1]) if cuts else None
    scene.camera = first or next(iter(cams.values()), None)
    scene["rehearsal_take_id"] = str(take.get("id", ""))
    scene["rehearsal_take_label"] = str(take.get("label", ""))
    return {"cameras": cams, "frames": n_frames, "cuts": cuts, "actors": actors, "props": props, "room": room}

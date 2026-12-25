// Lens and projection maths, plus helpers that place the camera for a named framing.
import {LIMIT, LENSES, LOW_POSES, clamp, lerp, r2, rad} from "./util.js";
import {camAt, aimAt, charPos, charAt, held, setKey, baseAimHeight} from "./sampling.js";
import {joints, OPENPOSE_ORDER, OPENPOSE_NAMES} from "./figure.js";

export const NEAR = 0.12;

// Lens in millimetres on a 36 mm wide frame (the long side of the picture).
export function optics(lens, W, H) {
  const long = 2 * Math.atan(18 / lens), ar = W / H;
  const hf = ar >= 1 ? long : 2 * Math.atan(Math.tan(long / 2) * ar);
  return {hf, f: (W / 2) / Math.tan(hf / 2), vf: 2 * Math.atan(Math.tan(hf / 2) / ar)};
}

// The camera at time t, as functions that project 3D points onto a W by H picture.
export function makeView(sh, t, W, H) {
  const c = camAt(sh, t), a = aimAt(sh, t), k = sh.cam.shake || 0;
  if (k > 0) {                                              // handheld: a slow drift of where the camera points
    a.x += k * 0.06 * (Math.sin(t * 5.3) + 0.5 * Math.sin(t * 11.7 + 1.3));
    a.h += k * 0.05 * (Math.sin(t * 6.1 + 0.7) + 0.5 * Math.sin(t * 13.3));
    c.h += k * 0.015 * Math.sin(t * 4.1 + 2);
  }
  const o = optics(c.lens, W, H);
  let fw = [a.x - c.x, a.h - c.h, a.y - c.y], n = Math.hypot(...fw);
  if (n < 0.01) { fw = [0, 0, -1]; n = 1; }
  fw = fw.map(v => v / n);
  if (Math.abs(fw[1]) > 0.995) { fw = [0.08, Math.sign(fw[1]) * 0.996, 0]; n = Math.hypot(...fw); fw = fw.map(v => v / n); }
  let rt0 = [-fw[2], 0, fw[0]]; n = Math.hypot(...rt0); rt0 = rt0.map(v => v / n);
  const up0 = [rt0[1] * fw[2] - rt0[2] * fw[1], rt0[2] * fw[0] - rt0[0] * fw[2], rt0[0] * fw[1] - rt0[1] * fw[0]];
  const roll = rad(sh.cam.roll || 0), cr = Math.cos(roll), sr = Math.sin(roll);
  const rt = rt0.map((v, i) => v * cr + up0[i] * sr), up = up0.map((v, i) => -rt0[i] * sr + v * cr);
  const toCam = p => {
    const d = [p[0] - c.x, p[1] - c.h, p[2] - c.y];
    return [d[0] * rt[0] + d[1] * rt[1] + d[2] * rt[2], d[0] * up[0] + d[1] * up[1] + d[2] * up[2], d[0] * fw[0] + d[1] * fw[1] + d[2] * fw[2]];
  };
  const scr = q => [W / 2 + o.f * q[0] / q[2], H / 2 - o.f * q[1] / q[2]];
  return {c, a, o, W, H, toCam, scr, fw, up0, roll, dist: Math.hypot(a.x - c.x, a.y - c.y, a.h - c.h), pitch: Math.asin(clamp(fw[1], -1, 1))};
}

// A 3D segment clipped against the near plane and projected. Null when it is behind the camera.
export function clipLine(V, p, q) {
  let a = V.toCam(p), b = V.toCam(q);
  if (a[2] < NEAR && b[2] < NEAR) return null;
  if (a[2] < NEAR) { const u = (NEAR - a[2]) / (b[2] - a[2]); a = [lerp(a[0], b[0], u), lerp(a[1], b[1], u), NEAR]; }
  if (b[2] < NEAR) { const u = (NEAR - b[2]) / (a[2] - b[2]); b = [lerp(b[0], a[0], u), lerp(b[1], a[1], u), NEAR]; }
  return [V.scr(a), V.scr(b), (a[2] + b[2]) / 2];
}

export function propCorners(p) {
  const c = Math.cos(rad(p.rot)), s = Math.sin(rad(p.rot));
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => [p.x + i * p.w / 2 * c - j * p.d / 2 * s, p.y + i * p.w / 2 * s + j * p.d / 2 * c]);
}

// Who the shot is about: the actor the camera follows, or the one nearest the aim point.
export function subjectOf(sh, t) {
  if (sh.aim.mode === "char") { const c = sh.chars.find(c => c.id === sh.aim.charId); if (c) return c; }
  const a = aimAt(sh, t); let best = null, bd = 2.2;
  for (const c of sh.chars) { const p = charPos(c, t), d = Math.hypot(p.x - a.x, p.y - a.y); if (d < bd) { bd = d; best = c; } }
  return best;
}

// Where a world point lands in the picture: u and v are 0..1 across and down, z is distance from the lens.
export function onScreen(sh, t, ar, x, h, y) {
  const V = makeView(sh, t, ar, 1), q = V.toCam([x, h, y]);
  if (q[2] < NEAR) return {z: q[2], u: NaN, v: NaN, visible: false};
  const s = V.scr(q), u = s[0] / ar, v = s[1];
  return {z: q[2], u, v, visible: u >= 0 && u <= 1 && v >= 0 && v <= 1};
}

// The actors with any of the head, neck, hips or feet inside the picture at time t. A painter told about people who
// are behind the camera puts them in the room anyway, so prompts name only these.
export function inPicture(sh, t, ar) {
  const V = makeView(sh, t, ar, 1);
  return sh.chars.filter(c => {
    const J = joints(charAt(sh, c, t), t);
    return ["head", "neck", "hip", "ftL", "ftR"].some(k => {
      if (!J[k]) return false;
      const q = V.toCam(J[k]); if (q[2] < NEAR) return false;
      const s = V.scr(q), u = s[0] / ar, v = s[1];
      return u >= 0 && u <= 1 && v >= 0 && v <= 1;
    });
  });
}

// How squarely an actor faces the lens at time t: 1 looking straight at the camera, -1 with the back to it.
export function facingCamera(sh, c, t) {
  const J = joints(charAt(sh, c, t), t), cam = camAt(sh, t); if (!J.head || !J.nose) return 0;
  const f = [J.nose[0] - J.head[0], J.nose[2] - J.head[2]], v = [cam.x - J.head[0], cam.y - J.head[2]];
  return (f[0] * v[0] + f[1] * v[1]) / ((Math.hypot(...f) || 1) * (Math.hypot(...v) || 1));
}
// The actors the camera sees from behind for most of the time they are in the picture between t0 and t1. A clay
// figure has no face, so a painter left to guess often turns it to the camera.
export function seenFromBehind(sh, ar, t0, t1) {
  return sh.chars.filter(c => {
    let inside = 0, behind = 0;
    for (let t = t0; t <= t1 + 1e-6; t += 0.25) {
      if (!inPicture(sh, t, ar).includes(c)) continue;
      inside++; if (facingCamera(sh, c, t) < -0.7) behind++;
    }
    return inside > 0 && behind / inside > 0.6;
  });
}

// Which figure in the picture an actor is, in words a painter can match to the layout: pose, side of the frame and
// whether it is close to the lens. Null when the head is not in the picture.
export function whereInPicture(sh, c, t, ar) {
  const V = makeView(sh, t, ar, 1), st = charAt(sh, c, t), J = joints(st, t), q = J.head && V.toCam(J.head);
  if (!q || q[2] < NEAR) return null;
  const u = V.scr(q)[0] / ar; if (u < 0 || u > 1) return null;
  const pose = held(c.keys, t).pose, body = pose === "sit" ? "seated" : pose === "lie" ? "lying" : ["crouch", "kneel"].includes(pose) ? "crouching" : "standing";
  return `the ${body} figure ${u < 0.38 ? "on the left" : u > 0.62 ? "on the right" : "in the middle"}${q[2] < 2.2 ? ", large and close to the camera in the foreground" : q[2] > 6 ? ", small and far from the camera" : ""}`;
}

// Marker colours for the painter's frame: one flat colour per actor, in cast order, so the words can say who is who.
export const PAINT_COLOURS = [["red", "#e03131"], ["blue", "#1c7ed6"], ["green", "#2f9e44"], ["yellow", "#f2c200"], ["purple", "#9c36b5"], ["orange", "#f76707"]];
export function paintColour(i) { const [name, hex] = PAINT_COLOURS[((i % PAINT_COLOURS.length) + PAINT_COLOURS.length) % PAINT_COLOURS.length]; return {name, hex}; }

// Flat colours for the set in the painter's frame, so every camera of a location starts from the same room: a colour
// per object from its label, and the wall colour from the look words ("dark teal walls"). Rough on purpose: they tell the
// painter which thing is which and about what colour it is, the look words do the rest.
const WALL_WORDS = {teal: "#1f5a5e", green: "#3f6b45", blue: "#34557d", navy: "#1f2f4d", grey: "#77787a", gray: "#77787a", white: "#d8d6d0", cream: "#d9cfb4", beige: "#c8b898", yellow: "#c9a94a", orange: "#b9692f", red: "#8e3530", brick: "#8a4a38", pink: "#c58f98", purple: "#5c4776", brown: "#6b4a30", wooden: "#7a5230", wood: "#7a5230", black: "#1c1c1e", stone: "#8a8880", concrete: "#8a8a88"};
const PROP_WORDS = [[/lamp|lantern|candle/, "#d9a441"], [/desk|table|counter|bench|shelf|shelves|cupboard|wardrobe|cabinet|crate|box/, "#7a5230"], [/chair|stool|seat|sofa|couch/, "#4a3526"], [/door|gate/, "#5d4632"], [/window/, "#9fc3dc"], [/bed|mattress/, "#cfc8ba"], [/plant|tree|bush/, "#3f6b45"], [/car|van|truck|bike/, "#6d7480"], [/rock|stone|pillar|column|wall/, "#8a8880"]];
const shade = (hex, k) => "#" + [1, 3, 5].map(i => Math.round(clamp(parseInt(hex.slice(i, i + 2), 16) * k, 0, 255)).toString(16).padStart(2, "0")).join("");
export function propColour(label) { const l = String(label || "").toLowerCase(), hit = PROP_WORDS.find(([re]) => re.test(l)); return hit ? hit[1] : "#6e665c"; }
export function wallColour(look) {
  const m = /\b(?:(dark|deep|light|pale)\s+)?([a-z]+)[- ]?(?:painted |panelled |plaster |tiled )?walls?\b/i.exec(String(look || "")), base = m && WALL_WORDS[m[2].toLowerCase()];
  return base ? shade(base, m[1] ? (/dark|deep/i.test(m[1]) ? 0.7 : 1.35) : 1) : "#77746e";
}
const OPENING = /door|gate|window|arch/i;
const OUTDOOR = /\b(outdoors?|outside|open air|streets?|roads?|lanes?|alley(way)?s?|forests?|woods|jungles?|fields?|beach(es)?|shores?|coasts?|deserts?|mountains?|hills?|valley|gardens?|parks?|rivers?|lakes?|sea|ocean|sky|exterior|rooftops?|terraces?|balcon(y|ies)|courtyards?|squares?|markets?|bazaars?|villages?|platforms?|stations?|snow|meadows?|farms?|ghats?|bridges?|harbou?r|docks?|camp(site)?|yard)\b/i;
const INDOOR = /\b(room|rooms|indoors?|inside|interior|kitchen|office|hall|hallway|corridor|bedroom|bathroom|apartment|classroom|cafe|café|restaurant|bar|library|lobby|basement|attic|cabin|garage|lab|laboratory|warehouse|studio|shop|store|church|cathedral|ceiling)\b/i;
// The room around a location, for the layout video and the painter's frame: walls 1.2 m outside everything that stands or moves on the floor
// in any shot with the same look and objects, and through a door or window that sits at an edge. {x0, x1, y0, y1, h, colour},
// or null when the look words place the shot out of doors.
export function roomOf(P, sh) {
  if (!INDOOR.test(sh.look || "") && OUTDOOR.test(sh.look || "")) return null;   // no walls out of doors; an indoor word wins ("a kitchen onto the street")
  const same = s => s.look === sh.look && JSON.stringify((s.props || []).map(p => [p.label, p.x, p.y])) === JSON.stringify((sh.props || []).map(p => [p.label, p.x, p.y]));
  const shots = [sh, ...((P && P.shots) || []).filter(s => s !== sh && same(s))], xs = [], ys = [], cx = [], cy = [];
  for (const s of shots) {
    for (const c of s.chars || []) for (const k of c.keys || []) { xs.push(k.x); ys.push(k.y); }
    for (const p of s.props || []) if (!OPENING.test(p.label)) for (const [x, y] of propCorners(p)) { xs.push(x); ys.push(y); }
    // Every camera stands inside the room, or a wide shot sees where a wall ends and paints the dark beyond it.
    for (const c of [s.cam, ...(s.cameras || []).map(o => o.cam)]) for (const k of (c && c.keys) || []) { cx.push(k.x); cy.push(k.y); }
  }
  if (!xs.length) { xs.push(-2, 2); ys.push(-2, 2); }
  const M = 1.2, C = 0.6, r = {x0: Math.min(...xs.map(v => v - M), ...cx.map(v => v - C)), x1: Math.max(...xs.map(v => v + M), ...cx.map(v => v + C)),
    y0: Math.min(...ys.map(v => v - M), ...cy.map(v => v - C)), y1: Math.max(...ys.map(v => v + M), ...cy.map(v => v + C))};
  for (const p of sh.props || []) {                       // a door or window near an edge is in that wall
    if (!OPENING.test(p.label)) continue;
    const d = [["x0", p.x], ["x1", p.x], ["y0", p.y], ["y1", p.y]].map(([k, v]) => [k, v, Math.abs(r[k] - v)]).sort((a, b) => a[2] - b[2])[0];
    if (d[2] < 2) r[d[0]] = d[1];
  }
  return {x0: r2(r.x0), x1: r2(r.x1), y0: r2(r.y0), y1: r2(r.y1), h: 2.8, colour: wallColour(sh.look)};
}

// The figure's thickness in metres, joint to joint, as the Blender layout builds it (LIMB_RADIUS in build.py).
const BODY = [["hip", "neck", 0.13], ["shL", "hipL", 0.085], ["shR", "hipR", 0.085], ["neck", "shL", 0.11], ["neck", "shR", 0.11], ["neck", "neck", 0.13], ["neck", "head", 0.05], ["head", "head", 0.13],
  ["shL", "elL", 0.05], ["shR", "elR", 0.05], ["elL", "haL", 0.042], ["elR", "haR", 0.042], ["hipL", "knL", 0.075], ["hipR", "knR", 0.075], ["knL", "ftL", 0.058], ["knR", "ftR", 0.058]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
// Shortest distance between the segments p-q and a-b.
function segmentGap(p, q, a, b) {
  const d1 = sub(q, p), d2 = sub(b, a), r = sub(p, a), A = dot(d1, d1), E = dot(d2, d2), F = dot(d2, r), C = dot(d1, r), B = dot(d1, d2), den = A * E - B * B;
  if (E < 1e-9) { const s = clamp(-C / (A || 1), 0, 1); return Math.hypot(...[0, 1, 2].map(i => r[i] + d1[i] * s)); }      // a ball: the head
  let s = den > 1e-9 ? clamp((B * F - C * E) / den, 0, 1) : 0, t = (B * s + F) / E;
  if (t < 0 || t > 1) { t = clamp(t, 0, 1); s = clamp((B * t - C) / (A || 1), 0, 1); }
  return Math.hypot(...[0, 1, 2].map(i => p[i] + d1[i] * s - a[i] - d2[i] * t));
}
// A scene point [x, h, y] in an object's own axes: along its width, up, along its depth.
const inProp = (p, [x, h, y]) => { const c = Math.cos(rad(p.rot)), s = Math.sin(rad(p.rot)), dx = x - p.x, dy = y - p.y; return [dx * c + dy * s, h, -dx * s + dy * c]; };
// The height an object starts at: the top of the lower, wider object it stands on (a lamp on a desk), else the floor.
// The same rule as _stands_on in the Blender build.
function standsOn(sh, p) {
  let base = 0;
  for (const q of sh.props) {
    if (q === p || (q.h || 1) >= (p.h || 1) || q.w * q.d <= p.w * p.d) continue;
    const l = inProp(q, [p.x, 0, p.y]);
    if (Math.abs(l[0]) <= q.w / 2 && Math.abs(l[2]) <= q.d / 2) base = Math.max(base, q.h || 1);
  }
  return base;
}
// Whether the straight line from p to q goes through an object's box (shrunk 1 cm, so touching it does not count).
function crossesProp(o, base, p, q) {
  const a = inProp(o, p), b = inProp(o, q), lo = [-o.w / 2 + 0.01, base + 0.01, -o.d / 2 + 0.01], hi = [o.w / 2 - 0.01, (o.h || 1) - 0.01, o.d / 2 - 0.01];
  let t0 = 0, t1 = 1;
  for (let i = 0; i < 3; i++) {
    const d = b[i] - a[i];
    if (Math.abs(d) < 1e-9) { if (a[i] < lo[i] || a[i] > hi[i]) return false; continue; }
    const u = (lo[i] - a[i]) / d, v = (hi[i] - a[i]) / d;
    t0 = Math.max(t0, Math.min(u, v)); t1 = Math.min(t1, Math.max(u, v));
  }
  return t0 < t1;
}

// How much of an object the camera really sees at time t, people and other objects in front of it counted:
// "clear" (enough to know what it is), "sliver" (an edge past somebody's shoulder or at the frame's edge) or "none" (a few hundred pixels at most).
// A painter told about an object it can see only an edge of paints the whole thing somewhere else in the room, and the
// layout video then has nothing there to move it.
export function propSeen(sh, p, t, ar) {
  const V = makeView(sh, t, ar, 1), eye = [V.c.x, V.c.h, V.c.y], base = standsOn(sh, p), top = p.h || 1, N = 16;
  const bodies = sh.chars.map(c => joints(charAt(sh, c, t), t));
  const blocks = sh.props.filter(o => o !== p && !OPENING.test(o.label)).map(o => [o, standsOn(sh, o)]);       // you see through a window or an arch
  const cs = Math.cos(rad(p.rot)), sn = Math.sin(rad(p.rot)), at = (i, h, j) => [p.x + i * cs - j * sn, h, p.y + i * sn + j * cs], turn = (i, h, j) => [i * cs - j * sn, h, i * sn + j * cs];
  const w = p.w / 2, d = p.d / 2, mid = (base + top) / 2, hh = (top - base) / 2;
  const faces = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].map(([i, h, j]) => ({n: turn(i, h, j), dA: (i ? 4 * d * hh : j ? 4 * w * hh : 4 * w * d) / (N * N),
    point: (a, b) => i ? at(i * w, mid + a * hh, b * d) : j ? at(a * w, mid + b * hh, j * d) : at(a * w, top, b * d)}));
  let whole = 0, seen = 0, area = 0;                        // whole and seen: solid angle; area: share of the picture
  for (const f of faces) for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    const q = f.point((2 * i + 1) / N - 1, (2 * j + 1) / N - 1), v = sub(q, eye), facing = -dot(v, f.n); if (facing <= 0) continue;
    const angle = facing * f.dA / Math.hypot(...v) ** 3; whole += angle;
    const c = V.toCam(q); if (c[2] < NEAR) continue;
    const s = V.scr(c); if (s[0] < 0 || s[0] > ar || s[1] < 0 || s[1] > 1) continue;
    if (bodies.some(J => BODY.some(([a, b, r]) => J[a] && J[b] && segmentGap(eye, q, J[a], J[b]) < r)) || blocks.some(([o, b]) => crossesProp(o, b, eye, q))) continue;
    seen += angle; area += facing * f.dA * V.o.f ** 2 / c[2] ** 3 / ar;
  }
  return seen / (whole || 1) >= 0.35 || area >= 0.02 ? "clear" : area >= 0.0004 ? "sliver" : "none";
}

// The part of the picture an actor's figure fills at time t, as fractions of the frame [u0, v0, u1, v1] (across, down),
// clipped to the frame. Null when nothing of the figure is inside. A checker compares detected people against these.
export function figureBox(sh, c, t, ar) {
  const V = makeView(sh, t, ar, 1), J = joints(charAt(sh, c, t), t);
  let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
  for (const k in J) {
    const q = V.toCam(J[k]); if (q[2] < NEAR) continue;
    const s = V.scr(q), pad = (k === "head" ? 0.16 : 0.1) * V.o.f / q[2];      // joints are points: allow for the body around them
    u0 = Math.min(u0, (s[0] - pad) / ar); u1 = Math.max(u1, (s[0] + pad) / ar); v0 = Math.min(v0, s[1] - pad); v1 = Math.max(v1, s[1] + pad);
  }
  const box = [clamp(u0, 0, 1), clamp(v0, 0, 1), clamp(u1, 0, 1), clamp(v1, 0, 1)];
  return box[2] - box[0] > 0.005 && box[3] - box[1] > 0.005 ? box.map(v => Math.round(v * 1000) / 1000) : null;
}

const SIZE_HEIGHT = {wide: 5.2, full: 2.7, medium: 1.6, mcu: 1.0, close: 0.55};
export const SHOT_SIZES = {wide: "Wide", full: "Full", medium: "Medium", mcu: "Medium close-up", close: "Close-up"};

// Work out a camera position that frames an actor at a named shot size, keeping the current direction.
export function frameSubject(sh, t, size, ar, charId) {
  const c = sh.chars.find(c => c.id === charId) || subjectOf(sh, t) || sh.chars[0];
  if (!c || !SIZE_HEIGHT[size]) return null;
  const p = charPos(c, t), cam = camAt(sh, t), pose = held(c.keys, t).pose;
  const top = pose === "lie" ? 0.3 : LOW_POSES.includes(pose) ? 1.25 : 1.72;
  const centre = size === "close" ? top - 0.12 : size === "mcu" ? top - 0.28 : size === "medium" ? top - 0.5 : top / 2 + 0.05;
  let lens = cam.lens, dist = 0;
  for (const L of [cam.lens, ...LENSES.filter(l => l < cam.lens).reverse()]) {   // go wider if the stage is too small
    lens = L; dist = SIZE_HEIGHT[size] / (2 * Math.tan(optics(L, ar, 1).vf / 2));
    if (dist <= 6.5) break;
  }
  let dx = cam.x - p.x, dy = cam.y - p.y, n = Math.hypot(dx, dy);
  if (n < 0.05) { dx = 0; dy = 1; n = 1; }
  return {
    charId: c.id, name: c.name, lift: r2(centre - baseAimHeight(pose)),
    cam: {x: r2(clamp(p.x + dx / n * dist, -LIMIT.x, LIMIT.x)), y: r2(clamp(p.y + dy / n * dist, -LIMIT.y, LIMIT.y)), h: r2(size === "wide" || size === "full" ? cam.h : centre), lens: Math.round(lens)}
  };
}

export function applyFraming(sh, t, size, ar, charId) {
  const f = frameSubject(sh, t, size, ar, charId);
  if (!f) return null;
  const base = camAt(sh, t);
  sh.aim.mode = "char"; sh.aim.charId = f.charId; sh.aim.lift = f.lift;
  setKey(sh.cam.keys, t, f.cam, () => ({x: r2(base.x), y: r2(base.y), h: r2(base.h), lens: Math.round(base.lens)}));
  return f;
}

// Over-the-shoulder position: behind the listener, looking at the speaker, on the same side as sidePoint.
export function otsCamera(speaker, listener, sidePoint) {
  let dx = listener.x - speaker.x, dy = listener.y - speaker.y, n = Math.hypot(dx, dy);
  if (n < 0.05) { dx = 0; dy = 1; n = 1; }
  dx /= n; dy /= n;
  let px = -dy, py = dx;
  const side = sidePoint || {x: speaker.x, y: speaker.y + 10};
  if (px * (side.x - speaker.x) + py * (side.y - speaker.y) < 0) { px = -px; py = -py; }
  return {x: r2(clamp(listener.x + dx * 1.1 + px * 0.55, -LIMIT.x, LIMIT.x)), y: r2(clamp(listener.y + dy * 1.1 + py * 0.55, -LIMIT.y, LIMIT.y))};
}

// An over-the-shoulder camera that is checked, not assumed: behind the listener, looking at the speaker, with the
// listener's head really inside the picture at one edge and the speaker's head clear of it. It tries a few
// distances, offsets, heights and lenses and returns the first that works at `t` and keeps the listener's head
// in frame for most of `times`. Returns {x, y, h, lens, lift}, or null when no position gives a true over-the-shoulder.
export function otsFramed(sh, t, ar, speakerId, listenerId, sidePoint, times) {
  const spk = sh.chars.find(c => c.id === speakerId), lis = sh.chars.find(c => c.id === listenerId);
  if (!spk || !lis || spk === lis) return null;
  const topOf = (c, at) => { const pose = held(c.keys, at).pose; return pose === "lie" ? 0.3 : LOW_POSES.includes(pose) ? 1.25 : 1.72; };
  const ps = charPos(spk, t), pl = charPos(lis, t), topS = topOf(spk, t), topL = topOf(lis, t);
  let dx = pl.x - ps.x, dy = pl.y - ps.y; const n = Math.hypot(dx, dy);
  if (n < 0.6) return null;
  dx /= n; dy /= n;
  let px = -dy, py = dx; const side = sidePoint || {x: ps.x, y: ps.y + 10};
  if (px * (side.x - ps.x) + py * (side.y - ps.y) < 0) { px = -px; py = -py; }
  const lift = r2(topS - 0.22 - baseAimHeight(held(spk.keys, t).pose)), ts = times && times.length ? times : [t];
  // Far enough back that the head is a shoulder at the edge, not a ball in the middle: about a fifth of the width.
  for (const lens of [50, 35]) for (const back of [1.9, 2.4, 1.5, 1.2]) for (const off of [0.55, 0.75, 0.4, 0.95]) for (const up of [0.12, 0, 0.28, -0.12]) {
    const x = r2(clamp(pl.x + dx * back + px * off, -LIMIT.x, LIMIT.x)), y = r2(clamp(pl.y + dy * back + py * off, -LIMIT.y, LIMIT.y)), h = r2(clamp(topL + up, 0.3, 2.2));
    const v = {...sh, cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x, y, h, lens}]}, aim: {mode: "char", charId: spk.id, h: 1.3, lift, keys: [{t: 0, x: 0, y: 0}]}};
    const L = onScreen(v, t, ar, pl.x, topL - 0.12, pl.y), sho = onScreen(v, t, ar, pl.x, topL - 0.32, pl.y), S = onScreen(v, t, ar, ps.x, topS - 0.12, ps.y);
    const edge = L.u < 0.5 ? L.u : 1 - L.u;
    if (!(L.z > 0.6 && L.visible && edge >= 0.08 && edge <= 0.32 && L.v >= 0.2 && sho.u >= 0 && sho.u <= 1)) continue;
    if (!(S.visible && S.v > 0.08 && Math.abs(S.u - L.u) > 0.2 && S.u > 0.15 && S.u < 0.85)) continue;
    // Over the whole stretch: the listener's head stays in the picture, and the speaker is not behind it.
    let stays = 0, clear = 0;
    for (const q of ts) {
      const a = charPos(lis, q), b = charPos(spk, q), o = onScreen(v, q, ar, a.x, topOf(lis, q) - 0.12, a.y), f = onScreen(v, q, ar, b.x, topOf(spk, q) - 0.12, b.y);
      if (o.visible && o.z > 0.5) stays++;
      if (f.visible && (!o.visible || Math.hypot((f.u - o.u) * ar, f.v - o.v) > 0.3 / o.z * 1.2 / Math.tan(optics(lens, ar, 1).vf / 2) / 2)) clear++;
    }
    if (stays / ts.length >= 0.6 && clear / ts.length >= 0.75) return {x, y, h, lens, lift};
  }
  return null;
}

// 2D OpenPose keypoints for every actor at time t, in pixels of a W by H frame. Confidence is 0 when off-camera.
export function poseFrame(sh, t, W, H) {
  const V = makeView(sh, t, W, H);
  return sh.chars.map(c => {
    const J = joints(charAt(sh, c, t), t);
    return {
      name: c.name,
      keypoints: OPENPOSE_ORDER.map((k, i) => {
        const q = V.toCam(J[k]);
        if (q[2] < NEAR) return {name: OPENPOSE_NAMES[i], x: 0, y: 0, confidence: 0};
        const s = V.scr(q), inside = s[0] >= 0 && s[0] <= W && s[1] >= 0 && s[1] <= H;
        return {name: OPENPOSE_NAMES[i], x: r2(s[0]), y: r2(s[1]), confidence: inside ? 1 : 0};
      })
    };
  });
}

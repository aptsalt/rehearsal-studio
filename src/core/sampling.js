// Reading positions out of keyframes, and editing keyframe tracks.
// Every track is a list of keys sorted by time. Actors move in straight lines between keys.
import {lerp, ease, clamp, r2, LOW_POSES, shapeU} from "./util.js";

export function seg(keys, t) {
  if (t <= keys[0].t) return [keys[0], keys[0], 0];
  const last = keys[keys.length - 1];
  if (t >= last.t) return [last, last, 0];
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1];
    if (t >= a.t && t <= b.t) return [a, b, (t - a.t) / ((b.t - a.t) || 1)];
  }
  return [last, last, 0];
}

// The most recent key at or before t. Pose and facing hold from it until the next key.
export function held(keys, t) { let k = keys[0]; for (const q of keys) if (q.t <= t + 1e-6) k = q; return k; }

export function camAt(sh, t) {
  const [a, b, u0] = seg(sh.cam.keys, t), u = b.e ? shapeU(u0, b.e) : sh.cam.ease ? ease(u0) : u0;
  return {x: lerp(a.x, b.x, u), y: lerp(a.y, b.y, u), h: lerp(a.h, b.h, u), lens: lerp(a.lens, b.lens, u)};
}

export function charPos(c, t) { const [a, b, u0] = seg(c.keys, t), u = shapeU(u0, b.e); return {x: lerp(a.x, b.x, u), y: lerp(a.y, b.y, u)}; }

export function baseAimHeight(pose) { return pose === "lie" ? 0.2 : LOW_POSES.includes(pose) ? 1.0 : 1.4; }

// Getting up or down takes time. A pose key that moves the body up or down starts a short eased change from the
// pose before it, finished before the next pose key. Gestures (point, wave, talk) still change at once.
export const RISE_SECONDS = 0.7;
export function poseChange(keys, t) {
  let i = 0; for (let k = 1; k < keys.length; k++) if (keys[k].t <= t + 1e-6) i = k;
  const to = keys[i].pose || "stand";
  while (i > 0 && (keys[i - 1].pose || "stand") === to) i--;             // the key where this pose began
  if (i === 0) return null;
  const from = keys[i - 1].pose || "stand", low = p => p === "lie" || LOW_POSES.includes(p);
  if (!low(from) && !low(to)) return null;
  const next = keys.slice(i + 1).find(k => (k.pose || "stand") !== to), dur = Math.min(RISE_SECONDS, next ? next.t - keys[i].t : RISE_SECONDS);
  const u = (t - keys[i].t) / (dur || 1);
  return u < 1 - 1e-6 ? {from, u: ease(clamp(u, 0, 1))} : null;
}

export function aimHeight(keys, t) {
  const h = baseAimHeight(held(keys, t).pose), c = poseChange(keys, t);
  return c ? lerp(baseAimHeight(c.from), h, c.u) : h;
}

// What the camera looks at: a free point, or an actor it follows.
export function aimAt(sh, t) {
  if (sh.aim.mode === "char") {
    const c = sh.chars.find(c => c.id === sh.aim.charId);
    if (c) { const p = charPos(c, t); return {x: p.x, y: p.y, h: Math.max(0.05, aimHeight(c.keys, t) + (sh.aim.lift || 0))}; }
  }
  const [a, b, u0] = seg(sh.aim.keys, t), u = b.e ? shapeU(u0, b.e) : sh.cam.ease ? ease(u0) : u0;
  const ha = a.h ?? sh.aim.h, hb = b.h ?? sh.aim.h;                    // aim keys may carry their own height (tilts)
  return {x: lerp(a.x, b.x, u), y: lerp(a.y, b.y, u), h: lerp(ha, hb, u)};
}

// Full state of one actor at a moment: where they are, which way they face, pose, speed, distance walked.
export function charAt(sh, c, t) {
  const p = charPos(c, t), hk = held(c.keys, t), ks = c.keys;
  let moving = false, speed = 0, dir = null, dist = 0, lastDir = null, nextDir = null;
  for (let i = 0; i < ks.length - 1; i++) {
    const a = ks[i], b = ks[i + 1], L = Math.hypot(b.x - a.x, b.y - a.y), ang = Math.atan2(b.y - a.y, b.x - a.x);
    if (t >= b.t) { dist += L; if (L > 0.05) lastDir = ang; }
    else if (t > a.t) { dist += L * (t - a.t) / (b.t - a.t); if (L > 0.05) { moving = true; speed = L / (b.t - a.t); dir = ang; } }
    else if (L > 0.05 && nextDir === null) nextDir = ang;
  }
  const cam = camAt(sh.perfCam ? {cam: sh.perfCam} : sh, t), toCam = Math.atan2(cam.y - p.y, cam.x - p.x);
  const other = sh.chars.find(o => o.id === hk.look && o.id !== c.id);
  let face;
  if (hk.look === "cam") face = toCam;
  else if (other) { const q = charPos(other, t); face = Math.hypot(q.x - p.x, q.y - p.y) > 0.05 ? Math.atan2(q.y - p.y, q.x - p.x) : toCam; }
  else face = dir !== null ? dir : lastDir !== null ? lastDir : nextDir !== null ? nextDir : toCam;
  if (moving && hk.look === "travel") face = dir;
  const change = poseChange(ks, t);
  return {x: p.x, y: p.y, face, pose: hk.pose || "stand", moving, speed, dist, ...(change ? {change} : {})};
}

// Write a key at time t (snapped to 1/20 s). Returns true when a new key was created.
export function setKey(keys, t, patch, sample) {
  t = Math.round(t * 20) / 20;
  let k = keys.find(k => Math.abs(k.t - t) < 0.026), made = false;
  if (!k) { k = {...sample(t), t}; keys.push(k); keys.sort((a, b) => a.t - b.t); made = true; }
  Object.assign(k, patch);
  return made;
}
export function keyNear(keys, t) { return keys.find(k => Math.abs(k.t - t) < 0.026); }

// A selection is {type: "cam" | "aim" | "char" | "prop", id?}.
export function keysOf(sh, sel) {
  if (!sel) return null;
  return sel.type === "cam" ? sh.cam.keys : sel.type === "aim" ? sh.aim.keys : sel.type === "char" ? (sh.chars.find(c => c.id === sel.id) || {}).keys || null : null;
}

// A function that reads a full key for that track at any time, used to create keys without a jump.
export function sampler(sh, sel) {
  if (sel.type === "cam") return t => { const c = camAt(sh, t); return {x: r2(c.x), y: r2(c.y), h: r2(c.h), lens: Math.round(c.lens)}; };
  if (sel.type === "aim") return t => { const m = aimAt({...sh, aim: {...sh.aim, mode: "point"}}, t), o = {x: r2(m.x), y: r2(m.y)}; if (sh.aim.keys.some(k => k.h !== undefined)) o.h = r2(m.h); return o; };
  const c = sh.chars.find(c => c.id === sel.id);
  return t => { const p = charPos(c, t), hk = held(c.keys, t); return {x: r2(p.x), y: r2(p.y), pose: hk.pose, look: hk.look}; };
}

// Thin out a captured take: keep the shape and the timing, drop samples a straight line already explains.
export function simplify(keys, t0, t1, kind, tolerance) {
  const tol = tolerance || 0.1, pts = keys.filter(k => k.t >= t0 - 0.026 && k.t <= t1 + 0.051);
  if (pts.length < 3) return;
  const keep = new Set([0, pts.length - 1]);
  if (kind === "char") for (let i = 1; i < pts.length; i++) if (pts[i].pose !== pts[i - 1].pose || pts[i].look !== pts[i - 1].look) { keep.add(i); keep.add(i - 1); }
  const err = (a, b, p) => {
    const u = (p.t - a.t) / ((b.t - a.t) || 1);
    let e = Math.hypot(p.x - lerp(a.x, b.x, u), p.y - lerp(a.y, b.y, u));
    if (kind === "cam") e = Math.max(e, Math.abs(p.h - lerp(a.h, b.h, u)), Math.abs(p.lens - lerp(a.lens, b.lens, u)) / 60);
    return e;
  };
  const rdp = (i, j) => { let m = -1, me = tol; for (let k = i + 1; k < j; k++) { const e = err(pts[i], pts[j], pts[k]); if (e > me) { me = e; m = k; } } if (m > 0) { keep.add(m); rdp(i, m); rdp(m, j); } };
  const fixed = [...keep].sort((a, b) => a - b);
  for (let q = 0; q < fixed.length - 1; q++) rdp(fixed[q], fixed[q + 1]);
  const drop = new Set(pts.filter((p, i) => !keep.has(i)));
  for (let i = keys.length - 1; i > 0; i--) if (drop.has(keys[i])) keys.splice(i, 1);
}

export function dedupeKeys(keys) {
  for (let i = keys.length - 1; i > 0; i--) if (keys[i].t - keys[i - 1].t < 0.026) keys.splice(i - 1 > 0 ? i - 1 : i, 1);
  keys[0].t = 0;
}

// Make a move slower (factor above 1) or faster (below 1). The start stays where it is.
export function retime(keys, factor, D) {
  keys.forEach(k => { k.t = Math.round(clamp(k.t * factor, 0, D) * 20) / 20; });
  dedupeKeys(keys);
}

export function smoothKeys(keys) {
  for (let pass = 0; pass < 2; pass++) {
    const c = keys.map(k => [k.x, k.y]);
    for (let i = 1; i < keys.length - 1; i++) {
      keys[i].x = r2(c[i - 1][0] * 0.25 + c[i][0] * 0.5 + c[i + 1][0] * 0.25);
      keys[i].y = r2(c[i - 1][1] * 0.25 + c[i][1] * 0.5 + c[i + 1][1] * 0.25);
    }
  }
}

// Drop everything after t, so the track holds its position from t to the end.
export function cutFrom(sh, sel, t) {
  const keys = keysOf(sh, sel); if (!keys) return;
  const base = sampler(sh, sel)(t);
  for (let i = keys.length - 1; i > 0; i--) if (keys[i].t > t + 0.026) keys.splice(i, 1);
  setKey(keys, t, base, () => base);
}

export function clearMoves(keys) { keys.splice(1); }

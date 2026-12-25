// Shaping a path directly: move one point, bend a segment, change when a point happens, move the whole path.
// Keys stay sorted by time and the first key stays at t = 0. Times snap to 1/20 s, positions to the centimetre.
import {clamp, r2, lerp, LIMIT} from "./util.js";

const snapT = t => Math.round(t * 20) / 20;
const GAP = 0.05;                                            // the closest two points may be in time

export function moveKey(keys, i, x, y) {
  const k = keys[i]; if (!k) return false;
  k.x = r2(clamp(x, -LIMIT.x, LIMIT.x)); k.y = r2(clamp(y, -LIMIT.y, LIMIT.y));
  return true;
}

// Adds a point halfway in time between key i and key i+1, at (x, y). Other fields are blended (camera height and
// lens) or held from key i (pose, facing), so nothing jumps. Returns the new key's index, or -1.
export function insertBetween(keys, i, x, y) {
  const a = keys[i], b = keys[i + 1]; if (!a || !b || b.t - a.t < 2 * GAP) return -1;
  const t = snapT((a.t + b.t) / 2), k = {...a, t};
  if ("h" in a && "h" in b) k.h = r2(lerp(a.h, b.h, 0.5));
  if ("lens" in a && "lens" in b) k.lens = Math.round(lerp(a.lens, b.lens, 0.5));
  keys.splice(i + 1, 0, k); moveKey(keys, i + 1, x, y);
  return i + 1;
}

// Moves key i in time, kept between its neighbours. The first key never moves from 0.
export function retimeKey(keys, i, t, D) {
  if (i <= 0 || !keys[i]) return false;
  const lo = keys[i - 1].t + GAP, hi = i + 1 < keys.length ? keys[i + 1].t - GAP : D;
  if (hi < lo) return false;
  keys[i].t = snapT(clamp(t, lo, hi));
  return true;
}

// Removes key i. The first key stays unless it is the only one moving: then the next key takes its place at t = 0.
export function removeKey(keys, i) {
  if (keys.length < 2 || !keys[i]) return false;
  keys.splice(i, 1); keys[0].t = 0;
  return true;
}

// Moves every point by (dx, dy), keeping the whole path on the stage.
export function shiftPath(keys, dx, dy) {
  const xs = keys.map(k => k.x), ys = keys.map(k => k.y);
  const ddx = clamp(dx, -LIMIT.x - Math.min(...xs), LIMIT.x - Math.max(...xs)), ddy = clamp(dy, -LIMIT.y - Math.min(...ys), LIMIT.y - Math.max(...ys));
  keys.forEach(k => { k.x = r2(k.x + ddx); k.y = r2(k.y + ddy); });
  return [ddx, ddy];
}

// Handles to draw and grab for one path: one per key (S = start, E = end, numbers between) and one "+" per
// segment midpoint that is long enough in time to take a new point.
export function pathHandles(keys) {
  const out = keys.map((k, i) => ({kind: "key", i, x: k.x, y: k.y, t: k.t, label: i === 0 ? "S" : i === keys.length - 1 ? "E" : String(i)}));
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1];
    if (b.t - a.t >= 2 * GAP && Math.hypot(b.x - a.x, b.y - a.y) > 0.4) out.push({kind: "mid", i, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, t: (a.t + b.t) / 2, label: "+"});
  }
  return out;
}

// Distance in metres from (x, y) to the path's polyline, and the segment it is nearest to.
export function nearestSegment(keys, x, y) {
  let best = {d: Infinity, i: -1};
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1], vx = b.x - a.x, vy = b.y - a.y, L = vx * vx + vy * vy;
    const u = L ? clamp(((x - a.x) * vx + (y - a.y) * vy) / L, 0, 1) : 0, d = Math.hypot(a.x + vx * u - x, a.y + vy * u - y);
    if (d < best.d) best = {d, i};
  }
  return best;
}

// ---------- speed ----------
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);

// Average speed in metres per second on the segment that ends at key i.
export function segmentSpeed(keys, i) {
  if (i <= 0 || !keys[i]) return 0;
  const dt = keys[i].t - keys[i - 1].t;
  return dt > 0 ? dist(keys[i - 1], keys[i]) / dt : 0;
}

// Sets the speed into key i by moving it (and everything after it, by the same amount) in time.
// Fails without changing anything when the segment does not move or the rest would run past the shot's end.
export function setSegmentSpeed(keys, i, speed, D) {
  if (i <= 0 || !keys[i] || !(speed > 0)) return false;
  const L = dist(keys[i - 1], keys[i]); if (L < 0.01) return false;
  const delta = snapT(keys[i - 1].t + Math.max(GAP, L / speed)) - keys[i].t;
  if (keys[keys.length - 1].t + delta > D + 1e-6) return false;
  for (let j = i; j < keys.length; j++) keys[j].t = snapT(keys[j].t + delta);
  return true;
}

// When the move leaves its start and reaches its end. A hold at the start (two keys in the same place) counts as waiting.
export function moveSpan(keys) {
  if (keys.length < 2) return {t0: 0, t1: 0};
  const s = keys.length > 2 && dist(keys[0], keys[1]) < 0.01 ? 1 : 0;
  return {t0: keys[s].t, t1: keys[keys.length - 1].t};
}

// Makes the move start at t0 and end at t1, keeping the relative timing of the points in between.
export function setSpan(keys, t0, t1, D) {
  if (keys.length < 2) return false;
  t0 = snapT(clamp(t0, 0, D)); t1 = snapT(clamp(t1, 0, D));
  if (t1 - t0 < GAP * (keys.length - 1)) return false;
  let s = keys.length > 2 && dist(keys[0], keys[1]) < 0.01 ? 1 : 0;
  if (s === 0 && t0 > GAP) { keys.splice(1, 0, {...keys[0], t: 0}); s = 1; delete keys[1].e; }
  if (s === 1 && t0 <= GAP) { keys.splice(1, 1); s = 0; }
  const a = keys[s].t, b = keys[keys.length - 1].t, span = b - a || 1;
  for (let j = s; j < keys.length; j++) keys[j].t = snapT(t0 + (keys[j].t - a) * (t1 - t0) / span);
  if (s === 0) keys[0].t = 0;
  for (let j = 1; j < keys.length; j++) if (keys[j].t < keys[j - 1].t + GAP) keys[j].t = snapT(keys[j - 1].t + GAP);
  return true;
}

// Re-times the points so the whole move runs at one steady speed between its start and end.
export function evenSpeed(keys) {
  if (keys.length < 3) return false;
  const {t0, t1} = moveSpan(keys), s = keys.length > 2 && dist(keys[0], keys[1]) < 0.01 ? 1 : 0;
  let total = 0; const cum = [0];
  for (let j = s + 1; j < keys.length; j++) { total += dist(keys[j - 1], keys[j]); cum.push(total); }
  if (total < 0.01) return false;
  for (let j = s + 1; j < keys.length - 1; j++) keys[j].t = snapT(t0 + (t1 - t0) * cum[j - s] / total);
  for (let j = s + 1; j < keys.length; j++) { delete keys[j].e; if (keys[j].t < keys[j - 1].t + GAP) keys[j].t = snapT(keys[j - 1].t + GAP); }
  return true;
}

// How the segment ending at key i accelerates: linear, in, out or inout (see EASES). "auto" removes it.
export function setEase(keys, i, e) {
  if (i <= 0 || !keys[i]) return false;
  if (e === "auto" || !e) delete keys[i].e; else keys[i].e = e;
  return true;
}

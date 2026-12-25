// Famous camera moves as one-tap presets. Each one writes camera (and, where it needs to, aim) keys from `t0` to
// `t1`, starting from wherever the camera is at t0. Keys before t0 are kept; the move owns the rest of the shot.
// `amount` runs 0 to 1 and means what the move needs: distance, angle, height or zoom.
import {clamp, r2, LIMIT} from "./util.js";
import {camAt, aimAt, charPos, setKey} from "./sampling.js";

const D2R = Math.PI / 180, snapT = t => Math.round(t * 20) / 20;
const cx = v => r2(clamp(v, -LIMIT.x, LIMIT.x)), cy = v => r2(clamp(v, -LIMIT.y, LIMIT.y));

// Groups and order are how the menu shows them.
export const CAMERA_MOVES = [
  {id: "static", group: "Hold", label: "Locked-off (static)", hint: "Tripod, nothing moves."},
  {id: "push_in", group: "Dolly / trolley", label: "Slow push-in", hint: "Creeps toward the subject. Builds tension.", amount: 0.3},
  {id: "dolly_in", group: "Dolly / trolley", label: "Dolly in", hint: "Moves toward what it looks at.", amount: 0.5},
  {id: "dolly_out", group: "Dolly / trolley", label: "Dolly out / pull back", hint: "Moves away from what it looks at.", amount: 0.5},
  {id: "pull_back_reveal", group: "Dolly / trolley", label: "Pull-back reveal", hint: "Backs away and rises to show the whole space.", amount: 0.7},
  {id: "truck_left", group: "Dolly / trolley", label: "Truck left (crab)", hint: "Slides sideways on a track, keeps facing the same way.", amount: 0.5},
  {id: "truck_right", group: "Dolly / trolley", label: "Truck right (crab)", hint: "Slides sideways on a track, keeps facing the same way.", amount: 0.5},
  {id: "tracking", group: "Dolly / trolley", label: "Tracking shot (alongside)", hint: "Travels beside the actor, matching their walk.", amount: 0.5, needsActor: true},
  {id: "follow_behind", group: "Dolly / trolley", label: "Steadicam follow", hint: "Glides behind the actor as they walk.", amount: 0.5, needsActor: true},
  {id: "handheld_follow", group: "Dolly / trolley", label: "Handheld follow", hint: "Follows behind with a live, shaky feel.", amount: 0.5, needsActor: true},
  {id: "arc_left", group: "Arc", label: "Arc / orbit left", hint: "Circles around the subject.", amount: 0.5},
  {id: "arc_right", group: "Arc", label: "Arc / orbit right", hint: "Circles around the subject.", amount: 0.5},
  {id: "crane_up", group: "Crane / jib", label: "Crane up", hint: "Rises high, easing back.", amount: 0.6},
  {id: "crane_down", group: "Crane / jib", label: "Crane down", hint: "Descends from high into the scene.", amount: 0.6},
  {id: "pedestal_up", group: "Crane / jib", label: "Pedestal up", hint: "Straight up, no tilt change.", amount: 0.5},
  {id: "pedestal_down", group: "Crane / jib", label: "Pedestal down", hint: "Straight down.", amount: 0.5},
  {id: "pan_left", group: "Pan / tilt", label: "Pan left", hint: "Camera stays put and turns left.", amount: 0.4},
  {id: "pan_right", group: "Pan / tilt", label: "Pan right", hint: "Camera stays put and turns right.", amount: 0.4},
  {id: "tilt_up", group: "Pan / tilt", label: "Tilt up", hint: "Camera stays put and looks up.", amount: 0.5},
  {id: "tilt_down", group: "Pan / tilt", label: "Tilt down", hint: "Camera stays put and looks down.", amount: 0.5},
  {id: "whip_pan_left", group: "Pan / tilt", label: "Whip pan left", hint: "A fast blurred turn, about a third of a second.", amount: 0.5},
  {id: "whip_pan_right", group: "Pan / tilt", label: "Whip pan right", hint: "A fast blurred turn, about a third of a second.", amount: 0.5},
  {id: "zoom_in", group: "Lens", label: "Zoom in", hint: "Lens gets longer, camera stays.", amount: 0.5},
  {id: "zoom_out", group: "Lens", label: "Zoom out", hint: "Lens gets wider, camera stays.", amount: 0.5},
  {id: "crash_zoom", group: "Lens", label: "Crash zoom", hint: "A sudden fast zoom in, a quarter of a second.", amount: 0.7},
  {id: "dolly_zoom", group: "Lens", label: "Dolly zoom (Vertigo)", hint: "Moves in while zooming out: the subject holds, the room warps.", amount: 0.5},
  {id: "birds_eye", group: "Angle", label: "Bird's-eye (top-down)", hint: "Straight down from high above.", amount: 0.6},
  {id: "low_angle", group: "Angle", label: "Low-angle hero", hint: "Low to the floor looking up. Makes the subject powerful.", amount: 0.6},
  {id: "high_angle", group: "Angle", label: "High angle", hint: "Above eye level looking down. Makes the subject small.", amount: 0.5},
  {id: "dutch", group: "Angle", label: "Dutch angle", hint: "Tilts the horizon. Unease.", amount: 0.5}
];

// Replaces a track from t0 on with the given keys (each with its own t), keeping what came before.
function writeFrom(keys, t0, fresh) {
  for (let i = keys.length - 1; i >= 0; i--) if (keys[i].t > t0 - 0.026 && keys[i].t > 0) keys.splice(i, 1);
  for (const k of fresh) { const t = snapT(k.t); const i = keys.findIndex(q => Math.abs(q.t - t) < 0.026); if (i >= 0) keys[i] = {...keys[i], ...k, t}; else keys.push({...k, t}); }
  keys.sort((a, b) => a.t - b.t); keys[0].t = 0;
}

// The aim as a free point with its own keys, starting from where it is now (moves that turn the camera need this).
function freeAim(sh, t0) {
  const m = aimAt(sh, t0);
  if (sh.aim.mode !== "point") { sh.aim.mode = "point"; sh.aim.charId = null; sh.aim.keys = [{t: 0, x: r2(m.x), y: r2(m.y), h: r2(m.h)}]; }
  return m;
}

function camKey(t, x, y, h, lens, e) { const k = {t, x: cx(x), y: cy(y), h: r2(clamp(h, 0.1, 6)), lens: Math.round(clamp(lens, 10, 200))}; if (e) k.e = e; return k; }

// Applies a move. o = {t0, t1, amount, actorId}. Returns a sentence saying what it did, or throws with why it cannot.
export function applyMove(sh, id, o) {
  const mv = CAMERA_MOVES.find(m => m.id === id); if (!mv) throw new Error("Unknown camera move.");
  const D = sh.duration, A = clamp(o.amount ?? mv.amount ?? 0.5, 0, 1);
  let t0 = snapT(clamp(o.t0 ?? 0, 0, D)), t1 = snapT(clamp(o.t1 ?? D, 0, D));
  if (id.startsWith("whip_pan")) t1 = Math.min(D, t0 + 0.35);
  if (id === "crash_zoom") t1 = Math.min(D, t0 + 0.25);
  if (t1 - t0 < 0.1) throw new Error("The move needs some time: make the end later than the start.");
  const c = camAt(sh, t0), m = aimAt(sh, t0), dx = m.x - c.x, dy = m.y - c.y, d = Math.hypot(dx, dy) || 1, ux = dx / d, uy = dy / d;
  const start = camKey(t0, c.x, c.y, c.h, c.lens), ease = "inout";
  const actor = sh.chars.find(a => a.id === o.actorId) || (sh.aim.mode === "char" && sh.chars.find(a => a.id === sh.aim.charId)) || sh.chars[0];
  const cam = (fresh, extra) => { writeFrom(sh.cam.keys, t0, [start, ...fresh]); sh.cam.ease = true; Object.assign(sh.cam, extra || {}); };
  const sideways = s => cam([camKey(t1, c.x - uy * s, c.y + ux * s, c.h, c.lens, ease)]);

  switch (id) {
    case "static": cam([camKey(t1, c.x, c.y, c.h, c.lens)], {shake: 0}); return "Camera locked off.";
    case "push_in": case "dolly_in": { const s = d * (0.15 + 0.6 * A); cam([camKey(t1, c.x + ux * s, c.y + uy * s, c.h, c.lens, ease)]); return `Dolly in ${s.toFixed(1)} m.`; }
    case "dolly_out": { const s = 0.5 + 3.5 * A; cam([camKey(t1, c.x - ux * s, c.y - uy * s, c.h, c.lens, ease)]); return `Dolly out ${s.toFixed(1)} m.`; }
    case "pull_back_reveal": { const s = 1 + 4 * A; cam([camKey(t1, c.x - ux * s, c.y - uy * s, c.h + 1.2 * A, Math.min(c.lens, 28), "out")]); return `Pull back ${s.toFixed(1)} m and rise.`; }
    case "truck_left": case "truck_right": {
      const s = (0.5 + 3 * A) * (id === "truck_left" ? 1 : -1), ax = -uy * s, ay = ux * s, mm = freeAim(sh, t0);
      writeFrom(sh.aim.keys, t0, [{t: t0, x: r2(mm.x), y: r2(mm.y)}, {t: t1, x: cx(mm.x + ax), y: cy(mm.y + ay), e: ease}]);
      sideways(s); return `Truck ${id === "truck_left" ? "left" : "right"} ${Math.abs(s).toFixed(1)} m on a track.`;
    }
    case "tracking": case "follow_behind": case "handheld_follow": {
      if (!actor) throw new Error("Add an actor for the camera to follow.");
      const pts = [t0, ...actor.keys.map(k => k.t).filter(t => t > t0 && t < t1), t1], p0 = charPos(actor, t0);
      let ox = c.x - p0.x, oy = c.y - p0.y;
      if (id !== "tracking") {                                     // behind them: opposite to where they are heading
        const p1 = charPos(actor, t1), hx = p1.x - p0.x, hy = p1.y - p0.y, hn = Math.hypot(hx, hy);
        const back = 1.6 + 1.6 * A; if (hn > 0.2) { ox = -hx / hn * back; oy = -hy / hn * back; }
      } else { const n = Math.hypot(ox, oy) || 1, want = 1.8 + 2.5 * A; ox = ox / n * want; oy = oy / n * want; }
      writeFrom(sh.cam.keys, t0, pts.map(t => { const p = charPos(actor, t); return camKey(t, p.x + ox, p.y + oy, c.h, c.lens); }));
      Object.assign(sh.cam, {shake: id === "handheld_follow" ? 0.35 : id === "follow_behind" ? 0.04 : sh.cam.shake, ease: false});
      sh.aim.mode = "char"; sh.aim.charId = actor.id;
      return `${mv.label} on ${actor.name}.`;
    }
    case "arc_left": case "arc_right": {
      const deg = (20 + 100 * A) * (id === "arc_left" ? 1 : -1), steps = Math.max(2, Math.ceil(Math.abs(deg) / 15)), a0 = Math.atan2(c.y - m.y, c.x - m.x);
      const fresh = [];
      for (let k = 1; k <= steps; k++) { const u = k / steps, a = a0 + deg * D2R * u; fresh.push(camKey(t0 + (t1 - t0) * u, m.x + Math.cos(a) * d, m.y + Math.sin(a) * d, c.h, c.lens)); }
      cam(fresh, {ease: false}); return `Arc ${Math.abs(Math.round(deg))} degrees ${id === "arc_left" ? "left" : "right"} around the subject.`;
    }
    case "crane_up": cam([camKey(t1, c.x - ux * 1.2 * A, c.y - uy * 1.2 * A, c.h + 0.8 + 3.2 * A, c.lens, ease)]); return "Crane up.";
    case "crane_down": { const top = Math.min(6, c.h + 0.8 + 3.2 * A); writeFrom(sh.cam.keys, t0, [camKey(t0, c.x - ux * 1.2 * A, c.y - uy * 1.2 * A, top, c.lens), camKey(t1, c.x, c.y, c.h, c.lens, ease)]); sh.cam.ease = true; return "Crane down into the scene."; }
    case "pedestal_up": cam([camKey(t1, c.x, c.y, c.h + 0.3 + 1.5 * A, c.lens, ease)]); return "Pedestal up.";
    case "pedestal_down": cam([camKey(t1, c.x, c.y, c.h - 0.3 - 1.2 * A, c.lens, ease)]); return "Pedestal down.";
    case "pan_left": case "pan_right": case "whip_pan_left": case "whip_pan_right": {
      const left = id.includes("left"), deg = (id.startsWith("whip") ? 70 + 50 * A : 15 + 105 * A) * (left ? -1 : 1), mm = freeAim(sh, t0);
      const a0 = Math.atan2(mm.y - c.y, mm.x - c.x), steps = Math.max(2, Math.ceil(Math.abs(deg) / 20)), fresh = [{t: t0, x: r2(mm.x), y: r2(mm.y)}];
      for (let k = 1; k <= steps; k++) { const u = k / steps, a = a0 + deg * D2R * u; fresh.push({t: t0 + (t1 - t0) * u, x: cx(c.x + Math.cos(a) * d), y: cy(c.y + Math.sin(a) * d)}); }
      writeFrom(sh.aim.keys, t0, fresh); cam([camKey(t1, c.x, c.y, c.h, c.lens)], {ease: !id.startsWith("whip")});
      return `${id.startsWith("whip") ? "Whip pan" : "Pan"} ${Math.abs(Math.round(deg))} degrees ${left ? "left" : "right"}.`;
    }
    case "tilt_up": case "tilt_down": {
      const mm = freeAim(sh, t0), dh = (0.5 + 2 * A) * (id === "tilt_up" ? 1 : -1);
      writeFrom(sh.aim.keys, t0, [{t: t0, x: r2(mm.x), y: r2(mm.y), h: r2(mm.h)}, {t: t1, x: r2(mm.x), y: r2(mm.y), h: r2(clamp(mm.h + dh, 0, 6)), e: ease}]);
      cam([camKey(t1, c.x, c.y, c.h, c.lens)]); return `Tilt ${id === "tilt_up" ? "up" : "down"}.`;
    }
    case "zoom_in": cam([camKey(t1, c.x, c.y, c.h, c.lens * (1.3 + 2 * A), ease)]); return "Zoom in.";
    case "zoom_out": cam([camKey(t1, c.x, c.y, c.h, c.lens / (1.3 + 2 * A), ease)]); return "Zoom out.";
    case "crash_zoom": cam([camKey(t1, c.x, c.y, c.h, c.lens * (2 + 3 * A), "in")]); return "Crash zoom in.";
    case "dolly_zoom": {                                           // keep the subject the same size: lens scales with distance
      const s = d * (0.2 + 0.45 * A), dEnd = d - s;
      cam([camKey(t1, c.x + ux * s, c.y + uy * s, c.h, c.lens * dEnd / d, ease)]); return `Dolly zoom: in ${s.toFixed(1)} m while zooming out to ${Math.round(c.lens * dEnd / d)}mm.`;
    }
    case "birds_eye": cam([camKey(t1, m.x - ux * 0.35, m.y - uy * 0.35, 3.5 + 2.5 * A, 24, ease)]); return "Bird's-eye view from above.";
    case "low_angle": { cam([camKey(t1, c.x + ux * d * 0.3 * A, c.y + uy * d * 0.3 * A, 0.3 + 0.2 * (1 - A), Math.min(c.lens, 28), ease)]); if (sh.aim.mode === "char") sh.aim.lift = 0.25; return "Low-angle hero shot."; }
    case "high_angle": cam([camKey(t1, c.x, c.y, c.h + 1 + 1.8 * A, c.lens, ease)]); return "High angle looking down.";
    case "dutch": sh.cam.roll = r2((8 + 22 * A) * (sh.cam.roll < 0 ? -1 : 1)); return `Dutch angle ${Math.abs(sh.cam.roll)} degrees.`;
  }
  return "";
}

// Keeps the camera exactly where it is at t (a hold point), so moves can be chained: one move ends, the next starts.
export function holdCamera(sh, t) { const c = camAt(sh, t); setKey(sh.cam.keys, t, {}, () => camKey(t, c.x, c.y, c.h, c.lens)); }

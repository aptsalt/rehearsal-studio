// Takes up front: several genuinely different ways to shoot one blocked shot (camera setup x famous move x cut
// pattern, optionally a blocking variant), each baked to per-frame data that a renderer such as Blender can build
// without knowing any of the scene maths. Nothing here touches the file system or the DOM.
import {r2, clamp, aspectOf, deg, rad, LIMIT} from "./util.js";
import {charPos, charAt, held, camAt} from "./sampling.js";
import {joints, STICK_LINES} from "./figure.js";
import {makeView, optics, frameSubject, otsFramed, paintColour, propColour, roomOf, NEAR, SHOT_SIZES} from "./camera.js";
import {candidates, scoreSetup, shotSubject} from "./explore.js";
import {coverageSet, autoCuts, cutSegments, cameraList, withCamera, activeCameraAt, CAMERA_IDS} from "./cameras.js";
import {applyMove} from "./moves.js";
import {sanitizeProject} from "./project.js";

export const TAKES_SCHEMA = "rehearsal-takes/0.1";
export const AS_BLOCKED = "as blocked";
export const PREVIS_KIND = "previs";

const clone = o => JSON.parse(JSON.stringify(o));
const r3 = v => Math.round(v * 1000) / 1000;
const snap = t => Math.round(t * 20) / 20;
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const TOP = pose => pose === "lie" ? 0.3 : ["sit", "crouch", "kneel"].includes(pose) ? 1.25 : 1.72;
const travelOf = c => c.keys.reduce((s, k, i) => i ? s + Math.hypot(k.x - c.keys[i - 1].x, k.y - c.keys[i - 1].y) : 0, 0);
const SAMPLES = 12;
const timesOf = D => Array.from({length: SAMPLES + 1}, (_, k) => D * k / SAMPLES);

// The moves offered, in plain words. `multi` moves are calm enough to cut away from; `walk` moves need a walking actor.
const MOVES = [
  {id: "static", words: "camera holds still", does: "holds still", multi: true},
  {id: "push_in", words: "slow push in", does: "creeps closer as the moment builds", multi: true},
  {id: "arc_left", words: "circling around", does: "circles around the action", multi: true},
  {id: "crane_up", words: "rising up and away", does: "rises to end high above the floor"},
  {id: "pull_back_reveal", words: "pulling back and up", does: "backs away and rises to show more of the floor"},
  {id: "truck_right", words: "sliding sideways", does: "slides sideways past the action"},
  {id: "tracking", words: "travelling alongside", does: "travels beside the walk", walk: true},
  {id: "handheld_follow", words: "handheld, following behind", does: "follows behind with a live, shaky feel", walk: true},
  {id: "dolly_zoom", words: "background stretching (Vertigo effect)", does: "moves in while the lens widens, so the background seems to warp"}
];
const CUTS = {
  one: {words: "One camera, no cuts", does: "the shot plays as one unbroken take"},
  coverage: {words: "Three cameras, cutting to whoever matters", does: "the edit cuts to each person when it is their moment"},
  fast: {words: "Fast cutting between every camera", does: "the edit jumps to a new angle about every second for energy"},
  two: {words: "Two cameras, ending on a close-up", does: "the edit finishes on a close-up of the face"}
};
// Which cut pattern each slot asks for, so any count mixes long takes with multi-camera edits.
const CUT_ORDER = ["one", "coverage", "one", "fast", "one", "two"];

/* ---------- measuring what a camera really shows ---------- */

// Is the straight line from the lens to a point broken by a solid prop or by another actor's body?
function hidden(sh, cam, pt, who, t) {
  const dx = pt[0] - cam.x, dh = pt[1] - cam.h, dy = pt[2] - cam.y;
  for (const p of sh.props || []) {
    if (/door|window|arch|gate/i.test(p.label)) continue;       // an open frame: the camera sees through it
    const c = Math.cos(rad(p.rot)), s = Math.sin(rad(p.rot));
    const o = [(cam.x - p.x) * c + (cam.y - p.y) * s, cam.h - p.h / 2, -(cam.x - p.x) * s + (cam.y - p.y) * c];
    const d = [dx * c + dy * s, dh, -dx * s + dy * c], half = [p.w / 2, p.h / 2, p.d / 2];
    let u0 = 0.02, u1 = 0.97, hit = true;
    for (let k = 0; k < 3 && hit; k++) {
      if (Math.abs(d[k]) < 1e-9) { if (Math.abs(o[k]) > half[k]) hit = false; continue; }
      let a = (-half[k] - o[k]) / d[k], b = (half[k] - o[k]) / d[k]; if (a > b) [a, b] = [b, a];
      u0 = Math.max(u0, a); u1 = Math.min(u1, b); if (u0 > u1) hit = false;
    }
    if (hit) return true;
  }
  for (const o of sh.chars) {
    if (o.id === who.id) continue;                               // by id: the actor may come from a copy of the shot
    const q = charPos(o, t), L = dx * dx + dy * dy || 1, u = ((q.x - cam.x) * dx + (q.y - cam.y) * dy) / L;
    if (u < 0.05 || u > 0.95) continue;
    if (Math.hypot(cam.x + dx * u - q.x, cam.y + dy * u - q.y) < 0.2 && cam.h + dh * u < TOP(held(o.keys, t).pose)) return true;
  }
  return false;
}

// One actor through one camera at one moment: is the head in the picture and unobstructed, is it cut off at the
// top while the body is in, and how much height the frame shows at the actor's distance (the shot size).
function lookAt(view, V, t, ar, c) {
  const J = joints(charAt(view, c, t), t), pr = p => { const q = V.toCam(p); if (q[2] < NEAR) return null; const s = V.scr(q); return {u: s[0] / ar, v: s[1], z: q[2]}; };
  const inside = o => !!o && o.u >= 0 && o.u <= 1 && o.v >= 0 && o.v <= 1;
  const head = pr(J.head), neck = pr(J.neck), hip = pr(J.hip);
  return {
    // A head half off the side of the picture does not count as seen: its centre must be a little way in.
    seen: inside(head) && head.u >= 0.03 && head.u <= 0.97 && !hidden(view, V.c, J.head, c, t),
    cut: !!head && head.v < 0 && head.u >= 0 && head.u <= 1 && (inside(neck) || inside(hip)),
    visH: head ? 2 * head.z * Math.tan(V.o.vf / 2) : 99
  };
}
// How often each actor's head is really seen, and how often it is cut off, over the shot: through camera A alone,
// or (edit true) through whichever camera the cut is on. Fractions 0 to 1, keyed by actor id.
function measure(v, ar, edit) {
  const ts = timesOf(v.duration), per = new Map(v.chars.map(c => [c.id, {seen: 0, cut: 0}]));
  for (const t of ts) {
    const view = edit ? withCamera(v, activeCameraAt(v, t)) : v, V = makeView(view, t, ar, 1);
    for (const c of v.chars) { const L = lookAt(view, V, t, ar, c), m = per.get(c.id); if (L.seen) m.seen++; if (L.cut) m.cut++; }
  }
  for (const m of per.values()) { m.seen /= ts.length; m.cut /= ts.length; }
  return per;
}
const sizeKeyOf = visH => visH > 3.6 ? "wide" : visH > 2.1 ? "full" : visH > 1.25 ? "medium" : visH > 0.75 ? "mcu" : "close";
const sizeAt = (v, t, ar, c) => sizeKeyOf(lookAt(v, makeView(v, t, ar, 1), t, ar, c).visH);
const SIZE_SAYS = {wide: n => `shows the whole space with ${n} in it`, full: n => `shows ${n} head to toe`, medium: n => `holds ${n} from the waist up`, mcu: n => `holds ${n} from the chest up`, close: n => `goes in close on ${n}`};
const SIZE_AS = {wide: "small in the whole space", full: "head to toe", medium: "from the waist up", mcu: "from the chest up", close: "in close-up"};

// The label and the first half of the "why" for one camera, written from what it measurably shows. Returns null
// when the picture would not match what the setup is for (for example an over-the-shoulder with no shoulder in it).
function describe(m, ar, su, subj, other, tk) {
  if (!subj) return {label: "Your camera", says: "keeps the camera the way you blocked it", two: false, favoursOther: false, away: false};
  const A = measure(m, ar, false), on = su.on || subj, seenOn = A.get(on.id).seen, pal = on === subj ? other : subj, seenPal = pal ? A.get(pal.id).seen : 0;
  const inAt = (c, t) => lookAt(m, makeView(m, t, ar, 1), t, ar, c).seen;
  // "Both" means both for most of the shot and both at the moment that matters and at the end, not one of them drifting out.
  const both = !!pal && seenOn >= 0.6 && seenPal >= 0.6 && [tk, m.duration].every(t => inAt(on, t) && inAt(pal, t)), names = both ? `${subj.name} and ${other.name}` : on.name;
  const s0 = sizeAt(m, 0, ar, on), s1 = sizeAt(m, m.duration, ar, on), V = makeView(m, tk, ar, 1);
  const low = V.c.h < 0.9 && V.pitch > rad(4), high = V.pitch < -rad(20);
  // Filming the back of the person the take is for, at the moment that matters, is worth saying and is marked down.
  const st = charAt(m, on, tk), away = Math.abs(deg(Math.atan2(Math.sin(st.face - Math.atan2(V.c.y - st.y, V.c.x - st.x)), Math.cos(st.face - Math.atan2(V.c.y - st.y, V.c.x - st.x))))) > 115;
  const tags = {two: both, favoursOther: !!other && on === other && seenOn >= 0.6, away};
  let says = su.kind === "ots" ? `looks past ${su.lis.name}'s shoulder at ${on.name}, ${s0 === s1 ? SIZE_AS[s1] : `starting ${SIZE_AS[s0]} and ending ${SIZE_AS[s1]}`}`
    : s0 === s1 ? SIZE_SAYS[s1](names) : `starts with ${names} ${SIZE_AS[s0]} and ends ${SIZE_AS[s1]}`;
  if (low) says += ", looking up from near the floor"; else if (high) says += ", looking down from above";
  if (away) says += ", from behind";
  if (!both && on === other && A.get(subj.id).seen < 0.3 && (m.lines || []).some(l => l.who === subj.name)) says += `, while ${subj.name} speaks off screen`;
  if (su.current) return {label: "Your camera", says: `keeps your camera, which ${says}`, ...tags};
  if (seenOn < 0.5 || !inAt(on, tk) || !inAt(on, m.duration)) return null;       // whoever the take is for must be seen when it matters, and at the end
  if (su.kind === "ots" && !both) return null;
  if (su.kind === "two" && !both) return null;
  const size = s0 === s1 ? SHOT_SIZES[s1] : `${SHOT_SIZES[s0]} to ${SHOT_SIZES[s1].toLowerCase()}`, sized = low ? `Low angle ${size.toLowerCase()}` : high ? `High angle ${size.toLowerCase()}` : size;
  const label = su.kind === "ots" ? `Over ${su.lis.name}'s shoulder on ${on.name}` : `${sized} ${both ? "two-shot" : "on " + on.name}${su.tail || ""}`;
  return {label, says, ...tags};
}

// Where camera A starts and ends, to tell two takes that would look the same apart.
function signature(m, ar) {
  return [0, m.duration].map(t => { const V = makeView(m, t, ar, 1); return {x: V.c.x, y: V.c.y, h: V.c.h, lens: V.c.lens, fw: V.fw}; });
}
const nearView = (p, q) => Math.hypot(p.x - q.x, p.y - q.y, p.h - q.h) < 0.9 && p.fw[0] * q.fw[0] + p.fw[1] * q.fw[1] + p.fw[2] * q.fw[2] > Math.cos(rad(12)) && Math.abs(Math.log(p.lens / q.lens)) < 0.22;
const sameOpening = (a, b) => nearView(a.sig[0], b.sig[0]);
const alike = (a, b) => sameOpening(a, b) && nearView(a.sig[1], b.sig[1]);

/* ---------- setups, cuts and the pool of candidates ---------- */

// The moment the shot is about: the subject's first line, else the end. Setups are framed for it.
const keyTime = (sh, subj) => { const l = (sh.lines || []).find(l => l.who === subj.name); return l ? clamp(l.t, 0, sh.duration) : sh.duration; };
const fixed = (pos, lens) => ({ease: true, roll: 0, shake: 0, keys: [{t: 0, x: r2(clamp(pos.x, -LIMIT.x, LIMIT.x)), y: r2(clamp(pos.y, -LIMIT.y, LIMIT.y)), h: r2(pos.h), lens}]});
const follow = (c, lift) => ({mode: "char", charId: c.id, h: 1.3, lift, keys: [{t: 0, x: 0, y: 0}]});

// A camera square on to a group of floor points, far enough back that all of them fit across the frame.
function squareOn(sh, ar, pts, a, b, tk) {
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y), mx = (Math.min(...xs) + Math.max(...xs)) / 2, my = (Math.min(...ys) + Math.max(...ys)) / 2;
  let ax = b.x - a.x, ay = b.y - a.y; const n = Math.hypot(ax, ay);
  if (n < 0.3) { ax = 1; ay = 0; } else { ax /= n; ay /= n; }
  let nx = -ay, ny = ax; const c0 = camAt(sh, tk);
  if (nx * (c0.x - mx) + ny * (c0.y - my) < 0) { nx = -nx; ny = -ny; }                 // the creator's side of the line
  let last = null;
  for (const lens of [35, 24, 18]) {
    // Far enough that every point fits across the frame with a margin, allowing for points that stand nearer the lens.
    const o = optics(lens, ar, 1), th = Math.tan(o.hf / 2) * 0.82;
    const dist = Math.max(2.4 / (2 * Math.tan(o.vf / 2)), ...pts.map(p => Math.abs((p.x - mx) * ax + (p.y - my) * ay) / th + ((p.x - mx) * nx + (p.y - my) * ny)));
    last = {cam: fixed({x: mx + nx * dist, y: my + ny * dist, h: 1.35}, lens), aim: {mode: "point", charId: null, h: 1.0, lift: 0, keys: [{t: 0, x: r2(mx), y: r2(my)}]}};
    // The stage has edges, so the camera may not get as far back as it wants: check that everyone really fits.
    const V = makeView({...sh, ...last}, 0, ar, 1), fits = pts.every(p => { const q = V.toCam([p.x, 1.2, p.y]); if (q[2] < NEAR) return false; const u = V.scr(q)[0] / ar; return u > 0.07 && u < 0.93; });
    if (fits && dist <= 6.5) return last;
  }
  return last;
}

// The camera setups to start from: sizes and angles on the subject, checked over-the-shoulders both ways, two-shots,
// the listener, and the camera as the creator left it. `on` is who the setup is for.
function setupsFor(sh, ar, subj, other, tk) {
  const out = [], ts = timesOf(sh.duration);
  if (subj) {
    for (const c of candidates(sh, ar, tk)) {
      if (c.cam.keys.length !== 1 || /shoulder/.test(c.label)) continue;
      out.push({id: c.label, kind: "single", on: subj, cam: c.cam, aim: c.aim, tail: /other side/.test(c.label) ? ", from the other side" : ""});
    }
  }
  if (subj && other) {
    const c0 = camAt(sh, tk), a = charPos(subj, tk), b = charPos(other, tk);
    for (const [spk, lis, id] of [[subj, other, "ots"], [other, subj, "ots reverse"]]) {
      const f = otsFramed(sh, tk, ar, spk.id, lis.id, c0, ts);
      if (f) out.push({id, kind: "ots", on: spk, lis, cam: fixed(f, f.lens), aim: follow(spk, f.lift)});
    }
    const path = ts.flatMap(t => [charPos(subj, t), charPos(other, t)]);
    const master = squareOn(sh, ar, path, a, b, tk), tight = squareOn(sh, ar, [a, b], a, b, tk);
    out.push({id: "master", kind: "two", on: subj, ...master});
    if (!nearView({...master.cam.keys[0], fw: [0, 0, 1]}, {...tight.cam.keys[0], fw: [0, 0, 1]})) out.push({id: "two-shot", kind: "two", on: subj, ...tight});
    const s2 = clone(sh); s2.cam.keys.forEach(k => { k.lens = 65; });
    const f = frameSubject(s2, tk, "mcu", ar, other.id);
    if (f) out.push({id: "listener", kind: "single", on: other, cam: fixed(f.cam, f.cam.lens), aim: follow(other, f.lift)});
  }
  out.push({id: "current", current: true, kind: "single", on: subj, cam: clone(sh.cam), aim: clone(sh.aim)});
  return out;
}

// Adds the extra cameras and the cuts for a pattern. Returns false when the shot cannot carry it.
function addCuts(v, pattern, ar, subj, tk) {
  v.cameras = []; v.cuts = [];
  if (pattern === "one") return true;
  if (!multiCuts(v, pattern, ar, subj, tk)) return false;
  // A camera on one person should see their face. Close-ups are placed on the master's side, which can be behind
  // them: such a camera steps round to the front, staying on the same side of the line between the actors.
  for (const c of v.cameras) {
    const who = c.aim.mode === "char" && v.chars.find(a => a.id === c.aim.charId);
    if (!who || c.cam.keys.length !== 1 || /^Over /.test(c.name)) continue;
    const st = charAt(v, who, v.duration), k = c.cam.keys[0], ox = k.x - st.x, oy = k.y - st.y, fx = Math.cos(st.face), fy = Math.sin(st.face), along = ox * fx + oy * fy;
    if (along < -0.25 * Math.hypot(ox, oy)) { k.x = r2(clamp(st.x + ox - 2 * along * fx, -LIMIT.x, LIMIT.x)); k.y = r2(clamp(st.y + oy - 2 * along * fy, -LIMIT.y, LIMIT.y)); }
  }
  // A second camera standing where camera A already is adds nothing: it goes, and its cuts with it.
  const sigA = signature(v, ar), beside = (p, q) => Math.hypot(p.x - q.x, p.y - q.y, p.h - q.h) < 1.6 && p.fw[0] * q.fw[0] + p.fw[1] * q.fw[1] + p.fw[2] * q.fw[2] > Math.cos(rad(20));
  const twin = c => { const s = signature(withCamera(v, c.id), ar); return beside(s[0], sigA[0]) && beside(s[1], sigA[1]); };
  const twins = v.cameras.filter(twin).map(c => c.id);
  if (twins.length) {
    v.cameras = v.cameras.filter(c => !twins.includes(c.id)); v.cuts = v.cuts.filter(k => !twins.includes(k.camera));
    v.cameras.forEach((c, i) => { const id = CAMERA_IDS[i + 1]; v.cuts.forEach(k => { if (k.camera === c.id) k.camera = id + "!"; }); c.id = id; });
    v.cuts.forEach(k => { k.camera = k.camera.replace("!", ""); });
    if (!v.cameras.length) return false;
  }
  // Every camera earns its place: one the edit never reaches takes over the second half of the longest held angle,
  // and is dropped when no angle is held long enough to share. Unused cameras would only cost render time.
  for (const c of [...v.cameras]) {
    if (v.cuts.some(k => k.camera === c.id)) continue;
    const longest = cutSegments(v).sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0))[0];
    if (longest && longest.t1 - longest.t0 >= 2) { v.cuts.push({t: snap((longest.t0 + longest.t1) / 2), camera: c.id}); v.cuts.sort((a, b) => a.t - b.t); }
    else v.cameras = v.cameras.filter(o => o !== c);
  }
  // The take is described by camera A, so the edit must really use it, and must really cut.
  const segs = cutSegments(v);
  return v.cameras.length > 0 && segs.length >= 2 && segs.some(g => g.camera === "A");
}
// Each pattern brings its own cameras, so two multi-camera takes on a wall are not the same B and C again:
// "coverage" is the pair of over-the-shoulders, "two" is one close-up, "fast" is close-ups plus a low and a high angle.
function multiCuts(v, pattern, ar, subj, tk) {
  const cams = coverageSet(v, ar), D = v.duration;
  if (!cams.length || !subj) return false;
  const letter = list => list.filter(Boolean).slice(0, CAMERA_IDS.length - 1).map((c, i) => ({...clone(c), id: CAMERA_IDS[i + 1]}));
  const close = cams.find(c => c.name === "Close on " + subj.name) || cams.find(c => /^Close/.test(c.name));
  if (pattern === "coverage") {
    v.cameras = letter(cams.slice(0, 2));
    v.cuts = autoCuts(v);
    // Open on camera A for at least a second, even when the first line comes at once.
    if (v.cuts.length && v.cuts[0].t < 1 && D >= 3) { v.cuts[0].t = 1; v.cuts = v.cuts.filter((k, i) => !i || k.t - v.cuts[0].t >= 1); }
    if (!v.cuts.length) v.cuts = v.cameras.map((c, i) => ({t: snap(D * (i ? 0.7 : 0.4)), camera: c.id}));
    return v.cuts.length > 0;
  }
  if (pattern === "fast") {
    const extra = candidates(v, ar, tk), cam = (re, name) => { const c = extra.find(c => re.test(c.label)); return c && {id: "B", name, cam: c.cam, aim: c.aim}; };
    const rest = cams.filter(c => c !== close && !/^Over /.test(c.name));
    v.cameras = letter([...rest.slice(0, 1), cam(/^Low angle/, "Low on " + subj.name), cam(/^High angle/, "High and wide"), close, ...rest.slice(1)]);
    const ids = ["A", ...v.cameras.map(c => c.id)], step = clamp(D / 7, 0.8, 1.5);
    for (let k = 1; k * step < D - 0.5; k++) v.cuts.push({t: snap(k * step), camera: ids[k % ids.length]});
    return v.cuts.length >= 3;
  }
  if (!close) return false;
  v.cameras = letter([close]);
  v.cuts = [{t: snap(D * 0.6), camera: "B"}];
  return true;
}

// How well the edit shows whoever matters at each moment (the current speaker, else the subject): 0 to 1.
function editScore(v, ar, subj) {
  const ts = timesOf(v.duration); let hit = 0;
  for (const t of ts) {
    const view = withCamera(v, activeCameraAt(v, t));
    const line = [...(v.lines || [])].reverse().find(l => l.t <= t && t - l.t < 2.5);
    const who = (line && v.chars.find(c => c.name === line.who)) || subj;
    if (lookAt(view, makeView(view, t, ar, 1), t, ar, who).seen) hit++;
  }
  return hit / ts.length;
}

// A camera that ends up looking down on the top of people's heads (steeper than 40 degrees) has lost their faces.
function steep(sh, ar) {
  for (let k = 0; k <= 4; k++) if (makeView(sh, sh.duration * k / 4, ar, 1).pitch < -rad(40)) return true;
  return false;
}

// Every sensible combination for one blocking of the shot, scored, best first.
function pool(P, i, base, blocking) {
  const ar = aspectOf(P), prev = P.shots[i - 1], next = P.shots[i + 1], subj = shotSubject(base), D = base.duration, out = [];
  const other = subj ? base.chars.find(c => c !== subj) || null : null, tk = subj ? keyTime(base, subj) : D;
  for (const su of setupsFor(base, ar, subj, other, tk)) {
    const moves = su.current ? [{id: "asblocked", words: "", does: "moves the way you set it", multi: true}] : MOVES;
    for (const mv of moves) {
      if (mv.walk && !(su.on && travelOf(su.on) > 1.5)) continue;
      const m = clone(base); m.cam = clone(su.cam); m.aim = clone(su.aim); m.camName = "";
      if (!su.current) {
        // A move is planned around where people are at the key moment, not where they happen to stand at 0 s, so a
        // push-in ends on the face and an arc circles the place the scene plays. Moves that follow a walk use the walk.
        const plan = mv.walk ? m : clone(m);
        if (!mv.walk) plan.chars.forEach(c => { const p = charPos(c, tk), k = held(c.keys, tk); c.keys = [{t: 0, x: p.x, y: p.y, pose: k.pose, look: k.look}]; });
        const other2 = mv.id === "arc_left" ? clone(plan) : null;
        try { applyMove(plan, mv.id, {t0: 0, t1: D, actorId: su.on && su.on.id}); if (other2) applyMove(other2, "arc_right", {t0: 0, t1: D, actorId: su.on && su.on.id}); } catch (e) { continue; }
        m.cam = plan.cam; m.aim = plan.aim;
        if (other2) {                                             // circle whichever way ends on the face rather than the back
          const alt = clone(m); alt.cam = other2.cam; alt.aim = other2.aim;
          const d1 = describe(m, ar, su, subj, other, tk), d2 = describe(alt, ar, su, subj, other, tk);
          if (d2 && (!d1 || d1.away && !d2.away)) { m.cam = alt.cam; m.aim = alt.aim; }
        }
      }
      const d = describe(m, ar, su, subj, other, tk);
      if (!d) continue;
      m.camName = su.current ? base.camName || "" : d.label.slice(0, 40);
      const label0 = d.label + (mv.words ? ", " + mv.words : ""), sig = signature(m, ar);
      const master = (subj ? scoreSetup(base, {label: label0, cam: m.cam, aim: m.aim}, ar, prev, next).score / 100 : 0.5) * (steep(m, ar) ? 0.7 : 1) * (d.away ? 0.75 : 1);
      for (const pattern of Object.keys(CUTS)) {
        if (pattern !== "one" && (!mv.multi || /^Close/.test(d.label) && pattern === "two")) continue;
        const v = clone(m);
        if (!addCuts(v, pattern, ar, subj, tk)) continue;
        // The head of whoever the take is for must stay in the picture: a take that crops it for a third of the shot is not offered.
        const cut = su.on ? measure(v, ar, pattern !== "one").get(su.on.id).cut : 0;
        if (cut > 0.34) continue;
        const score = (pattern === "one" ? master : 0.5 * master + 0.5 * editScore(v, ar, subj)) * (cut > 0.1 ? 0.8 : 1);
        const n = v.cameras.length + 1;
        const cutWords = pattern === "one" ? "" : pattern === "coverage" ? `, ${n} cameras` : pattern === "fast" ? ", fast cutting" : ", ends on a close-up";
        out.push({
          setup: su.id, move: mv.id, pattern, score: r2(clamp(score, 0, 1)), shot: v, sig, two: d.two, favoursOther: d.favoursOther,
          extras: v.cameras.map(c => c.name).sort().join("|"),
          label: label0 + cutWords,
          why: su.current ? `${cap(d.says)}, and ${CUTS[pattern].does}.` : `${cap(d.says)}; the camera ${mv.does} and ${CUTS[pattern].does}.`,
          parts: {setup: d.label, move: mv.words ? cap(mv.words) : "As you set it", cuts: pattern === "coverage" ? CUTS.coverage.words.replace("Three", ["One", "Two", "Three"][n - 1] || "Three") : CUTS[pattern].words, blocking}
        });
      }
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

// The diverse best n. Nothing is picked that starts and ends on the same picture as a take already chosen, or
// carries the same label. Beyond that each pick wants a new opening frame, a setup and a move nobody has used and
// the cut pattern its slot asks for, giving those wishes up one at a time. With two actors, one take must hold them
// both and one must favour the second actor, so the wall is never six views of the same person.
function pickDiverse(all, n) {
  const picked = [], used = k => new Set(picked.map(p => p[k])), floor = all.length ? Math.max(0.3, all[0].score * 0.5) : 0;
  // ...and a multi-camera take does not bring the same extra cameras as one already on the wall.
  const fresh = c => !picked.some(p => alike(c, p) || p.label === c.label || (c.extras && p.extras === c.extras));
  for (let slot = 0; picked.length < n; slot++) {
    const want = CUT_ORDER[slot % CUT_ORDER.length], S = used("setup"), M = used("move");
    let free = all.filter(c => fresh(c) && c.score >= floor);
    if (!free.length) free = all.filter(fresh);
    if (!free.length) free = all.filter(c => !picked.some(p => p.setup === c.setup && p.move === c.move && p.pattern === c.pattern));
    if (!free.length) break;
    const open = c => !picked.some(p => sameOpening(c, p));
    const base = [
      c => c.pattern === want && !S.has(c.setup) && !M.has(c.move), c => c.pattern === want && !S.has(c.setup), c => c.pattern === want && !M.has(c.move),
      c => !S.has(c.setup) && !M.has(c.move), c => !S.has(c.setup), c => !M.has(c.move), () => true
    ];
    for (const ok of [...base.map(f => c => open(c) && f(c)), ...base]) { const c = free.find(ok); if (c) { picked.push(c); break; } }
  }
  if (picked.length >= 3) {
    const needs = [c => c.two, c => c.favoursOther];
    for (const need of needs) {
      if (picked.some(need)) continue;
      const c = all.find(c => need(c) && fresh(c)) || all.find(c => need(c) && !picked.includes(c));
      if (!c) continue;
      // It takes the place of the weakest take that is not itself the only one meeting a need.
      const out = [...picked].reverse().find(p => p !== picked[0] && !needs.some(f => f(p) && picked.filter(f).length === 1));
      if (out) picked[picked.indexOf(out)] = c;
    }
  }
  return picked;
}

// Simple blocking variants, each a full shot plus the words that say what changed.
function mirrored(sh) {
  const v = clone(sh), flip = ks => ks.forEach(k => { k.x = -k.x; });
  v.chars.forEach(c => flip(c.keys)); v.props.forEach(p => { p.x = -p.x; p.rot = -p.rot; });
  flip(v.cam.keys); flip(v.aim.keys); v.cam.roll = -(v.cam.roll || 0);
  return {shot: v, words: "mirrored left to right"};
}
function closer(sh) {
  if (sh.chars.length < 2) return null;
  const v = clone(sh), D = v.duration, [a, b] = v.chars, pa = charPos(a, D), pb = charPos(b, D), d = Math.hypot(pb.x - pa.x, pb.y - pa.y);
  if (d < 1.3) return null;
  const gap = d - Math.max(0.9, d * 0.5), ux = (pb.x - pa.x) / d, uy = (pb.y - pa.y) / d;
  const movers = [a, b].filter(c => travelOf(c) > 0.3), who = movers.length ? movers : [a, b];
  // Nobody ends up standing in the furniture: each step forward stops short of any prop, with room for a body.
  const blocked = (x, y) => v.props.some(p => {
    const c = Math.cos(rad(p.rot)), sn = Math.sin(rad(p.rot)), dx = x - p.x, dy = y - p.y;
    return Math.abs(dx * c + dy * sn) < p.w / 2 + 0.3 && Math.abs(-dx * sn + dy * c) < p.d / 2 + 0.3;
  });
  const reach = (c, want) => {
    const last = c.keys[c.keys.length - 1], dir = c === a ? 1 : -1; let s = 0;
    if (blocked(last.x, last.y)) return want;                 // already placed against a prop by the creator: leave that choice alone
    while (s + 0.05 <= want && !blocked(last.x + ux * dir * (s + 0.05), last.y + uy * dir * (s + 0.05))) s += 0.05;
    return s;
  };
  const steps = who.map(c => reach(c, gap / who.length));
  if (steps.reduce((x, y) => x + y, 0) < 0.4) return null;    // something is between them: no closer staging to offer
  for (const c of who) {
    const s = (c === a ? 1 : -1) * steps[who.indexOf(c)], last = c.keys[c.keys.length - 1];
    if (c.keys.length > 1) { last.x = r2(last.x + ux * s); last.y = r2(last.y + uy * s); }
    else c.keys.push({t: D, x: r2(last.x + ux * s), y: r2(last.y + uy * s), pose: last.pose, look: last.look, e: "inout"});
  }
  return {shot: v, words: `${a.name} and ${b.name} end closer together`};
}

const cleanShot = sh => { const s = sanitizeProject({shots: [{...sh, takes: []}]}).shots[0]; return s; };
const takeId = n => "T" + String(n).padStart(2, "0");

// N different takes of shot `shotIndex`, best first, each with its baked frames.
// opts: {count, fps, width, blocking, firstId}. With blocking, the staging variants come on top of the N camera takes.
// firstId is the number of the first take (default 1), so a later exploration never reuses an earlier take's id.
export function exploreTakes(P, shotIndex, opts) {
  const o = opts || {}, sh = P.shots[shotIndex];
  if (!sh) throw new Error(`There is no shot ${shotIndex + 1} in this scene. It has ${P.shots.length}.`);
  const count = Math.round(clamp(+o.count || 6, 1, 12)), fps = Math.round(clamp(+o.fps || 12, 1, 60)), ar = aspectOf(P);
  const width = 2 * Math.round(clamp(+o.width || 640, 160, 3840) / 2), height = 2 * Math.round(width / ar / 2);
  const first = Math.max(1, Math.round(+o.firstId || 1));
  const variants = o.blocking ? [mirrored(sh), closer(sh)].filter(Boolean) : [];
  const chosen = pickDiverse(pool(P, shotIndex, sh, AS_BLOCKED), count), extras = [];
  // A blocking variant is shot the same way as one of the best camera takes, so the only thing to compare is the staging.
  variants.forEach((va, j) => {
    const all = pool(P, shotIndex, va.shot, va.words), like = chosen[j % Math.max(1, chosen.length)];
    const twin = like && all.find(c => c.setup === like.setup && c.move === like.move && c.pattern === like.pattern), c = twin || all[0];
    if (c) extras.push({...c, label: `${c.label}, ${va.words}`, words: va.words, like: twin ? like : null});
  });
  chosen.sort((a, b) => b.score - a.score);
  chosen.push(...extras.sort((a, b) => b.score - a.score));     // camera takes best first, then the staging variants
  const idOf = c => takeId(first + chosen.indexOf(c));
  for (const c of chosen) if (c.words) c.why = c.like ? `Changes the staging (${c.words}) and films it like ${idOf(c.like)}, so you can compare the two.` : `Changes the staging (${c.words}) to see if it reads better.`;
  return {
    schema: TAKES_SCHEMA, shotId: sh.id, shotName: sh.name, aspect: P.aspect || "16:9", fps, width, height, duration: sh.duration, lastTake: first + chosen.length - 1,
    takes: chosen.map(c => {
      const shot = cleanShot(c.shot);
      return {
        id: idOf(c), label: c.label, why: c.why, score: c.score, parts: c.parts,
        shot, baked: bakeShot(P, shot, fps),
        media: {cameras: Object.fromEntries(cameraList(shot).map(cm => [cm.id, null])), cut: null, sheet: null, blend: null}, review: {verdict: null, note: "", by: ""}, picked: false
      };
    })
  };
}

// Per-frame data for a renderer: joints for every actor, and for every camera its position and the point it looks at.
// Frame i is t = i / fps. Scene coordinates; joints are [x, h, y]. `facing` is degrees on the floor plan (0 = +x, 90 = +y).
export function bakeShot(P, sh, fps) {
  fps = fps || 12;
  const D = sh.duration, frames = Math.round(D * fps) + 1, ar = aspectOf(P), ts = Array.from({length: frames}, (_, i) => Math.min(D, i / fps));
  return {
    frames,
    props: (sh.props || []).map(p => ({label: p.label, x: p.x, y: p.y, w: p.w, d: p.d, h: p.h, rot: p.rot, paint: propColour(p.label)})),
    room: roomOf(P, sh),                                    // for a layout only: the clip and the painter's frame show its walls; the previs has none
    actors: sh.chars.map((c, i) => ({
      id: c.id, name: c.name, color: c.color, paint: paintColour(i).hex,   // paint: the marker colour of the painter's frame
      frames: ts.map(t => {
        const st = charAt(sh, c, t), J = joints(st, t), out = {};
        for (const k in J) out[k] = J[k].map(r3);
        return {x: r3(st.x), y: r3(st.y), facing: r2(deg(st.face)), pose: st.pose, joints: out};
      })
    })),
    limbs: STICK_LINES.map(l => [...l]),
    cameras: cameraList(sh).map(cm => {
      const view = withCamera(sh, cm.id);
      return {
        id: cm.id, name: cm.name,
        frames: ts.map(t => {
          // The same view the app draws (shake and the straight-down guard included); the target is a point along its forward axis.
          const V = makeView(view, t, ar, 1), d = Math.max(V.dist, 1);
          return {x: r3(V.c.x), y: r3(V.c.y), h: r3(V.c.h), tx: r3(V.c.x + V.fw[0] * d), ty: r3(V.c.y + V.fw[2] * d), th: r3(V.c.h + V.fw[1] * d), roll: r2(view.cam.roll || 0), lens: r2(V.c.lens)};
        })
      };
    }),
    cuts: cutSegments(sh).map(s => ({t: r2(s.t0), camera: s.camera}))
  };
}

const findTake = (file, takeId) => {
  const k = file && Array.isArray(file.takes) ? file.takes.find(k => k.id === takeId) : null;
  if (!k) throw new Error(`There is no take ${takeId}. The takes are ${file && Array.isArray(file.takes) && file.takes.length ? file.takes.map(k => k.id).join(", ") : "not generated yet"}.`);
  return k;
};

// Records an agent's or a person's verdict on a take. verdict is "keep", "drop" or null to clear it.
export function reviewTake(file, takeId, verdict, note, by) {
  if (![null, "keep", "drop"].includes(verdict ?? null)) throw new Error('The verdict must be "keep", "drop" or null.');
  const k = findTake(file, takeId);
  k.review = {verdict: verdict ?? null, note: String(note || "").slice(0, 600), by: String(by || "").slice(0, 60)};
  return k;
}

// Marks one take as the creator's pick; the others are unpicked.
export function markPicked(file, takeId) {
  const k = findTake(file, takeId);
  file.takes.forEach(o => { o.picked = o === k; });
  return k;
}

// Where a shot's takes live, relative to the scene file. Shot ids with other characters cannot have takes.
export function takesFolder(shotId) {
  if (!/^[\w-]+$/.test(String(shotId))) throw new Error(`Shot id "${shotId}" cannot be used as a folder name. Use letters, numbers, - and _ only.`);
  return "media/takes/" + shotId;
}
// A take id is also its folder name, so it may only be letters, numbers, - and _.
export const takeIdOk = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(id);
// A media path inside a take folder: "<take id>/<file>", no "..".
export const mediaPathOk = p => typeof p === "string" && /^[A-Za-z0-9_-]{1,40}\/[\w.-]{1,80}$/.test(p) && !p.includes("..");
// A takes file can come from someone else (a shared scene folder). Every reader gets it through this: takes whose
// camera ids are not A-E are dropped (Blender uses them in output paths), media paths that leave the take folder become
// null, unknown camera keys go, and free text becomes one capped line. Returns the cleaned file, or the input when it is not a file.
export function safeTakes(file) {
  if (!file || typeof file !== "object" || !Array.isArray(file.takes)) return file;
  const cam = id => CAMERA_IDS.includes(id);
  const line = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").slice(0, n);     // one line of text, whatever is in the file
  const camsOk = k => !k.baked || ((k.baked.cameras || []).every(c => c && cam(c.id)) && (k.baked.cuts || []).every(c => c && cam(c.camera)));
  const takes = file.takes.filter(k => k && typeof k === "object" && takeIdOk(k.id) && camsOk(k)).map(k => {
    const m = k.media && typeof k.media === "object" ? k.media : {}, p = v => mediaPathOk(v) ? v : null;
    const cameras = Object.fromEntries(Object.entries(m.cameras && typeof m.cameras === "object" ? m.cameras : {}).filter(([id]) => cam(id)).map(([id, v]) => [id, p(v)]));
    return {...k, label: line(k.label, 200), why: line(k.why, 600), media: k.media ? {...m, cameras, cut: p(m.cut), sheet: p(m.sheet), blend: p(m.blend)} : k.media};
  });
  return {...file, takes};
}
const isPrevis = (sh, k) => k.kind === PREVIS_KIND || String(k.url || "").startsWith(takesFolder(sh.id) + "/");

// Writes a picked take back into the scene: its camera, extra cameras and cuts, its blocking when that differs, and
// the rendered cut as the one previs clip on the shot (kind "previs": it is the take in use, shown for reference, and
// never goes into the final cut; the previs of an earlier pick is replaced). Mutates P and returns the shot.
// before: the takes file's snapshot (rememberBefore). A take shot as blocked, picked after a staging variant, puts the
// shot's own blocking back from it, so the scene, the take wall and the layout all describe the same staging.
export function applyTake(P, shotIndex, take, before) {
  const sh = P.shots[shotIndex];
  if (!sh) throw new Error(`There is no shot ${shotIndex + 1} in this scene.`);
  if (!take || !take.shot || !take.shot.cam || !take.shot.aim) throw new Error("That take has no shot data to apply. Generate the takes again.");
  const cut = take.media && take.media.cut;
  if (cut && (!takeIdOk(String(take.id)) || !/^[\w-]+\/[\w.-]+$/.test(cut) || cut.includes(".."))) throw new Error(`Take ${take.id} has a media path that cannot be used ("${cut}"). Explore the takes again.`);
  const src = clone(take.shot);
  sh.cam = src.cam; sh.aim = src.aim; sh.camName = src.camName || ""; sh.cameras = src.cameras || []; sh.cuts = src.cuts || [];
  if (take.parts && take.parts.blocking && take.parts.blocking !== AS_BLOCKED) { sh.chars = src.chars; if (Array.isArray(src.props)) sh.props = src.props; }
  else if (before && Array.isArray(before.chars)) { sh.chars = clone(before.chars); sh.props = clone(before.props || []); }
  showPrevis(sh, take);
  return sh;
}
// Makes this take's rendered cut the one previs clip on the shot, or leaves none when there is no take in use.
function showPrevis(sh, take) {
  const cut = take && take.media && take.media.cut;
  sh.takes = (sh.takes || []).filter(k => !isPrevis(sh, k));
  if (cut) sh.takes.push({url: `${takesFolder(sh.id)}/${cut}`, kind: PREVIS_KIND, note: `Previs take ${take.id}: ${take.label}`.slice(0, 200), target: "", pick: false, camera: "A"});
}

const same = (x, y) => JSON.stringify(x) === JSON.stringify(y), staged = k => !!(k && k.parts && k.parts.blocking && k.parts.blocking !== AS_BLOCKED);
const inUse = file => (file.takes || []).find(k => k.picked && k.shot && k.shot.cam && k.shot.aim);
const camerasOf = sh => clone({cam: sh.cam, aim: sh.aim, camName: sh.camName || "", cameras: sh.cameras || [], cuts: sh.cuts || []});
const blockingOf = sh => clone({chars: sh.chars, props: sh.props || []});
// Before a take is applied, keeps the shot's own camera, cameras and cuts (and its blocking, when the take changes
// that) in the takes file, so "Use this take" can be undone. Trying a second take straight after a first keeps the
// first snapshot: the creator's own work, not the take they were only trying. The cameras and the blocking are judged
// apart, so an edit to one never throws away the other. Returns what is about to be replaced.
export function rememberBefore(file, sh, take) {
  const cur = inUse(file) || (file.before && file.before.pick), was = cur && cleanShot(cur.shot);   // as the scene file holds it
  const old = file.before, own = !!(old && old.chars);
  const untouched = !!old && !!was && ["cam", "aim", "cameras", "cuts"].every(k => same(sh[k], was[k]));
  // The snapshot's blocking still stands only while the shot holds what the last pick put there: the variant's staging,
  // or the shot's own blocking put back. An actor or prop moved since then is the creator's work, and becomes "own".
  const put = !own || !was ? null : staged(cur) ? {chars: was.chars, props: Array.isArray(cur.shot.props) ? was.props : sh.props} : old;
  const keep = !!put && same(sh.chars, put.chars) && same(sh.props || [], put.props || []);
  if (!untouched) file.before = camerasOf(sh);
  delete file.before.pick;
  if (keep) { file.before.chars = old.chars; file.before.props = old.props; } else { delete file.before.chars; delete file.before.props; }
  if (staged(take) && !file.before.chars) Object.assign(file.before, blockingOf(sh));
  delete file.redo;
  return {cameras: file.before.cameras.length, cuts: file.before.cuts.length, blocking: !!file.before.chars};
}

// Puts the shot back the way it was before the first take was applied, and unpicks every take. The cameras always go
// back. The blocking goes back only while it is what the pick put there: an actor or prop changed since then stays.
// What this replaces is kept as file.redo, so redoTake can bring it back.
export function undoTake(P, shotIndex, file) {
  const sh = P.shots[shotIndex];
  if (!sh) throw new Error(`There is no shot ${shotIndex + 1} in this scene.`);
  if (!file || !file.before || !file.before.cam || !file.before.aim) throw new Error("There is nothing to undo. No take has been applied to this shot since its takes were made.");
  const b = clone(file.before), cur = inUse(file) || file.before.pick, put = staged(cur) ? cleanShot(cur.shot) : b;       // put: the blocking the pick left in the shot
  const back = Array.isArray(b.chars) && (!cur || same(sh.chars, put.chars) && (staged(cur) && !Array.isArray(cur.shot.props) || same(sh.props || [], put.props || [])));
  file.redo = {...camerasOf(sh), ...(back ? blockingOf(sh) : {}), take: (cur && cur.id) || null};
  putBack(sh, back ? b : {...b, chars: null});
  showPrevis(sh, null);
  (file.takes || []).forEach(k => { k.picked = false; });
  delete file.before;
  return sh;
}
function putBack(sh, b) {
  sh.cam = b.cam; sh.aim = b.aim; sh.camName = b.camName || ""; sh.cameras = b.cameras || []; sh.cuts = b.cuts || [];
  if (Array.isArray(b.chars)) { sh.chars = b.chars; sh.props = b.props || []; }
}
// Takes the last undo back: the cameras (and blocking) it replaced return, and the take is in use again. The shot as it
// is now becomes the snapshot, so nothing is lost this way round either.
export function redoTake(P, shotIndex, file) {
  const sh = P.shots[shotIndex];
  if (!sh) throw new Error(`There is no shot ${shotIndex + 1} in this scene.`);
  if (!file || !file.redo || !file.redo.cam || !file.redo.aim) throw new Error("There is no undo to take back on this shot.");
  const r = clone(file.redo), take = (file.takes || []).find(k => k.id === r.take);
  file.before = {...camerasOf(sh), ...(Array.isArray(r.chars) ? blockingOf(sh) : {})};
  putBack(sh, r); showPrevis(sh, take);
  (file.takes || []).forEach(k => { k.picked = k === take; });
  delete file.redo;
  return sh;
}

// Exploring again never loses what the creator chose. Takes that are in use (picked, or attached to the shot) or
// marked "keep" are carried into the new file, in front of the fresh takes. One made at another size, frame rate or
// length (the shot was changed since) says so in `made`, which stands in for the file's own values for that take.
// The snapshot of the creator's own camera is carried too. Returns {file, remove}: the merged file, and the ids of old
// takes whose folders can go. A take attached to the scene is never in `remove`, so the clip the scene points at stays.
const FORMAT = ["fps", "width", "height", "duration", "aspect"];
const numberOf = id => { const m = /^T(\d+)$/.exec(String(id)); return m ? +m[1] : 0; };
const attachedIds = sh => (sh && sh.takes || []).map(k => { const m = new RegExp(`^${takesFolder(sh.id)}/([\\w-]+)/`).exec(String(k.url || "")); return m && m[1]; }).filter(Boolean);
// The number the next exploration starts from: one past every take this shot has ever had.
export function nextTakeNumber(prev, sh) {
  const seen = [...((prev && prev.takes) || []).map(k => k.id), ...attachedIds(sh)].map(numberOf);
  return Math.max(0, +(prev && prev.lastTake) || 0, ...seen) + 1;
}
export function mergeTakes(prev, fresh, sh) {
  const old = (prev && Array.isArray(prev.takes) ? prev.takes : []).filter(k => k && takeIdOk(String(k.id))), attached = new Set(attachedIds(sh));
  const wanted = k => k.picked || attached.has(k.id) || (k.review && k.review.verdict === "keep");
  const carried = old.filter(k => wanted(k) && !fresh.takes.some(n => n.id === k.id)).map(k => {
    const {made, ...take} = k, was = Object.fromEntries(FORMAT.map(f => [f, (made && made[f]) ?? prev[f]]));
    return FORMAT.every(f => was[f] === fresh[f]) ? take : {...take, made: was};
  });
  const file = {...fresh, takes: [...carried, ...fresh.takes], lastTake: Math.max(+fresh.lastTake || 0, +(prev && prev.lastTake) || 0, ...old.map(k => numberOf(k.id)))};
  if (prev && prev.redo) file.redo = prev.redo;
  // The undo snapshot always survives. When the take in use cannot be carried, what it put in the shot is kept with it.
  if (prev && prev.before) {
    const cur = old.find(k => k.picked);
    file.before = cur && cur.shot && cur.shot.cam && cur.shot.aim && !carried.some(k => k.id === cur.id) ? {...prev.before, pick: {parts: cur.parts, shot: cur.shot}} : prev.before;
  }
  const stays = new Set([...file.takes.map(k => k.id), ...attached]);
  return {file, remove: old.map(k => k.id).filter(id => !stays.has(id))};
}

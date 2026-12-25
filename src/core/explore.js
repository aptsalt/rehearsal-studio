// Explore and rank: try several camera setups for a shot on the stick figures, score each against what the shot
// needs, and explain the score in plain words. Nothing is applied here: the director picks, and can still edit.
import {r2, clamp, LIMIT, deg, wrap} from "./util.js";
import {camAt, charPos, held} from "./sampling.js";
import {frameSubject, onScreen, subjectOf, otsFramed, SHOT_SIZES} from "./camera.js";
import {framing} from "./describe.js";
import {applyMove} from "./moves.js";

const clone = o => JSON.parse(JSON.stringify(o));
const TOP = pose => pose === "lie" ? 0.3 : ["sit", "crouch", "kneel"].includes(pose) ? 1.25 : 1.72;

// Who the shot is about: the first speaker, else the camera's subject, else whoever moves most.
export function shotSubject(sh) {
  const l = (sh.lines || []).find(l => sh.chars.some(c => c.name === l.who));
  if (l) return sh.chars.find(c => c.name === l.who);
  const s = subjectOf(sh, sh.duration / 2); if (s) return s;
  let best = sh.chars[0], bd = -1;
  for (const c of sh.chars) { let d = 0; for (let i = 1; i < c.keys.length; i++) d += Math.hypot(c.keys[i].x - c.keys[i - 1].x, c.keys[i].y - c.keys[i - 1].y); if (d > bd) { bd = d; best = c; } }
  return best;
}

function setup(sh, label, why, cam, aim, extra) {
  return {label, why, cam: {ease: true, roll: 0, shake: 0, ...extra, keys: cam}, aim};
}

// The other side of the line between the subject and the camera's other main actor (or straight across the subject).
function mirror(sh, p, pos) {
  const other = sh.chars.find(c => c !== p.c);
  if (!other) return {x: 2 * p.x - pos.x, y: 2 * p.y - pos.y};
  const q = charPos(other, sh.duration / 2), dx = q.x - p.x, dy = q.y - p.y, L = dx * dx + dy * dy || 1;
  const u = ((pos.x - p.x) * dx + (pos.y - p.y) * dy) / L, fx = p.x + dx * u, fy = p.y + dy * u;
  return {x: 2 * fx - pos.x, y: 2 * fy - pos.y};
}

// Candidate setups: sizes, heights, lenses, the far side of the line, and single-axis moves. They are framed for
// the middle of the shot, or for the moment `at` (seconds) when one is given.
export function candidates(sh, ar, at) {
  const subj = shotSubject(sh); if (!subj) return [];
  const t = Number.isFinite(at) ? clamp(at, 0, sh.duration) : sh.duration / 2, p = {...charPos(subj, t), c: subj}, aimOn = lift => ({mode: "char", charId: subj.id, h: 1.3, lift, keys: [{t: 0, x: 0, y: 0}]});
  const out = [], key = (pos, h, lens) => [{t: 0, x: r2(clamp(pos.x, -LIMIT.x, LIMIT.x)), y: r2(clamp(pos.y, -LIMIT.y, LIMIT.y)), h: r2(clamp(h, 0.2, 6)), lens: Math.round(lens)}];
  // Start each size from its natural lens (frameSubject only goes wider when the stage is too small).
  const LENS = {wide: 24, full: 35, medium: 50, mcu: 65, close: 85};
  const frame = size => { const s2 = clone(sh); s2.cam.keys.forEach(k => { k.lens = LENS[size]; }); return frameSubject(s2, t, size, ar, subj.id); };
  for (const [size, why] of [["wide", "shows the whole space and everyone's moves"], ["medium", "holds the subject from the waist up"], ["close", "goes in on the face for the line"]]) {
    const f = frame(size); if (f) out.push(setup(sh, `${SHOT_SIZES[size]} on ${subj.name}`, why, key(f.cam, f.cam.h, f.cam.lens), aimOn(f.lift)));
  }
  const m = frame("medium");
  if (m) {
    out.push(setup(sh, `Low angle on ${subj.name}`, "looks up at the subject: power, threat", key(m.cam, 0.55, Math.min(m.cam.lens, 35)), aimOn(m.lift + 0.15)));
    out.push(setup(sh, "High angle wide", "looks down on the space: small, watched, exposed", key({x: (m.cam.x - p.x) * 1.6 + p.x, y: (m.cam.y - p.y) * 1.6 + p.y}, 3.2, 24), aimOn(-0.3)));
    const far = mirror(sh, p, m.cam);
    out.push(setup(sh, `Medium from the other side`, "the reverse angle across the line", key(far, m.cam.h, m.cam.lens), aimOn(m.lift)));
    const other = sh.chars.find(c => c !== subj);
    if (other) {                                              // over the other actor's shoulder: offered only when their head really lands in frame
      const f = otsFramed(sh, t, ar, subj.id, other.id, m.cam);
      if (f) out.push(setup(sh, `Over ${other.name}'s shoulder`, "keeps both in frame with the subject's face", key(f, f.h, f.lens), aimOn(f.lift)));
    }
    for (const [mv, label, why] of [["push_in", `Slow push-in on ${subj.name}`, "creeps in as the scene tightens"], ["truck_right", "Trucking alongside", "slides with the action on a track"], ["crane_up", "Crane up and away", "rises to end on the whole space"]]) {
      const s2 = clone(sh); s2.cam = {ease: true, roll: 0, shake: 0, keys: key(m.cam, m.cam.h, m.cam.lens)}; s2.aim = aimOn(m.lift);
      try { applyMove(s2, mv, {t0: 0, t1: sh.duration}); out.push(setup(sh, label, why, s2.cam.keys, s2.aim)); } catch (e) {}
    }
  }
  return out.map((c, i) => ({id: "opt" + (i + 1), ...c}));
}

// The 180-degree line between two actors: which side the camera is on (sign), 0 when unclear.
function side(s, t, A, B) {
  const a = charPos(A, t), b = charPos(B, t), c = camAt(s, t), len = Math.hypot(b.x - a.x, b.y - a.y);
  if (len < 0.5) return 0;
  const v = ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / len;
  return Math.abs(v) < 0.3 ? 0 : Math.sign(v);
}
const named = (sh, name) => sh && sh.chars.find(c => c.name.toLowerCase() === name.toLowerCase());

// Scores one setup (0 to 100) with reasons. prev and next are the neighbouring shots, if any.
export function scoreSetup(sh, cand, ar, prev, next) {
  const v = {...sh, cam: cand.cam, aim: cand.aim}, subj = shotSubject(sh), D = sh.duration, plus = [], minus = [];
  let score = 50;
  const N = 12, ts = Array.from({length: N + 1}, (_, k) => D * k / N);
  // 1. the subject is seen, with room above the head
  let seen = 0, cut = 0, loose = 0;
  for (const t of ts) {
    const p = charPos(subj, t), top = TOP(held(subj.keys, t).pose), head = onScreen(v, t, ar, p.x, top, p.y), body = onScreen(v, t, ar, p.x, top * 0.55, p.y);
    if (head.visible || body.visible) seen++;
    if (body.visible && !head.visible && head.v < 0) cut++;
    if (head.visible && head.v > 0.5) loose++;
  }
  const fs = seen / (N + 1);
  if (fs > 0.9) { score += 18; plus.push(`${subj.name} is in frame the whole shot`); } else if (fs > 0.5) { score += 6; minus.push(`${subj.name} is out of frame ${Math.round((1 - fs) * 100)}% of the time`); } else { score -= 20; minus.push(`${subj.name} is mostly out of frame`); }
  if (cut > 1) { score -= 10; minus.push("the head is cut off at the top"); }
  if (loose > N / 2) { score -= 6; minus.push("too much empty space above the head"); }
  // 2. every speaker is on screen when they speak
  for (const l of sh.lines || []) {
    const c = named(sh, l.who); if (!c) continue;
    const p = charPos(c, l.t), on = onScreen(v, l.t, ar, p.x, TOP(held(c.keys, l.t).pose) - 0.1, p.y).visible;
    if (on) { score += 6; plus.push(`${c.name}'s face is seen on "${l.text.slice(0, 28)}${l.text.length > 28 ? "…" : ""}"`); } else { score -= 6; minus.push(`${c.name} speaks off-screen at ${l.t.toFixed(1)}s`); }
  }
  // 3. nobody blocks the subject, and nobody walks into the lens
  let blocked = null, intoLens = null;
  for (const t of ts) {
    const c = camAt(v, t), p = charPos(subj, t), L = Math.hypot(p.x - c.x, p.y - c.y);
    for (const o of sh.chars) {
      const q = charPos(o, t), dq = Math.hypot(q.x - c.x, q.y - c.y);
      if (dq < (o === subj ? 0.45 : 0.7) && !intoLens) intoLens = {o, t};
      if (o === subj || dq > L - 0.3) continue;
      const u = ((q.x - c.x) * (p.x - c.x) + (q.y - c.y) * (p.y - c.y)) / (L * L || 1), dx = c.x + (p.x - c.x) * u - q.x, dy = c.y + (p.y - c.y) * u - q.y;
      if (u > 0.1 && u < 0.95 && Math.hypot(dx, dy) < 0.3 && !blocked && !/shoulder/i.test(cand.label)) blocked = {o, t};
    }
  }
  if (blocked) { score -= 14; minus.push(`${blocked.o.name} blocks ${subj.name} around ${blocked.t.toFixed(1)}s`); }
  if (intoLens) { score -= 18; minus.push(`${intoLens.o.name} walks into the lens around ${intoLens.t.toFixed(1)}s`); }
  // 4. the 180-degree line against the neighbouring shots, and against this shot's own camera when it stands alone
  const A = sh.chars[0], B = sh.chars[1];
  if (A && B && !prev && !next) { const s0 = side(v, D / 2, A, B), s1 = side(sh, D / 2, A, B); if (s0 && s1 && s0 !== s1) { score -= 8; minus.push("on the other side of the line from your current camera"); } }
  if (A && B) for (const [n, tn, tt, word] of [[prev, prev && prev.duration, 0, "previous"], [next, 0, D, "next"]]) {
    if (!n) continue;
    const a2 = named(n, A.name), b2 = named(n, B.name); if (!a2 || !b2) continue;
    const s0 = side(v, tt, A, B), s1 = side(n, tn, a2, b2);
    if (s0 && s1 && s0 !== s1) { score -= 16; minus.push(`crosses the line against the ${word} shot: ${A.name} and ${B.name} swap sides`); }
    else if (s0 && s1) { score += 4; plus.push(`keeps screen direction with the ${word} shot`); }
  }
  // 5. variety against the neighbours, and the right size for the beat
  const fr = framing(v, D / 2, ar);
  for (const [n, tn, tt, word] of [[prev, prev && prev.duration, 0, "previous"], [next, 0, D, "next"]]) {
    if (!n) continue;
    const f2 = framing(n, tn, ar);
    if (f2.sizeKey === fr.sizeKey) {
      const ns = named(n, subj.name), turn = ns ? Math.abs(deg(wrap(Math.atan2(camAt(v, tt).y - charPos(subj, tt).y, camAt(v, tt).x - charPos(subj, tt).x) - Math.atan2(camAt(n, tn).y - charPos(ns, tn).y, camAt(n, tn).x - charPos(ns, tn).x)))) : 90;
      if (turn < 30) { score -= 10; minus.push(`same size and angle as the ${word} shot: the cut will jump`); } else { score += 2; }
    } else { score += 5; plus.push(`a different size from the ${word} shot (${f2.size.toLowerCase()})`); }
  }
  const talky = (sh.lines || []).length > 0, travel = sh.chars.reduce((a, c) => Math.max(a, c.keys.reduce((s, k, i) => i ? s + Math.hypot(k.x - c.keys[i - 1].x, k.y - c.keys[i - 1].y) : 0, 0)), 0);
  if (talky && ["medium", "mcu", "close"].includes(fr.sizeKey)) { score += 6; plus.push("close enough to read the faces on the lines"); }
  const lensNow = camAt(v, D / 2).lens;
  if (["mcu", "close", "xclose"].includes(fr.sizeKey) && lensNow < 35) { score -= 6; minus.push(`a ${Math.round(lensNow)}mm lens this close bends faces`); }
  if (talky && A && B && /shoulder/i.test(cand.label)) { score += 5; plus.push("connects the two in one frame for the dialogue"); }
  const lastLine = (sh.lines || []).slice(-1)[0];
  if (lastLine && /push-in/i.test(cand.label) && lastLine.t > D * 0.6) { score += 5; plus.push(`tightens into the last line, "${lastLine.text.slice(0, 28)}"`); }
  if (travel > 2.5 && ["wide", "full"].includes(fr.sizeKey)) { score += 6; plus.push("wide enough to follow the walk"); }
  if (travel > 2.5 && fr.sizeKey === "close" && cand.aim.mode !== "char") { score -= 6; minus.push("too tight for this much movement"); }
  return {score: Math.round(clamp(score, 0, 100)), plus, minus, framing: fr.text};
}

// The full exploration for shot i of a scene: candidates, scored and sorted best first.
export function exploreShot(P, i, ar, base) {
  const sh = base || P.shots[i], prev = P.shots[i - 1], next = P.shots[i + 1];
  return candidates(sh, ar).map(c => ({...c, ...scoreSetup(sh, c, ar, prev, next)})).sort((a, b) => b.score - a.score);
}

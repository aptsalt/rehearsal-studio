// Continuity and sanity checks across a scene. Returns a list of issues, most serious first.
import {aspectOf, r1, deg, wrap} from "./util.js";
import {camAt, charPos, held} from "./sampling.js";
import {subjectOf, onScreen} from "./camera.js";
import {framing} from "./describe.js";
import {TARGETS} from "./adapters.js";

const STANDING = ["stand", "talk", "point", "wave", "armsup", "carry"];
const samePose = (a, b) => a === b || (STANDING.includes(a) && STANDING.includes(b));

export function checkScene(P, targetId) {
  const ar = aspectOf(P), issues = [], target = TARGETS[targetId] || {};
  const add = (shot, level, code, text) => issues.push({shot, level, code, text});

  P.shots.forEach((sh, i) => {
    const D = sh.duration;
    if (target.maxSeconds && D > target.maxSeconds) add(i, "warn", "too-long", `${D}s is longer than ${target.label} handles in one clip (about ${Math.floor(target.maxSeconds)}s). Split the shot or generate it in parts.`);
    if (target.minSeconds && D < target.minSeconds) add(i, "warn", "too-short", `${D}s is shorter than the ${target.minSeconds}s minimum for ${target.label}.`);
    if (!sh.chars.length) add(i, "info", "empty", "No actors in this shot.");

    let anySeen = false;                                     // one actor out of frame is normal in a single; nobody in frame is not
    for (const c of sh.chars) {
      for (let k = 0; k <= 8 && !anySeen; k++) { const t = D * k / 8, p = charPos(c, t); if (onScreen(sh, t, ar, p.x, 1.1, p.y).visible) anySeen = true; }
      for (let k = 1; k < c.keys.length; k++) {
        const a = c.keys[k - 1], b = c.keys[k], L = Math.hypot(b.x - a.x, b.y - a.y);
        if (L > 0.6 && L / Math.max(b.t - a.t, 0.05) > 4.5) { add(i, "warn", "too-fast", `${c.name} covers ${r1(L)} m in ${r1(b.t - a.t)}s around ${a.t.toFixed(1)}s. That is faster than a run.`); break; }
      }
    }
    if (sh.chars.length && !anySeen) add(i, "warn", "nobody-seen", "No actor is ever in frame. Check where the camera points.");
    for (const l of sh.lines || []) {
      const c = sh.chars.find(c => c.name.toLowerCase() === (l.who || "").toLowerCase());
      if (!c) continue;
      const p = charPos(c, l.t);
      if (!onScreen(sh, l.t, ar, p.x, 1.4, p.y).visible) add(i, "info", "speaker-off", `${c.name} speaks at ${l.t.toFixed(1)}s while off-screen.`);
    }

    const next = P.shots[i + 1];
    if (!next) return;
    const pairs = sh.chars.map(c => [c, next.chars.find(n => n.name.toLowerCase() === c.name.toLowerCase())]).filter(p => p[1]);
    const coverage = next.coverageOf && (next.coverageOf === sh.id || next.coverageOf === sh.coverageOf);

    if (!coverage) for (const [a, b] of pairs) {
      const pa = charPos(a, D), pb = charPos(b, 0), gap = Math.hypot(pa.x - pb.x, pa.y - pb.y);
      if (gap > 0.75) add(i + 1, "warn", "position-jump", `${a.name} ends shot ${i + 1} ${r1(gap)} m away from where shot ${i + 2} starts them.`);
      const poseA = held(a.keys, D).pose, poseB = b.keys[0].pose;
      if (!samePose(poseA, poseB)) add(i + 1, "info", "pose-jump", `${a.name} is ${poseA} at the end of shot ${i + 1} but ${poseB} at the start of shot ${i + 2}.`);
    }

    if (pairs.length >= 2) {                                 // the 180 degree line between the first two shared actors
      const side = (s, t, A, B) => {
        const a = charPos(A, t), b = charPos(B, t), c = camAt(s, t), len = Math.hypot(b.x - a.x, b.y - a.y);
        return len < 0.5 ? 0 : ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / len;
      };
      const s0 = side(sh, D, pairs[0][0], pairs[1][0]), s1 = side(next, 0, pairs[0][1], pairs[1][1]);
      if (Math.abs(s0) > 0.3 && Math.abs(s1) > 0.3 && Math.sign(s0) !== Math.sign(s1)) add(i + 1, "warn", "line-cross", `The camera crosses the line between ${pairs[0][0].name} and ${pairs[1][0].name}. They will swap sides of the screen.`);
    }

    const subA = subjectOf(sh, D), subB = subjectOf(next, 0);
    if (subA && subB && subA.name.toLowerCase() === subB.name.toLowerCase() && framing(sh, D, ar).sizeKey === framing(next, 0, ar).sizeKey) {
      const pa = charPos(subA, D), pb = charPos(subB, 0), ca = camAt(sh, D), cb = camAt(next, 0);
      const turn = Math.abs(deg(wrap(Math.atan2(ca.y - pa.y, ca.x - pa.x) - Math.atan2(cb.y - pb.y, cb.x - pb.x))));
      if (turn < 30) add(i + 1, "info", "jump-cut", `Shots ${i + 1} and ${i + 2} show ${subA.name} at the same size from nearly the same angle (${Math.round(turn)}° apart). The cut may look like a jump.`);
    }
  });

  return issues.sort((a, b) => (a.level === b.level ? a.shot - b.shot : a.level === "warn" ? -1 : 1));
}

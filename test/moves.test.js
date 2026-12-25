import test from "node:test";
import assert from "node:assert/strict";
import {exampleProject, sanitizeProject} from "../src/core/project.js";
import {camAt, aimAt, charPos} from "../src/core/sampling.js";
import {CAMERA_MOVES, applyMove} from "../src/core/moves.js";
import {segmentSpeed, setSegmentSpeed, moveSpan, setSpan, evenSpeed, setEase} from "../src/core/paths.js";

const fresh = () => sanitizeProject(exampleProject()).shots[0];
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

test("every camera move applies, keeps keys valid and survives a save", () => {
  assert.ok(CAMERA_MOVES.length >= 25);
  for (const mv of CAMERA_MOVES) {
    const sh = fresh(), P = sanitizeProject(exampleProject()); P.shots[0] = sh;
    const said = applyMove(sh, mv.id, {t0: 1, t1: 4});
    assert.equal(typeof said, "string", mv.id);
    for (const ks of [sh.cam.keys, sh.aim.keys]) {
      assert.equal(ks[0].t, 0, mv.id);
      for (let i = 1; i < ks.length; i++) assert.ok(ks[i].t >= ks[i - 1].t && ks[i].t <= sh.duration, mv.id);
    }
    assert.doesNotThrow(() => sanitizeProject(P), mv.id);
    if (["tracking", "follow_behind", "handheld_follow", "crane_down"].includes(mv.id)) continue;   // these start from their own position by design
    const before = camAt(sh, 0.2), orig = camAt(fresh(), 0.2);
    assert.ok(dist(before, orig) < 0.15 && Math.abs(before.lens - orig.lens) < 2, mv.id + " leaves the time before the move (nearly) alone");
  }
});

test("moves do what their names say", () => {
  let sh = fresh(); const c0 = camAt(sh, 1), m0 = aimAt(sh, 1);
  applyMove(sh, "dolly_in", {t0: 1, t1: 4}); assert.ok(dist(camAt(sh, 4), m0) < dist(c0, m0) - 0.5);
  sh = fresh(); applyMove(sh, "arc_left", {t0: 1, t1: 4, amount: 0.8});
  const r0 = dist(camAt(sh, 1), aimAt(sh, 1)), r1 = dist(camAt(sh, 2.5), aimAt(fresh(), 1));
  assert.ok(Math.abs(r1 - r0) < 0.4, "orbit keeps its radius");
  sh = fresh(); applyMove(sh, "pan_right", {t0: 1, t1: 4});
  assert.ok(dist(camAt(sh, 4), c0) < 0.05, "pan keeps the camera in place"); assert.ok(dist(aimAt(sh, 4), m0) > 0.5);
  sh = fresh(); applyMove(sh, "tilt_up", {t0: 1, t1: 4}); assert.ok(aimAt(sh, 4).h > aimAt(sh, 1).h + 0.4);
  sh = fresh(); applyMove(sh, "dolly_zoom", {t0: 1, t1: 4});
  const a = camAt(sh, 1), b = camAt(sh, 4), da = dist(a, m0), db = dist(b, m0);
  assert.ok(db < da && b.lens < a.lens); assert.ok(Math.abs(a.lens / da - b.lens / db) < 0.6, "subject size holds");
  sh = fresh(); applyMove(sh, "whip_pan_left", {t0: 1, t1: 4}); assert.ok(sh.aim.keys[sh.aim.keys.length - 1].t <= 1.4);
  sh = fresh(); const actor = sh.chars.find(c => c.keys.length > 1);
  applyMove(sh, "tracking", {t0: 0, t1: sh.duration, actorId: actor.id});
  const gap0 = dist(camAt(sh, 0.5), charPos(actor, 0.5)), gap1 = dist(camAt(sh, 3), charPos(actor, 3));
  assert.ok(Math.abs(gap0 - gap1) < 0.6, "tracking keeps its distance from the walking actor");
  sh = fresh(); applyMove(sh, "birds_eye", {t0: 0, t1: 2}); assert.ok(camAt(sh, 2).h >= 3.5);
  sh = fresh(); assert.throws(() => applyMove(sh, "dolly_in", {t0: 3, t1: 3}));
});

test("speed: span, steady speed, per-segment speed and easing", () => {
  const k = [{t: 0, x: 0, y: 0}, {t: 1, x: 1, y: 0}, {t: 4, x: 2, y: 0}, {t: 5, x: 5, y: 0}];
  assert.equal(segmentSpeed(k, 1), 1);
  assert.ok(setSegmentSpeed(k, 2, 0.5, 8)); assert.equal(k[2].t, 3); assert.equal(k[3].t, 4);
  assert.equal(setSegmentSpeed(k, 2, 0.01, 8), false, "would run past the end");
  assert.ok(setSpan(k, 2, 6, 8)); assert.deepEqual(moveSpan(k), {t0: 2, t1: 6}); assert.equal(k[0].t, 0); assert.equal(k.length, 5);
  assert.equal(k[1].x, 0, "a hold keeps the start position until the move begins");
  assert.ok(evenSpeed(k));
  const v = [2, 3, 4].map(i => segmentSpeed(k, i)); for (const s of v) assert.ok(Math.abs(s - v[0]) < 0.15, "steady: " + v);
  assert.ok(setSpan(k, 0, 5, 8)); assert.equal(moveSpan(k).t0, 0); assert.equal(k.length, 4);
  assert.ok(setEase(k, 2, "out")); assert.equal(k[2].e, "out"); setEase(k, 2, "auto"); assert.equal(k[2].e, undefined);
  const P = exampleProject(); P.shots[0].chars[0].keys[1].e = "in"; P.shots[0].chars[0].keys[0].e = "bogus";
  const s = sanitizeProject(P).shots[0]; assert.equal(s.chars[0].keys[1].e, "in"); assert.equal(s.chars[0].keys[0].e, undefined);
});

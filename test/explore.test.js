import test from "node:test";
import assert from "node:assert/strict";
import {exampleProject, sanitizeProject} from "../src/core/project.js";
import {candidates, scoreSetup, exploreShot, shotSubject} from "../src/core/explore.js";

const AR = 16 / 9;

test("explore offers several setups and ranks them with reasons, without touching the shot", () => {
  const P = sanitizeProject(exampleProject()), before = JSON.stringify(P);
  const list = exploreShot(P, 0, AR);
  assert.ok(list.length >= 6);
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].score >= list[i].score);
  for (const c of list) { assert.ok(c.score >= 0 && c.score <= 100); assert.ok(c.plus.length + c.minus.length > 0, c.label); assert.ok(c.cam.keys.length >= 1 && c.aim); }
  assert.equal(JSON.stringify(P), before, "exploring changes nothing");
  assert.equal(new Set(list.map(c => c.id)).size, list.length);
});

test("ranking punishes a camera the subject cannot be seen from and a line cross against the next shot", () => {
  const P = sanitizeProject(exampleProject()), sh = P.shots[0], subj = shotSubject(sh);
  const away = {label: "Facing away", cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: 0, y: 4, h: 1.5, lens: 50}]}, aim: {mode: "point", charId: null, h: 1.3, lift: 0, keys: [{t: 0, x: 0, y: 6}]}};
  const good = candidates(sh, AR)[1];
  assert.ok(scoreSetup(sh, away, AR).score < scoreSetup(sh, good, AR).score);
  assert.ok(scoreSetup(sh, away, AR).minus.some(m => m.includes(subj.name)));
  const next = P.shots[1], opts = exploreShot(P, 0, AR);
  assert.ok(opts.some(o => o.minus.some(m => /line|jump/.test(m))) || next.chars.length < 2, "neighbour checks run");
});

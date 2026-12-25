import test from "node:test";
import assert from "node:assert/strict";
import {exampleProject, sanitizeProject} from "../src/core/project.js";
import {charAt, camAt} from "../src/core/sampling.js";
import {moveKey, insertBetween, retimeKey, removeKey, shiftPath, pathHandles, nearestSegment} from "../src/core/paths.js";
import {cameraList, withCamera, activeCameraAt, cutSegments, addCut, coverageSet, autoCuts} from "../src/core/cameras.js";
import {formatPrompt} from "../src/core/adapters.js";

const AR = 16 / 9;
const track = () => [{t: 0, x: 0, y: 0, pose: "stand", look: "travel"}, {t: 2, x: 4, y: 0, pose: "stand", look: "travel"}, {t: 4, x: 4, y: 3, pose: "sit", look: "cam"}];

test("path points move, bend, retime, delete and shift without breaking the track", () => {
  const k = track();
  assert.ok(moveKey(k, 1, 99, -1)); assert.equal(k[1].x, 7.5); assert.equal(k[1].y, -1);
  const j = insertBetween(k, 0, 2, 2); assert.equal(j, 1); assert.equal(k[1].t, 1); assert.equal(k[1].pose, "stand"); assert.deepEqual([k[1].x, k[1].y], [2, 2]);
  assert.equal(k.length, 4);
  assert.ok(retimeKey(k, 2, 0.2, 5)); assert.equal(k[2].t, 1.05, "kept after its neighbour");
  assert.ok(retimeKey(k, 3, 9, 5)); assert.equal(k[3].t, 5, "last point can stretch to the end");
  assert.equal(retimeKey(k, 0, 1, 5), false, "start stays at 0");
  assert.ok(removeKey(k, 0)); assert.equal(k[0].t, 0); assert.equal(k.length, 3);
  const [dx] = shiftPath(k, 100, 0); assert.ok(Math.max(...k.map(q => q.x)) <= 7.5 && dx < 100);
  const cam = [{t: 0, x: 0, y: 5, h: 1, lens: 24}, {t: 4, x: 2, y: 3, h: 2, lens: 50}];
  insertBetween(cam, 0, 1, 4); assert.equal(cam[1].h, 1.5); assert.equal(cam[1].lens, 37);
});

test("handles label start and end and offer midpoints on long segments", () => {
  const h = pathHandles(track());
  assert.deepEqual(h.filter(q => q.kind === "key").map(q => q.label), ["S", "1", "E"]);
  assert.equal(h.filter(q => q.kind === "mid").length, 2);
  assert.equal(nearestSegment(track(), 2, 0.1).i, 0);
});

test("coverage set gives a full scene: five cameras for two actors, cuts follow the dialogue", () => {
  const P = sanitizeProject(exampleProject()), sh = P.shots[0];
  sh.lines = [{t: 0.5, who: "Asha", text: "One."}, {t: 2.2, who: "Ravi", text: "Two."}, {t: 2.6, who: "Asha", text: "Too soon."}, {t: 4, who: "Asha", text: "Three."}];
  sh.cameras = coverageSet(sh, AR);
  assert.equal(cameraList(sh).length, 5);
  assert.deepEqual(sh.cameras.map(c => c.id), ["B", "C", "D", "E"]);
  for (const c of sh.cameras) assert.equal(c.aim.mode, "char");
  sh.cuts = autoCuts(sh);
  assert.equal(sh.cuts[0].t, 0);
  for (let i = 1; i < sh.cuts.length; i++) assert.ok(sh.cuts[i].t - sh.cuts[i - 1].t >= 1, "holds at least a second");
  const segs = cutSegments(sh);
  assert.equal(segs[0].t0, 0); assert.equal(segs[segs.length - 1].t1, sh.duration);
  for (let i = 1; i < segs.length; i++) { assert.equal(segs[i].t0, segs[i - 1].t1); assert.notEqual(segs[i].camera, segs[i - 1].camera); }
  const again = sanitizeProject(P).shots[0];
  assert.deepEqual(again.cameras.map(c => c.id), ["B", "C", "D", "E"]);
  assert.deepEqual(again.cuts, sh.cuts);
});

test("another camera sees the same performance and actors keep facing the master", () => {
  const P = sanitizeProject(exampleProject()), sh = P.shots[0];
  sh.cameras = coverageSet(sh, AR);
  const v = withCamera(sh, "D"), c = sh.chars.find(c => c.keys.some(k => k.look === "cam")) || sh.chars[0];
  assert.notDeepEqual(camAt(v, 2), camAt(sh, 2));
  assert.deepEqual(charAt(v, c, 2), charAt(sh, c, 2));
  assert.equal(withCamera(sh, "A"), sh); assert.equal(withCamera(sh, "Z"), sh);
  assert.notEqual(formatPrompt(P, v, 0, "generic"), formatPrompt(P, sh, 0, "generic"));
  addCut(sh, 1, "C"); addCut(sh, 1, "D"); addCut(sh, 3, "A");
  assert.equal(sh.cuts.length, 2); assert.equal(activeCameraAt(sh, 0.5), "A"); assert.equal(activeCameraAt(sh, 2), "D"); assert.equal(activeCameraAt(sh, 4), "A");
});

test("sanitize drops bad cameras and cuts to cameras that do not exist", () => {
  const P = exampleProject();
  P.shots[0].cameras = [{id: "B", name: "x", cam: {keys: [{t: 0, x: 0, y: 4}]}}, {id: "B"}, {id: "A"}, {id: "Q"}, {id: "C", cam: null}];
  P.shots[0].cuts = [{t: 1, camera: "B"}, {t: 1, camera: "C"}, {t: 2, camera: "Z"}, {t: 99, camera: "A"}, {t: "x", camera: "B"}];
  const s = sanitizeProject(P).shots[0];
  assert.deepEqual(s.cameras.map(c => c.id), ["B", "C"]);
  assert.deepEqual(s.cuts, [{t: 1, camera: "B"}, {t: s.duration, camera: "A"}]);
  assert.equal(s.cameras[1].cam.keys.length, 1);
});

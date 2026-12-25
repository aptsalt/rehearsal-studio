import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {exampleProject, emptyProject, sanitizeProject} from "../src/core/project.js";
import {STICK_LINES} from "../src/core/figure.js";
import {makeView, otsFramed, onScreen} from "../src/core/camera.js";
import {withCamera, coverageSet} from "../src/core/cameras.js";
import {charPos, charAt} from "../src/core/sampling.js";
import {joints} from "../src/core/figure.js";
import {exploreTakes, bakeShot, applyTake, reviewTake, markPicked, rememberBefore, undoTake, mergeTakes, nextTakeNumber, takeIdOk, TAKES_SCHEMA, AS_BLOCKED} from "../src/core/takes.js";
import {saveScene, loadScene, takesPath, readTakes, writeTakes, updateTakes, tryLock, unlock, lockAdd, lockHolders, renderLockPath} from "../mcp/store.js";
import {runTakes, renderTakes, pickTake, undoPick, shotIndex, BUSY} from "../scripts/takes.js";
import {progressLines} from "../scripts/takes.js";

// Tests never touch the machine-wide render lock: a real render may be running beside them.
process.env.REHEARSAL_RENDER_LOCK = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rs-lock-")), "render.lock");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scene = () => sanitizeProject(exampleProject());
const tmpScene = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-takes-")), file = path.join(dir, "scene.json"); saveScene(file, exampleProject()); return file; };

test("exploreTakes returns the takes file: six ids, best first, plain labels, no media yet", () => {
  const P = scene(), f = exploreTakes(P, 0);
  assert.equal(f.schema, TAKES_SCHEMA);
  assert.deepEqual([f.shotId, f.shotName, f.aspect, f.fps, f.width, f.height, f.duration], [P.shots[0].id, "Asha walks in", "16:9", 12, 640, 360, 5]);
  assert.deepEqual(f.takes.map(k => k.id), ["T01", "T02", "T03", "T04", "T05", "T06"]);
  for (let i = 1; i < f.takes.length; i++) assert.ok(f.takes[i - 1].score >= f.takes[i].score);
  for (const k of f.takes) {
    assert.ok(k.score >= 0 && k.score <= 1);
    assert.match(k.label, /^[A-Z]/); assert.match(k.why, /^[A-Z].*\.$/);
    assert.ok(!/opt\d|push_in|arc_left|undefined|NaN/.test(k.label + k.why));
    assert.deepEqual(k.review, {verdict: null, note: "", by: ""});
    assert.equal(k.picked, false); assert.equal(k.media.cut, null);
    assert.deepEqual(Object.keys(k.media.cameras), k.baked.cameras.map(c => c.id));
    assert.equal(k.parts.blocking, AS_BLOCKED);
    assert.deepEqual(sanitizeProject({shots: [k.shot]}).shots[0], k.shot);          // the shot is already clean
  }
  assert.deepEqual(exploreTakes(scene(), 0).takes.map(k => k.label), exploreTakes(scene(), 0).takes.map(k => k.label));
  assert.equal(f.lastTake, 6);
  const later = exploreTakes(P, 0, {count: 2, firstId: 7});
  assert.deepEqual([later.takes.map(k => k.id), later.lastTake], [["T07", "T08"], 8], "a later exploration numbers on from the last take");
});

// Where an actor's head lands in the picture of one camera of a take, at time t (u, v from 0 to 1, or null behind the lens).
const AR = 16 / 9;
function headIn(shot, camId, actor, t) {
  const view = withCamera(shot, camId), J = joints(charAt(view, actor, t), t), o = onScreen(view, t, AR, ...J.head);
  return o.z > 0.12 ? o : null;
}
const seenShare = (shot, camId, actor) => { let n = 0; for (let k = 0; k <= 12; k++) { const o = headIn(shot, camId, actor, shot.duration * k / 12); if (o && o.visible) n++; } return n / 13; };
const sizeOf = (shot, actor, t) => { const view = shot, V = makeView(view, t, AR, 1), J = joints(charAt(view, actor, t), t), z = V.toCam(J.head)[2], h = 2 * z * Math.tan(V.o.vf / 2); return h > 3.6 ? "Wide" : h > 2.1 ? "Full" : h > 1.25 ? "Medium" : h > 0.75 ? "Medium close-up" : "Close-up"; };

test("a take's label says what the picture shows: shoulders, two-shots, names and sizes are measured", () => {
  for (const i of [0, 1]) {
    const P = scene(), f = exploreTakes(P, i, {count: 12});
    for (const k of f.takes) {
      const sh = k.shot, setup = k.parts.setup, who = name => sh.chars.find(c => c.name === name);
      const ots = /^Over (\w+)'s shoulder on (\w+)$/.exec(setup);
      if (ots) {
        assert.ok(seenShare(sh, "A", who(ots[1])) >= 0.6, `${k.id} ${setup}: ${ots[1]}'s head is in frame for most of the shot`);
        assert.ok(seenShare(sh, "A", who(ots[2])) >= 0.6, `${k.id} ${setup}: ${ots[2]} is in frame`);
        const t = sh.duration, a = headIn(sh, "A", who(ots[1]), t), b = headIn(sh, "A", who(ots[2]), t);
        assert.ok(Math.min(a.u, 1 - a.u) < 0.4 && Math.abs(a.u - b.u) > 0.15, `${k.id}: the shoulder sits at one edge, clear of the face`);
      }
      if (/two-shot/.test(setup)) for (const c of sh.chars.slice(0, 2)) assert.ok(seenShare(sh, "A", c) >= 0.6, `${k.id} ${setup}: ${c.name} is in the two-shot`);
      const on = / on (\w+)/.exec(setup);
      if (on) assert.ok(seenShare(sh, "A", who(on[1])) >= 0.5, `${k.id} ${setup}: ${on[1]} is on screen`);
      // The size words are the measured sizes at the start and the end of the shot.
      const sized = /^(?:Low angle |High angle )?([A-Z][a-z-]+(?: close-up)?)(?: to ([a-z-]+(?: close-up)?))? (?:on|two-shot)/i.exec(setup);
      if (sized && !ots) {
        const subj = on ? who(on[1]) : sh.chars.find(c => /two-shot/.test(setup) && (sh.lines || []).some(l => l.who === c.name)) || sh.chars[0];
        assert.equal(sizeOf(sh, subj, 0).toLowerCase(), sized[1].toLowerCase(), `${k.id} ${setup}: size at the start`);
        assert.equal(sizeOf(sh, subj, sh.duration).toLowerCase(), (sized[2] || sized[1]).toLowerCase(), `${k.id} ${setup}: size at the end`);
      }
      assert.ok(!/both in frame|whole room|everyone/.test(k.why), "no claim the scorer cannot check");
    }
  }
});

test("an over-the-shoulder camera is only offered when the shoulder really is in the picture", () => {
  const P = scene(), sh = P.shots[1], [asha, ravi] = sh.chars;
  const f = otsFramed(sh, sh.duration, AR, ravi.id, asha.id, {x: 0, y: 5});
  assert.ok(f, "found for two people at a table");
  const v = {...sh, cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: f.x, y: f.y, h: f.h, lens: f.lens}]}, aim: {mode: "char", charId: ravi.id, h: 1.3, lift: f.lift, keys: [{t: 0, x: 0, y: 0}]}};
  const a = headIn(v, "A", asha, sh.duration), r = headIn(v, "A", ravi, sh.duration);
  assert.ok(a.visible && r.visible && Math.min(a.u, 1 - a.u) < 0.4);
  // The coverage cameras the app adds use the same check: the listener's head is in each over-the-shoulder.
  const cov = coverageSet(P.shots[0], AR), s0 = {...P.shots[0], cameras: cov};
  for (const c of cov.filter(c => /^Over /.test(c.name))) {
    const lis = s0.chars.find(x => c.name.startsWith("Over " + x.name));
    assert.ok(headIn(s0, c.id, lis, s0.duration).visible, c.name);
  }
  // Standing on the same spot there is no shoulder to look over.
  const Q = scene(), q = Q.shots[1]; q.chars[0].keys = [{...q.chars[1].keys[0]}];
  assert.equal(otsFramed(q, 1, AR, q.chars[1].id, q.chars[0].id), null);
});

test("six takes are six different pictures: no twins, a two-shot, the other actor, and different camera sets", () => {
  for (const i of [0, 1]) {
    const f = exploreTakes(scene(), i), t = f.takes;
    const ends = k => [0, k.baked.frames - 1].map(n => k.baked.cameras[0].frames[n]);
    const near = (p, q) => Math.hypot(p.x - q.x, p.y - q.y, p.h - q.h) < 0.9 && Math.hypot(p.tx - p.x - (q.tx - q.x), p.ty - p.y - (q.ty - q.y), p.th - p.h - (q.th - q.h)) / Math.hypot(p.tx - p.x, p.ty - p.y, p.th - p.h) < 0.2 && Math.abs(Math.log(p.lens / q.lens)) < 0.22;
    for (const a of t) for (const b of t) if (a.id < b.id) assert.ok(!(near(ends(a)[0], ends(b)[0]) && near(ends(a)[1], ends(b)[1])), `${a.id} and ${b.id} start and end on the same picture`);
    assert.ok(t.some(k => /two-shot|shoulder/.test(k.parts.setup)), "one take holds both actors");
    const second = f.takes[0].shot.chars.find(c => !(f.takes[0].shot.lines || []).some(l => l.who === c.name));
    assert.ok(t.some(k => new RegExp(" on " + second.name + "$").test(k.parts.setup)), `one take favours ${second.name}`);
    const sets = t.filter(k => k.baked.cameras.length > 1).map(k => k.baked.cameras.slice(1).map(c => c.name).join("|"));
    assert.equal(new Set(sets).size, sets.length, "multi-camera takes do not share the same extra cameras");
    for (const k of t.filter(k => k.baked.cameras.length > 1)) assert.ok(k.baked.cuts.length >= 2 && k.baked.cuts[0].camera === "A", `${k.id} opens on the camera its label describes and really cuts`);
    assert.ok(new Set(t.map(k => { const c = ends(k)[0]; return [Math.round(c.x), Math.round(c.y), Math.round(c.h)].join(","); })).size >= 4, "at least four different opening positions");
  }
});

test("the takes are genuinely different: setups, moves and cut rhythms all vary", () => {
  for (const i of [0, 1]) {
    const f = exploreTakes(scene(), i), t = f.takes;
    assert.equal(new Set(t.map(k => k.label)).size, 6);
    assert.equal(new Set(t.map(k => k.parts.setup + "|" + k.parts.move + "|" + k.parts.cuts)).size, 6);
    assert.ok(new Set(t.map(k => k.parts.setup)).size >= 4, "at least four different setups");
    assert.ok(new Set(t.map(k => k.parts.move)).size >= 3, "at least three different moves");
    const cams = t.map(k => k.baked.cameras.length), cuts = t.map(k => k.baked.cuts.length);
    assert.ok(cams.includes(1), "a single-camera long take");
    assert.ok(cams.some(n => n >= 3), "multi-camera coverage");
    assert.ok(cuts.some(n => n >= 5), "a fast-cut option");
    assert.ok(new Set(cuts).size >= 3, "different cut rhythms");
  }
});

test("count, fps and width are honoured, and a shot with no actors still gives one take", () => {
  const f = exploreTakes(scene(), 0, {count: 3, fps: 8, width: 320});
  assert.equal(f.takes.length, 3); assert.equal(f.takes[0].baked.frames, 41); assert.deepEqual([f.width, f.height], [320, 180]);
  const P = emptyProject("9:16"); P.shots[0].chars = [];
  const e = exploreTakes(sanitizeProject(P), 0);
  assert.equal(e.takes.length, 1); assert.deepEqual([e.width, e.height], [640, 1138]); assert.equal(e.takes[0].baked.actors.length, 0);
  assert.throws(() => exploreTakes(scene(), 7), /no shot 8/);
});

test("blocking variants are offered on request and say what changed", () => {
  const P = scene(); P.shots[0].props = P.shots[0].props.filter(p => p.label !== "Table");   // nothing between the two
  const f = exploreTakes(P, 0, {blocking: true});
  assert.equal(f.takes.length, 8, "staging variants come on top of the six camera takes");
  const varied = f.takes.filter(k => k.parts.blocking !== AS_BLOCKED);
  assert.deepEqual(f.takes.slice(6), varied, "and they are listed after them");
  for (let i = 1; i < 6; i++) assert.ok(f.takes[i - 1].score >= f.takes[i].score);
  assert.deepEqual(varied.map(k => k.parts.blocking).sort(), ["Asha and Ravi end closer together", "mirrored left to right"]);
  const mir = varied.find(k => /mirrored/.test(k.parts.blocking)), near = varied.find(k => /closer/.test(k.parts.blocking));
  assert.equal(mir.shot.chars[0].keys[0].x, -P.shots[0].chars[0].keys[0].x);
  assert.equal(mir.shot.props[0].x, -P.shots[0].props[0].x);
  const gap = s => { const a = s.chars[0].keys.at(-1), b = s.chars[1].keys.at(-1); return Math.hypot(a.x - b.x, a.y - b.y); };
  assert.ok(gap(near.shot) < gap(P.shots[0]) - 0.5);
  for (const k of varied) { assert.ok(k.label.endsWith(k.parts.blocking)); assert.match(k.why, /^Changes the staging/); }
  const twin = varied.find(k => /films it like (T0\d)/.test(k.why)), like = f.takes.find(k => k.id === /like (T0\d)/.exec(twin.why)[1]);
  assert.deepEqual([twin.parts.move, twin.parts.cuts], [like.parts.move, like.parts.cuts], "a variant that says it is filmed like another take has the same move and cuts");
  assert.ok(twin.label.startsWith(twin.parts.setup.split(" on ")[0].split(" two-shot")[0]), "and its label is measured on the changed staging");
});

test("takes that end looking steeply down on heads are marked down", () => {
  const P = scene(), f = exploreTakes(P, 0, {count: 12});
  for (const k of f.takes) {
    const down = Math.max(...k.baked.cameras[0].frames.map(c => Math.atan2(c.h - c.th, Math.hypot(c.tx - c.x, c.ty - c.y)) * 180 / Math.PI));
    if (down > 40) assert.ok(k.score <= 0.7, `${k.label} looks ${Math.round(down)} degrees down and scored ${k.score}`);
  }
  assert.ok(f.takes.slice(0, 6).every(k => !/rising up/.test(k.label) || !/^Close/.test(k.label)));
});

test("a blocking variant never walks an actor into a prop", () => {
  // the example has a table between Asha and Ravi: closer is not offered, and the wall is still full
  const P = scene(), f = exploreTakes(P, 0, {blocking: true});
  assert.equal(f.takes.length, 7);
  assert.deepEqual(f.takes.filter(k => k.parts.blocking !== AS_BLOCKED).map(k => k.parts.blocking), ["mirrored left to right"]);
  // a smaller table leaves room to step in, and she stops short of it
  const Q = scene(), table = Q.shots[0].props.find(p => p.label === "Table"); table.w = 0.4; table.x = 0.6;
  const near = exploreTakes(Q, 0, {blocking: true}).takes.find(k => /closer/.test(k.parts.blocking));
  assert.ok(near);
  const end = near.shot.chars[0].keys.at(-1), was = Q.shots[0].chars[0].keys.at(-1);
  assert.ok(end.x > was.x + 0.35); assert.ok(end.x <= table.x - table.w / 2 - 0.3 + 1e-6);
});

test("bakeShot: frame counts, joints, limbs, cuts from zero, and the look-at point matches the app's view", () => {
  const P = scene(), f = exploreTakes(P, 0);
  for (const k of f.takes) {
    const b = k.baked, n = Math.round(f.duration * f.fps) + 1;
    assert.equal(b.frames, n);
    assert.deepEqual(b.limbs, STICK_LINES);
    assert.equal(b.props.length, k.shot.props.length); assert.ok(!("id" in b.props[0]));
    assert.equal(b.actors.length, 2);
    for (const a of b.actors) {
      assert.equal(a.frames.length, n);
      for (const fr of [a.frames[0], a.frames[n - 1]]) {
        for (const l of b.limbs) for (const j of l) { assert.equal(fr.joints[j].length, 3); assert.ok(fr.joints[j].every(Number.isFinite)); }
        assert.ok(Number.isFinite(fr.x + fr.y + fr.facing)); assert.equal(typeof fr.pose, "string");
      }
    }
    assert.deepEqual(b.cameras.map(c => c.id), ["A", ...k.shot.cameras.map(c => c.id)]);
    assert.deepEqual(b.cuts[0], {t: 0, camera: "A"});
    for (let i = 1; i < b.cuts.length; i++) { assert.ok(b.cuts[i].t > b.cuts[i - 1].t); assert.ok(b.cameras.some(c => c.id === b.cuts[i].camera)); }
    for (const c of b.cameras) assert.ok(c.id === "A" || b.cuts.some(x => x.camera === c.id), `camera ${c.id} is used by the edit`);
    for (const c of b.cameras) {
      assert.equal(c.frames.length, n);
      for (const i of [0, Math.floor(n / 2), n - 1]) {
        const fr = c.frames[i], V = makeView(withCamera(k.shot, c.id), Math.min(f.duration, i / f.fps), 16 / 9, 1);
        const d = [fr.tx - fr.x, fr.th - fr.h, fr.ty - fr.y], len = Math.hypot(...d);
        assert.ok(len > 0.5);
        d.forEach((v, j) => assert.ok(Math.abs(v / len - V.fw[j]) < 0.01, "target lies along the view's forward axis"));
        assert.ok(Math.abs(fr.lens - V.c.lens) < 0.01);
      }
    }
  }
  // Asha walks: her hip moves between the first and last frame, and a seated Ravi stays low.
  const b = bakeShot(P, P.shots[0], 12), asha = b.actors[0].frames, ravi = b.actors[1].frames;
  assert.ok(Math.abs(asha[0].joints.hip[0] - asha[60].joints.hip[0]) > 3);
  assert.ok(ravi[0].joints.hip[1] < 0.6);
  // A camera pointing straight down still gets a usable target (not on top of the camera).
  const Q = scene(); Q.shots[0].cam.keys = [{t: 0, x: 0, y: 0, h: 5, lens: 24}]; Q.shots[0].aim = {mode: "point", charId: null, h: 0, lift: 0, keys: [{t: 0, x: 0, y: 0}]};
  const top = bakeShot(Q, Q.shots[0], 12).cameras[0].frames[0];
  assert.ok(Math.hypot(top.tx - top.x, top.ty - top.y) > 0.05 && top.th < top.h);
  // What only the painter's frame uses: a marker colour per actor, a flat colour per object, the room.
  const pb = bakeShot(exampleProject(), exampleProject().shots[0], 12);
  assert.deepEqual(pb.actors.map(a => a.paint), ["#e03131", "#1c7ed6"].slice(0, pb.actors.length));
  assert.ok(pb.props.every(p => /^#[0-9a-f]{6}$/.test(p.paint)));
  assert.ok(pb.room === null || (pb.room.x1 > pb.room.x0 && pb.room.y1 > pb.room.y0));
});

test("applyTake writes the camera, cameras and cuts into the scene and survives sanitizeProject", () => {
  const P = scene(), before = JSON.stringify(P.shots[0].chars), f = exploreTakes(P, 0);
  const multi = f.takes.find(k => k.shot.cameras.length >= 2);
  const sh = applyTake(P, 0, multi), clean = sanitizeProject(JSON.parse(JSON.stringify(P))).shots[0];
  assert.equal(sh, P.shots[0]);
  for (const k of ["cam", "aim", "camName", "cameras", "cuts"]) assert.deepEqual(clean[k], multi.shot[k], k);
  assert.equal(JSON.stringify(clean.chars), before);          // the blocking is untouched
  assert.equal(clean.takes.length, 0);                        // nothing rendered, nothing attached
  assert.deepEqual(bakeShot(P, clean, 12).cameras, multi.baked.cameras);

  multi.media = {cameras: {A: "T01/A.mp4"}, cut: `${multi.id}/cut.mp4`, sheet: `${multi.id}/sheet.jpg`, blend: `${multi.id}/take.blend`};
  applyTake(P, 0, multi); applyTake(P, 0, multi);             // applying twice does not attach the clip twice
  const again = sanitizeProject(JSON.parse(JSON.stringify(P))).shots[0];
  assert.deepEqual(again.takes, [{url: `media/takes/${P.shots[0].id}/${multi.id}/cut.mp4`, note: `Previs take ${multi.id}: ${multi.label}`, target: "", kind: "previs", pick: false, camera: "A"}]);

  // Trying another take replaces the previs clip instead of piling up, and leaves generated clips alone.
  P.shots[0].takes.push({url: "media/abc/clip.mp4", note: "generated", target: "", kind: "clip", pick: true, camera: "B"});
  const single = f.takes.find(k => !k.shot.cameras.length);
  single.media = {cameras: {A: `${single.id}/A.mp4`}, cut: `${single.id}/cut.mp4`, sheet: null, blend: null};
  applyTake(P, 0, single);
  assert.deepEqual([P.shots[0].cameras, P.shots[0].cuts], [[], []]);
  assert.deepEqual(P.shots[0].takes.map(k => [k.kind, k.url]), [["clip", "media/abc/clip.mp4"], ["previs", `media/takes/${P.shots[0].id}/${single.id}/cut.mp4`]]);
  single.media.cut = null; applyTake(P, 0, single);
  assert.deepEqual(P.shots[0].takes.map(k => k.kind), ["clip"], "a take with no render leaves no previs behind");
  assert.throws(() => applyTake(P, 0, {id: "T09"}), /no shot data/);
  // A media path from a foreign takes file cannot point outside the shot's takes folder.
  for (const cut of ["../../x/cut.mp4", "T01/../../cut.mp4", "/etc/passwd", "T01/sub/cut.mp4", "cut.mp4"]) {
    const before = JSON.stringify(P);
    assert.throws(() => applyTake(P, 0, {...single, media: {cut}}), /media path that cannot be used/, cut);
    assert.equal(JSON.stringify(P), before, "nothing is applied when the path is refused");
  }
  assert.throws(() => applyTake(P, 0, {...single, id: "../T01", media: {cut: "T01/cut.mp4"}}), /cannot be used/);
  assert.ok(takeIdOk("T01") && takeIdOk("run-2_T03") && !takeIdOk("../x") && !takeIdOk("") && !takeIdOk("a/b") && !takeIdOk(7));
});

test("using a take can be undone: the shot's own camera, cameras and cuts come back", () => {
  const P = scene(), sh = P.shots[0], f = exploreTakes(P, 0, {blocking: true});
  sh.cameras = sanitizeProject({shots: [{...sh, cameras: coverageSet(sh, AR)}]}).shots[0].cameras; sh.cuts = [{t: 1, camera: "B"}, {t: 2, camera: "C"}, {t: 3, camera: "A"}];
  const mine = JSON.stringify([sh.cam, sh.aim, sh.cameras, sh.cuts]), chars = JSON.stringify(sh.chars);
  assert.throws(() => undoTake(P, 0, f), /nothing to undo/);
  const single = f.takes.find(k => !k.shot.cameras.length && k.parts.blocking === AS_BLOCKED), other = f.takes.find(k => k !== single && k.parts.blocking === AS_BLOCKED);
  assert.deepEqual(rememberBefore(f, sh, single), {cameras: 4, cuts: 3, blocking: false}, "says what is about to be replaced");
  applyTake(P, 0, single); markPicked(f, single.id);
  assert.deepEqual(sh.cameras, []);
  // Trying a second take straight after keeps the first snapshot: the creator's work, not the first take.
  rememberBefore(f, sh, other); applyTake(P, 0, other); markPicked(f, other.id);
  assert.equal(JSON.stringify([f.before.cam, f.before.aim, f.before.cameras, f.before.cuts]), mine);
  // A take that changes the blocking adds the blocking to the snapshot.
  const mir = f.takes.find(k => /mirrored/.test(k.parts.blocking));
  assert.equal(rememberBefore(f, sh, mir).blocking, true); applyTake(P, 0, mir); markPicked(f, mir.id);
  assert.notEqual(JSON.stringify(sh.chars), chars);
  mir.media = {cut: `${mir.id}/cut.mp4`}; applyTake(P, 0, mir);
  undoTake(P, 0, f);
  assert.equal(JSON.stringify([sh.cam, sh.aim, sh.cameras, sh.cuts]), mine);
  assert.equal(JSON.stringify(sh.chars), chars);
  assert.deepEqual(sh.takes, [], "the previs clip goes with it");
  assert.ok(f.takes.every(k => !k.picked) && !("before" in f));
  // If the creator changed the camera after a pick, the next pick remembers that newer camera.
  rememberBefore(f, sh, single); applyTake(P, 0, single); markPicked(f, single.id);
  sh.cam.keys[0].x = 3.33;
  rememberBefore(f, sh, other);
  assert.equal(f.before.cam.keys[0].x, 3.33);
});

test("exploring again keeps the take in use and kept takes, and never reuses an id", () => {
  const P = scene(), sh = P.shots[0], first = exploreTakes(P, 0, {count: 4});
  assert.equal(nextTakeNumber(null, sh), 1);
  for (const k of first.takes) k.media = {cameras: {A: `${k.id}/A.mp4`}, cut: `${k.id}/cut.mp4`, sheet: `${k.id}/sheet.jpg`, blend: null};
  rememberBefore(first, sh, first.takes[2]); applyTake(P, 0, first.takes[2]); markPicked(first, "T03");
  reviewTake(first, "T01", "keep", "good", "you"); reviewTake(first, "T02", "drop", "", "you");
  assert.equal(nextTakeNumber(first, sh), 5);
  const fresh = exploreTakes(P, 0, {count: 3, firstId: nextTakeNumber(first, sh)}), {file, remove} = mergeTakes(first, fresh, sh);
  assert.deepEqual(file.takes.map(k => k.id), ["T01", "T03", "T05", "T06", "T07"]);
  assert.deepEqual(remove, ["T02", "T04"], "only the takes nobody chose lose their folders");
  const kept = file.takes.find(k => k.id === "T03");
  assert.ok(kept.picked && kept.media.cut === "T03/cut.mp4" && file.before, "the pick, its clip and the undo snapshot survive");
  assert.equal(sh.takes[0].url, `media/takes/${sh.id}/${kept.media.cut}`, "the clip the scene points at is still that take's clip");
  assert.equal(file.takes.find(k => k.id === "T01").review.note, "good");
  assert.equal(file.lastTake, 7);
  // At another size they are still carried, and each says what it was made at.
  const big = exploreTakes(P, 0, {count: 2, width: 1280, firstId: nextTakeNumber(file, sh)}), m2 = mergeTakes(file, big, sh);
  assert.deepEqual(m2.file.takes.map(k => [k.id, k.made && k.made.width]), [["T01", 640], ["T03", 640], ["T08", undefined], ["T09", undefined]]);
  assert.deepEqual(m2.remove, ["T05", "T06", "T07"]);
  assert.equal(nextTakeNumber({takes: [], lastTake: 2}, sh), 4, "an attached T03 counts even when the file forgot it");
  assert.deepEqual(mergeTakes(null, exploreTakes(P, 0, {count: 2}), {id: sh.id, takes: []}).remove, []);
});

test("applyTake brings the blocking along only when the take changed it", () => {
  const P = scene(), f = exploreTakes(P, 0, {blocking: true}), mir = f.takes.find(k => /mirrored/.test(k.parts.blocking));
  applyTake(P, 0, mir);
  const clean = sanitizeProject(JSON.parse(JSON.stringify(P))).shots[0];
  assert.deepEqual(clean.chars, mir.shot.chars); assert.deepEqual(clean.props, mir.shot.props);
  assert.equal(clean.lines.length, 1);                        // dialogue stays
});

test("reviewTake and markPicked change the takes file object", () => {
  const f = exploreTakes(scene(), 0);
  assert.equal(reviewTake(f, "T02", "keep", "Faces read well", "agent:review"), f.takes[1]);
  assert.deepEqual(f.takes[1].review, {verdict: "keep", note: "Faces read well", by: "agent:review"});
  reviewTake(f, "T03", "drop", "Asha leaves frame"); assert.equal(f.takes[2].review.verdict, "drop");
  reviewTake(f, "T03", null); assert.deepEqual(f.takes[2].review, {verdict: null, note: "", by: ""});
  assert.throws(() => reviewTake(f, "T02", "maybe"), /keep.*drop/);
  assert.throws(() => reviewTake(f, "T99", "keep"), /no take T99.*T01/);
  markPicked(f, "T02"); markPicked(f, "T04");
  assert.deepEqual(f.takes.map(k => k.picked), [false, false, false, true, false, false]);
  assert.throws(() => markPicked(f, "nope"), /no take/);
});

test("store: takes files are written atomically beside the scene and read back", () => {
  const file = tmpScene(), dir = path.dirname(file);
  assert.equal(takesPath(file, "abc_1"), path.join(dir, "media", "takes", "abc_1", "takes.json"));
  assert.throws(() => takesPath(file, "../x"), /folder name/);
  assert.equal(readTakes(file, "abc_1"), null);
  const out = writeTakes(file, "abc_1", {schema: TAKES_SCHEMA, takes: []});
  assert.equal(out, takesPath(file, "abc_1"));
  assert.deepEqual(readTakes(file, "abc_1"), {schema: TAKES_SCHEMA, takes: []});
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ["takes.json"]);            // no temp file left behind
});

test("locks: one holder at a time, stale locks are taken over, and takes.json is updated in one locked step", () => {
  const file = tmpScene(), lock = path.join(path.dirname(file), "x.lock");
  assert.equal(tryLock(lock), true); assert.equal(tryLock(lock), false, "a second taker is refused");
  assert.deepEqual(lockHolders(lock), [process.pid]);
  lockAdd(lock, 999999999); assert.deepEqual(lockHolders(lock), [process.pid], "a pid that is not running does not hold it");
  unlock(lock); assert.equal(fs.existsSync(lock), false);
  // A lock whose owner died is stale once it has settled.
  fs.writeFileSync(lock, "999999999\n"); const old = new Date(Date.now() - 60000); fs.utimesSync(lock, old, old);
  assert.equal(tryLock(lock), true); unlock(lock);
  // Another live process holds it (this test's parent): we cannot take it, and unlock does not remove someone else's lock.
  fs.writeFileSync(lock, process.ppid + "\n"); fs.utimesSync(lock, old, old);
  assert.equal(tryLock(lock), false); unlock(lock); assert.equal(fs.existsSync(lock), true);

  writeTakes(file, "s1", {schema: TAKES_SCHEMA, takes: [{id: "T01", review: {verdict: null, note: "", by: ""}, media: {cut: null}}]});
  const tl = takesPath(file, "s1") + ".lock";
  // What Blender wrote between an earlier read and this write is kept, because the read happens inside the lock.
  const stale = readTakes(file, "s1");
  const blender = readTakes(file, "s1"); blender.takes[0].media.cut = "T01/cut.mp4"; writeTakes(file, "s1", blender);
  const out = updateTakes(file, "s1", f => { reviewTake(f, "T01", "keep", "nice", "you"); });
  assert.equal(stale.takes[0].media.cut, null);
  assert.deepEqual([out.takes[0].media.cut, out.takes[0].review.verdict], ["T01/cut.mp4", "keep"]);
  assert.deepEqual(readTakes(file, "s1"), out); assert.equal(fs.existsSync(tl), false);
  assert.throws(() => updateTakes(file, "s1", () => { throw new Error("boom"); }), /boom/); assert.equal(fs.existsSync(tl), false, "the lock is released when the change fails");
  assert.equal(updateTakes(file, "s1", () => false).takes[0].review.note, "nice");
  fs.writeFileSync(tl, process.ppid + "\n");
  assert.throws(() => updateTakes(file, "s1", f => { f.x = 1; }, 150), /busy in another window or agent/);
  assert.equal(readTakes(file, "s1").x, undefined); fs.unlinkSync(tl);
  // Two writers of scene.json no longer share one temp file name.
  saveScene(file, exampleProject());
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(n => n.endsWith(".tmp")), []);
});

test("only one render at a time across processes: a second explore is refused and changes nothing", async () => {
  const file = tmpScene(), P = loadScene(file), id = P.shots[0].id, lock = renderLockPath(), fakeCli = path.join(path.dirname(file), "cli.py"); fs.writeFileSync(fakeCli, "");
  await runTakes({sceneFile: file, shot: 1, count: 2, render: false});
  const before = fs.readFileSync(takesPath(file, id), "utf8");
  // Another process (stood in for by this test's parent, which is alive) is rendering.
  fs.mkdirSync(path.dirname(lock), {recursive: true}); fs.writeFileSync(lock, process.ppid + "\n");
  await assert.rejects(runTakes({sceneFile: file, shot: 1, count: 3, quiet: true}), new RegExp(BUSY.slice(0, 40)));
  assert.equal(fs.readFileSync(takesPath(file, id), "utf8"), before, "the refused run did not replace the takes");
  // Exploring without rendering is refused too: it would delete the folders Blender is writing into.
  await assert.rejects(runTakes({sceneFile: file, shot: 1, count: 3, render: false}), new RegExp(BUSY.slice(0, 40)));
  assert.equal(fs.readFileSync(takesPath(file, id), "utf8"), before, "the refused no-render run did not replace the takes");
  await assert.rejects(renderTakes(takesPath(file, id), {blender: process.execPath, cli: fakeCli, quiet: true}), /already being rendered by another window or agent/);
  fs.unlinkSync(lock);
  // Our own failed render gives the lock back, so the next one can start.
  await assert.rejects(renderTakes(takesPath(file, id), {blender: process.execPath, cli: fakeCli, quiet: true}), /exit code/);
  assert.equal(fs.existsSync(lock), false);
  await assert.rejects(runTakes({sceneFile: file, shot: 1, count: 2, quiet: true, blender: "/nonexistent/blender"}), /Blender was not found/);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(tryLock(lock), true); unlock(lock);
});

test("explore, pick, explore again: the clip the scene points at is still the picked take's clip, and undo restores the shot", async () => {
  const file = tmpScene(), P0 = loadScene(file), sh0 = P0.shots[0], dir = path.dirname(takesPath(file, sh0.id));
  const mine = JSON.stringify([sh0.cam, sh0.aim, sh0.cameras, sh0.cuts]);
  await runTakes({sceneFile: file, shot: 1, count: 4, render: false});
  // Stand in for Blender: every take gets its files, each holding its own label.
  updateTakes(file, sh0.id, f => { for (const k of f.takes) { fs.mkdirSync(path.join(dir, k.id), {recursive: true}); fs.writeFileSync(path.join(dir, k.id, "cut.mp4"), k.label); k.media = {cameras: {A: `${k.id}/A.mp4`}, cut: `${k.id}/cut.mp4`, sheet: `${k.id}/sheet.jpg`, blend: null}; } });
  const r = pickTake({sceneFile: file, shot: 1, take: "t03"});
  assert.equal(r.take.id, "T03"); assert.deepEqual(r.replaced, {cameras: 0, cuts: 0, blocking: false});
  const url = loadScene(file).shots[0].takes[0].url, label = r.take.label;
  assert.equal(url, `media/takes/${sh0.id}/T03/cut.mp4`);
  const f2 = await runTakes({sceneFile: file, shot: 1, count: 4, render: false});
  assert.deepEqual(f2.takes.map(k => k.id), ["T03", "T05", "T06", "T07", "T08"], "new ids, and the take in use is carried over");
  assert.equal(fs.readFileSync(path.join(path.dirname(file), url), "utf8"), label, "the attached clip is still the picked take's clip");
  assert.equal(f2.takes[0].label, label); assert.ok(f2.takes[0].picked);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["T03", "takes.json"], "folders of takes that were let go are removed");
  assert.equal(loadScene(file).shots[0].takes[0].note, `Previs take T03: ${label}`.slice(0, 200));
  const u = undoPick({sceneFile: file, shot: 1}), sh = loadScene(file).shots[0];
  assert.equal(JSON.stringify([sh.cam, sh.aim, sh.cameras, sh.cuts]), mine); assert.deepEqual(sh.takes, []);
  assert.ok(u.file.takes.every(k => !k.picked) && !readTakes(file, sh0.id).before);
  assert.throws(() => undoPick({sceneFile: file, shot: 1}), /nothing to undo/);
  // the CLI's --undo
  pickTake({sceneFile: file, shot: 1, take: "T05"});
  const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "takes.js"), file, "--shot", "1", "--undo"], {encoding: "utf8"});
  assert.match(out, /has its own camera and cuts back/);
  assert.equal(JSON.stringify([loadScene(file).shots[0].cam, loadScene(file).shots[0].cuts]), JSON.stringify([sh0.cam, sh0.cuts]));
});

test("runTakes and the CLI write takes.json without rendering; a missing Blender fails with a clear message", async () => {
  const file = tmpScene(), P = JSON.parse(fs.readFileSync(file, "utf8"));
  const f = await runTakes({sceneFile: file, shot: P.shots[1].id, count: 4, render: false});
  assert.equal(f.takes.length, 4); assert.equal(f.shotId, P.shots[1].id);
  assert.deepEqual(readTakes(file, P.shots[1].id), JSON.parse(JSON.stringify(f)));
  assert.equal(shotIndex(P, "1"), 0); assert.equal(shotIndex(P, 2), 1); assert.throws(() => shotIndex(P, "5"), /not found.*1 to 2/);
  await assert.rejects(runTakes({sceneFile: path.join(path.dirname(file), "none.json"), shot: 1, render: false}), /No scene file/);

  const out = execFileSync(process.execPath, [path.join(ROOT, "scripts", "takes.js"), file, "--shot", "1", "--count", "3", "--blocking", "--no-render"], {encoding: "utf8"});
  assert.match(out, /4 takes of "Asha walks in".*not rendered/); assert.match(out, /T04/);   // three camera takes and the mirrored staging on top
  const onDisk = readTakes(file, P.shots[0].id);
  assert.equal(onDisk.takes.length, 4); assert.ok(onDisk.takes.some(k => k.parts.blocking !== AS_BLOCKED));

  // --pick writes that take into the scene and marks it, without rendering (the Blender panel calls this)
  const run = (...a) => execFileSync(process.execPath, [path.join(ROOT, "scripts", "takes.js"), file, ...a], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]});
  assert.match(run("--shot", "1", "--pick", "T02"), /Take T02 .* is now shot "Asha walks in"/);
  const after = JSON.parse(fs.readFileSync(file, "utf8")).shots[0], picked = readTakes(file, P.shots[0].id);
  assert.deepEqual(after.cam, onDisk.takes[1].shot.cam); assert.deepEqual(after.cuts, onDisk.takes[1].shot.cuts);
  assert.deepEqual(picked.takes.map(k => k.picked), [false, true, false, false]);
  assert.throws(() => run("--shot", "1", "--pick", "T09"), /Take "T09" was not found.*T01, T02, T03, T04/s);
  fs.rmSync(path.dirname(takesPath(file, P.shots[1].id)), {recursive: true});
  assert.throws(() => run("--shot", "2", "--pick", "T01"), /no takes yet/);

  const tp = takesPath(file, P.shots[0].id), fakeCli = path.join(path.dirname(file), "cli.py"); fs.writeFileSync(fakeCli, "");
  await assert.rejects(renderTakes(tp, {blender: "/nonexistent/blender", cli: fakeCli, quiet: true}), /Blender was not found at "\/nonexistent\/blender".*--blender/s);
  await assert.rejects(renderTakes(tp, {cli: path.join(path.dirname(file), "missing.py"), quiet: true}), /not rendered.*missing/s);
  await assert.rejects(renderTakes(tp, {blender: process.execPath, cli: fakeCli, quiet: true}), /exit code/);
});

test("safeTakes drops takes with camera ids outside A-E and media paths that leave the take folder", async () => {
  const {safeTakes} = await import("../src/core/takes.js");
  const P = scene(), f = exploreTakes(P, 0, {count: 3});
  f.takes[0].baked.cameras[0].id = "/tmp/outside/x";                         // would send Blender's output anywhere
  f.takes[1].baked.cuts[0].camera = "../../pwn";
  f.takes[2].media = {cameras: {A: "T03/A.mp4", "<img src=x onerror=alert(1)>": "T03/B.mp4"}, cut: "T03/cut.mp4", sheet: "../../../../home/u/.ssh/id_rsa", blend: "/etc/passwd"};
  f.takes[2].label = "x".repeat(5000);
  const out = safeTakes(f);
  assert.deepEqual(out.takes.map(k => k.id), ["T03"]);
  assert.deepEqual(out.takes[0].media, {cameras: {A: "T03/A.mp4"}, cut: "T03/cut.mp4", sheet: null, blend: null});
  assert.ok(out.takes[0].label.length <= 200);
  assert.equal(safeTakes(null), null);
  // readTakes applies it, so the server, the MCP server, metrics and the CLI never see the bad takes.
  const file = tmpScene(), id = loadScene(file).shots[0].id;
  writeTakes(file, id, f);
  assert.deepEqual(readTakes(file, id).takes.map(k => k.id), ["T03"]);
});

test("picking a plain take after a staging variant puts the shot's own blocking back", () => {
  const file = tmpScene(), P = loadScene(file), id = P.shots[0].id, f = exploreTakes(P, 0, {blocking: true});
  writeTakes(file, id, f);
  const mir = f.takes.find(k => /mirrored/.test(k.parts.blocking)), plain = f.takes.find(k => k.parts.blocking === AS_BLOCKED);
  pickTake({sceneFile: file, shot: id, take: mir.id});
  assert.deepEqual(loadScene(file).shots[0].chars, mir.shot.chars);
  pickTake({sceneFile: file, shot: id, take: plain.id});
  const sh = loadScene(file).shots[0];
  assert.deepEqual(sh.chars, plain.shot.chars); assert.deepEqual(sh.props, plain.shot.props);
});

test("edits made after picking a staging variant are never lost by the next pick", () => {
  const setup = () => {
    const file = tmpScene(), P = loadScene(file), id = P.shots[0].id, f = exploreTakes(P, 0, {blocking: true});
    writeTakes(file, id, f);
    const mir = f.takes.find(k => /mirrored/.test(k.parts.blocking)), plain = f.takes.find(k => k.parts.blocking === AS_BLOCKED);
    pickTake({sceneFile: file, shot: id, take: mir.id});
    return {file, id, mir, plain};
  };
  const edit = (file, fn) => { const P = loadScene(file); fn(P.shots[0]); saveScene(file, P); return loadScene(file).shots[0]; };

  // An actor moved, the camera untouched: that blocking is the creator's own now, and a plain take films it.
  let s = setup();
  const moved = edit(s.file, sh => { sh.chars[0].keys[0].x += 0.5; }).chars;
  pickTake({sceneFile: s.file, shot: s.id, take: s.plain.id});
  assert.deepEqual(loadScene(s.file).shots[0].chars, moved);

  // The same edit, then the variant again, then a plain take: back to the edited blocking, not the older one.
  s = setup();
  const again = edit(s.file, sh => { sh.chars[0].keys[0].x += 0.5; }).chars;
  pickTake({sceneFile: s.file, shot: s.id, take: s.mir.id});
  assert.deepEqual(loadScene(s.file).shots[0].chars, s.mir.shot.chars);
  pickTake({sceneFile: s.file, shot: s.id, take: s.plain.id});
  assert.deepEqual(loadScene(s.file).shots[0].chars, again);

  // Only the camera changed: the staging is still the variant's, so a plain take puts the shot's own blocking back.
  s = setup();
  edit(s.file, sh => { sh.cam.keys[0].x += 0.4; });
  pickTake({sceneFile: s.file, shot: s.id, take: s.plain.id});
  assert.deepEqual(loadScene(s.file).shots[0].chars, s.plain.shot.chars);
});

test("a render prints one line per take, not Blender's own log, even when lines arrive in pieces", () => {
  const got = [], show = progressLines(l => got.push(l));
  show("Fra:1 Mem:20M\nTAKE T01 do"); show("ne in 9s with CYCLES\nSaved: x.png\n"); show("TAKES rendered 1, failed 0, 9.0s\n");
  assert.deepEqual(got, ["TAKE T01 done in 9s with CYCLES", "TAKES rendered 1, failed 0, 9.0s"]);
});

test("exploring again at another size keeps the undo snapshot of the take in use", () => {
  const P = scene(), sh = P.shots[0], first = exploreTakes(P, 0, {count: 3}), own = JSON.stringify(sh.cam);
  for (const k of first.takes) k.media = {cameras: {A: `${k.id}/A.mp4`}, cut: `${k.id}/cut.mp4`, sheet: `${k.id}/sheet.jpg`, blend: null};
  rememberBefore(first, sh, first.takes[1]); applyTake(P, 0, first.takes[1]); markPicked(first, "T02");
  const big = exploreTakes(P, 0, {count: 2, width: 1280, firstId: nextTakeNumber(first, sh)}), {file} = mergeTakes(first, big, sh);
  assert.ok(file.before, "the snapshot survives the change of size");
  rememberBefore(file, sh, file.takes[1]); applyTake(P, 0, file.takes[1], file.before); markPicked(file, file.takes[1].id);
  assert.ok(!file.before.pick, "the old pick is only needed until the next one");
  undoTake(P, 0, file);
  assert.equal(JSON.stringify(P.shots[0].cam), own, "undo still brings back the creator's own camera");
});

test("an actor's own body never hides their own head, even when the actor comes from the shot the copy was made of", () => {
  const src = fs.readFileSync(new URL("../src/core/takes.js", import.meta.url), "utf8"), body = /^function hidden\([\s\S]*?\n\}\n/m.exec(src)[0];
  const hidden = new Function("rad", "charPos", "held", "TOP", body + "return hidden;")(d => d * Math.PI / 180, c => c.keys[0], ks => ks[0], () => 1.25);
  const who = {id: "a", keys: [{t: 0, x: 0, y: 0, pose: "crouch"}]}, cam = {x: 0, y: 3, h: 1.4}, head = [0, 1, -0.25];
  assert.equal(hidden({props: [], chars: [JSON.parse(JSON.stringify(who))]}, cam, head, who, 0), false);
  assert.equal(hidden({props: [], chars: [{...who, id: "b"}]}, cam, head, who, 0), true, "another actor there still does");
});

import test from "node:test";
import assert from "node:assert/strict";
import {exampleProject, sanitizeProject, emptyProject} from "../src/core/project.js";
import {camAt, charAt, charPos, setKey, sampler, simplify, retime, keysOf} from "../src/core/sampling.js";
import {joints, OPENPOSE_ORDER} from "../src/core/figure.js";
import {makeView, frameSubject, applyFraming, poseFrame, onScreen, inPicture, seenFromBehind, whereInPicture, facingCamera, figureBox, paintColour, PAINT_COLOURS, roomOf, wallColour, propColour, propSeen} from "../src/core/camera.js";
import {framing, cameraMove, blockingLine, shotPrompt} from "../src/core/describe.js";
import {formatPrompt, exportJSON, tracks, poseFrames, wanFrames, exportSize, TARGETS} from "../src/core/adapters.js";
import {checkScene} from "../src/core/continuity.js";
import {draftFromScript, parseScript} from "../src/core/draft.js";
import {applyNote, setDuration} from "../src/core/notes.js";
import {aspectOf} from "../src/core/util.js";

const AR = 16 / 9;

test("sanitize accepts the example and repairs junk", () => {
  const p = sanitizeProject(exampleProject());
  assert.equal(p.shots.length, 2);
  assert.throws(() => sanitizeProject({shots: []}));
  const junk = sanitizeProject({shots: [{duration: "abc", chars: [{name: 5, keys: [{t: 9, x: 999, y: null, pose: "fly"}]}], cam: null, aim: {mode: "weird"}, lines: [{text: ""}, {t: 99, who: "A", text: "hi"}], takes: [{url: "javascript:alert(1)"}, {url: "https://example.com/a.mp4"}]}]});
  const s = junk.shots[0];
  assert.equal(s.duration, 5);
  assert.equal(s.chars[0].keys[0].t, 0);
  assert.ok(s.chars[0].keys[0].x <= 7.5);
  assert.equal(s.chars[0].keys[0].pose, "stand");
  assert.equal(s.cam.keys.length, 1);
  assert.equal(s.aim.mode, "point");
  assert.equal(s.lines.length, 1);
  assert.equal(s.lines[0].t, 5);
  assert.equal(s.takes.length, 1);
});

test("version 0.1 scenes still load", () => {
  const old = {schema: "rehearsal-studio/0.1", title: "Old", aspect: "9:16", shots: [{id: "a", name: "S", duration: 4, script: "x", look: "", chars: [{id: "c", name: "Z", color: "#e03131", keys: [{t: 0, x: 0, y: 0, pose: "sit", look: "cam"}]}], props: [], cam: {ease: true, keys: [{t: 0, x: 0, y: 4, h: 1.5, lens: 35}]}, aim: {mode: "char", charId: "c", h: 1.2, keys: [{t: 0, x: 0, y: 0}]}}]};
  const p = sanitizeProject(old);
  assert.equal(p.aspect, "9:16");
  assert.equal(p.shots[0].cam.roll, 0);
  assert.deepEqual(p.shots[0].lines, []);
});

test("sampling interpolates and holds", () => {
  const sh = exampleProject().shots[0], asha = sh.chars[0];
  assert.deepEqual(charPos(asha, 0), {x: -4.6, y: -2.2});
  const mid = charAt(sh, asha, 1.75);
  assert.ok(mid.moving && mid.speed > 1 && mid.speed < 2);
  assert.equal(charAt(sh, asha, 4.5).pose, "talk");
  assert.ok(!charAt(sh, asha, 4.5).moving);
  const c = camAt(sh, 5);
  assert.ok(Math.abs(c.y - 3.4) < 1e-9);
});

test("setKey creates and updates, simplify thins a straight line", () => {
  const sh = exampleProject().shots[0], sel = {type: "char", id: sh.chars[1].id}, keys = keysOf(sh, sel);
  assert.equal(setKey(keys, 2, {x: 3}, sampler(sh, sel)), true);
  assert.equal(setKey(keys, 2.01, {x: 3.5}, sampler(sh, sel)), false);
  assert.equal(keys.length, 2);
  assert.equal(keys[1].pose, "sit");
  const line = [];
  for (let i = 0; i <= 40; i++) line.push({t: i / 20, x: i * 0.1, y: 0, pose: "stand", look: "travel"});
  simplify(line, 0, 2, "char");
  assert.equal(line.length, 2);
  retime(line, 2, 5);
  assert.equal(line[1].t, 4);
});

test("figure has every OpenPose joint in every pose", () => {
  for (const pose of ["stand", "sit", "crouch", "kneel", "lie", "talk", "point", "wave", "armsup", "carry"]) {
    for (const moving of [false, true]) {
      const J = joints({x: 0, y: 0, face: 0.3, pose, moving, speed: 1.2, dist: 0.7}, 1.1);
      for (const k of OPENPOSE_ORDER) assert.ok(J[k] && J[k].every(Number.isFinite), `${pose} ${k}`);
    }
  }
});

test("camera projects the subject near the centre and framing sizes work", () => {
  const sh = exampleProject().shots[1];
  const s = onScreen(sh, 0, AR, 1.3, 1.0, 0.5);
  assert.ok(s.visible && Math.abs(s.u - 0.5) < 0.05 && Math.abs(s.v - 0.5) < 0.2);
  for (const size of ["wide", "full", "medium", "mcu", "close"]) {
    const copy = JSON.parse(JSON.stringify(sh));
    assert.ok(applyFraming(copy, 0, size, AR, copy.chars[1].id));
    const got = framing(copy, 0, AR).sizeKey;
    assert.equal(got, size, `asked ${size}, got ${got}`);
  }
  assert.equal(frameSubject({...sh, chars: []}, 0, "close", AR), null);
  const V = makeView({...sh, cam: {...sh.cam, roll: 20, shake: 1}}, 1, 1280, 720);
  assert.ok(V.toCam([0, 1, 0]).every(Number.isFinite));
  assert.equal(poseFrame(sh, 0, 1280, 720)[0].keypoints.length, 18);
});

test("descriptions read sensibly", () => {
  const p = exampleProject(), sh = p.shots[0];
  assert.match(cameraMove(sh), /pushes in/);
  assert.match(blockingLine(sh, sh.chars[0], AR), /^Asha: starts standing/);
  assert.match(blockingLine(sh, sh.chars[1], AR), /holds position/);
  const text = shotPrompt(p, sh, 0);
  for (const part of ["SHOT 1", "FRAMING", "CAMERA", "BLOCKING", "DIALOGUE", "ONE-PARAGRAPH PROMPT"]) assert.ok(text.includes(part), part);
});

test("adapters produce a prompt for every target, and valid JSON", () => {
  const p = exampleProject();
  for (const t of Object.keys(TARGETS)) assert.ok(formatPrompt(p, p.shots[0], 0, t).length > 60, t);
  assert.match(formatPrompt(p, p.shots[0], 0, "wan"), /81 frames at 16 fps/);
  assert.equal(wanFrames(5, 16), 81);
  assert.deepEqual(exportSize(p), [1280, 720]);
  assert.deepEqual(exportSize({aspect: "9:16"}), [720, 1280]);
  const j = JSON.parse(exportJSON(p));
  assert.equal(j.shots[0].samples_4hz.length, 21);
  assert.equal(tracks(p, p.shots[0], 16).length, 81);
  assert.equal(poseFrames(p, p.shots[1], 8).frames.length, 33);
  assert.ok(Math.abs(aspectOf(p) - 16 / 9) < 1e-9);
});

test("continuity: the example is clean, and a crossed line is caught", () => {
  const p = sanitizeProject(exampleProject());
  assert.deepEqual(checkScene(p, "generic").filter(i => i.level === "warn"), []);
  p.shots[1].cam.keys[0].y = -3;                                 // jump to the far side of the two actors
  assert.ok(checkScene(p, "generic").some(i => i.code === "line-cross"));
  p.shots[1].chars[0].keys[0].x = 4;
  assert.ok(checkScene(p, "generic").some(i => i.code === "position-jump"));
  p.shots[0].duration = 9;
  assert.ok(checkScene(p, "wan").some(i => i.code === "too-long"));
});

test("script drafting makes a master and singles", () => {
  const text = "INT. OFFICE - NIGHT\nAsha enters and stops at the table.\nASHA: You said the offer was real.\nRAVI: It was. Yesterday.\nRavi stands.\nASHA\n(quietly)\nThen why are you still here?";
  const {beats} = parseScript(text);
  assert.deepEqual(beats.map(b => b.type), ["action", "line", "line", "action", "line"]);
  const p = draftFromScript(text);
  assert.equal(p.shots.length, 5);
  assert.equal(p.shots[0].chars.length, 2);
  assert.ok(p.shots[0].chars[0].keys.length >= 2, "Asha walks in");
  assert.equal(p.shots[1].lines[0].who, "Asha");
  assert.equal(p.shots[1].aim.mode, "char");
  assert.ok(!checkScene(p, "generic").some(i => i.code === "line-cross"), "drafted shots hold the line");
  assert.equal(draftFromScript("").shots.length, 1);
});

test("director's notes edit the shot and report what they did", () => {
  const p = sanitizeProject(exampleProject()), sh = p.shots[0], h0 = sh.cam.keys[0].h;
  let r = applyNote(p, 0, "camera lower. Ravi stands at 2s. make the shot 6 seconds long", 0, AR);
  assert.equal(r.changes.length, 3); assert.equal(r.unknown.length, 0);
  assert.ok(sh.cam.keys[0].h < h0);
  assert.equal(sh.chars[1].keys.find(k => k.t === 2).pose, "stand");
  assert.equal(sh.duration, 6);
  r = applyNote(p, 0, "close-up on Ravi", 0, AR);
  assert.equal(framing(sh, 0, AR).sizeKey, "close");
  r = applyNote(p, 0, "Ravi walks to the table", 1, AR);
  assert.match(r.changes[0], /walks/);
  r = applyNote(p, 0, "Asha exits right", 0, AR);
  assert.ok(sh.chars[0].keys[sh.chars[0].keys.length - 1].x > 6);
  r = applyNote(p, 0, "handheld; dutch angle; use 85mm; orbit left 30", 0, AR);
  assert.equal(r.changes.length, 4);
  assert.equal(sh.cam.keys[0].lens, 85);
  r = applyNote(p, 0, "do something magical", 0, AR);
  assert.deepEqual(r.changes, []); assert.equal(r.unknown.length, 1);
  assert.equal(setDuration(sh, 2), 2);
  assert.ok(sh.chars.every(c => c.keys.every(k => k.t <= 2)));
  sanitizeProject(p);
  assert.equal(emptyProject("1:1").aspect, "1:1");
});

test("takes accept local studio media paths and keep pick and kind", () => {
  const base = exampleProject();
  base.channel = "mychannel";
  base.shots[0].takes = [
    {url: "media/shot-1/take-1.mp4", note: "LTX layout", target: "ltx", kind: "clip", pick: true},
    {url: "media/../secret.txt"}, {url: "/etc/passwd"}, {url: "file:///x.mp4"}, {url: "media/a b.mp4"},
    {url: "https://example.com/a.mp4", kind: "weird"}
  ];
  const p = sanitizeProject(base);
  assert.equal(p.channel, "mychannel");
  assert.equal(p.shots[0].takes.length, 2);
  assert.deepEqual(p.shots[0].takes[0], {url: "media/shot-1/take-1.mp4", note: "LTX layout", target: "ltx", kind: "clip", pick: true, camera: "A"});
  assert.equal(p.shots[0].takes[1].kind, "clip");
  assert.equal(p.shots[0].takes[1].pick, false);
  assert.equal(sanitizeProject(exampleProject()).channel, "");
});

test("inPicture lists the actors the camera sees and leaves out those behind it", () => {
  const P = exampleProject(), sh = P.shots[0], ar = 16 / 9;
  assert.deepEqual(inPicture(sh, 0, ar).map(c => c.name).sort(), sh.chars.map(c => c.name).sort());
  const away = JSON.parse(JSON.stringify(sh));
  away.aim = {mode: "point", charId: null, h: 1.3, lift: 0, keys: [{t: 0, x: 0, y: 30}]};
  for (const k of away.cam.keys) { k.x = 0; k.y = 9; }
  assert.deepEqual(inPicture(away, 0, ar), []);
});


test("who is who in the picture: side, pose, and who has the back to the camera", () => {
  const P = exampleProject(), sh = JSON.parse(JSON.stringify(P.shots[0])), ar = 16 / 9, [a, b] = sh.chars;
  a.keys = [{...a.keys[0], t: 0, x: 0, y: 0, pose: "stand", look: "cam"}]; b.keys = [{...b.keys[0], t: 0, x: 0.6, y: -3, pose: "sit", look: "cam"}];
  sh.aim = {mode: "point", charId: null, h: 1.3, lift: 0, keys: [{t: 0, x: 0, y: 0}]}; sh.cam.keys = [{...sh.cam.keys[0], t: 0, x: 0, y: 5, h: 1.5, lens: 35}];
  assert.equal(whereInPicture(sh, a, 0, ar), "the standing figure in the middle");
  assert.match(whereInPicture(sh, b, 0, ar), /^the seated figure /);
  assert.ok(facingCamera(sh, a, 0) > 0.9);
  assert.deepEqual(seenFromBehind(sh, ar, 0, sh.duration), []);
  a.keys[0].look = b.id;                                         // turns to the actor behind: back to the camera
  assert.ok(facingCamera(sh, a, 0) < -0.9);
  assert.deepEqual(seenFromBehind(sh, ar, 0, sh.duration), [a]);
  sh.cam.keys[0].y = 1.2;                                        // camera close behind the head
  assert.match(whereInPicture(sh, a, 0, ar) || "", /large and close to the camera/);
});

test("figureBox is the part of the picture an actor fills, and marker colours follow cast order", () => {
  const P = exampleProject(), sh = P.shots[0], ar = aspectOf(P), a = sh.chars[0];
  const box = figureBox(sh, a, 0, ar), J = joints(charAt(sh, a, 0), 0);
  assert.ok(box && box.every(v => v >= 0 && v <= 1) && box[2] > box[0] && box[3] > box[1]);
  const seen = Object.keys(J).map(k => onScreen(sh, 0, ar, J[k][0], J[k][1], J[k][2])).filter(s => s.visible);
  assert.ok(seen.length && seen.every(s => s.u >= box[0] && s.u <= box[2] && s.v >= box[1] && s.v <= box[3]), "every joint the camera sees is inside the box");
  const away = JSON.parse(JSON.stringify(sh)); away.cam.keys = [{t: 0, x: 0, y: 30, h: 1.5, lens: 35}]; away.aim = {mode: "free", h: 1.3, lift: 0, keys: [{t: 0, x: 0, y: 60}]};
  assert.equal(figureBox(away, away.chars[0], 0, ar), null, "nothing of an actor behind the camera is in the picture");
  assert.deepEqual(paintColour(0), {name: "red", hex: "#e03131"});
  assert.equal(paintColour(1).name, "blue");
  assert.equal(paintColour(PAINT_COLOURS.length).name, "red", "the palette repeats after its last colour");
  assert.equal(new Set(PAINT_COLOURS.map(c => c[0])).size, PAINT_COLOURS.length);
});

test("the painter's frame gets a room from the look words and the floor plan, and none out of doors", () => {
  const P = exampleProject(), sh = P.shots[0];
  sh.look = "A small office with dark teal walls.";
  const r = roomOf(P, sh), xs = sh.chars.flatMap(c => c.keys.map(k => k.x)), ys = sh.chars.flatMap(c => c.keys.map(k => k.y));
  assert.ok(r.x0 <= Math.min(...xs) && r.x1 >= Math.max(...xs) && r.y0 <= Math.min(...ys) && r.y1 >= Math.max(...ys), "everyone is inside the walls");
  const cams = [sh.cam, ...(sh.cameras || []).map(o => o.cam)].flatMap(c => c.keys);
  assert.ok(cams.length && cams.every(k => k.x > r.x0 && k.x < r.x1 && k.y > r.y0 && k.y < r.y1), "every camera stands inside the walls");
  assert.equal(r.h, 2.8); assert.equal(r.colour, wallColour("dark teal walls"));
  // An object counts as in the picture only when the camera can see where it stands.
  const ahead = {label: "Crate", x: 0, y: 0, w: 0.5, d: 0.5, h: 0.5, rot: 0}, c0 = sh.cam.keys[0];
  const behind = {...ahead, x: c0.x + (c0.x - 0) * 2, y: c0.y + (c0.y - 0) * 2};
  const aimed = {...sh, aim: {mode: "point", h: 0.3, lift: 0, keys: [{t: 0, x: 0, y: 0}]}};
  assert.equal(propSeen({...aimed, chars: [], props: []}, ahead, 0, 16 / 9), "clear"); assert.equal(propSeen({...aimed, chars: [], props: []}, behind, 0, 16 / 9), "none");
  const door = sh.props.find(p => /door/i.test(p.label));
  if (door) assert.ok([r.x0, r.x1].includes(door.x) || [r.y0, r.y1].includes(door.y), "a door at the edge sits in a wall");
  assert.notEqual(wallColour("dark teal walls"), wallColour("teal walls"));
  assert.equal(wallColour("nothing said"), "#77746e");
  assert.equal(roomOf(P, {...sh, look: "A forest at dawn."}), null);
  for (const look of ["Busy streets of Old Delhi at dusk.", "A temple courtyard in harsh noon sun.", "On a lake shore at dawn.", "A night market, neon signs.", "A village square.", "In the jungle.", "A railway platform in the rain.", "Snow on a balcony."])
    assert.equal(roomOf(P, {...sh, look}), null, look);
  for (const look of ["A small kitchen, a window onto the street.", "An office at night.", "", "Warm light.", "Teal walls, a worn dark-wood desk."])
    assert.ok(roomOf(P, {...sh, look}), look);
  assert.equal(propColour("Desk lamp"), "#d9a441"); assert.equal(propColour("Table"), "#7a5230"); assert.equal(propColour("Thing"), "#6e665c");
  // Shots that share the look and the objects share one room, so every angle of a location is the same room.
  const two = JSON.parse(JSON.stringify(P)); two.shots[0].look = sh.look; two.shots.push(JSON.parse(JSON.stringify(two.shots[0])));
  const twin = two.shots[two.shots.length - 1];
  twin.chars[0].keys = [{...twin.chars[0].keys[0], x: 5.5, y: 3.5}];
  assert.deepEqual(roomOf(two, two.shots[0]), roomOf(two, twin));
  assert.ok(roomOf(two, two.shots[0]).x1 >= 5.5);
});

test("an object hidden behind a person or another object is not counted as seen", () => {
  const P = exampleProject(), who = {...P.shots[0].chars[0], keys: [{t: 0, x: 0, y: 2, pose: "stand", face: 0}]}, ar = 16 / 9;
  const lamp = {label: "Desk lamp", x: 0, y: 0, w: 0.14, d: 0.14, h: 1.2, rot: 0}, desk = {label: "Desk", x: 0, y: 0, w: 1.2, d: 0.8, h: 0.75, rot: 0};
  const shot = (o = {}) => ({...P.shots[0], chars: [], props: [desk, lamp], cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: 0, y: 4, h: 1.4, lens: 35}]}, aim: {mode: "point", h: 1, lift: 0, keys: [{t: 0, x: 0, y: 0}]}, ...o});
  assert.equal(propSeen(shot(), lamp, 0, ar), "clear", "the part of a lamp below the desk top is not there to be hidden");
  assert.equal(propSeen(shot(), desk, 0, ar), "clear");
  assert.notEqual(propSeen(shot({chars: [who]}), lamp, 0, ar), "clear", "a lamp behind somebody's back");
  assert.equal(propSeen(shot({chars: [who]}), desk, 0, ar), "clear", "a desk wider than the person in front of it");
  const crate = {label: "Crate", x: 0, y: 2, w: 1.5, d: 0.3, h: 2.2, rot: 0};
  assert.equal(propSeen(shot({props: [desk, lamp, crate]}), lamp, 0, ar), "none");
  assert.equal(propSeen(shot({props: [desk, lamp, {...crate, label: "Window"}]}), lamp, 0, ar), "clear", "you see through a window");
  // Most of a big table is outside a close picture, but what shows fills it.
  assert.equal(propSeen(shot({props: [{...desk, w: 6, d: 3}], cam: {...shot().cam, keys: [{t: 0, x: 0, y: 2, h: 1.4, lens: 85}]}, aim: {...shot().aim, h: 0.75}}), {...desk, w: 6, d: 3}, 0, ar), "clear");
});

test("the 40-entry cap on a shot's media keeps the previs in use and picked clips, then the newest", () => {
  const base = exampleProject(), clip = n => ({url: `media/s/take-${n}.mp4`, kind: "clip", pick: n === 3});
  base.shots[0].takes = [...Array.from({length: 45}, (_, n) => clip(n)), {url: "media/takes/s/T01/cut.mp4", kind: "previs"}];
  const t = sanitizeProject(base).shots[0].takes;
  assert.equal(t.length, 40);
  assert.ok(t.some(k => k.kind === "previs"), "the previs in use stays");
  assert.ok(t.some(k => k.url.endsWith("take-3.mp4") && k.pick), "a picked clip stays");
  assert.ok(t.some(k => k.url.endsWith("take-44.mp4")) && !t.some(k => k.url.endsWith("take-0.mp4")), "the newest are kept");
});

test("a shot's room description longer than 300 characters is kept whole", () => {
  const P = emptyProject(), look = "A dim office at night. ".repeat(20) + "The door is shut.";
  P.shots[0].look = look;
  assert.equal(sanitizeProject(P).shots[0].look, look);
});

test("a null actor or prop entry is dropped instead of breaking the whole scene", () => {
  const raw = exampleProject(), n = raw.shots[0].chars.length, m = raw.shots[0].props.length;
  raw.shots[0].chars.unshift(null); raw.shots[0].props.push(null, "x");
  const p = sanitizeProject(raw);
  assert.equal(p.shots[0].chars.length, n);
  assert.equal(p.shots[0].props.length, m);
});

test("drafting keeps a pose in order with the entrance or exit around it", () => {
  const poses = text => draftFromScript(text).shots[0].chars[0].keys.map(k => k.pose);
  for (const text of ["Asha enters and sits down.\nASHA: Hello.", "Asha enters.\nAsha sits down.\nASHA: Hello."]) {
    const p = draftFromScript(text), keys = p.shots[0].chars[0].keys;
    assert.deepEqual(keys.map(k => k.pose), ["stand", "sit"], text);
    assert.equal(p.shots[1].chars[0].keys[0].pose, "sit", "the next shot opens as this one ended");
  }
  const out = draftFromScript("Ravi kneels and leaves.\nRAVI: Bye.").shots[0].chars[0].keys;
  assert.deepEqual(out.map(k => k.pose), ["stand", "kneel", "stand", "stand"]);
  assert.ok(out.slice(0, 3).every(k => k.x === 0) && out[3].x > 6, "he kneels at his mark, then walks out");
  assert.deepEqual(poses("Asha sits down.\nASHA: Hello."), ["stand", "sit"]);
});

test("a long run of lines by one speaker is spoken in sequence, not stacked on the last frame", () => {
  const line = "ASHA: one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen.";
  const sh = draftFromScript(Array(5).fill(line).join("\n")).shots[1], ts = sh.lines.map(l => l.t);
  assert.equal(new Set(ts).size, 5); assert.ok(ts[4] < sh.duration - 1);
});

test("tracks keep two actors with the same name apart", () => {
  const p = exampleProject(), sh = p.shots[0]; sh.chars.forEach(c => { c.name = "Guard"; });
  assert.deepEqual(Object.keys(tracks(p, sh, 1)[0].actors), ["Guard", "Guard 2"]);
});

test("getting up is eased: neither the figure nor a following camera jumps in one frame", async () => {
  const {charAt, aimAt} = await import("../src/core/sampling.js");
  const {joints} = await import("../src/core/figure.js");
  const c = {id: "a", keys: [{t: 0, x: 0, y: 0, pose: "sit", look: "cam"}, {t: 1, x: 0, y: 0, pose: "stand", look: "travel"}, {t: 5, x: 3, y: 0, pose: "sit", look: "travel"}]};
  const sh = {chars: [c], aim: {mode: "char", charId: "a", lift: 0, keys: []}, cam: {ease: true, keys: [{t: 0, x: 0, y: 4, h: 1.4, lens: 35}]}};
  const head = t => joints(charAt(sh, c, t), t).head[1];
  for (let f = 1; f <= 144; f++) {
    const t = f / 24, was = (f - 1) / 24;
    assert.ok(Math.abs(head(t) - head(was)) < 0.08, `head jumps at ${t.toFixed(2)} s`);
    assert.ok(Math.abs(aimAt(sh, t).h - aimAt(sh, was).h) < 0.06, `camera aim jumps at ${t.toFixed(2)} s`);
  }
  assert.ok(head(0.5) < 1.2 && head(1.9) > 1.55, "sits before the key, stands after the change");
});

// Single functions of src/app/main.js, taken out of the file and run with stand-ins for the page around them.
import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {exampleProject, sanitizeProject} from "../src/core/project.js";
import {cameraList, withCamera} from "../src/core/cameras.js";
import {camAt, aimAt, charAt, charPos, held} from "../src/core/sampling.js";
import {frameSubject, otsCamera} from "../src/core/camera.js";
import {LIMIT, clamp, r2, uid} from "../src/core/util.js";

const SRC = fs.readFileSync(new URL("../src/app/main.js", import.meta.url), "utf8");
const take = name => { const m = new RegExp(`^(?:async )?function ${name}\\([^\\n]*(?:\\}\\n|\\n[\\s\\S]*?\\n\\}\\n)`, "m").exec(SRC); return m ? m[0] : ""; };
// Runs the named functions with env as their outer variables; `out` is an expression evaluated among them.
const run = (names, env, out) => new Function(...Object.keys(env), names.map(take).join("\n") + `\nreturn ${out};`)(...Object.values(env));
const scene = () => sanitizeProject({...exampleProject(), example: false});
const extra = (sh, id, x) => ({id, name: id, cam: {...sh.cam, keys: [{t: 0, x, y: 3, h: 1.5, lens: 35}, {t: 2, x: x + 1, y: 3, h: 1.5, lens: 35}]}, aim: {mode: "point", charId: null, h: 1.3, lift: 0, keys: [{t: 0, x: 0, y: 0}]}});

const undoRig = P => run(["snap", "withTakes", "undo", "redo"], {P0: P, sanitizeProject, say() {}, touch() {}, histButtons() {}},
  `(() => { let P = P0, lastSnap = ["", 0]; const undoStack = [], redoStack = []; ${["snap", "withTakes", "undo", "redo"].map(take).join("\n")}
    function loadProject(o) { ${/lastSnap = \["", 0\]; P = sanitizeProject/.test(take("loadProject")) ? 'lastSnap = ["", 0];' : ""} P = sanitizeProject(o); }
    return {snap, undo, redo, get P() { return P; }, undoStack, redoStack}; })()`);

test("undo and redo keep a clip that was generated after the snapshot", () => {
  const a = undoRig(scene()); a.snap(); a.P.shots[0].cam.keys[0].x = 1.23;
  a.P.shots[0].takes.push({url: "media/s1/clip.mp4", kind: "clip", note: "", target: "", pick: false, camera: "A"});
  a.undo();
  assert.notEqual(a.P.shots[0].cam.keys[0].x, 1.23); assert.equal(a.P.shots[0].takes.filter(k => k.url === "media/s1/clip.mp4").length, 1);
  a.redo();
  assert.equal(a.P.shots[0].cam.keys[0].x, 1.23); assert.equal(a.P.shots[0].takes.filter(k => k.url === "media/s1/clip.mp4").length, 1);
});

test("the same slider moved straight after an undo starts a new undo step", () => {
  const a = undoRig(scene()); a.snap("camh"); a.undo(); a.snap("camh");
  assert.equal(a.undoStack.length, 1); assert.equal(a.redoStack.length, 0);
});

test("Generate shot gives the camera back when filming cannot start", async () => {
  const P = scene(), UI = {cam: "B", shot: 0}, said = [];
  const job = run(["startExport", "genShot"], {UI, cap: {on: true}, exporting: null, base: () => P.shots[0], cameraList, say: m => { said.push(m); }, flushLink: async () => {}, studioCall: async () => ({}), pollStudio() {}, dirty: false, $: () => ({value: "dgx"})}, "genShot()");
  const end = await Promise.race([job.then(() => "ended"), new Promise(r => setTimeout(r, 300, "hung"))]);
  assert.equal(end, "ended"); assert.equal(UI.cam, "B"); assert.match(said.at(-1), /Stop recording moves/);
});

test("a save the server refuses is an error, not a success", async () => {
  const put = run(["putScene"], {P: scene(), link: {version: "1"}, fetch: async () => ({ok: false, status: 400, json: async () => ({error: "disk full"})})}, "putScene");
  await assert.rejects(put(), /disk full/);
});

test("a coverage angle starts with one camera and no cuts", () => {
  const P = scene(), sh = P.shots[0]; sh.cameras = [extra(sh, "B", 1)]; sh.cuts = [{t: 1, camera: "B"}];
  run(["addCoverage"], {P, UI: {shot: 0}, snap() {}, shot: () => sh, selectShot() {}, touch() {}, say() {}, ar: () => 16 / 9, camAt, charPos, frameSubject, otsCamera, uid, r2, clamp, LIMIT}, "addCoverage")("wide");
  assert.deepEqual(P.shots[1].cameras, []); assert.deepEqual(P.shots[1].cuts, []);
  assert.equal(sh.cameras.length, 1);
});

test("the next shot holds every camera where it ended and drops the old cuts", () => {
  const P = scene(), sh = P.shots[0]; sh.cameras = [extra(sh, "B", 1)]; sh.cuts = [{t: 1, camera: "B"}];
  const body = /add\("\+ Next shot, same positions", (\(\) => \{[\s\S]*?\n  \})\);/.exec(SRC)[1], env = {P, UI: {shot: 0}, snap() {}, base: () => sh, shot: () => withCamera(sh, "B"), selectShot() {}, touch() {}, cameraList, withCamera, camAt, aimAt, charAt, held, uid, r2};
  new Function(...Object.keys(env), `return (${body})();`)(...Object.values(env));
  const n = P.shots[1];
  assert.deepEqual(n.cuts, []); assert.deepEqual(n.cameras[0].cam.keys.map(k => [k.t, k.x]), [[0, 2]]);
  assert.equal(n.cam.keys[0].x, r2(camAt(sh, sh.duration).x), "camera A holds its own end, whichever camera was being edited");
});

test("the takes button answers right beside itself, not only in the status line far below", async () => {
  const page = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8"), box = /<div class="takesGo" id="takesGo">([\s\S]*?)<\/div>/.exec(page)[1];
  assert.match(box, /id="takesOpen"[\s\S]*id="takesNote" role="status" hidden/);
  const code = /^  const takesSay = [\s\S]*?\n  \$\("takesOpen"\)\.onclick = [\s\S]*?\n  \};\n/m.exec(SRC)[0];
  const press = async (on, flushLink) => {
    const els = {takesOpen: {}, takesNote: {hidden: true, textContent: ""}}, location = {href: ""};
    new Function("$", "link", "flushLink", "location", "base", code)(id => els[id], {on}, flushLink, location, () => ({id: "s1"}));
    await els.takesOpen.onclick();
    return {note: els.takesNote, href: location.href};
  };
  const fromDisk = await press(false, async () => {});
  assert.equal(fromDisk.note.hidden, false); assert.match(fromDisk.note.textContent, /Takes need the local server/);
  const unsaved = await press(true, async () => { throw new Error("disk full"); });
  assert.match(unsaved.note.textContent, /not saved yet.*disk full/); assert.equal(unsaved.href, "");
  assert.equal((await press(true, async () => {})).href, "takes.html?shot=s1");
});

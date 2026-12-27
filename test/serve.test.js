import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {exampleProject} from "../src/core/project.js";
import {genSize, videoPrompt, stillPrompt, seconds, expectedPeople, readLocalEnv, missingTools, errorLine} from "../scripts/studio.js";
import {spawnSync} from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NO_PYTHON = spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is not installed; only the experimental clip lane needs it";

async function startServer(args, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-serve-")), file = path.join(dir, "scene.json"), port = 20000 + Math.floor(Math.random() * 20000);
  // Its own render lock, so a real render on this machine and these tests never see each other.
  const p = spawn(process.execPath, [path.join(ROOT, "scripts/serve.js"), file, "--port", String(port), ...args], {stdio: ["ignore", "pipe", "pipe"], env: {...process.env, STUDIO_ENV_FILE: "/nonexistent", STUDIO_GPULOCK: "", STUDIO_PRESETS: "/nonexistent", REHEARSAL_RENDER_LOCK: path.join(dir, "render.lock"), ...env}});
  await new Promise((ok, bad) => { p.stdout.on("data", d => String(d).includes("http://") && ok()); p.on("exit", c => bad(new Error("server exited " + c))); });
  return {dir, file, port, base: `http://127.0.0.1:${port}`, stop: () => p.kill()};
}

test("a stale PUT gets 409 and leaves the file unchanged", async () => {
  const s = await startServer([]);
  try {
    const first = await (await fetch(s.base + "/api/scene")).json();
    const P = first.project; P.title = "Mine";
    const ok = await fetch(s.base + "/api/scene", {method: "PUT", headers: {"x-base-version": first.version}, body: JSON.stringify(P)});
    assert.equal(ok.status, 200);
    const saved = fs.readFileSync(s.file, "utf8");
    P.title = "Stale";
    await new Promise(r => setTimeout(r, 20));
    const stale = await fetch(s.base + "/api/scene", {method: "PUT", headers: {"x-base-version": first.version}, body: JSON.stringify(P)});
    assert.equal(stale.status, 409);
    assert.equal(fs.readFileSync(s.file, "utf8"), saved);
    const noBase = await fetch(s.base + "/api/scene", {method: "PUT", body: JSON.stringify(P)});
    assert.equal(noBase.status, 200, "clients that send no base version keep last-write-wins");
  } finally { s.stop(); }
});

test("studio routes exist only with --studio and guard their inputs", async () => {
  const plain = await startServer([]);
  try { assert.equal((await fetch(plain.base + "/api/studio")).status, 404); } finally { plain.stop(); }
  const s = await startServer(["--studio"]);
  try {
    const info = await (await fetch(s.base + "/api/studio")).json();
    assert.ok(info.presets.plain && info.presets.cartoon);
    assert.equal(info.gpuLock, false, "no GPU lease unless STUDIO_GPULOCK names one");
    assert.deepEqual(info.jobs, []);
    assert.equal((await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "paint"})})).status, 400);
    assert.equal((await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "shot", shot: "nope"})})).status, 404);
    assert.equal((await fetch(s.base + "/api/studio/layout?shot=nope", {method: "POST", body: "x"})).status, 404);
    assert.equal((await fetch(s.base + "/media/..%2fscene.json")).status, 403);
    const P = JSON.parse(fs.readFileSync(s.file, "utf8")), id = P.shots[0].id;
    assert.equal((await fetch(s.base + "/api/studio/layout?shot=" + id, {method: "POST", headers: {"content-type": "video/webm"}, body: "fake"})).status, 200);
    assert.equal((await fetch(s.base + `/api/studio/layout?shot=${id}&camera=B`, {method: "POST", body: "x"})).status, 404, "camera B does not exist yet");
    P.shots[0].cameras = [{id: "B", name: "Close", cam: {keys: [{t: 0, x: 1, y: 3}]}, aim: {}}];
    fs.writeFileSync(s.file, JSON.stringify(P));
    assert.equal((await fetch(s.base + `/api/studio/layout?shot=${id}&camera=B`, {method: "POST", headers: {"content-type": "video/webm"}, body: "camB"})).status, 200);
    assert.equal(fs.readFileSync(path.join(s.dir, "media", id, "cam-B", "layout.webm"), "utf8"), "camB");
    const media = await fetch(s.base + `/media/${id}/layout.webm`, {headers: {range: "bytes=0-1"}});
    assert.equal(media.status, 206);
    assert.equal(await media.text(), "fa");
  } finally { s.stop(); }
});

test("studio prompts keep dialogue words out of the video prompt and sizes fit the model", () => {
  const P = exampleProject(), preset = {style: "a real photograph"};
  assert.deepEqual(genSize(P), [1280, 704]);
  assert.deepEqual(genSize({...P, aspect: "9:16"}), [704, 1280]);
  for (const a of ["16:9", "9:16", "1:1", "4:3", "2.39:1"]) for (const v of genSize({...P, aspect: a})) assert.equal(v % 32, 0);
  const vp = videoPrompt(P, P.shots[0], 0, preset);
  assert.ok(!vp.includes("offer was real"), vp);
  assert.ok(vp.includes("Asha talks"), vp);
  assert.ok(!/shot lasts/.test(vp));
  const sp = stillPrompt(P, P.shots[0], preset);
  assert.ok(sp.includes("Asha") && sp.includes("table"), sp);
  assert.equal(seconds({duration: 12}), 8);
});

/* ---------- takes: the take wall's endpoints ---------- */
const post = (s, url, body) => fetch(s.base + url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)});
// A takes file as scripts/takes.js and Blender leave it: T01 rendered with two cameras, T02 not rendered yet.
function takesFixture(sh) {
  const shotOf = x => ({...JSON.parse(JSON.stringify(sh)), camName: "Wall cam", cam: {...sh.cam, keys: [{t: 0, x, y: 6.5, h: 1.5, lens: 35}]},
    cameras: [{id: "B", name: "Close", cam: {keys: [{t: 0, x: 1, y: 3, h: 1.5, lens: 50}]}, aim: {...sh.aim}}], cuts: [{t: 0, camera: "A"}, {t: 2, camera: "B"}]});
  const take = (id, x, media) => ({id, label: "Wide master " + id, why: "Shows both actors.", score: 0.8, parts: {setup: "wide", move: "locked", cuts: "A then B", blocking: "as blocked"}, shot: shotOf(x),
    baked: {frames: 2, props: [], actors: [], limbs: [], cameras: [], cuts: [{t: 0, camera: "A"}, {t: 2, camera: "B"}]}, media, review: {verdict: null, note: "", by: ""}, picked: false});
  return {schema: "rehearsal-takes/0.1", shotId: sh.id, shotName: sh.name, aspect: "16:9", fps: 12, width: 640, height: 360, duration: sh.duration,
    takes: [take("T01", -3.25, {cameras: {A: "T01/A.mp4", B: "T01/B.mp4"}, cut: "T01/cut.mp4", sheet: "T01/sheet.jpg", blend: "T01/take.blend"}), take("T02", 2.5, {cameras: {}, cut: null, sheet: null, blend: null})]};
}
function putFixture(s) {
  const sh = JSON.parse(fs.readFileSync(s.file, "utf8")).shots[0], dir = path.join(s.dir, "media", "takes", sh.id);
  fs.mkdirSync(path.join(dir, "T01"), {recursive: true});
  fs.writeFileSync(path.join(dir, "takes.json"), JSON.stringify(takesFixture(sh)));
  fs.writeFileSync(path.join(dir, "T01", "cut.mp4"), "fakecut");
  return {id: sh.id, dir};
}

test("takes are listed and their media is served without --studio, and traversal is refused", async () => {
  const s = await startServer([]);
  try {
    await fetch(s.base + "/api/scene");
    const P = JSON.parse(fs.readFileSync(s.file, "utf8")), id = P.shots[0].id;
    assert.deepEqual((await (await fetch(s.base + "/api/takes?shot=" + id)).json()).takes, [], "no takes file yet");
    assert.equal((await fetch(s.base + "/api/takes?shot=nope")).status, 404);
    assert.equal((await fetch(s.base + "/api/takes?shot=..%2F..")).status, 404);
    putFixture(s);
    const file = await (await fetch(s.base + "/api/takes?shot=" + id)).json();
    assert.equal(file.takes.length, 2);
    assert.equal(file.takes[0].media.cut, "T01/cut.mp4");
    const media = await fetch(s.base + `/media/takes/${id}/T01/cut.mp4`, {headers: {range: "bytes=0-3"}});
    assert.equal(media.status, 206);
    assert.equal(media.headers.get("content-type"), "video/mp4");
    assert.equal(await media.text(), "fake");
    assert.equal((await fetch(s.base + `/media/takes/${id}/T01/missing.mp4`)).status, 404);
    for (const bad of ["/media/takes/..%2f..%2fscene.json", `/media/takes/${id}/..%2f..%2f..%2fscene.json`, "/media/takes/..%5c..%5cscene.json", "/media/takes/%00", "/media/takes/%zz"])
      assert.notEqual((await fetch(s.base + bad)).status, 200, bad);
    assert.equal((await fetch(s.base + "/media/takes/..%2f..%2fscene.json")).status, 403);
    assert.equal((await fetch(s.base + "/takes.html")).status, 200, "the take wall page is served");
    assert.equal((await post(s, "/api/takes/review", {shot: "nope", take: "T01", verdict: "keep"})).status, 404);
    assert.equal((await post(s, "/api/takes/pick", {shot: id, take: "T99"})).status, 404);
  } finally { s.stop(); }
});

test("exploring takes runs one job at a time and reports progress and errors", async () => {
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-runner-")), runner = path.join(stubDir, "runner.mjs");
  // Stands in for scripts/takes.js, so the test never starts Blender.
  fs.writeFileSync(runner, `import fs from "node:fs"; import path from "node:path";
export async function runTakes({sceneFile, shot, count, blocking}) {
  if (blocking) throw new Error("Blender was not found.");
  const dir = path.join(path.dirname(sceneFile), "media", "takes", shot), mk = n => ({id: "T0" + (n + 1), media: {cut: null}});
  fs.mkdirSync(dir, {recursive: true});
  const file = {shotId: shot, takes: Array.from({length: count}, (x, n) => mk(n))};
  fs.writeFileSync(path.join(dir, "takes.json"), JSON.stringify(file));
  await new Promise(r => setTimeout(r, 300));
  file.takes[0].media.cut = "T01/cut.mp4"; fs.writeFileSync(path.join(dir, "takes.json"), JSON.stringify(file));
  await new Promise(r => setTimeout(r, 300));
  for (const k of file.takes) k.media.cut = k.id + "/cut.mp4"; fs.writeFileSync(path.join(dir, "takes.json"), JSON.stringify(file));
  return file;
}`);
  const s = await startServer([], {REHEARSAL_TAKES_RUNNER: runner});
  const noBlender = ({blender, ...st}) => st, status = async () => noBlender(await (await fetch(s.base + "/api/takes/status")).json());
  const until = async ok => { for (let i = 0; i < 100; i++) { const st = await status(); if (ok(st)) return st; await new Promise(r => setTimeout(r, 50)); } throw new Error("timed out: " + JSON.stringify(await status())); };
  try {
    await fetch(s.base + "/api/scene");
    const id = JSON.parse(fs.readFileSync(s.file, "utf8")).shots[0].id;
    assert.deepEqual(await status(), {running: false, shot: null, done: 0, total: 0, error: null});
    assert.equal((await post(s, "/api/takes/explore", {shot: "nope"})).status, 404);
    const go = await post(s, "/api/takes/explore", {shot: id, count: 3});
    assert.equal(go.status, 202);
    assert.deepEqual(noBlender(await go.json()), {running: true, shot: id, done: 0, total: 3, error: null});
    assert.equal((await post(s, "/api/takes/explore", {shot: id, count: 3})).status, 409, "one job at a time");
    const mid = await until(st => st.done === 1);
    assert.equal(mid.running, true); assert.equal(mid.total, 3);
    assert.deepEqual(await until(st => !st.running), {running: false, shot: id, done: 3, total: 3, error: null});
    await post(s, "/api/takes/explore", {shot: id, count: 2, blocking: true});
    const failed = await until(st => !st.running);
    assert.match(failed.error, /Blender was not found/);
    // Another window, agent or the Blender panel is rendering (the lock names a live process): refused, nothing starts.
    fs.writeFileSync(path.join(s.dir, "render.lock"), process.pid + "\n");
    const busy = await post(s, "/api/takes/explore", {shot: id, count: 2});
    assert.equal(busy.status, 409); assert.match((await busy.json()).error, /another window or agent/);
    assert.equal((await status()).running, false);
  } finally { s.stop(); }
});

// A request with any Host header, which fetch does not allow.
const raw = (s, method, url, headers, body) => new Promise((ok, bad) => {
  const r = http.request({host: "127.0.0.1", port: s.port, method, path: url, headers}, res => { let d = ""; res.on("data", c => d += c); res.on("end", () => ok({status: res.statusCode, body: d})); });
  r.on("error", bad); r.end(body);
});

test("another web site cannot start renders, change the scene or read it through this server", async () => {
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-runner-")), runner = path.join(stubDir, "runner.mjs"), mark = path.join(stubDir, "called");
  fs.writeFileSync(runner, `import fs from "node:fs"; export async function runTakes(o) { fs.writeFileSync(${JSON.stringify(mark)}, String(o.count)); return {takes: []}; }`);
  const s = await startServer([], {REHEARSAL_TAKES_RUNNER: runner});
  try {
    await fetch(s.base + "/api/scene");
    const {id} = putFixture(s), scene = fs.readFileSync(s.file, "utf8"), body = JSON.stringify({shot: id, take: "T01", count: 12});
    // What a page on another site can send without the browser asking first: a text/plain POST with its own Origin.
    for (const url of ["/api/takes/explore", "/api/takes/pick", "/api/takes/review", "/api/takes/undo"]) {
      const r = await fetch(s.base + url, {method: "POST", headers: {origin: "https://evil.example", "content-type": "text/plain"}, body});
      assert.equal(r.status, 403, url);
      assert.equal((await fetch(s.base + url, {method: "POST", headers: {origin: "https://evil.example", "content-type": "application/json"}, body})).status, 403, url + " as JSON");
      assert.equal((await fetch(s.base + url, {method: "POST", headers: {"content-type": "text/plain"}, body})).status, 415, url + " must be JSON");
      assert.equal((await fetch(s.base + url, {method: "POST", body})).status, 415, url + " with no type");
    }
    assert.equal((await fetch(s.base + "/api/scene", {method: "PUT", headers: {origin: "https://evil.example"}, body: scene})).status, 403);
    assert.equal((await fetch(s.base + "/api/studio/jobs", {method: "POST", headers: {origin: "http://localhost:1"}, body: "{}"})).status, 403, "another port is another origin");
    assert.equal(fs.existsSync(mark), false, "no render was started");
    assert.equal(fs.readFileSync(s.file, "utf8"), scene, "the scene is unchanged");
    // A name pointed at 127.0.0.1 (DNS rebinding) reads nothing, on any route.
    for (const url of ["/api/scene", "/api/takes?shot=" + id, `/media/takes/${id}/T01/cut.mp4`, "/takes.html", "/"]) {
      const r = await raw(s, "GET", url, {host: "evil.example"});
      assert.equal(r.status, 403, url); assert.match(r.body, /localhost/);
    }
    assert.equal((await raw(s, "GET", "/api/scene", {host: `evil.example:${s.port}`})).status, 403);
    // The app's own pages still work: by name, by address, and with the Origin a browser adds to its own POSTs.
    assert.equal((await raw(s, "GET", "/api/scene", {host: `localhost:${s.port}`})).status, 200);
    assert.equal((await fetch(s.base + "/api/scene")).status, 200);
    const own = await fetch(s.base + "/api/takes/review", {method: "POST", headers: {origin: s.base, "content-type": "application/json; charset=utf-8"}, body: JSON.stringify({shot: id, take: "T01", verdict: "keep"})});
    assert.equal(own.status, 200);
    assert.equal((await raw(s, "POST", "/api/takes/review", {host: `localhost:${s.port}`, origin: `http://localhost:${s.port}`, "content-type": "application/json"}, JSON.stringify({shot: id, take: "T01", verdict: "drop"}))).status, 200);
  } finally { s.stop(); }
  // A tunnel or proxy name can be allowed on purpose.
  const t = await startServer([], {REHEARSAL_ALLOWED_HOSTS: "studio.example"});
  try { assert.equal((await raw(t, "GET", "/api/scene", {host: "studio.example"})).status, 200); assert.equal((await raw(t, "GET", "/api/scene", {host: "evil.example"})).status, 403); } finally { t.stop(); }
});

test("reviewing a take is saved, and picking one changes scene.json", {skip: !fs.existsSync(path.join(ROOT, "src/core/takes.js")) && "src/core/takes.js is not built yet"}, async () => {
  const s = await startServer([]);
  try {
    const first = await (await fetch(s.base + "/api/scene")).json(), {id, dir} = putFixture(s);
    const rv = await post(s, "/api/takes/review", {shot: id, take: "T02", verdict: "drop", note: "Too far away.", by: "agent"});
    assert.equal(rv.status, 200);
    assert.deepEqual((await rv.json()).takes[1].review, {verdict: "drop", note: "Too far away.", by: "agent"});
    await post(s, "/api/takes/review", {shot: id, take: "T01", verdict: "nonsense"});
    let onDisk = JSON.parse(fs.readFileSync(path.join(dir, "takes.json"), "utf8"));
    assert.equal(onDisk.takes[1].review.verdict, "drop");
    assert.equal(onDisk.takes[0].review.verdict, null, "an unknown verdict clears it");
    await new Promise(r => setTimeout(r, 20));
    const pk = await post(s, "/api/takes/pick", {shot: id, take: "T01"});
    assert.equal(pk.status, 200);
    const sh = JSON.parse(fs.readFileSync(s.file, "utf8")).shots[0];
    assert.equal(sh.cam.keys[0].x, -3.25, "the take's camera is now the shot's camera");
    assert.deepEqual(sh.cameras.map(c => c.id), ["B"]);
    assert.deepEqual(sh.cuts.map(c => [c.t, c.camera]), [[0, "A"], [2, "B"]]);
    assert.deepEqual(sh.takes.map(k => [k.kind, k.url]), [["previs", `media/takes/${id}/T01/cut.mp4`]], "the rendered cut is attached to the shot as its previs");
    assert.deepEqual((await pk.json()).replaced, {cameras: 0, cuts: 0, blocking: false});
    onDisk = JSON.parse(fs.readFileSync(path.join(dir, "takes.json"), "utf8"));
    assert.deepEqual(onDisk.takes.map(k => k.picked), [true, false]);
    const after = await (await fetch(s.base + "/api/scene?since=" + first.version));
    assert.equal(after.status, 200, "the open app sees a new scene version");
    // A review that lands while Blender writes a take's clips keeps both: the server reads inside the file's lock.
    const mid = JSON.parse(fs.readFileSync(path.join(dir, "takes.json"), "utf8")); mid.takes[1].media = {cameras: {A: "T02/A.mp4"}, cut: "T02/cut.mp4", sheet: null, blend: null};
    fs.writeFileSync(path.join(dir, "takes.json"), JSON.stringify(mid));
    const both = (await (await post(s, "/api/takes/review", {shot: id, take: "T02", verdict: "keep", note: "", by: "you"})).json()).takes[1];
    assert.deepEqual([both.media.cut, both.review.verdict], ["T02/cut.mp4", "keep"]);
    // Trying a second take, then undo: the shot is back to what it was before the first pick.
    const pk2 = await (await post(s, "/api/takes/pick", {shot: id, take: "T02"})).json();
    assert.deepEqual(pk2.replaced, {cameras: 0, cuts: 0, blocking: false}, "what was replaced is the creator's own camera, not the first take");
    const un = await post(s, "/api/takes/undo", {shot: id});
    assert.equal(un.status, 200);
    const back = JSON.parse(fs.readFileSync(s.file, "utf8")).shots[0], orig = first.project.shots[0];
    assert.deepEqual([back.cam, back.aim, back.cameras, back.cuts, back.takes], [orig.cam, orig.aim, orig.cameras, orig.cuts, []]);
    assert.ok((await un.json()).takes.takes.every(k => !k.picked));
    assert.equal((await post(s, "/api/takes/undo", {shot: id})).status, 400, "nothing left to undo");
    assert.deepEqual(fs.readdirSync(dir).filter(n => /lock|tmp/.test(n)), [], "no lock or temp file is left");
  } finally { s.stop(); }
});

test("the frame gate is in the still and clip prompts, without its label words, and flat presets opt out", async () => {
  const {FRAME_GATE_IMAGE, FRAME_GATE_CLIP} = await import("../scripts/studio.js");
  const P = exampleProject(), plain = {style: "a real photograph"}, flat = {style: "a flat cartoon", frameGate: false};
  const sp = stillPrompt(P, P.shots[0], plain), vp = videoPrompt(P, P.shots[0], 0, plain);
  const [gateHead, gateTail] = FRAME_GATE_IMAGE.split("dark foreground shapes");
  assert.ok(sp.includes(gateHead) && sp.includes(gateTail) && vp.includes(FRAME_GATE_CLIP));
  assert.ok(sp.includes("a dark foreground of bare floor") && !sp.includes("dark foreground shapes"), "the still prompt does not ask for foreground shapes: they were painted as invented objects and strangers");
  assert.ok(!/FRAME GATE/i.test(sp + vp), "an image model prints label words as visible text");
  assert.ok(sp.endsWith("No text, no letters, no logos."), "the no-text line stays last");
  assert.ok(FRAME_GATE_CLIP.length < 330, "short: LTX turns words into on-screen text at CFG 1");
  assert.ok(!/says "/.test(vp) && !/shot lasts/.test(vp), "the existing dialogue and length handling is kept");
  const sf = stillPrompt(P, P.shots[0], flat), vf = videoPrompt(P, P.shots[0], 0, flat);
  assert.ok(!sf.includes("thumbnail size") && !vf.includes("start frame's lighting"));
  const presets = JSON.parse(fs.readFileSync(path.join(ROOT, "studio/presets.json"), "utf8"));
  assert.equal(presets.cartoon.frameGate, false); assert.equal(presets.plain.frameGate, undefined);
  assert.ok(!/~|\/home\/|\/Users\/|[A-Z]:[\\/]/.test(JSON.stringify(presets)), "the shipped presets point at no private files");
});

test("the still prompt names only the people the camera sees, and tells the painter to turn every block into its object", () => {
  const P = exampleProject(), sh = P.shots[0], preset = {style: "a real photograph"}, ar = 16 / 9;
  const all = stillPrompt(P, sh, preset, false, ar);
  for (const c of sh.chars) assert.ok(all.includes(`${c.name},`) || all.includes(`${c.name} is cut off by the`), all);
  // An actor whose head is outside the frame gets no face words: the painter would put that face on somebody else.
  const edge = JSON.parse(JSON.stringify(sh)); edge.chars[0].desc = "a woman with a red scarf"; edge.chars[1].desc = "a man with glasses";
  const cutOff = edge.chars.find(c => stillPrompt(P, edge, preset, false, ar).includes(`${c.name} is cut off by the`));
  if (cutOff) assert.ok(!stillPrompt(P, edge, preset, false, ar).includes(cutOff.desc), "no description of a figure the frame cuts off");
  assert.ok(all.includes("people are in the picture, one for each figure in image 1, and each person appears once only: add nobody else."), all);
  // An actor with the back to the lens is described by what shows, and leaves the list of faces.
  const ots = JSON.parse(JSON.stringify(sh)), [a, b] = ots.chars;
  a.desc = "a woman in a grey coat"; b.desc = "a man with glasses";
  a.keys = [{...a.keys[0], t: 0, x: 0, y: 0, pose: "stand", look: b.id}]; b.keys = [{...b.keys[0], t: 0, x: 0.5, y: -3, pose: "stand", look: "cam"}];
  ots.aim = {mode: "point", charId: null, h: 1.3, lift: 0, keys: [{t: 0, x: 0, y: 0}]}; ots.cam.keys = [{...ots.cam.keys[0], t: 0, x: 0, y: 4, h: 1.5, lens: 35}];
  const op = stillPrompt(P, ots, preset, false, ar);
  assert.ok(op.includes(`The figures in image 1 are real people: ${b.name}, a man with glasses.`), op);
  assert.ok(op.includes("only the back of the head and the shoulders show, never the face (a woman in a grey coat)") && op.includes(`${a.name} appears nowhere else in the picture.`), op);
  assert.ok(op.includes(`${b.name} is the standing figure`) && op.includes("facing the camera"), op);
  assert.ok(videoPrompt(P, ots, 0, preset, ar).includes(`${a.name} is seen from behind`));
  assert.match(stillPrompt(P, ots, preset, false, ar, {paint: true}), new RegExp(`Paint all of the (red|blue) figure as the back of a real person[^.]*no (red|blue) left\\. ${a.name} appears nowhere else`));
  assert.ok(all.includes("none left as a plain block") && all.includes("nothing sticking out"), all);
  // Turn the camera away from everyone: nobody is named as a figure, and the painter is told the picture is empty.
  const away = JSON.parse(JSON.stringify(sh)); away.aim = {mode: "point", charId: null, h: 1.3, lift: 0, keys: [{t: 0, x: 0, y: 30}]};
  for (const k of away.cam.keys) { k.x = 0; k.y = 9; }
  const none = stillPrompt(P, away, preset, false, ar);
  assert.ok(none.includes("No people are in the picture: add nobody else."), none);
  assert.ok(!none.includes("real people:"), none);
  assert.ok(stillPrompt(P, sh, preset, true, ar).includes("comes from image 1 alone"));
});

test("with a painter's frame the still prompt says who is who by marker colour and keeps the foreground empty of strangers", () => {
  const P = exampleProject(), sh = P.shots[0], ar = 16 / 9, preset = {style: "a real photograph"};
  const sp = stillPrompt(P, sh, preset, false, ar, {paint: true}), plain = stillPrompt(P, sh, preset, false, ar);
  assert.match(sp, /The coloured figures in image 1 are real people, painted with natural skin and their own clothes, no red or blue left on them/);
  assert.ok(sp.includes(`${sh.chars[0].name} is the red figure, `) && sp.includes(`${sh.chars[1].name} is the blue figure, `));
  assert.ok(!plain.includes("red figure") && plain.includes("The figures in image 1 are real people"));
  assert.ok(sp.includes("no added object and no added person") && !sp.includes("dark foreground shapes"), "the frame gate's dark foreground is not an invitation to add things");
  const people = expectedPeople(sh, 0, ar);
  assert.deepEqual(people.map(p => p.name).sort(), sh.chars.map(c => c.name).sort());
  assert.ok(people.every(p => p.box.length === 4 && p.box[2] > p.box[0]));
  assert.deepEqual(people.map(p => p.colourName).sort(), ["blue", "red"]);
  const seated = JSON.parse(JSON.stringify(sh)); seated.chars.forEach((c, i) => c.keys.forEach(k => { k.pose = i ? "stand" : "sit"; }));
  const sitLine = stillPrompt(P, seated, preset, false, ar, {paint: true});
  assert.ok(sitLine.includes(`${seated.chars[0].name} sits on a real chair, the only chair in the picture.`) && sitLine.includes(`${seated.chars[1].name} stands upright, not seated, and has no chair.`), "who sits and who stands is said by name");
  const inRed = JSON.parse(JSON.stringify(sh)); inRed.chars[0].desc = "a woman in a red coat";
  assert.equal(expectedPeople(inRed, 0, ar).find(p => p.name === inRed.chars[0].name).colour, undefined, "someone dressed in the marker colour is not checked for it");
  const room = stillPrompt(P, sh, preset, false, ar, {paint: true, room: true});
  const c0 = sh.cam.keys[0], away = {...sh, props: [...sh.props, {id: "zz", label: "Wardrobe", x: c0.x * 3, y: c0.y * 3, w: 1, d: 0.5, h: 2, rot: 0}]};
  const sa = stillPrompt(P, away, preset, false, ar, {paint: true});
  assert.ok(sa.includes("no wardrobe is in this picture") && !/none added twice: [^.]*wardrobe/.test(sa), "an object behind the camera is not named as something to paint");
  const told = stillPrompt(P, {...away, look: "A bare office. The wardrobe stands open behind. One lamp."}, preset, false, ar, {paint: true});
  assert.ok(told.includes("A bare office. One lamp.") && !told.includes("stands open"), "look words about an object out of view are left out");
  assert.ok(stillPrompt(P, {...sh, look: "A bare office. The table is oak."}, preset, false, ar, {paint: true}).includes("The table is oak."));
  assert.ok(room.includes("The flat walls and the flat ceiling of image 1 are the real walls and ceiling of the room") && room.includes("close to its block's colour") && !sp.includes("The flat walls of image 1"));
});

test("an object the camera sees only an edge of is not asked for, in the first frame or in the clip", () => {
  const P = exampleProject(), ar = 16 / 9, preset = {style: "a real photograph"}, base = P.shots[0];
  const near = {...base.chars[0], name: "Near", keys: [{t: 0, x: 0.05, y: 2.6, pose: "stand", face: 270}]}, far = {...base.chars[1], name: "Far", keys: [{t: 0, x: 1, y: -2, pose: "stand", face: 90}]};
  const sh = {...base, chars: [near, far], lines: [], look: "A small office. One worn desk. One brass table lamp, the only light. One plain door in the back wall.",
    props: [{id: "d", label: "Door", x: 1.9, y: -3, w: 0.9, d: 0.1, h: 2, rot: 0}, {id: "t", label: "Table", x: 0, y: 0, w: 2.4, d: 0.8, h: 0.75, rot: 0}, {id: "l", label: "Desk lamp", x: 0, y: 0, w: 0.3, d: 0.14, h: 1.2, rot: 0}],
    cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: 0, y: 4, h: 1.4, lens: 35}]}, aim: {mode: "point", h: 1.1, lift: 0, keys: [{t: 0, x: 0, y: 0}]}};
  const still = stillPrompt(P, sh, preset, false, ar, {paint: true}), clip = videoPrompt(P, sh, 0, preset, ar);
  assert.match(still, /none added twice: door, table\./);
  assert.match(still, /desk lamp (is almost out of sight: only the narrow edge|cannot be seen)/);
  for (const text of [still, clip]) assert.ok(!text.includes("the only light") && text.includes("One worn desk.") && text.includes("One plain door"), text);
  assert.ok(clip.includes("In the room there is a door, a table.") && !/lamp/i.test(clip), clip);
  // With the lamp in view and the table not, the "table lamp" sentence stays.
  const lampOnly = {...sh, props: [sh.props[0], {...sh.props[1], x: 0, y: 9}, {...sh.props[2], x: -1.2}]};
  const kept = stillPrompt(P, lampOnly, preset, false, ar, {paint: true});
  assert.ok(kept.includes("One brass table lamp") && !kept.includes("One worn desk."), kept);
});

test("a failed job's note starts with the line that says what went wrong", () => {
  const wrap = "Traceback (most recent call last):\n  File \"worker.py\", line 33, in run\n    subprocess.run(cmd, check=True)\n    ^^^^^^^^\nsubprocess.CalledProcessError: Command '['ffmpeg', '-y', 'error']' returned non-zero exit status 1.\n";
  assert.equal(errorLine("STEP joining\n$ ffmpeg -y -v error -i a.mkv\nError opening input: No such file or directory\n" + wrap), "Error opening input: No such file or directory.");
  assert.equal(errorLine("$ python3 paint.py\nTraceback (most recent call last):\n  File \"paint.py\", line 2\n    go()\nRuntimeError: CUDA out of memory\n" + wrap), "RuntimeError: CUDA out of memory.");
  assert.equal(errorLine("$ python3 paint.py\nfirst check: a person is missing\n$ python3 film.py\nComfyUI is busy (one workload at a time).\n" + wrap), "ComfyUI is busy (one workload at a time).", "an earlier command's words are not the cause");
  assert.equal(errorLine("$ ffmpeg -y\nerror while decoding, continuing\nLayout has 3 frames, expected 121.\n"), "Layout has 3 frames, expected 121.", "the worker's own last words win");
  assert.equal(errorLine('ssh$ python render.py\n[["execution_error", {"exception_message": "Allocation on device failed\\nmore", "traceback": ["  File"]}]]\nLaptop command failed: python render.py\n'), "Allocation on device failed.");
  assert.equal(errorLine("$ /usr/bin/python3 /opt/x/film.py a.mp4 b.png\n" + wrap), "No error message from: python3 film.py a.mp4.");
  assert.equal(errorLine(""), "");
});

test("a job whose worker dies carries the cause at the start of its note", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-note-"));
  for (const f of ["finish_still.py", "finish_video.py"]) fs.writeFileSync(path.join(dir, f), "");
  const py = path.join(dir, "worker.mjs");
  fs.writeFileSync(py, `#!${process.execPath}\nconsole.log("STEP painting\\n$ python3 finish_still.py");console.error("RuntimeError: the painter model is not loaded\\nTraceback (most recent call last):\\n  File \\"w.py\\"\\nsubprocess.CalledProcessError: Command '" + "x ".repeat(3000) + "' returned 1");process.exitCode = 1;\n`);
  fs.chmodSync(py, 0o755);
  const s = await startServer(["--studio"], {STUDIO_FINISH_DIR: dir, STUDIO_PYTHON: py, STUDIO_GPULOCK: "", STUDIO_LAPTOP: ""});
  try {
    const id = JSON.parse(fs.readFileSync(s.file, "utf8")).shots[0].id;
    await fetch(s.base + "/api/studio/layout?shot=" + id, {method: "POST", headers: {"content-type": "video/webm"}, body: "fake"});
    assert.equal((await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "shot", shot: id})})).status, 200);
    let job; for (let i = 0; i < 100; i++) { job = (await (await fetch(s.base + "/api/studio")).json()).jobs[0]; if (job.state === "failed") break; await new Promise(r => setTimeout(r, 100)); }
    assert.equal(job.note, "RuntimeError: the painter model is not loaded. The worker stopped with code 1.");
  } finally { s.stop(); fs.rmSync(dir, {recursive: true, force: true}); }
});

test("the frame check measures how much of an actor's box is still in the marker colour", {skip: NO_PYTHON}, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-marker-")), img = path.join(dir, "f.png");
  // A grey frame with a flat red block (an unpainted mannequin) at the left and a dull brick-red one (a painted shirt) at the right.
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x777777:s=320x180", "-vf", "drawbox=x=32:y=36:w=64:h=108:color=0xe03131:t=fill,drawbox=x=224:y=36:w=64:h=108:color=0x8a4a44:t=fill", "-frames:v", "1", img]);
  if (made.status !== 0) return;                       // no ffmpeg here: the worker cannot run either
  const share = (box, colour) => { const r = spawnSync("python3", [path.join(ROOT, "studio/framecheck.py"), "--marker", img, box, colour], {encoding: "utf8"});
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const left = share("0.1,0.2,0.3,0.8", "#e03131");
  assert.ok(left.share > 0.9 && left.share >= left.limit, "a flat red figure is caught: " + left.share);
  assert.ok(share("0.7,0.2,0.9,0.8", "#e03131").share < 0.01, "a dull red shirt is not marker colour");
  assert.ok(share("0.1,0.2,0.3,0.8", "#1c7ed6").share < 0.01, "red is not the blue actor's marker");
  fs.rmSync(dir, {recursive: true, force: true});
});

test("the frame check passes a frame with the expected people and names an extra or a missing one", {skip: NO_PYTHON}, () => {
  const judge = (expected, detections) => { const r = spawnSync("python3", [path.join(ROOT, "studio/framecheck.py"), "--judge"], {input: JSON.stringify({expected, detections}), encoding: "utf8"});
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const expected = [{name: "Asha", box: [0.45, 0.42, 0.55, 0.97]}, {name: "Ravi", box: [0.13, 0.59, 0.56, 1]}];
  const asha = {box: [0.455, 0.417, 0.549, 0.968], score: 0.89}, ravi = {box: [0.173, 0.613, 0.5, 0.992], score: 0.8};
  assert.equal(judge(expected, [asha, ravi]).ok, true);
  const extra = judge(expected, [asha, ravi, {box: [0.938, 0.5, 1, 0.734], score: 0.6}]);
  assert.equal(extra.ok, false); assert.deepEqual(extra.extra, ["at the right edge"]); assert.match(extra.text, /an extra person at the right edge/);
  assert.equal(judge(expected, [asha, ravi, {box: [0.938, 0.5, 1, 0.734], score: 0.3}]).ok, true, "a weak detection is not a person");
  const gone = judge(expected, [asha]); assert.equal(gone.ok, false); assert.deepEqual(gone.missing, ["Ravi"]);
  assert.equal(judge([{name: "Far", box: [0.5, 0.5, 0.52, 0.56]}], []).ok, true, "a tiny far figure may go undetected");
  assert.equal(judge([], [{box: [0.3, 0.3, 0.6, 0.9], score: 0.9}]).ok, false, "nobody is expected, so anyone is extra");
  const edge = [{name: "Ravi", box: [0.9, 0.46, 1, 0.85], optional: true}];
  assert.equal(judge(edge, []).ok, true, "a figure cut off by the frame edge may go undetected");
  assert.equal(judge(edge, [{box: [0.94, 0.5, 1, 0.73], score: 0.6}]).ok, true, "and when it is detected it is not a stranger");
});

const rawGet = (port, p, headers = {}) => new Promise((ok, bad) => { http.get({host: "127.0.0.1", port, path: p, headers}, r => { r.resume(); r.on("end", () => ok(r)); }).on("error", bad); });

test("bad URLs and ranges get an answer, never a crash; dotfiles and repo files outside the app are not served", async () => {
  const s = await startServer(["--studio"]);
  try {
    assert.equal((await rawGet(s.port, "/%E0")).statusCode, 400);
    assert.equal((await rawGet(s.port, "/media/%E0")).statusCode, 400);
    fs.mkdirSync(path.join(s.dir, "media", "x"), {recursive: true}); fs.writeFileSync(path.join(s.dir, "media", "x", "a.png"), "12345");
    assert.equal((await rawGet(s.port, "/media/x/a.png", {range: "bytes=100-"})).statusCode, 416);
    assert.equal((await rawGet(s.port, "/media/x/a.png", {range: "bytes=1-2"})).statusCode, 206);
    for (const p of ["/.git/HEAD", "/package.json", "/CLAUDE.md", "/scripts/serve.js"]) assert.equal((await rawGet(s.port, p)).statusCode, 404, p);
    for (const p of ["/", "/takes.html", "/src/core/util.js"]) assert.equal((await rawGet(s.port, p)).statusCode, 200, p);
    // A shared folder's own html page is not served from the takes media, and media answers carry a strict policy.
    fs.mkdirSync(path.join(s.dir, "media", "takes", "s1"), {recursive: true}); fs.writeFileSync(path.join(s.dir, "media", "takes", "s1", "x.html"), "<script>1</script>");
    assert.equal((await rawGet(s.port, "/media/takes/s1/x.html")).statusCode, 403);
    const proof = await rawGet(s.port, "/media/proof.html");
    assert.equal(proof.statusCode, 200);
    assert.match(proof.headers["content-security-policy"], /script-src 'none'/);
    assert.equal(proof.headers["x-content-type-options"], "nosniff");
    assert.equal((await rawGet(s.port, "/api/studio")).statusCode, 200, "still answering");
  } finally { s.stop(); }
});

test("without the private finish scripts a shot job fails at once and says what to set; no second machine unless named", async () => {
  const s = await startServer(["--studio"], {STUDIO_FINISH_DIR: "/nonexistent-finish", STUDIO_LAPTOP: ""});
  try {
    const info = await (await fetch(s.base + "/api/studio")).json();
    assert.match(info.missing, /STUDIO_FINISH_DIR/);
    assert.equal(info.secondMachine, false);
    const id = JSON.parse(fs.readFileSync(s.file, "utf8")).shots[0].id;
    assert.equal((await fetch(s.base + "/api/studio/layout?shot=" + id, {method: "POST", headers: {"content-type": "video/webm"}, body: "fake"})).status, 200);
    const laptop = await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "shot", shot: id, target: "laptop"})});
    assert.equal(laptop.status, 400);
    assert.equal((await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "shot", shot: id})})).status, 200);
    const job = (await (await fetch(s.base + "/api/studio")).json()).jobs[0];
    assert.equal(job.state, "failed");
    assert.match(job.note, /^The generation lane needs finish_still\.py and finish_video\.py/);
  } finally { s.stop(); }
});

test("the takes status says when Blender is missing, so the take wall can say so before anyone clicks", async () => {
  const s = await startServer([], {REHEARSAL_BLENDER: "/nonexistent/blender"});
  try { assert.equal((await (await fetch(s.base + "/api/takes/status")).json()).blender, false); } finally { s.stop(); }
  const t = await startServer([], {REHEARSAL_BLENDER: process.execPath});
  try { assert.equal((await (await fetch(t.base + "/api/takes/status")).json()).blender, true); } finally { t.stop(); }
});

test("studio/local.env holds a machine's own settings: only STUDIO_ and COMFY_URL lines are read, a missing file is fine", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rs-env-")), "local.env");
  fs.writeFileSync(f, "# my machine\nSTUDIO_GPULOCK=/opt/gpu/lock.py\n STUDIO_SAY = \"/voices/say.py\" \nCOMFY_URL=http://127.0.0.1:8188\nPATH=/evil\nNODE_OPTIONS=--require x\nSTUDIO_LAPTOP=\n");
  assert.deepEqual(readLocalEnv(f), {STUDIO_GPULOCK: "/opt/gpu/lock.py", STUDIO_SAY: "/voices/say.py", COMFY_URL: "http://127.0.0.1:8188", STUDIO_LAPTOP: ""});
  assert.deepEqual(readLocalEnv(path.join(path.dirname(f), "none.env")), {});
  assert.match(missingTools("voice", {finishDir: "", say: ""}), /Set STUDIO_SAY/, "no voice script is named by default");
  // The worker reads the same file itself, by the same rules.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(STUDIO_|COMFY_URL)/.test(k)));
  const py = `import sys, json, os; sys.dont_write_bytecode = True; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "studio"))}); import worker; print(json.dumps([worker.read_local_env(${JSON.stringify(f)}), str(worker.SAY), os.environ["PATH"] != "/evil"]))`;
  const r = spawnSync("python3", ["-c", py], {env: {...env, STUDIO_ENV_FILE: f}, encoding: "utf8"});
  if (!r.error) assert.deepEqual(JSON.parse(r.stdout || JSON.stringify(r.stderr)), [readLocalEnv(f), "/voices/say.py", true]);
});

test("the pages carry a content security policy: own scripts only, nothing from a third party, inline script only in the single-file build", async () => {
  const s = await startServer([]);
  try {
    for (const p of ["/", "/index.html", "/takes.html"]) {
      const r = await fetch(s.base + p), html = await r.text(), csp = r.headers.get("content-security-policy");
      assert.match(csp, /default-src 'none'; script-src 'self'; /, p); assert.match(csp, /connect-src 'self'/); assert.match(csp, /frame-ancestors 'self'/);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      // What that policy would block must not be in the page: inline script, event attributes, files from another site.
      const tags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
      assert.equal(tags.length, 1, p); assert.equal(tags[0][2], ""); assert.doesNotMatch(html, /<[^>]+\son\w+=/);
      assert.doesNotMatch(html, /<(?:link|script|img)[^>]+(?:src|href)="https?:|@import|url\(\s*["']?https?:/);
      const src = /src="\.(\/[^"]+)"/.exec(tags[0][1])[1], js = await fetch(s.base + src);
      assert.equal(js.status, 200, src); assert.match(js.headers.get("content-type"), /javascript/);
    }
    const dist = (await fetch(s.base + "/dist/rehearsal-studio.html")).headers.get("content-security-policy");
    assert.match(dist, /script-src 'self' 'unsafe-inline'/); assert.match(dist, /default-src 'none'/);
  } finally { s.stop(); }
});

test("rejecting one clip leaves the pick on another clip of that camera", async () => {
  const s = await startServer([]);
  try {
    const P = JSON.parse(fs.readFileSync(s.file, "utf8")), id = P.shots[0].id;
    P.shots[0].takes = [1, 2].map(n => ({url: `media/${id}/take-${n}.mp4`, kind: "clip", camera: "A"}));
    fs.writeFileSync(s.file, JSON.stringify(P));
    const judge = (n, accepted) => fetch(s.base + "/api/takes/verdict", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({shot: id, camera: "A", clip: `media/${id}/take-${n}.mp4`, accepted})});
    const picks = () => JSON.parse(fs.readFileSync(s.file, "utf8")).shots[0].takes.map(t => !!t.pick);
    assert.equal((await judge(1, true)).status, 200); assert.equal((await judge(2, false)).status, 200);
    assert.deepEqual(picks(), [true, false]);
    await judge(2, true); assert.deepEqual(picks(), [false, true]);
    await judge(2, false); assert.deepEqual(picks(), [false, false]);
  } finally { s.stop(); }
});

test("a damaged scene file, a port in use and a scene that is too large each get a plain answer", async () => {
  const s = await startServer([]);
  const start = (file, port) => spawnSync(process.execPath, [path.join(ROOT, "scripts/serve.js"), file, "--port", String(port)], {encoding: "utf8", timeout: 20000});
  try {
    const busy = start(s.file, s.port);
    assert.equal(busy.status, 1); assert.match(busy.stderr, new RegExp(`^Port ${s.port} is in use`)); assert.doesNotMatch(busy.stderr, /\n\s+at /);
    const before = fs.readFileSync(s.file, "utf8");
    const big = await fetch(s.base + "/api/scene", {method: "PUT", body: "x".repeat(21e6)});
    assert.equal(big.status, 413); assert.match((await big.json()).error, /20 MB/);
    assert.equal(fs.readFileSync(s.file, "utf8"), before);
    fs.writeFileSync(s.file, before.slice(0, 100));
    const r = await fetch(s.base + "/api/scene"), said = (await r.json()).error;
    assert.equal(r.status, 500); assert.ok(said.includes(s.file), said);
    const bad = start(s.file, s.port + 1);
    assert.equal(bad.status, 1); assert.ok(bad.stderr.includes(s.file)); assert.doesNotMatch(bad.stderr, /\n\s+at /);
    assert.equal(fs.readFileSync(s.file, "utf8"), before.slice(0, 100), "the damaged file is left for repair");
  } finally { s.stop(); }
});

test("the worker quotes apostrophes for ffmpeg and does not take a silent second machine for an idle one", () => {
  const py = `import sys, json; sys.dont_write_bytecode = True; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "studio"))}); import worker
out = []
for reply in ["", "{}", '{"queue_running": [], "queue_pending": []}', '{"queue_running": [1], "queue_pending": []}']:
    worker.ssh = lambda *a, **k: reply
    out.append(worker.laptop_idle())
print(json.dumps([out, worker.concat_line("/a/Bob's film/s.mp4"), worker.filter_path("/a/Bob's film/c.ass")]))`;
  const r = spawnSync("python3", ["-c", py], {env: {...process.env, STUDIO_ENV_FILE: "/nonexistent"}, encoding: "utf8"});
  if (!r.error) assert.deepEqual(JSON.parse(r.stdout || JSON.stringify(r.stderr)), [[null, null, true, false], "file '/a/Bob'\\''s film/s.mp4'\n", "'/a/Bob\\'\\''s film/c.ass'"]);
});

test("a chair the scene does not place is not asked for a second time", () => {
  const P = exampleProject();
  const sh = {...P.shots[0], look: "A small office. One wooden chair, no other furniture. One plain door.", props: []};
  const preset = {style: "a photograph"}, ar = 16 / 9;
  for (const text of [stillPrompt(P, sh, preset, false, ar), videoPrompt(P, sh, 0, preset, ar)]) assert.ok(!text.includes("One wooden chair") && text.includes("One plain door."), text);
});

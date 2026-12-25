import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {saveScene, loadScene, readMetrics} from "../mcp/store.js";
import {exampleProject} from "../src/core/project.js";
import {runTakes, pickTake} from "../scripts/takes.js";
import {usedCameras} from "../scripts/shoot.js";
import {stubBlender} from "./stubs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const exe = (f, body) => { fs.writeFileSync(f, `#!${process.execPath}\n${body}`); fs.chmodSync(f, 0o755); return f; };

// A server on a spare port. The "Blender" and the "python worker" are stubs, so no GPU and no Blender are involved.
async function start(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-shoot-srv-")), file = path.join(dir, "scene.json"), port = 20000 + Math.floor(Math.random() * 20000);
  saveScene(file, exampleProject());
  const worker = exe(path.join(dir, "fake-python.mjs"), `import fs from "node:fs"; import path from "node:path";
const spec = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], "utf8")), n = spec.take, clip = path.join(spec.dir, "take-" + n + ".mp4"), still = path.join(spec.dir, "take-" + n + "-f0.png");
fs.writeFileSync(clip, "clip"); fs.writeFileSync(still, "png");
fs.writeFileSync(path.join(spec.dir, "spec-seen-" + spec.job_tag + ".json"), JSON.stringify({video: spec.video_prompt, still: spec.still_prompt, seed: spec.seed}));
fs.writeFileSync(spec.out, JSON.stringify({note: "stub", takes: [{path: still, kind: "still", target: "qwen-edit-2511", note: "first frame"}, {path: clip, kind: "clip", target: "ltx", note: "stub clip"}]}));
`);
  const finish = path.join(dir, "finish"); fs.mkdirSync(finish); for (const f of ["finish_still.py", "finish_video.py"]) fs.writeFileSync(path.join(finish, f), "");
  const p = spawn(process.execPath, [path.join(ROOT, "scripts/serve.js"), file, "--port", String(port), ...args], {stdio: ["ignore", "pipe", "pipe"],
    env: {...process.env, STUDIO_GPULOCK: "", STUDIO_LAPTOP: "", STUDIO_FINISH_DIR: finish, STUDIO_PYTHON: worker, REHEARSAL_BLENDER: stubBlender(dir), REHEARSAL_RENDER_LOCK: path.join(dir, "render.lock")}});
  await new Promise((ok, bad) => { p.stdout.on("data", d => String(d).includes("http://") && ok()); p.on("exit", c => bad(new Error("server exited " + c))); });
  return {dir, file, base: `http://127.0.0.1:${port}`, stop: () => p.kill()};
}
const post = (s, url, body) => fetch(s.base + url, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)});
async function until(s, ids) {
  for (let i = 0; i < 150; i++) {
    const jobs = (await (await fetch(s.base + "/api/studio")).json()).jobs, mine = jobs.filter(j => ids.includes(j.id));
    if (mine.length === ids.length && mine.every(j => /^(done|failed)$/.test(j.state))) return mine;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("jobs did not finish");
}

test("shoot without --studio is refused in plain words, and so is a re-roll", async () => {
  const s = await start([]);
  try {
    const id = loadScene(s.file).shots[0].id;
    const r = await post(s, "/api/takes/shoot", {shot: id});
    assert.equal(r.status, 409); assert.match((await r.json()).error, /--studio/);
    const P = loadScene(s.file); P.shots[0].takes.push({url: "media/x/take-1.mp4", kind: "clip", note: "", target: "", pick: false, camera: "A"}); saveScene(s.file, P);
    const rr = await post(s, "/api/takes/verdict", {shot: id, camera: "A", clip: "media/x/take-1.mp4", accepted: false, reroll: true});
    assert.equal(rr.status, 409);
    const ok = await post(s, "/api/takes/verdict", {shot: id, camera: "A", clip: "media/x/take-1.mp4", accepted: true, frameScore: 5, by: "you"});
    assert.equal(ok.status, 200, "accepting needs no studio");
  } finally { s.stop(); }
});

test("shoot and verdict: take in use -> layout -> jobs per camera -> accept and re-roll, all in the metrics log", async () => {
  const s = await start(["--studio"]);
  try {
    const id = loadScene(s.file).shots[0].id;
    const none = await post(s, "/api/takes/shoot", {shot: id});
    assert.equal(none.status, 400); assert.match((await none.json()).error, /no take in use/);
    const f = await runTakes({sceneFile: s.file, shot: 1, count: 6, render: false}), take = f.takes.find(k => usedCameras(k).length > 1), cams = usedCameras(take);
    pickTake({sceneFile: s.file, shot: 1, take: take.id});
    assert.equal((await post(s, "/api/takes/shoot", {shot: id, cameras: ["Z"]})).status, 400);

    const r = await post(s, "/api/takes/shoot", {shot: id});
    assert.equal(r.status, 202);
    const out = await r.json();
    assert.equal(out.take, take.id); assert.deepEqual(out.cameras, cams); assert.equal(out.jobs.length, cams.length);
    assert.equal((await post(s, "/api/takes/shoot", {shot: id})).status, 409, "a second shoot while the first is running is refused");
    const jobs = await until(s, out.jobs);
    assert.deepEqual(jobs.map(j => j.state), cams.map(() => "done"), JSON.stringify(jobs));
    assert.deepEqual(jobs.map(j => j.camera), cams, "camera A first");
    assert.ok(jobs.every(j => j.source === "take " + take.id));

    const P = loadScene(s.file), clips = P.shots[0].takes.filter(t => t.kind === "clip");
    assert.deepEqual(clips.map(c => c.camera).sort(), cams);
    const seen = JSON.parse(fs.readFileSync(fs.readdirSync(path.join(s.dir, "media", id)).filter(f => f.startsWith("spec-seen-")).map(f => path.join(s.dir, "media", id, f))[0], "utf8"));
    assert.match(seen.video, /Hold the start frame's lighting and colour exactly/);
    assert.match(seen.still, /deep shadow/); assert.ok(!/FRAME GATE/.test(seen.video + seen.still));

    const bad = c => post(s, "/api/takes/verdict", {shot: id, camera: "A", clip: clips[0].url, accepted: true, frameScore: c});
    assert.equal((await bad(9)).status, 400);
    assert.equal((await post(s, "/api/takes/verdict", {shot: id, camera: "A", clip: "media/nope.mp4", accepted: true})).status, 404);
    assert.equal((await post(s, "/api/takes/verdict", {shot: id, camera: "A", clip: clips[0].url})).status, 400);
    const a = clips.find(c => c.camera === "A");
    const rr = await post(s, "/api/takes/verdict", {shot: id, camera: "A", clip: a.url, accepted: false, reroll: true, frameScore: 2, note: "flat light", by: "you"});
    assert.equal(rr.status, 200);
    const job = (await rr.json()).job; assert.ok(job);
    await until(s, [job]);
    const now = loadScene(s.file).shots[0].takes.filter(t => t.kind === "clip" && t.camera === "A");
    assert.equal(now.length, 2); assert.ok(now.every(t => !t.pick));
    assert.equal((await post(s, "/api/takes/verdict", {shot: id, camera: "A", clip: now[1].url, accepted: true, frameScore: 4})).status, 200);
    assert.deepEqual(loadScene(s.file).shots[0].takes.filter(t => t.pick).map(t => t.url), [now[1].url]);

    const ev = readMetrics(s.file);
    assert.deepEqual(ev.map(e => e.event).filter(e => e !== "generation" && e !== "verdict"), ["explore", "pick", "layout"]);
    assert.equal(ev.filter(e => e.event === "generation").length, cams.length + 1);
    const g = ev.find(e => e.event === "generation");
    assert.deepEqual([g.shot, g.state, g.source, typeof g.seed, typeof g.seconds], [id, "done", "take " + take.id, "number", "number"]);
    assert.ok(/take-\d+\.mp4$/.test(g.clip));
    const v = ev.filter(e => e.event === "verdict"); assert.deepEqual(v.map(e => [e.accepted, e.frameScore]), [[false, 2], [true, 4]]);
    assert.equal(v[0].note, "flat light");
    assert.ok(ev.every(e => /^\d{4}-\d\d-\d\dT/.test(e.t)));

    const proof = await fetch(s.base + "/media/proof.html");
    assert.equal(proof.status, 200); assert.match(proof.headers.get("content-type"), /html/);
    const html = await proof.text(); assert.match(html, /Proof:/); assert.match(html, /The numbers/); assert.match(html, /not measured yet/);
    assert.equal((await fetch(s.base + "/media/proof/..%2f..%2fscene.json")).status, 403);
  } finally { s.stop(); }
});

test("a failing Blender fails the held jobs with its reason instead of leaving them waiting", async () => {
  const s = await start(["--studio"]);
  try {
    const id = loadScene(s.file).shots[0].id;
    await runTakes({sceneFile: s.file, shot: 1, count: 3, render: false}); pickTake({sceneFile: s.file, shot: 1, take: "T01"});
    // The server was started with the good stub; point it at nothing by removing the stub file.
    fs.rmSync(path.join(s.dir, "fake-blender.mjs"));
    const out = await (await post(s, "/api/takes/shoot", {shot: id})).json();
    const jobs = await until(s, out.jobs);
    assert.ok(jobs.every(j => j.state === "failed" && /Blender/.test(j.note)), JSON.stringify(jobs));
  } finally { s.stop(); }
});

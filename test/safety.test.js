// Nothing a creator made may be lost or overwritten without a word, and nothing sent to the server may stop it.
import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {spawn, spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {exampleProject, sanitizeProject, LIMITS} from "../src/core/project.js";
import {exploreTakes, reviewTake, safeTakes, AS_BLOCKED} from "../src/core/takes.js";
import * as store from "../mcp/store.js";
import {runTakes, pickTake, undoPick, redoPick} from "../scripts/takes.js";
import {writeProof} from "../scripts/metrics.js";
import {shootTake} from "../scripts/shoot.js";
import {createSaver} from "../src/app/saver.js";

process.env.REHEARSAL_RENDER_LOCK = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rs-lock-")), "render.lock");
const {saveScene, loadScene, readTakes, writeTakes, takesPath, sceneVersion} = store;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpScene = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-safe-")), file = path.join(dir, "scene.json"); saveScene(file, exampleProject()); return file; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function startServer(args = [], env = {}, file = tmpScene()) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(process.execPath, [path.join(ROOT, "scripts/serve.js"), file, "--port", String(port), ...args], {stdio: ["ignore", "pipe", "pipe"], env: {...process.env, STUDIO_ENV_FILE: "/nonexistent", STUDIO_GPULOCK: "", STUDIO_LAPTOP: "", STUDIO_PRESETS: "/nonexistent", ...env}});
  await new Promise((ok, bad) => { p.stdout.on("data", d => String(d).includes("http://") && ok()); p.on("exit", c => bad(new Error("server exited " + c))); });
  return {file, port, base: `http://127.0.0.1:${port}`, up: () => p.exitCode === null, stop: () => p.kill()};
}
// One request sent as raw bytes; pieces are sent apart. Resolves to everything the server answers.
const raw = (port, ...pieces) => new Promise(ok => { const c = net.connect(port, "127.0.0.1"); let out = ""; c.on("data", d => { out += d; }); c.on("close", () => ok(out)); c.on("error", () => ok(out));
  (async () => { for (const p of pieces) { c.write(p); await sleep(60); } })(); });
const media = (file, id, take) => { const dir = path.join(path.dirname(takesPath(file, id)), take); fs.mkdirSync(dir, {recursive: true}); fs.writeFileSync(path.join(dir, "cut.mp4"), "x"); return {cameras: {}, cut: `${take}/cut.mp4`, sheet: null, blend: null}; };

test("an address the server cannot read gets a 400 and the server keeps running", async () => {
  const s = await startServer();
  try {
    for (const p of ["//", "///", "//["]) assert.match(await raw(s.port, `GET ${p} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 400/, p);
    assert.equal((await fetch(s.base + "/api/scene")).status, 200); assert.ok(s.up());
  } finally { s.stop(); }
});

test("a letter split between two parts of a save arrives whole", async () => {
  const s = await startServer();
  try {
    const P = loadScene(s.file); P.title = "नमस्ते"; const body = Buffer.from(JSON.stringify(P)), cut = body.indexOf(Buffer.from("म")) + 1;
    const out = await raw(s.port, `PUT /api/scene HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`, body.subarray(0, cut), body.subarray(cut));
    assert.match(out, /^HTTP\/1\.1 200/); assert.equal(loadScene(s.file).title, "नमस्ते");
  } finally { s.stop(); }
});

test("a scene that is too large is refused with an answer", async () => {
  const s = await startServer();
  try {
    const r = await fetch(s.base + "/api/scene", {method: "PUT", body: " ".repeat(20e6 + 10)});
    assert.equal(r.status, 413); assert.match((await r.json()).error, /at most 20 MB/);
  } finally { s.stop(); }
});

test("exploring again after the shot's length changed keeps the camera before the pick, the take in use and kept takes", async () => {
  const file = tmpScene(), P = loadScene(file), id = P.shots[0].id, own = P.shots[0].cam;
  await runTakes({sceneFile: file, shot: id, render: false});
  store.updateTakes(file, id, f => { for (const k of f.takes) k.media = media(file, id, k.id); reviewTake(f, "T02", "keep", "good light", "you"); });
  pickTake({sceneFile: file, shot: id, take: "T01"});
  const Q = loadScene(file); Q.shots[0].duration = 6; saveScene(file, Q);
  const f = await runTakes({sceneFile: file, shot: id, render: false}), dir = path.dirname(takesPath(file, id));
  assert.deepEqual(f.takes.slice(0, 2).map(k => [k.id, k.made && k.made.duration]), [["T01", 5], ["T02", 5]]);
  assert.equal(f.duration, 6); assert.ok(f.takes.slice(2).every(k => !k.made));
  assert.ok(fs.existsSync(path.join(dir, "T01/cut.mp4")) && fs.existsSync(path.join(dir, "T02/cut.mp4")) && !fs.existsSync(path.join(dir, "T03")));
  assert.deepEqual(undoPick({sceneFile: file, shot: id}).shot.cam, own);
  // Back at the old length, the carried take is an ordinary one again.
  const R = loadScene(file); R.shots[0].duration = 5; saveScene(file, R);
  const g = await runTakes({sceneFile: file, shot: id, render: false});
  assert.deepEqual(g.takes.filter(k => ["T01", "T02"].includes(k.id)).map(k => [k.id, k.made]), [["T02", undefined]]);
});

test("exploring without Blender does not delete takes that were rendered", async () => {
  const file = tmpScene(), id = loadScene(file).shots[0].id, bin = "/nonexistent/blender";
  await assert.rejects(runTakes({sceneFile: file, shot: id, blender: bin, quiet: true}), /not rendered: Blender was not found/);
  assert.equal(readTakes(file, id).takes.length, 6, "with nothing to lose, the takes are written as floor plans");
  store.updateTakes(file, id, f => { for (const k of f.takes) k.media = media(file, id, k.id); });
  const was = fs.readFileSync(takesPath(file, id), "utf8");
  await assert.rejects(runTakes({sceneFile: file, shot: id, blender: bin, quiet: true}), /nothing was changed: exploring again would delete 6 rendered takes/);
  assert.equal(fs.readFileSync(takesPath(file, id), "utf8"), was); assert.ok(fs.existsSync(path.join(path.dirname(takesPath(file, id)), "T06/cut.mp4")));
});

test("undo keeps actors changed after the pick, and what it replaces can be brought back", () => {
  const file = tmpScene(), P = loadScene(file), id = P.shots[0].id, own = P.shots[0], f = exploreTakes(P, 0, {blocking: true});
  const mir = f.takes.find(k => k.parts.blocking && k.parts.blocking !== AS_BLOCKED); mir.media = media(file, id, mir.id); writeTakes(file, id, f);
  const pick = () => pickTake({sceneFile: file, shot: id, take: mir.id}), undo = () => undoPick({sceneFile: file, shot: id}).shot, edit = fn => { const Q = loadScene(file); fn(Q.shots[0]); saveScene(file, Q); };
  pick(); undo();
  assert.deepEqual([loadScene(file).shots[0].chars, loadScene(file).shots[0].cam], [own.chars, own.cam], "an untouched variant is taken back whole");
  pick(); edit(sh => { sh.cam.keys[0].x = 1.23; sh.chars.push({...sh.chars[0], id: "mira", name: "Mira"}); });
  const mine = loadScene(file).shots[0]; undo();
  const back = loadScene(file).shots[0];
  assert.deepEqual(back.cam, own.cam); assert.deepEqual(back.chars, mine.chars, "Mira and the staging she was added to stay");
  assert.equal(back.takes.length, 0);
  const again = redoPick({sceneFile: file, shot: id}), now = loadScene(file).shots[0];
  assert.deepEqual([now.cam, now.chars, now.takes], [mine.cam, mine.chars, mine.takes]);
  assert.equal(again.file.takes.find(k => k.picked).id, mir.id); assert.equal(again.file.redo, undefined);
  assert.deepEqual(undo().cam, own.cam, "and undo works again after it");
  assert.throws(() => undo(), /nothing to undo/);
});

test("a pick that waits for the lock keeps an edit saved meanwhile", async () => {
  const file = tmpScene(), P = loadScene(file), id = P.shots[0].id; writeTakes(file, id, exploreTakes(P, 0));
  const lock = takesPath(file, id) + ".lock"; fs.writeFileSync(lock, process.pid + "\n");
  const cli = spawn(process.execPath, [path.join(ROOT, "scripts/takes.js"), file, "--shot", id, "--pick", "T01"], {stdio: "ignore"}), done = new Promise(r => cli.on("close", r));
  await sleep(700); P.shots[1].name = "Renamed meanwhile"; saveScene(file, P); fs.unlinkSync(lock);
  assert.equal(await done, 0); assert.equal(loadScene(file).shots[1].name, "Renamed meanwhile"); assert.equal(readTakes(file, id).takes[0].picked, true);
});

test("two agents adding shots at the same time lose none", async () => {
  const file = tmpScene(), N = 80, procs = ["one", "two"].map(tag => ({tag, p: spawn(process.execPath, [path.join(ROOT, "mcp/server.js"), file], {stdio: ["pipe", "pipe", "pipe"]})}));
  await Promise.all(procs.map(({p}) => new Promise(r => p.stderr.once("data", r))));       // both are up before either starts
  const outs = await Promise.all(procs.map(({tag, p}) => new Promise(ok => {
    let out = ""; p.stdout.on("data", d => { out += d; if (out.split("\n").length > N) p.stdin.end(); }); p.on("close", () => ok(out));
    for (let i = 0; i < N; i++) p.stdin.write(JSON.stringify({jsonrpc: "2.0", id: i, method: "tools/call", params: {name: "add_shot", arguments: {name: `${tag} ${i}`}}}) + "\n");
  })));
  for (const o of outs) assert.ok(!o.includes('"isError":true'), o.slice(0, 300));
  assert.equal(loadScene(file).shots.length, 2 + 2 * N); assert.ok(!fs.existsSync(file + ".lock"));
});

test("a full list refuses the new entry instead of dropping an old one", async () => {
  const file = tmpScene(), P = loadScene(file), sh = P.shots[0];
  sh.lines = Array.from({length: LIMITS.lines}, (_, i) => ({t: i === 0 ? 5 : 1, who: "Asha", text: "line " + i})); saveScene(file, P);
  const r = spawnSync(process.execPath, [path.join(ROOT, "mcp/server.js"), file], {input: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: "add_line", arguments: {shot: 1, who: "Ravi", text: "one too many", t: 0}}}) + "\n", encoding: "utf8"});
  assert.match(r.stdout, /can hold at most 60 lines/); assert.match(r.stdout, /"isError":true/);
  assert.equal(loadScene(file).shots[0].lines.length, 60); assert.ok(loadScene(file).shots[0].lines.some(l => l.t === 5));
  for (const k of ["chars", "props", "cuts"]) { const Q = loadScene(file); Q.shots[0][k] = Array(LIMITS[k] + 1).fill({t: 0}); assert.throws(() => saveScene(file, Q), new RegExp(`at most ${LIMITS[k]}`)); }
});

test("a damaged takes file is reported and left as it is", async () => {
  const file = tmpScene(), P = loadScene(file), id = P.shots[0].id; writeTakes(file, id, exploreTakes(P, 0));
  const f = takesPath(file, id), broken = fs.readFileSync(f, "utf8").slice(0, -1); fs.writeFileSync(f, broken);
  await assert.rejects(runTakes({sceneFile: file, shot: id, render: false}), /takes\.json is damaged/);
  assert.equal(fs.readFileSync(f, "utf8"), broken);
  assert.ok(writeProof(file).file, "the proof page still opens");
});

test("two different saves in a row never share a version", () => {
  const file = tmpScene(), P = loadScene(file), seen = new Set();
  for (let i = 0; i < 200; i++) { P.title = "v" + i; saveScene(file, P); seen.add(sceneVersion(file)); }
  assert.equal(seen.size, 200); assert.equal(sceneVersion(file + ".none"), "0");
});

test("a scene file that goes missing is reported, not replaced by the example", async () => {
  const s = await startServer();
  try {
    const v = (await (await fetch(s.base + "/api/scene")).json()).version, P = loadScene(s.file); fs.renameSync(s.file, s.file + ".moved");
    const r = await fetch(s.base + "/api/scene?since=" + v); assert.equal(r.status, 404); assert.match((await r.json()).error, /is missing/);
    assert.equal((await fetch(s.base + "/api/scene", {method: "PUT", headers: {"x-base-version": v}, body: JSON.stringify(P)})).status, 404);
    assert.ok(!fs.existsSync(s.file));
    fs.renameSync(s.file + ".moved", s.file); assert.equal((await fetch(s.base + "/api/scene?since=" + v)).status, 204);
  } finally { s.stop(); }
});

test("links planted in a shared scene folder redirect no write, and a take's label is one line", {skip: process.platform === "win32" && "links need extra rights on Windows"}, () => {
  const file = tmpScene(), id = loadScene(file).shots[0].id, dir = path.join(path.dirname(file), "media"), out = path.join(path.dirname(file), "outside.txt");
  fs.mkdirSync(dir, {recursive: true}); fs.writeFileSync(out, "untouched");
  for (const f of ["proof.html", "metrics.jsonl"]) fs.symlinkSync(out, path.join(dir, f));
  store.logEvent(file, {event: "explore", shot: id}); writeProof(file);
  assert.equal(fs.readFileSync(out, "utf8"), "untouched"); assert.match(fs.readFileSync(path.join(dir, "proof.html"), "utf8"), /^<!DOCTYPE html>/);
  const k = safeTakes({takes: [{id: "T01", label: "a\nssh-rsa AAAA\r\nb", why: "x\u2028y"}]}).takes[0];
  assert.deepEqual([k.label, k.why], ["a ssh-rsa AAAA b", "x y"]);
});

test("a missing Python fails the job and says so; the server and its queue go on", async () => {
  const s = await startServer(["--studio"], {STUDIO_PYTHON: "/nonexistent/python"});
  try {
    for (let n = 1; n <= 2; n++) {
      assert.equal((await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "cut", shot: loadScene(s.file).shots[0].id})})).status, 200);
      let j; for (let i = 0; i < 50; i++) { j = (await (await fetch(s.base + "/api/studio")).json()).jobs[n - 1]; if (j.state === "failed") break; await sleep(50); }
      assert.equal(j.note, 'The worker could not start: Python 3 was not found at "/nonexistent/python". Install it, or set STUDIO_PYTHON to its path.');
    }
    assert.ok(s.up());
  } finally { s.stop(); }
});

test("a layout upload that breaks off keeps the layout that was there", async () => {
  const s = await startServer(["--studio"]);
  try {
    const id = loadScene(s.file).shots[0].id, f = path.join(path.dirname(s.file), "media", id, "layout.mp4"), url = "/api/studio/layout?shot=" + id;
    assert.equal((await fetch(s.base + url, {method: "POST", headers: {"content-type": "video/mp4"}, body: "whole"})).status, 200);
    await new Promise(ok => { const c = net.connect(s.port, "127.0.0.1", () => { c.write(`POST ${url} HTTP/1.1\r\nHost: localhost\r\nContent-Type: video/mp4\r\nContent-Length: 500\r\n\r\npartial`); setTimeout(() => { c.destroy(); setTimeout(ok, 150); }, 100); }); });
    assert.equal(fs.readFileSync(f, "utf8"), "whole"); assert.ok(s.up());
    assert.equal((await fetch(s.base + url, {method: "POST", headers: {"content-type": "video/webm"}, body: "new"})).status, 200);
    assert.ok(!fs.existsSync(f) && fs.existsSync(f.replace("mp4", "webm")));
  } finally { s.stop(); }
});

test("a media file that cannot be opened gets an error and the server keeps running", {skip: (process.platform === "win32" || process.getuid() === 0) && "file modes do not apply here"}, async () => {
  const s = await startServer();
  try {
    const dir = path.join(path.dirname(s.file), "media/takes/x"); fs.mkdirSync(dir, {recursive: true}); fs.writeFileSync(path.join(dir, "a.mp4"), "abc", {mode: 0}); fs.writeFileSync(path.join(dir, "empty.mp4"), "");
    assert.equal((await fetch(s.base + "/media/takes/x/a.mp4")).status, 403);
    assert.equal((await fetch(s.base + "/media/takes/x/empty.mp4")).status, 200); assert.ok(s.up());
  } finally { s.stop(); }
});

test("a second-machine job, painted from the grey layout frame, is not told about marker colours", async () => {
  const s = await startServer(["--studio"], {STUDIO_LAPTOP: "nowhere.invalid", STUDIO_PYTHON: "/nonexistent/python", STUDIO_FINISH_DIR: (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "rs-fin-")); for (const f of ["finish_still.py", "finish_video.py"]) fs.writeFileSync(path.join(d, f), ""); return d; })()});
  try {
    const id = loadScene(s.file).shots[0].id, dir = path.join(path.dirname(s.file), "media", id);
    await fetch(s.base + "/api/studio/layout?shot=" + id, {method: "POST", headers: {"content-type": "video/mp4"}, body: "x"}); fs.writeFileSync(path.join(dir, "layout-paint.png"), "x");
    const spec = async (n, target) => { await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "shot", shot: id, target})}); const f = path.join(dir, `job-${n}.json`); for (let i = 0; i < 50 && !fs.existsSync(f); i++) await sleep(40); await sleep(100); return JSON.parse(fs.readFileSync(f, "utf8")); };
    assert.match((await spec(1, "local")).still_prompt, /coloured figures in image 1/);
    const far = await spec(2, "laptop"); assert.equal(far.paint, null); assert.doesNotMatch(far.still_prompt, /coloured figures|marker|is the red figure/);
  } finally { s.stop(); }
});

test("shoot asks the default server and names it when nothing answers", () => {
  const file = tmpScene(), r = spawnSync(process.execPath, [path.join(ROOT, "scripts/shoot.js"), file, "--shot", "1", "--server", "http://localhost:1"], {encoding: "utf8"});
  assert.equal(r.status, 1); assert.match(r.stderr, /^No server answers at http:\/\/localhost:1\. Start it with/);
  const usage = spawnSync(process.execPath, [path.join(ROOT, "scripts/shoot.js")], {encoding: "utf8"}).stderr, port = /const PORT = .*: (\d+);/.exec(fs.readFileSync(path.join(ROOT, "scripts/serve.js"), "utf8"))[1];
  assert.ok(usage.includes("http://localhost:" + port), usage);
});

test("the app keeps trying to save, says why it could not, and never sends two saves at once", async () => {
  let fail = true, sending = 0, most = 0; const said = [], sent = [];
  const saver = createSaver({wait: 5, retry: 20, report: m => said.push(m), send: async () => { most = Math.max(most, ++sending); await sleep(5); sending--; if (fail) throw new Error("disk full"); sent.push(1); }});
  saver.soon(); await sleep(80);
  assert.ok(saver.pending && said.length >= 2 && said.every(m => m === "disk full"));
  fail = false; await sleep(60); assert.equal(saver.pending, false); assert.equal(said.at(-1), ""); assert.equal(sent.length, 1, "once it is saved it stops");
  saver.soon(); await Promise.all([saver.now(), saver.now()]); assert.equal(most, 1); assert.equal(saver.pending, false);
  fail = true; await assert.rejects(saver.now(), /disk full/); fail = false; await sleep(60); assert.equal(saver.pending, false);
});

test("a scene file that is already over a limit is never trimmed by a later save", async () => {
  const file = tmpScene(), P = loadScene(file), sh = P.shots[0];
  sh.chars = Array.from({length: 15}, (_, i) => ({...sh.chars[0], id: "c" + i, name: "Extra " + (i + 1)}));
  const text = JSON.stringify(P); fs.writeFileSync(file, text);
  assert.equal(loadScene(file).shots[0].chars.length, 12, "reading shows what fits");
  assert.throws(() => store.updateScene(file, p => { p.title = "edited"; }), /nothing was saved.*at most 12 actors/s);
  assert.throws(() => saveScene(file, loadScene(file)), /nothing was saved/, "what a page loaded from it cannot replace it either");
  const s = await startServer(["--studio"], {}, file);
  try {
    const got = await (await fetch(s.base + "/api/scene")).json();
    const put = await fetch(s.base + "/api/scene", {method: "PUT", headers: {"content-type": "application/json", "x-base-version": got.version}, body: JSON.stringify(got.project)});
    assert.equal(put.status, 400); assert.match((await put.json()).error, /at most 12 actors/);
    const job = await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "cut"})});
    assert.equal(job.status, 400, "no job whose result could not be attached"); assert.match((await job.json()).error, /at most 12 actors/);
  } finally { s.stop(); }
  assert.equal(fs.readFileSync(file, "utf8"), text);
  P.shots[0].chars.length = 12; fs.writeFileSync(file, JSON.stringify(P));
  assert.equal(store.updateScene(file, p => { p.title = "edited"; }).title, "edited", "cut down by hand, it saves again");
});

test("a studio job and a layout job replace a link planted under their names instead of writing through it", {skip: process.platform === "win32" && "links need extra rights on Windows"}, async () => {
  const file = tmpScene(), dir = path.dirname(file), id = loadScene(file).shots[0].id;
  const plant = (where, name) => { const out = path.join(dir, `outside-${name}`); fs.writeFileSync(out, "untouched"); fs.mkdirSync(where, {recursive: true}); fs.symlinkSync(out, path.join(where, name)); return out; };
  const cuts = path.join(dir, "media", "cuts"), planted = ["job-1.json", "job-1.log"].map(n => plant(cuts, n));
  const s = await startServer(["--studio"], {STUDIO_PYTHON: process.execPath}, file);       // "node -u worker.py ..." stops at once
  try {
    assert.equal((await fetch(s.base + "/api/studio/jobs", {method: "POST", body: JSON.stringify({kind: "cut"})})).status, 200);
    let j; for (let i = 0; i < 100; i++) { j = (await (await fetch(s.base + "/api/studio")).json()).jobs[0]; if (j.state === "failed") break; await sleep(50); }
    assert.equal(j.state, "failed");
  } finally { s.stop(); }
  for (const out of planted) assert.equal(fs.readFileSync(out, "utf8"), "untouched", out);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cuts, "job-1.json"), "utf8")).kind, "cut");
  assert.ok(fs.lstatSync(path.join(cuts, "job-1.log")).isFile(), "the log is a file of its own");

  await runTakes({sceneFile: file, shot: id, render: false});
  const take = pickTake({sceneFile: file, shot: id, take: "T01"}).take, takeDir = path.join(path.dirname(takesPath(file, id)), take.id);
  const out = plant(takeDir, "layout-job.json");
  await assert.rejects(shootTake({sceneFile: file, shot: id, blender: "/nonexistent/blender", quiet: true}), /Blender was not found/);
  assert.equal(fs.readFileSync(out, "utf8"), "untouched");
  assert.ok(fs.lstatSync(path.join(takeDir, "layout-job.json")).isFile());
});

test("the painter needs STUDIO_FINISH_DIR and has no folder of its own to fall back to", () => {
  const painter = path.join(ROOT, "studio", "painter.py"), dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-paint-"));
  assert.doesNotMatch(fs.readFileSync(painter, "utf8"), /Path\.home|expanduser|environ\.get\("HOME"/);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(STUDIO_|COMFY_URL)/.test(k)));
  const run = extra => spawnSync("python3", [painter, "paint", "in.png", path.join(dir, "out.png"), "--prompt", "a room"], {encoding: "utf8", cwd: dir, env: {...env, STUDIO_ENV_FILE: "/nonexistent", PYTHONDONTWRITEBYTECODE: "1", ...extra}});
  const r = run({});
  if (r.error) return;                                        // no python3 on this machine
  assert.notEqual(r.status, 0); assert.match(r.stderr, /Set STUDIO_FINISH_DIR/);
  fs.writeFileSync(path.join(dir, "comfy.py"), "raise SystemExit('the given folder was used')\n");
  assert.match(run({STUDIO_FINISH_DIR: dir}).stderr, /the given folder was used/);
});

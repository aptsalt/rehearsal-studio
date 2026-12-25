import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {EventEmitter} from "node:events";
import {exampleProject, sanitizeProject} from "../src/core/project.js";
import {applyNote, setDuration} from "../src/core/notes.js";
import {saveScene} from "../mcp/store.js";
import {buildProof} from "../scripts/metrics.js";

const AR = 9 / 16;

test("notes: an actor can face or walk to the camera, 'holds still' is not a carry, and a tiny length is the 1 s minimum", () => {
  const p = sanitizeProject(exampleProject()), sh = p.shots[0], ravi = sh.chars.find(c => c.name === "Ravi");
  let r = applyNote(p, 0, "Ravi faces the camera", 1, AR);
  assert.match(r.changes[0], /Ravi faces the camera/);
  assert.equal(ravi.keys.find(k => k.t === 1).look, "cam");
  r = applyNote(p, 0, "Ravi walks to the camera", 1, AR);
  assert.match(r.changes[0], /Ravi walks .* to the camera/);
  r = applyNote(p, 0, "Ravi holds still", 0, AR);
  assert.deepEqual(r.changes, ["Ravi holds position for the whole shot."]);
  assert.equal(setDuration(sh, 0.2), 1);
  assert.equal(setDuration(sh, NaN), 5);
});

test("the proof page is still written when a shot id cannot name a takes folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-fix-")), file = path.join(dir, "scene.json");
  try {
    const p = sanitizeProject(exampleProject()); p.shots[0].id = "shot 1!";
    assert.match(buildProof(p, file, [{t: "2026-12-24T10:00:00.000Z", event: "explore", shot: "shot 1!", takes: 2, seconds: 5, blocking: false}]), /<h2>Shot 1/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test("studio: a worker that cannot start fails its job, and a broken layout upload keeps the old layout", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-fix-")), file = path.join(dir, "scene.json");
  try {
    process.env.STUDIO_ENV_FILE = path.join(dir, "none.env"); process.env.STUDIO_PYTHON = path.join(dir, "no-such-python");
    const {mountStudio} = await import("../scripts/studio.js");
    const p = sanitizeProject(exampleProject()); saveScene(file, p);
    const handle = mountStudio(file), id = p.shots[0].id;
    const call = (req, url) => new Promise(ok => handle(req, {writeHead(code) { this.code = code; }, end(b) { ok({code: this.code, body: b}); }}, new URL(url, "http://localhost")));
    const upload = (fill) => { const req = Object.assign(new EventEmitter(), {method: "POST", headers: {"content-type": "video/webm"}, destroy() {}}); const done = call(req, "/api/studio/layout?shot=" + id); setImmediate(() => fill(req)); return done; };
    assert.equal((await upload(req => { req.emit("data", Buffer.from("good")); req.emit("end"); })).code, 200);
    const layout = path.join(dir, "media", id, "layout.webm");
    assert.equal(fs.readFileSync(layout, "utf8"), "good");
    assert.equal((await upload(req => { req.emit("data", Buffer.from("ha")); req.emit("error", new Error("aborted")); })).code, 400);
    assert.equal(fs.readFileSync(layout, "utf8"), "good", "the earlier layout survives a broken upload");

    const job = handle.enqueue({kind: "cut"});
    for (let i = 0; i < 100 && job.state !== "failed"; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(job.state, "failed");
    assert.match(job.note, /could not start/);
    const again = handle.enqueue({kind: "cut"});          // the lane is free again
    for (let i = 0; i < 100 && again.state !== "failed"; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(again.state, "failed");
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

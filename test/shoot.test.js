import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {exampleProject} from "../src/core/project.js";
import {saveScene, loadScene, readTakes, readMetrics, tryLock, unlock, renderLockPath} from "../mcp/store.js";
import {runTakes, pickTake, BUSY} from "../scripts/takes.js";
import {planShoot, shootTake, usedCameras, followJobs} from "../scripts/shoot.js";
import {wallColour} from "../src/core/camera.js";
import {genSize} from "../scripts/studio.js";
import {stubBlender} from "./stubs.js";

process.env.REHEARSAL_RENDER_LOCK = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rs-lock-")), "render.lock");

async function picked(pickWhere) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-shoot-")), file = path.join(dir, "scene.json");
  saveScene(file, exampleProject());
  const f = await runTakes({sceneFile: file, shot: 1, count: 6, render: false});
  const take = f.takes.find(pickWhere || (() => true));
  if (take) pickTake({sceneFile: file, shot: 1, take: take.id});
  return {dir, file, take, shotId: loadScene(file).shots[0].id};
}

test("no picked take: a clear error that says how to pick one", async () => {
  const {file} = await picked(() => false);
  assert.throws(() => planShoot({sceneFile: file, shot: 1}), /no take in use.*Pick one first/s);
  await assert.rejects(shootTake({sceneFile: file, shot: 1, blender: "/nonexistent"}), /no take in use/);
});

test("cameras default to the ones the picked take cuts to, with A always in", async () => {
  const multi = await picked(k => usedCameras(k).length > 1);
  assert.ok(multi.take, "the example scene offers a take that cuts between cameras");
  const used = usedCameras(multi.take);
  assert.equal(used[0], "A");
  assert.deepEqual(planShoot({sceneFile: multi.file, shot: 1}).cameras, used);
  const only = used.find(c => c !== "A");
  assert.deepEqual(planShoot({sceneFile: multi.file, shot: 1, cameras: [only]}).cameras, ["A", only]);
  assert.throws(() => planShoot({sceneFile: multi.file, shot: 1, cameras: ["Z"]}), /Camera Z is not on take/);
  const single = await picked(k => usedCameras(k).length === 1);
  assert.deepEqual(planShoot({sceneFile: single.file, shot: 1}).cameras, ["A"]);
});

test("shootTake runs the layout command and puts the videos where the studio looks", async () => {
  const t = await picked(k => usedCameras(k).length > 1), blender = stubBlender(t.dir), cams = usedCameras(t.take);
  const shotDir = path.join(t.dir, "media", t.shotId);
  fs.mkdirSync(shotDir, {recursive: true}); fs.writeFileSync(path.join(shotDir, "layout.webm"), "old browser capture");
  // The set is edited after the pick: the layout uses the scene's look words and objects, the take's blocking.
  const edited = JSON.parse(fs.readFileSync(t.file, "utf8")), es = edited.shots.find(s => s.id === t.shotId);
  es.look = "A small room with dark red walls."; es.props.push({id: "added1", label: "Crate", x: 0.5, y: 0.5, w: 0.4, d: 0.4, h: 0.4, rot: 0});
  fs.writeFileSync(t.file, JSON.stringify(edited));
  const r = await shootTake({sceneFile: t.file, shot: t.shotId, blender, quiet: true});
  assert.deepEqual(r.cameras, cams);
  const baked = JSON.parse(fs.readFileSync(path.join(t.dir, "media", "takes", t.shotId, t.take.id, "layout-job.json"), "utf8")).takes[0].baked;
  assert.ok(baked.props.some(p => p.label === "Crate"), "an object added after the pick is in the layout");
  assert.equal(baked.room.colour, wallColour("dark red walls"), "and the walls take the scene's look words");
  for (const c of cams) {
    const dest = path.join(shotDir, c === "A" ? "" : "cam-" + c, "layout.mp4");
    assert.equal(fs.readFileSync(dest, "utf8"), "layout-" + c, "camera " + c);
    assert.equal(r.layouts[c], dest);
  }
  assert.ok(!fs.existsSync(path.join(shotDir, "layout.webm")), "the old layout.webm is replaced, so the studio cannot pick it");
  const outDir = path.join(t.dir, "media", "takes", t.shotId, t.take.id, "layout"), seen = JSON.parse(fs.readFileSync(path.join(outDir, "args.json"), "utf8"));
  const [W, H] = genSize(loadScene(t.file));
  assert.deepEqual([seen.fps, seen.w, seen.h, seen.take], [24, W, H, [t.take.id]]);
  assert.equal(seen.frames, 5 * 24 + 1, "baked at 24 fps for the whole shot");
  assert.deepEqual(seen.full.slice(0, 3), ["-b", "--factory-startup", "-P"]);
  assert.equal(seen.full[4], "--");
  assert.ok(seen.a.includes("layout") && seen.a.includes("--take") && seen.a.join(" ").includes("--cameras " + cams.join(",")));
  const job = JSON.parse(fs.readFileSync(path.join(t.dir, "media", "takes", t.shotId, t.take.id, "layout-job.json"), "utf8"));
  assert.equal(job.shotId, t.shotId); assert.equal(job.takes.length, 1);
  const ev = readMetrics(t.file).filter(e => e.event === "layout");
  assert.equal(ev.length, 1); assert.deepEqual([ev[0].shot, ev[0].take, ev[0].cameras], [t.shotId, t.take.id, cams]); assert.equal(typeof ev[0].seconds, "number");
  assert.ok(!fs.existsSync(renderLockPath()), "the render lock is released");
});

test("a missing layout file, a failing Blender and a busy lock each give a plain error", async () => {
  const t = await picked(k => usedCameras(k).length === 1), dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-bad-"));
  const lazy = path.join(dir, "lazy.mjs"); fs.writeFileSync(lazy, `#!${process.execPath}\nconsole.log("nothing to see");\n`); fs.chmodSync(lazy, 0o755);
  await assert.rejects(shootTake({sceneFile: t.file, shot: 1, blender: lazy, quiet: true}), /wrote no layout video for camera A/);
  const bad = path.join(dir, "bad.mjs"); fs.writeFileSync(bad, `#!${process.execPath}\nconsole.error("boom");process.exit(3);\n`); fs.chmodSync(bad, 0o755);
  await assert.rejects(shootTake({sceneFile: t.file, shot: 1, blender: bad, quiet: true}), /^Error: boom\. Blender stopped with exit code 3/);
  assert.ok(tryLock(renderLockPath()));
  try { await assert.rejects(shootTake({sceneFile: t.file, shot: 1, blender: bad, quiet: true}), e => e.message === BUSY); } finally { unlock(renderLockPath()); }
  await assert.rejects(shootTake({sceneFile: t.file, shot: 1, blender: path.join(dir, "missing"), quiet: true}), /Blender was not found/);
});

test("followJobs prints one line per change and fails when a job fails", async () => {
  const states = [[{id: "1", label: "shot 1 cam A", state: "queued"}], [{id: "1", label: "shot 1 cam A", state: "running", note: "painting"}], [{id: "1", label: "shot 1 cam A", state: "running", note: "painting"}], [{id: "1", label: "shot 1 cam A", state: "failed", note: "out of memory"}]];
  let n = 0; const lines = [];
  const net = {fetch: async () => ({ok: true, json: async () => ({jobs: states[Math.min(n++, states.length - 1)]})}), sleep: async () => {}};
  const r = await followJobs("http://x", ["1"], {log: l => lines.push(l), net});
  assert.equal(r.ok, false);
  assert.deepEqual(lines, ["shot 1 cam A: queued", "shot 1 cam A: running - painting", "shot 1 cam A: failed - out of memory"]);
});

test("followJobs gives up on a job the server no longer lists", async () => {
  let n = 0; const lines = [];
  const net = {fetch: async () => { if (++n > 200) throw new Error("still polling"); return {ok: true, json: async () => ({jobs: [{id: "2", label: "other", state: "done"}]})}; }, sleep: async () => {}};
  const r = await followJobs("http://x", ["1", "2"], {log: l => lines.push(l), net});
  assert.equal(r.ok, false);
  assert.equal(r.jobs[0].state, "failed");
  assert.match(lines.at(-1), /no longer lists/);
});

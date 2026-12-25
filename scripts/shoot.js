#!/usr/bin/env node
// Shoot: turns the take in use for a shot into a real AI clip. Blender films the take's cameras as layout videos
// (24 fps, generation size), they are put where the local studio looks for them, and one studio shot job per camera
// paints a first frame and generates the clip.
// Usage: node scripts/shoot.js <scene.json> --shot <n|id> [--cameras A,B] [--server http://localhost:4747]
//   Asks the running server (started with --studio) to shoot the take in use, then follows the jobs and prints one
//   line per change. The exit code is not zero when anything fails.
import fs from "node:fs";
import path from "node:path";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {scenePath, writeAtomic, loadScene, readTakes, tryLock, lockAdd, unlock, renderLockPath, logEvent} from "../mcp/store.js";
import {bakeShot, takeIdOk} from "../src/core/takes.js";
import {CAMERA_IDS} from "../src/core/cameras.js";
import {shotIndex, blenderBin, BLENDER_CLI, BUSY} from "./takes.js";
import {errorLine, genSize, studioShotDir} from "./studio.js";

export const LAYOUT_FPS = 24;

// Checks everything that can be checked before Blender starts, so a request fails at once and in plain words.
// o: {sceneFile, shot, cameras?}. Returns {sceneFile, P, sh, file, take, cameras}.
export function planShoot(o) {
  const sceneFile = scenePath(o.sceneFile);
  if (!fs.existsSync(sceneFile)) throw new Error(`No scene file at ${sceneFile}. Give the path to a scene.json.`);
  const P = loadScene(sceneFile), sh = P.shots[shotIndex(P, o.shot ?? 1)], file = readTakes(sceneFile, sh.id);
  const take = file && (file.takes || []).find(k => k.picked);
  if (!take) throw new Error(`Shot "${sh.name}" has no take in use. Pick one first: use "Use this take" on the take wall, the pick_take tool, or node scripts/takes.js <scene.json> --shot ${sh.id} --pick T01.`);
  if (!takeIdOk(String(take.id)) || !take.shot) throw new Error(`Take ${take.id} has no shot data. Explore the takes again.`);
  const have = new Set(((take.baked && take.baked.cameras) || [{id: "A"}]).map(c => c.id));
  let cams = Array.isArray(o.cameras) && o.cameras.length ? o.cameras.map(c => String(c).trim().toUpperCase()) : usedCameras(take);
  for (const c of cams) if (!CAMERA_IDS.includes(c) || !have.has(c)) throw new Error(`Camera ${c} is not on take ${take.id}. Its cameras are ${[...have].join(", ")}.`);
  cams = [...new Set(["A", ...cams])].sort();                     // camera A always: the others paint from its first frame
  return {sceneFile, P, sh, file, take, cameras: cams};
}
// The cameras the take's edit actually cuts to, plus A.
export function usedCameras(take) {
  const cuts = (take.baked && take.baked.cuts) || [];
  return [...new Set(["A", ...cuts.map(c => c.camera)])].sort();
}

// Films the take in use from the chosen cameras and puts each layout video at <sceneDir>/media/<shot>/[cam-X/]layout.mp4.
// o: {sceneFile, shot, cameras?, blender?, cli?, quiet?}. Returns {take, cameras, layouts: {A: path}, seconds}.
export async function shootTake(o) {
  const plan = planShoot(o), {sceneFile, P, sh, file, take, cameras} = plan, began = Date.now();
  const dir = path.join(path.dirname(sceneFile), "media", "takes", sh.id, take.id), [W, H] = genSize(P);
  fs.mkdirSync(dir, {recursive: true});
  // The set and the blocking are the scene's as they are now (look words, objects, actors), so an object added after the
  // pick is in the layout, every shot of one location gets the same room, and the layout matches the still prompt and
  // the people count, which are written from the scene. The cameras and cuts are the take's.
  const set = {...take.shot, look: sh.look, chars: sh.chars, props: sh.props};
  // The same file shape as takes.json, one take, baked at the generation frame rate and size.
  const {takes, ...head} = file, {made, ...inUse} = take;          // made: the size and rate of an older take; this one is baked anew
  const jobFile = path.join(dir, "layout-job.json"), outDir = path.join(dir, "layout");
  fs.rmSync(outDir, {recursive: true, force: true}); fs.mkdirSync(outDir, {recursive: true});
  writeAtomic(jobFile, JSON.stringify({...head, fps: LAYOUT_FPS, width: W, height: H, takes: [{...inUse, baked: bakeShot(P, set, LAYOUT_FPS), media: {cameras: {}, cut: null, sheet: null, blend: null}}]}));
  const printed = await runLayout({bin: blenderBin(o.blender), cli: o.cli || BLENDER_CLI, jobFile, take: take.id, outDir, cameras, quiet: o.quiet});
  const layouts = {};
  for (const c of cameras) {
    const src = printed[c] || path.join(outDir, c + ".mp4");
    if (!fs.existsSync(src)) throw new Error(`Blender finished but wrote no layout video for camera ${c} (looked for ${src}). Check the Blender output above.`);
    const to = studioShotDir(path.dirname(sceneFile), sh.id, c);
    for (const f of ["layout.mp4", "layout.webm"]) fs.rmSync(path.join(to, f), {force: true});
    fs.copyFileSync(src, layouts[c] = path.join(to, "layout.mp4"));
    // The painter's frame (frame 0 with one marker colour per actor) travels with its layout video.
    const paint = path.join(outDir, c + "-paint.png"), paintTo = path.join(to, "layout-paint.png");
    fs.rmSync(paintTo, {force: true}); if (fs.existsSync(paint)) fs.copyFileSync(paint, paintTo);
  }
  // The empty set as the first camera sees it: the set plate of this location is painted from it.
  const setFrame = path.join(outDir, "set.png"), setTo = path.join(studioShotDir(path.dirname(sceneFile), sh.id, "A"), "layout-set.png");
  fs.rmSync(setTo, {force: true}); if (fs.existsSync(setFrame)) fs.copyFileSync(setFrame, setTo);
  const seconds = Math.round((Date.now() - began) / 100) / 10;
  logEvent(sceneFile, {event: "layout", shot: sh.id, take: take.id, cameras, seconds});
  return {take, cameras, layouts, seconds};
}

// Runs Blender's layout command under the machine-wide render lock. Resolves to the LAYOUT map Blender printed ({} if none).
function runLayout({bin, cli, jobFile, take, outDir, cameras, quiet}) {
  const lock = renderLockPath();
  return new Promise((ok, bad) => {
    if (!fs.existsSync(cli)) return bad(new Error(`The Blender script ${cli} is missing. Restore blender/rehearsal_takes.`));
    if (!tryLock(lock)) return bad(new Error(BUSY));
    const free = () => { process.removeListener("exit", free); unlock(lock); };
    process.once("exit", free);
    const args = ["-b", "--factory-startup", "-P", cli, "--", "layout", jobFile, "--take", take, "--out-dir", outDir, "--cameras", cameras.join(",")];
    let child, tail = "", all = "";
    try { child = spawn(bin, args, {stdio: ["ignore", "pipe", "pipe"]}); } catch (e) { free(); return bad(new Error(`Blender could not be started (${e.message}).`)); }
    if (child.pid) lockAdd(lock, child.pid);
    const keep = d => { tail = (tail + d).slice(-1500); all = (all + d).slice(-20000); if (!quiet) process.stderr.write(d); };
    child.stdout.on("data", keep); child.stderr.on("data", keep);
    child.on("error", e => { free(); bad(new Error(e.code === "ENOENT" ? `Blender was not found at "${bin}". Install Blender 4 or later, or set REHEARSAL_BLENDER.` : `Blender could not be started (${e.message}).`)); });
    child.on("close", code => {
      free();
      if (code !== 0) return bad(new Error(`${errorLine(all)} Blender stopped with exit code ${code} while making the layout video. Its last output:\n${tail.trim().split("\n").slice(-8).join("\n")}`.trim()));
      const m = /^LAYOUT (\{.*\})\s*$/m.exec(all); let map = {};
      try { map = m ? JSON.parse(m[1]) : {}; } catch (e) { map = {}; }
      ok(map);
    });
  });
}

/* ---------- following the jobs (the CLI side) ---------- */

const FINAL = /^(done|failed)$/;
// Polls the server's job list until every id is done or failed. log(line) gets one line per change.
// Resolves to {ok, jobs}. net: {fetch, sleep} replace the real ones in tests.
export async function followJobs(base, ids, o) {
  const log = (o && o.log) || console.log, net = {fetch, sleep: ms => new Promise(r => setTimeout(r, ms)), ...(o && o.net)}, every = (o && o.every) || 3000, seen = new Map(), gone = new Map();
  let misses = 0;
  for (;;) {
    let list;
    try { const r = await net.fetch(base + "/api/studio"); if (!r.ok) throw new Error("status " + r.status); list = (await r.json()).jobs || []; misses = 0; }
    catch (e) { if (++misses > 20) throw new Error(`The server at ${base} stopped answering. ${e.message}`); await net.sleep(every); continue; }
    const mine = ids.map(id => {
      const j = list.find(j => j.id === id); if (j) { gone.delete(id); return j; }
      const n = (gone.get(id) || 0) + 1; gone.set(id, n);                // a restarted server forgets its jobs, and it lists only the newest ones
      return {id, label: "job " + id, ...(n > 20 ? {state: "failed", note: "the server no longer lists this job"} : {state: "unknown", note: ""})};
    });
    for (const j of mine) {
      const line = `${j.label || "job " + j.id}: ${j.state}${j.note ? " - " + String(j.note).split("\n")[0].slice(0, 120) : ""}`;
      if (seen.get(j.id) !== line) { seen.set(j.id, line); log(line); }
    }
    if (mine.every(j => FINAL.test(j.state))) return {ok: mine.every(j => j.state === "done"), jobs: mine};
    await net.sleep(every);
  }
}

async function main(argv) {
  const o = {server: "http://localhost:4747"};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], need = () => { if (argv[i + 1] === undefined) throw new Error(`${a} needs a value.`); return argv[++i]; };
    if (a === "--shot") o.shot = need(); else if (a === "--cameras") o.cameras = need().split(",").map(s => s.trim()).filter(Boolean); else if (a === "--server") o.server = need().replace(/\/+$/, "");
    else if (a.startsWith("--")) throw new Error(`Unknown option ${a}.`); else if (!o.sceneFile) o.sceneFile = a; else throw new Error(`Unexpected argument ${a}.`);
  }
  if (!o.sceneFile || o.shot === undefined) throw new Error("Usage: node scripts/shoot.js <scene.json> --shot <n|id> [--cameras A,B] [--server http://localhost:4747]");
  const sceneFile = scenePath(o.sceneFile);
  if (!fs.existsSync(sceneFile)) throw new Error(`No scene file at ${sceneFile}. Give the path to a scene.json.`);
  const P = loadScene(sceneFile), id = P.shots[shotIndex(P, o.shot)].id;
  const r = await fetch(o.server + "/api/takes/shoot", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({shot: id, cameras: o.cameras})})
    .catch(() => { throw new Error(`No server answers at ${o.server}. Start it with: node scripts/serve.js <scene.json> --studio, or give its address with --server.`); });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `The server answered ${r.status}.`);
  console.log(`Shooting take ${j.take} of shot "${id}": cameras ${j.cameras.join(", ")}, jobs ${j.jobs.join(", ")}`);
  const done = await followJobs(o.server, j.jobs);
  console.log(done.ok ? "All clips are done. Judge each against its previs on the take wall, then accept or re-roll." : "Some jobs failed.");
  process.exitCode = done.ok ? 0 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });

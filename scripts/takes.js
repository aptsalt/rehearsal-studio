#!/usr/bin/env node
// Takes up front: writes several different takes of one shot to <sceneDir>/media/takes/<shotId>/takes.json, then
// asks Blender to render every camera of every take.
// Usage: node scripts/takes.js <scene.json> --shot <n|id> [--count 6] [--fps 12] [--width 640] [--blocking] [--no-render] [--blender <path>]
//        node scripts/takes.js <scene.json> --shot <n|id> --pick <takeId>     writes that take into the scene, renders nothing
//        node scripts/takes.js <scene.json> --shot <n|id> --undo              puts the shot back as it was before the pick
//        node scripts/takes.js <scene.json> --shot <n|id> --redo              takes that undo back, with any edits it replaced
// --shot takes a shot id, or a number counting from 1. Blender is --blender, else $REHEARSAL_BLENDER, else "blender" on PATH.
import fs from "node:fs";
import path from "node:path";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {scenePath, loadScene, updateScene, readTakes, takesPath, updateTakes, tryLock, lockAdd, unlock, renderLockPath, logEvent, readMetrics} from "../mcp/store.js";
import {secondsSinceExplore} from "../src/core/metrics.js";
import {exploreTakes, applyTake, markPicked, rememberBefore, undoTake, redoTake, mergeTakes, nextTakeNumber, takeIdOk} from "../src/core/takes.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BLENDER_CLI = path.join(ROOT, "blender", "rehearsal_takes", "cli.py");

export function blenderBin(given) { return given || process.env.REHEARSAL_BLENDER || "blender"; }
// Whether that Blender exists, without starting it: a path is checked as a file, a bare name is looked up on PATH.
export function blenderFound(given) {
  const bin = blenderBin(given), ok = f => { try { return fs.statSync(f).isFile(); } catch (e) { return false; } };
  if (bin.includes("/") || bin.includes("\\")) return ok(bin);
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  return String(process.env.PATH || "").split(path.delimiter).filter(Boolean).some(d => exts.some(e => ok(path.join(d, bin + e))));
}

// The shot a creator means: an id first, then a number counting from 1.
export function shotIndex(P, shot) {
  const s = String(shot ?? "").trim(), byId = P.shots.findIndex(x => x.id === s);
  if (byId >= 0) return byId;
  if (/^\d+$/.test(s) && +s >= 1 && +s <= P.shots.length) return +s - 1;
  throw new Error(`Shot "${s}" was not found. Use a number from 1 to ${P.shots.length} or one of these ids: ${P.shots.map(x => x.id).join(", ")}.`);
}

export const BUSY = "Takes are already being rendered by another window or agent. Wait for them to finish.";

// Blender logs thousands of lines a render. This passes on only the add-on's own progress ("TAKE T01 done in 9s ...").
export function progressLines(out) {
  let rest = "";
  return d => { const lines = (rest + d).split(/\r?\n/); rest = lines.pop(); lines.filter(l => /^TAKES? /.test(l)).forEach(l => out(l)); };
}

// Runs Blender on a takes file. Its output goes to stderr, so stdout stays clean for callers that speak JSON on it.
// One render at a time on the whole machine: the lock file is taken before Blender starts and holds this process's
// pid and Blender's, so a second window, agent or panel is refused instead of starting a second Blender.
export function renderTakes(takesFile, opts) {
  const o = opts || {}, bin = blenderBin(o.blender), cli = o.cli || BLENDER_CLI, lock = renderLockPath();
  return new Promise((ok, bad) => {
    if (!fs.existsSync(cli)) { if (o.locked) unlock(lock); return bad(new Error(`The takes were written to ${takesFile} but not rendered: the Blender script ${cli} is missing. Restore blender/rehearsal_takes, or run with --no-render.`)); }
    if (!o.locked && !tryLock(lock)) return bad(new Error(BUSY));      // locked: the caller already holds it for this render
    const free = () => { process.removeListener("exit", free); unlock(lock); };
    process.once("exit", free);
    const args = ["-b", "--factory-startup", "-P", cli, "--", "render", takesFile, ...(o.take ? ["--take", o.take] : []), ...(o.force ? ["--force"] : [])];
    let child;
    try { child = spawn(bin, args, {stdio: ["ignore", "pipe", "pipe"]}); } catch (e) { free(); return bad(new Error(`Blender could not be started (${e.message}). The takes are in ${takesFile}.`)); }
    if (child.pid) lockAdd(lock, child.pid);
    let tail = "";
    const show = o.quiet ? () => {} : o.verbose ? d => process.stderr.write(d) : progressLines(l => process.stderr.write(l + "\n"));
    const keep = d => { tail = (tail + d).slice(-1500); show(d); };
    child.stdout.on("data", keep); child.stderr.on("data", keep);
    child.on("error", e => { free(); bad(new Error(e.code === "ENOENT"
      ? `The takes were written to ${takesFile} but not rendered: Blender was not found at "${bin}". Install Blender 4 or later, or pass --blender <path>, or set REHEARSAL_BLENDER.`
      : `Blender could not be started (${e.message}). The takes are in ${takesFile}.`)); });
    child.on("close", code => { free(); code === 0 ? ok() : bad(new Error(`Blender stopped with exit code ${code} while rendering ${takesFile}. Its last output:\n${tail.trim().split("\n").slice(-8).join("\n")}`)); });
  });
}

let queue = Promise.resolve();                                // one Blender at a time in this process, never parallel

// Generates the takes for a shot and (unless render is false) renders them. Returns the takes file object.
// o: {sceneFile, shot, count, fps, width, blocking, render, blender, quiet, verbose}
// Exploring again keeps the takes that are in use or marked "keep" and numbers the new ones after every earlier
// take, so a clip the scene already points at is never overwritten. Folders of takes that were let go are removed.
export function runTakes(o) {
  const run = async () => {
    const sceneFile = scenePath(o.sceneFile);
    if (!fs.existsSync(sceneFile)) throw new Error(`No scene file at ${sceneFile}. Give the path to a scene.json.`);
    const P = loadScene(sceneFile), i = shotIndex(P, o.shot ?? 1), sh = P.shots[i], lock = renderLockPath();
    // The lock is taken before anything is written, so a refused run leaves the wall as it was. A run that does not
    // render takes it too: it removes the folders of takes it lets go, which a running Blender may be writing into.
    const rendering = o.render !== false;
    if (!tryLock(lock)) throw new Error(BUSY);
    let remove = [], handed = false, made = 0;
    const began = Date.now();
    try {
      const file = updateTakes(sceneFile, sh.id, prev => {
        const fresh = exploreTakes(P, i, {count: o.count, fps: o.fps, width: o.width, blocking: !!o.blocking, firstId: nextTakeNumber(prev, sh)});
        made = fresh.takes.length;
        if (!fresh.takes.length) throw new Error("No takes could be made for this shot. Add an actor to it first.");
        const merged = mergeTakes(prev, fresh, sh); remove = merged.remove;
        // Without Blender the new takes would stay floor plans, so rendered ones are not thrown away for them.
        const lost = remove.filter(id => { const k = prev.takes.find(k => k.id === id); return k.media && k.media.cut; });
        if (rendering && lost.length && !blenderFound(o.blender)) throw new Error(`Blender was not found at "${blenderBin(o.blender)}", so nothing was changed: exploring again would delete ${lost.length} rendered take${lost.length === 1 ? "" : "s"}. Install Blender 4 or later, or set REHEARSAL_BLENDER to its path.`);
        return merged.file;
      });
      const out = takesPath(sceneFile, sh.id);
      for (const id of remove) if (takeIdOk(id)) fs.rmSync(path.join(path.dirname(out), id), {recursive: true, force: true});
      if (!rendering) { logEvent(sceneFile, {event: "explore", shot: sh.id, takes: made, seconds: null, blocking: !!o.blocking}); return file; }
      handed = true;                                                      // renderTakes frees the lock when Blender ends
      await renderTakes(out, {blender: o.blender, quiet: o.quiet, verbose: o.verbose, locked: true});   // takes that already have their clips are skipped
      logEvent(sceneFile, {event: "explore", shot: sh.id, takes: made, seconds: Math.round((Date.now() - began) / 100) / 10, blocking: !!o.blocking});
      return readTakes(sceneFile, sh.id) || file    } finally { if (!handed) unlock(lock); }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

// Changes a shot and its takes file in one step that no other writer can get into: fn(scene, shot number, takes file).
// The scene is read after the lock is taken, so an edit saved while this waited is kept. o: {sceneFile, shot}.
function changeShot(o, fn) {
  const sceneFile = scenePath(o.sceneFile);
  if (!fs.existsSync(sceneFile)) throw new Error(`No scene file at ${sceneFile}. Give the path to a scene.json.`);
  const now = loadScene(sceneFile), id = now.shots[shotIndex(now, o.shot ?? 1)].id;
  let shot;
  const file = updateTakes(sceneFile, id, file => { updateScene(sceneFile, P => { shot = fn(P, shotIndex(P, id), file); }); });
  return {sceneFile, id, file, shot};
}

// Writes one explored take into the scene: its cameras, cuts and (if it differs) blocking, plus its rendered cut.
// What the shot had before is kept in the takes file, so undoPick can put it back. The scene is saved before the
// take is marked as picked, and the takes file is read, changed and written in one locked step.
// o: {sceneFile, shot, take}. Returns {file, take, shot, replaced: {cameras, cuts, blocking}}.
export function pickTake(o) {
  const want = String(o.take).trim().toUpperCase();
  let take, replaced;
  const {sceneFile, id, file, shot} = changeShot(o, (P, i, file) => {
    const sh = P.shots[i];
    if (!file || !(file.takes || []).length) throw new Error(`Shot "${sh.name}" has no takes yet. Explore takes for it first.`);
    take = file.takes.find(k => String(k.id).toUpperCase() === want);
    if (!take) throw new Error(`Take "${o.take}" was not found. This shot has ${file.takes.map(k => k.id).join(", ")}.`);
    replaced = rememberBefore(file, sh, take);
    applyTake(P, i, take, file.before);
    markPicked(file, take.id);
    return sh;
  });
  logEvent(sceneFile, {event: "pick", shot: id, take: take.id, secondsSinceExplore: secondsSinceExplore(readMetrics(sceneFile), id, Date.now())});
  return {file, take, shot, replaced};
}

// Puts the shot back as it was before "Use this take". What it replaces is kept, and redoPick brings it back.
// o: {sceneFile, shot}. Returns {file, shot}.
export function undoPick(o) {
  const {sceneFile, id, file, shot} = changeShot(o, undoTake);
  logEvent(sceneFile, {event: "undo", shot: id});
  return {file, shot};
}
export function redoPick(o) {
  const {sceneFile, id, file, shot} = changeShot(o, redoTake);
  logEvent(sceneFile, {event: "redo", shot: id});
  return {file, shot};
}

function parseArgs(argv) {
  const o = {render: true}, flags = {"--shot": "shot", "--count": "count", "--fps": "fps", "--width": "width", "--blender": "blender", "--pick": "pick"};
  if (argv.includes("--undo")) { argv = argv.filter(a => a !== "--undo"); o.undo = true; }
  if (argv.includes("--redo")) { argv = argv.filter(a => a !== "--redo"); o.redo = true; }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flags[a]) { if (argv[i + 1] === undefined) throw new Error(`${a} needs a value.`); o[flags[a]] = argv[++i]; }
    else if (a === "--blocking") o.blocking = true;
    else if (a === "--no-render") o.render = false;
    else if (a === "--verbose") o.verbose = true;
    else if (a.startsWith("--")) throw new Error(`Unknown option ${a}.`);
    else if (!o.sceneFile) o.sceneFile = a;
    else throw new Error(`Unexpected argument ${a}.`);
  }
  for (const k of ["count", "fps", "width"]) if (o[k] !== undefined) { o[k] = +o[k]; if (!Number.isFinite(o[k]) || o[k] <= 0) throw new Error(`--${k} must be a positive number.`); }
  if (!o.sceneFile) throw new Error("Usage: node scripts/takes.js <scene.json> --shot <n|id> [--count 6] [--fps 12] [--width 640] [--blocking] [--no-render] [--verbose] [--blender <path>]\n       node scripts/takes.js <scene.json> --shot <n|id> --pick <takeId>\n       node scripts/takes.js <scene.json> --shot <n|id> --undo\n       node scripts/takes.js <scene.json> --shot <n|id> --redo");
  return o;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  (async () => {
    const o = parseArgs(process.argv.slice(2));
    if (o.undo) { const r = undoPick({sceneFile: o.sceneFile, shot: o.shot}); console.log(`Shot "${r.shot.name}" has its own camera and cuts back in ${scenePath(o.sceneFile)}. --redo takes this back.`); return; }
    if (o.redo) { const r = redoPick({sceneFile: o.sceneFile, shot: o.shot}); console.log(`Shot "${r.shot.name}" is as it was before the undo in ${scenePath(o.sceneFile)}`); return; }
    if (o.pick !== undefined) { const r = pickTake({sceneFile: o.sceneFile, shot: o.shot, take: o.pick}); console.log(`Take ${r.take.id} (${r.take.label}) is now shot "${r.shot.name}" in ${scenePath(o.sceneFile)}`); return; }
    const file = await runTakes(o);
    const done = file.takes.filter(k => k.media && k.media.cut).length;
    console.log(`${file.takes.length} takes of "${file.shotName}" in ${takesPath(scenePath(o.sceneFile), file.shotId)}${o.render === false ? " (not rendered)" : `, ${done} rendered`}`);
    for (const k of file.takes) console.log(`  ${k.id}  ${k.score.toFixed(2)}  ${k.label}`);
  })().catch(e => { console.error(e.message); process.exit(1); });
}

// Reading and writing the scene file shared by the MCP server, the local web server and the app.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createHash, randomBytes} from "node:crypto";
import {sanitizeProject, exampleProject, overLimit} from "../src/core/project.js";
import {safeTakes} from "../src/core/takes.js";

export function scenePath(arg) { return path.resolve(arg || process.env.REHEARSAL_SCENE || "scene.json"); }

// Atomic: a reader sees the old file or the new one, never half of it. The temporary file is always a new one ("wx") and
// the rename replaces a link instead of writing through it, so a link planted in a shared folder cannot redirect a write.
export function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.mkdirSync(path.dirname(file), {recursive: true});
  try { fs.writeFileSync(tmp, data, {flag: "wx"}); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, {force: true}); throw e; }
}

// What is over a limit in the file as it is on disk (written by hand or by another tool), or "". Loading it cuts such a
// list, so a save over the file would lose what was cut off.
export function fileOverLimit(file) {
  let raw; try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return ""; }      // no file, or a damaged one: nothing to count
  const full = overLimit(raw);
  return full && `The scene file ${file} holds more than a scene can, so nothing was saved: saving would drop what is over the limit. Cut it down in the file first. ${full}`;
}

// Refuses a scene with a list past its limit, and refuses to save over a file that has one: sanitizeProject would cut
// it, and the work cut off would be gone.
export function saveScene(file, project) {
  const full = overLimit(project) || fileOverLimit(file); if (full) throw new Error(full);
  const clean = sanitizeProject(project);
  writeAtomic(file, JSON.stringify(clean, null, 1));
  return clean;
}

export function loadScene(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (e) { if (e.code !== "ENOENT") throw e; throw Object.assign(new Error(`The scene file ${file} is missing. Put it back, or restart to begin with the example scene.`), {status: 404}); }
  try { return sanitizeProject(JSON.parse(text)); }
  catch (e) { throw new Error(`The scene file ${file} cannot be read: ${e.message} Repair it, or move it away to start from the example scene.`); }
}
// Creates the file with the example scene when there is none, so every tool has something to work on. Only for the
// start of a program: a scene that goes missing later was moved or deleted, and must not be replaced by the example.
export function openScene(file) { return fs.existsSync(file) ? loadScene(file) : saveScene(file, {...exampleProject(), example: false}); }

// Reads the scene, lets `fn` change it and saves it, with nothing else able to save in between (scene.json.lock).
// `fn` must not be async; returning false saves nothing. Returns the scene as it is in the file.
export function updateScene(file, fn) {
  return lockScene(file, () => { const P = loadScene(file); return fn(P) === false ? P : saveScene(file, P); });
}
export function lockScene(file, work) { return locked(file, "The scene file is busy in another window or agent. Try again in a moment.", work); }

// Takes for one shot live beside the scene: <sceneDir>/media/takes/<shotId>/takes.json.
export function takesPath(sceneFile, shotId) {
  if (!/^[\w-]+$/.test(String(shotId))) throw new Error(`Shot id "${shotId}" cannot be used as a folder name. Use letters, numbers, - and _ only.`);
  return path.join(path.dirname(path.resolve(sceneFile)), "media", "takes", String(shotId), "takes.json");
}

// The takes file for a shot, or null when none has been generated. A damaged file is an error, not "no takes": it may
// still hold the way back to the creator's own camera, so nothing may write over it.
export function readTakes(sceneFile, shotId) {
  const file = takesPath(sceneFile, shotId);
  let text; try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  let obj; try { obj = JSON.parse(text); } catch (e) { throw new Error(`The takes file ${file} is damaged (${e.message}). Repair it, or move it away to start this shot's takes again.`); }
  return safeTakes(obj);
}

export function writeTakes(sceneFile, shotId, obj) {
  const file = takesPath(sceneFile, shotId);
  writeAtomic(file, JSON.stringify(obj));                     // compact: the baked frames are for machines
  return file;
}

/* ---------- locks shared by every process that touches the scene or its takes (this server, the MCP server, the CLI, Blender) ---------- */

const alive = pid => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Who holds a lock file: the pids written in it that are still running. A lock nobody alive holds is stale.
export function lockHolders(lockFile) {
  try { return fs.readFileSync(lockFile, "utf8").split(/\s+/).map(Number).filter(alive); } catch (e) { return []; }
}
// Takes the lock or returns false at once. The file holds this process's pid; more pids can be added with lockAdd.
export function tryLock(lockFile) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.mkdirSync(path.dirname(lockFile), {recursive: true}); fs.writeFileSync(lockFile, String(process.pid) + "\n", {flag: "wx"}); return true; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      // An empty lock file may be one that is being written this instant: only a settled one counts as stale.
      let age = 0; try { age = Date.now() - fs.statSync(lockFile).mtimeMs; } catch (e2) { continue; }
      if (lockHolders(lockFile).length || age < 500) return false;
      try { fs.unlinkSync(lockFile); } catch (e2) {}
    }
  }
  return false;
}
export function lockAdd(lockFile, pid) { try { fs.appendFileSync(lockFile, String(pid) + "\n"); } catch (e) {} }
export function unlock(lockFile) { try { if (fs.readFileSync(lockFile, "utf8").split(/\s+/)[0] === String(process.pid)) fs.unlinkSync(lockFile); } catch (e) {} }

// One Blender render at a time on the whole machine, whoever starts it. REHEARSAL_RENDER_LOCK moves the file (tests).
export function renderLockPath() { return process.env.REHEARSAL_RENDER_LOCK || path.join(os.tmpdir(), "rehearsal-takes-render.lock"); }

// Reads a shot's takes file, lets `fn` change it and writes it back, with nothing else able to write in between:
// the read, the change and the write happen in one synchronous step under <takes.json>.lock, which Blender's
// write-back (blender/rehearsal_takes/cli.py) takes too. `fn` gets null when there is no file and may return a
// replacement object; returning false writes nothing. Returns the file as written.
// To change the scene in the same step, call updateScene inside `fn` (always in that order, takes first).
export function updateTakes(sceneFile, shotId, fn, waitMs) {
  return locked(takesPath(sceneFile, shotId), "The takes file is busy in another window or agent. Try again in a moment.", () => {
    let file = readTakes(sceneFile, shotId);
    const out = fn(file);
    if (out === false) return file;
    if (out && typeof out === "object") file = out;
    if (file) writeTakes(sceneFile, shotId, file);
    return file;
  }, waitMs);
}
// Runs `work` while holding <file>.lock. Waits for another holder, at most waitMs.
function locked(file, busy, work, waitMs) {
  const lock = file + ".lock", until = Date.now() + (waitMs ?? 5000);
  while (!tryLock(lock)) {
    if (Date.now() > until) throw new Error(busy);
    nap(25);
  }
  try { return work(); } finally { unlock(lock); }
}

// Names what is in the scene file, "0" when there is none. From the contents, not the file's time: two saves can share one time.
export function sceneVersion(file) {
  try { return createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16); } catch (e) { return "0"; }
}

/* ---------- metrics: an append-only log of what was made and decided, one JSON event per line ---------- */
export function metricsPath(sceneFile) { return path.join(path.dirname(sceneFile), "media", "metrics.jsonl"); }
// Never throws: a log that cannot be written must not stop the work it describes.
export function logEvent(sceneFile, ev) {
  try {
    const f = metricsPath(sceneFile); fs.mkdirSync(path.dirname(f), {recursive: true});
    if (fs.lstatSync(f, {throwIfNoEntry: false})?.isSymbolicLink()) return;      // a link in a shared folder would send the log into another file
    fs.appendFileSync(f, JSON.stringify({t: new Date().toISOString(), ...ev}) + "\n");
  } catch (e) { /* see above */ }
}
export function readMetrics(sceneFile) {
  let text = ""; try { text = fs.readFileSync(metricsPath(sceneFile), "utf8"); } catch (e) { return []; }
  return text.split("\n").map(l => { try { return l.trim() ? JSON.parse(l) : null; } catch (e) { return null; } }).filter(e => e && typeof e === "object" && e.event);
}

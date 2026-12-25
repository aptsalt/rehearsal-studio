#!/usr/bin/env node
// Local server: serves the app and links it to a scene file, so edits made by agents through the MCP
// server show up in the browser, and edits made in the browser are saved to the file.
// Usage: node scripts/serve.js [path/to/scene.json] [--port 4747] [--studio]
// --studio also mounts the local generation studio (scripts/studio.js): layout uploads, jobs and /media files.
// The take wall (takes.html) is always on: /api/takes* and the files under <sceneDir>/media/takes/.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {scenePath, loadScene, openScene, saveScene, updateScene, lockScene, sceneVersion, takesPath, readTakes as readTakesFile, updateTakes, lockHolders, renderLockPath, logEvent} from "../mcp/store.js";
import {reviewTake} from "../src/core/takes.js";
import {pickTake, undoPick, redoPick, blenderFound, BUSY} from "./takes.js";
import {mountStudio} from "./studio.js";
import {planShoot, shootTake} from "./shoot.js";
import {writeProof} from "./metrics.js";
import {sendFile, relOf, readText} from "./send.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2), pi = args.indexOf("--port");
const PORT = pi >= 0 ? +args[pi + 1] : 4747;
const FILE = scenePath(args.find((a, i) => !a.startsWith("--") && (pi < 0 || i !== pi + 1)));
const studio = args.includes("--studio") ? mountStudio(FILE) : null;
const TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".md": "text/markdown; charset=utf-8"};
const json = (res, code, body) => { res.writeHead(code, {"content-type": "application/json", "cache-control": "no-store"}); res.end(JSON.stringify(body)); };

try { openScene(FILE); } catch (e) { console.error(String(e.message || e)); process.exit(1); }     // creates it on first run

/* ---------- takes: options for one shot, rendered by Blender, reviewed and picked on the take wall ---------- */
const TAKES = path.join(path.dirname(FILE), "media", "takes");
const RUNNER = process.env.REHEARSAL_TAKES_RUNNER || path.join(ROOT, "scripts", "takes.js");   // the env override lets tests run without Blender
const takesFile = id => takesPath(FILE, id), readTakes = id => readTakesFile(FILE, id);
const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch (e) { return 0; } };
const rendered = k => !!(k && k.media && k.media.cut);
async function readJson(req) {
  const body = await readText(req, 1e6);
  try { return JSON.parse(body || "{}"); } catch (e) { throw new Error("The request body is not valid JSON."); }
}
// The shot must be in the scene file, so a shot id can never point outside media/takes.
function findShot(id) { const P = loadScene(FILE), i = P.shots.findIndex(s => s.id === id); return i < 0 || !/^[\w-]+$/.test(String(id)) ? null : {P, i}; }
const job = {running: false, shot: null, done: 0, total: 0, error: null, since: 0};
function jobStatus() {
  if (job.shot) {
    const f = readTakes(job.shot), fresh = mtime(takesFile(job.shot)) > job.since;       // until the new file lands, the old one says nothing about this run
    if (f && Array.isArray(f.takes) && (fresh || !job.running)) { job.total = f.takes.length; job.done = f.takes.filter(rendered).length; }
  }
  return {running: job.running, shot: job.shot, done: job.done, total: job.total, error: job.error, blender: blenderFound()};
}
async function takesApi(req, res, url) {
  const p = url.pathname;
  try {
    if (p === "/api/takes" && req.method === "GET") {
      const id = url.searchParams.get("shot") || "";
      if (!findShot(id)) return json(res, 404, {error: "That shot is not in the scene file."});
      return json(res, 200, readTakes(id) || {shotId: id, takes: []});
    }
    if (p === "/api/takes/status" && req.method === "GET") return json(res, 200, jobStatus());
    if (req.method !== "POST") { res.writeHead(405); return res.end(); }
    // Only JSON: a browser cannot send that to another site without asking first, so a page on the web cannot post here.
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) return json(res, 415, {error: "Send the request as application/json."});
    const a = await readJson(req), found = findShot(a.shot);
    if (!found) return json(res, 404, {error: "That shot is not in the scene file."});
    if (p === "/api/takes/shoot") return shoot(a, res);
    if (p === "/api/takes/verdict") return verdict(a, found, res);
    if (p === "/api/takes/explore") {
      if (job.running) return json(res, 409, {error: "Takes are already being made. Wait for them to finish."});
      if (lockHolders(renderLockPath()).length) return json(res, 409, {error: BUSY});      // another window, agent or the Blender panel is rendering
      const count = Math.max(1, Math.min(12, Math.round(+a.count) || 6));
      Object.assign(job, {running: true, shot: a.shot, done: 0, total: count, error: null, since: mtime(takesFile(a.shot))});
      import(pathToFileURL(RUNNER).href)
        .then(m => m.runTakes({sceneFile: FILE, shot: a.shot, count, blocking: !!a.blocking}))
        .then(() => { job.running = false; }, e => { job.running = false; job.error = String(e && e.message || e).slice(0, 600); });
      return json(res, 202, jobStatus());
    }
    if (p === "/api/takes/undo" || p === "/api/takes/redo") {
      const r = (p === "/api/takes/undo" ? undoPick : redoPick)({sceneFile: FILE, shot: a.shot});
      return json(res, 200, {version: sceneVersion(FILE), takes: r.file});
    }
    const now = readTakes(a.shot);
    if (!now || !Array.isArray(now.takes) || !now.takes.some(k => k.id === a.take)) return json(res, 404, {error: "That take is not in this shot's takes."});
    if (p === "/api/takes/review") {
      const verdict = a.verdict === "keep" || a.verdict === "drop" ? a.verdict : null;
      // Read, change and write in one locked step, so a clip Blender finishes at the same moment is not lost.
      const out = updateTakes(FILE, a.shot, file => { reviewTake(file, a.take, verdict, String(a.note || "").slice(0, 600), String(a.by || "").slice(0, 60)); });
      logEvent(FILE, {event: "review", shot: a.shot, take: a.take, verdict, by: String(a.by || "").slice(0, 60)});
      return json(res, 200, out);
    }
    if (p === "/api/takes/pick") {
      const r = pickTake({sceneFile: FILE, shot: a.shot, take: a.take});     // saves the scene (the open app polls its version), then marks the pick
      return json(res, 200, {version: sceneVersion(FILE), takes: r.file, replaced: r.replaced});
    }
    return json(res, 404, {error: "Not found."});
  } catch (e) { return json(res, e && e.status || 400, {error: String(e && e.message || e)}); }
}

/* ---------- shoot: the take in use becomes a real clip (needs --studio) ---------- */
const NO_STUDIO = "The local studio is off, so there is nowhere to make the clip. Restart the server with --studio: node scripts/serve.js <scene.json> --port <port> --studio";
const refuse = (status, message) => Object.assign(new Error(message), {status});
function sourceOf(shotId) { const k = ((readTakes(shotId) || {}).takes || []).find(t => t.picked); return k ? "take " + k.id : "manual"; }
// Queues one studio job per camera at once (state "layout"), then makes the layout videos in Blender in the background;
// the jobs start when their layout is in place, or fail with the reason. Progress is in GET /api/studio.
function shoot(a, res) {
  if (!studio) throw refuse(409, NO_STUDIO);
  if (lockHolders(renderLockPath()).length) throw refuse(409, BUSY);
  const plan = planShoot({sceneFile: FILE, shot: a.shot, cameras: a.cameras}), jobs = [];
  try { for (const c of plan.cameras) jobs.push(studio.enqueue({kind: "shot", shot: a.shot, camera: c, source: "take " + plan.take.id}, {hold: true})); }
  catch (e) { for (const j of jobs) studio.release(j, false, e.message); throw e; }
  shootTake({sceneFile: FILE, shot: a.shot, cameras: plan.cameras, quiet: true})
    .then(() => jobs.forEach(j => studio.release(j, true)), e => jobs.forEach(j => studio.release(j, false, e && e.message || String(e))));
  return json(res, 202, {take: plan.take.id, cameras: plan.cameras, jobs: jobs.map(j => j.id)});
}
// The creator's (or an agent's) judgement of one generated clip. Accepting marks it as the clip the cut uses for that
// camera; re-rolling (reroll: true) also queues another generation of that camera with a new seed.
function verdict(a, found, res) {
  const {P, i} = found, sh = P.shots[i], cam = String(a.camera || "A").toUpperCase();
  const clip = sh.takes.find(t => t.kind === "clip" && t.url === a.clip && (t.camera || "A") === cam);
  if (!clip) throw refuse(404, `Camera ${cam} has no clip "${a.clip}" on this shot.`);
  if (typeof a.accepted !== "boolean") throw refuse(400, "accepted must be true or false.");
  let frameScore = null;
  if (a.frameScore !== undefined && a.frameScore !== null && a.frameScore !== "") {
    frameScore = +a.frameScore; if (!Number.isInteger(frameScore) || frameScore < 1 || frameScore > 5) throw refuse(400, "frameScore must be a whole number from 1 to 5.");
  }
  let queued = null;
  if (a.reroll) {
    if (!studio) throw refuse(409, NO_STUDIO);
    queued = studio.enqueue({kind: "shot", shot: sh.id, camera: cam, seed: 100 + Math.floor(Math.random() * 900000), source: sourceOf(sh.id), ...(a.first ? {first: String(a.first)} : {})});
  }
  // On the scene as it is now: a generated clip or an edit may have been saved since this request came in.
  // Accepting picks this clip alone for its camera; rejecting takes the pick off this clip and no other.
  updateScene(FILE, now => {
    for (const t of (now.shots.find(s => s.id === sh.id) || {takes: []}).takes) if (t.kind === "clip" && (t.camera || "A") === cam) { if (a.accepted) t.pick = t.url === clip.url; else if (t.url === clip.url) t.pick = false; }
  });
  logEvent(FILE, {event: "verdict", shot: sh.id, camera: cam, clip: clip.url, accepted: a.accepted, ...(frameScore ? {frameScore} : {}), note: String(a.note || "").slice(0, 600), by: String(a.by || "").slice(0, 60)});
  return json(res, 200, {version: sceneVersion(FILE), job: queued ? queued.id : null});
}

const takesMedia = (req, res, url) => sendFile(req, res, TAKES, relOf(url, "/media/takes/"));
// The proof page is rebuilt from the metrics log on every request, so it is never stale. Works without --studio.
function proofMedia(req, res, url) {
  const MEDIA = path.join(path.dirname(FILE), "media");
  if (url.pathname === "/media/proof.html") { try { writeProof(FILE); } catch (e) { return json(res, 500, {error: String(e.message || e)}); } return sendFile(req, res, MEDIA, "proof.html", {html: true}); }
  if (url.pathname === "/media/metrics.jsonl") return sendFile(req, res, MEDIA, "metrics.jsonl");
  return sendFile(req, res, path.join(MEDIA, "proof"), relOf(url, "/media/proof/"));
}

// The server is for this machine only. A request must name a local host (so another site's name pointed at
// 127.0.0.1 cannot read the scene), and a request that says which page it came from must come from this server's own
// pages (so another site cannot post here). REHEARSAL_ALLOWED_HOSTS adds host names, for a tunnel or a proxy.
const HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", ...String(process.env.REHEARSAL_ALLOWED_HOSTS || "").split(",").map(h => h.trim().toLowerCase()).filter(Boolean)]);
function allowed(req) {
  const host = String(req.headers.host || "").toLowerCase(), name = host.replace(/:\d+$/, "");
  if (!HOSTS.has(name)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try { return new URL(origin).host.toLowerCase() === host; } catch (e) { return false; }
}

// Only the app's own files are served from the repository: never dotfiles (.git, .env), scripts or docs.
const appFile = rel => !rel.split("/").some(seg => seg.startsWith(".")) && (["index.html", "takes.html"].includes(rel) || /^(src|dist|examples)\//.test(rel));

// The pages run only their own script files; pictures and video may also come from https links in a scene. The single-file
// build carries its script inside the page, so that one page may run inline script.
const policy = rel => `default-src 'none'; script-src 'self'${rel.startsWith("dist/") ? " 'unsafe-inline'" : ""}; style-src 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;

// A request that goes wrong gets an error answer. It never ends the server, which holds the studio's queue.
http.createServer((req, res) => {
  route(req, res).catch(e => { if (res.headersSent) return res.destroy(); json(res, e && e.status || 500, {error: String(e && e.message || e)}); });
}).on("error", e => { console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is in use. Close the other Rehearsal Studio or pass --port.` : String(e.message || e)); process.exit(1); }).listen(PORT, "127.0.0.1", () => console.log(`Rehearsal Studio at http://localhost:${PORT}\nLinked scene file: ${FILE}${studio ? "\nStudio on: generated media in " + path.join(path.dirname(FILE), "media") : ""}`));

async function route(req, res) {
  if (!allowed(req)) return json(res, 403, {error: "This server only answers its own pages on this machine. Open http://localhost:" + PORT + "."});
  let url; try { url = new URL(req.url, "http://localhost"); } catch (e) { return json(res, 400, {error: "That address cannot be read."}); }
  if (url.pathname === "/api/takes" || url.pathname.startsWith("/api/takes/")) return takesApi(req, res, url);
  if (url.pathname.startsWith("/media/takes/") && req.method === "GET") return takesMedia(req, res, url);
  if (req.method === "GET" && (url.pathname === "/media/proof.html" || url.pathname === "/media/metrics.jsonl" || url.pathname.startsWith("/media/proof/"))) return proofMedia(req, res, url);
  if (studio && (url.pathname.startsWith("/api/studio") || url.pathname.startsWith("/media/"))) return studio(req, res, url);
  if (url.pathname === "/api/scene") {
    if (req.method === "GET") {
      const version = sceneVersion(FILE);
      if (version !== "0" && url.searchParams.get("since") === version) { res.writeHead(204); return res.end(); }
      return json(res, 200, {version, project: loadScene(FILE)});
    }
    if (req.method === "PUT") {
      const body = await readText(req, 20e6), base = req.headers["x-base-version"];                // the version the app last saw; a stale one would overwrite someone else's change
      try {
        const mine = JSON.parse(body);
        const version = lockScene(FILE, () => {
          const now = sceneVersion(FILE);
          if (base && now === "0") throw refuse(404, `The scene file ${FILE} is missing. Put it back to save into it.`);
          if (base && base !== now) throw refuse(409, "The scene file changed since you loaded it.");
          saveScene(FILE, mine); return sceneVersion(FILE);
        });
        return json(res, 200, {version});
      } catch (e) { return json(res, e.status || 400, {error: String(e.message || e), ...(e.status === 409 ? {version: sceneVersion(FILE)} : {})}); }
    }
    res.writeHead(405); return res.end();
  }
  const rel = url.pathname === "/" ? "index.html" : relOf(url, "/"), file = path.join(ROOT, rel);
  if (rel.includes("\0")) { res.writeHead(400); return res.end("Bad path"); }
  if (!file.startsWith(ROOT + path.sep) || !appFile(rel)) { res.writeHead(404); return res.end("Not found"); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, {"content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff", ...(path.extname(file) === ".html" ? {"content-security-policy": policy(rel)} : {})}); res.end(data);
  });
}

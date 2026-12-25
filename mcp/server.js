#!/usr/bin/env node
// Rehearsal Studio MCP server. Zero dependencies: JSON-RPC 2.0 over stdio, one JSON message per line.
// Usage: node mcp/server.js [path/to/scene.json]     (default ./scene.json, or $REHEARSAL_SCENE)
// Every tool reads the scene file fresh. One that changes it reads, changes and saves under the scene file's lock, so
// the app and several agents can share it without losing each other's work.
import readline from "node:readline";
import path from "node:path";
import {SCHEMA, POSES, TAPE, LIMIT, uid, clamp, r2, aspectOf} from "../src/core/util.js";
import {emptyShot, takeUrlOk, TAKE_KINDS} from "../src/core/project.js";
import {camAt, aimAt, charAt, held} from "../src/core/sampling.js";
import {applyFraming, SHOT_SIZES} from "../src/core/camera.js";
import {TARGETS, formatPrompt, scenePrompt, tracks, poseFrames, derived} from "../src/core/adapters.js";
import {checkScene} from "../src/core/continuity.js";
import {draftFromScript} from "../src/core/draft.js";
import {applyNote, setDuration, NOTE_EXAMPLES} from "../src/core/notes.js";
import {scenePath, loadScene, openScene, updateScene, takesPath, readTakes, updateTakes, logEvent} from "./store.js";
import {CAMERA_MOVES, applyMove} from "../src/core/moves.js";
import {exploreShot} from "../src/core/explore.js";
import {setSpan, evenSpeed, setSegmentSpeed, segmentSpeed, setEase, moveSpan} from "../src/core/paths.js";
import {EASES} from "../src/core/util.js";
import {cameraList, withCamera, cutSegments, addCut, coverageSet, autoCuts, CAMERA_IDS, MAX_CAMERAS} from "../src/core/cameras.js";

const FILE = scenePath(process.argv[2]);
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const GUIDE = `Rehearsal Studio scene format (${SCHEMA}).
Units are metres and seconds. The stage is a 12 by 8 floor centred on 0,0. x runs left (-6) to right (+6). y runs from the back wall (-4) to the front (+4); the camera usually sits at positive y looking toward negative y. h is height above the floor; eye level is about 1.5.
Actors have keys {t, x, y, pose, look}. They walk in straight lines between keys, and pose and look hold from each key until the next. Poses: ${Object.keys(POSES).join(", ")}. look is "travel" (face the way they walk), "camera", or another actor's name.
The camera has keys {t, x, y, h, lens} with lens in mm (${[14, 18, 24, 28, 35, 50, 85, 135].join(", ")}). It either follows an actor or looks at an aim point.
Shot sizes for frame_shot: ${Object.keys(SHOT_SIZES).join(", ")}.
A normal walk is about 1.3 m/s. Keep both actors of a conversation on the same side of the frame from shot to shot (the 180 degree rule); check_continuity reports when a cut breaks it.
Several cameras can film one performance: camera A is the shot's own camera, B to E are extra angles. add_coverage builds a standard set (over-the-shoulders and close-ups) and a first edit from the lines; set_camera, frame_shot and get_prompt take camera to work on one angle; set_cuts sets which camera the edit is on when.
Takes up front: explore_takes makes several different versions of one shot (camera setup, famous move, multi-camera cut pattern, optionally a blocking variant) and Blender renders each from every camera, so the director chooses from finished options instead of iterating. Read each take's sheet image from list_takes, mark faults with review_take, and use pick_take only for the take the director chose.
Typical loop: get_scene, then get_shot for detail, edit with set_actor / set_camera / frame_shot / apply_note, run check_continuity, then get_prompt for the model you are generating with and attach_result when a clip is done.`;

const shotRef = {type: ["integer", "string"], description: "Shot number starting at 1, or the shot's id or exact name."};
const keyItem = {type: "object", properties: {t: {type: "number"}, x: {type: "number"}, y: {type: "number"}, pose: {type: "string", enum: Object.keys(POSES)}, look: {type: "string"}}, required: ["t", "x", "y"]};
const camKey = {type: "object", properties: {t: {type: "number"}, x: {type: "number"}, y: {type: "number"}, h: {type: "number"}, lens: {type: "number"}}, required: ["t", "x", "y"]};
const obj = (properties, required) => ({type: "object", properties, required: required || []});
const camRef = {type: "string", enum: CAMERA_IDS, description: "Which camera: A is the shot's own (default), B to E are extra angles. set_camera creates B to E if missing."};

const TOOLS = [
  {name: "describe_format", description: "Explains the coordinate system, poses, camera keys and the usual working loop. Call this first.", inputSchema: obj({})},
  {name: "get_scene", description: "Lists every shot in the scene with its length, actors and camera summary.", inputSchema: obj({})},
  {name: "get_shot", description: "Returns one shot's full data (actors, keys, camera, props, lines) plus derived words: framing, camera move, blocking, and the structured prompt.", inputSchema: obj({shot: shotRef}, ["shot"])},
  {name: "get_prompt", description: "Returns the generation prompt for one shot (through one camera), or for the whole scene when shot is omitted. target is one of: " + Object.keys(TARGETS).join(", ") + ".", inputSchema: obj({shot: shotRef, target: {type: "string", enum: Object.keys(TARGETS)}, camera: camRef})},
  {name: "get_tracks", description: "Camera and actor positions sampled at a steady rate, for tools that take camera paths as numbers.", inputSchema: obj({shot: shotRef, fps: {type: "number", description: "Samples per second, default 4."}}, ["shot"])},
  {name: "get_pose_frames", description: "OpenPose BODY-18 keypoints for every frame of a shot, as seen through the shot's camera. Use them to render a pose control video. Large: prefer a low fps while exploring.", inputSchema: obj({shot: shotRef, fps: {type: "number", description: "Default 8."}, width: {type: "integer"}, height: {type: "integer"}}, ["shot"])},
  {name: "check_continuity", description: "Checks the scene for position jumps between shots, crossing the 180 degree line, actors never in frame, impossible speeds, likely jump cuts and clips too long for the target model.", inputSchema: obj({target: {type: "string", enum: Object.keys(TARGETS)}})},
  {name: "draft_from_script", description: "Turns a script (NAME: dialogue lines and plain action sentences) into a first-pass scene: a wide shot for action and a single on each speaker. Rule based. Replaces the scene unless append is true.", inputSchema: obj({script: {type: "string"}, title: {type: "string"}, append: {type: "boolean"}}, ["script"])},
  {name: "apply_note", description: "Applies a plain-language director's note to one shot. Rule based: understands phrases such as " + NOTE_EXAMPLES.slice(0, 10).map(s => `"${s}"`).join(", ") + ". Returns what changed and what it did not understand.", inputSchema: obj({shot: shotRef, note: {type: "string"}, time: {type: "number", description: "Moment in the shot the note applies to, default 0."}}, ["shot", "note"])},
  {name: "add_shot", description: "Adds a shot after the given one (or at the end). With continue_from true it starts everyone where the previous shot ended.", inputSchema: obj({name: {type: "string"}, duration: {type: "number"}, after: shotRef, continue_from: {type: "boolean"}})},
  {name: "update_shot", description: "Changes a shot's name, length in seconds, action notes or look.", inputSchema: obj({shot: shotRef, name: {type: "string"}, duration: {type: "number"}, script: {type: "string"}, look: {type: "string"}}, ["shot"])},
  {name: "delete_shot", description: "Removes a shot. The scene always keeps at least one.", inputSchema: obj({shot: shotRef}, ["shot"])},
  {name: "set_actor", description: "Adds an actor to a shot or updates one by name. keys, when given, replace that actor's whole movement. desc is their appearance, used in prompts.", inputSchema: obj({shot: shotRef, name: {type: "string"}, desc: {type: "string"}, color: {type: "string"}, keys: {type: "array", items: keyItem}}, ["shot", "name"])},
  {name: "remove_actor", description: "Removes an actor from a shot.", inputSchema: obj({shot: shotRef, name: {type: "string"}}, ["shot", "name"])},
  {name: "set_camera", description: "Sets the camera for a shot. keys replace the camera path. follow names an actor to keep framed; aim sets a fixed point to look at instead. roll is Dutch tilt in degrees, shake is handheld amount from 0 to 1.", inputSchema: obj({shot: shotRef, camera: camRef, name: {type: "string", description: "Camera name, e.g. Close on Asha."}, keys: {type: "array", items: camKey}, follow: {type: "string"}, aim: obj({x: {type: "number"}, y: {type: "number"}, h: {type: "number"}}), ease: {type: "boolean"}, roll: {type: "number"}, shake: {type: "number"}}, ["shot"])},
  {name: "frame_shot", description: "Moves the camera so an actor is framed at a named size (" + Object.keys(SHOT_SIZES).join(", ") + ") and makes the camera follow them.", inputSchema: obj({shot: shotRef, size: {type: "string", enum: Object.keys(SHOT_SIZES)}, on: {type: "string", description: "Actor name. Defaults to the shot's subject."}, time: {type: "number"}, camera: camRef}, ["shot", "size"])},
  {name: "set_props", description: "Replaces the props in a shot. Each prop is a box: label, x, y, w (width), d (depth), h (height), rot (degrees).", inputSchema: obj({shot: shotRef, props: {type: "array", items: obj({label: {type: "string"}, x: {type: "number"}, y: {type: "number"}, w: {type: "number"}, d: {type: "number"}, h: {type: "number"}, rot: {type: "number"}}, ["label"])}}, ["shot", "props"])},
  {name: "add_line", description: "Adds a timed line of dialogue to a shot.", inputSchema: obj({shot: shotRef, who: {type: "string"}, text: {type: "string"}, t: {type: "number"}}, ["shot", "who", "text"])},
  {name: "list_cameras", description: "Lists the cameras on a shot (position, lens, what each looks at) and the edit as segments.", inputSchema: obj({shot: shotRef}, ["shot"])},
  {name: "add_coverage", description: "Replaces cameras B to E with a standard coverage set built from the blocking (over-the-shoulders and close-ups on the two main actors, or medium, close and side for one) and, unless auto_cut is false, a first edit that cuts to whoever speaks.", inputSchema: obj({shot: shotRef, auto_cut: {type: "boolean"}}, ["shot"])},
  {name: "remove_camera", description: "Removes camera B to E from a shot, and any cuts to it.", inputSchema: obj({shot: shotRef, camera: {type: "string", enum: CAMERA_IDS.slice(1)}}, ["shot", "camera"])},
  {name: "set_cuts", description: "Sets the edit inside a shot: cuts [{t, camera}]. Before the first cut the edit is on A. from_lines true rebuilds it from the dialogue instead.", inputSchema: obj({shot: shotRef, cuts: {type: "array", items: obj({t: {type: "number"}, camera: {type: "string", enum: CAMERA_IDS}}, ["t", "camera"])}, from_lines: {type: "boolean"}}, ["shot"])},
  {name: "camera_move", description: "Applies a famous camera move to one camera between two times, starting from where the camera is at 'from'. Moves: " + CAMERA_MOVES.map(m => `${m.id} (${m.label})`).join(", ") + ". amount 0 to 1 sets how far or how much. follow names the actor for tracking and follow moves.", inputSchema: obj({shot: shotRef, camera: camRef, move: {type: "string", enum: CAMERA_MOVES.map(m => m.id)}, from: {type: "number"}, to: {type: "number"}, amount: {type: "number"}, follow: {type: "string"}}, ["shot", "move"])},
  {name: "set_speed", description: "Controls the speed of a track (an actor by name, or camera). from/to set when the whole move starts and ends. steady true makes it one even speed. point (1 = first point after the start) with speed in m/s sets the speed into that point; feel sets how it gets there: " + Object.keys(EASES).join(", ") + ", or auto.", inputSchema: obj({shot: shotRef, track: {type: "string", description: "Actor name, or camera."}, camera: camRef, from: {type: "number"}, to: {type: "number"}, steady: {type: "boolean"}, point: {type: "integer"}, speed: {type: "number"}, feel: {type: "string", enum: [...Object.keys(EASES), "auto"]}}, ["shot", "track"])},
  {name: "explore_cameras", description: "Tries several camera setups for one shot (sizes, heights, lenses, the far side of the line, over the shoulder, push-in, trucking, crane), scores each 0-100 against what the shot needs (subject seen and not blocked, speakers on screen for their lines, headroom, 180-degree line and variety against the neighbouring shots) and returns them best first with plain reasons. Changes nothing: show the options to the director, then use_camera_option with the one they pick.", inputSchema: obj({shot: shotRef, camera: camRef, count: {type: "integer", description: "How many options to return, default 6."}}, ["shot"])},
  {name: "use_camera_option", description: "Applies one option from explore_cameras (by its id) to a camera, or adds it as a new camera with add_as_new. Only after the director chose it.", inputSchema: obj({shot: shotRef, option: {type: "string"}, camera: camRef, add_as_new: {type: "boolean"}}, ["shot", "option"])},
  {name: "explore_takes", description: "Takes up front: makes several different takes of one shot (camera setup x famous move x multi-camera cut pattern, with blocking true also a blocking variant), scores them, saves them beside the scene as media/takes/<shot id>/takes.json and, unless render is false, has Blender render every camera of every take plus the cut and a contact sheet. Rendering takes minutes and runs one take at a time. Replaces the earlier takes of that shot. Does not change the scene. Returns the takes best first.", inputSchema: obj({shot: shotRef, count: {type: "integer", description: "How many takes, default 6. 8 to 12 gives the director a real choice."}, blocking: {type: "boolean", description: "Also vary where the actors stand and move. Default false."}, render: {type: "boolean", description: "Render in Blender. Default true. false only writes the takes."}}, ["shot"])},
  {name: "list_takes", description: "Lists the takes explored for a shot, best first, with absolute paths to each take's contact sheet (sheet.jpg), cut and per-camera clips so you can look at them, plus the review verdict and which take was picked. Paths are null until Blender has rendered.", inputSchema: obj({shot: shotRef}, ["shot"])},
  {name: "review_take", description: "Records a verdict on one take: keep, drop, or null to clear it, with a one-line note saying why. Look at the take's sheet first. Drop only for real faults (subject out of frame, crossing the line, camera inside a prop, dead cut).", inputSchema: obj({shot: shotRef, take: {type: "string", description: "Take id, for example T03."}, verdict: {type: ["string", "null"], enum: ["keep", "drop", null]}, note: {type: "string"}, by: {type: "string", description: "Who reviewed. Default agent."}}, ["shot", "take", "verdict"])},
  {name: "pick_take", description: "Writes one take's cameras, cuts and (if it differs) blocking into the shot, marks it picked and attaches its rendered cut to the shot. Only after the director chose it.", inputSchema: obj({shot: shotRef, take: {type: "string", description: "Take id, for example T03."}}, ["shot", "take"])},
  {name: "attach_result", description: "Records a generated clip against a shot (an https link, or a media/... path beside the scene file), so the director sees it in the app.", inputSchema: obj({shot: shotRef, url: {type: "string"}, note: {type: "string"}, target: {type: "string"}, kind: {type: "string", enum: TAKE_KINDS}}, ["shot", "url"])}
];

// The shot seen through one camera. Edits to cam and aim on the returned object land on that camera.
function cameraView(sh, id, create) {
  if (!id || id === "A") return sh;
  if (!CAMERA_IDS.includes(id)) throw new Error("camera must be one of " + CAMERA_IDS.join(", ") + ".");
  let c = sh.cameras.find(c => c.id === id);
  if (!c && create) {
    if (sh.cameras.length >= MAX_CAMERAS - 1) throw new Error(`A shot has at most ${MAX_CAMERAS} cameras. Remove one first.`);
    c = {id, name: "Camera " + id, cam: JSON.parse(JSON.stringify(sh.cam)), aim: JSON.parse(JSON.stringify(sh.aim))};
    sh.cameras.push(c); sh.cameras.sort((p, q) => p.id.localeCompare(q.id));
  }
  if (!c) throw new Error(`Shot "${sh.name}" has no camera ${id}. Cameras: ${cameraList(sh).map(c => c.id).join(", ")}.`);
  return {view: withCamera(sh, id), cam: c};
}
const viewOf = (sh, id, create) => { const v = cameraView(sh, id, create); return v === sh ? {view: sh, cam: null} : v; };

// The takes file of a shot, and one take in it, with errors that say what to do next.
function takesOf(sh) {
  const file = readTakes(FILE, sh.id);
  if (!file || !Array.isArray(file.takes) || !file.takes.length) throw new Error(`Shot "${sh.name}" has no takes yet. Run explore_takes on it first.`);
  return file;
}
function findTake(file, id) {
  const want = String(id || "").trim().toUpperCase(), t = file.takes.find(t => String(t.id).toUpperCase() === want);
  if (!t) throw new Error(`No take "${id}" on this shot. Takes: ${file.takes.map(t => t.id).join(", ")}.`);
  return t;
}
// One take as a short row. Media paths are absolute so an agent can open the files; null until rendered.
function takeRow(file, t, full) {
  const dir = path.dirname(takesPath(FILE, file.shotId)), m = t.media || {}, abs = v => v ? path.join(dir, v) : null;
  const row = {take: t.id, label: t.label, why: t.why, score: t.score, parts: t.parts, sheet: abs(m.sheet)};
  if (!full) return row;
  const cams = {}; for (const k of Object.keys(m.cameras || {})) cams[k] = abs(m.cameras[k]);
  const rv = t.review || {};
  return {...row, cut: abs(m.cut), cameras: cams, blend: abs(m.blend), verdict: rv.verdict || null, note: rv.note || "", by: rv.by || "", picked: !!t.picked};
}

function findShot(P, ref) {
  let i = -1;
  if (typeof ref === "number" || /^\d+$/.test(String(ref))) i = +ref - 1;
  if (!P.shots[i]) i = P.shots.findIndex(s => s.id === ref || s.name.toLowerCase() === String(ref).toLowerCase());
  if (!P.shots[i]) throw new Error(`No shot matches "${ref}". The scene has ${P.shots.length} shots; use a number from 1 to ${P.shots.length}.`);
  return i;
}
const actorName = v => String(v === undefined || v === null ? "" : v).trim().slice(0, 30);      // the length set_actor saves
// An actor by name, as given or as set_actor would have shortened it.
const actorNamed = (sh, v) => { const is = n => sh.chars.find(c => c.name.toLowerCase() === n.toLowerCase()); return is(String(v || "")) || is(actorName(v)); };
function findActor(sh, name) {
  const c = actorNamed(sh, name);
  if (!c) throw new Error(`No actor named "${name}" in this shot. Actors here: ${sh.chars.map(c => c.name).join(", ") || "none"}.`);
  return c;
}
const lookIn = (sh, v) => { const s = String(v || "travel").toLowerCase(); if (s === "travel") return "travel"; const c = actorNamed(sh, v); if (c) return c.id; return s.startsWith("cam") ? "cam" : "travel"; };
const lookOut = (sh, v) => v === "cam" ? "camera" : v === "travel" ? "travel" : (sh.chars.find(c => c.id === v) || {name: "travel"}).name;
const num = (v, d) => Number.isFinite(+v) && v !== null && v !== "" ? +v : d;

// A shot with ids replaced by names, which is easier for a model to read and to write back.
function readable(P, sh, i) {
  return {
    number: i + 1, id: sh.id, name: sh.name, duration: sh.duration, coverage_of: sh.coverageOf, script: sh.script, look: sh.look,
    actors: sh.chars.map(c => ({name: c.name, desc: c.desc, color: c.color, keys: c.keys.map(k => ({t: k.t, x: k.x, y: k.y, pose: k.pose, look: lookOut(sh, k.look)}))})),
    camera: {keys: sh.cam.keys, ease: sh.cam.ease, roll: sh.cam.roll, shake: sh.cam.shake, follows: sh.aim.mode === "char" ? (sh.chars.find(c => c.id === sh.aim.charId) || {}).name || null : null, aim: sh.aim.mode === "point" ? {...sh.aim.keys[0], h: sh.aim.h} : null},
    props: sh.props.map(({label, x, y, w, d, h, rot}) => ({label, x, y, w, d, h, rot})), lines: sh.lines, takes: sh.takes, derived: derived(P, sh, i)
  };
}

// Each handler gets the loaded scene and the arguments. Returning {save: true} writes the scene back.
const HANDLERS = {
  describe_format: () => ({text: GUIDE}),
  get_scene: P => ({result: {
    file: FILE, title: P.title, aspect: P.aspect, total_seconds: P.shots.reduce((a, s) => a + s.duration, 0),
    shots: P.shots.map((s, i) => ({number: i + 1, id: s.id, name: s.name, duration: s.duration, actors: s.chars.map(c => c.name), coverage_of: s.coverageOf, camera: derived(P, s, i).framing_start.text + ". " + derived(P, s, i).camera_move}))
  }}),
  get_shot: (P, a) => { const i = findShot(P, a.shot); return {result: readable(P, P.shots[i], i)}; },
  get_prompt: (P, a) => {
    const target = TARGETS[a.target] ? a.target : "generic";
    if (a.shot === undefined || a.shot === null || a.shot === "") return {text: scenePrompt(P, target)};
    const i = findShot(P, a.shot); return {text: formatPrompt(P, viewOf(P.shots[i], a.camera).view, i, target)};
  },
  get_tracks: (P, a) => { const i = findShot(P, a.shot); return {result: {shot: P.shots[i].name, fps: clamp(num(a.fps, 4), 1, 30), samples: tracks(P, P.shots[i], clamp(num(a.fps, 4), 1, 30))}}; },
  get_pose_frames: (P, a) => { const i = findShot(P, a.shot); return {result: poseFrames(P, P.shots[i], clamp(num(a.fps, 8), 1, 30), a.width ? clamp(a.width | 0, 64, 4096) : 0, a.height ? clamp(a.height | 0, 64, 4096) : 0)}; },
  check_continuity: (P, a) => { const issues = checkScene(P, a.target); return {result: {count: issues.length, issues: issues.map(it => ({shot: it.shot + 1, level: it.level, code: it.code, text: it.text}))}}; },
  draft_from_script: (P, a) => {
    const d = draftFromScript(a.script, {title: a.title, aspect: P.aspect});
    if (a.append) P.shots.push(...d.shots); else { P.title = d.title; P.shots = d.shots; }
    return {save: true, result: {shots: P.shots.length, drafted: d.shots.map(s => s.name), note: "This is a rule-based first pass. Review each shot and correct the blocking."}};
  },
  apply_note: (P, a) => { const i = findShot(P, a.shot), res = applyNote(P, i, a.note, num(a.time, 0), aspectOf(P)); return {save: res.changes.length > 0, result: {changes: res.changes, not_understood: res.unknown}}; },
  add_shot: (P, a) => {
    const at = a.after === undefined || a.after === null || a.after === "" ? P.shots.length - 1 : findShot(P, a.after), prev = P.shots[at];
    let n;
    if (a.continue_from && prev) {
      n = JSON.parse(JSON.stringify(prev)); n.id = uid(); n.script = ""; n.lines = []; n.takes = []; n.coverageOf = null;
      n.chars.forEach((c, j) => { const st = charAt(prev, prev.chars[j], prev.duration), hk = held(prev.chars[j].keys, prev.duration); c.keys = [{t: 0, x: r2(st.x), y: r2(st.y), pose: hk.pose, look: hk.look}]; });
      const c = camAt(prev, prev.duration), m = aimAt(prev, prev.duration);
      n.cam.keys = [{t: 0, x: r2(c.x), y: r2(c.y), h: r2(c.h), lens: Math.round(c.lens)}]; n.aim.keys = [{t: 0, x: r2(m.x), y: r2(m.y)}];
    } else n = emptyShot(P.shots.length + 1);
    n.name = a.name || "Shot " + (P.shots.length + 1);
    P.shots.splice(at + 1, 0, n);
    if (a.duration) setDuration(n, +a.duration);
    return {save: true, result: {number: at + 2, id: n.id, name: n.name, duration: n.duration}};
  },
  update_shot: (P, a) => {
    const sh = P.shots[findShot(P, a.shot)];
    if (typeof a.name === "string") sh.name = a.name;
    if (typeof a.script === "string") sh.script = a.script;
    if (typeof a.look === "string") sh.look = a.look;
    if (a.duration !== undefined && a.duration !== null && a.duration !== "") { if (!(+a.duration > 0)) throw new Error("duration must be a number of seconds above 0."); setDuration(sh, +a.duration); }
    return {save: true, result: {name: sh.name, duration: sh.duration, script: sh.script, look: sh.look}};
  },
  delete_shot: (P, a) => { const i = findShot(P, a.shot); if (P.shots.length < 2) throw new Error("A scene needs at least one shot."); const [gone] = P.shots.splice(i, 1); return {save: true, result: {deleted: gone.name, shots_left: P.shots.length}}; },
  set_actor: (P, a) => {
    const sh = P.shots[findShot(P, a.shot)];
    const name = actorName(a.name);
    if (!name) throw new Error("An actor needs a name.");
    let c = actorNamed(sh, a.name), created = false;
    if (!c) { c = {id: uid(), name, color: TAPE[sh.chars.length % TAPE.length], desc: "", keys: [{t: 0, x: 0, y: 0, pose: "stand", look: "cam"}]}; sh.chars.push(c); created = true; }
    if (typeof a.desc === "string") c.desc = a.desc;
    if (typeof a.color === "string") c.color = a.color;
    if (Array.isArray(a.keys) && a.keys.length) {
      let pose = "stand", look = "travel";
      c.keys = a.keys.map(k => { if (POSES[k.pose]) pose = k.pose; if (k.look !== undefined) look = lookIn(sh, k.look); return {t: clamp(num(k.t, 0), 0, sh.duration), x: clamp(num(k.x, 0), -LIMIT.x, LIMIT.x), y: clamp(num(k.y, 0), -LIMIT.y, LIMIT.y), pose, look}; }).sort((p, q) => p.t - q.t);
      c.keys[0].t = 0;
    }
    return {save: true, result: {created, name: c.name, keys: c.keys.length}};
  },
  remove_actor: (P, a) => { const sh = P.shots[findShot(P, a.shot)], c = findActor(sh, a.name); sh.chars.splice(sh.chars.indexOf(c), 1); if (sh.aim.charId === c.id) { sh.aim.mode = "point"; sh.aim.charId = null; } return {save: true, result: {removed: c.name}}; },
  set_camera: (P, a) => {
    const shot = P.shots[findShot(P, a.shot)], {view: sh, cam: extra} = viewOf(shot, a.camera, true);
    if (typeof a.name === "string" && a.name.trim()) { if (extra) extra.name = a.name.trim().slice(0, 40); else shot.camName = a.name.trim().slice(0, 40); }
    if (Array.isArray(a.keys) && a.keys.length) {
      let h = sh.cam.keys[0].h, lens = sh.cam.keys[0].lens;
      sh.cam.keys = a.keys.map(k => { h = num(k.h, h); lens = num(k.lens, lens); return {t: clamp(num(k.t, 0), 0, sh.duration), x: num(k.x, 0), y: num(k.y, 0), h, lens}; }).sort((p, q) => p.t - q.t);
      sh.cam.keys[0].t = 0;
    }
    if (typeof a.follow === "string" && a.follow) { const c = findActor(sh, a.follow); sh.aim.mode = "char"; sh.aim.charId = c.id; }
    if (a.aim && typeof a.aim === "object") { sh.aim.mode = "point"; sh.aim.charId = null; sh.aim.keys = [{t: 0, x: num(a.aim.x, 0), y: num(a.aim.y, 0)}]; sh.aim.h = num(a.aim.h, 1.3); }
    if (typeof a.ease === "boolean") sh.cam.ease = a.ease;
    if (a.roll !== undefined) sh.cam.roll = num(a.roll, 0);
    if (a.shake !== undefined) sh.cam.shake = num(a.shake, 0);
    return {save: true, result: {keys: sh.cam.keys.length, follows: sh.aim.mode === "char" ? a.follow || true : null}};
  },
  frame_shot: (P, a) => {
    const sh = viewOf(P.shots[findShot(P, a.shot)], a.camera, true).view, c = a.on ? findActor(sh, a.on) : null;
    const f = applyFraming(sh, clamp(num(a.time, 0), 0, sh.duration), a.size, aspectOf(P), c && c.id);
    if (!f) throw new Error("Could not frame that. The shot needs at least one actor and size must be one of: " + Object.keys(SHOT_SIZES).join(", ") + ".");
    return {save: true, result: {framed: f.name, size: a.size, camera: f.cam}};
  },
  set_props: (P, a) => { const sh = P.shots[findShot(P, a.shot)]; sh.props = (a.props || []).map(p => ({id: uid(), label: String(p.label || "Prop"), x: num(p.x, 0), y: num(p.y, 0), w: num(p.w, 1), d: num(p.d, 1), h: num(p.h, 1), rot: num(p.rot, 0)})); return {save: true, result: {props: sh.props.length}}; },
  add_line: (P, a) => { const sh = P.shots[findShot(P, a.shot)]; sh.lines.push({t: clamp(num(a.t, 0), 0, sh.duration), who: String(a.who), text: String(a.text)}); sh.lines.sort((p, q) => p.t - q.t); return {save: true, result: {lines: sh.lines.length}}; },
  list_cameras: (P, a) => {
    const sh = P.shots[findShot(P, a.shot)];
    const cams = cameraList(sh).map(c => { const v = withCamera(sh, c.id), k = c.cam.keys[0];
      return {camera: c.id, name: c.name, start: {x: k.x, y: k.y, h: k.h, lens: k.lens}, moves: c.cam.keys.length > 1, looks_at: c.aim.mode === "char" ? (sh.chars.find(x => x.id === c.aim.charId) || {}).name : "aim point", framing: derived(P, v, 0).framing_start.text}; });
    return {result: {shot: sh.name, cameras: cams, edit: cutSegments(sh)}};
  },
  add_coverage: (P, a) => {
    const sh = P.shots[findShot(P, a.shot)];
    if (!sh.chars.length) throw new Error("Add an actor first. Coverage is built around the actors.");
    sh.cameras = coverageSet(sh, aspectOf(P)); sh.cuts = a.auto_cut === false ? [] : autoCuts(sh);
    return {save: true, result: {cameras: cameraList(sh).map(c => `${c.id}: ${c.name}`), edit: cutSegments(sh)}};
  },
  remove_camera: (P, a) => {
    const sh = P.shots[findShot(P, a.shot)], i = sh.cameras.findIndex(c => c.id === a.camera);
    if (i < 0) throw new Error(`Shot "${sh.name}" has no camera ${a.camera}.`);
    sh.cameras.splice(i, 1); sh.cuts = sh.cuts.filter(c => c.camera !== a.camera);
    return {save: true, result: {cameras: cameraList(sh).map(c => c.id)}};
  },
  set_cuts: (P, a) => {
    const sh = P.shots[findShot(P, a.shot)], ids = cameraList(sh).map(c => c.id);
    if (a.from_lines) sh.cuts = autoCuts(sh);
    else {
      const bad = (a.cuts || []).find(c => !ids.includes(c.camera));
      if (bad) throw new Error(`Camera ${bad.camera} is not on this shot. Cameras: ${ids.join(", ")}.`);
      sh.cuts = []; for (const c of a.cuts || []) addCut(sh, num(c.t, 0), c.camera);
    }
    return {save: true, result: {edit: cutSegments(sh)}};
  },
  camera_move: (P, a) => {
    const sh = viewOf(P.shots[findShot(P, a.shot)], a.camera, true).view, f = a.follow ? findActor(sh, a.follow) : null;
    const said = applyMove(sh, a.move, {t0: num(a.from, 0), t1: num(a.to, sh.duration), amount: a.amount === undefined ? undefined : num(a.amount, 0.5), actorId: f && f.id});
    return {save: true, result: {done: said, camera_keys: sh.cam.keys}};
  },
  set_speed: (P, a) => {
    const sh = viewOf(P.shots[findShot(P, a.shot)], a.camera).view;
    const ks = /^cam(era)?$/i.test(String(a.track)) ? sh.cam.keys : findActor(sh, a.track).keys, did = [];
    if (a.from !== undefined || a.to !== undefined) { const sp = moveSpan(ks); if (!setSpan(ks, num(a.from, sp.t0), num(a.to, sp.t1), sh.duration)) throw new Error("That span is too short for all the points."); did.push("timing set"); }
    if (a.steady) { if (!evenSpeed(ks)) throw new Error("Steady speed needs at least three points."); did.push("steady speed"); }
    if (a.point !== undefined) {
      const i = a.point | 0; if (!ks[i] || i < 1) throw new Error(`point must be 1 to ${ks.length - 1}.`);
      if (a.speed !== undefined && !setSegmentSpeed(ks, i, num(a.speed, 1), sh.duration)) throw new Error("That speed would run past the end of the shot, or the segment does not move.");
      if (a.feel) setEase(ks, i, a.feel);
      did.push(`point ${i}`);
    }
    return {save: true, result: {did, keys: ks, speeds: ks.slice(1).map((k, j) => +segmentSpeed(ks, j + 1).toFixed(2))}};
  },
  explore_cameras: (P, a) => {
    const i = findShot(P, a.shot), v = viewOf(P.shots[i], a.camera).view;
    const list = exploreShot(P, i, aspectOf(P), v).slice(0, clamp(num(a.count, 6), 1, 12));
    return {result: {shot: P.shots[i].name, options: list.map((c, k) => ({rank: k + 1, option: c.id, score: c.score, setup: c.label, framing: c.framing, why: c.why, good: c.plus, problems: c.minus}))}};
  },
  use_camera_option: (P, a) => {
    const i = findShot(P, a.shot), sh = P.shots[i], c = exploreShot(P, i, aspectOf(P), viewOf(sh, a.camera).view).find(o => o.id === a.option);
    if (!c) throw new Error("No option " + a.option + ". Run explore_cameras again; options change when the shot changes.");
    if (a.add_as_new) {
      const used = cameraList(sh).map(x => x.id), id = CAMERA_IDS.find(x => !used.includes(x)); if (!id) throw new Error(`A shot has at most ${MAX_CAMERAS} cameras.`);
      sh.cameras.push({id, name: c.label.slice(0, 40), cam: c.cam, aim: c.aim}); sh.cameras.sort((p, q) => p.id.localeCompare(q.id));
      return {save: true, result: {added: id, setup: c.label}};
    }
    const {view} = viewOf(sh, a.camera, true); view.cam = c.cam; view.aim = c.aim;
    if (!a.camera || a.camera === "A") { sh.cam = c.cam; sh.aim = c.aim; }
    else { const x = sh.cameras.find(x => x.id === a.camera); x.cam = c.cam; x.aim = c.aim; }
    return {save: true, result: {camera: a.camera || "A", setup: c.label, score: c.score}};
  },
  explore_takes: async (P, a) => {
    const i = findShot(P, a.shot), sh = P.shots[i], render = a.render !== false;
    const {runTakes} = await import("../scripts/takes.js");
    const file = await runTakes({sceneFile: FILE, shot: sh.id, count: clamp(num(a.count, 6) | 0, 1, 12), blocking: !!a.blocking, render, quiet: true});
    const rendered = file.takes.filter(t => t.media && t.media.sheet).length;
    return {result: {shot: sh.name, file: takesPath(FILE, sh.id), rendered: `${rendered} of ${file.takes.length}`, takes: file.takes.map(t => takeRow(file, t)),
      next: rendered ? "Read every sheet image, then review_take each one. Do not pick_take until the director has chosen." : render ? "Blender wrote no media. Check that Blender is installed (REHEARSAL_BLENDER), then run explore_takes again." : "Not rendered. Run explore_takes with render true to get sheets and clips."}};
  },
  list_takes: (P, a) => {
    const sh = P.shots[findShot(P, a.shot)], file = takesOf(sh);
    return {result: {shot: sh.name, file: takesPath(FILE, sh.id), fps: file.fps, width: file.width, height: file.height, duration: file.duration, takes: file.takes.map(t => takeRow(file, t, true))}};
  },
  review_take: async (P, a) => {
    const sh = P.shots[findShot(P, a.shot)], file = takesOf(sh), t = findTake(file, a.take);
    const verdict = a.verdict === null || a.verdict === undefined || a.verdict === "" ? null : String(a.verdict).toLowerCase();
    if (verdict !== null && verdict !== "keep" && verdict !== "drop") throw new Error('verdict must be "keep", "drop" or null to clear it.');
    const {reviewTake} = await import("../src/core/takes.js");
    // Read, change and write in one locked step: Blender may be writing a finished take's clips into the same file.
    const now = updateTakes(FILE, sh.id, f => { reviewTake(f, t.id, verdict, String(a.note || "").slice(0, 300), String(a.by || "agent").slice(0, 40)); });
    logEvent(FILE, {event: "review", shot: sh.id, take: t.id, verdict, by: String(a.by || "agent").slice(0, 40)});
    file.takes = now.takes; Object.assign(t, now.takes.find(x => x.id === t.id));
    const left = file.takes.filter(x => !(x.review && x.review.verdict)).length;
    return {result: {take: t.id, verdict: t.review.verdict, note: t.review.note, by: t.review.by, kept: file.takes.filter(x => x.review && x.review.verdict === "keep").length, dropped: file.takes.filter(x => x.review && x.review.verdict === "drop").length, not_reviewed: left}};
  },
  pick_take: async (P, a) => {
    const i = findShot(P, a.shot), sh = P.shots[i], file = takesOf(sh), t = findTake(file, a.take);
    // pickTake saves the scene first and then marks the pick, keeping what the shot had before so it can be undone.
    const {pickTake} = await import("../scripts/takes.js");
    const r = pickTake({sceneFile: FILE, shot: sh.id, take: t.id}), now = r.shot;
    return {result: {picked: t.id, label: t.label, cameras: cameraList(now).map(c => `${c.id}: ${c.name}`), edit: cutSegments(now), attached: t.media && t.media.cut ? (now.takes.find(k => k.url.endsWith("/" + t.media.cut)) || {}).url || null : null,
      replaced: `${r.replaced.cameras} extra camera${r.replaced.cameras === 1 ? "" : "s"} and ${r.replaced.cuts} cut${r.replaced.cuts === 1 ? "" : "s"} the shot had before. Undo with: node scripts/takes.js <scene.json> --shot ${sh.id} --undo`}};
  },
  attach_result: (P, a) => {
    if (!takeUrlOk(String(a.url))) throw new Error("url must be an https link or a media/... path beside the scene file.");
    const sh = P.shots[findShot(P, a.shot)]; sh.takes.push({url: String(a.url), note: String(a.note || ""), target: String(a.target || ""), kind: TAKE_KINDS.includes(a.kind) ? a.kind : "clip", pick: false});
    return {save: true, result: {takes: sh.takes.length}};
  }
};

// Tools that never return {save: true}. The takes tools change files too, through their own locked steps. Every other
// tool runs while the scene file is locked, so its handler cannot be async.
const NO_SAVE = new Set(["describe_format", "get_scene", "get_shot", "get_prompt", "get_tracks", "get_pose_frames", "check_continuity", "list_cameras", "explore_cameras", "explore_takes", "list_takes", "review_take", "pick_take"]);
let opened = false;
async function callTool(name, args) {
  const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : null;
  if (!handler) throw new Error(`Unknown tool "${name}".`);
  if (!opened) { openScene(FILE); opened = true; }            // the example scene, the first time a tool is used
  let out;
  if (NO_SAVE.has(name)) out = await handler(loadScene(FILE), args || {});
  else updateScene(FILE, P => { out = handler(P, args || {}); return !!out.save; });
  return out.text !== undefined ? out.text : JSON.stringify(out.result, null, 1);
}

// Tool calls run one after another, so two calls never work on the same scene at once. explore_takes is the exception:
// it can render for minutes, never saves the scene, writes takes.json under its own lock and runs one render at a time
// by itself (scripts/takes.js), so list_takes, review_take and get_scene answer while Blender works.
let queue = Promise.resolve();
const OWN_QUEUE = new Set(["explore_takes"]);
async function handle(msg) {
  const {id, method, params} = msg, reply = result => ({jsonrpc: "2.0", id, result});
  if (method === "initialize") {
    const asked = params && params.protocolVersion;
    return reply({protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: {tools: {}}, serverInfo: {name: "rehearsal-studio", version: "0.2.0"}, instructions: "Direct stick-figure blocking for AI video. Call describe_format first, then get_scene."});
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({tools: TOOLS});
  if (method === "tools/call") {
    const name = params && params.name, go = () => callTool(name, params && params.arguments);
    const run = OWN_QUEUE.has(name) ? go() : queue.then(go);
    if (!OWN_QUEUE.has(name)) queue = run.catch(() => {});
    try { return reply({content: [{type: "text", text: await run}], isError: false}); }
    catch (e) { return reply({content: [{type: "text", text: "Error: " + (e && e.message || String(e))}], isError: true}); }
  }
  if (id === undefined || id === null) return null;                          // a notification: nothing to answer
  return {jsonrpc: "2.0", id, error: {code: -32601, message: "Method not found: " + method}};
}

const rl = readline.createInterface({input: process.stdin, terminal: false});
rl.on("line", line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { process.stdout.write(JSON.stringify({jsonrpc: "2.0", id: null, error: {code: -32700, message: "Parse error"}}) + "\n"); return; }
  for (const m of Array.isArray(msg) ? msg : [msg]) handle(m).then(out => { if (out) process.stdout.write(JSON.stringify(out) + "\n"); });
});
process.stderr.write(`rehearsal-studio MCP server ready. Scene file: ${FILE}\n`);

// Local studio: turns blocked shots into generated clips, voice and a final cut on this machine.
// Mounted by scripts/serve.js with --studio. Jobs run one at a time through studio/worker.py. The generation lane needs
// image and video finish scripts and a ComfyUI that are not part of this repository (STUDIO_FINISH_DIR, COMFY_URL);
// without them a job fails at once and says what is missing. GPU jobs go through a GPU lease command only when
// STUDIO_GPULOCK names one. A second machine lane exists only when STUDIO_LAPTOP names its ssh host. Settings can live
// in studio/local.env (not tracked).
import fs from "node:fs";
import path from "node:path";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {loadScene, updateScene, writeAtomic, logEvent, fileOverLimit} from "../mcp/store.js";
import {formatPrompt} from "../src/core/adapters.js";
import {framing} from "../src/core/describe.js";
import {inPicture, seenFromBehind, whereInPicture, facingCamera, paintColour, figureBox, roomOf, propSeen} from "../src/core/camera.js";
import {aspectOf} from "../src/core/util.js";
import {capTakes} from "../src/core/project.js";
import {cameraList, withCamera, cutSegments, CAMERA_IDS} from "../src/core/cameras.js";
import {sendFile, relOf, readBody} from "./send.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Your own settings: STUDIO_... and COMFY_URL lines (NAME=value) in studio/local.env, which is not tracked. A value
// already in the environment wins, an empty one included. The worker inherits them.
export function readLocalEnv(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return {}; throw new Error(`Could not read the settings file ${file}: ${e.message}`); }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(STUDIO_[A-Z0-9_]+|COMFY_URL)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}
for (const [k, v] of Object.entries(readLocalEnv(process.env.STUDIO_ENV_FILE ?? path.join(ROOT, "studio", "local.env")))) if (process.env[k] === undefined) process.env[k] = v;
const WORKER = path.join(ROOT, "studio", "worker.py");
// Looks: studio/presets.json, plus your own in STUDIO_PRESETS (default studio/presets.local.json, not tracked), which win.
const readPresets = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { if (e.code === "ENOENT") return {}; throw new Error(`Could not read the presets file ${f}: ${e.message}`); } };
const PRESETS = Object.assign(Object.create(null), readPresets(path.join(ROOT, "studio", "presets.json")), readPresets(process.env.STUDIO_PRESETS || path.join(ROOT, "studio", "presets.local.json")));
const GPU_PRIO = /^\d+$/.test(process.env.STUDIO_GPU_PRIO || "") ? process.env.STUDIO_GPU_PRIO : "";   // place in the machine's GPU queue; lower runs sooner
// "master" paints the other cameras with camera A's first frame as a second image. Off by default: on real runs the
// painter copied A's furniture and people into the other angle along with the look.
const CAMERA_REF = process.env.STUDIO_CAMERA_REF === "master";
const FIRST_TRIES = /^[1-9]$/.test(process.env.STUDIO_FIRST_TRIES || "") ? +process.env.STUDIO_FIRST_TRIES : 4;   // first frames painted before a shot job gives up
const GPULOCK = process.env.STUDIO_GPULOCK || "";                 // opt-in: a GPU lease command ("<python> <file> run ... -- cmd")
const LAPTOP = process.env.STUDIO_LAPTOP || "";                    // opt-in: the ssh host of a second generation machine
// The worker's finish scripts and voice script, checked before a job starts.
const FINISH_DIR = process.env.STUDIO_FINISH_DIR || "";
const SAY = process.env.STUDIO_SAY || "";
export function missingTools(kind, env) {
  const e = env || {finishDir: FINISH_DIR, say: SAY};
  if (kind === "shot") {
    const gone = ["finish_still.py", "finish_video.py"].filter(f => !e.finishDir || !fs.existsSync(path.join(e.finishDir, f)));
    return gone.length ? `The generation lane needs ${gone.join(" and ")}, which are not part of this repository (they drive a local ComfyUI with Qwen-Image-Edit and LTX). Set STUDIO_FINISH_DIR to the folder that holds them.${e.finishDir ? ` Looked in ${e.finishDir}.` : ""}` : "";
  }
  if (kind === "voice") return e.say && fs.existsSync(e.say) ? "" : `The voice lane needs a say.py voice script, which is not part of this repository. Set STUDIO_SAY to its path.${e.say ? ` Looked for ${e.say}.` : ""}`;
  return "";
}
// The line of a failed program's output that says what went wrong. A worker that runs another program ends with Python's
// "CalledProcessError: Command [...]" and the whole command; the cause is above it. ComfyUI puts it in a JSON field.
export function errorLine(out) {
  const said = String(out || ""), cmd = [...said.matchAll(/^(?:ssh)?\$ (.*)$/gm)].pop(), text = cmd ? said.slice(cmd.index + cmd[0].length) : said;   // only the last command's words
  const comfy = [...text.matchAll(/["']exception_message["']:\s*(["'])((?:\\.|(?!\1).)+)\1/g)].pop();
  // Left out: our own progress lines, traceback headers, and indented lines (a traceback's files and source code).
  const lines = text.split(/\r?\n/).filter(l => /\S/.test(l) && !/^(\s|STEP |Traceback |During handling |The above exception |Blender quit)|CalledProcessError/.test(l)).reverse();
  const hit = comfy ? comfy[2].replace(/\\n[^]*/, "") : !/^Traceback |CalledProcessError/m.test(text) ? lines[0]    // the worker's own last words
    : lines.find(l => /^([\w.]+\.)?\w*(Error|Exception)\b/.test(l)) || lines.find(l => /error|fail|cannot|could not|unable|missing|not found|no such|denied|killed|out of memory|refused/i.test(l)) || lines[0];
  const line = (hit || (cmd ? `No error message from: ${cmd[1].split(" ").slice(0, 3).map(w => w.split("/").pop()).join(" ")}` : "")).trim().slice(0, 300);
  return line && !/[.!?]$/.test(line) ? line + "." : line;
}
const PY = process.env.STUDIO_PYTHON || "python3";
const GPU_KINDS = {shot: {mem: 45, est: 8}, voice: {mem: 20, est: 4}};
const MAX_BODY = 200e6;

// Pixel size for the layout-to-render pass: 1280 on the long side, both sides multiples of 32.
export function genSize(P) {
  const ar = aspectOf(P), m32 = v => Math.max(256, 32 * Math.floor(v / 32));
  return ar >= 1 ? [1280, m32(1280 / ar)] : [m32(1280 * ar), 1280];
}

// LTX at CFG 1 draws words it is given as on-screen text, so dialogue becomes "talks" and the length line is dropped.
// The frame gate: a lighting and composition brief, the contents of its image block and clip block, without the label
// words (an image model prints "FRAME GATE:" as visible text). A preset whose look is deliberately flat or cartoon sets
// "frameGate": false and is left alone, as the file's exceptions say.
export const FRAME_GATE_IMAGE = "The frame reads at thumbnail size: one bold, simple subject, the eye pulled to it, background detail suppressed. One hard motivated directional light on the subject (a window or overhead strip shaft, a practical, fire, a doorway glow), with a thin rim light separating it from the background; the far side of faces falls into deep shadow. Only 10-15 percent of the frame is saturated, in one accent colour, on the subject; everything else is desaturated cool tones. Shadows are true black with faint detail inside them, never lifted or flat. Three depth planes: dark foreground shapes, the subject in the midground, a hazy background with light shafts. Cinematic lens, fine film grain. Never evenly lit, never a bright studio, never flat.";
// Shorter than the file's clip block and with its camera-move sentence left out: LTX draws words as on-screen text at
// CFG 1, and here the layout video already decides the camera.
export const FRAME_GATE_CLIP = "Hold the start frame's lighting and colour exactly: one directional light, deep black shadows, only the subject saturated. Haze, dust and light shafts drift; the subject moves a little, deliberately. No lighting change, no colour wash, no morphing.";
const gated = preset => !preset || preset.frameGate !== false;

// The look words are written for the whole location: a sentence about an object this camera does not show is left out,
// so nobody paints it anyway. "Desk" and "table" are the same thing, and a "table lamp" is a lamp.
const things = text => text.toLowerCase().replace(/\b(desk|table)[ -]lamp/g, "lamp").replace(/\bdesk/g, "table");
function lookWithout(sh, shown) {
  const word = p => things(p.label.trim()).split(/\s+/).pop().replace(/[^a-z0-9]/g, "");
  const gone = sh.props.filter(p => !shown.includes(p)).map(word).filter(w => w && !shown.some(p => word(p) === w));
  // A chair the scene does not place as an object is only the one somebody sits on, which the prompt states itself:
  // a look sentence naming one again gets a second chair painted.
  if (!sh.props.some(p => SEAT.test(p.label))) gone.push("chair", "stool", "sofa", "couch", "bench");
  return sh.look.trim().split(/(?<=[.!?])\s+/).filter(q => !gone.some(w => new RegExp("\\b" + w + "s?\\b").test(things(q)))).join(" ");
}

export function videoPrompt(P, sh, i, preset, ar) {
  if (ar) {                                                // only the objects the camera shows at some point of the clip
    const times = []; for (let t = 0; t <= sh.duration + 1e-6; t += 0.5) times.push(t);
    const props = sh.props.filter(p => times.some(t => propSeen(sh, p, t, ar) === "clear"));
    sh = {...sh, props, look: lookWithout(sh, props)};
  }
  const backs = ar ? seenFromBehind(sh, ar, 0, sh.duration).map(c => `${c.name} is seen from behind, back to the camera, the face never turns to the lens.`).join(" ") : "";
  const base = formatPrompt(P, sh, i, "ltx")
    .replace(/(\S+(?: \S+)?) says "[^"]*"/g, "$1 talks")
    .replace(/ ?The shot lasts [\d.]+ seconds\./, "");
  return `${base}${backs ? " " + backs : ""} The image is ${preset.style}. The camera and the people follow the layout exactly.${gated(preset) ? " " + FRAME_GATE_CLIP : ""}`.trim();
}

const SEAT = /chair|stool|seat|sofa|couch|bench/i;
// opt.paint: image 1 is the painter's frame, where each actor is one flat marker colour (paintColour, in cast order)
// and the objects have flat colours; opt.room: it also shows the room's walls (roomOf).
export function stillPrompt(P, sh, preset, withRef, ar, opt) {
  const paint = !!(opt && opt.paint), colour = c => paintColour(sh.chars.indexOf(c)).name;
  // Only the people the camera sees in the first frame are named: the painter adds anyone it is told about.
  const seen = ar ? inPicture(sh, 0, ar) : sh.chars, count = ["No", "One", "Two", "Three", "Four", "Five", "Six"][seen.length] || String(seen.length);
  const facing = new Map(seen.map(c => [c, ar ? facingCamera(sh, c, 0) : 1])), back = c => facing.get(c) < -0.7;
  const where = new Map(seen.map(c => [c, ar ? whereInPicture(sh, c, 0, ar) : "in the picture"]));
  // Described in full only when the face can show: a back view or a figure cut off by the frame edge gets no face words,
  // or the painter puts that face on somebody else.
  const cut = c => !where.get(c), faceless = c => back(c) || cut(c);
  const cast = seen.filter(c => !faceless(c)).map(c => `${c.name}${c.desc && c.desc.trim() ? ", " + c.desc.trim() : ", an ordinary person"}`).join("; ");
  // The same holds for objects: a door named in the prompt is painted even when it is behind the camera, and a lamp
  // hidden behind somebody's head is painted whole beside them.
  const seenAs = new Map(sh.props.map(p => [p, ar ? propSeen(sh, p, 0, ar) : "clear"])), ofKind = k => sh.props.filter(p => seenAs.get(p) === k);
  const shown = ofKind("clear"), sliver = ofKind("sliver"), hidden = ofKind("none"), the = l => l.map(p => "the " + p.label.toLowerCase()).join(" and "), no = l => l.map(p => p.label.toLowerCase()).join(" and no ");
  const props = shown.map(p => p.label.toLowerCase()).join(", "), look = lookWithout(sh, shown);
  const people = paint ? `The coloured figures in image 1 are real people, painted with natural skin and their own clothes, no ${seen.map(colour).join(" or ")} left on them` : "The figures in image 1 are real people";
  return [
    `Turn image 1 into ${preset.style}.`,
    withRef ? "Image 2 is another camera angle of the same moment: use exactly the same room, furniture, window, colours and the same people with the same faces, hair and clothes as image 2, seen from the camera of image 1. Image 2 only shows how things look: where every person and object is comes from image 1 alone." : "",
    opt && opt.refLine ? opt.refLine : "",
    ar ? `The framing is ${/^[aeiou]/i.test(framing(sh, 0, ar).text) ? "an" : "a"} ${framing(sh, 0, ar).text.toLowerCase()}${sh.aim.mode === "char" ? ` on ${(sh.chars.find(c => c.id === sh.aim.charId) || {}).name || "the subject"}` : ""}: keep it that tight.` : "",
    cast ? `${people}: ${cast}.` : seen.length ? `${people}.` : "",
    // Which figure is who, and who has their back to the lens: without this the painter swaps people or leaves one as a mannequin.
    ...(ar ? seen.map(c => { const mark = paint ? `the ${colour(c)} figure, ` : "", f = facing.get(c), desc = c.desc && c.desc.trim();
      if (cut(c)) { const fb = figureBox(sh, c, 0, ar), side = fb && (fb[0] + fb[2]) / 2 < 0.5 ? "left" : "right";
        return `${c.name} is ${mark}cut off by the ${side} edge of the picture: only a part of the body shows there, never the face. ${c.name} appears nowhere else in the picture.`; }
      // A large back view was left as a coloured mannequin: say what the colour turns into.
      return back(c) ? (paint ? `${c.name} is ${mark}${where.get(c)}, seen from behind with the back to the camera. Paint all of the ${colour(c)} figure as the back of a real person, the back of the head with its hair, the shoulders and the back in clothes${desc ? ` (${desc})` : ""}: never the face, and no ${colour(c)} left. ${c.name} appears nowhere else in the picture.`
        : `${c.name} is ${mark}${where.get(c)}, seen from behind with the back to the camera: only the back of the head and the shoulders show, never the face${desc ? ` (${desc})` : ""}. ${c.name} appears nowhere else in the picture.`)
        : `${c.name} is ${mark}${where.get(c)}${f > 0.5 ? ", facing the camera" : ""}.`; }) : []),
    ar ? `${count} ${seen.length === 1 ? "person is" : "people are"} in the picture${seen.length ? ", one for each figure in image 1, and each person appears once only" : ""}: add nobody else.` : "",
    // The frame gate asks for dark foreground shapes; with nobody near the lens the painter fills that with a stranger.
    ar && ![...where.values()].some(w => w && w.includes("foreground")) ? "Nobody stands or sits in the foreground: the space nearest the camera is empty floor." : "",
    "The figures are plain mannequins: give each a natural human face, nothing sticking out of it.",
    props ? `The ${paint ? "plain coloured" : "grey"} blocks are these real objects, each painted as the real thing in real materials${paint ? ", close to its block's colour" : ""}, none left as a plain block and none added twice: ${props}.` : "",
    paint && opt.room ? "The flat walls and the flat ceiling of image 1 are the real walls and ceiling of the room, kept exactly where they are and in that colour: no extra doorway, window, opening or furniture is added along the walls, and no lamp or light fitting on the ceiling." : "",
    "Keep the camera angle, framing, perspective, every person's position, pose and size exactly as in image 1.",
    // "Anyone sitting sits on a real chair" seated a standing actor in a tight shot: say who sits and who stands.
    ...(sh.chars.some(c => c.keys.some(k => k.pose === "sit")) ? (() => { const sit = seen.filter(c => c.keys[0].pose === "sit"), up = seen.filter(c => !sit.includes(c)), names = l => l.map(c => c.name).join(" and ");
      return [sit.length ? `${names(sit)} ${sit.length > 1 ? "sit on real chairs" : `sits on a real chair${shown.some(p => SEAT.test(p.label)) ? "" : ", the only chair in the picture"}`}.` : "", up.length ? `${names(up)} ${up.length > 1 ? "stand" : "stands"} upright, not seated, and ${up.length > 1 ? "have" : "has"} no chair.` : ""]; })() : []),
    // The depth view's black background reads as distance (sky, sea). Without a look line, give the model a plain room to fill it with.
    look || "The setting is an ordinary indoor room: walls close behind the people, a ceiling, a floor.",
    hidden.length ? `From this camera ${the(hidden)} cannot be seen: no ${no(hidden)} is in this picture.` : "",
    sliver.length ? `From this camera ${the(sliver)} ${sliver.length > 1 ? "are" : "is"} almost out of sight: only the narrow edge already in image 1 shows, kept that small and in that place. No whole ${no(sliver).replaceAll(" and no ", " and no whole ")} is in this picture.` : "",
    // The gate's "dark foreground shapes" were painted as invented crates and strangers: keep the darkness, name what may be there.
    gated(preset) ? FRAME_GATE_IMAGE.replace("dark foreground shapes", "a dark foreground of bare floor or the edge of something already in image 1, with no added object and no added person") : "",
    "No text, no letters, no logos."
  ].filter(Boolean).join(" ");
}

// The figures a people counter should find in the picture at time t: [{name, box: [u0, v0, u1, v1]}].
export function expectedPeople(sh, t, ar) {
  // optional: the head is outside the frame. colour: the actor's marker in the painter's frame, which must not survive the painting.
  // An actor described as wearing that colour is not checked for it.
  return inPicture(sh, t, ar).map(c => { const m = paintColour(sh.chars.indexOf(c)), worn = new RegExp("\\b" + m.name + "\\b", "i").test(c.desc || "");
    return {name: c.name, box: figureBox(sh, c, t, ar), ...(worn ? {} : {colour: m.hex, colourName: m.name}), ...(whereInPicture(sh, c, t, ar) ? {} : {optional: true})}; }).filter(e => e.box);
}

export function seconds(sh, laptop) { return Math.min(sh.duration, laptop ? 10 : 8); }

// The second machine's layout-to-render size: 960 on the long side, the short side to the nearest 32 (960x544, 544x960).
export function laptopSize(P) {
  const ar = aspectOf(P), m32 = v => Math.max(256, 32 * Math.round(v / 32));
  return ar >= 1 ? [960, m32(960 / ar)] : [m32(960 * ar), 960];
}

// Camera A keeps the shot folder itself (older scenes), other cameras get cam-B, cam-C... inside it.
export function studioShotDir(sceneDir, id, cam) { const d = path.join(sceneDir, "media", id.replace(/[^\w-]/g, "_"), cam && cam !== "A" ? "cam-" + cam : ""); fs.mkdirSync(d, {recursive: true}); return d; }

export function mountStudio(FILE) {
  const DIR = path.dirname(FILE), MEDIA = path.join(DIR, "media");
  const jobs = [];                      // {id, kind, shot, state, note, started, ended, log}
  const running = {local: null, laptop: null}; let seq = 0;      // one job at a time per lane; the lanes run in parallel

  const json = (res, code, body) => { res.writeHead(code, {"content-type": "application/json", "cache-control": "no-store"}); res.end(JSON.stringify(body)); };
  const shotDir = (id, cam) => studioShotDir(DIR, id, cam);
  const layoutOf = dir => ["layout.mp4", "layout.webm"].map(f => path.join(dir, f)).find(f => fs.existsSync(f)) || null;
  const rel = abs => path.relative(DIR, abs).split(path.sep).join("/");
  const presetOf = P => (Object.hasOwn(PRESETS, P.channel) && PRESETS[P.channel]) || PRESETS.plain;

  function spec(job) {
    const missing = job.kind === "shot" && job.target === "laptop" ? "" : missingTools(job.kind); if (missing) throw new Error(missing);   // the second machine has its own finish scripts
    const P = loadScene(FILE), preset = presetOf(P), [W, H] = genSize(P);
    const base = {kind: job.kind, id: job.id, preset, aspect: P.aspect, title: P.title};
    if (job.kind === "shot") {
      const i = P.shots.findIndex(s => s.id === job.shot); if (i < 0) throw new Error("That shot is no longer in the scene.");
      const cam = job.camera || "A", sh = withCamera(P.shots[i], cam), dir = shotDir(sh.id, cam), layout = layoutOf(dir), laptop = job.target === "laptop";
      if (!layout) throw new Error(`No layout video for camera ${cam} yet.`);
      const n = fs.readdirSync(dir).filter(f => /^take-\d+\.mp4$/.test(f)).length + 1;
      // The second machine paints from the grey layout frame, so its prompt must not speak of marker colours (paint).
      // Every other camera paints its first frame with camera A's first frame as the reference, so the room and the
      // people match across angles. Camera A is generated first when a shot is queued.
      const masterStill = cam === "A" || !CAMERA_REF ? null : [...P.shots[i].takes].reverse().find(t => t.kind === "still" && t.camera === "A" && t.target.startsWith("qwen-edit") && !/^https:/.test(t.url));
      const ref = masterStill && fs.existsSync(path.join(DIR, masterStill.url)) ? path.join(DIR, masterStill.url) : null;
      const paintFile = path.join(dir, "layout-paint.png"), paint = !laptop && fs.existsSync(paintFile) && fs.statSync(paintFile).mtimeMs >= fs.statSync(layout).mtimeMs - 600e3 ? paintFile : null;
      const [w, h] = laptop ? laptopSize(P) : [W, H], tag = `${P.title}-${sh.id}-${cam}`.replace(/[^\w-]+/g, "_").slice(0, 60);
      return {...base, dir, layout, camera: cam, take: n, w, h, seconds: seconds(sh, laptop), seed: job.seed || 7 + 4 * (n - 1), ref, ...(job.first ? {first_frame: path.join(DIR, job.first)} : {}), target: laptop ? "laptop" : "local", job_tag: tag,
        paint,
        // What a people counter should find at the start, the middle and the end, and how often to repaint a first frame that fails.
        expect: Object.fromEntries([["first", 0], ["mid", seconds(sh, laptop) / 2], ["end", seconds(sh, laptop)]].map(([k, t]) => [k, expectedPeople(sh, t, aspectOf(P))])), first_tries: FIRST_TRIES,
        still_prompt: stillPrompt(P, sh, preset, !!ref, aspectOf(P), {paint: !!paint, room: !!paint && !!roomOf(P, P.shots[i])}), video_prompt: videoPrompt(P, sh, i, preset, aspectOf(P))};
    }
    if (job.kind === "voice") {
      const sh = P.shots.find(s => s.id === job.shot); if (!sh) throw new Error("That shot is no longer in the scene.");
      if (!sh.lines.length) throw new Error("This shot has no lines to speak.");
      return {...base, dir: shotDir(sh.id), voice: job.voice || preset.voice || "narrator", duration: sh.duration, lines: sh.lines};
    }
    if (job.kind === "cut") {
      const local = t => t && !/^https:/.test(t.url) ? path.join(DIR, t.url) : null;
      const shots = P.shots.map(sh => {
        const pick = (k, cam) => { const ok = t => t.kind === k && (cam === undefined || t.camera === cam); return sh.takes.find(t => ok(t) && t.pick) || [...sh.takes].reverse().find(ok); };
        // The edit: one segment per cut, each from that camera's picked clip (or its blocking layout until it has one).
        const segments = cutSegments(sh).map(g => ({...g, clip: local(pick("clip", g.camera)), layout: layoutOf(shotDir(sh.id, g.camera))}));
        // Every camera's source, for the multicam monitor video.
        const cams = cameraList(sh).map(c => ({camera: c.id, name: c.name, clip: local(pick("clip", c.id)), layout: layoutOf(shotDir(sh.id, c.id))}));
        return {id: sh.id, name: sh.name, duration: sh.duration, segments, cams, voice: local(pick("voice")), lines: sh.lines};
      });
      return {...base, dir: path.join(MEDIA, "cuts"), shots, out_w: aspectOf(P) >= 1 ? 1920 : 1080, out_h: aspectOf(P) >= 1 ? Math.round(1920 / aspectOf(P) / 2) * 2 : Math.round(1080 / aspectOf(P) / 2) * 2};
    }
    throw new Error("Unknown job kind.");
  }

  function attach(job, result) {
    updateScene(FILE, P => {
      const sh = P.shots.find(s => s.id === (job.kind === "cut" ? P.shots[0].id : job.shot)); if (!sh) return false;
      for (const t of result.takes || []) sh.takes.push({url: rel(t.path), note: t.note || "", target: t.target || "", kind: t.kind || "clip", pick: false, camera: job.camera || "A"});
      sh.takes = capTakes(sh.takes);                    // keeps the previs in use and picked clips
    });
  }

  const laneOf = j => j.kind === "shot" && j.target === "laptop" ? "laptop" : "local";
  // Cameras B-E wait for camera A of the same shot, wherever it runs, so they can use its first frame.
  const ready = j => j.kind !== "shot" || j.camera === "A" || !jobs.some(o => o.kind === "shot" && o.shot === j.shot && o.camera === "A" && /layout|queued|waiting|running/.test(o.state));
  function next() { for (const lane of ["local", "laptop"]) startIn(lane); }
  function startIn(lane) {
    if (running[lane]) return;
    const job = jobs.find(j => j.state === "queued" && laneOf(j) === lane && ready(j)); if (!job) return;
    let s, specFile, outFile, logFile;
    try {
      s = spec(job); fs.mkdirSync(s.dir, {recursive: true});
      specFile = path.join(s.dir, `job-${job.id}.json`); outFile = specFile.replace(/\.json$/, ".out.json"); logFile = specFile.replace(/\.json$/, ".log");
      // The scene folder may be shared, so a link planted under one of these names is replaced, never written through.
      // Job ids restart with the server: the older run's result and log go first.
      for (const f of [outFile, logFile]) fs.rmSync(f, {force: true});
      writeAtomic(specFile, JSON.stringify({...s, out: outFile}, null, 1));
    } catch (e) { job.state = "failed"; job.note = e.message; job.ended = Date.now(); return startIn(lane); }
    const gpu = lane === "local" && GPU_KINDS[job.kind], useLock = gpu && !!GPULOCK && fs.existsSync(GPULOCK);   // the laptop has its own lock in the worker
    const cmd = useLock
      ? [PY, [GPULOCK, "run", "--name", `rehearsal ${job.kind} ${job.label}`, "--session", "rehearsal-studio", "--mem", String(gpu.mem), "--est", String(gpu.est), ...(GPU_PRIO ? ["--prio", GPU_PRIO] : []), "--", PY, "-u", WORKER, specFile]]
      : [PY, ["-u", WORKER, specFile]];
    job.seedUsed = s.seed; running[lane] = job; job.state = useLock ? "waiting for GPU" : lane === "laptop" ? "waiting for the second machine" : "running"; job.started = Date.now();
    const p = spawn(cmd[0], cmd[1], {cwd: ROOT, stdio: ["ignore", "pipe", "pipe"]});
    const logf = fs.createWriteStream(logFile, {flags: "wx"});   // "wx": only a new file, so a link put back just now is refused
    logf.on("error", () => {});                                  // the log is for reading later; the job runs without it
    const onOut = d => { logf.write(d); const s = String(d); const m = s.match(/STEP (.+)/g); if (m) { job.state = "running"; if (!job.ran) job.ran = Date.now(); job.note = m[m.length - 1].slice(5).trim(); } job.log = (job.log + s).slice(-40000); };
    p.stdout.on("data", onOut); p.stderr.on("data", onOut);
    // A worker that could not start (no such python) fails its own job; it must not take the server down. "close" follows
    // this too, so the job fails there, frees its lane and the next one starts.
    let noStart = ""; p.on("error", e => { noStart = "The worker could not start: " + (e.code === "ENOENT" ? `Python 3 was not found at "${PY}". Install it, or set STUDIO_PYTHON to its path.` : `${e.message}.`); });
    p.on("close", code => {
      logf.end(); job.ended = Date.now(); running[lane] = null;
      let first = null, problems = [];
      try {
        let result = null; try { result = JSON.parse(fs.readFileSync(outFile, "utf8")); } catch (e) { /* the worker died before writing it */ }
        if (result && result.first) first = result.first;
        if (noStart) throw new Error(noStart);
        if (code !== 0) throw new Error(result && result.failed ? result.failed : `${errorLine(job.log)} The worker stopped with code ${code}.`.trim());
        if (!result) throw new Error("The worker finished without a result file.");
        problems = result.problems || [];
        attach(job, result); job.state = "done"; job.note = result.note || "Done.";
        job.clip = ((result.takes || []).find(t => (t.kind || "clip") === "clip") || {}).path;
      } catch (e) { job.state = "failed"; job.note = String(e.message || e).slice(0, 400); }
      if (job.kind === "shot") logEvent(FILE, {event: "generation", shot: job.shot, camera: job.camera, seed: job.seedUsed ?? null, firstTries: first ? first.tries : null, firstChecked: first ? !!first.checked : false, problems, seconds: Math.round((job.ended - (job.ran || job.started)) / 100) / 10, waitSeconds: Math.round(((job.ran || job.ended) - job.started) / 100) / 10, state: job.state, source: job.source, clip: job.clip ? rel(job.clip) : null});
      next();
    });
  }

  // Queues a job. a: {kind, shot, camera, target, seed, voice, source}; opts.hold keeps it in state "layout" until release().
  function enqueue(a, opts) {
    const P = loadScene(FILE), fail = (status, message) => Object.assign(new Error(message), {status});
    if (!["shot", "voice", "cut"].includes(a.kind)) throw fail(400, "kind must be shot, voice or cut.");
    const full = fileOverLimit(FILE); if (full) throw fail(400, full);      // the result could not be attached to the scene
    const i = P.shots.findIndex(s => s.id === a.shot);
    if (a.kind !== "cut" && i < 0) throw fail(404, "That shot is not in the scene file.");
    const cam = CAMERA_IDS.includes(a.camera) ? a.camera : "A", target = a.target === "laptop" ? "laptop" : "local";
    if (target === "laptop" && !LAPTOP) throw fail(400, "There is no second machine. Set STUDIO_LAPTOP to its ssh host to use it, or run on this machine.");
    if (jobs.some(j => j.kind === a.kind && j.shot === a.shot && j.camera === cam && /layout|queued|waiting|running/.test(j.state))) throw fail(409, "That job is already queued.");
    if (a.first) {                                          // an approved first frame: a picture inside the scene folder
      const abs = path.resolve(DIR, String(a.first));
      if (a.kind !== "shot" || target === "laptop") throw fail(400, "An approved first frame is for a shot on this machine's lane.");
      if (!abs.startsWith(DIR + path.sep) || !/\.(png|jpe?g)$/i.test(abs) || !fs.existsSync(abs)) throw fail(400, "first must be a png or jpg inside the scene folder.");
      a = {...a, first: path.relative(DIR, abs).split(path.sep).join("/")};
    }
    const job = {id: String(++seq), kind: a.kind, shot: a.shot || null, camera: cam, target, label: a.kind === "cut" ? P.title : `shot ${i + 1}${a.kind === "shot" ? " cam " + cam + (target === "laptop" ? " (second machine)" : "") : ""}`, seed: +a.seed || 0, first: a.first || "", voice: a.voice || "", source: String(a.source || "manual").slice(0, 40), state: opts && opts.hold ? "layout" : "queued", note: opts && opts.hold ? "Rendering the layout video in Blender." : "", log: ""};
    jobs.push(job); if (!(opts && opts.hold)) next();
    return job;
  }
  // A held job starts (ok) or fails with the reason, once its layout video is in place or could not be made.
  function release(job, ok, why) {
    if (job.state !== "layout") return;
    if (ok) { job.state = "queued"; job.note = ""; } else { job.state = "failed"; job.note = String(why || "The layout video could not be made.").slice(0, 400); job.ended = Date.now(); }
    next();
  }

  // Handles every /api/studio* and /media/* request.
  async function handle(req, res, url) {
    if (url.pathname === "/api/studio" && req.method === "GET") {
      return json(res, 200, {presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v.label])), gpuLock: !!GPULOCK && fs.existsSync(GPULOCK), secondMachine: !!LAPTOP, missing: missingTools("shot") || null,
        jobs: jobs.slice(-30).map(({id, kind, shot, camera, source, label, state, note, started, ended}) => ({id, kind, shot, camera, source, label, state, note, started, ended}))});
    }
    if (url.pathname === "/api/studio/layout" && req.method === "POST") {
      try {
        const id = url.searchParams.get("shot") || "", cam = url.searchParams.get("camera") || "A", P = loadScene(FILE), sh = P.shots.find(s => s.id === id);
        if (!sh) return json(res, 404, {error: "That shot is not in the scene file."});
        if (!cameraList(sh).some(c => c.id === cam)) return json(res, 404, {error: `Camera ${cam} is not on that shot.`});
        const type = req.headers["content-type"] || "", ext = type.includes("mp4") ? "mp4" : "webm", dir = shotDir(id, cam);
        const body = await readBody(req, MAX_BODY);              // all of it first: an upload that breaks off leaves the old layout alone
        if (!body.length) return json(res, 400, {error: "The layout video is empty."});
        writeAtomic(path.join(dir, "layout." + ext), body);
        fs.rmSync(path.join(dir, ext === "mp4" ? "layout.webm" : "layout.mp4"), {force: true});
        return json(res, 200, {ok: true});
      } catch (e) { return json(res, e.status || 400, {error: String(e.message || e)}); }
    }
    if (url.pathname === "/api/studio/jobs" && req.method === "POST") {
      try {
        const job = enqueue(JSON.parse(String(await readBody(req, 1e6)) || "{}"));
        return json(res, 200, {id: job.id});
      } catch (e) { return json(res, e.status || 400, {error: String(e.message || e)}); }
    }
    if (url.pathname.startsWith("/media/") && req.method === "GET") {
      return sendFile(req, res, MEDIA, relOf(url, "/media/"));
    }
    res.writeHead(404); res.end("Not found");
  }
  handle.enqueue = enqueue; handle.release = release;
  return handle;
}

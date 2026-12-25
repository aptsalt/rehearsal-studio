// The app: state, controls, live capture, undo, exports. All scene logic lives in ../core.
import {STAGE, LIMIT, TAPE, LENSES, POSES, PROP_KINDS, EASES, uid, clamp, r1, r2, aspectOf} from "../core/util.js";
import {emptyShot, emptyProject, exampleProject, sanitizeProject, LIMITS, limitText, overLimit} from "../core/project.js";
import {camAt, aimAt, charPos, charAt, held, setKey, keyNear, keysOf, sampler, simplify, retime, smoothKeys, cutFrom, clearMoves} from "../core/sampling.js";
import {makeView, applyFraming, frameSubject, otsCamera, SHOT_SIZES} from "../core/camera.js";
import {framing, cameraMove} from "../core/describe.js";
import {TARGETS, formatPrompt, scenePrompt, exportJSON, poseFrames, exportSize} from "../core/adapters.js";
import {checkScene} from "../core/continuity.js";
import {draftFromScript} from "../core/draft.js";
import {applyNote, setDuration, NOTE_EXAMPLES} from "../core/notes.js";
import {moveKey, insertBetween, retimeKey, removeKey, shiftPath, pathHandles, nearestSegment, segmentSpeed, setSegmentSpeed, moveSpan, setSpan, evenSpeed, setEase} from "../core/paths.js";
import {CAMERA_MOVES, applyMove} from "../core/moves.js";
import {exploreShot} from "../core/explore.js";
import {cameraList, withCamera, activeCameraAt, cutList, addCut, coverageSet, autoCuts, CAMERA_IDS, MAX_CAMERAS} from "../core/cameras.js";
import {drawCam, drawFloor} from "./render.js";
import {TUTORIAL} from "./tutorial.js";
import {createSaver} from "./saver.js";

const STORE = "rehearsal-studio-v1", UNSENT = STORE + "-unsent";   // UNSENT: this browser holds edits the scene file does not have
const $ = id => document.getElementById(id);
const say = m => { $("status").textContent = m; };

/* ---------- state ---------- */
let P = null;                                               // the scene
let UI = {shot: 0, sel: {type: "cam"}, t: 0, tab: "shot", cam: "A"};   // cam: which camera the camera view and tools act on
let playing = false, dirty = true, theme = {}, FV = {s: 1, W: 1, H: 1};
let cap = {on: false, touching: false, sel: null, x: 0, y: 0, t0: 0, t1: 0, lastT: 0};   // live capture of a performed move
let exporting = null, videoBlob = null, videoName = "";     // video export of the camera view
let dragging = false;
const undoStack = [], redoStack = [];
let lastSnap = ["", 0];
const link = {on: false, version: 0, synced: ""}; // live link to a scene.json served by scripts/serve.js
const studio = {on: false, timer: 0, jobs: []};               // local generation studio (serve.js --studio)

const base = () => P.shots[UI.shot];
// The current shot, seen through the camera being edited. Reads and writes of cam and aim go to that camera;
// everything else (actors, props, lines, takes) is the shared performance.
function shot() {
  const sh = base(); if (UI.cam === "A") return sh;
  const c = (sh.cameras || []).find(c => c.id === UI.cam); if (!c) { UI.cam = "A"; return sh; }
  return new Proxy(sh, {
    get: (t, k) => k === "cam" ? c.cam : k === "aim" ? c.aim : k === "perfCam" ? t.cam : t[k],
    set: (t, k, v) => { if (k === "cam") c.cam = v; else if (k === "aim") c.aim = v; else t[k] = v; return true; }
  });
}
const ar = () => aspectOf(P);
// Whether one more fits. A longer list would be cut on the next load, so say so instead of adding it.
const room = (list, kind) => list.length < LIMITS[kind] || (say(limitText(kind, base().name)), false);
const w2s = (x, y) => [FV.W / 2 + x * FV.s, FV.H / 2 + y * FV.s];
const s2w = (sx, sy) => [(sx - FV.W / 2) / FV.s, (sy - FV.H / 2) / FV.s];

let saveTimer = 0, issueTimer = 0;
function touch() {                                          // call after every change to the scene
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { localStorage.setItem(STORE, JSON.stringify(P)); } catch (e) {} }, 400);
  dirty = true; refreshExport();
  clearTimeout(issueTimer); issueTimer = setTimeout(buildIssues, 250);
  if (link.on) { try { localStorage.setItem(UNSENT, "1"); } catch (e) {} saver.soon(); }
}

function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const k in props || {}) { if (k === "style") e.style.cssText = props[k]; else if (k in e && k !== "list") e[k] = props[k]; else e.setAttribute(k, props[k]); }
  for (const c of kids) e.append(c);
  return e;
}

/* ---------- undo ---------- */
function snap(tag) {                                        // call before a change. A tag groups slider drags into one step.
  if (tag && tag === lastSnap[0] && Date.now() - lastSnap[1] < 1500) { lastSnap[1] = Date.now(); return; }
  lastSnap = [tag || "", Date.now()];
  undoStack.push(JSON.stringify(P)); if (undoStack.length > 60) undoStack.shift();
  redoStack.length = 0; histButtons();
}
function histButtons() { $("undo").disabled = !undoStack.length; $("redo").disabled = !redoStack.length; }
function loadProject(obj, keepView) {                        // swap in a whole scene, keeping the view where possible
  const t = UI.t, sel = UI.sel, was = playing, i = UI.shot;
  cap.touching = false; lastSnap = ["", 0]; P = sanitizeProject(obj); UI.shot = keepView ? i : 0; afterLoad();
  if (!keepView) return;
  const sh = shot(), gone = sel.type === "char" && !sh.chars.some(c => c.id === sel.id) || sel.type === "prop" && !sh.props.some(p => p.id === sel.id) || sel.type === "aim" && sh.aim.mode !== "point";
  select(gone ? {type: "cam"} : sel); seek(Math.min(t, sh.duration)); playing = was; $("play").textContent = was ? "Pause" : "Play";
}
function withTakes(p) {                                      // undo never drops a clip that was generated after the snapshot
  for (const s of p.shots) {
    const now = P.shots.find(x => x.id === s.id); if (!now) continue;
    s.takes.push(...now.takes.filter(k => k.kind !== "previs" && !s.takes.some(o => o.url === k.url)));
  }
  return p;
}
function undo() { if (!undoStack.length) return; redoStack.push(JSON.stringify(P)); loadProject(withTakes(JSON.parse(undoStack.pop())), true); touch(); histButtons(); say("Undone."); }
function redo() { if (!redoStack.length) return; undoStack.push(JSON.stringify(P)); loadProject(withTakes(JSON.parse(redoStack.pop())), true); touch(); histButtons(); say("Redone."); }

/* ---------- drawing ---------- */
function readTheme() { const cs = getComputedStyle(document.documentElement); for (const k of ["paper", "panel", "ink", "muted", "line", "tape", "floor"]) theme[k] = cs.getPropertyValue("--" + k).trim(); }
function fit(cv, ratio) {
  const w = cv.clientWidth, h = Math.round(w / ratio), dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); cv.style.height = h + "px"; }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); return [g, w, h];
}
function camOptions() { return {style: $("viewStyle").value, thirds: $("thirds").checked, slate: $("slate").checked, theme, index: UI.shot}; }
function redraw() {
  const sh = shot(), a = ar(), b = base(), live = activeCameraAt(b, UI.t);
  $("camWrap").style.width = a < 1 ? "min(100%, 300px)" : "100%";
  const view = $("watchEdit").checked ? withCamera(b, live) : sh;
  const [g, W, H] = fit($("cam"), a); drawCam(g, W, H, P, view, UI.t, camOptions());
  const others = cameraList(b).filter(c => c.id !== UI.cam).map(c => ({...c, live: c.id === live}));
  const ks = !cap.on && keysOf(sh, UI.sel), hs = ks && ks.length > 1 ? pathHandles(ks) : null;
  if (hs) for (const h of hs) h.active = h.kind === "key" && Math.abs(h.t - UI.t) < 0.026;
  const color = UI.sel.type === "char" ? (sh.chars.find(c => c.id === UI.sel.id) || {}).color : UI.sel.type === "cam" ? theme.tape : theme.muted;
  const [g2, W2, H2] = fit($("floor"), (STAGE.w + 3.4) / (STAGE.d + 3.4)); FV = drawFloor(g2, W2, H2, P, sh, UI.t, {theme, sel: UI.sel, others, camId: UI.cam, handles: hs, handleColor: color});
  for (const btn of $("camStrip").children) {
    const cv = btn.querySelector("canvas"); if (!cv) continue;
    const [g3, W3, H3] = fit(cv, a); drawCam(g3, W3, H3, P, withCamera(b, btn.dataset.cam), UI.t, {style: "stick", thirds: false, slate: false, theme, index: UI.shot});
    btn.classList.toggle("live", btn.dataset.cam === live && cameraList(b).length > 1);
  }
  handles = hs || [];
}
let handles = [];                                            // path handles drawn last frame, for hit testing
function hitTest(sx, sy) {
  const sh = shot(), R = Math.max(22, 0.45 * FV.s), near = (x, y) => { const q = w2s(x, y); return Math.hypot(q[0] - sx, q[1] - sy) < R; };
  if (!cap.on) {
    const reach = matchMedia("(pointer:coarse)").matches ? 22 : 16;    // a finger gets 44 px; the + keeps its size, since it sits on the path you can also drag
    const dist = h => { const q = w2s(h.x, h.y); return Math.hypot(q[0] - sx, q[1] - sy); };
    const pickNear = (kind, r) => handles.filter(h => h.kind === kind && dist(h) < r).sort((a, b) => dist(a) - dist(b))[0];
    const best = pickNear("key", reach) || pickNear("mid", 12);           // points win over the + between them
    if (best) return {type: "handle", h: best, on: UI.sel};
    for (const c of cameraList(base())) {
      if (c.id === UI.cam) continue;
      const p = camAt({cam: c.cam}, UI.t), q = w2s(p.x, p.y);
      if (Math.hypot(q[0] - sx, q[1] - sy) < reach) return {type: "camswitch", id: c.id};
    }
  }
  const aim = aimAt(sh, UI.t), cam = camAt(sh, UI.t);
  for (let i = sh.chars.length - 1; i >= 0; i--) { const p = charPos(sh.chars[i], UI.t); if (near(p.x, p.y)) return {type: "char", id: sh.chars[i].id}; }
  if (near(cam.x, cam.y)) return {type: "cam"};
  if (sh.aim.mode === "point" && near(aim.x, aim.y)) return {type: "aim"};
  const [wx, wy] = s2w(sx, sy);
  for (let i = sh.props.length - 1; i >= 0; i--) {
    const p = sh.props[i], c = Math.cos(-p.rot * Math.PI / 180), s = Math.sin(-p.rot * Math.PI / 180), dx = wx - p.x, dy = wy - p.y;
    if (Math.abs(dx * c - dy * s) < p.w / 2 + 0.15 && Math.abs(dx * s + dy * c) < p.d / 2 + 0.15) return {type: "prop", id: p.id};
  }
  const ks = !cap.on && keysOf(sh, UI.sel);
  if (ks && ks.length > 1 && nearestSegment(ks, wx, wy).d * FV.s < 10) return {type: "path", on: UI.sel};
  return null;
}

/* ---------- export text, readout, checks ---------- */
function refreshExport() {
  const sh = shot(), target = $("target").value || "generic", fps = TARGETS[target].fps || 24;
  $("out").value = UI.tab === "json" ? exportJSON(P) : UI.tab === "pose" ? JSON.stringify(poseFrames(P, sh, fps)) : UI.tab === "scene" ? scenePrompt(P, target) : formatPrompt(P, sh, UI.shot, target);
  $("readout").textContent = `${framing(sh, UI.t, ar()).text}. ${cameraMove(sh)}`;
  const total = P.shots.reduce((a, s) => a + s.duration, 0);
  $("runtime").textContent = `${P.shots.length} shot${P.shots.length > 1 ? "s" : ""} · ${total.toFixed(1)}s total`;
}
function buildIssues() {
  const box = $("issues"), list = checkScene(P, $("target").value); box.textContent = "";
  if (!list.length) { box.append(el("li", {className: "grow", textContent: "No continuity problems found."})); return; }
  for (const it of list.slice(0, 30)) {
    const go = el("button", {type: "button", textContent: "Shot " + (it.shot + 1)}); go.onclick = () => selectShot(it.shot);
    box.append(el("li", {className: "issue " + it.level}, go, el("span", {className: "grow", textContent: it.text})));
  }
}
function takeCard(k, sh) {
  const media = /\.(mp4|webm)$/i.test(k.url) ? el("video", {src: k.url, controls: true, preload: "metadata", playsInline: true, muted: k.kind !== "cut"})
    : /\.(png|jpe?g|webp)$/i.test(k.url) ? el("img", {src: k.url, alt: k.note || "Generated still", loading: "lazy"})
    : /\.(wav|mp3|m4a)$/i.test(k.url) ? el("audio", {src: k.url, controls: true, preload: "none"}) : null;
  const li = el("li", {className: k.pick ? "picked" : ""});
  if (media) li.append(media);
  // A previs is the Blender playblast of the take in use: one per shot, for reference only, so it has no camera tag and no button.
  const previs = k.kind === "previs";
  li.append(el("a", {href: k.url, textContent: previs ? "Previs of the take in use · " + (k.note || "").replace(/^Previs take /, "") : (k.kind === "voice" ? "" : `Camera ${k.camera} · `) + (k.note || k.url), rel: "noopener", target: "_blank", className: "meta"}));
  if (sh && (k.kind === "clip" || k.kind === "voice")) {
    const b = el("button", {type: "button", textContent: k.pick ? "Picked for the cut" : "Use this clip", disabled: k.pick});
    b.onclick = () => { snap(); for (const o of sh.takes) if (o.kind === k.kind && (k.kind === "voice" || o.camera === k.camera)) o.pick = o === k; touch(); buildTakes(); };
    li.append(b);
  }
  return li;
}
function buildTakes() {
  const sh = base(), box = $("takes"), own = sh.takes.filter(k => k.kind !== "cut"); box.textContent = ""; $("takesBox").hidden = !own.length;
  // Generated media is served only by the local studio (--studio); previs takes and web links always load.
  const servable = k => studio.on || /^https:/.test(k.url) || k.url.startsWith("media/takes/"), shown = own.filter(servable);
  for (const k of [...shown].reverse()) box.append(takeCard(k, sh));
  if (shown.length < own.length) box.append(el("li", {className: "hint", textContent: `${own.length - shown.length} generated clip${own.length - shown.length > 1 ? "s are" : " is"} attached. Generated clips show when the server runs with --studio.`}));
  const cuts = P.shots.flatMap(s => s.takes.filter(k => k.kind === "cut" && (studio.on || /^https:/.test(k.url)))), cb = $("cuts"); cb.textContent = ""; $("cutsBox").hidden = !cuts.length;
  for (const k of [...cuts].reverse()) cb.append(takeCard(k, null));
}

/* ---------- shots ---------- */
function buildShots() {
  const nav = $("shots"), list = el("div", {className: "shot-list"}), tools = el("div", {className: "shot-tools"}), scrolled = [nav.scrollLeft, nav.firstChild ? nav.firstChild.scrollLeft : 0];
  nav.replaceChildren(list, tools);
  P.shots.forEach((s, i) => {
    const b = el("button", {type: "button", className: "shot-chip"}, el("span", {className: "n", textContent: String(i + 1)}), el("span", {textContent: s.name}), el("span", {className: "d", textContent: s.duration + "s"}));
    if (s.coverageOf) b.append(el("span", {className: "cov", textContent: "coverage"}));
    b.setAttribute("aria-pressed", i === UI.shot); b.onclick = () => selectShot(i); list.append(b);
  });
  // Every "+" button in this row adds a shot, so each one checks the limit first.
  const add = (label, fn) => { const b = el("button", {type: "button", className: "ghost", textContent: label}); b.onclick = label.startsWith("+") ? () => { if (room(P.shots, "shots")) fn(); } : fn; tools.append(b); };
  add("+ Next shot, same positions", () => {                 // continuity: carry on from where this shot ends
    snap(); const s = base(), D = s.duration, n = JSON.parse(JSON.stringify(s));
    n.id = uid(); n.name = "Shot " + (P.shots.length + 1); n.script = ""; n.lines = []; n.takes = []; n.cuts = []; n.coverageOf = null;
    n.chars.forEach((c, j) => { const st = charAt(s, s.chars[j], D), hk = held(s.chars[j].keys, D); c.keys = [{t: 0, x: r2(st.x), y: r2(st.y), pose: hk.pose, look: hk.look}]; });
    for (const m of cameraList(n)) {                          // every camera holds where it ended
      const v = withCamera(s, m.id), c = camAt(v, D), a = aimAt(v, D); m.cam.keys = [{t: 0, x: r2(c.x), y: r2(c.y), h: r2(c.h), lens: Math.round(c.lens)}]; m.aim.keys = [{t: 0, x: r2(a.x), y: r2(a.y)}];
    }
    P.shots.splice(UI.shot + 1, 0, n); selectShot(UI.shot + 1); touch();
  });
  const cov = el("select", {id: "addCoverage", ariaLabel: "Add a coverage angle of this shot"}, el("option", {value: "", textContent: "+ Coverage angle"}), el("option", {value: "wide", textContent: "Wide master"}));
  const sh = shot();
  sh.chars.forEach(c => cov.append(el("option", {value: "close:" + c.id, textContent: "Close-up on " + c.name})));
  sh.chars.forEach(c => sh.chars.filter(o => o !== c).slice(0, 2).forEach(o => cov.append(el("option", {value: `ots:${c.id}:${o.id}`, textContent: `Over ${o.name}'s shoulder at ${c.name}`}))));
  cov.onchange = () => { if (!cov.value) return; if (room(P.shots, "shots")) addCoverage(cov.value); else buildShots(); };
  tools.append(cov);
  add("+ Blank shot", () => { snap(); P.shots.splice(UI.shot + 1, 0, emptyShot(P.shots.length + 1)); selectShot(UI.shot + 1); touch(); });
  if (P.shots.length > 1) add("Delete this shot", () => { snap(); P.shots.splice(UI.shot, 1); selectShot(Math.min(UI.shot, P.shots.length - 1)); touch(); });
  // Keep the row where it was, moved only as far as needed to show the shot being edited. The row scrolls on a phone, the list inside it on a wide screen.
  [nav, list].forEach((box, i) => {
    box.scrollLeft = scrolled[i]; const r = box.getBoundingClientRect(), c = list.children[UI.shot].getBoundingClientRect();
    if (c.left < r.left) box.scrollLeft -= r.left - c.left + 16; else if (c.right > r.right) box.scrollLeft += c.right - r.right + 16;
  });
}
// A coverage angle replays the same performance from a new camera, so one rehearsal gives several shots.
function addCoverage(kind) {
  snap();
  const s = shot(), D = s.duration, n = JSON.parse(JSON.stringify(s)), [what, aId, bId] = kind.split(":"), cam0 = camAt(s, D);
  n.id = uid(); n.coverageOf = s.coverageOf || s.id; n.takes = []; n.cameras = []; n.cuts = [];
  n.cam = {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: r2(cam0.x), y: r2(cam0.y), h: 1.5, lens: 50}]};
  const A = n.chars.find(c => c.id === aId), B = n.chars.find(c => c.id === bId);
  // Cameras are placed for where people end up, since that is usually where the scene plays.
  if (what === "wide" || !A) {
    const ends = n.chars.map(c => charPos(c, D)), cx = ends.length ? ends.reduce((a, p) => a + p.x, 0) / ends.length : 0, cy = ends.length ? ends.reduce((a, p) => a + p.y, 0) / ends.length : 0;
    n.cam.keys[0] = {t: 0, x: r2(cx), y: r2(clamp(cy + 5.2, -LIMIT.y, LIMIT.y)), h: 1.5, lens: 24};
    n.aim = {mode: "point", charId: null, h: 1.1, lift: 0, keys: [{t: 0, x: r2(cx), y: r2(cy)}]}; n.name = s.name + " · wide";
  } else if (what === "ots" && B) {
    const p = otsCamera(charPos(A, D), charPos(B, D), cam0);          // stay on the original camera's side of the line
    n.cam.keys[0] = {t: 0, x: p.x, y: p.y, h: 1.5, lens: 50};
    n.aim = {mode: "char", charId: A.id, h: 1.3, lift: 0.1, keys: [{t: 0, x: 0, y: 0}]}; n.name = `${s.name} · over ${B.name}`;
  } else {
    const f = frameSubject(n, D, "close", ar(), A.id);
    n.cam.keys[0] = {t: 0, ...f.cam}; n.aim = {mode: "char", charId: A.id, h: 1.3, lift: f.lift, keys: [{t: 0, x: 0, y: 0}]}; n.name = `${s.name} · close on ${A.name}`;
  }
  P.shots.splice(UI.shot + 1, 0, n); selectShot(UI.shot + 1); touch();
  say("Coverage angle added. It replays the same performance, so edit movement in one shot and re-add the angle if the blocking changes.");
}
function setCam(id) {
  UI.cam = cameraList(base()).some(c => c.id === id) ? id : "A"; UI.sel = {type: "cam"};
  buildCams(); buildCast(); buildTimeline(); buildInspector(); buildTakes(); refreshExport(); dirty = true;
  const c = cameraList(base()).find(c => c.id === UI.cam); say(`Editing camera ${UI.cam}: ${c.name}. The actors' performance is shared by every camera.`);
}
function buildCams() {
  const b = base(), list = cameraList(b), box = $("camStrip"); box.textContent = "";
  box.hidden = list.length < 2;
  for (const c of list) {
    const btn = el("button", {type: "button"}, el("canvas"), el("span", {className: "nm", textContent: `${c.id} · ${c.name}`}));
    btn.dataset.cam = c.id; btn.setAttribute("aria-pressed", c.id === UI.cam); btn.onclick = () => setCam(c.id); box.append(btn);
  }
  $("covSet").textContent = list.length > 1 ? "Rebuild coverage cameras" : "Add coverage cameras";
  $("camAdd").disabled = list.length >= MAX_CAMERAS;
  for (const id of ["cutHere", "autoCut"]) $(id).hidden = list.length < 2;
  $("watchEdit").parentElement.hidden = list.length < 2; $("multiMon").parentElement.hidden = list.length < 2;
}
function selectShot(i) {
  endTake(); UI.shot = clamp(i, 0, P.shots.length - 1); UI.t = 0; UI.sel = {type: "cam"}; playing = false; $("play").textContent = "Play";
  if (!cameraList(base()).some(c => c.id === UI.cam)) UI.cam = "A"; buildCams();
  const s = shot(); $("shotName").value = s.name; $("dur").value = s.duration; $("script").value = s.script; $("look").value = s.look;
  $("scrub").max = s.duration; $("scrub").value = 0; $("tc").textContent = `0.00 / ${s.duration.toFixed(2)}s`;
  buildShots(); buildCast(); buildTimeline(); buildInspector(); buildLines(); buildTakes(); refreshExport(); dirty = true;
}
function select(sel) { UI.sel = sel; buildCast(); buildTimeline(); buildInspector(); dirty = true; if (cap.on) hintCap(); }

/* ---------- cast chips, timeline, lines ---------- */
function buildCast() {
  const sh = shot(), box = $("cast"); box.textContent = "";
  const chip = (label, sel, mark) => { const b = el("button", {type: "button"}, mark, el("span", {textContent: label})); b.setAttribute("aria-pressed", UI.sel.type === sel.type && UI.sel.id === sel.id); b.onclick = () => select(sel); box.append(b); };
  chip("Camera", {type: "cam"}, el("span", {className: "dot", style: "--c:var(--tape);border-radius:2px"}));
  sh.chars.forEach(c => chip(c.name, {type: "char", id: c.id}, el("span", {className: "dot", style: "--c:" + c.color})));
  sh.props.forEach(p => chip(p.label, {type: "prop", id: p.id}, el("span", {className: "sq"})));
  const addA = el("button", {type: "button", className: "ghost", textContent: "+ Actor"});
  addA.onclick = () => { if (!room(sh.chars, "chars")) return; snap(); const c = {id: uid(), name: "Actor " + (sh.chars.length + 1), color: TAPE[sh.chars.length % TAPE.length], desc: "", keys: [{t: 0, x: r1(-1 + sh.chars.length * 0.9), y: 1, pose: "stand", look: "cam"}]}; sh.chars.push(c); touch(); select({type: "char", id: c.id}); buildLines(); buildShots(); };
  box.append(addA);
  const sel = el("select", {id: "addProp", ariaLabel: "Add a prop"}, el("option", {value: "", textContent: "+ Prop"}), ...Object.keys(PROP_KINDS).map(k => el("option", {textContent: k})));
  sel.onchange = () => { const k = sel.value; if (!k) return; if (!room(sh.props, "props")) { sel.value = ""; return; } snap(); const [w, d, h] = PROP_KINDS[k], p = {id: uid(), label: k, x: 0, y: -1.5, w, d, h, rot: 0}; sh.props.push(p); touch(); select({type: "prop", id: p.id}); };
  box.append(sel);
}
function buildTimeline() {
  const sh = shot(), box = $("tl"); box.textContent = "";
  const row = (label, keys, color, sel) => {
    const on = UI.sel.type === sel.type && UI.sel.id === sel.id;
    const name = el("button", {type: "button", className: "tl-name", textContent: label}); name.setAttribute("aria-pressed", on); name.onclick = () => select(sel);
    const track = el("div", {className: "tl-track"});
    keys.forEach((k, i) => {
      const b = el("button", {type: "button", className: "tl-key" + (on && Math.abs(k.t - UI.t) < 0.026 ? " on" : ""), title: k.t.toFixed(2) + "s", ariaLabel: `${label} key at ${k.t.toFixed(2)} seconds`});
      b.style.left = (k.t / sh.duration * 100) + "%"; b.style.setProperty("--k", color);
      dragOnTrack(b, track, sh, () => { seek(k.t); select(sel); }, i > 0 && (t => { if (retimeKey(keys, keys.indexOf(k), t, sh.duration)) { b.style.left = (k.t / sh.duration * 100) + "%"; seek(k.t); } }));
      track.append(b);
    });
    box.append(el("div", {className: "tl-row"}, name, track));
  };
  row("Camera", sh.cam.keys, "var(--tape)", {type: "cam"});
  if (sh.aim.mode === "point") row("Aim point", sh.aim.keys, "var(--muted)", {type: "aim"});
  sh.chars.forEach(c => row(c.name, c.keys, c.color, {type: "char", id: c.id}));
  if (cameraList(base()).length > 1) {
    const track = el("div", {className: "tl-track"}), b0 = base();
    for (const c of cutList(b0)) {
      const b = el("button", {type: "button", className: "tl-key cut", title: `Cut to ${c.camera} at ${c.t.toFixed(2)}s`, ariaLabel: `Cut to camera ${c.camera} at ${c.t.toFixed(2)} seconds`}, el("span", {className: "lt", textContent: c.camera}));
      b.style.left = (c.t / b0.duration * 100) + "%";
      dragOnTrack(b, track, b0, () => seek(c.t), t => { c.t = Math.round(clamp(t, 0, b0.duration) * 20) / 20; b.style.left = (c.t / b0.duration * 100) + "%"; seek(c.t); });
      b.ondblclick = () => { snap(); b0.cuts.splice(b0.cuts.indexOf(c), 1); touch(); buildTimeline(); say("Cut removed."); };
      track.append(b);
    }
    box.append(el("div", {className: "tl-row"}, el("span", {className: "tl-name", textContent: "Cuts"}), track));
  }
  if (sh.lines.length) {
    const track = el("div", {className: "tl-track"});
    sh.lines.forEach(l => { const b = el("button", {type: "button", className: "tl-key said", title: `${l.who}: ${l.text}`, ariaLabel: `Line at ${l.t.toFixed(1)} seconds`}); b.style.left = (l.t / sh.duration * 100) + "%"; b.style.setProperty("--k", "var(--muted)"); b.onclick = () => seek(l.t); track.append(b); });
    box.append(el("div", {className: "tl-row"}, el("span", {className: "tl-name", textContent: "Lines"}), track));
  }
  box.append(el("div", {id: "tlHead"})); placeHead();
}
// Tap to act, drag sideways to move in time (when onMove is given). One undo step per drag.
function dragOnTrack(b, track, sh, onTap, onMove) {
  b.onpointerdown = e => {
    const x0 = e.clientX; let moved = false;
    try { b.setPointerCapture(e.pointerId); } catch (err) {}
    b.onpointermove = ev => {
      if (!onMove || (!moved && Math.abs(ev.clientX - x0) < 6)) return;
      if (!moved) { snap(); moved = true; stopPlay(); }
      const r = track.getBoundingClientRect(); onMove(clamp((ev.clientX - r.left) / r.width, 0, 1) * sh.duration);
    };
    b.onpointerup = b.onpointercancel = ev => { b.onpointermove = null; if (moved) { touch(); buildTimeline(); syncInspector(); } else if (ev.type === "pointerup") onTap(); };   // a cancel is the page scrolling, not a tap
    e.preventDefault();
  };
}
function placeHead() { const h = $("tlHead"), tr = document.querySelector(".tl-track"); if (!h || !tr) return; h.style.left = (tr.offsetLeft + tr.offsetWidth * UI.t / shot().duration) + "px"; }
function buildLines() {
  const sh = shot(), box = $("lines"), who = $("lineWho"), keep = who.value; box.textContent = ""; who.textContent = "";
  sh.chars.forEach(c => who.append(el("option", {textContent: c.name}))); who.append(el("option", {value: "Voice", textContent: "Voice (off-screen)"}));
  if ([...who.options].some(o => o.value === keep)) who.value = keep;
  if (!sh.lines.length) box.append(el("li", {className: "hint", style: "margin:0", textContent: "No lines yet. Move to the moment someone speaks and add the line."}));
  sh.lines.forEach(l => {
    const go = el("button", {type: "button", textContent: l.t.toFixed(1) + "s", ariaLabel: `Go to ${l.t.toFixed(1)} seconds`}); go.onclick = () => seek(l.t);
    const rm = el("button", {type: "button", className: "danger", textContent: "Remove"}); rm.onclick = () => { snap(); sh.lines.splice(sh.lines.indexOf(l), 1); touch(); buildLines(); buildTimeline(); };
    box.append(el("li", {}, go, el("span", {className: "grow", textContent: `${l.who.toUpperCase()}: ${l.text}`}), rm));
  });
}

/* ---------- inspector ---------- */
function buildInspector() {
  const sh = shot(), s = UI.sel, box = $("insp"); box.textContent = "";
  const field = (label, control, wide) => { box.append(el("label", {className: wide ? "wide" : ""}, el("span", {textContent: label}), control)); return control; };
  const group = (caption, ...kids) => { const d = el("div", {className: "row wide chips"}, el("span", {className: "cap", textContent: caption}), ...kids); box.append(d); return d; };
  const btn = (text, fn, cls, id) => { const b = el("button", {type: "button", textContent: text, className: cls || ""}); if (id) b.id = id; b.onclick = fn; return b; };
  const keyTools = sel => {
    const done = () => { touch(); buildTimeline(); syncInspector(); };
    group("Keys at this moment",
      btn("Hold here: add key", () => { snap(); setKey(keysOf(sh, sel), UI.t, {}, sampler(sh, sel)); done(); }, "", "keyAdd"),
      btn("Remove this key", () => { const ks = keysOf(sh, sel), k = keyNear(ks, UI.t); if (k && k.t > 0) { snap(); ks.splice(ks.indexOf(k), 1); done(); } }, "danger", "keyDel"));
    group("Captured movement",
      btn("Slower", () => { snap(); retime(keysOf(sh, sel), 1.25, sh.duration); done(); say("Movement slowed by 25%."); }, "", "mvSlow"),
      btn("Faster", () => { snap(); retime(keysOf(sh, sel), 0.8, sh.duration); done(); say("Movement sped up by 20%."); }, "", "mvFast"),
      btn("Smooth path", () => { const ks = keysOf(sh, sel); if (ks.length < 3) return; snap(); smoothKeys(ks); done(); say("Path smoothed."); }, "", "mvSmooth"),
      btn("Cut after this moment", () => { snap(); cutFrom(sh, sel, UI.t); done(); say(`Movement after ${UI.t.toFixed(1)}s removed.`); }, "", "mvCut"),
      btn("Clear all movement", () => { const ks = keysOf(sh, sel); if (ks.length < 2) return; snap(); clearMoves(ks); done(); say("Movement cleared."); }, "danger", "mvClear"));
    speedTools(sel, done);
  };
  // Speed: when the whole move starts and ends, steady speed, and the speed and feel of the segment into the next point.
  const speedTools = (sel, done) => {
    const ks = keysOf(sh, sel); if (!ks || ks.length < 2) return;
    const sp = moveSpan(ks), num = (id, v) => el("input", {type: "number", id, min: 0, max: sh.duration, step: 0.1, value: r1(v), style: "width:70px"});
    const a = num("spanFrom", sp.t0), b = num("spanTo", sp.t1);
    group("Speed: the whole move", el("span", {textContent: "runs from"}), a, el("span", {textContent: "to"}), b, el("span", {textContent: "s"}),
      btn("Set timing", () => { snap(); if (setSpan(ks, +a.value, +b.value, sh.duration)) { done(); say(`Move now runs ${(+a.value).toFixed(1)} to ${(+b.value).toFixed(1)} s.`); } else { undoStack.pop(); histButtons(); say("That is too short for all the points. Give it more time."); } }, "", "spanSet"),
      btn("Steady speed", () => { snap(); if (evenSpeed(ks)) { done(); say("The move now runs at one steady speed."); } else { undoStack.pop(); histButtons(); say("Needs at least three points to even out."); } }, "", "spanEven"));
    // the segment that ends at the next point after now (or the last one)
    let i = ks.findIndex(k => k.t > UI.t + 0.026); if (i < 1) i = ks.length - 1;
    const v = segmentSpeed(ks, i), label = i === ks.length - 1 ? "E" : String(i);
    const feel = el("select", {id: "segEase", ariaLabel: "How it gets there"}, el("option", {value: "auto", textContent: "Default feel"}), ...Object.entries(EASES).map(([k, t]) => el("option", {value: k, textContent: t})));
    feel.value = ks[i].e || "auto";
    feel.onchange = () => { snap(); setEase(ks, i, feel.value); done(); };
    const change = f => () => { snap(); if (setSegmentSpeed(ks, i, Math.max(0.05, segmentSpeed(ks, i) * f), sh.duration)) { done(); buildInspector(); } else { undoStack.pop(); histButtons(); say(f > 1 ? "Already at the fastest the points allow." : "Slower would run past the end of the shot. Make the shot longer first."); } };
    group(`Speed into point ${label}`, el("span", {id: "segSpeed", textContent: v ? `${v.toFixed(2)} m/s${sel.type === "char" ? v > 2.2 ? " (running)" : v > 0.4 ? " (walking)" : " (drifting)" : ""}` : "not moving"}),
      btn("Slower", change(0.8), "", "segSlow"), btn("Faster", change(1.25), "", "segFast"), feel);
  };

  if (s.type === "cam" || s.type === "aim") {
    $("inspTitle").textContent = "Camera " + UI.cam;
    const cur = UI.cam === "A" ? null : base().cameras.find(c => c.id === UI.cam);
    const cn = field("Camera name", el("input", {type: "text", id: "camName", maxLength: 40, value: cur ? cur.name : base().camName || "Master"}));
    cn.oninput = () => { if (cur) cur.name = cn.value || "Camera " + UI.cam; else base().camName = cn.value; touch(); buildCams(); };
    if (cur) box.append(el("div", {className: "row wide"}, btn("Remove this camera", () => {
      snap(); const b = base(); b.cameras.splice(b.cameras.indexOf(cur), 1); b.cuts = b.cuts.filter(c => c.camera !== cur.id); touch(); setCam("A");
    }, "danger")));
    const on = el("select", {id: "frameOn", ariaLabel: "Frame which actor"}, el("option", {value: "", textContent: "whoever it is on"}), ...sh.chars.map(c => el("option", {value: c.id, textContent: c.name})));
    group("Frame as", ...Object.entries(SHOT_SIZES).map(([k, label]) => btn(label, () => {
      snap(); const f = applyFraming(sh, UI.t, k, ar(), on.value || null);
      if (f) { touch(); buildTimeline(); buildInspector(); say(`${label} on ${f.name} at ${UI.t.toFixed(1)}s.`); } else say("Add an actor first.");
    })), on);
    const h = field("Camera height", el("input", {type: "range", id: "camH", min: 0.2, max: 5, step: 0.05}));
    h.oninput = () => { snap("camH"); if (setKey(sh.cam.keys, UI.t, {h: +h.value}, sampler(sh, {type: "cam"}))) buildTimeline(); touch(); syncInspector(); };
    const lens = field("Lens", el("select", {id: "camLens"}, ...LENSES.map(v => el("option", {value: v, textContent: v + "mm" + (v <= 18 ? " very wide" : v <= 28 ? " wide" : v <= 50 ? " normal" : " long")}))));
    lens.onchange = () => { snap(); if (setKey(sh.cam.keys, UI.t, {lens: +lens.value}, sampler(sh, {type: "cam"}))) buildTimeline(); touch(); };
    const aim = field("Camera looks at", el("select", {id: "aimMode"}, el("option", {value: "", textContent: "The aim point (drag the crosshair)"}), ...sh.chars.map(c => el("option", {value: c.id, textContent: "Follow " + c.name}))));
    aim.onchange = () => {
      snap();
      if (aim.value) { sh.aim.mode = "char"; sh.aim.charId = aim.value; sh.aim.lift = 0; if (UI.sel.type === "aim") UI.sel = {type: "cam"}; }
      else { const a = aimAt(sh, UI.t); sh.aim.mode = "point"; sh.aim.keys = [{t: 0, x: r2(a.x), y: r2(a.y)}]; sh.aim.h = r1(a.h); }
      touch(); buildTimeline(); buildInspector();
    };
    if (sh.aim.mode === "point") { const ah = field("Aim height", el("input", {type: "range", id: "aimH", min: 0, max: 2.5, step: 0.05})); ah.oninput = () => { snap("aimH"); sh.aim.h = +ah.value; touch(); syncInspector(); }; }
    else { const al = field("Aim higher or lower on them", el("input", {type: "range", id: "aimLift", min: -1.2, max: 0.6, step: 0.05})); al.oninput = () => { snap("aimLift"); sh.aim.lift = +al.value; touch(); }; }
    const roll = field("Dutch tilt", el("input", {type: "range", id: "camRoll", min: -30, max: 30, step: 1})); roll.oninput = () => { snap("roll"); sh.cam.roll = +roll.value; touch(); syncInspector(); };
    const shake = field("Handheld shake", el("input", {type: "range", id: "camShake", min: 0, max: 1, step: 0.05})); shake.oninput = () => { snap("shake"); sh.cam.shake = +shake.value; touch(); };
    const ez = el("input", {type: "checkbox", id: "camEase"}); ez.onchange = () => { snap(); sh.cam.ease = ez.checked; touch(); };
    box.append(el("label", {style: "flex-direction:row;align-items:center;gap:6px"}, ez, el("span", {textContent: "Ease in and out"})));
    box.append(el("p", {className: "hint wide", id: "camNote", style: "margin:0"}));
    const groups = [...new Set(CAMERA_MOVES.map(m => m.group))];
    const mvSel = el("select", {id: "moveKind", ariaLabel: "Camera move"}, ...groups.map(g => el("optgroup", {label: g}, ...CAMERA_MOVES.filter(m => m.group === g).map(m => el("option", {value: m.id, textContent: m.label})))));
    mvSel.value = UI.move || "push_in";
    const t0 = el("input", {type: "number", id: "moveFrom", min: 0, max: sh.duration, step: 0.1, value: r1(UI.t >= sh.duration - 0.1 ? 0 : UI.t), style: "width:64px"});
    const t1 = el("input", {type: "number", id: "moveTo", min: 0, max: sh.duration, step: 0.1, value: sh.duration, style: "width:64px"});
    const amt = el("input", {type: "range", id: "moveAmount", min: 0, max: 1, step: 0.05, value: (CAMERA_MOVES.find(m => m.id === mvSel.value) || {}).amount ?? 0.5, style: "width:110px"});
    const who = el("select", {id: "moveActor", ariaLabel: "Actor to follow"}, ...sh.chars.map(c => el("option", {value: c.id, textContent: c.name})));
    const hint = el("p", {className: "hint wide", id: "moveHint", style: "margin:0"});
    const sync = () => { const m = CAMERA_MOVES.find(m => m.id === mvSel.value); hint.textContent = m.hint + " Amount sets how far, how much or how fast."; who.hidden = !m.needsActor; UI.move = m.id; };
    mvSel.onchange = () => { amt.value = (CAMERA_MOVES.find(m => m.id === mvSel.value) || {}).amount ?? 0.5; sync(); };
    group("Famous camera moves", mvSel, el("span", {textContent: "from"}), t0, el("span", {textContent: "to"}), t1, el("span", {textContent: "s"}), el("span", {textContent: "amount"}), amt, who,
      btn("Apply move", () => {
        snap();
        try { const said = applyMove(sh, mvSel.value, {t0: +t0.value, t1: +t1.value, amount: +amt.value, actorId: who.value}); touch(); buildTimeline(); buildInspector(); seek(+t0.value); playing = true; $("play").textContent = "Pause"; say(said + " Playing it now. Undo to try another."); }
        catch (e) { undoStack.pop(); histButtons(); say(e.message); }
      }, "", "moveApply"));
    box.append(hint); sync();
    // Explore: try several setups for this shot, ranked with reasons. Nothing changes until a pick.
    group("Let the director try options", btn("Explore camera options", () => { UI.explore = {shot: base().id, cam: UI.cam, list: exploreShot(P, UI.shot, ar(), shot()).slice(0, 6)}; buildInspector(); $("exploreBox").scrollIntoView({block: "nearest"}); }, "", "exploreGo"));
    const ex = UI.explore && UI.explore.shot === base().id && UI.explore.cam === UI.cam ? UI.explore.list : null;
    const exBox = el("div", {id: "exploreBox", className: "wide explore"}); box.append(exBox);
    if (ex) {
      exBox.append(el("p", {className: "hint", style: "margin:0 0 6px", textContent: "Ranked by what this shot needs: who speaks, whether the lead is seen and not blocked, headroom, the 180° line and variety against the shots around it. Your pick wins."}));
      ex.forEach((c, k) => {
        const cv = el("canvas"), card = el("div", {className: "opt" + (k === 0 ? " best" : "")}, cv,
          el("div", {className: "opt-h", textContent: `#${k + 1} · ${c.score} · ${c.label}`}), el("div", {className: "opt-f", textContent: c.framing + ". " + c.why + "."}),
          el("ul", {}, ...c.plus.slice(0, 3).map(t => el("li", {className: "plus", textContent: t})), ...c.minus.slice(0, 3).map(t => el("li", {className: "minus", textContent: t}))));
        const use = btn(`Use for camera ${UI.cam}`, () => { snap(); const sh2 = shot(); sh2.cam = JSON.parse(JSON.stringify(c.cam)); sh2.aim = JSON.parse(JSON.stringify(c.aim)); touch(); UI.explore = null; buildTimeline(); buildInspector(); seek(0); playing = true; $("play").textContent = "Pause"; say(`Camera ${UI.cam}: ${c.label}. Undo brings the old one back.`); });
        const add = btn("Add as new camera", () => {
          const b = base(), used = cameraList(b).map(x => x.id), id = CAMERA_IDS.find(x => !used.includes(x)); if (!id) return say("Five cameras already. Remove one first.");
          snap(); b.cameras.push({id, name: c.label.slice(0, 40), cam: JSON.parse(JSON.stringify(c.cam)), aim: JSON.parse(JSON.stringify(c.aim))}); b.cameras.sort((p, q) => p.id.localeCompare(q.id)); touch(); buildCams(); buildTimeline(); say(`Added camera ${id}: ${c.label}.`);
        }, "ghost");
        card.append(el("div", {className: "row"}, use, add)); exBox.append(card);
        requestAnimationFrame(() => { const [g, W, H] = fit(cv, ar()); drawCam(g, W, H, P, {...base(), cam: c.cam, aim: c.aim, perfCam: base().cam}, base().duration / 2, {style: "stick", thirds: false, slate: false, theme, index: UI.shot}); });
      });
    }
    keyTools(s);
  } else if (s.type === "char") {
    const c = sh.chars.find(c => c.id === s.id); if (!c) return select({type: "cam"});
    $("inspTitle").textContent = "Actor";
    const poses = group("Pose from this moment", ...Object.entries(POSES).map(([k, v]) => { const b = btn(v.label, () => { snap(); if (setKey(c.keys, UI.t, {pose: k}, sampler(sh, s))) buildTimeline(); touch(); syncInspector(); }); b.dataset.pose = k; return b; }));
    poses.id = "poseChips";
    const nm = field("Name", el("input", {type: "text", id: "chName", maxLength: 30, value: c.name}));
    nm.oninput = () => { c.name = nm.value || "Actor"; touch(); buildCast(); buildTimeline(); buildLines(); };
    const look = field("Faces", el("select", {id: "chLook"}, el("option", {value: "travel", textContent: "The way they walk"}), el("option", {value: "cam", textContent: "The camera"}), ...sh.chars.filter(o => o.id !== c.id).map(o => el("option", {value: o.id, textContent: o.name}))));
    look.onchange = () => { snap(); if (setKey(c.keys, UI.t, {look: look.value}, sampler(sh, s))) buildTimeline(); touch(); };
    const desc = field("Looks like, for prompts", el("input", {type: "text", id: "chDesc", maxLength: 300, value: c.desc, placeholder: "woman in her 30s, grey coat, short black hair"}), true);
    desc.oninput = () => { c.desc = desc.value; touch(); };
    const sw = el("div", {className: "row"});
    TAPE.forEach(col => { const b = el("button", {type: "button", className: "sw", ariaLabel: "Tape colour " + col}); b.style.setProperty("--c", col); b.setAttribute("aria-pressed", c.color === col); b.onclick = () => { c.color = col; touch(); buildCast(); buildTimeline(); buildInspector(); }; sw.append(b); });
    box.append(el("label", {}, el("span", {textContent: "Tape colour"}), sw));
    keyTools(s);
    box.append(el("div", {className: "row wide"}, btn("Remove actor", () => { snap();
      for (const m of cameraList(base())) if (m.aim.charId === c.id) {     // cameras that followed them keep looking at that spot
        if (m.aim.mode === "char") { const a = aimAt(withCamera(base(), m.id), UI.t); m.aim.keys = [{t: 0, x: r2(a.x), y: r2(a.y)}]; m.aim.h = r2(a.h); }
        m.aim.mode = "point"; m.aim.charId = null;
      }
      sh.chars.splice(sh.chars.indexOf(c), 1); touch(); select({type: "cam"}); buildLines(); buildShots(); }, "danger")));
  } else if (s.type === "prop") {
    const p = sh.props.find(p => p.id === s.id); if (!p) return select({type: "cam"});
    $("inspTitle").textContent = "Prop";
    const nm = field("Label", el("input", {type: "text", id: "prLabel", maxLength: 30, value: p.label})); nm.oninput = () => { p.label = nm.value || "Prop"; touch(); buildCast(); };
    for (const [k, label, min, max] of [["w", "Width", 0.1, 8], ["d", "Depth", 0.05, 8], ["h", "Height", 0.05, 4], ["rot", "Turn", 0, 180]]) {
      const unit = k === "rot" ? "°" : " m", sp = el("span", {textContent: `${label}: ${p[k]}${unit}`}), inp = el("input", {type: "range", id: "pr_" + k, min, max, step: k === "rot" ? 5 : 0.05, value: p[k]});
      inp.oninput = () => { snap("pr" + k); p[k] = +inp.value; sp.textContent = `${label}: ${p[k]}${unit}`; touch(); };
      box.append(el("label", {}, sp, inp));
    }
    box.append(el("div", {className: "row wide"}, btn("Remove prop", () => { snap(); sh.props.splice(sh.props.indexOf(p), 1); touch(); select({type: "cam"}); }, "danger")));
  }
  syncInspector();
}
function syncInspector() {
  const sh = shot(), s = UI.sel, set = (id, v) => { const e = $(id); if (e && e !== document.activeElement) e.value = v; };
  if (s.type === "cam" || s.type === "aim") {
    const c = camAt(sh, UI.t); set("camH", c.h); set("camLens", LENSES.reduce((a, b) => Math.abs(b - c.lens) < Math.abs(a - c.lens) ? b : a));
    set("aimMode", sh.aim.mode === "char" ? sh.aim.charId : ""); set("aimH", sh.aim.h); set("aimLift", sh.aim.lift || 0); set("camRoll", sh.cam.roll || 0); set("camShake", sh.cam.shake || 0);
    if ($("camEase")) $("camEase").checked = sh.cam.ease;
    if ($("camNote")) $("camNote").textContent = `Height ${c.h.toFixed(2)} m, about ${Math.round(c.lens)}mm, ${r1(makeView(sh, UI.t, ar(), 1).dist)} m from what it looks at.`;
  } else if (s.type === "char") {
    const c = sh.chars.find(c => c.id === s.id);
    if (c) { const hk = held(c.keys, UI.t); set("chLook", hk.look); document.querySelectorAll("#poseChips button").forEach(b => b.setAttribute("aria-pressed", b.dataset.pose === hk.pose)); }
  }
  const ks = keysOf(sh, s), k = ks && keyNear(ks, UI.t);
  if ($("keyDel")) $("keyDel").disabled = !k || k.t === 0;
  if ($("keyAdd")) $("keyAdd").disabled = !!k;
}

/* ---------- time ---------- */
function seek(t) {
  UI.t = clamp(t, 0, shot().duration); $("scrub").value = UI.t;
  $("tc").textContent = `${UI.t.toFixed(2)} / ${shot().duration.toFixed(2)}s`;
  placeHead(); syncInspector(); dirty = true;
  if (!playing) { $("readout").textContent = `${framing(shot(), UI.t, ar()).text}. ${cameraMove(shot())}`; document.querySelectorAll(".tl-key.on").forEach(e => e.classList.remove("on")); }
}
function stopPlay() { playing = false; $("play").textContent = "Play"; }
let lastTs = 0;
function frame(ts) {
  const dt = Math.min(0.1, (ts - lastTs) / 1000 || 0); lastTs = ts;
  if (playing) {
    const t = UI.t + dt, D = shot().duration;
    if (t >= D) {
      if (exporting) { seek(D); drawExportFrame(); finishExport(); }
      else if (cap.on) { if (cap.touching) { writeCapture(D); endTake(); } seek(0); }       // loop, so the next person can be recorded without stopping
      else if ($("playAll").checked && UI.shot < P.shots.length - 1) { selectShot(UI.shot + 1); playing = true; $("play").textContent = "Pause"; }
      else { seek(D); stopPlay(); buildTimeline(); }
    } else { seek(t); if (cap.touching) writeCapture(t); }
  }
  if (exporting && playing) drawExportFrame();
  if (dirty) { dirty = false; redraw(); }
  requestAnimationFrame(frame);
}

/* ---------- live capture: perform a move while time runs ---------- */
function nameOf(sel) { return sel.type === "cam" ? "the camera" : sel.type === "aim" ? "the aim point" : (shot().chars.find(c => c.id === sel.id) || {name: "the actor"}).name; }
function hintCap() {
  const s = UI.sel, who = s.type === "prop" ? null : nameOf(s);
  $("recHint").textContent = (who ? `Recording. Drag ${who} on the floor plan and the move is captured as time runs. ` : "Recording. Pick an actor or the camera. ") + "Tap anyone else to record them next. Pose buttons work while recording. The shot loops until you stop.";
}
function setCapture(on) {
  if (exporting) return say("Finish the video export first.");
  if (!on) endTake();
  cap.on = on; $("rec").setAttribute("aria-pressed", on); $("rec").textContent = on ? "■ Stop recording" : "● Record moves";
  $("recBadge").hidden = !on; $("recBadge").textContent = "REC MOVES"; $("recHint").hidden = !on; $("floor").style.touchAction = on ? "none" : "pan-y";
  if (on) { if (UI.t >= shot().duration - 0.01) seek(0); playing = true; $("play").textContent = "Pause"; hintCap(); say(""); }
  else { stopPlay(); buildTimeline(); }
}
function beginTake(sel, x, y) {
  const sh = shot(); if (sel.type !== "char") sh.cam.ease = false;      // a performed camera move plays back exactly as drawn
  const keys = keysOf(sh, sel); if (!keys) return;
  cap.sel = sel; cap.x = x; cap.y = y; cap.touching = true; cap.t0 = cap.t1 = cap.lastT = UI.t;
  if (!$("punch").checked) { const base = sampler(sh, sel)(UI.t); for (let i = keys.length - 1; i >= 0; i--) if (keys[i].t > UI.t + 0.026) keys.splice(i, 1); setKey(keys, UI.t, base, () => base); }
  writeCapture(UI.t);
}
function writeCapture(t) {
  const sh = shot(), keys = keysOf(sh, cap.sel); if (!keys) { cap.touching = false; return; }
  const base = sampler(sh, cap.sel)(t);
  for (let i = keys.length - 1; i > 0; i--) if (keys[i].t > cap.lastT + 0.026 && keys[i].t <= t + 0.026) keys.splice(i, 1);
  setKey(keys, t, {...base, x: cap.x, y: cap.y}, () => base);
  cap.lastT = cap.t1 = t; dirty = true;
}
function endTake() {
  if (!cap.touching) return; cap.touching = false;
  const keys = keysOf(shot(), cap.sel); if (!keys) return;
  simplify(keys, cap.t0, cap.t1, cap.sel.type);
  touch(); buildTimeline(); syncInspector();
  say(`Take captured for ${nameOf(cap.sel)}, ${cap.t0.toFixed(1)} to ${cap.t1.toFixed(1)}s. Drag again to retake it, or use Undo.`);
}

/* ---------- pointer: drag on the floor plan ---------- */
function wireFloor() {
  const cv = $("floor"); let drag = null;
  const pos = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  cv.addEventListener("touchstart", e => { const t = e.touches[0], r = cv.getBoundingClientRect(); if ((cap.on && playing) || hitTest(t.clientX - r.left, t.clientY - r.top)) e.preventDefault(); }, {passive: false});
  cv.addEventListener("pointerdown", e => {
    const [sx, sy] = pos(e), live = cap.on && playing, sh = shot(); let hit = hitTest(sx, sy);
    if (!hit && live && UI.sel.type !== "prop") hit = UI.sel;            // while recording, a drag anywhere moves whoever is selected
    if (!hit) return;
    if (hit.type === "camswitch") { setCam(hit.id); e.preventDefault(); return; }
    if (hit.type === "handle" || hit.type === "path") {
      stopPlay();
      const [wx, wy] = s2w(sx, sy), ks = keysOf(sh, hit.on);
      if (hit.type === "handle" && hit.h.kind === "key") seek(hit.h.t);
      drag = {hit, sx: wx, sy: wy, key: hit.type === "handle" && hit.h.kind === "key" ? hit.h.i : -1, mid: hit.type === "handle" && hit.h.kind === "mid" ? hit.h.i : -1, moved: false, ks};
      dragging = true; try { cv.setPointerCapture(e.pointerId); } catch (err) {} e.preventDefault(); return;
    }
    if (hit.type === "aim" && sh.aim.mode !== "point") hit = {type: "cam"};
    if (live && hit.type !== "prop") snap();               // other drags take their undo step when they first move
    if (!live) stopPlay();
    const [wx, wy] = s2w(sx, sy);
    const cur = hit.type === "cam" ? camAt(sh, UI.t) : hit.type === "aim" ? aimAt(sh, UI.t) : hit.type === "char" ? charPos(sh.chars.find(c => c.id === hit.id), UI.t) : sh.props.find(p => p.id === hit.id);
    drag = {hit, ox: cur.x - wx, oy: cur.y - wy, moved: false, live: live && hit.type !== "prop"}; dragging = true;
    if (drag.live) beginTake(hit, cur.x, cur.y);
    try { cv.setPointerCapture(e.pointerId); } catch (err) {}
    if (UI.sel.type !== hit.type || UI.sel.id !== hit.id) select(hit);
    cv.style.cursor = "grabbing"; e.preventDefault();
  });
  cv.addEventListener("pointermove", e => {
    if (!drag) return;
    if (!drag.moved && !drag.live) snap();
    if (drag.ks) {
      const [wx, wy] = s2w(...pos(e)), ks = drag.ks;
      if (drag.mid >= 0) { drag.key = insertBetween(ks, drag.mid, wx, wy); drag.mid = -1; if (drag.key >= 0) seek(ks[drag.key].t); buildTimeline(); }
      if (drag.key >= 0) moveKey(ks, drag.key, wx, wy);
      else if (drag.hit.type === "path") { const [dx, dy] = shiftPath(ks, wx - drag.sx, wy - drag.sy); drag.sx += dx; drag.sy += dy; }
      drag.moved = true; dirty = true; return;
    }
    const [sx, sy] = pos(e), [wx, wy] = s2w(sx, sy), sh = shot(), h = drag.hit;
    const x = r2(clamp(wx + drag.ox, -LIMIT.x, LIMIT.x)), y = r2(clamp(wy + drag.oy, -LIMIT.y, LIMIT.y)); let made = false;
    if (h.type === "prop") { const p = sh.props.find(p => p.id === h.id); p.x = x; p.y = y; }
    else if (drag.live) { cap.x = x; cap.y = y; }
    else made = setKey(keysOf(sh, h), UI.t, {x, y}, sampler(sh, h));
    drag.moved = true; if (made) buildTimeline(); dirty = true;
  });
  cv.addEventListener("dblclick", e => {
    const hit = hitTest(...pos(e));
    if (hit && hit.type === "handle" && hit.h.kind === "key") { const ks = keysOf(shot(), hit.on); if (ks.length > 1) { snap(); removeKey(ks, hit.h.i); touch(); buildTimeline(); syncInspector(); dirty = true; say("Point removed."); } }
  });
  const end = () => { if (!drag) return; if (drag.ks) { if (drag.moved) { touch(); buildTimeline(); syncInspector(); } drag = null; dragging = false; return; } if (drag.live) endTake(); else if (drag.moved) { touch(); buildTimeline(); syncInspector(); } drag = null; dragging = false; cv.style.cursor = "grab"; };
  cv.addEventListener("pointerup", end); cv.addEventListener("pointercancel", end);
}

/* ---------- saving, copying, video export ---------- */
let DL = null;
try { window.claude && window.claude.use && window.claude.use("downloads").then(d => { DL = d; }).catch(() => {}); } catch (e) {}
const slug = s => (s || "scene").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 50) || "scene";
async function saveFile(filename, data) {
  try {
    if (DL) { await DL.save({filename, data}); say("Saved " + filename + "."); return; }
    if (window.claude) { say("Saving files is not available in this view. Use Copy, or open the page in a browser."); return; }
    const blob = data instanceof Blob ? data : new Blob([data], {type: "text/plain"}), a = el("a", {href: URL.createObjectURL(blob), download: filename});
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); say("Saved " + filename + ".");
  } catch (e) { say(e && e.code === "declined" ? "Save cancelled." : "Could not save the file here. Use Copy instead."); }
}
function drawExportFrame() {
  const x = exporting; if (!x) return;
  drawCam(x.g, x.W, x.H, P, shot(), UI.t, {style: x.style, thirds: false, slate: x.style === "stick" && $("slate").checked, theme, index: UI.shot});
}
function startExport(force) {                                // force = {style, done(blob, mime)} films a view for the studio instead of saving it; fail(message) when it cannot start
  const no = m => force ? force.fail(m) : say(m);
  if (cap.on) return no("Stop recording moves first, then export the video.");
  const cv = document.createElement("canvas");
  if (!cv.captureStream || !window.MediaRecorder) return no("This browser cannot record video. Try Chrome or Safari on a computer.");
  const mime = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm"].find(m => MediaRecorder.isTypeSupported(m));
  if (!mime) return no("No supported video format in this browser.");
  try {
    const [W, H] = exportSize(P), style = force ? force.style : $("viewStyle").value, fps = force ? 24 : TARGETS[$("target").value].fps || 24, chunks = [];
    cv.width = W; cv.height = H;
    const rec = new MediaRecorder(cv.captureStream(fps), {mimeType: mime, videoBitsPerSecond: 6e6});
    rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      const blob = new Blob(chunks, {type: mime.split(";")[0]});
      if (force) { $("recBadge").hidden = true; $("record").textContent = "Export video of this view"; exporting = null; force.done(blob, mime); return; }
      videoBlob = blob; videoName = `${slug(P.title)}-shot-${UI.shot + 1}-${style}.${mime.includes("mp4") ? "mp4" : "webm"}`;
      $("saveVid").hidden = false; $("recBadge").hidden = true; $("record").textContent = "Export video of this view"; exporting = null;
      say(`${style === "stick" ? "Blocking" : style === "pose" ? "Pose control" : "Depth control"} video ready: ${shot().duration}s, ${W}x${H}. Tap Save video.`);
    };
    exporting = {rec, g: cv.getContext("2d"), W, H, style};
    $("saveVid").hidden = true; $("recBadge").hidden = false; $("recBadge").textContent = "EXPORTING"; $("record").textContent = "Stop export"; say("Filming this shot through the camera…");
    seek(0); drawExportFrame(); rec.start(); playing = true; $("play").textContent = "Pause";
  } catch (e) { exporting = null; no("Video export could not start in this browser."); }
}
function finishExport() { stopPlay(); const x = exporting; if (x && x.rec.state !== "inactive") setTimeout(() => { try { x.rec.stop(); } catch (e) {} }, 150); }

/* ---------- live link to a scene file (when opened through scripts/serve.js) ---------- */
async function tryLink() {
  if (!/^https?:$/.test(location.protocol) || !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return;
  try {
    const r = await fetch("api/scene", {cache: "no-store"}); if (!r.ok) return;
    const j = await r.json(); link.on = true; link.version = j.version;
    if (j.project) {
      const mine = JSON.stringify(P), kept = unsent() && noTakes(sanitizeProject(j.project)) !== noTakes(P), title = P.title;
      loadProject(j.project, false); link.synced = JSON.stringify(P);
      if (kept) { undoStack.push(mine); histButtons(); say(`The scene file is loaded. Your last edits to "${title}" were never saved to it: press Undo to bring them back.`); }
      try { localStorage.removeItem(UNSENT); } catch (e) {}
    }
    $("linkBadge").hidden = false; setInterval(pollLink, 1500); tryStudio();
  } catch (e) {}
}
async function pollLink() {
  if (saver.pending || cap.touching || dragging) return;
  try {
    const r = await fetch("api/scene?since=" + link.version, {cache: "no-store"});
    if (r.status === 404) return badge("scene.json is missing. Put it back; this page still has the scene.");
    badge(""); if (r.status !== 200) return;
    const j = await r.json(); if (j.version === link.version || saver.pending) return;
    link.version = j.version; undoStack.push(JSON.stringify(P)); redoStack.length = 0; histButtons();
    loadProject(j.project, true); link.synced = JSON.stringify(P); refreshExport(); buildIssues(); buildTakes(); say("Scene updated from scene.json.");
  } catch (e) {}
}
const unsent = () => { try { return !!localStorage.getItem(UNSENT); } catch (e) { return false; } };
const noTakes = p => JSON.stringify({...p, shots: p.shots.map(s => ({...s, takes: []}))});
async function putScene() {
  const body = JSON.stringify(P);
  const r = await fetch("api/scene", {method: "PUT", headers: {"content-type": "application/json", "x-base-version": link.version}, body}).catch(() => { throw new Error("the local server does not answer. Start it again: npm start."); });
  if (r.ok) { link.version = (await r.json()).version; link.synced = body; return true; }
  if (r.status !== 409) throw new Error((await r.json().catch(() => ({}))).error || `the server answered ${r.status}.`);
  // Someone else wrote the file. If they only added takes (the studio does), keep both; otherwise load theirs.
  const j = await (await fetch("api/scene", {cache: "no-store"})).json(), theirs = sanitizeProject(j.project);
  link.version = j.version;
  if (link.synced && noTakes(theirs) === noTakes(JSON.parse(link.synced))) {
    for (const s of P.shots) {
      const o = theirs.shots.find(x => x.id === s.id); if (!o) continue;
      const mine = new Map(s.takes.map(k => [k.url, k.pick]));
      s.takes = o.takes.map(k => ({...k, pick: mine.has(k.url) ? mine.get(k.url) : k.pick}));
    }
    buildTakes(); return false;
  }
  undoStack.push(JSON.stringify(P)); redoStack.length = 0; histButtons();
  loadProject(theirs, true); link.synced = JSON.stringify(P); buildTakes();
  say("The scene file was changed elsewhere, so that version is loaded. Undo brings back your edit.");
  return true;
}
const LINKED = $("linkBadge").textContent;
function badge(problem) { $("linkBadge").classList.toggle("bad", !!problem); $("linkBadge").textContent = problem || LINKED; }
const saver = createSaver({
  send: async () => { for (let i = 0; i < 3; i++) if (await putScene()) return; throw new Error("the scene file keeps changing."); },
  report: why => {
    badge(why && `Not saved to scene.json: ${why} Trying again; keep this page open.`);
    if (!why) try { localStorage.removeItem(UNSENT); } catch (e) {}
  }
});

/* ---------- local studio (serve.js --studio): generate shots, voice and the cut on this machine ---------- */
async function studioCall(path, opts) {
  const r = await fetch(path, opts); const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "The studio server said no (" + r.status + ").");
  return j;
}
async function flushLink() { if (link.on) await saver.now(); }
async function queueJob(kind, extra) {
  try { await flushLink(); await studioCall("api/studio/jobs", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({kind, shot: shot().id, ...extra})}); pollStudio(); say("Queued. Results appear here when done."); }
  catch (e) { say(e.message); }
}
// Films the depth layout of every camera on this shot, one after another, and queues a generation for each.
async function genShot() {
  if (exporting) return say("Wait for the current video export to finish.");
  const id = base().id, keep = UI.cam, cams = cameraList(base()).map(c => c.id);
  try {
    await flushLink();
    for (const cam of cams) {
      UI.cam = cam; say(`Filming the depth layout for camera ${cam} (${cams.indexOf(cam) + 1} of ${cams.length})…`);
      const [blob, mime] = await new Promise((ok, bad) => startExport({style: "depth", done: (b, m) => ok([b, m]), fail: m => bad(new Error(m))}));
      await studioCall(`api/studio/layout?shot=${encodeURIComponent(id)}&camera=${cam}`, {method: "POST", headers: {"content-type": mime.split(";")[0]}, body: blob});
      const mode = $("runOn").value, k = cams.indexOf(cam), target = mode === "laptop" ? "laptop" : mode === "split" ? (k % 2 ? "laptop" : "local") : "local";
      await studioCall("api/studio/jobs", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({kind: "shot", shot: id, camera: cam, target})});
    }
    say(`Queued ${cams.length} camera${cams.length > 1 ? "s" : ""}. Each takes about 5 minutes; takes appear below as they finish.`);
  } catch (e) { say(e.message); }
  finally { UI.cam = keep; dirty = true; pollStudio(); }
}
function buildJobs() {
  const box = $("jobs"); box.textContent = "";
  if (!studio.jobs.length) { box.append(el("li", {className: "grow", textContent: "No jobs yet."})); return; }
  for (const j of [...studio.jobs].reverse().slice(0, 12)) {
    const mins = j.started ? Math.round(((j.ended || Date.now()) - j.started) / 60000) : 0;
    box.append(el("li", {}, el("span", {className: "t", textContent: j.kind}), el("span", {className: "grow", textContent: `${j.label}: ${j.state}${j.note ? " · " + j.note : ""}${mins ? ` (${mins} min)` : ""}`})));
  }
}
async function pollStudio() {
  try {
    const j = await studioCall("api/studio", {cache: "no-store"});
    const was = studio.jobs.filter(x => x.state === "done").length;
    studio.jobs = j.jobs; buildJobs();
    if (studio.jobs.filter(x => x.state === "done").length !== was) pollLink();
    clearTimeout(studio.timer);
    if (studio.jobs.some(x => /queued|waiting|running/.test(x.state))) studio.timer = setTimeout(pollStudio, 3000);
  } catch (e) {}
}
async function tryStudio() {
  try {
    const j = await studioCall("api/studio", {cache: "no-store"}); studio.on = true; $("studioBox").hidden = false;
    $("chan").textContent = ""; $("chan").append(el("option", {value: "", textContent: "Plain"}));
    for (const [k, v] of Object.entries(j.presets)) if (k !== "plain") $("chan").append(el("option", {value: k, textContent: v}));
    $("chan").value = P.channel || ""; studio.jobs = j.jobs; buildJobs(); pollStudio();
    // The generation lane needs scripts that are not in this repository: say so before anyone presses Generate.
    $("studioMissing").hidden = !j.missing; $("studioMissing").textContent = j.missing ? j.missing + " Previs, takes and exports work without it." : "";
    $("runOnField").hidden = !j.secondMachine; if (!j.secondMachine) $("runOn").value = "local";
    buildTakes();
  } catch (e) {}
}

/* ---------- wiring ---------- */
function wire() {
  for (const [k, v] of Object.entries(TARGETS)) $("target").append(el("option", {value: k, textContent: v.label}));
  $("noteHelp").textContent = "It understands phrases like: " + NOTE_EXAMPLES.slice(0, 12).join(" · ") + ". Join several with full stops.";
  $("projTitle").oninput = e => { P.title = e.target.value; touch(); };
  $("aspect").onchange = e => { snap(); P.aspect = e.target.value; touch(); };
  $("shotName").oninput = e => { shot().name = e.target.value || "Shot"; touch(); buildShots(); };
  $("script").oninput = e => { shot().script = e.target.value; touch(); };
  $("look").oninput = e => { shot().look = e.target.value; touch(); };
  $("dur").onchange = e => { snap(); const D = setDuration(base(), +e.target.value || 5); for (const c of base().cameras) setDuration({cam: c.cam, aim: c.aim, chars: [], lines: []}, D); base().cuts = base().cuts.filter(c => c.t < D); e.target.value = D; $("scrub").max = D; seek(Math.min(UI.t, D)); touch(); buildShots(); buildTimeline(); buildLines(); };
  $("scrub").oninput = e => { stopPlay(); seek(+e.target.value); buildTimeline(); };
  $("play").onclick = () => { if (playing) { stopPlay(); buildTimeline(); return; } if (UI.t >= shot().duration - 0.01) seek(0); playing = true; $("play").textContent = "Pause"; };
  $("rec").onclick = () => setCapture(!cap.on);
  $("undo").onclick = undo; $("redo").onclick = redo;
  for (const id of ["thirds", "slate", "viewStyle"]) $(id).onchange = () => { dirty = true; };
  $("target").onchange = () => { refreshExport(); buildIssues(); };
  $("tabs").onclick = e => { const b = e.target.closest("button"); if (!b) return; UI.tab = b.dataset.tab; [...$("tabs").children].forEach(c => c.setAttribute("aria-pressed", c === b)); refreshExport(); };
  $("copy").onclick = async () => { try { await navigator.clipboard.writeText($("out").value); say("Copied."); } catch (e) { $("out").focus(); $("out").select(); say("Text selected. Copy it from here."); } };
  $("saveTxt").onclick = () => {
    const base = slug(P.title), n = UI.shot + 1;
    saveFile(UI.tab === "json" ? base + ".json" : UI.tab === "pose" ? `${base}-shot-${n}-pose.json` : `${base}-${UI.tab === "scene" ? "scene" : "shot-" + n}-${$("target").value}.txt`, $("out").value);
  };
  $("record").onclick = () => exporting ? finishExport() : startExport();
  $("saveVid").onclick = () => videoBlob && saveFile(videoName, videoBlob);
  $("chan").onchange = e => { snap(); P.channel = e.target.value; touch(); };
  // The answer goes next to the button: the status line is far below it, out of sight.
  const takesSay = m => { const n = $("takesNote"); n.textContent = m; n.hidden = false; };
  $("takesOpen").onclick = async () => {                          // the take wall: Blender-rendered options for this shot, side by side
    if (!link.on) return takesSay("Takes need the local server. Run npm start, open http://localhost:4747 and press Explore takes of this shot again.");
    try { await flushLink(); } catch (e) { return takesSay("Your last edits are not saved yet, so the takes cannot use them: " + e.message); }
    location.href = "takes.html?shot=" + encodeURIComponent(base().id);
  };
  $("covSet").onclick = () => {
    const b = base(); if (!b.chars.length) return say("Add an actor first. Coverage is built around the actors.");
    snap(); b.cameras = coverageSet(b, ar()); b.cuts = autoCuts(b); touch(); UI.cam = "A"; buildCams(); buildTimeline(); buildInspector();
    say(`${b.cameras.length + 1} cameras on this performance, with a first edit from the lines. Tap a camera to adjust it, or Watch the edit.`);
  };
  $("camAdd").onclick = () => {
    const b = base(), used = cameraList(b).map(c => c.id), id = CAMERA_IDS.find(x => !used.includes(x)); if (!id) return;
    const sh = shot(); snap(); b.cameras.push({id, name: "Camera " + id, cam: JSON.parse(JSON.stringify(sh.cam)), aim: JSON.parse(JSON.stringify(sh.aim))});
    b.cameras.sort((p, q) => p.id.localeCompare(q.id)); touch(); setCam(id); say(`Camera ${id} starts as a copy of the one you were on. Drag it on the floor plan.`);
  };
  $("cutHere").onclick = () => { if (!room(base().cuts, "cuts")) return; snap(); const t = addCut(base(), UI.t, UI.cam); touch(); buildTimeline(); say(`Cut to camera ${UI.cam} at ${t.toFixed(2)}s.`); };
  $("autoCut").onclick = () => { const b = base(); if (!b.lines.length) return say("Add lines first. The edit cuts to whoever speaks."); snap(); b.cuts = autoCuts(b); touch(); buildTimeline(); say(`Edit rebuilt from the lines: ${b.cuts.length} cuts.`); };
  $("watchEdit").onchange = () => { dirty = true; };
  $("multiMon").onchange = e => { $("camStrip").classList.toggle("grid", e.target.checked); dirty = true; };
  buildHelp();
  $("helpOpen").onclick = () => $("help").showModal();
  $("helpClose").onclick = () => $("help").close();
  try { if (!localStorage.getItem(STORE + "-seen-help")) { localStorage.setItem(STORE + "-seen-help", "1"); setTimeout(() => $("help").showModal(), 400); } } catch (e) {}
  $("genShot").onclick = genShot;
  $("genVoice").onclick = () => shot().lines.length ? queueJob("voice") : say("Add a line to this shot first.");
  $("genCut").onclick = () => queueJob("cut");
  $("importFile").onchange = async e => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    try { const obj = JSON.parse(await f.text()), full = overLimit(obj); snap(); loadProject(obj, false); P.example = false; $("exampleNote").hidden = true; touch(); say("Opened " + f.name + "." + (full ? ` What is over a limit was left out; the file itself is unchanged. ${full}` : "")); }
    catch (err) { say("Could not open that file: " + (err.message || "it is not a scene JSON.")); }
  };
  $("lineAdd").onclick = () => {
    const text = $("lineText").value.trim(); if (!text) return say("Type the line first.");
    const sh = shot(); if (!room(sh.lines, "lines")) return;
    snap(); sh.lines.push({t: r1(UI.t), who: $("lineWho").value, text}); sh.lines.sort((a, b) => a.t - b.t);
    $("lineText").value = ""; touch(); buildLines(); buildTimeline();
  };
  const runNote = () => {
    const text = $("noteText").value.trim(); if (!text) return;
    snap(); const res = applyNote(P, UI.shot, text, UI.t, ar());
    if (!res.changes.length) { undoStack.pop(); histButtons(); }
    else { const t = UI.t; loadProject(P, true); seek(Math.min(t, shot().duration)); touch(); $("noteText").value = ""; }
    $("noteOut").textContent = [...res.changes, ...res.unknown.map(u => `Not understood: "${u}"`)].join("\n");
  };
  $("noteGo").onclick = runNote;
  $("noteText").onkeydown = e => { if (e.key === "Enter") runNote(); };
  $("draftGo").onclick = () => {
    const text = $("draftText").value.trim(); if (!text) return say("Paste a script first.");
    const d = draftFromScript(text, {aspect: P.aspect}), full = overLimit(d); if (full) return say(full + " Nothing was changed.");
    snap(); loadProject(d, false); touch();
    say(`Drafted ${P.shots.length} shots from the script. Adjust them, or use Undo to go back.`);
  };
  let armed = 0;
  $("clear").onclick = () => {
    if (Date.now() - armed > 4000) { armed = Date.now(); $("clear").textContent = "Tap again to clear everything"; setTimeout(() => { $("clear").textContent = "Start empty scene"; }, 4000); return; }
    armed = 0; $("clear").textContent = "Start empty scene"; snap(); loadProject(emptyProject(P.aspect), false); touch();
  };
  wireFloor();
  new ResizeObserver(() => { dirty = true; placeHead(); }).observe(document.body);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { readTheme(); dirty = true; });
  new MutationObserver(() => { readTheme(); dirty = true; }).observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme"]});
}
function buildHelp() {
  const box = $("helpSteps"); box.textContent = "";
  for (const st of TUTORIAL) {
    const go = el("button", {type: "button", className: "ghost", textContent: "Show me"});
    go.onclick = () => {
      const target = $(st.panel); $("help").close();
      if (!target || target.hidden) return say(st.panel === "studioBox" ? "Open the app from the local studio server (serve.js --studio) to use this." : "That part is not on screen.");
      target.scrollIntoView({behavior: "smooth", block: "start"}); target.classList.add("flash"); setTimeout(() => target.classList.remove("flash"), 2200);
    };
    box.append(el("li", {}, el("h3", {textContent: st.title}), el("ul", {}, ...st.points.map(p => el("li", {textContent: p}))), go));
  }
}
function afterLoad() {
  $("projTitle").value = P.title; $("aspect").value = P.aspect; $("exampleNote").hidden = !P.example; if (studio.on) $("chan").value = P.channel || "";
  selectShot(clamp(UI.shot, 0, P.shots.length - 1)); buildIssues();
}
function start(saved) {
  try { if (saved && saved.P) { P = sanitizeProject(saved.P); if (saved.UI) UI.shot = saved.UI.shot | 0; } } catch (e) { P = null; }
  if (!P) { try { const raw = localStorage.getItem(STORE); if (raw) P = sanitizeProject(JSON.parse(raw)); } catch (e) { P = null; } }
  if (!P) P = exampleProject();
  readTheme(); wire(); afterLoad(); requestAnimationFrame(frame); tryLink();
}
const hot = window.claude && window.claude.hot;
if (hot && hot.snapshot) hot.snapshot(() => ({P, UI: {shot: UI.shot}}));
if (hot && hot.ready) hot.ready(start); else start((hot && hot.data) || {});

// For tests and for poking at the scene from the console.
window.rehearsal = {get project() { return P; }, get ui() { return UI; }, get handles() { return handles; }, seek, selectShot, select, setCam, charPos, w2s, hitTest};

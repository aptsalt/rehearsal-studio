// Several cameras on one performance. Camera A is the shot's own `cam` and `aim` (the master), so every tool that
// knows one camera still works. Extra cameras live in `sh.cameras`, and `sh.cuts` says which camera the edit is on when.
import {r2, clamp, LIMIT} from "./util.js";
import {charPos} from "./sampling.js";
import {frameSubject, otsCamera, otsFramed} from "./camera.js";

export const MAX_CAMERAS = 5;
export const CAMERA_IDS = ["A", "B", "C", "D", "E"];

export function cameraList(sh) {
  return [{id: "A", name: sh.camName || "Master", cam: sh.cam, aim: sh.aim}, ...(sh.cameras || [])];
}

// The same shot seen through another camera. The performance is shared; actors who face "the camera" keep facing
// the master (perfCam), so switching cameras never changes the acting.
export function withCamera(sh, id) {
  const c = (sh.cameras || []).find(c => c.id === id);
  return !c || id === "A" ? sh : {...sh, cam: c.cam, aim: c.aim, perfCam: sh.cam};
}

// The camera the edit is on at time t.
export function activeCameraAt(sh, t) {
  let id = "A";
  for (const c of cutList(sh)) if (c.t <= t + 1e-6) id = c.camera;
  return id;
}

export function cutList(sh) {
  const ids = new Set(cameraList(sh).map(c => c.id));
  return (sh.cuts || []).filter(c => ids.has(c.camera)).sort((a, b) => a.t - b.t);
}

// The edit as segments covering the whole shot: [{camera, t0, t1}], neighbours on the same camera merged.
export function cutSegments(sh) {
  const D = sh.duration, out = [];
  const marks = [{t: 0, camera: "A"}, ...cutList(sh).filter(c => c.t < D - 0.05)];
  marks.forEach((m, i) => {
    const t1 = i + 1 < marks.length ? marks[i + 1].t : D;
    if (t1 - m.t < 0.01) return;
    if (out.length && out[out.length - 1].camera === m.camera) out[out.length - 1].t1 = t1;
    else out.push({camera: m.camera, t0: m.t, t1});
  });
  return out;
}

// Adds a cut to camera id at time t (replacing a cut at the same moment).
export function addCut(sh, t, id) {
  t = Math.round(clamp(t, 0, sh.duration) * 20) / 20;
  sh.cuts = (sh.cuts || []).filter(c => Math.abs(c.t - t) > 0.026);
  sh.cuts.push({t, camera: id}); sh.cuts.sort((a, b) => a.t - b.t);
  return t;
}

const camera = (id, name, pos, aim) => ({
  id, name, cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: pos.x, y: pos.y, h: pos.h, lens: pos.lens}]},
  aim: {mode: "char", charId: aim.charId, h: 1.3, lift: aim.lift || 0, keys: [{t: 0, x: 0, y: 0}]}
});

// A standard coverage set around the master: over-the-shoulders and close-ups on the two main actors, or a
// medium, a close-up and a side angle for one actor. Cameras are placed for where people end up and stay still.
export function coverageSet(sh, ar) {
  const D = sh.duration, cast = sh.chars.slice(0, 2), out = [];
  if (!cast.length) return out;
  const masterEnd = sh.cam.keys[sh.cam.keys.length - 1];
  if (cast.length === 2) {
    const [X, Y] = cast, px = charPos(X, D), py = charPos(Y, D);
    for (const [spk, lis] of [[X, Y], [Y, X]]) {
      // Checked by projection so the listener's shoulder is really in the picture; the old fixed spot is the fallback.
      const f = otsFramed(sh, D, ar, spk.id, lis.id, masterEnd), p = otsCamera(spk === X ? px : py, spk === X ? py : px, masterEnd);
      out.push(camera(CAMERA_IDS[out.length + 1], `Over ${lis.name} on ${spk.name}`, f ? {x: f.x, y: f.y, h: f.h, lens: f.lens} : {...p, h: 1.5, lens: 50}, {charId: spk.id, lift: f ? f.lift : 0.1}));
    }
    for (const c of cast) {
      const f = frameSubject(sh, D, "close", ar, c.id); if (!f) continue;
      out.push(camera(CAMERA_IDS[out.length + 1], `Close on ${c.name}`, f.cam, {charId: c.id, lift: f.lift}));
    }
  } else {
    const c = cast[0], p = charPos(c, D);
    for (const [size, label] of [["medium", "Medium"], ["close", "Close"]]) {
      const f = frameSubject(sh, D, size, ar, c.id); if (!f) continue;
      out.push(camera(CAMERA_IDS[out.length + 1], `${label} on ${c.name}`, f.cam, {charId: c.id, lift: f.lift}));
    }
    let dx = masterEnd.x - p.x, dy = masterEnd.y - p.y; const n = Math.hypot(dx, dy) || 1; [dx, dy] = [-dy / n, dx / n];
    out.push(camera(CAMERA_IDS[out.length + 1], `Side on ${c.name}`, {x: r2(clamp(p.x + dx * 3.2, -LIMIT.x, LIMIT.x)), y: r2(clamp(p.y + dy * 3.2, -LIMIT.y, LIMIT.y)), h: 1.2, lens: 35}, {charId: c.id, lift: 0}));
  }
  return out.slice(0, MAX_CAMERAS - 1);
}

// A first edit from the dialogue: open on the master, then cut to a camera on whoever speaks, alternating their
// over-the-shoulder and close-up, never holding less than a second.
export function autoCuts(sh) {
  const cams = sh.cameras || [], cuts = [], used = {};
  for (const l of [...(sh.lines || [])].sort((a, b) => a.t - b.t)) {
    const who = sh.chars.find(c => c.name === l.who); if (!who) continue;
    const mine = cams.filter(c => c.aim.mode === "char" && c.aim.charId === who.id); if (!mine.length) continue;
    const pick = mine[(used[who.id] = (used[who.id] || 0) + 1) % mine.length], t = Math.max(0, Math.round((l.t - 0.2) * 20) / 20);
    const last = cuts[cuts.length - 1];
    if (last && t - last.t < 1) { if (last.camera !== pick.id && t === last.t) last.camera = pick.id; continue; }
    if ((last ? last.camera : "A") !== pick.id) cuts.push({t, camera: pick.id});
  }
  if (cuts.length && cuts[0].t < 1) cuts[0].t = 0;
  return cuts;
}

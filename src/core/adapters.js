// Model targets: one scene, a prompt formatter per video model, plus the JSON and track exports.
// The limits below are starting points. Models change often, so edit TARGETS to match what you run.
import {SCHEMA, POSES, aspectOf, r1, r2, deg} from "./util.js";
import {charAt} from "./sampling.js";
import {makeView, poseFrame} from "./camera.js";
import {framing, cameraMove, blockingLine, shotPrompt, paragraphPrompt, castLines} from "./describe.js";

export const TARGETS = {
  generic: {label: "Structured (any model)", fps: 24},
  cinematic: {label: "One paragraph (Higgsfield and similar)", fps: 24, note: "Hosted models set their own clip lengths. Check the model you pick."},
  wan: {label: "Wan with a control video", fps: 16, maxSeconds: 5.1, frameRule: "4n+1", note: "Wan clips are normally 81 frames at 16 fps, about 5 seconds."},
  ltx: {label: "LTX (long description)", fps: 24, note: "LTX responds to long, chronological descriptions."}
};

export function wanFrames(seconds, fps) { return 4 * Math.round(seconds * (fps || 16) / 4) + 1; }

// Pixel size for exported control videos and pose frames: 1280 on the long side, even numbers.
export function exportSize(P) {
  const ar = aspectOf(P), even = v => 2 * Math.round(v / 2);
  return ar >= 1 ? [1280, even(1280 / ar)] : [even(1280 * ar), 1280];
}

export function formatPrompt(P, sh, i, target) {
  const ar = aspectOf(P);
  if (target === "cinematic") return paragraphPrompt(P, sh);
  if (target === "wan") {
    const fps = TARGETS.wan.fps, frames = wanFrames(sh.duration, fps), [W, H] = exportSize(P);
    const who = sh.chars.map(c => c.desc && c.desc.trim() ? `${c.name}, ${c.desc.trim()}` : c.name).join("; ");
    const acts = sh.chars.map(c => blockingLine(sh, c, ar).replace(": ", " ")).join(" ");
    return [
      `SHOT ${i + 1}: ${sh.name}`,
      "PROMPT:",
      [sh.look.trim(), who && `Characters: ${who}.`, acts, sh.props.length ? `Set: ${sh.props.map(p => p.label.toLowerCase()).join(", ")}.` : "", framing(sh, 0, ar).text + "."].filter(Boolean).join(" "),
      "",
      `CONTROL VIDEO: export this shot as Pose skeleton or Depth. ${frames} frames at ${fps} fps, ${W}x${H}. The control video carries the camera move and the blocking, so the prompt describes looks and action only.`,
      sh.duration > TARGETS.wan.maxSeconds ? `NOTE: this shot is ${sh.duration}s. Split it or generate it in ${Math.ceil(sh.duration / 5)} parts.` : "",
      "NEGATIVE: blurry, distorted faces, extra limbs, text, watermark, static frame"
    ].filter(l => l !== "").join("\n");
  }
  if (target === "ltx") {
    const fr = framing(sh, 0, ar), cast = castLines(sh).map(c => c.replace(": ", " is ") + ".");
    const beats = [];
    sh.chars.forEach(c => c.keys.forEach((k, j) => {
      const prev = c.keys[j - 1];
      if (!prev) beats.push([0, `${c.name} is ${(POSES[k.pose] || POSES.stand).state}.`]);
      else if (Math.hypot(k.x - prev.x, k.y - prev.y) > 0.3) beats.push([prev.t, `${c.name} moves across the room, arriving around ${k.t.toFixed(1)} seconds.`]);
      if (prev && prev.pose !== k.pose) beats.push([k.t, `${c.name} ${(POSES[k.pose] || POSES.stand).verb}.`]);
    }));
    (sh.lines || []).forEach(l => beats.push([l.t, `${l.who || "A voice"} says "${l.text}"`]));
    beats.sort((a, b) => a[0] - b[0]);
    return [
      `The shot opens as a ${fr.size.toLowerCase()} at ${fr.angle}, filmed on a ${fr.lens}mm lens.`, ...cast,
      ...beats.map(b => b[1]), cameraMove(sh), sh.props.length ? `In the room there is ${sh.props.map(p => "a " + p.label.toLowerCase()).join(", ")}.` : "",
      sh.look.trim(), `The shot lasts ${sh.duration} seconds.`
    ].filter(Boolean).join(" ");
  }
  return shotPrompt(P, sh, i);
}

export function scenePrompt(P, target) {
  return `${P.title}\n\n` + P.shots.map((s, i) => formatPrompt(P, s, i, target)).join("\n\n----------\n\n");
}

// Camera and actor positions sampled at a steady rate, for tools that want numbers instead of words.
export function tracks(P, sh, fps) {
  const ar = aspectOf(P), n = Math.round(sh.duration * fps), out = [], names = [];
  for (const c of sh.chars) { let nm = c.name; for (let k = 2; names.includes(nm) || (nm !== c.name && sh.chars.some(o => o.name === nm)); k++) nm = `${c.name} ${k}`; names.push(nm); }   // two actors may share a name: Guard, Guard 2
  for (let k = 0; k <= n; k++) {
    const t = Math.min(sh.duration, k / fps), V = makeView(sh, t, ar, 1);
    const row = {t: r2(t), cam: {x: r2(V.c.x), y: r2(V.c.y), h: r2(V.c.h), yaw_deg: r1(deg(Math.atan2(V.a.y - V.c.y, V.a.x - V.c.x))), pitch_deg: r1(deg(V.pitch)), roll_deg: r1(sh.cam.roll || 0), lens_mm: r1(V.c.lens), hfov_deg: r1(deg(V.o.hf))}, actors: {}};
    for (const [ci, c] of sh.chars.entries()) {
      const st = charAt(sh, c, t);
      row.actors[names[ci]] = {x: r2(st.x), y: r2(st.y), facing_deg: r1(deg(st.face)), pose: st.moving && ["sit", "crouch", "kneel", "lie", "stand"].includes(st.pose) ? (st.speed > 2.4 ? "run" : "walk") : st.pose};
    }
    out.push(row);
  }
  return out;
}

// OpenPose keypoints for every frame of a shot.
export function poseFrames(P, sh, fps, W, H) {
  const size = W && H ? [W, H] : exportSize(P), n = Math.round(sh.duration * fps), frames = [];
  for (let k = 0; k <= n; k++) { const t = Math.min(sh.duration, k / fps); frames.push({frame: k, t: r2(t), people: poseFrame(sh, t, size[0], size[1])}); }
  return {format: "openpose-body18", width: size[0], height: size[1], fps, shot: sh.name, frames};
}

export function derived(P, sh, i) {
  const ar = aspectOf(P);
  return {framing_start: framing(sh, 0, ar), framing_end: framing(sh, sh.duration, ar), camera_move: cameraMove(sh), blocking: sh.chars.map(c => blockingLine(sh, c, ar)), prompt: shotPrompt(P, sh, i)};
}

// The full scene as JSON: the editable data, plus derived words and 4 Hz tracks so agents need no maths.
export function exportJSON(P) {
  return JSON.stringify({
    schema: SCHEMA, title: P.title, aspect: P.aspect, units: "metres and seconds",
    axes: "x is left to right on the plan, y is back to front, h is height above the floor. The stage is 12 by 8, centred on 0,0.",
    total_seconds: P.shots.reduce((a, s) => a + s.duration, 0),
    shots: P.shots.map((sh, i) => ({...sh, derived: derived(P, sh, i), samples_4hz: tracks(P, sh, 4)}))
  }, null, 1);
}

// Turning blocking into words: shot size, camera move, where each actor goes, and a full shot prompt.
import {POSES, deg, wrap, r1, aspectOf} from "./util.js";
import {camAt, aimAt, charPos} from "./sampling.js";
import {makeView, onScreen} from "./camera.js";

const SIZE_WORDS = {xwide: "Extreme wide shot", wide: "Wide shot", full: "Full shot", medium: "Medium shot", mcu: "Medium close-up", close: "Close-up", xclose: "Extreme close-up"};

export function framing(sh, t, ar) {
  const V = makeView(sh, t, ar, 1), visH = 2 * V.dist * Math.tan(V.o.vf / 2);
  const sizeKey = visH > 7 ? "xwide" : visH > 3.6 ? "wide" : visH > 2.1 ? "full" : visH > 1.25 ? "medium" : visH > 0.75 ? "mcu" : visH > 0.38 ? "close" : "xclose";
  const p = deg(V.pitch), h = V.c.h;
  let angle = p < -55 ? "overhead, looking straight down" : h > 2.1 ? "high angle looking down" : h < 0.75 ? "low angle looking up" : p > 12 ? "low angle, tilted up" : p < -14 ? "eye level, tilted down" : "eye level";
  if (Math.abs(sh.cam.roll || 0) > 4) angle += ", Dutch tilt";
  const lens = Math.round(V.c.lens);
  return {sizeKey, size: SIZE_WORDS[sizeKey], angle, lens, text: `${SIZE_WORDS[sizeKey]}, ${angle}, ${lens}mm lens`};
}

// One sentence describing how the camera moves between the start and the end of the shot.
export function cameraMove(sh) {
  const D = sh.duration, c0 = camAt(sh, 0), c1 = camAt(sh, D), a0 = aimAt(sh, 0), a1 = aimAt(sh, D), parts = [];
  const d0 = Math.hypot(a0.x - c0.x, a0.y - c0.y), d1 = Math.hypot(a1.x - c1.x, a1.y - c1.y);
  const dyaw = deg(wrap(Math.atan2(a1.y - c1.y, a1.x - c1.x) - Math.atan2(a0.y - c0.y, a0.x - c0.x)));
  const moved = Math.hypot(c1.x - c0.x, c1.y - c0.y), aimMoved = Math.hypot(a1.x - a0.x, a1.y - a0.y);
  const follow = sh.aim.mode === "char" ? sh.chars.find(c => c.id === sh.aim.charId) : null;
  if (moved < 0.15) { if (Math.abs(dyaw) > 4) parts.push(`pans ${dyaw > 0 ? "right" : "left"} about ${Math.round(Math.abs(dyaw))}°`); }
  else {
    const dorb = deg(wrap(Math.atan2(c1.y - a1.y, c1.x - a1.x) - Math.atan2(c0.y - a0.y, c0.x - a0.x))), rel = (d1 - d0) / Math.max(d0, 0.1);
    const f = [(a0.x - c0.x) / (d0 || 1), (a0.y - c0.y) / (d0 || 1)];
    const lat = (c1.x - c0.x) * -f[1] + (c1.y - c0.y) * f[0], fwd = (c1.x - c0.x) * f[0] + (c1.y - c0.y) * f[1];
    if (Math.abs(dorb) > 12 && aimMoved < moved * 0.6) parts.push(`arcs ${dorb > 0 ? "left" : "right"} around the subject by about ${Math.round(Math.abs(dorb))}°`);
    else if (Math.abs(lat) > 0.3 && Math.abs(lat) > Math.abs(fwd) * 0.6) parts.push(`trucks ${lat > 0 ? "right" : "left"} ${r1(Math.abs(lat))} m`);
    if (rel < -0.15) parts.push(`pushes in from ${r1(d0)} m to ${r1(d1)} m`); else if (rel > 0.15) parts.push(`pulls back from ${r1(d0)} m to ${r1(d1)} m`);
  }
  if (Math.abs(c1.h - c0.h) > 0.2) parts.push(`cranes ${c1.h > c0.h ? "up" : "down"} from ${r1(c0.h)} m to ${r1(c1.h)} m`);
  if (Math.abs(c1.lens - c0.lens) / c0.lens > 0.1) parts.push(`zooms ${c1.lens > c0.lens ? "in" : "out"} from ${Math.round(c0.lens)}mm to ${Math.round(c1.lens)}mm`);
  const hand = (sh.cam.shake || 0) > 0.15 ? " Handheld feel." : "";
  if (!parts.length) return (follow && aimMoved > 0.4 ? `Camera stays in place and follows ${follow.name}.` : "Locked-off static camera.") + hand;
  return `Camera ${D >= 4 ? "slowly " : ""}${parts.join(", ")}${follow ? `, keeping ${follow.name} framed` : ""}.` + hand;
}

// Where an actor sits in the picture, in a director's words.
export function zone(sh, c, t, ar) {
  const p = charPos(c, t), s = onScreen(sh, t, ar, p.x, 1.1, p.y);
  if (s.z < 0.12) return "behind the camera";
  if (s.u < -0.02) return "off-screen left";
  if (s.u > 1.02) return "off-screen right";
  return `${s.u < 0.36 ? "frame left" : s.u > 0.64 ? "frame right" : "center frame"}, ${s.z < 2.6 ? "foreground" : s.z < 6 ? "midground" : "background"}`;
}

// One line per actor. Small captured steps are joined into single described moves.
export function blockingLine(sh, c, ar) {
  const ks = c.keys, who = id => id === "cam" ? "the camera" : (sh.chars.find(o => o.id === id) || {}).name;
  const state = k => (POSES[k.pose] || POSES.stand).state;
  const place = z => /^(behind|off-screen)/.test(z) ? z : "at " + z;
  const out = [`starts ${state(ks[0])} ${place(zone(sh, c, 0, ar))}${who(ks[0].look) ? ", facing " + who(ks[0].look) : ""}`];
  let run = null;
  const flush = () => {
    if (run && run.L > 0.3) {
      const sp = run.L / Math.max(run.t1 - run.t0, 0.05);
      out.push(`${run.t0.toFixed(1)}–${run.t1.toFixed(1)}s ${sp > 2.4 ? "runs" : sp < 0.6 ? "walks slowly" : "walks"} ${r1(run.L)} m to ${zone(sh, c, run.t1, ar).replace(/^behind the camera$/, "a spot behind the camera")}`);
    }
    run = null;
  };
  for (let i = 1; i < ks.length; i++) {
    const a = ks[i - 1], b = ks[i], L = Math.hypot(b.x - a.x, b.y - a.y), dt = Math.max(b.t - a.t, 0.05);
    if (L > 0.05 && L / dt > 0.15) { if (!run) run = {t0: a.t, t1: b.t, L: 0}; run.L += L; run.t1 = b.t; } else flush();
    if (b.pose !== a.pose) { flush(); out.push(`at ${b.t.toFixed(1)}s ${(POSES[b.pose] || POSES.stand).verb}`); }
    if (b.look !== a.look && who(b.look)) { flush(); out.push(`at ${b.t.toFixed(1)}s turns to face ${who(b.look)}`); }
  }
  flush();
  if (out.length === 1) out.push("holds position");
  return `${c.name}: ${out.join("; ")}.`;
}

export function dialogueLines(sh) {
  return (sh.lines || []).map(l => `${l.t.toFixed(1)}s ${(l.who || "VOICE").toUpperCase()}: "${l.text}"`);
}

export function castLines(sh) {
  return sh.chars.filter(c => c.desc && c.desc.trim()).map(c => `${c.name}: ${c.desc.trim()}`);
}

// The structured prompt: readable by a person, easy for an agent to split into parts.
export function shotPrompt(P, sh, i) {
  const ar = aspectOf(P), fr = framing(sh, 0, ar), frEnd = framing(sh, sh.duration, ar), L = [];
  L.push(`SHOT ${i + 1}: ${sh.name} (${sh.duration}s, ${P.aspect})`);
  L.push(`FRAMING: ${fr.text}.${frEnd.sizeKey !== fr.sizeKey ? " Ends as a " + frEnd.size.toLowerCase() + "." : ""}`);
  L.push(`CAMERA: ${cameraMove(sh)}`);
  const cast = castLines(sh);
  if (cast.length) { L.push("CAST:"); cast.forEach(c => L.push("- " + c)); }
  L.push("BLOCKING:");
  sh.chars.forEach(c => L.push("- " + blockingLine(sh, c, ar)));
  if (!sh.chars.length) L.push("- No actors in this shot.");
  if (sh.props.length) L.push(`SET: ${sh.props.map(p => p.label).join(", ")}.`);
  const dl = dialogueLines(sh);
  if (dl.length) { L.push("DIALOGUE:"); dl.forEach(d => L.push("- " + d)); }
  if (sh.script.trim()) L.push("ACTION NOTES:", sh.script.trim());
  if (sh.look.trim()) L.push(`LOOK: ${sh.look.trim()}`);
  L.push("", "ONE-PARAGRAPH PROMPT:", paragraphPrompt(P, sh));
  return L.join("\n");
}

// The same direction as one flowing paragraph, for models that want natural language.
export function paragraphPrompt(P, sh) {
  const ar = aspectOf(P), fr = framing(sh, 0, ar);
  const cast = castLines(sh).map(c => c.replace(": ", " is ") + ".");
  const says = (sh.lines || []).map(l => `${l.who || "A voice"} says: "${l.text}"`);
  return [
    sh.look.trim() && sh.look.trim().replace(/\.?$/, "."), fr.text + ".", cameraMove(sh), ...cast,
    ...sh.chars.map(c => blockingLine(sh, c, ar).replace(": ", " ")),
    ...says, sh.props.length ? `The set includes ${sh.props.map(p => p.label.toLowerCase()).join(", ")}.` : ""
  ].filter(Boolean).join(" ");
}

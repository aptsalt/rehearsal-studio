// Director's notes in plain words, applied to one shot. Rule based: it understands a fixed set of phrases
// (see NOTE_EXAMPLES) and reports anything it could not act on. Agents with their own language model can
// skip this and edit the shot data directly.
import {LENSES, LIMIT, clamp, r1, r2, rad} from "./util.js";
import {camAt, aimAt, charPos, held, setKey, sampler, retime, clearMoves, dedupeKeys} from "./sampling.js";
import {applyFraming, SHOT_SIZES} from "./camera.js";

export const NOTE_EXAMPLES = [
  "Asha enters from the left", "Ravi walks to the table", "Asha walks slower", "Ravi sits at 2s", "Asha faces the camera", "Ravi exits right",
  "close-up on Ravi", "wide shot", "camera lower", "camera closer", "push in", "pull back", "orbit left 40", "pan right", "use 50mm",
  "handheld", "locked off", "dutch angle", "low angle", "overhead", "camera follows Asha", "make the shot 6 seconds long"
];

const POSE_WORDS = [
  ["sit", /\b(sits?( down)?|seated|takes? a seat)\b/], ["stand", /\b(stands?( up)?|gets? up|rises?)\b/], ["crouch", /\b(crouch(es)?|ducks?)\b/], ["kneel", /\bkneels?\b/],
  ["lie", /\b(lies? down|lays? down|on the floor)\b/], ["point", /\bpoints?\b/], ["wave", /\bwaves?\b/], ["armsup", /\b(arms? up|hands up|raises? (his |her |their )?(arms|hands))\b/],
  ["talk", /\b(talks?|gestur\w+)\b/], ["carry", /\b(carr(y|ies)|holds?(?! still)|picks? up)\b/]
];
const CAMERA_WORDS = /\b(camera|cam|lens|shot|angle|handheld|hand-held|shaky|dutch|canted|tripod|locked|static|close-?up|closeup|wide|wider|medium|master|zoom|push|pull|dolly|orbit|arc|pan|overhead|bird|top-?down|framing|mm)\b|\d{2,3}\s*mm/;
// An actor acting towards the camera ("Ravi faces the camera") is a note for the actor, not for the camera.
const TO_CAMERA = /\b(faces?|looks? at|looking at|turns? to(?:wards?)?|(?:walks?|moves?|goes|crosses|runs?|steps?)\s+(?:over\s+|up\s+|across\s+)?to(?:wards?)?)\s+(?:the\s+)?camera\b/;

// Change a shot's length. Keys past the new end are pulled back to it.
export function setDuration(sh, seconds) {
  const v = Math.round(seconds * 2) / 2, D = clamp(Number.isFinite(v) ? v : 5, 1, 60);
  sh.duration = D;
  for (const ks of [sh.cam.keys, sh.aim.keys, ...sh.chars.map(c => c.keys)]) { ks.forEach(k => { k.t = Math.min(k.t, D); }); dedupeKeys(ks); }
  (sh.lines || []).forEach(l => { l.t = Math.min(l.t, D); });
  return D;
}

export function applyNote(P, shotIndex, text, time, ar) {
  const sh = P.shots[shotIndex], changes = [], unknown = [];
  if (!sh) return {changes, unknown: [String(text)]};
  const now = clamp(time || 0, 0, sh.duration);
  const clauses = String(text || "").split(/[.;\n]+|\s+and then\s+|\s+then\s+/i).map(s => s.trim()).filter(Boolean);

  for (const raw of clauses) {
    const c = " " + raw.toLowerCase().replace(/[’']/g, "'") + " ", before = changes.length, D = sh.duration;
    const found = sh.chars.map(a => ({a, at: c.indexOf(" " + a.name.toLowerCase())})).filter(f => f.at >= 0).sort((p, q) => p.at - q.at);
    const actor = found[0] && found[0].a, other = found[1] && found[1].a;
    const tm = /\bat (\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?)?\b/.exec(c), at = tm ? clamp(+tm[1], 0, D) : now;
    const by = (/\bby (\d+(?:\.\d+)?)/.exec(c) || [])[1];
    const say = s => changes.push(s);

    // ----- shot length -----
    const dm = /(\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?)\s*(?:long|shot)/.exec(c) || /(?:length|duration|lasts?|make (?:it|the shot))\D{0,14}(\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?)/.exec(c);
    if (dm) say(`Shot length set to ${setDuration(sh, +dm[1])}s.`);
    else if (/\bshot\b/.test(c) && /\blonger\b/.test(c)) say(`Shot length set to ${setDuration(sh, D + 1)}s.`);
    else if (/\bshot\b/.test(c) && /\bshorter\b/.test(c)) say(`Shot length set to ${setDuration(sh, D - 1)}s.`);

    if (!dm && CAMERA_WORDS.test(c) && !(actor && TO_CAMERA.test(c))) {
      // ----- camera -----
      const ck = sh.cam.keys, camSample = sampler(sh, {type: "cam"});
      const endKey = () => { setKey(ck, sh.duration, {}, camSample); return ck[ck.length - 1]; };
      const mm = /(\d{2,3})\s*mm/.exec(c);
      if (mm) { const v = clamp(+mm[1], 10, 200); ck.forEach(k => { k.lens = v; }); say(`Lens set to ${v}mm.`); }
      else if (/\b(wider|wide) lens\b/.test(c)) { ck.forEach(k => { k.lens = [...LENSES].reverse().find(l => l < k.lens - 0.5) || LENSES[0]; }); say(`Lens widened to ${ck[0].lens}mm.`); }
      else if (/\b(longer|tighter|telephoto) lens\b|\btelephoto\b/.test(c)) { ck.forEach(k => { k.lens = LENSES.find(l => l > k.lens + 0.5) || LENSES[LENSES.length - 1]; }); say(`Lens lengthened to ${ck[0].lens}mm.`); }

      const size = /\bmedium close/.test(c) ? "mcu" : /\b(close-?up|closeup)\b/.test(c) ? "close" : /\bmedium\b/.test(c) ? "medium" : /\bfull shot\b/.test(c) ? "full" : /\b(wide shot|wide|master)\b/.test(c) && !/\bwide lens\b/.test(c) ? "wide" : null;
      if (size) { const f = applyFraming(sh, at, size, ar, actor && actor.id); if (f) say(`${SHOT_SIZES[size]} on ${f.name} at ${at.toFixed(1)}s.`); }
      else if (actor && /\b(follows?|following|tracks?|tracking|stays? on|keep on)\b/.test(c)) { sh.aim.mode = "char"; sh.aim.charId = actor.id; say(`Camera follows ${actor.name}.`); }

      if (/\b(handheld|hand-held|shaky)\b/.test(c)) { sh.cam.shake = /\b(very|lot|heavy)\b/.test(c) ? 0.9 : /\b(slight|little|subtle)/.test(c) ? 0.25 : 0.5; say(`Handheld shake set to ${sh.cam.shake}.`); }
      if (/\b(steady|tripod|no shake)\b|locked[- ]off/.test(c)) { sh.cam.shake = 0; say("Camera steadied."); }
      if (/\bstatic\b|locked[- ]off|\b(no|don't|do not) move\b/.test(c)) { clearMoves(ck); say("Camera movement removed."); }
      if (/\b(dutch|canted)\b/.test(c)) { sh.cam.roll = clamp(+((/(\d+)\s*(?:°|deg)/.exec(c) || [])[1] || 12), -45, 45); say(`Dutch tilt set to ${sh.cam.roll}°.`); }
      else if (/\b(level|straighten|no dutch)\b/.test(c)) { sh.cam.roll = 0; say("Horizon levelled."); }

      if (/\blow angle\b/.test(c)) { ck.forEach(k => { k.h = 0.5; }); say("Low angle: camera at 0.5 m."); }
      else if (/\bhigh angle\b/.test(c)) { ck.forEach(k => { k.h = 2.6; }); say("High angle: camera at 2.6 m."); }
      else if (/\beye[- ]level\b/.test(c)) { ck.forEach(k => { k.h = 1.5; }); say("Eye level: camera at 1.5 m."); }
      else if (/\b(overhead|top-?down|bird)/.test(c)) { ck.forEach(k => { const a = aimAt(sh, k.t); k.x = r2(a.x); k.y = r2(clamp(a.y + 0.4, -LIMIT.y, LIMIT.y)); k.h = 5; }); say("Overhead: camera 5 m above the subject."); }
      else if (/\blower\b/.test(c)) { const d = +by || 0.4; ck.forEach(k => { k.h = r2(clamp(k.h - d, 0.2, 6)); }); say(`Camera lowered by ${d} m.`); }
      else if (/\b(higher|raise|raised)\b/.test(c)) { const d = +by || 0.4; ck.forEach(k => { k.h = r2(clamp(k.h + d, 0.2, 6)); }); say(`Camera raised by ${d} m.`); }

      const toward = (k, f) => { const a = aimAt(sh, k.t); k.x = r2(clamp(a.x + (k.x - a.x) * f, -LIMIT.x, LIMIT.x)); k.y = r2(clamp(a.y + (k.y - a.y) * f, -LIMIT.y, LIMIT.y)); };
      if (/\b(push(es)? in|dolly in|moves? in|tracks? in)\b/.test(c)) { toward(endKey(), 0.6); say("Push in added: the camera ends 40% closer."); }
      else if (/\b(pulls? (back|out)|dolly out|dolly back)\b/.test(c)) { toward(endKey(), 1.6); say("Pull back added: the camera ends 60% further away."); }
      else if (/\b(closer|nearer|tighter)\b/.test(c) && !/lens/.test(c)) { ck.forEach(k => toward(k, 0.75)); say("Camera moved 25% closer."); }
      else if (/\b(further|farther|back up|move back|wider)\b/.test(c) && !/lens/.test(c)) { ck.forEach(k => toward(k, 1.3)); say("Camera moved 30% further back."); }

      const om = /\b(orbit|arc|circle)s?\b/.test(c);
      if (om) {
        const angle = +((/(\d+)/.exec(c.replace(/\d+\s*mm/, "")) || [])[1] || 40), left = !/\bright\b/.test(c), k = endKey(), a = aimAt(sh, sh.duration);
        const o = Math.atan2(k.y - a.y, k.x - a.x) + (left ? 1 : -1) * rad(angle), d = Math.hypot(k.x - a.x, k.y - a.y);
        k.x = r2(clamp(a.x + d * Math.cos(o), -LIMIT.x, LIMIT.x)); k.y = r2(clamp(a.y + d * Math.sin(o), -LIMIT.y, LIMIT.y));
        say(`Camera arcs ${left ? "left" : "right"} ${angle}° around the subject.`);
      }
      const pm = /\bpans? (left|right)\b/.exec(c);
      if (pm) {
        const a0 = aimAt(sh, 0), c1 = camAt(sh, sh.duration), turn = (pm[1] === "right" ? 1 : -1) * rad(25);
        const yaw = Math.atan2(a0.y - c1.y, a0.x - c1.x) + turn, d = Math.hypot(a0.x - c1.x, a0.y - c1.y);
        sh.aim.mode = "point"; sh.aim.h = r2(a0.h);
        sh.aim.keys = [{t: 0, x: r2(a0.x), y: r2(a0.y)}, {t: sh.duration, x: r2(clamp(c1.x + d * Math.cos(yaw), -LIMIT.x, LIMIT.x)), y: r2(clamp(c1.y + d * Math.sin(yaw), -LIMIT.y, LIMIT.y))}];
        say(`Camera pans ${pm[1]} about 25°.`);
      }
      const zm = /\bzooms? (in|out)\b/.exec(c);
      if (zm) { const k = endKey(); k.lens = Math.round(clamp(k.lens * (zm[1] === "in" ? 1.6 : 0.625), 10, 200)); say(`Zoom ${zm[1]} added: ends at ${k.lens}mm.`); }
    } else if (!dm && actor) {
      // ----- one actor -----
      const keys = actor.keys, sel = {type: "char", id: actor.id}, samp = sampler(sh, sel), here = charPos(actor, at);
      const side = (/\b(left|right|back|front)\b/.exec(c) || [])[1];
      const edge = (s, p) => s === "left" ? {x: -6.4, y: p.y} : s === "right" ? {x: 6.4, y: p.y} : s === "back" ? {x: p.x, y: -5.2} : {x: p.x, y: 5.2};

      if (/\b(remove|delete)\b/.test(c)) { sh.chars.splice(sh.chars.indexOf(actor), 1); if (sh.aim.charId === actor.id) { sh.aim.mode = "point"; sh.aim.charId = null; } say(`${actor.name} removed from the shot.`); }
      else if (/\b(enters?|comes? in|walks? in)\b/.test(c)) {
        const first = {...keys[0]}, e = edge(side || "left", first), arrive = r2(clamp(D * 0.6, 0.5, D));
        const rest = keys.filter(k => k.t > arrive + 0.026);
        keys.length = 0;
        keys.push({t: 0, x: e.x, y: r2(e.y), pose: "stand", look: "travel"}, {...first, t: arrive}, ...rest);
        say(`${actor.name} enters from the ${side || "left"} and reaches their mark at ${arrive}s.`);
      } else if (/\b(exits?|leaves?|walks? (out|off|away)|storms? (out|off))\b/.test(c)) {
        const start = tm ? at : r2(clamp(Math.max(keys[keys.length - 1].t, D * 0.4), 0, Math.max(0, D - 0.5))), e = edge(side || "right", charPos(actor, start));
        for (let i = keys.length - 1; i > 0; i--) if (keys[i].t > start + 0.026) keys.splice(i, 1);
        setKey(keys, start, {pose: "stand", look: "travel"}, samp);
        setKey(keys, D, {x: e.x, y: r2(e.y), pose: "stand", look: "travel"}, samp);
        say(`${actor.name} exits ${side || "right"}, starting at ${start}s.`);
      } else {
        const mv = /\b(walks?|moves?|goes|crosses|runs?|steps?)\s+(?:over\s+|up\s+|across\s+)?to(?:wards?)?\s+(?:the\s+)?(.+?)\s*$/.exec(c.replace(/\bat \d+(?:\.\d+)?\s*(?:s|secs?|seconds?)?\s*$/, " "));
        if (mv) {
          const what = mv[2].trim(), prop = sh.props.find(p => what.includes(p.label.toLowerCase()));
          let dest = null, label = what;
          const short = (to, gap) => { const dx = to.x - here.x, dy = to.y - here.y, n = Math.hypot(dx, dy) || 1; return {x: to.x - dx / n * Math.min(gap, n), y: to.y - dy / n * Math.min(gap, n)}; };
          if (other) { dest = short(charPos(other, at), 0.9); label = other.name; }
          else if (prop) { dest = short(prop, Math.max(prop.w, prop.d) / 2 + 0.45); label = "the " + prop.label.toLowerCase(); }
          else if (/camera/.test(what)) { dest = short(camAt(sh, at), 1.5); label = "the camera"; }
          else if (/cent(er|re)|middle/.test(what)) dest = {x: 0, y: 0};
          else if (/left/.test(what)) dest = {x: -4, y: here.y};
          else if (/right/.test(what)) dest = {x: 4, y: here.y};
          else if (/back/.test(what)) dest = {x: here.x, y: -3};
          else if (/front/.test(what)) dest = {x: here.x, y: 3};
          if (dest) {
            const dist = Math.hypot(dest.x - here.x, dest.y - here.y), speed = /\bruns?\b/.test(mv[1]) ? 3.5 : 1.3;
            const arrive = r2(clamp(at + Math.max(0.4, dist / speed), 0, D)), prevLook = held(keys, at).look, prevPose = held(keys, at).pose;
            for (let i = keys.length - 1; i > 0; i--) if (keys[i].t > at + 0.026) keys.splice(i, 1);
            setKey(keys, at, {look: "travel", pose: ["sit", "crouch", "kneel", "lie"].includes(prevPose) ? "stand" : prevPose}, samp);
            setKey(keys, arrive, {x: r2(clamp(dest.x, -LIMIT.x, LIMIT.x)), y: r2(clamp(dest.y, -LIMIT.y, LIMIT.y)), look: prevLook === "travel" ? "travel" : prevLook}, samp);
            say(`${actor.name} ${speed > 2 ? "runs" : "walks"} ${r1(dist)} m to ${label}, ${at.toFixed(1)}–${arrive.toFixed(1)}s.`);
          }
        }
        if (/\b(slower|slow down|more slowly|takes? (his|her|their) time)\b/.test(c)) { retime(keys, 1.3, D); say(`${actor.name}'s movement slowed by 30%.`); }
        else if (/\b(faster|quicker|hurr(y|ies)|speeds? up)\b/.test(c)) { retime(keys, 0.75, D); say(`${actor.name}'s movement sped up by 25%.`); }
        if (/\b(stays?( put| still)?|holds? still|doesn't move|stops? moving|freezes?)\b/.test(c) && !mv) { clearMoves(keys); say(`${actor.name} holds position for the whole shot.`); }
        const fm = /\b(faces?|looks? at|looking at|turns? to(?:wards?)?)\s+(?:the\s+)?(\w+)/.exec(c);
        if (fm) {
          const look = /^cam/.test(fm[2]) ? "cam" : other ? other.id : null;
          if (look) { setKey(keys, at, {look}, samp); say(`${actor.name} faces ${look === "cam" ? "the camera" : other.name} from ${at.toFixed(1)}s.`); }
        }
        if (!mv) for (const [pose, re] of POSE_WORDS) if (re.test(c)) { setKey(keys, at, {pose}, samp); say(`${actor.name}: ${pose} from ${at.toFixed(1)}s.`); break; }
      }
    }
    if (changes.length === before) unknown.push(raw);
  }
  return {changes, unknown};
}

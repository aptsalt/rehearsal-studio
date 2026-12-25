// Script to first-pass blocking. Rule based, no model needed: it reads "NAME: line" dialogue and plain
// action lines, then lays out a wide shot for action and a single on each speaker. It is a starting point
// for a director or an agent to correct, not a finished plan.
import {SCHEMA, TAPE, uid, clamp, r2, lineSeconds, titleCase} from "./util.js";
import {sanitizeProject} from "./project.js";
import {otsCamera} from "./camera.js";

const ACTIONS = [
  ["enter", /\b(enters?|walks? in|comes? in|arrives?|steps? in(side)?|bursts? in)\b/i],
  ["exit", /\b(exits?|leaves?|walks? (out|away|off)|storms? (out|off)|runs? (out|away|off))\b/i],
  ["sit", /\b(sits?|takes? a seat)\b/i], ["stand", /\b(stands?( up)?|gets? up|rises?)\b/i], ["kneel", /\bkneels?\b/i], ["crouch", /\b(crouch(es)?|ducks?|hides?)\b/i],
  ["lie", /\b(lies? down|collapses?|falls? (down|to the floor))\b/i], ["point", /\bpoints?\b/i], ["wave", /\bwaves?\b/i], ["armsup", /\b(raises? (his|her|their) (hands|arms)|hands up)\b/i],
  ["carry", /\b(carries|carrying|picks? up|holds?|holding)\b/i]
];

export function parseScript(text) {
  const raw = String(text || "").split(/\r?\n/).map(l => l.trim()), beats = [];
  let heading = "";
  const caps = l => /^[A-Z][A-Z0-9 .'-]{0,22}$/.test(l) && l.split(/\s+/).length <= 3;
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (!line) continue;
    if (/^(INT\.|EXT\.|INT\/EXT)/i.test(line)) { heading = heading || line; continue; }
    const m = /^([A-Za-z][A-Za-z0-9'. -]{0,22}?)\s*(?:\([^)]*\))?\s*:\s*(.+)$/.exec(line);
    if (m && m[1].split(/\s+/).length <= 3) { beats.push({type: "line", who: titleCase(m[1].trim()), text: m[2].trim()}); continue; }
    if (caps(line) && raw[i + 1] && !caps(raw[i + 1])) {       // screenplay layout: name on its own line
      let j = i + 1;
      if (/^\(.*\)$/.test(raw[j]) && raw[j + 1]) j++;
      beats.push({type: "line", who: titleCase(line), text: raw[j]}); i = j; continue;
    }
    beats.push({type: "action", text: line});
  }
  return {heading, beats};
}

export function draftFromScript(text, opts) {
  opts = opts || {};
  const {heading, beats} = parseScript(text);
  const names = [];
  beats.forEach(b => { if (b.type === "line" && !names.includes(b.who)) names.push(b.who); });
  if (!names.length) names.push("Actor 1");
  const n = names.length, ids = names.map(() => uid());
  const state = names.map((nm, i) => ({
    x: n === 1 ? 0 : r2(-((n - 1) * 1.8) / 2 + i * 1.8), y: n > 2 ? r2(0.5 - 0.6 * Math.sin(Math.PI * i / (n - 1))) : 0.4, pose: "stand", on: true
  }));
  const home = state.map(s => ({x: s.x, y: s.y}));
  const centre = {x: r2(home.reduce((a, s) => a + s.x, 0) / n), y: 0.4};
  const nearest = i => { let b = -1, bd = 1e9; state.forEach((s, j) => { if (j !== i && s.on) { const d = Math.hypot(s.x - state[i].x, s.y - state[i].y); if (d < bd) { bd = d; b = j; } } }); return b; };
  const lookOf = i => { const j = nearest(i); return j < 0 ? "cam" : ids[j]; };
  const chars = over => names.map((nm, i) => ({id: ids[i], name: nm, color: TAPE[i % TAPE.length], desc: "", keys: (over && over[i]) || [{t: 0, x: state[i].x, y: state[i].y, pose: state[i].pose, look: lookOf(i)}]}));
  const who = t => { const low = t.toLowerCase(); const i = names.findIndex(nm => new RegExp("\\b" + nm.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b").test(low)); return i; };
  const shots = [];
  let lastSpeaker = 0;

  const actionShot = lines => {
    const textAll = lines.join(" "), words = textAll.split(/\s+/).length, D = clamp(Math.round((words / 3 + 2) * 2) / 2, 3, 8), over = {}, came = {}, left = {};   // came, left: each actor's arrival key and exit start key in this shot, so their other poses land in order
    for (const line of lines) {
      let i = who(line); if (i < 0) i = lastSpeaker;
      const s = state[i], keys = over[i] || [{t: 0, x: s.x, y: s.y, pose: s.pose, look: lookOf(i)}];
      for (const [act, re] of ACTIONS) {
        if (!re.test(line)) continue;
        if (act === "enter") { keys[0] = {t: 0, x: -6.2, y: -1.8, pose: "stand", look: "travel"}; s.x = home[i].x; s.y = home[i].y; s.on = true; s.pose = "stand"; came[i] = {t: r2(D * 0.7), x: s.x, y: s.y, pose: "stand", look: lookOf(i)}; keys.push(came[i]); }
        else if (act === "exit") { left[i] = {t: r2(D * 0.25), x: s.x, y: s.y, pose: "stand", look: "travel"}; keys.push(left[i], {t: D, x: 6.6, y: -1.8, pose: "stand", look: "travel"}); s.x = 6.6; s.y = -1.8; s.on = false; s.pose = "stand"; }
        else if (left[i]) { if (!came[i]) keys.push({t: r2(D * 0.12), x: left[i].x, y: left[i].y, pose: act, look: keys[0].look}); }   // the pose happens before the walk out; they still leave standing
        else if (came[i]) { came[i].pose = act; s.pose = act; }                                                               // the pose happens on arrival
        else { keys.push({t: r2(D * 0.5), x: s.x, y: s.y, pose: act, look: keys[keys.length - 1].look}); s.pose = act; }
      }
      over[i] = keys;
    }
    shots.push({
      id: uid(), name: textAll.split(/\s+/).slice(0, 5).join(" "), duration: D, script: lines.join("\n"), look: "", chars: chars(over), props: [], lines: [], takes: [],
      cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: centre.x, y: 5.4, h: 1.5, lens: 24}]}, aim: {mode: "point", charId: null, h: 1.1, lift: 0, keys: [{t: 0, x: centre.x, y: centre.y}]}
    });
  };

  const lineShot = (i, texts) => {
    const s = state[i], j = nearest(i), lines = [];
    let t = 0.3;
    for (const tx of texts) { lines.push({t: r2(t), who: names[i], text: tx}); t += lineSeconds(tx) + 0.3; }
    const D = clamp(Math.ceil((t + 0.3) * 2) / 2, 2, 60);
    const pos = j >= 0 ? otsCamera(s, state[j], {x: centre.x, y: 9}) : {x: s.x, y: r2(s.y + 2.2)};
    const over = {}; over[i] = [{t: 0, x: s.x, y: s.y, pose: s.pose === "stand" ? "talk" : s.pose, look: lookOf(i)}];
    shots.push({
      id: uid(), name: `${names[i]}: ${texts[0].split(/\s+/).slice(0, 4).join(" ")}`, duration: D, script: "", look: "", chars: chars(over), props: [], lines, takes: [],
      cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: pos.x, y: pos.y, h: 1.5, lens: 50}]}, aim: {mode: "char", charId: ids[i], h: 1.3, lift: 0.1, keys: [{t: 0, x: s.x, y: s.y}]}
    });
    lastSpeaker = i;
  };

  if (!beats.length || beats[0].type === "line") {            // open on a master so the viewer knows the room
    shots.push({
      id: uid(), name: "Establishing wide", duration: 3, script: "", look: "", chars: chars(), props: [], lines: [], takes: [],
      cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: centre.x, y: 5.4, h: 1.5, lens: 24}]}, aim: {mode: "point", charId: null, h: 1.1, lift: 0, keys: [{t: 0, x: centre.x, y: centre.y}]}
    });
  }
  for (let b = 0; b < beats.length;) {
    if (beats[b].type === "action") { const group = []; while (b < beats.length && beats[b].type === "action") group.push(beats[b++].text); actionShot(group); }
    else { const i = names.indexOf(beats[b].who), group = []; while (b < beats.length && beats[b].type === "line" && beats[b].who === names[i]) group.push(beats[b++].text); lineShot(i, group); }
  }
  return sanitizeProject({schema: SCHEMA, title: opts.title || (heading ? titleCase(heading) : "Drafted scene"), aspect: opts.aspect || "16:9", shots});
}

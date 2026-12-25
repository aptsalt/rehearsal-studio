// Writes blender/tests/fixtures/takes.json: a small hand-made takes file that follows the
// rehearsal-takes/0.1 contract, so the Blender side can be developed and smoke-tested without the Node CLI.
// Joints come from src/core/figure.js so the figures match the app. Positions and cameras are written by hand here.
//
//   node blender/tests/make_fixture.mjs
import {writeFileSync, mkdirSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {joints, STICK_LINES} from "../../src/core/figure.js";

const here = dirname(fileURLToPath(import.meta.url));
const fps = 12, duration = 5, frames = Math.round(duration * fps) + 1;
const r3 = v => Math.round(v * 1000) / 1000;
const lerp = (a, b, u) => a + (b - a) * u;
const ease = u => u * u * (3 - 2 * u);

// Asha walks in from screen-left and stops at the table. Ravi sits at the right of the table, then stands.
function asha(t) {
  const u = Math.min(1, t / 3), from = {x: -4, y: 1.2}, to = {x: -0.9, y: 0.6};
  const x = lerp(from.x, to.x, u), y = lerp(from.y, to.y, u), len = Math.hypot(to.x - from.x, to.y - from.y);
  const moving = t < 3;
  return {x, y, face: moving ? Math.atan2(to.y - from.y, to.x - from.x) : Math.atan2(0.5 - y, 1.6 - x),
    pose: moving ? "stand" : "talk", moving, speed: moving ? len / 3 : 0, dist: len * u};
}
function ravi(t) {
  return {x: 1.6, y: 0.5, face: Math.PI, pose: t < 3.5 ? "sit" : "stand", moving: false, speed: 0, dist: 0};
}

function actor(id, name, color, at) {
  const out = [];
  for (let i = 0; i < frames; i++) {
    const t = i / fps, st = at(t), J = joints(st, t), jj = {};
    for (const k of Object.keys(J)) jj[k] = J[k].map(r3);
    out.push({x: r3(st.x), y: r3(st.y), facing: r3(st.face), pose: st.pose, joints: jj});
  }
  return {id, name, color, frames: out};
}

function camera(id, name, at) {
  const out = [];
  for (let i = 0; i < frames; i++) { const c = at(i / fps); for (const k of Object.keys(c)) c[k] = r3(c[k]); out.push(c); }
  return {id, name, frames: out};
}

const baked = {
  frames,
  props: [
    {label: "Table", x: 0.3, y: 0.5, w: 1.2, d: 0.8, h: 0.75, rot: 0},
    {label: "Door", x: -5.2, y: -2.2, w: 0.9, d: 0.1, h: 2, rot: 90}
  ],
  actors: [actor("a1", "Asha", "#d9534f", asha), actor("a2", "Ravi", "#3b82c4", ravi)],
  limbs: STICK_LINES,
  cameras: [
    // A: front master at positive y, slow push in.
    camera("A", "Master", t => { const u = ease(t / duration); return {x: 0, y: lerp(7.5, 6, u), h: 1.5, tx: -0.4, ty: 0.5, th: 1.0, roll: 0, lens: 28}; }),
    // B: over Ravi's side onto Asha, tighter lens, small arc.
    camera("B", "Asha close", t => { const u = ease(t / duration), a = asha(t); return {x: lerp(2.6, 2.1, u), y: lerp(2.4, 2.9, u), h: 1.45, tx: a.x, ty: a.y, th: 1.4, roll: 0, lens: 50}; })
  ],
  cuts: [{t: 0, camera: "A"}, {t: 2.5, camera: "B"}]
};

const file = {
  schema: "rehearsal-takes/0.1",
  shotId: "fixture", shotName: "Fixture: Asha walks to the table", aspect: "16:9", fps, width: 640, height: 360, duration,
  takes: [{
    id: "T01", label: "Wide master, then Asha close", why: "Shows the walk in full, then cuts in when she starts to talk.", score: 0.8,
    parts: {setup: "Master and single", move: "Slow push in", cuts: "One cut at 2.5 s", blocking: "as blocked"},
    shot: {},
    baked,
    media: {cameras: {A: null, B: null}, cut: null, sheet: null, blend: null},
    review: {verdict: null, note: "", by: ""},
    picked: false
  }]
};

const out = join(here, "fixtures", "takes.json");
mkdirSync(dirname(out), {recursive: true});
writeFileSync(out, JSON.stringify(file) + "\n");
console.log("wrote", out, frames, "frames");

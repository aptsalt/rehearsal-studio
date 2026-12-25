// Shared constants and small helpers. No DOM, no dependencies: runs in the browser and in Node.

export const SCHEMA = "rehearsal-studio/0.2";

// The stage is a 12 m by 8 m floor centred on 0,0.
// x runs left to right on the plan, y runs back to front (toward the usual camera side), h is height.
export const STAGE = {w: 12, d: 8};
export const LIMIT = {x: STAGE.w / 2 + 1.5, y: STAGE.d / 2 + 1.5};

export const TAPE = ["#e03131", "#1c7ed6", "#2f9e44", "#f08c00", "#9c36b5", "#0c8599"];
export const LENSES = [14, 18, 24, 28, 35, 50, 85, 135];
export const ASPECTS = ["16:9", "9:16", "1:1", "4:3", "2.39:1"];

export const POSES = {
  stand: {label: "Stand", state: "standing", verb: "stands"},
  sit: {label: "Sit", state: "seated", verb: "sits down"},
  crouch: {label: "Crouch", state: "crouched", verb: "crouches"},
  kneel: {label: "Kneel", state: "kneeling", verb: "kneels"},
  lie: {label: "Lie down", state: "lying on the floor", verb: "lies down"},
  talk: {label: "Talk", state: "gesturing while talking", verb: "gestures while talking"},
  point: {label: "Point", state: "pointing", verb: "points"},
  wave: {label: "Wave", state: "waving", verb: "waves"},
  armsup: {label: "Arms up", state: "with both arms raised", verb: "raises both arms"},
  carry: {label: "Carry", state: "carrying something in both hands", verb: "carries something in both hands"}
};
export const LOW_POSES = ["sit", "crouch", "kneel"];

export const PROP_KINDS = {Table: [1.4, 0.8, 0.75], Chair: [0.5, 0.5, 0.45], Door: [0.9, 0.1, 2.0], Wall: [3, 0.12, 2.4], Box: [0.6, 0.6, 0.6], Bed: [2, 1.4, 0.5]};

export const uid = () => Math.random().toString(36).slice(2, 8);
export const lerp = (a, b, u) => a + (b - a) * u;
export const ease = u => u * u * (3 - 2 * u);
// How a move gets from one point to the next. Stored on the key that ends the segment as `e`.
export const EASES = {linear: "Steady", in: "Speed up", out: "Slow down", inout: "Speed up, then slow down"};
export const shapeU = (u, e) => e === "in" ? u * u : e === "out" ? 1 - (1 - u) * (1 - u) : e === "inout" ? ease(u) : u;
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const r1 = v => Math.round(v * 10) / 10;
export const r2 = v => Math.round(v * 100) / 100;
export const deg = a => a * 180 / Math.PI;
export const rad = a => a * Math.PI / 180;
export const wrap = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

export function aspectOf(P) {
  const [a, b] = String((P && P.aspect) || "16:9").split(":").map(Number);
  return a > 0 && b > 0 ? a / b : 16 / 9;
}

// Rough speaking time for a line, at about 2.6 words a second.
export function lineSeconds(text) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
  return clamp(r1(words / 2.6 + 0.4), 0.8, 12);
}

export const titleCase = s => String(s).toLowerCase().replace(/(^|[\s'-])([a-z])/g, (m, a, b) => a + b.toUpperCase());

// Creating and validating scenes. sanitizeProject accepts any earlier version of the format.
import {SCHEMA, LIMIT, TAPE, POSES, ASPECTS, EASES, uid, clamp} from "./util.js";
import {CAMERA_IDS, MAX_CAMERAS} from "./cameras.js";

export function emptyShot(n) {
  return {
    id: uid(), name: "Shot " + n, duration: 5, script: "", look: "", coverageOf: null,
    chars: [{id: uid(), name: "Actor 1", color: TAPE[0], desc: "", keys: [{t: 0, x: 0, y: 0, pose: "stand", look: "cam"}]}],
    props: [], lines: [], takes: [], cameras: [], cuts: [],
    cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: 0, y: 5, h: 1.5, lens: 35}]},
    aim: {mode: "point", charId: null, h: 1.3, lift: 0, keys: [{t: 0, x: 0, y: 0}]}
  };
}

export function emptyProject(aspect) {
  return {schema: SCHEMA, title: "Untitled scene", aspect: aspect || "16:9", example: false, shots: [emptyShot(1)]};
}

export function exampleProject() {
  const asha = uid(), ravi = uid();
  const table = () => ({id: uid(), label: "Table", x: 0.2, y: 0.5, w: 1.2, d: 0.8, h: 0.75, rot: 0});
  return {
    schema: SCHEMA, title: "The offer", aspect: "16:9", example: true,
    shots: [{
      id: uid(), name: "Asha walks in", duration: 5, coverageOf: null,
      script: "Example scene.\nAsha comes in and stops at the table.", look: "",
      chars: [
        {id: asha, name: "Asha", color: TAPE[0], desc: "", keys: [{t: 0, x: -4.6, y: -2.2, pose: "stand", look: "travel"}, {t: 3.5, x: -0.9, y: 0.5, pose: "talk", look: ravi}]},
        {id: ravi, name: "Ravi", color: TAPE[1], desc: "", keys: [{t: 0, x: 1.3, y: 0.5, pose: "sit", look: asha}]}
      ],
      props: [table(), {id: uid(), label: "Door", x: -5.2, y: -2.2, w: 0.9, d: 0.1, h: 2, rot: 90}],
      lines: [{t: 3.6, who: "Asha", text: "You said the offer was real."}], takes: [],
      cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: 0.8, y: 5.6, h: 1.5, lens: 35}, {t: 5, x: 0.2, y: 3.4, h: 1.4, lens: 35}]},
      aim: {mode: "point", charId: null, h: 1.1, lift: 0, keys: [{t: 0, x: 0.2, y: 0.5}]}
    }, {
      id: uid(), name: "Ravi answers", duration: 4, coverageOf: null,
      script: "Example scene.\nRavi stands as he answers.", look: "",
      chars: [
        {id: asha, name: "Asha", color: TAPE[0], desc: "", keys: [{t: 0, x: -0.9, y: 0.5, pose: "stand", look: ravi}]},
        {id: ravi, name: "Ravi", color: TAPE[1], desc: "", keys: [{t: 0, x: 1.3, y: 0.5, pose: "sit", look: asha}, {t: 2.5, x: 1.3, y: 0.5, pose: "stand", look: asha}]}
      ],
      props: [table()],
      lines: [{t: 0.4, who: "Ravi", text: "It was. Yesterday."}], takes: [],
      cam: {ease: true, roll: 0, shake: 0, keys: [{t: 0, x: -0.7, y: 1.9, h: 1.25, lens: 50}]},
      aim: {mode: "char", charId: ravi, h: 1.2, lift: 0, keys: [{t: 0, x: 1.3, y: 0.5}]}
    }]
  };
}

// A take is an https link, or a file the local studio server wrote beside the scene ("media/...", no "..").
// Kind "previs" is the Blender playblast of the take in use (src/core/takes.js): shown for reference, never cut into the film.
export const TAKE_KINDS = ["clip", "still", "voice", "cut", "previs"];
export function takeUrlOk(u) {
  return typeof u === "string" && (/^https:\/\//.test(u) || /^media\/[\w\-./]+$/.test(u) && !u.includes(".."));
}

// How many of each thing a scene can hold. sanitizeProject cuts a longer list, so nothing may be added past these:
// saving refuses it (mcp/store.js), and the app says so before it adds one.
export const LIMITS = {shots: 300, chars: 12, props: 40, lines: 60, cuts: 200};
const NOUN = {chars: "actors", props: "props", lines: "lines", cuts: "cuts"};
export const limitText = (kind, name) => kind === "shots" ? `A scene holds at most ${LIMITS.shots} shots. Delete one first, or start another scene file.` : `Shot "${name}" can hold at most ${LIMITS[kind]} ${NOUN[kind]}. Remove one first, or split the shot.`;
// What is wrong with a scene whose lists are too long, or "" when they all fit.
export function overLimit(P) {
  if (!P || !Array.isArray(P.shots)) return "";
  if (P.shots.length > LIMITS.shots) return limitText("shots");
  // Entries that are not objects are dropped on loading anyway, so they do not count.
  for (const s of P.shots) for (const k in NOUN) if (s && Array.isArray(s[k]) && s[k].filter(x => x && typeof x === "object").length > LIMITS[k]) return limitText(k, String(s.name || "").slice(0, 60));
  return "";
}

// Cuts may only point at cameras the shot has, inside the shot, one per moment.
function finishShot(sh) {
  const ids = new Set(["A", ...sh.cameras.map(c => c.id)]), raw = Array.isArray(sh.rawCuts) ? sh.rawCuts : [];
  delete sh.rawCuts;
  for (const c of raw.filter(c => c && typeof c === "object").slice(0, LIMITS.cuts)) {
    if (!ids.has(c.camera) || !Number.isFinite(+c.t)) continue;
    const t = Math.round(clamp(+c.t, 0, sh.duration) * 20) / 20;
    if (!sh.cuts.some(o => Math.abs(o.t - t) < 0.026)) sh.cuts.push({t, camera: c.camera});
  }
  sh.cuts.sort((a, b) => a.t - b.t);
  return sh;
}

// Returns a clean copy. Throws if there are no shots. Unknown fields are dropped, missing ones get defaults.
// At most 40 media entries per shot. The previs in use and picked clips always stay; of the rest the newest are kept
// (entries are appended, so the newest are last). Order is preserved.
export const MAX_TAKES = 40;
export function capTakes(list) {
  if (list.length <= MAX_TAKES) return list;
  const keep = new Set(list.filter(k => k.kind === "previs" || k.pick).slice(-MAX_TAKES));
  for (let i = list.length - 1; i >= 0 && keep.size < MAX_TAKES; i--) keep.add(list[i]);
  return list.filter(k => keep.has(k));
}
export function sanitizeProject(o) {
  if (!o || !Array.isArray(o.shots) || !o.shots.length) throw new Error("No shots found in that scene.");
  const num = (v, d) => Number.isFinite(+v) && v !== null && v !== "" ? +v : d;
  const str = (v, d, max) => typeof v === "string" ? v.slice(0, max || 4000) : d;
  const col = v => /^#[0-9a-f]{6}$/i.test(v) ? v : TAPE[0];
  return {
    schema: SCHEMA, title: str(o.title, "Untitled scene", 80),
    aspect: ASPECTS.includes(o.aspect) ? o.aspect : "16:9", example: !!o.example, channel: str(o.channel, "", 40),
    shots: o.shots.slice(0, LIMITS.shots).map((s, i) => {
      s = s || {};
      const D = clamp(num(s.duration, 5), 1, 60);
      const keys = (ks, extra) => {
        const a = (Array.isArray(ks) ? ks : []).filter(k => k && typeof k === "object").map(k => ({
          t: clamp(num(k.t, 0), 0, D), x: clamp(num(k.x, 0), -LIMIT.x, LIMIT.x), y: clamp(num(k.y, 0), -LIMIT.y, LIMIT.y), ...extra(k),
          ...(EASES[k.e] ? {e: k.e} : {})
        })).sort((p, q) => p.t - q.t);
        if (!a.length) a.push({t: 0, x: 0, y: 0, ...extra({})});
        a[0].t = 0;
        return a;
      };
      const cam = s.cam || {}, aim = s.aim || {};
      const camOf = c => ({
        ease: c.ease !== false, roll: clamp(num(c.roll, 0), -45, 45), shake: clamp(num(c.shake, 0), 0, 1),
        keys: keys(c.keys, k => ({h: clamp(num(k.h, 1.5), 0.1, 6), lens: clamp(num(k.lens, 35), 10, 200)}))
      });
      const aimOf = a => ({
        mode: a.mode === "char" ? "char" : "point", charId: typeof a.charId === "string" ? a.charId : null,
        h: clamp(num(a.h, 1.3), 0, 3), lift: clamp(num(a.lift, 0), -1.5, 1.5), keys: keys(a.keys, k => Number.isFinite(+k.h) && k.h !== null && k.h !== "" ? {h: clamp(+k.h, 0, 6)} : {})
      });
      return finishShot({
        id: str(s.id, uid(), 40), name: str(s.name, "Shot " + (i + 1), 60), duration: D,
        script: str(s.script, ""), look: str(s.look, "", 1000), coverageOf: typeof s.coverageOf === "string" ? s.coverageOf.slice(0, 40) : null,
        chars: (Array.isArray(s.chars) ? s.chars : []).filter(c => c && typeof c === "object").slice(0, LIMITS.chars).map((c, j) => ({
          id: str(c.id, uid(), 40), name: str(c.name, "Actor " + (j + 1), 30) || "Actor " + (j + 1), color: col(c.color), desc: str(c.desc, "", 300),
          keys: keys(c.keys, k => ({pose: POSES[k.pose] ? k.pose : "stand", look: str(k.look, "travel", 40)}))
        })),
        props: (Array.isArray(s.props) ? s.props : []).filter(p => p && typeof p === "object").slice(0, LIMITS.props).map(p => ({
          id: str(p.id, uid(), 40), label: str(p.label, "Prop", 30), x: clamp(num(p.x, 0), -LIMIT.x, LIMIT.x), y: clamp(num(p.y, 0), -LIMIT.y, LIMIT.y),
          w: clamp(num(p.w, 1), 0.1, 12), d: clamp(num(p.d, 1), 0.05, 12), h: clamp(num(p.h, 1), 0.05, 5), rot: num(p.rot, 0)
        })),
        lines: (Array.isArray(s.lines) ? s.lines : []).filter(l => l && typeof l === "object").slice(0, LIMITS.lines).filter(l => typeof l.text === "string" && l.text.trim()).map(l => ({
          t: clamp(num(l.t, 0), 0, D), who: str(l.who, "", 30), text: l.text.slice(0, 400)
        })).sort((a, b) => a.t - b.t),
        takes: capTakes((Array.isArray(s.takes) ? s.takes : []).filter(k => k && takeUrlOk(k.url))).map(k => ({
          url: k.url.slice(0, 600), note: str(k.note, "", 200), target: str(k.target, "", 40),
          kind: TAKE_KINDS.includes(k.kind) ? k.kind : "clip", pick: !!k.pick, camera: CAMERA_IDS.includes(k.camera) ? k.camera : "A"
        })),
        cam: camOf(cam), aim: aimOf(aim), camName: str(s.camName, "", 40),
        cameras: (Array.isArray(s.cameras) ? s.cameras : []).filter(c => c && CAMERA_IDS.includes(c.id) && c.id !== "A")
          .filter((c, j, a) => a.findIndex(o => o.id === c.id) === j).slice(0, MAX_CAMERAS - 1)
          .map(c => ({id: c.id, name: str(c.name, "Camera " + c.id, 40) || "Camera " + c.id, cam: camOf(c.cam || {}), aim: aimOf(c.aim || {})})),
        cuts: [],
        rawCuts: s.cuts
      });
    })
  };
}

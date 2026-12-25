// Writes a takes file for blender/tests/parity_test.py, with the place every joint should land in the picture
// according to the JS core (onScreen). Blender builds the take and must project the same joints to the same place.
// Covers what the plain fixture does not: a rolled, handheld master, coverage cameras, and three picture shapes.
//
//   node blender/tests/make_parity.mjs <out folder>
import {writeFileSync, mkdirSync} from "node:fs";
import {join} from "node:path";
import {exampleProject, sanitizeProject} from "../../src/core/project.js";
import {onScreen} from "../../src/core/camera.js";
import {withCamera, coverageSet, cameraList} from "../../src/core/cameras.js";
import {bakeShot, TAKES_SCHEMA} from "../../src/core/takes.js";

const out = process.argv[2];
if (!out) { console.error("Usage: node blender/tests/make_parity.mjs <out folder>"); process.exit(2); }
mkdirSync(out, {recursive: true});
const fps = 12, files = [];
for (const [aspect, ar] of [["16:9", 16 / 9], ["9:16", 9 / 16], ["2.39:1", 2.39]]) {
  const P = sanitizeProject({...exampleProject(), aspect}), sh = P.shots[0];
  sh.cam.roll = 12; sh.cam.shake = 0.6;
  sh.cameras = coverageSet(sh, ar);
  const shot = sanitizeProject(P).shots[0], baked = bakeShot(P, shot, fps), expect = [];
  for (const cm of cameraList(shot)) {
    const view = withCamera(shot, cm.id);
    for (const i of [0, Math.floor(baked.frames / 2), baked.frames - 1]) for (const a of baked.actors) {
      for (const [joint, p] of Object.entries(a.frames[i].joints)) {
        const s = onScreen(view, Math.min(shot.duration, i / fps), ar, p[0], p[1], p[2]);
        // in or near the picture: far outside it, a millimetre of rounding in the baked data is many percent
        if (s.z > 0.3 && s.u > -0.25 && s.u < 1.25 && s.v > -0.25 && s.v < 1.25) expect.push({camera: cm.id, frame: i, actor: a.id, joint, p, u: s.u, v: s.v});
      }
    }
  }
  const width = ar >= 1 ? 640 : 360, height = 2 * Math.round(width / ar / 2);
  const name = `parity-${aspect.replace(/[:.]/g, "x")}.json`;
  writeFileSync(join(out, name), JSON.stringify({schema: TAKES_SCHEMA, shotId: shot.id, shotName: shot.name, aspect, fps, width, height, duration: shot.duration,
    takes: [{id: "T01", label: "Parity " + aspect, why: "", score: 1, parts: {}, shot, baked, expect, media: null, review: {verdict: null, note: "", by: ""}, picked: false}]}));
  files.push(name);
}
console.log(files.join("\n"));

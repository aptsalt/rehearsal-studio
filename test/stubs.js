import fs from "node:fs";
import path from "node:path";

// A fake Blender: speaks the layout contract (writes <out-dir>/<CAM>.mp4, prints LAYOUT {...}) and records what it was given.
export function stubBlender(dir) {
  const f = path.join(dir, "fake-blender.mjs");
  fs.writeFileSync(f, `#!${process.execPath}
import fs from "node:fs"; import path from "node:path";
const a = process.argv.slice(process.argv.indexOf("--") + 1), opt = k => a[a.indexOf(k) + 1];
const job = JSON.parse(fs.readFileSync(a[1], "utf8")), out = opt("--out-dir"), cams = opt("--cameras").split(","), map = {};
fs.mkdirSync(out, {recursive: true});
for (const c of cams) { map[c] = path.join(out, c + ".mp4"); fs.writeFileSync(map[c], "layout-" + c); }
fs.writeFileSync(path.join(out, "args.json"), JSON.stringify({a, full: process.argv.slice(2), fps: job.fps, w: job.width, h: job.height, take: job.takes.map(t => t.id), frames: job.takes[0].baked.cameras[0].frames.length}));
console.log("LAYOUT " + JSON.stringify(map));
`);
  fs.chmodSync(f, 0o755);
  return f;
}


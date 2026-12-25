import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptOf = html => { const m = /<script>\n([\s\S]*?)<\/script>/.exec(html); assert.ok(m, "the page has one inline script"); return m[1]; };

function build() {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rs-build-")), "app.html");
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "build.js"), "--out", out], {stdio: "pipe"});
  return fs.readFileSync(out, "utf8");
}

test("the single-file build defines every module before it is used, and its core runs", () => {
  const js = scriptOf(build()), defined = new Set();
  // Each `__m.x` that is read must have been assigned earlier in the file.
  for (const m of js.matchAll(/^__m\.(\w+) = |= __m\.(\w+);/gm)) {
    if (m[1]) defined.add(m[1]); else assert.ok(defined.has(m[2]), `module ${m[2]} is used before it is defined`);
  }
  for (const k of ["util", "cameras", "project", "moves", "explore", "paths", "tutorial", "render", "main"]) assert.ok(defined.has(k), k);
  // Everything up to the app's entry point is DOM-free at load, so it must evaluate in plain Node.
  const cut = js.indexOf("// ---- src/app/main.js ----");
  assert.ok(cut > 0);
  const box = {out: null};
  vm.runInNewContext(js.slice(0, cut) + "\nout = {shots: __m.project.sanitizeProject(__m.project.exampleProject()).shots.length, ids: __m.cameras.CAMERA_IDS.length, moves: __m.moves.CAMERA_MOVES.length, options: __m.explore.exploreShot(__m.project.exampleProject(), 0, 16 / 9).length};", box);
  assert.equal(box.out.shots, 2); assert.equal(box.out.ids, 5); assert.ok(box.out.moves > 20); assert.ok(box.out.options > 5);
});

test("the single-file build keeps its policy when opened from disk: its own script runs, nothing is loaded from another site", () => {
  const html = build(), csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  assert.ok(csp && html.indexOf(csp[0]) < html.indexOf("<style>") && html.indexOf(csp[0]) < html.indexOf("<script>"), "the policy comes before anything it governs");
  assert.match(csp[1], /default-src 'none'; script-src 'self' 'unsafe-inline'; /); assert.match(csp[1], /connect-src 'self'/);
  assert.doesNotMatch(html, /<(?:link|script|img)[^>]+(?:src|href)="https?:/);
});

test("the committed dist is the current build", () => {
  const dist = path.join(ROOT, "dist", "rehearsal-studio.html");
  assert.equal(fs.readFileSync(dist, "utf8"), build(), "run npm run build and commit dist/rehearsal-studio.html");
});

test("the build stops when a module imports one that is not built before it", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts", "build.js"), "utf8");
  const dir = fs.mkdtempSync(path.join(ROOT, "scripts", ".buildtest-")), bad = path.join(dir, "build.js");
  try {
    fs.writeFileSync(bad, src.replace('"core/cameras", ', "").replace('path.dirname(fileURLToPath(import.meta.url)), ".."', 'path.dirname(fileURLToPath(import.meta.url)), "..", ".."'));
    assert.throws(() => execFileSync(process.execPath, [bad, "--out", path.join(dir, "x.html")], {stdio: "pipe"}), /imports cameras\.js, which is not built before it/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

// Name and CRC of every file in a zip, read from its central directory (independent of the deflate output).
const zipIndex = buf => {
  let e = buf.length - 22; while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  const out = {}; let p = buf.readUInt32LE(e + 16);
  for (let n = buf.readUInt16LE(e + 10); n > 0; n--) {
    const len = buf.readUInt16LE(p + 28), extra = buf.readUInt16LE(p + 30), note = buf.readUInt16LE(p + 32);
    out[buf.toString("utf8", p + 46, p + 46 + len)] = buf.readUInt32LE(p + 16); p += 46 + len + extra + note;
  }
  return out;
};

test("the committed Blender add-on zip holds the add-on as it is now (run node scripts/pack-addon.js)", async () => {
  const {packAddon} = await import("../scripts/pack-addon.js");
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rs-zip-")), "a.zip");
  packAddon({out});
  assert.deepEqual(zipIndex(fs.readFileSync(path.join(ROOT, "dist", "rehearsal_takes.zip"))), zipIndex(fs.readFileSync(out)));
});

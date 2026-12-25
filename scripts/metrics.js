#!/usr/bin/env node
// Metrics: reads <sceneDir>/media/metrics.jsonl, prints a plain summary per shot and writes <sceneDir>/media/proof.html,
// one self-contained phone-first page that tells the story in order with the evidence. Nothing is invented: a number
// that was not measured says "not measured yet".
// Usage: node scripts/metrics.js <scene.json>
import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {scenePath, loadScene, readTakes, readMetrics, writeAtomic} from "../mcp/store.js";
import {summarize, shown} from "../src/core/metrics.js";

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const enc = p => String(p).split("/").map(encodeURIComponent).join("/");

// The shots to report: every shot with an event, in scene order.
function shotsOf(P, sums) {
  return P.shots.map((sh, i) => ({sh, n: i + 1, sum: sums.find(s => s.shot === sh.id)})).filter(x => x.sum);
}

// Plain-text lines for one shot's summary.
export function summaryLines(sum, name) {
  const p = sum.previs;
  return [
    `${name}`,
    `  previs takes offered ${shown(p.offered)}, kept ${shown(p.kept)}, dropped ${shown(p.dropped)}`,
    `  seconds to render the takes ${shown(p.renderSeconds)}`,
    `  explore to pick ${sum.picked ? `${sum.picked}, ${shown(sum.secondsToPick, " s")}` : "no pick yet"}`,
    `  layout videos ${sum.layout.runs ? `${sum.layout.runs} run(s), cameras ${sum.layout.cameras.join(", ")}, ${shown(sum.layout.seconds, " s")}` : "not measured yet"}`,
    `  generations ${sum.generations} (${sum.done} done, ${sum.failed} failed, ${sum.fromTakes} from a take), accepted ${sum.accepted.length ? sum.accepted.join(", ") : "none"}`,
    `  first frames painted ${sum.firstFrames ? `${sum.firstFrames.painted}, turned down by the people count ${shown(sum.firstFrames.rejected)}` : "not measured yet"}, clips with a people-count warning ${sum.clipProblems}`,
    `  re-rolls ${shown(sum.rerolls)}, generations per accepted clip ${shown(sum.perAccepted)}, GPU minutes ${shown(sum.gpuMinutes)}, minutes waiting for the GPU ${shown(sum.queueMinutes)}`,
    ...(sum.frameScores.length ? [`  frame scores ${sum.frameScores.map(f => f.camera + " " + f.frameScore).join(", ")}`] : [])
  ];
}

// Pulls the first frame of a camera's layout video into media/proof/, so the page can show what the clip was driven by.
function layoutFrame(sceneDir, shotId, cam) {
  const safe = shotId.replace(/[^\w-]/g, "_"), src = path.join(sceneDir, "media", safe, cam === "A" ? "" : "cam-" + cam, "layout.mp4");
  if (!fs.existsSync(src)) return null;
  const out = path.join(sceneDir, "media", "proof", `${safe}-${cam}-layout.jpg`);
  try {
    if (!fs.existsSync(out) || fs.lstatSync(out).isSymbolicLink() || fs.statSync(out).mtimeMs < fs.statSync(src).mtimeMs) { fs.mkdirSync(path.dirname(out), {recursive: true}); fs.rmSync(out, {force: true}); execFileSync("ffmpeg", ["-y", "-v", "error", "-i", src, "-frames:v", "1", out], {stdio: "ignore"}); }
    return `proof/${safe}-${cam}-layout.jpg`;
  } catch (e) { return null; }
}

const CSS = `:root{color-scheme:light dark;--bg:#e9edf1;--panel:#f9fafb;--ink:#15202b;--muted:#586878;--line:#c9d2db;--tape:#d9480f;--ok:#2b8a3e}
@media(prefers-color-scheme:dark){:root{--bg:#10151b;--panel:#19212a;--ink:#e7edf3;--muted:#93a2b1;--line:#2e3945;--tape:#ff8a3d;--ok:#69db7c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif}
main{max-width:960px;margin:0 auto;padding:14px 14px 40px}h1{font-size:24px;margin:6px 0 2px}h2{font-size:19px;margin:26px 0 4px;border-top:2px solid var(--line);padding-top:12px}
h3{font-size:12px;letter-spacing:.09em;text-transform:uppercase;color:var(--tape);margin:18px 0 6px}p{margin:4px 0 8px}.muted{color:var(--muted)}
.grid{display:grid;gap:10px;grid-template-columns:minmax(0,1fr)}@media(min-width:600px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
figure{margin:0;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px}figure img,figure video{width:100%;display:block;border-radius:4px;background:#000}
figcaption{font-size:13px;margin-top:6px;overflow-wrap:anywhere}.pair{display:grid;gap:8px;grid-template-columns:repeat(2,minmax(0,1fr))}.pair figure{padding:6px}
dl{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:4px 12px;margin:0;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px}dt{color:var(--muted)}dd{margin:0;font-weight:600}
ol.tl{list-style:none;margin:0;padding:0;font:12px/1.4 ui-monospace,Menlo,monospace}ol.tl li{border-bottom:1px solid var(--line);padding:5px 0;overflow-wrap:anywhere}ol.tl b{color:var(--tape)}
.ok{color:var(--ok)}a{color:inherit}`;

const media = u => /^https:/.test(u) ? u : enc(path.posix.relative("media", u));       // scene urls are relative to the scene file; the page lives in media/

// The proof page for a scene. events: the metrics log. Returns the HTML text.
export function buildProof(P, sceneFile, events, sums) {
  const sceneDir = path.dirname(sceneFile), parts = [];
  const list = sums || summarize(events);
  for (const {sh, n, sum} of shotsOf(P, list)) {
    let file = null; try { file = readTakes(sceneFile, sh.id); } catch (e) { /* a damaged takes file, or a shot id that cannot name a takes folder, must not hide the others */ }
    const takes = (file && file.takes) || [], picked = takes.find(k => k.id === sum.picked);
    const cams = [...new Set([...(picked && picked.media && picked.media.cameras ? Object.keys(picked.media.cameras) : []), ...sh.takes.filter(t => t.kind === "clip").map(t => t.camera || "A")])].sort();
    const out = [`<h2>Shot ${n}: ${esc(sh.name)}</h2>`];
    // 1 previs
    const p = sum.previs, sheets = takes.filter(k => k.media && k.media.sheet);
    out.push(`<h3>1. Previs takes</h3><p>${p.offered === null ? "Takes were not made through the logged commands, so the count is not measured yet." : `${p.offered} takes offered, ${shown(p.kept)} kept, ${shown(p.dropped)} dropped. Blender took ${shown(p.renderSeconds, " s")} to render them.`}</p>`);
    out.push(sheets.length ? `<div class="grid">${sheets.map(k => `<figure><a href="${esc(enc("takes/" + sh.id + "/" + k.media.sheet))}"><img loading="lazy" src="${esc(enc("takes/" + sh.id + "/" + k.media.sheet))}" alt="Contact sheet of take ${esc(k.id)}"></a><figcaption><b>${esc(k.id)}</b> ${esc(k.label)}${k.picked ? " (picked)" : ""}${k.review && k.review.verdict ? ` - ${esc(k.review.verdict)}` : ""}</figcaption></figure>`).join("")}</div>` : `<p class="muted">No contact sheets: the takes are not rendered.</p>`);
    // 2 pick
    out.push(`<h3>2. The pick</h3><p>${picked ? `<b>${esc(picked.id)}</b>: ${esc(picked.label)}. Picked ${shown(sum.secondsToPick, " s")} after the takes were explored.` : "No take is picked."}</p>`);
    // 3 layout, 4 first frame
    const lay = cams.map(c => [c, layoutFrame(sceneDir, sh.id, c)]).filter(x => x[1]);
    out.push(`<h3>3. Layout frame (what drives the clip)</h3>`, lay.length ? `<div class="grid">${lay.map(([c, f]) => `<figure><img loading="lazy" src="${esc(enc(f))}" alt="Layout frame, camera ${esc(c)}"><figcaption>Camera ${esc(c)}, first layout frame</figcaption></figure>`).join("")}</div>` : `<p class="muted">No layout video yet.</p>`);
    const stills = cams.map(c => [c, [...sh.takes].reverse().find(t => t.kind === "still" && (t.camera || "A") === c && String(t.target).startsWith("qwen-edit"))]).filter(x => x[1]);
    out.push(`<h3>4. Painted first frame</h3>`, stills.length ? `<div class="grid">${stills.map(([c, t]) => `<figure><img loading="lazy" src="${esc(media(t.url))}" alt="Painted first frame, camera ${esc(c)}"><figcaption>Camera ${esc(c)}${(sum.frameScores.find(f => f.camera === c) || {}).frameScore ? `, frame score ${sum.frameScores.find(f => f.camera === c).frameScore} of 5` : ", frame score not measured yet"}</figcaption></figure>`).join("")}</div>` : `<p class="muted">No painted first frame yet.</p>`);
    // 5 clip beside previs
    out.push(`<h3>5. The clip next to its previs</h3>`);
    const clipRows = cams.map(c => {
      const clips = sh.takes.filter(t => t.kind === "clip" && (t.camera || "A") === c), clip = clips.find(t => t.pick) || clips[clips.length - 1], prev = picked && picked.media && picked.media.cameras && picked.media.cameras[c];
      if (!clip && !prev) return "";
      return `<div class="pair">${prev ? `<figure><video controls muted loop playsinline preload="metadata" src="${esc(enc("takes/" + sh.id + "/" + prev))}"></video><figcaption>Previs, camera ${esc(c)}</figcaption></figure>` : "<figure><figcaption>No previs for this camera.</figcaption></figure>"}${clip ? `<figure><video controls muted loop playsinline preload="metadata" src="${esc(media(clip.url))}"></video><figcaption>Clip, camera ${esc(c)}${clip.pick ? ` <span class="ok">accepted</span>` : ""} (${clips.length} generated)</figcaption></figure>` : `<figure><figcaption>No clip yet.</figcaption></figure>`}</div>`;
    }).filter(Boolean);
    out.push(clipRows.length ? clipRows.join("") : `<p class="muted">No clips yet.</p>`);
    // 6 numbers
    const rows = [["Previs takes offered", shown(p.offered)], ["Kept / dropped", `${shown(p.kept)} / ${shown(p.dropped)}`], ["Seconds to render the takes", shown(p.renderSeconds)], ["Explore to pick (s)", shown(sum.secondsToPick)],
      ["Layout videos (s)", shown(sum.layout.seconds)], ["Generations", String(sum.generations)], ["Done / failed", `${sum.done} / ${sum.failed}`], ["Accepted cameras", sum.accepted.length ? sum.accepted.join(", ") : "none yet"],
      ["Re-rolls (generations minus accepted)", shown(sum.rerolls)], ["Generations per accepted clip", shown(sum.perAccepted)], ["GPU minutes", shown(sum.gpuMinutes)], ["Minutes waiting for the GPU", shown(sum.queueMinutes)],
      ["First frames painted", sum.firstFrames ? String(sum.firstFrames.painted) : shown(null)], ["First frames turned down by the people count", sum.firstFrames ? shown(sum.firstFrames.rejected) : shown(null)]];
    out.push(`<h3>6. The numbers</h3><dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`);
    // 7 timeline
    const mine = events.filter(e => e.shot === sh.id);
    out.push(`<h3>7. Every event, in order</h3><ol class="tl">${mine.map(e => `<li><b>${esc(e.event)}</b> ${esc(String(e.t || "").replace("T", " ").slice(0, 19))} ${esc(JSON.stringify(Object.fromEntries(Object.entries(e).filter(([k]) => k !== "t" && k !== "event" && k !== "shot"))))}</li>`).join("")}</ol>`);
    parts.push(out.join("\n"));
  }
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Proof: ${esc(P.title)}</title><style>${CSS}</style></head>
<body><main><h1>Proof: ${esc(P.title)}</h1><p class="muted">Fewer generations per finished shot. Everything below was logged as it happened; anything not measured says so. <a href="metrics.jsonl">Raw log</a></p>
${parts.length ? parts.join("\n") : `<p>No events logged yet. Explore takes, pick one and shoot it, and this page fills in.</p>`}
</main></body></html>`;
}

// Writes <sceneDir>/media/proof.html. Returns {file, sums}.
export function writeProof(sceneFile) {
  const f = scenePath(sceneFile), P = loadScene(f), events = readMetrics(f), sums = summarize(events), out = path.join(path.dirname(f), "media", "proof.html");
  writeAtomic(out, buildProof(P, f, events, sums));
  return {file: out, sums};
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const arg = process.argv[2];
    if (!arg || arg.startsWith("--")) throw new Error("Usage: node scripts/metrics.js <scene.json>");
    const f = scenePath(arg); if (!fs.existsSync(f)) throw new Error(`No scene file at ${f}. Give the path to a scene.json.`);
    const P = loadScene(f), {file, sums} = writeProof(f);
    if (!sums.length) console.log("No events logged yet (media/metrics.jsonl). Explore takes, pick one and shoot it first.");
    for (const x of shotsOf(P, sums)) console.log(summaryLines(x.sum, `Shot ${x.n}: ${x.sh.name}`).join("\n"));
    console.log(`Proof page: ${file}`);
  } catch (e) { console.error(e.message); process.exit(1); }
}

import {test} from "node:test";
import assert from "node:assert/strict";
import {summarize, secondsSinceExplore, shown} from "../src/core/metrics.js";

const ev = (event, extra, t) => ({t: t || "2026-12-24T10:00:00.000Z", event, shot: "s1", ...extra});

test("summary maths: takes, time to pick, generations, re-rolls, per accepted clip, GPU minutes", () => {
  const [s] = summarize([
    ev("explore", {takes: 6, seconds: 60, blocking: false}),
    ev("explore", {takes: 2, seconds: 20, blocking: true}),
    ev("review", {take: "T01", verdict: "keep", by: "agent"}),
    ev("review", {take: "T02", verdict: "drop", by: "you"}),
    ev("review", {take: "T03", verdict: "drop", by: "you"}),
    ev("review", {take: "T03", verdict: null, by: "you"}),               // cleared: neither kept nor dropped
    ev("pick", {take: "T01", secondsSinceExplore: 95.5}),
    ev("layout", {take: "T01", cameras: ["A", "B"], seconds: 30}),
    ev("generation", {camera: "A", seed: 1, seconds: 300, state: "done", source: "take T01", clip: "media/s1/take-1.mp4"}),
    ev("generation", {camera: "B", seed: 2, seconds: 360, state: "done", source: "take T01", clip: "media/s1/cam-B/take-1.mp4"}),
    ev("generation", {camera: "A", seed: 3, seconds: 240, state: "failed", source: "manual", clip: null}),
    ev("generation", {camera: "A", seed: 4, seconds: 300, state: "done", source: "take T01", clip: "media/s1/take-2.mp4"}),
    ev("verdict", {camera: "A", clip: "media/s1/take-1.mp4", accepted: false, by: "you"}),
    ev("verdict", {camera: "A", clip: "media/s1/take-2.mp4", accepted: true, frameScore: 4, by: "you"}),
    ev("verdict", {camera: "B", clip: "media/s1/cam-B/take-1.mp4", accepted: true, by: "you"})
  ]);
  assert.deepEqual([s.previs.offered, s.previs.kept, s.previs.dropped, s.previs.renderSeconds], [8, 1, 1, 80]);
  assert.deepEqual([s.picked, s.secondsToPick], ["T01", 95.5]);
  assert.deepEqual(s.layout, {runs: 1, seconds: 30, cameras: ["A", "B"]});
  assert.deepEqual([s.generations, s.done, s.failed, s.fromTakes], [4, 3, 1, 3]);
  assert.deepEqual(s.accepted, ["A", "B"]);
  assert.deepEqual(s.frameScores, [{camera: "A", frameScore: 4}]);
  assert.equal(s.rerolls, 2);                                   // 4 generations minus 2 accepted cameras
  assert.equal(s.perAccepted, 2);
  assert.equal(s.gpuMinutes, 20);                               // 1200 s
});

test("a later rejection takes a camera out of the accepted list, and undo clears the pick", () => {
  const [s] = summarize([ev("pick", {take: "T02", secondsSinceExplore: 5}), ev("undo", {}), ev("generation", {camera: "A", seconds: 60, state: "done", source: "manual"}),
    ev("verdict", {camera: "A", accepted: true}), ev("verdict", {camera: "A", accepted: false})]);
  assert.equal(s.picked, null); assert.equal(s.secondsToPick, null);
  assert.deepEqual(s.accepted, []);
  assert.equal(s.perAccepted, null);                            // nothing accepted: no ratio to quote
  assert.equal(s.rerolls, 1);
});

test("what was not measured stays null and reads as 'not measured yet'", () => {
  const [s] = summarize([ev("pick", {take: "T01"})]);
  assert.equal(s.previs.offered, null); assert.equal(s.previs.renderSeconds, null); assert.equal(s.secondsToPick, null);
  assert.equal(s.gpuMinutes, null); assert.equal(s.rerolls, null);
  assert.equal(shown(s.gpuMinutes), "not measured yet"); assert.equal(shown(0, " s"), "0 s"); assert.equal(shown(3.5, " s"), "3.5 s");
  assert.deepEqual(summarize([]), []);
});

test("events are grouped per shot, and seconds since the latest explore", () => {
  const sums = summarize([ev("explore", {takes: 3, seconds: 1}), {t: "x", event: "explore", shot: "s2", takes: 4, seconds: 2}]);
  assert.deepEqual(sums.map(s => [s.shot, s.previs.offered]), [["s1", 3], ["s2", 4]]);
  const events = [ev("explore", {takes: 1}, "2026-12-24T10:00:00.000Z"), ev("explore", {takes: 1}, "2026-12-24T10:01:00.000Z")];
  assert.equal(secondsSinceExplore(events, "s1", Date.parse("2026-12-24T10:01:30.500Z")), 30.5);
  assert.equal(secondsSinceExplore(events, "other", Date.now()), null);
});

test("node scripts/metrics.js prints a plain summary and writes a self-contained proof page", async () => {
  const {execFileSync} = await import("node:child_process"), fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const {saveScene, loadScene, logEvent} = await import("../mcp/store.js"), {exampleProject} = await import("../src/core/project.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-metrics-")), file = path.join(dir, "scene.json");
  saveScene(file, exampleProject()); const id = loadScene(file).shots[0].id;
  logEvent(file, {event: "explore", shot: id, takes: 6, seconds: 42, blocking: false});
  logEvent(file, {event: "verdict", shot: id, camera: "A", clip: "media/x.mp4", accepted: false, note: "<script>alert(1)</script>", by: "you"});
  const out = execFileSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), "..", "scripts", "metrics.js"), file], {encoding: "utf8"});
  assert.match(out, /previs takes offered 6, kept not measured yet/); assert.match(out, /GPU minutes not measured yet/); assert.match(out, /proof\.html/);
  const html = fs.readFileSync(path.join(dir, "media", "proof.html"), "utf8");
  assert.ok(!html.includes("<script>alert"), "event text is escaped"); assert.match(html, /&lt;script&gt;/);
  assert.ok(!/(src|href)="(https?:|\/)/.test(html), "no absolute links: it moves with the folder");
  assert.match(html, /name="viewport"/);
});

test("minutes waiting for the GPU are counted apart from GPU minutes", () => {
  const [s] = summarize([
    {event: "generation", shot: "s1", camera: "A", seconds: 300, waitSeconds: 3600, state: "done"},
    {event: "generation", shot: "s1", camera: "B", seconds: 300, state: "done"}]);
  assert.equal(s.gpuMinutes, 10); assert.equal(s.queueMinutes, 60);
  assert.equal(summarize([{event: "generation", shot: "s1", camera: "A", seconds: 60, state: "done"}])[0].queueMinutes, null);
});

test("first frames painted and turned down by the people counter are counted, and stay null when nothing was checked", () => {
  const g = (o) => ({event: "generation", shot: "s1", seconds: 300, ...o});
  const [s] = summarize([g({camera: "A", state: "done", firstTries: 1, firstChecked: true}), g({camera: "B", state: "done", firstTries: 3, firstChecked: true, problems: ["an extra person at the right edge at the end"]}),
    g({camera: "C", state: "failed", firstTries: 4, firstChecked: true})]);
  assert.deepEqual(s.firstFrames, {painted: 8, rejected: 6, jobsChecked: 3});
  assert.equal(s.clipProblems, 1);
  assert.equal(summarize([g({camera: "A", state: "done"})])[0].firstFrames, null);
  assert.deepEqual(summarize([g({camera: "A", state: "done", firstTries: 1, firstChecked: false})])[0].firstFrames, {painted: 1, rejected: null, jobsChecked: 0});
});

test("the proof page never writes a shared takes file's camera keys as HTML", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const {saveScene, loadScene, writeTakes, logEvent} = await import("../mcp/store.js");
  const {exampleProject} = await import("../src/core/project.js");
  const {buildProof} = await import("../scripts/metrics.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-proof-")), file = path.join(dir, "scene.json");
  saveScene(file, exampleProject());
  const P = loadScene(file), id = P.shots[0].id, evil = "<img src=x onerror=alert(1)>";
  writeTakes(file, id, {takes: [{id: "T01", label: "a", picked: true, media: {cameras: {[evil]: "T01/A.mp4", A: "T01/A.mp4"}, cut: null, sheet: null, blend: null}}]});
  logEvent(file, {event: "pick", shot: id, take: "T01"});
  const fresh = JSON.parse(fs.readFileSync(path.join(dir, "media", "metrics.jsonl"), "utf8").trim());
  const html = buildProof(P, file, [fresh]);
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes("Previs, camera A"));
});

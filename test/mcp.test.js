import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp", "server.js");

// A tiny MCP client: sends one JSON-RPC message per line and waits for the reply with the same id.
function client(sceneFile, env) {
  // Its own render lock, so a real render on this machine and the other test files never see this one.
  const child = spawn(process.execPath, [SERVER, sceneFile], {stdio: ["pipe", "pipe", "ignore"], env: {...process.env, REHEARSAL_RENDER_LOCK: path.join(path.dirname(sceneFile), "render.lock"), ...env}});
  const waiting = new Map(); let buf = "", next = 1;
  child.stdout.on("data", d => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0;) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) { const m = JSON.parse(line); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } } }
  });
  const rpc = (method, params) => new Promise(res => { const id = next++; waiting.set(id, res); child.stdin.write(JSON.stringify({jsonrpc: "2.0", id, method, params}) + "\n"); });
  const call = async (name, args) => { const r = await rpc("tools/call", {name, arguments: args || {}}); const text = r.result.content[0].text; return {error: r.result.isError, text, json: (() => { try { return JSON.parse(text); } catch (e) { return null; } })()}; };
  return {rpc, call, notify: method => child.stdin.write(JSON.stringify({jsonrpc: "2.0", method}) + "\n"), close: () => child.kill()};
}

test("MCP server: handshake, tools, and a full directing loop", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-")), "scene.json"), c = client(file);
  try {
    const init = await c.rpc("initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "0"}});
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(init.result.serverInfo.name, "rehearsal-studio");
    c.notify("notifications/initialized");
    assert.deepEqual((await c.rpc("ping")).result, {});
    const tools = (await c.rpc("tools/list")).result.tools;
    assert.ok(tools.length >= 18 && tools.every(t => t.name && t.description && t.inputSchema.type === "object"));
    assert.ok((await c.rpc("nope/nope")).error);

    assert.match((await c.call("describe_format")).text, /metres and seconds/);
    assert.equal((await c.call("get_scene")).json.shots.length, 2);

    const d = await c.call("draft_from_script", {script: "Mira enters.\nMIRA: Is anyone here?\nJON: Just me.", title: "Empty house"});
    assert.equal(d.json.shots, 3);
    const shot = (await c.call("get_shot", {shot: 2})).json;
    assert.equal(shot.actors.length, 2);
    assert.equal(shot.camera.follows, "Mira");

    assert.equal((await c.call("set_actor", {shot: 1, name: "Mira", desc: "woman in a yellow raincoat", keys: [{t: 0, x: -5, y: 0, pose: "stand", look: "travel"}, {t: 2.5, x: -1, y: 0.4, look: "Jon"}]})).json.keys, 2);
    assert.equal((await c.call("set_camera", {shot: 1, keys: [{t: 0, x: 0, y: 5, h: 1.4, lens: 28}, {t: 3, x: 0, y: 3.5}], aim: {x: 0, y: 0.4, h: 1.2}})).json.keys, 2);
    assert.equal((await c.call("frame_shot", {shot: 3, size: "close", on: "Jon"})).json.framed, "Jon");
    assert.ok((await c.call("apply_note", {shot: 2, note: "handheld. camera lower"})).json.changes.length === 2);
    assert.equal((await c.call("add_line", {shot: 3, who: "Jon", text: "Come in.", t: 1.5})).json.lines, 2);
    assert.equal((await c.call("add_shot", {name: "Mira steps in", continue_from: true, duration: 4})).json.number, 4);
    assert.equal((await c.call("update_shot", {shot: "Mira steps in", look: "cold blue light"})).json.look, "cold blue light");
    assert.equal((await c.call("set_props", {shot: 1, props: [{label: "Door", x: -5.5, y: 0, w: 0.9, d: 0.1, h: 2, rot: 90}]})).json.props, 1);

    assert.match((await c.call("get_prompt", {shot: 1, target: "wan"})).text, /CONTROL VIDEO/);
    assert.match((await c.call("get_prompt", {target: "cinematic"})).text, /Empty house/);
    assert.match((await c.call("get_prompt", {shot: 1})).text, /yellow raincoat/);
    assert.equal((await c.call("get_tracks", {shot: 1, fps: 4})).json.samples.length, 13);
    assert.equal((await c.call("get_pose_frames", {shot: 1, fps: 4, width: 832, height: 480})).json.width, 832);
    assert.ok(Array.isArray((await c.call("check_continuity", {target: "wan"})).json.issues));

    assert.equal((await c.call("attach_result", {shot: 1, url: "https://example.com/take1.mp4", note: "first take"})).json.takes, 1);
    assert.ok((await c.call("attach_result", {shot: 1, url: "ftp://x"})).error);
    assert.ok((await c.call("get_shot", {shot: 99})).error);
    assert.ok((await c.call("no_such_tool")).error);
    assert.equal((await c.call("delete_shot", {shot: 4})).json.shots_left, 3);

    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.title, "Empty house");
    assert.equal(saved.shots[0].takes[0].url, "https://example.com/take1.mp4");
    assert.equal(saved.shots[0].chars[0].desc, "woman in a yellow raincoat");
  } finally { c.close(); }
});

test("MCP server: an agent covers a shot with five cameras and edits it", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-")), "scene.json"), c = client(file);
  try {
    await c.rpc("initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "0"}});
    const tools = (await c.rpc("tools/list")).result.tools.map(t => t.name);
    for (const t of ["list_cameras", "add_coverage", "remove_camera", "set_cuts"]) assert.ok(tools.includes(t), t);
    await c.call("add_line", {shot: 1, who: "Asha", text: "Hello.", t: 1});
    const cov = await c.call("add_coverage", {shot: 1});
    assert.equal(cov.json.cameras.length, 5);
    const list = await c.call("list_cameras", {shot: 1});
    assert.deepEqual(list.json.cameras.map(x => x.camera), ["A", "B", "C", "D", "E"]);
    assert.ok(list.json.cameras.every(x => typeof x.framing === "string"));
    assert.notEqual((await c.call("get_prompt", {shot: 1, camera: "D"})).text, (await c.call("get_prompt", {shot: 1})).text);
    const framed = await c.call("frame_shot", {shot: 1, size: "medium", on: "Ravi", camera: "E"});
    assert.equal(framed.error, false);
    const cuts = await c.call("set_cuts", {shot: 1, cuts: [{t: 0, camera: "A"}, {t: 1.5, camera: "D"}, {t: 3, camera: "E"}]});
    assert.deepEqual(cuts.json.edit.map(g => g.camera), ["A", "D", "E"]);
    assert.equal((await c.call("set_cuts", {shot: 1, cuts: [{t: 1, camera: "Q"}]})).error, true);
    assert.equal((await c.call("remove_camera", {shot: 1, camera: "E"})).error, false);
    const named = await c.call("set_camera", {shot: 1, camera: "E", name: "High wide", keys: [{t: 0, x: 0, y: 4, h: 3, lens: 18}]});
    assert.equal(named.error, false);
    const saved = JSON.parse(fs.readFileSync(file, "utf8")).shots[0];
    assert.equal(saved.cameras.find(x => x.id === "E").name, "High wide");
    assert.deepEqual(saved.cuts.map(x => x.camera), ["A", "D"], "the cut to the removed camera went with it");
  } finally { c.close(); }
});

test("MCP server: famous moves and speed control", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-")), "scene.json"), c = client(file);
  try {
    await c.rpc("initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "0"}});
    const mv = await c.call("camera_move", {shot: 1, move: "arc_left", from: 1, to: 4, amount: 0.6});
    assert.equal(mv.error, false, mv.text); assert.ok(mv.json.camera_keys.length > 3);
    assert.equal((await c.call("camera_move", {shot: 1, move: "tracking", follow: "Asha", camera: "B"})).error, false);
    assert.equal((await c.call("camera_move", {shot: 1, move: "moonwalk"})).error, true);
    const sp = await c.call("set_speed", {shot: 1, track: "Asha", from: 1, to: 4.5, steady: true});
    assert.equal(sp.error, false, sp.text); assert.ok(sp.json.did.includes("steady speed"));
    const pt = await c.call("set_speed", {shot: 1, track: "camera", point: 1, feel: "out"});
    assert.equal(pt.error, false, pt.text);
    const saved = JSON.parse(fs.readFileSync(file, "utf8")).shots[0];
    assert.equal(saved.cam.keys[1].e, "out");
    assert.equal(saved.cameras[0].id, "B");
  } finally { c.close(); }
});

test("MCP server: explore camera options, then use the director's pick", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-")), "scene.json"), c = client(file);
  try {
    await c.rpc("initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "0"}});
    await c.call("get_scene", {});
    const before = fs.readFileSync(file, "utf8");
    const ex = await c.call("explore_cameras", {shot: 1, count: 4});
    assert.equal(ex.error, false, ex.text); assert.equal(ex.json.options.length, 4);
    assert.ok(ex.json.options[0].score >= ex.json.options[3].score);
    assert.equal(fs.readFileSync(file, "utf8"), before, "exploring saves nothing");
    const pick = ex.json.options[1].option;
    assert.equal((await c.call("use_camera_option", {shot: 1, option: pick})).error, false);
    assert.equal((await c.call("use_camera_option", {shot: 1, option: pick, add_as_new: true})).json.added, "B");
    assert.equal((await c.call("use_camera_option", {shot: 1, option: "nope"})).error, true);
  } finally { c.close(); }
});

test("MCP server: takes up front - explore, list, review, then the director's pick", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-")), "scene.json"), c = client(file);
  try {
    await c.rpc("initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "0"}});
    const tools = (await c.rpc("tools/list")).result.tools.map(t => t.name);
    for (const t of ["explore_takes", "list_takes", "review_take", "pick_take"]) assert.ok(tools.includes(t), t);
    await c.call("get_scene", {});
    const before = fs.readFileSync(file, "utf8"), shotId = JSON.parse(before).shots[0].id;
    const none = await c.call("list_takes", {shot: 1});
    assert.equal(none.error, true); assert.match(none.text, /explore_takes/);

    const ex = await c.call("explore_takes", {shot: 1, count: 4, render: false});
    assert.equal(ex.error, false, ex.text);
    assert.ok(ex.json.takes.length >= 2 && ex.json.takes.length <= 4);
    assert.equal(ex.json.takes[0].take, "T01");
    assert.ok(ex.json.takes.every(t => t.label && t.why && t.parts && t.parts.setup && t.score >= 0 && t.score <= 1 && t.sheet === null));
    assert.ok(ex.json.takes.every((t, k, all) => !k || all[k - 1].score >= t.score), "best first");
    assert.equal(fs.readFileSync(file, "utf8"), before, "exploring takes does not change the scene");
    const takesFile = path.join(path.dirname(file), "media", "takes", shotId, "takes.json");
    assert.equal(ex.json.file, takesFile);
    const onDisk = () => JSON.parse(fs.readFileSync(takesFile, "utf8"));
    assert.equal(onDisk().schema, "rehearsal-takes/0.1");
    assert.equal(onDisk().takes[0].baked.cuts[0].t, 0);

    // Stand in for Blender: give the second take media, as blender/rehearsal_takes/cli.py writes it back.
    const withMedia = onDisk(), second = withMedia.takes[1].id;
    withMedia.takes[1].media = {cameras: {A: second + "/A.mp4"}, cut: second + "/cut.mp4", sheet: second + "/sheet.jpg", blend: second + "/take.blend"};
    fs.writeFileSync(takesFile, JSON.stringify(withMedia));

    const list = await c.call("list_takes", {shot: 1});
    assert.equal(list.error, false, list.text);
    assert.deepEqual(list.json.takes.map(t => t.take), ex.json.takes.map(t => t.take));
    assert.equal(list.json.takes[0].sheet, null);
    assert.equal(list.json.takes[1].sheet, path.join(path.dirname(takesFile), second, "sheet.jpg"));
    assert.equal(list.json.takes[1].cut, path.join(path.dirname(takesFile), second, "cut.mp4"));
    assert.ok(list.json.takes.every(t => t.verdict === null && t.picked === false));

    const rv = await c.call("review_take", {shot: 1, take: "T01", verdict: "drop", note: "Asha leaves frame at 3 s"});
    assert.equal(rv.error, false, rv.text);
    assert.deepEqual([rv.json.verdict, rv.json.by, rv.json.dropped], ["drop", "agent", 1]);
    assert.deepEqual(onDisk().takes[0].review, {verdict: "drop", note: "Asha leaves frame at 3 s", by: "agent"});
    assert.equal((await c.call("review_take", {shot: 1, take: second.toLowerCase(), verdict: "keep", by: "Asha K"})).json.by, "Asha K");
    assert.equal((await c.call("review_take", {shot: 1, take: "T01", verdict: null})).json.verdict, null);
    assert.equal((await c.call("review_take", {shot: 1, take: "T01", verdict: "maybe"})).error, true);
    assert.equal((await c.call("review_take", {shot: 1, take: "T99", verdict: "keep"})).error, true);
    assert.equal((await c.call("pick_take", {shot: 1, take: "T99"})).error, true);
    assert.equal(fs.readFileSync(file, "utf8"), before, "reviewing does not change the scene");

    const pk = await c.call("pick_take", {shot: 1, take: second});
    assert.equal(pk.error, false, pk.text);
    assert.equal(pk.json.picked, second);
    assert.equal(pk.json.attached, `media/takes/${shotId}/${second}/cut.mp4`);
    const saved = JSON.parse(fs.readFileSync(file, "utf8")).shots[0], take = onDisk().takes[1];
    assert.deepEqual(saved.cam, take.shot.cam, "the scene has the picked take's camera");
    assert.deepEqual(saved.cuts, take.shot.cuts);
    assert.equal(saved.cameras.length, take.shot.cameras.length);
    assert.equal(saved.takes[saved.takes.length - 1].url, pk.json.attached);
    assert.equal(saved.takes[saved.takes.length - 1].kind, "previs", "a previs clip, which the final cut ignores");
    assert.match(pk.json.replaced, /^0 extra cameras and 0 cuts the shot had before\. Undo with: node scripts\/takes\.js .* --undo$/);
    assert.deepEqual(onDisk().before.cam, JSON.parse(before).shots[0].cam, "the shot's own camera is kept for undo");
    assert.deepEqual(onDisk().takes.map(t => t.picked), onDisk().takes.map(t => t.id === second));

    const pk2 = await c.call("pick_take", {shot: 1, take: "T01"});
    assert.equal(pk2.error, false, pk2.text);
    assert.equal(pk2.json.attached, null, "a take that was never rendered attaches nothing");
    assert.deepEqual(onDisk().takes.map(t => t.picked), onDisk().takes.map(t => t.id === "T01"), "one pick at a time");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).shots[0].takes.filter(k => k.kind === "previs"), [], "the earlier take's previs does not pile up");
    assert.deepEqual(onDisk().before.cam, JSON.parse(before).shots[0].cam, "undo still goes back to the director's own camera, not the first take");
    // A review made while Blender writes media back keeps both (the tool reads inside the file's lock).
    const racing = onDisk(); racing.takes[2].media = {cameras: {A: "x/A.mp4"}, cut: "x/cut.mp4", sheet: null, blend: null}; fs.writeFileSync(takesFile, JSON.stringify(racing));
    await c.call("review_take", {shot: 1, take: racing.takes[2].id, verdict: "keep"});
    assert.deepEqual([onDisk().takes[2].media.cut, onDisk().takes[2].review.verdict], ["x/cut.mp4", "keep"]);
    assert.deepEqual(fs.readdirSync(path.dirname(takesFile)).filter(n => /lock|tmp/.test(n)), []);
  } finally { c.close(); }
});

test("MCP server: a long explore_takes render does not hold up reads, and unknown or inherited tool names are refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-")), file = path.join(dir, "scene.json"), slow = path.join(dir, "blender");
  fs.writeFileSync(slow, "#!/bin/sh\nsleep 2\nexit 1\n"); fs.chmodSync(slow, 0o755);       // a Blender that takes its time
  const c = client(file, {REHEARSAL_BLENDER: slow});
  try {
    await c.rpc("initialize", {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "test", version: "0"}});
    await c.call("get_scene");
    const order = [], explore = c.call("explore_takes", {shot: 1, count: 2}).then(r => { order.push("explore"); return r; });
    await new Promise(r => setTimeout(r, 300));
    const list = await c.call("list_takes", {shot: 1}); order.push("list");
    assert.equal(list.error, false); assert.equal(list.json.takes.length, 2, "the takes written before Blender started are readable");
    assert.match((await explore).text, /Blender/);
    assert.deepEqual(order, ["list", "explore"]);
    for (const name of ["constructor", "toString", "__proto__"]) { const r = await c.call(name); assert.equal(r.error, true); assert.match(r.text, /Unknown tool/); }
  } finally { c.close(); }
});

test("actor names and optional fields: Cameron is not the camera, long names match, null leaves the duration alone", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-")), "scene.json"), c = client(file);
  const read = () => JSON.parse(fs.readFileSync(file, "utf8")).shots[0];
  try {
    await c.call("set_actor", {shot: 1, name: "Cameron"});
    await c.call("set_actor", {shot: 1, name: "Asha", keys: [{t: 0, x: 0, y: 0, look: "Cameron"}]});
    const cam = read().chars.find(a => a.name === "Cameron");
    assert.equal(read().chars.find(a => a.name === "Asha").keys[0].look, cam.id);
    await c.call("set_actor", {shot: 1, name: "Asha", keys: [{t: 0, x: 0, y: 0, look: "camera"}]});
    assert.equal(read().chars.find(a => a.name === "Asha").keys[0].look, "cam");
    const long = "The very old lighthouse keeper of Kinnaur", n = read().chars.length;
    await c.call("set_actor", {shot: 1, name: long}); await c.call("set_actor", {shot: 1, name: long, desc: "grey coat"});
    assert.equal(read().chars.length, n + 1);
    assert.equal((await c.call("remove_actor", {shot: 1, name: long})).error, false);
    assert.equal(read().chars.length, n);
    assert.equal((await c.call("set_actor", {shot: 1, name: " "})).error, true);
    const D = read().duration;
    assert.equal((await c.call("update_shot", {shot: 1, name: "X", duration: null})).error, false);
    assert.equal(read().duration, D); assert.equal(read().name, "X");
    assert.equal((await c.call("update_shot", {shot: 1, duration: "soon"})).error, true);
    assert.equal(read().duration, D);
  } finally { c.close(); }
});

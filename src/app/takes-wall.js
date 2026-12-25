// The take wall (takes.html): every take of one shot, with review, pick, compare and the real clip. Talks to scripts/serve.js.
const $ = id => document.getElementById(id);
// el("div", {class: "x", text: "hi", onclick: f}, child, ...): builds DOM without ever parsing data as HTML.
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "text") e.textContent = v; else if (k.startsWith("on")) e[k] = v; else if (k in e && k !== "list") e[k] = v; else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c) e.append(c);
  return e;
}
const S = {shot: new URLSearchParams(location.search).get("shot") || "", file: null, raw: "", src: new Map(), cmp: [], comparing: false, busy: false, poll: 0, studio: {on: false, jobs: []}, scene: null, scores: {}, shootRaw: "", sp: 0};
const api = async (url, body) => {
  const r = await fetch(url, body ? {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body)} : {cache: "no-store"});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "The server answered " + r.status + ".");
  return j;
};
// The status line. `action` adds one button beside the words, such as Undo: {label, run}.
const say = (text, err, action) => {
  $("msg").replaceChildren(...(text ? [el("span", {text}), action && el("button", {type: "button", text: action.label, onclick: action.run})].filter(Boolean) : []));
  $("msg").classList.toggle("err", !!err);
};
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const mediaUrl = rel => "media/takes/" + encodeURIComponent(S.shot) + "/" + String(rel).split("/").map(encodeURIComponent).join("/");
const rendered = k => !!(k.media && k.media.cut);
const takeById = id => (S.file && S.file.takes || []).find(k => k.id === id);
const sec = t => (Math.round(t * 10) / 10).toFixed(1) + " s";
function camName(take, id) { const c = ((take.baked || {}).cameras || []).find(c => c.id === id); return c && c.name ? c.name : "Camera"; }
function cutsOf(take) { const c = (take.baked || {}).cuts; return Array.isArray(c) && c.length ? c : [{t: 0, camera: "A"}]; }
function liveCut(take, t) { let on = 0; cutsOf(take).forEach((c, i) => { if (c.t <= t + 1e-6) on = i; }); return on; }

/* ---------- videos play only while on screen ---------- */
const seen = new IntersectionObserver(list => {
  for (const x of list) {
    const v = x.target;
    if (x.isIntersecting) { if (v.dataset.src && !v.src) v.src = v.dataset.src; if (v.dataset.auto) v.play().catch(() => {}); }
    else if (v.dataset.auto) v.pause();
  }
}, {rootMargin: "120px"});
function video(src, auto) {
  const v = el("video", {muted: true, loop: true, playsInline: true, preload: "metadata"});
  v.setAttribute("muted", ""); v.setAttribute("playsinline", "");
  v.dataset.src = src; if (auto) v.dataset.auto = "1";
  seen.observe(v);
  return v;
}

/* ---------- a floor plan from the baked data, for takes Blender has not rendered yet ---------- */
function drawPlan(cv, take) {
  const b = take.baked || {}, pts = [];
  for (const a of b.actors || []) for (const f of a.frames || []) pts.push([f.x, f.y]);
  for (const c of b.cameras || []) for (const f of c.frames || []) pts.push([f.x, f.y]);
  for (const p of b.props || []) pts.push([p.x - p.w / 2, p.y - p.d / 2], [p.x + p.w / 2, p.y + p.d / 2]);
  const W = cv.width = 640, H = cv.height = Math.round(640 / (cv.dataset.ar || 16 / 9)), g = cv.getContext("2d"), css = getComputedStyle(document.documentElement), ink = css.getPropertyValue("--ink"), muted = css.getPropertyValue("--muted");
  g.clearRect(0, 0, W, H); if (!pts.length) return;
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]), x0 = Math.min(...xs) - 1, x1 = Math.max(...xs) + 1, y0 = Math.min(...ys) - 1, y1 = Math.max(...ys) + 1;
  const s = Math.min(W / (x1 - x0), H / (y1 - y0)), ox = (W - s * (x1 - x0)) / 2, oy = (H - s * (y1 - y0)) / 2, X = x => ox + (x - x0) * s, Y = y => oy + (y - y0) * s;
  g.lineWidth = 2; g.font = "500 20px sans-serif"; g.textBaseline = "middle";
  for (const p of b.props || []) { g.save(); g.translate(X(p.x), Y(p.y)); g.rotate((p.rot || 0) * Math.PI / 180); g.strokeStyle = muted; g.strokeRect(-p.w * s / 2, -p.d * s / 2, p.w * s, p.d * s); g.restore(); }
  const path = (frames, color, dash) => { g.beginPath(); frames.forEach((f, i) => i ? g.lineTo(X(f.x), Y(f.y)) : g.moveTo(X(f.x), Y(f.y))); g.strokeStyle = color; g.setLineDash(dash || []); g.stroke(); g.setLineDash([]); };
  for (const a of b.actors || []) {
    if (!a.frames || !a.frames.length) continue;
    path(a.frames, a.color || ink); const f = a.frames[a.frames.length - 1];
    g.beginPath(); g.arc(X(f.x), Y(f.y), 9, 0, 7); g.fillStyle = a.color || ink; g.fill(); g.fillStyle = ink; g.fillText(a.name || "", X(f.x) + 14, Y(f.y));
  }
  for (const c of b.cameras || []) {
    if (!c.frames || !c.frames.length) continue;
    path(c.frames, ink, [6, 5]); const f = c.frames[0], ang = Math.atan2(Y(f.ty) - Y(f.y), X(f.tx) - X(f.x));
    g.save(); g.translate(X(f.x), Y(f.y)); g.rotate(ang); g.fillStyle = ink; g.fillRect(-11, -8, 22, 16); g.beginPath(); g.moveTo(11, 0); g.lineTo(26, -11); g.lineTo(26, 11); g.fill(); g.restore();
    g.fillStyle = ink; g.fillText(c.id, X(f.x) - 6, Y(f.y) - 22);
  }
}

/* ---------- one take card ---------- */
function card(take, best) {
  const done = rendered(take), cams = done && take.media.cameras || {}, rv = take.review || {}, parts = take.parts || {};
  let which = S.src.get(take.id) || "cut"; if (which !== "cut" && !cams[which]) which = "cut";
  const srcOf = w => mediaUrl(w === "cut" ? take.media.cut : cams[w]);
  const multi = cutsOf(take).length > 1;                             // one camera, no cuts: there is no edit to show
  const cutChips = el("ul", {class: "chips cuts", "aria-label": "When the edit cuts, and to which camera", hidden: !multi}, cutsOf(take).map(c => el("li", {}, el("b", {text: c.camera}), " " + sec(c.t))));
  const live = el("span", {class: "tag live", hidden: true});
  let screen, main;
  if (done) {
    main = video(srcOf(which), true);
    main.ontimeupdate = () => {
      const cut = S.src.get(take.id) || "cut", i = cut === "cut" ? liveCut(take, main.currentTime) : -1;
      [...cutChips.children].forEach((li, n) => li.classList.toggle("on", n === i));
      live.hidden = !multi; live.textContent = cut === "cut" ? "On camera " + cutsOf(take)[i].camera : "Camera " + cut + " only";
    };
    main.onclick = () => main.paused ? main.play().catch(() => {}) : main.pause();
    screen = el("div", {class: "screen"}, main, live);
  } else {
    const cv = el("canvas", {"aria-label": "Floor plan of this take"}); cv.dataset.ar = arNum(take);
    screen = el("div", {class: "screen"}, cv, el("span", {class: "tag wait", text: "Not rendered yet. Floor plan only."}));
    requestAnimationFrame(() => drawPlan(cv, take));
  }
  const camRow = done && Object.keys(cams).length > 1 ? el("div", {class: "cams", "aria-label": "Watch the edit or one camera"}) : null;
  if (camRow) {
    const pickSrc = w => { S.src.set(take.id, w); main.src = srcOf(w); main.play().catch(() => {}); [...camRow.children].forEach(b => b.setAttribute("aria-pressed", String(b.dataset.w === w))); };
    for (const w of ["cut", ...Object.keys(cams).sort()]) {
      const thumb = video(srcOf(w) + "#t=0.5", false); thumb.loop = false;
      const b = el("button", {type: "button", "aria-pressed": String(w === which), onclick: () => pickSrc(w)}, thumb, el("span", {class: "nm"}, w === "cut" ? "The edit" : [el("b", {text: w}), camName(take, w)]));
      b.dataset.w = w; camRow.append(b);
    }
  }
  const note = el("input", {type: "text", maxLength: 300, placeholder: "Add a note", value: rv.note || "", "aria-label": "Note on take " + take.id});
  const review = (verdict, by) => act(async () => {
    const was = rv.verdict || null;
    S.file = await api("api/takes/review", {shot: S.shot, take: take.id, verdict, note: note.value.trim(), by}); render(true);
    const undo = {label: "Undo", run: () => act(async () => { S.file = await api("api/takes/review", {shot: S.shot, take: take.id, verdict: was, note: note.value.trim(), by}); render(true); say(`${take.id} is back as it was.`); })};
    if (verdict === "drop" && was !== "drop") say(`${take.id} dropped. It is under Dropped takes at the bottom of the page.`, false, undo);
    else if (verdict === "keep" && was !== "keep") say(`${take.id} kept. Kept takes stay when you explore more.`, false, undo);
    else if (verdict !== was) say(`${take.id} is no longer ${was === "drop" ? "dropped" : "kept"}.`);
  });
  note.onchange = () => review(rv.verdict || null, "you");
  const verdictBtn = (v, text) => el("button", {type: "button", class: v, "aria-pressed": String(rv.verdict === v), text, onclick: () => review(rv.verdict === v ? null : v, "you")});
  const pick = el("input", {type: "checkbox", checked: S.cmp.includes(take.id), disabled: !done, onchange: e => toggleCompare(take.id, e.target.checked)});
  return el("article", {class: "take" + (take.picked ? " picked" : "") + (rv.verdict === "keep" ? " kept" : ""), "data-take": take.id, style: take.made ? `--ar:${arNum(take)}` : null},
    screen,
    el("div", {class: "head"}, el("span", {class: "id", text: take.id}), el("span", {class: "label", text: take.label || "Take"}),
      el("span", {class: "score", title: "How well this take shows who matters, from 0 to 100"}, best && el("b", {text: "Best fit"}), typeof take.score === "number" ? "Fit " + Math.round(take.score * 100) : "")),
    take.why && el("p", {class: "why", text: take.why}),
    take.made && el("p", {class: "note", text: `Kept from before the shot changed: this take is ${sec(+take.made.duration || 0)} long.`}),
    el("ul", {class: "chips", "aria-label": "What this take is made of"}, [["Setup", parts.setup], ["Move", parts.move], ["Cuts", parts.cuts], ["Blocking", parts.blocking]].filter(p => p[1]).map(p => el("li", {}, p[0] + ": ", el("b", {text: p[1]})))),
    cutChips, camRow,
    rv.note && el("p", {class: "note"}, el("b", {text: (rv.by || "Review") + ": "}), rv.note),
    el("label", {class: "pickBox"}, pick, done ? "Compare this take" : "Compare needs a rendered take"),
    el("div", {class: "review"}, verdictBtn("keep", "Keep"), verdictBtn("drop", "Drop"), note),
    el("button", {type: "button", class: "use primary", text: take.picked ? "In use. Apply again" : "Use this take", onclick: () => useTake(take.id)}),
    take.picked && el("section", {class: "shoot", "aria-label": "Make the real clip"}),
    done && el("div", {class: "links"}, take.media.sheet && el("a", {href: mediaUrl(take.media.sheet), target: "_blank", rel: "noopener", text: "Contact sheet", title: "Five moments from every camera in one picture"}), take.media.blend && el("a", {href: mediaUrl(take.media.blend), download: take.id + ".blend", text: "Blender file"})));
}
function arNum(take) { const m = /^([\d.]+):([\d.]+)$/.exec(take && take.made && take.made.aspect || S.file && S.file.aspect || ""); return m ? +m[1] / +m[2] : 16 / 9; }

function render(force) {
  const raw = JSON.stringify(S.file); if (!force && raw === S.raw) return; S.raw = raw;
  const takes = S.file && Array.isArray(S.file.takes) ? S.file.takes : [], kept = takes.filter(k => (k.review || {}).verdict !== "drop"), gone = takes.filter(k => (k.review || {}).verdict === "drop");
  document.documentElement.style.setProperty("--ar", String(arNum()));
  document.querySelectorAll("#wall video, #dropped video").forEach(v => seen.unobserve(v));
  const best = kept.filter(k => typeof k.score === "number").sort((a, b) => b.score - a.score)[0], inUse = takes.find(k => k.picked);
  kept.sort((a, b) => !!b.picked - !!a.picked);                      // the take in use is the first card
  $("wall").replaceChildren(...kept.map(k => card(k, k === best && kept.length > 1)));
  $("inUse").hidden = !(S.file && S.file.before);
  if (S.file && S.file.before) $("inUse").replaceChildren(el("span", {text: inUse ? `In use: ${inUse.id}, ${inUse.label}.` : "A take was applied to this shot."}), inUse && el("button", {type: "button", text: "Show " + inUse.id, onclick: () => { const c = document.querySelector(`[data-take="${inUse.id}"]`); if (c) { const d = c.closest("details"); if (d) d.open = true; c.scrollIntoView({behavior: "smooth", block: "start"}); } }}), el("button", {type: "button", text: "Put my camera back", onclick: undoUse}));
  $("dropped").replaceChildren(...gone.map(k => card(k, false)));
  $("droppedBox").hidden = !gone.length; $("droppedSum").textContent = `Dropped takes (${gone.length})`;
  $("empty").hidden = takes.length > 0 || S.busy; $("explore").hidden = !takes.length && !S.busy; $("cmpToggle").hidden = takes.filter(rendered).length < 2;
  S.cmp = S.cmp.filter(id => { const k = takeById(id); return k && rendered(k); }); buildCompare();
  S.shootRaw = ""; paintShoot();
}

/* ---------- the take in use becomes a real clip (local studio) ---------- */
const ACTIVE = /^(layout|queued|waiting|running)/;
const STATE = {layout: "making the layout video in Blender", queued: "waiting its turn", "waiting for GPU": "waiting for the GPU", "waiting for the second machine": "waiting for the second machine", running: "generating", done: "done", failed: "failed"};
function usedCams(take) { const c = (take.baked || {}).cuts; return [...new Set(["A", ...(Array.isArray(c) ? c : []).map(x => x.camera)])].sort(); }
const sceneUrl = u => /^https:/.test(u) ? u : String(u).split("/").map(encodeURIComponent).join("/");
function paintShoot() {
  const box = document.querySelector(".shoot"), take = (S.file && S.file.takes || []).find(k => k.picked);
  if (!box || !take) return;
  const sh = (S.scene && S.scene.shots || []).find(x => x.id === S.shot) || {takes: []}, jobs = S.studio.jobs.filter(j => j.shot === S.shot && j.kind === "shot");
  const sig = JSON.stringify([take.id, S.studio.on, jobs, sh.takes]); if (sig === S.shootRaw) return; S.shootRaw = sig;
  const cams = usedCams(take), busy = jobs.some(j => ACTIVE.test(j.state)), accepted = cam => sh.takes.some(t => t.kind === "clip" && (t.camera || "A") === cam && t.pick);
  const kids = [el("h4", {text: "Make the real clip"})];
  if (!S.studio.on) kids.push(el("p", {text: "The local studio is off. Restart the server with --studio to turn this take into a real clip."}));
  kids.push(el("button", {type: "button", class: "go primary", text: busy ? "Making the clip..." : "Make the real clip", disabled: busy || !S.studio.on, onclick: shoot}),
    el("p", {text: `Films camera ${cams.join(" and ")} of ${take.id} in Blender as layout video, then paints a first frame and generates a clip for each camera on this machine's GPU. About 5 to 8 minutes per camera.`}));
  for (const cam of cams) {
    const job = [...jobs].reverse().find(j => j.camera === cam), clips = sh.takes.filter(t => t.kind === "clip" && (t.camera || "A") === cam), clip = clips.find(t => t.pick) || clips[clips.length - 1];
    const still = [...sh.takes].reverse().find(t => t.kind === "still" && (t.camera || "A") === cam && String(t.target).startsWith("qwen-edit"));
    const prev = (take.media || {}).cameras && take.media.cameras[cam];
    const line = el("div", {class: "st" + (job && job.state === "failed" ? " bad" : "")}, el("b", {text: cam}), job ? `${STATE[job.state] || job.state}${job.note && job.state !== "queued" ? ": " + job.note : ""}` : clip ? `${plural(clips.length, "clip")} made` : "Not made yet.");
    const kidsCam = [line];
    if (clip) {
      kidsCam.push(el("div", {class: "pair"},
        el("figure", {}, prev ? video(mediaUrl(prev), true) : el("span", {text: "No previs"}), "Previs"),
        el("figure", {}, (() => { const v = video(sceneUrl(clip.url), true); v.controls = true; return v; })(), clip.pick ? "Clip (accepted)" : "Clip")));
      if (still) kidsCam.push(el("div", {class: "first"}, el("a", {href: sceneUrl(still.url), target: "_blank", rel: "noopener"}, el("img", {src: sceneUrl(still.url), alt: "Painted first frame, camera " + cam})), "First frame. Score it before you accept: under 4, re-roll."));
      const score = el("select", {"aria-label": "Frame score for camera " + cam, onchange: e => { S.scores[cam] = e.target.value; }}, el("option", {value: "", text: "Frame score"}), ...[1, 2, 3, 4, 5].map(n => el("option", {value: String(n), text: n + " of 5", selected: S.scores[cam] === String(n)})));
      const judge = accept => act(async () => {
        const j = await api("api/takes/verdict", {shot: S.shot, camera: cam, clip: clip.url, accepted: accept, reroll: !accept, frameScore: S.scores[cam] || undefined, by: "you"});
        S.shootRaw = ""; await pollStudio(); say(accept ? `Camera ${cam} clip accepted.` : `Re-rolling camera ${cam}: job ${j.job} is queued with a new seed.`);
      });
      kidsCam.push(el("div", {class: "judge"}, score, el("button", {type: "button", class: "acc", "aria-pressed": String(!!clip.pick), text: clip.pick ? "Accepted" : "Accept", onclick: () => judge(true)}), el("button", {type: "button", text: "Re-roll", disabled: !!(job && ACTIVE.test(job.state)), onclick: () => judge(false)})));
    }
    kids.push(el("div", {class: "cam"}, ...kidsCam));
  }
  if (cams.every(accepted)) kids.push(el("button", {type: "button", class: "go primary", text: "Build the cut", disabled: S.studio.jobs.some(j => j.kind === "cut" && ACTIVE.test(j.state)), onclick: () => act(async () => { await api("api/studio/jobs", {kind: "cut", shot: S.shot}); S.shootRaw = ""; await pollStudio(); say("Building the cut. It appears in the scene's final cut when done."); })}), el("p", {text: "Every camera has an accepted clip. This joins them along the cuts."}));
  box.replaceChildren(...kids);
}
function shoot() { act(async () => { const j = await api("api/takes/shoot", {shot: S.shot}); S.shootRaw = ""; await pollStudio(); say(`Making ${j.take} from camera ${j.cameras.join(" and ")}: ${plural(j.jobs.length, "job")} queued.`); }); }
async function pollStudio() {
  clearTimeout(S.sp);
  try {
    const r = await fetch("api/studio", {cache: "no-store"}), st = r.ok && /json/.test(r.headers.get("content-type") || "") ? await r.json() : null;
    S.studio = st ? {on: true, jobs: st.jobs || []} : {on: false, jobs: []};
    S.scene = (await api("api/scene")).project; paintShoot();
  } catch (e) { /* the next poll tries again */ }
  S.sp = setTimeout(pollStudio, 3000);
}

/* ---------- actions ---------- */
async function act(fn) { try { await fn(); } catch (e) { say(String(e.message || e), true); } }
async function load() { S.file = await api("api/takes?shot=" + encodeURIComponent(S.shot)); render(); }
function useTake(id) {
  act(async () => {
    const j = await api("api/takes/pick", {shot: S.shot, take: id}); S.file = j.takes; render(true);
    const k = takeById(id), r = j.replaced || {}, blocks = k && k.parts && k.parts.blocking && k.parts.blocking !== "as blocked";
    const lost = [r.cameras && plural(r.cameras, "extra camera"), r.cuts && plural(r.cuts, "cut")].filter(Boolean).join(" and ");
    say(`${id} is now this shot's camera and cuts${blocks ? ", with its blocking" : ""}. It replaced your camera${lost ? ", " + lost : ""}${blocks ? " and your blocking" : ""}; they are saved. Go back to the scene to keep working.`, false, {label: "Undo", run: undoUse});
    window.scrollTo({top: 0, behavior: "smooth"});
  });
}
function undoUse() {
  act(async () => { const j = await api("api/takes/undo", {shot: S.shot}); S.file = j.takes; render(true); say("Your own camera and cuts are back on this shot. Actors and props you changed since then stay as they are.", false, S.file.redo && {label: "Undo", run: redoUse}); window.scrollTo({top: 0, behavior: "smooth"}); });
}
function redoUse() {
  act(async () => { const j = await api("api/takes/redo", {shot: S.shot}); S.file = j.takes; render(true); say("The take is back on this shot, with the changes you had made to it."); });
}
function explore() {
  act(async () => {
    if (S.file && S.file.takes && S.file.takes.length && !confirm("Make a new set of takes for this shot? The take in use and the takes you marked Keep stay. The others, and their notes, are replaced.")) return;
    say(""); await api("api/takes/explore", {shot: S.shot, count: +$("count").value, blocking: $("blocking").checked});
    S.started = true; watch();
  });
}
function showProgress(st) {
  $("noBlender").hidden = st.blender !== false;
  S.busy = st.running && st.shot === S.shot;
  $("progress").hidden = !S.busy; $("explore").disabled = $("exploreFirst").disabled = st.running;
  if (S.busy) {
    $("empty").hidden = true; $("explore").hidden = false;
    $("progText").textContent = st.done < st.total ? `Blender is rendering take ${Math.min(st.done + 1, st.total)} of ${st.total}. Finished takes appear below.` : "Finishing up.";
    $("progBar").max = Math.max(1, st.total); $("progBar").value = st.done;
  } else if (st.running) say("Takes are being made for another shot. Wait for them to finish before exploring here.");
}
async function watch() {
  clearTimeout(S.poll);
  try {
    const st = await api("api/takes/status"), was = S.busy || S.started, first = !S.watched; showProgress(st);
    S.watched = true;
    if (S.busy || was) await load();
    // A job that failed before the first poll (no Blender, say) never showed as running: report it all the same.
    if (was && !st.running) { S.started = false; render(true); st.error ? say(`The takes did not finish. ${st.error}`, true) : say("New takes are ready."); }
    else if (first && !st.running && st.error && st.shot === S.shot) say(`The last explore did not finish. ${st.error}`, true);
    if (st.running) S.poll = setTimeout(watch, 1500);
  } catch (e) { S.poll = setTimeout(watch, 4000); }
}

/* ---------- compare: two takes side by side, in sync ---------- */
function toggleCompare(id, on) {
  S.cmp = S.cmp.filter(x => x !== id); if (on) S.cmp.push(id);
  if (S.cmp.length > 2) { const out = S.cmp.shift(); say(`Comparing ${S.cmp[0]} and ${S.cmp[1]}. ${out} was taken out: only two play side by side.`); }
  document.querySelectorAll(".pickBox input").forEach(i => { i.checked = S.cmp.includes(i.closest(".take").dataset.take); });
  buildCompare();
}
let cmpVids = [];
function buildCompare() {
  document.body.classList.toggle("comparing", S.comparing); $("compare").hidden = !S.comparing; $("cmpToggle").setAttribute("aria-pressed", String(S.comparing));
  const two = S.comparing && S.cmp.length === 2, key = two ? S.cmp.join("|") : "";
  $("cmpHint").hidden = two; $("cmpPair").hidden = $("cmpRow").hidden = !two;
  if ($("cmpPair").dataset.key === key) return; $("cmpPair").dataset.key = key;
  cmpVids = []; $("cmpPair").replaceChildren();
  if (!two) return;
  for (const id of S.cmp) {
    const k = takeById(id), v = el("video", {muted: true, loop: true, playsInline: true, preload: "auto", src: mediaUrl(k.media.cut)});
    v.setAttribute("muted", ""); v.setAttribute("playsinline", ""); cmpVids.push(v);
    const fig = el("figure", {class: cmpVids.length > 1 ? "small" : ""}, el("div", {class: "screen"}, v), el("figcaption", {}, el("b", {text: id}), k.label || ""), el("button", {type: "button", class: "primary", text: "Use " + id, onclick: () => useTake(id)}));
    v.onclick = () => { if (fig.classList.contains("small") && matchMedia("(max-width:559px)").matches) { S.cmp.reverse(); buildCompare(); } };   // phone: tap the small one to swap
    $("cmpPair").append(fig);
  }
  const [a, b] = cmpVids;                                           // the left take leads; the right one is pulled back whenever it drifts
  a.ontimeupdate = () => { if (Math.abs(b.currentTime - a.currentTime) > 0.15 && b.readyState > 0) b.currentTime = a.currentTime; };
  let ready = 0; for (const v of cmpVids) v.oncanplay = () => { v.oncanplay = null; if (++ready === 2) cmpPlay(true); };
  $("cmpPlay").textContent = "Pause";
}
function cmpPlay(on) { for (const v of cmpVids) on ? v.play().catch(() => {}) : v.pause(); $("cmpPlay").textContent = on ? "Pause" : "Play"; }

/* ---------- start ---------- */
$("explore").onclick = $("exploreFirst").onclick = explore;
$("cmpToggle").onclick = () => { S.comparing = !S.comparing; if (!S.comparing) cmpPlay(false); buildCompare(); if (S.comparing) window.scrollTo({top: 0, behavior: "smooth"}); };
$("cmpPlay").onclick = () => cmpPlay(cmpVids[0] && cmpVids[0].paused);
$("cmpRestart").onclick = () => { for (const v of cmpVids) v.currentTime = 0; cmpPlay(true); };
$("shot").onchange = e => { S.watched = false; S.shot = e.target.value; S.cmp = []; S.src.clear(); S.raw = ""; history.replaceState(null, "", "?shot=" + encodeURIComponent(S.shot)); say(""); act(async () => { await load(); await watch(); }); };
act(async () => {
  const j = await api("api/scene"), shots = j.project && j.project.shots || [];
  if (!shots.length) return say("This scene has no shots yet. Go back to the scene and add one.", true);
  if (!shots.some(s => s.id === S.shot)) S.shot = shots[0].id;
  $("shot").replaceChildren(...shots.map((s, i) => el("option", {value: s.id, text: `${i + 1}. ${s.name}`, selected: s.id === S.shot})));
  await load(); await watch(); pollStudio();
}).then(() => { if (!S.file) say("Open this page from the local server: npm start, then choose Takes on a shot.", true); });

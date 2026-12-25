// Summarises the metrics log (events from <sceneDir>/media/metrics.jsonl) into the numbers behind the claim "fewer
// generations per finished shot". Pure: no file or DOM access. Anything not measured is null, never a guess.

const sum = list => list.reduce((s, v) => s + v, 0);
const num = v => typeof v === "number" && Number.isFinite(v);

// Seconds since the shot's latest explore event, or null when it was never explored.
export function secondsSinceExplore(events, shot, nowMs) {
  const e = [...events].reverse().find(x => x.event === "explore" && x.shot === shot);
  const t = e && Date.parse(e.t);
  return Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 100) / 10) : null;
}

// One entry per shot that has any event, in order of first appearance.
export function summarize(events) {
  const by = new Map();
  for (const e of events) { if (!e || !e.shot) continue; if (!by.has(e.shot)) by.set(e.shot, []); by.get(e.shot).push(e); }
  return [...by].map(([shot, list]) => summarizeShot(shot, list));
}

export function summarizeShot(shot, list) {
  const of = k => list.filter(e => e.event === k);
  const explores = of("explore"), reviews = new Map();
  for (const r of of("review")) reviews.set(r.take, r.verdict || null);          // the latest verdict per take wins; null clears it
  const verdicts = [...reviews.values()];
  let picked = null, secondsToPick = null;
  for (const e of list) {
    if (e.event === "pick") { picked = e.take; secondsToPick = num(e.secondsSinceExplore) ? e.secondsSinceExplore : null; }
    if (e.event === "undo") { picked = null; secondsToPick = null; }
  }
  const layouts = of("layout"), gens = of("generation"), seconds = gens.filter(g => num(g.seconds));
  const last = new Map();                                                        // camera -> its latest verdict
  for (const v of of("verdict")) last.set(v.camera, v);
  const accepted = [...last].filter(([, v]) => v.accepted === true).map(([c]) => c).sort();
  const scores = [...last].filter(([, v]) => num(v.frameScore)).map(([camera, v]) => ({camera, frameScore: v.frameScore}));
  const n = gens.length, checked = gens.filter(g => g.firstChecked === true && num(g.firstTries));
  return {
    shot,
    previs: {
      explores: explores.length,
      offered: explores.length ? sum(explores.map(e => +e.takes || 0)) : null,
      kept: reviews.size ? verdicts.filter(v => v === "keep").length : null,
      dropped: reviews.size ? verdicts.filter(v => v === "drop").length : null,
      renderSeconds: explores.some(e => num(e.seconds)) ? round(sum(explores.filter(e => num(e.seconds)).map(e => e.seconds))) : null
    },
    picked, secondsToPick,
    layout: {runs: layouts.length, seconds: layouts.some(l => num(l.seconds)) ? round(sum(layouts.filter(l => num(l.seconds)).map(l => l.seconds))) : null, cameras: [...new Set(layouts.flatMap(l => l.cameras || []))].sort()},
    generations: n, done: gens.filter(g => g.state === "done").length, failed: gens.filter(g => g.state === "failed").length,
    fromTakes: gens.filter(g => /^take /.test(g.source || "")).length,
    accepted, frameScores: scores,
    rerolls: n ? Math.max(0, n - accepted.length) : null,
    perAccepted: n && accepted.length ? round(n / accepted.length) : null,
    gpuMinutes: seconds.length ? round(sum(seconds.map(g => g.seconds)) / 60) : null,
    // First frames painted before the clips, and how many of them the people counter turned down (null: no job was checked).
    firstFrames: gens.some(g => num(g.firstTries)) ? {painted: sum(gens.filter(g => num(g.firstTries)).map(g => g.firstTries)),
      rejected: checked.length ? sum(checked.map(g => g.firstTries - (g.state === "done" ? 1 : 0))) : null, jobsChecked: checked.length} : null,
    clipProblems: gens.filter(g => Array.isArray(g.problems) && g.problems.length).length,
    queueMinutes: gens.some(g => num(g.waitSeconds)) ? round(sum(gens.filter(g => num(g.waitSeconds)).map(g => g.waitSeconds)) / 60) : null
  };
}

const round = v => Math.round(v * 10) / 10;
// Words for a possibly missing number.
export const shown = (v, unit) => v === null || v === undefined ? "not measured yet" : `${v}${unit || ""}`;

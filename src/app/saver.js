// Saves the scene to its file and does not give up: a save that fails is reported and tried again until one works.
// No DOM, so it runs in tests. send() saves what is on screen now; report("") means everything is saved, any other text
// is the reason it is not.
export function createSaver({send, report, wait = 500, retry = 3000}) {
  let timer = 0, turn = 0, last = Promise.resolve();
  const s = {pending: false};                                // true from a change until the file has it
  const later = ms => { clearTimeout(timer); timer = setTimeout(() => s.now().catch(() => {}), ms); };
  async function run() {
    clearTimeout(timer);
    const mine = turn;
    try { await send(); }
    catch (e) { s.pending = true; report(String(e && e.message || e)); later(retry); throw e; }
    if (mine === turn) { s.pending = false; report(""); }
  }
  s.soon = () => { turn++; s.pending = true; later(wait); };
  s.now = () => { s.pending = true; return last = last.then(run, run); };       // one at a time: two at once would refuse each other
  return s;
}

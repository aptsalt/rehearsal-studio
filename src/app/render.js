// Canvas drawing: the camera view in three styles, and the top-down floor plan.
import {STAGE, clamp, aspectOf, lineSeconds} from "../core/util.js";
import {camAt, aimAt, charAt, charPos} from "../core/sampling.js";
import {joints, STICK_LINES, OPENPOSE_ORDER, OPENPOSE_LIMBS, OPENPOSE_COLORS} from "../core/figure.js";
import {makeView, clipLine, propCorners, optics, NEAR} from "../core/camera.js";

const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, Liberation Mono, monospace", SANS = "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif";

// style is "stick" (rehearsal view), "pose" (OpenPose skeleton on black) or "depth" (approximate depth map).
export function drawCam(g, W, H, P, sh, t, o) {
  const V = makeView(sh, t, W, H);
  g.lineCap = "round"; g.lineJoin = "round"; g.globalAlpha = 1; g.setLineDash([]);
  if (o.style === "pose") return drawPose(g, W, H, sh, t, V);
  if (o.style === "depth") return drawDepth(g, W, H, P, sh, t, V);
  const th = o.theme, k = W / 420;                           // k keeps text readable on large export frames
  g.fillStyle = th.floor; g.fillRect(0, 0, W, H);
  const line = (p, q, color, wWorld, minW) => {
    const s = clipLine(V, p, q); if (!s) return;
    g.strokeStyle = color; g.lineWidth = clamp(V.o.f * wWorld / s[2], minW, 16 * Math.max(1, k));
    g.beginPath(); g.moveTo(s[0][0], s[0][1]); g.lineTo(s[1][0], s[1][1]); g.stroke();
  };
  for (let x = -STAGE.w / 2; x <= STAGE.w / 2; x++) line([x, 0, -STAGE.d / 2], [x, 0, STAGE.d / 2], th.line, 0.012, Math.abs(x) === STAGE.w / 2 ? 1.4 : 0.6);
  for (let z = -STAGE.d / 2; z <= STAGE.d / 2; z++) line([-STAGE.w / 2, 0, z], [STAGE.w / 2, 0, z], th.line, 0.012, Math.abs(z) === STAGE.d / 2 ? 1.4 : 0.6);
  const items = [];
  for (const p of sh.props) items.push({z: V.toCam([p.x, p.h / 2, p.y])[2], draw() {
    const c = propCorners(p);
    for (let i = 0; i < 4; i++) {
      const a = c[i], b = c[(i + 1) % 4];
      line([a[0], 0, a[1]], [b[0], 0, b[1]], th.muted, 0.02, 1); line([a[0], p.h, a[1]], [b[0], p.h, b[1]], th.muted, 0.02, 1); line([a[0], 0, a[1]], [a[0], p.h, a[1]], th.muted, 0.02, 1);
    }
    const q = V.toCam([p.x, p.h, p.y]);
    if (q[2] > NEAR && o.slate) { const s = V.scr(q); g.fillStyle = th.muted; g.font = `${11 * k}px ${MONO}`; g.textAlign = "center"; g.fillText(p.label, s[0], s[1] - 5 * k); }
  }});
  for (const c of sh.chars) {
    const st = charAt(sh, c, t);
    items.push({z: V.toCam([st.x, 1, st.y])[2], draw() {
      const J = joints(st, t);
      for (const [a, b] of STICK_LINES) line(J[a], J[b], c.color, a === "nose" ? 0.035 : 0.055, a === "nose" ? 1.5 : 2);
      const q = V.toCam(J.head);
      if (q[2] > NEAR) {
        const s = V.scr(q), r = clamp(V.o.f * 0.115 / q[2], 2.5, W);
        g.beginPath(); g.arc(s[0], s[1], r, 0, 7); g.fillStyle = th.floor; g.fill();
        g.strokeStyle = c.color; g.lineWidth = clamp(V.o.f * 0.05 / q[2], 2, 16 * Math.max(1, k)); g.stroke();
        if (o.slate) { g.fillStyle = th.ink; g.font = `500 ${12 * k}px ${SANS}`; g.textAlign = "center"; g.fillText(c.name, s[0], s[1] - r - 7 * k); }
      }
    }});
  }
  items.sort((a, b) => b.z - a.z).forEach(i => i.draw());
  if (o.thirds) {
    g.strokeStyle = th.muted; g.globalAlpha = 0.5; g.lineWidth = 1; g.beginPath();
    for (const u of [1 / 3, 2 / 3]) { g.moveTo(W * u, 0); g.lineTo(W * u, H); g.moveTo(0, H * u); g.lineTo(W, H * u); }
    g.stroke(); g.globalAlpha = 1;
  }
  if (o.slate) {
    const said = (sh.lines || []).filter(l => t >= l.t && t < l.t + lineSeconds(l.text)).pop();
    if (said) {
      const text = `${said.who ? said.who.toUpperCase() + ": " : ""}${said.text}`;
      g.font = `500 ${13 * k}px ${SANS}`; g.textAlign = "center";
      const tw = Math.min(W - 16 * k, g.measureText(text).width + 16 * k);
      g.fillStyle = th.panel; g.globalAlpha = 0.85; g.fillRect(W / 2 - tw / 2, H - 46 * k, tw, 22 * k); g.globalAlpha = 1;
      g.fillStyle = th.ink; g.fillText(text, W / 2, H - 30 * k, W - 24 * k);
    }
    g.fillStyle = th.ink; g.font = `500 ${11 * k}px ${MONO}`; g.textAlign = "left";
    g.fillText(`S${o.index + 1} ${sh.name}  ${t.toFixed(2)}s  ${Math.round(V.c.lens)}mm`, 8 * k, H - 9 * k);
  }
}

function drawPose(g, W, H, sh, t, V) {
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H);
  const people = sh.chars.map(c => { const st = charAt(sh, c, t); return {z: V.toCam([st.x, 1, st.y])[2], J: joints(st, t)}; }).sort((a, b) => b.z - a.z);
  for (const {J} of people) {
    const pts = OPENPOSE_ORDER.map(k => { const q = V.toCam(J[k]); return q[2] < NEAR ? null : [...V.scr(q), q[2]]; });
    OPENPOSE_LIMBS.forEach(([a, b], i) => {
      if (!pts[a] || !pts[b]) return;
      const col = OPENPOSE_COLORS[i], z = (pts[a][2] + pts[b][2]) / 2;
      g.strokeStyle = `rgba(${col[0]},${col[1]},${col[2]},0.72)`; g.lineWidth = clamp(V.o.f * 0.05 / z, 2.5, W / 22);
      g.beginPath(); g.moveTo(pts[a][0], pts[a][1]); g.lineTo(pts[b][0], pts[b][1]); g.stroke();
    });
    pts.forEach((p, i) => {
      if (!p) return;
      const col = OPENPOSE_COLORS[i];
      g.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`; g.beginPath(); g.arc(p[0], p[1], clamp(V.o.f * 0.03 / p[2], 2, W / 40), 0, 7); g.fill();
    });
  }
}

// Near is light, far is dark, like the depth maps video models are trained with. It is drawn from the
// blocking geometry, so it is an approximation: capsule limbs and box props, with no clothing or set detail.
function drawDepth(g, W, H, P, sh, t, V) {
  const ar = aspectOf(P);
  let zmin = 1e9;
  for (let k = 0; k <= 6; k++) {
    const tt = sh.duration * k / 6, Vk = makeView(sh, tt, ar, 1);
    for (const c of sh.chars) { const p = charPos(c, tt), z = Vk.toCam([p.x, 1, p.y])[2]; if (z > 0.3) zmin = Math.min(zmin, z); }
    for (const p of sh.props) { const z = Vk.toCam([p.x, p.h / 2, p.y])[2]; if (z > 0.3) zmin = Math.min(zmin, z); }
  }
  const near = Math.max(0.5, (zmin > 50 ? 2 : zmin) * 0.8), far = 22;
  const shade = z => { const v = clamp((1 / Math.max(z, 0.05) - 1 / far) / (1 / near - 1 / far), 0, 1), c = Math.round(16 + 239 * v); return `rgb(${c},${c},${c})`; };
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H);
  g.save(); g.translate(W / 2, H / 2); g.rotate(V.roll);
  const R = Math.hypot(W, H) / 2 + 2, step = Math.max(1, Math.round(H / 360));
  for (let v = -R; v < R; v += step) {                       // floor: every screen row sits at one depth
    const dy = (-v / V.o.f) * V.up0[1] + V.fw[1];
    if (dy < -1e-4) { g.fillStyle = shade(V.c.h / -dy); g.fillRect(-R, v, 2 * R, step + 0.6); }
  }
  g.restore();
  const items = [];
  for (const p of sh.props) {
    const c = propCorners(p), lo = c.map(q => [q[0], 0, q[1]]), hi = c.map(q => [q[0], p.h, q[1]]);
    const faces = [hi, ...[0, 1, 2, 3].map(i => [lo[i], lo[(i + 1) % 4], hi[(i + 1) % 4], hi[i]])];
    for (const f of faces) {
      const q = f.map(v => V.toCam(v)); if (q.some(v => v[2] < NEAR)) continue;
      const z = q.reduce((a, v) => a + v[2], 0) / q.length;
      items.push({z, draw() { g.fillStyle = shade(z); g.beginPath(); q.forEach((v, i) => { const s = V.scr(v); i ? g.lineTo(s[0], s[1]) : g.moveTo(s[0], s[1]); }); g.closePath(); g.fill(); }});
    }
  }
  for (const c of sh.chars) {
    const st = charAt(sh, c, t), J = joints(st, t);
    for (const [a, b] of STICK_LINES) {
      if (a === "nose") continue;
      const s = clipLine(V, J[a], J[b]); if (!s) continue;
      const wide = a === "hip" && b === "neck" ? 0.3 : a === "hip" || a === "neck" ? 0.16 : 0.12;
      items.push({z: s[2], draw() { g.strokeStyle = shade(s[2]); g.lineWidth = Math.max(2, V.o.f * wide / s[2]); g.beginPath(); g.moveTo(s[0][0], s[0][1]); g.lineTo(s[1][0], s[1][1]); g.stroke(); }});
    }
    const q = V.toCam(J.head);
    if (q[2] > NEAR) items.push({z: q[2] - 0.05, draw() { const s = V.scr(q); g.fillStyle = shade(q[2]); g.beginPath(); g.arc(s[0], s[1], Math.max(2, V.o.f * 0.12 / q[2]), 0, 7); g.fill(); }});
  }
  items.sort((a, b) => b.z - a.z).forEach(i => i.draw());
}

// The plan view. Returns the scale so the caller can convert pointer positions to metres.
export function drawFloor(g, W, H, P, sh, t, o) {
  const s = W / (STAGE.w + 3.4), th = o.theme, sel = o.sel || {};
  const w2s = (x, y) => [W / 2 + x * s, H / 2 + y * s];
  g.lineCap = "butt"; g.globalAlpha = 1; g.setLineDash([]);
  g.fillStyle = th.paper; g.fillRect(0, 0, W, H);
  const [x0, y0] = w2s(-STAGE.w / 2, -STAGE.d / 2);
  g.fillStyle = th.floor; g.fillRect(x0, y0, STAGE.w * s, STAGE.d * s);
  g.strokeStyle = th.line; g.lineWidth = 1; g.beginPath();
  for (let x = -STAGE.w / 2; x <= STAGE.w / 2; x++) { const [a, b] = w2s(x, -STAGE.d / 2); g.moveTo(a, b); g.lineTo(a, b + STAGE.d * s); }
  for (let y = -STAGE.d / 2; y <= STAGE.d / 2; y++) { const [a, b] = w2s(-STAGE.w / 2, y); g.moveTo(a, b); g.lineTo(a + STAGE.w * s, b); }
  g.stroke();
  g.fillStyle = th.muted; g.font = `10px ${MONO}`; g.textAlign = "left"; g.fillText("1 square = 1 m", x0, y0 - 5);
  for (const p of sh.props) {
    const c = propCorners(p).map(q => w2s(q[0], q[1])), on = sel.type === "prop" && sel.id === p.id;
    g.beginPath(); c.forEach((q, i) => i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1])); g.closePath();
    g.fillStyle = th.panel; g.fill(); g.strokeStyle = on ? th.ink : th.muted; g.lineWidth = on ? 2.5 : 1.2; g.stroke();
    const [lx, ly] = w2s(p.x, p.y); g.fillStyle = th.muted; g.textAlign = "center"; g.fillText(p.label, lx, ly + 3);
  }
  const path = (keys, color) => {
    if (keys.length < 2) return;
    g.strokeStyle = color; g.lineWidth = 1.5; g.setLineDash([5, 4]); g.beginPath();
    keys.forEach((k, i) => { const q = w2s(k.x, k.y); i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1]); });
    g.stroke(); g.setLineDash([]); g.fillStyle = color;
    keys.forEach(k => { const q = w2s(k.x, k.y); g.beginPath(); g.arc(q[0], q[1], 2.5, 0, 7); g.fill(); });
  };
  for (const c of sh.chars) path(c.keys, c.color);
  path(sh.cam.keys, th.tape);
  if (sh.aim.mode === "point") path(sh.aim.keys, th.muted);
  const cam = camAt(sh, t), aim = aimAt(sh, t), hd = Math.atan2(aim.y - cam.y, aim.x - cam.x), op = optics(cam.lens, aspectOf(P), 1);
  const [cx, cy] = w2s(cam.x, cam.y), reach = (Math.hypot(aim.x - cam.x, aim.y - cam.y) * 1.35 + 1) * s;
  g.fillStyle = th.tape; g.globalAlpha = 0.14; g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, reach, hd - op.hf / 2, hd + op.hf / 2); g.closePath(); g.fill(); g.globalAlpha = 1;
  const [ax, ay] = w2s(aim.x, aim.y);
  g.strokeStyle = th.tape; g.lineWidth = 1; g.setLineDash([2, 4]); g.beginPath(); g.moveTo(cx, cy); g.lineTo(ax, ay); g.stroke(); g.setLineDash([]);
  if (sh.aim.mode === "point") { g.lineWidth = sel.type === "aim" ? 2.5 : 1.5; g.beginPath(); g.arc(ax, ay, 8, 0, 7); g.moveTo(ax - 12, ay); g.lineTo(ax + 12, ay); g.moveTo(ax, ay - 12); g.lineTo(ax, ay + 12); g.stroke(); }
  for (const c of sh.chars) {
    const st = charAt(sh, c, t), [x, y] = w2s(st.x, st.y), r = Math.max(11, 0.3 * s);
    g.strokeStyle = c.color; g.lineWidth = 3; g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(st.face) * (r + 8), y + Math.sin(st.face) * (r + 8)); g.stroke();
    g.fillStyle = c.color; g.beginPath(); g.arc(x, y, r, 0, 7); g.fill();
    if (sel.type === "char" && sel.id === c.id) { g.strokeStyle = th.ink; g.lineWidth = 2.5; g.beginPath(); g.arc(x, y, r + 3, 0, 7); g.stroke(); }
    g.fillStyle = "#fff"; g.font = `600 12px ${SANS}`; g.textAlign = "center"; g.fillText((c.name[0] || "?").toUpperCase(), x, y + 4);
  }
  g.save(); g.translate(cx, cy); g.rotate(hd); g.fillStyle = th.tape; g.fillRect(-11, -8, 18, 16);
  g.beginPath(); g.moveTo(7, -4); g.lineTo(15, -9); g.lineTo(15, 9); g.lineTo(7, 4); g.fill();
  if (sel.type === "cam") { g.strokeStyle = th.ink; g.lineWidth = 2.5; g.strokeRect(-14, -11, 32, 22); }
  g.restore();
  g.fillStyle = "#fff"; g.font = `600 10px ${MONO}`; g.textAlign = "center"; g.fillText(o.camId || "A", cx - 2, cy + 3.5);
  // Other cameras on this performance: smaller, muted, with their letter. Tap one to switch to it.
  for (const oc of o.others || []) {
    const v = {...sh, cam: oc.cam, aim: oc.aim}, c2 = camAt(v, t), a2 = aimAt(v, t), [ox, oy] = w2s(c2.x, c2.y), h2 = Math.atan2(a2.y - c2.y, a2.x - c2.x);
    g.save(); g.translate(ox, oy); g.rotate(h2); g.globalAlpha = 0.75; g.fillStyle = th.muted; g.fillRect(-9, -7, 14, 14);
    g.beginPath(); g.moveTo(5, -3); g.lineTo(12, -7); g.lineTo(12, 7); g.lineTo(5, 3); g.fill();
    if (oc.live) { g.globalAlpha = 1; g.strokeStyle = "#e03131"; g.lineWidth = 2; g.strokeRect(-11, -9, 18, 18); }
    g.restore();
    g.fillStyle = "#fff"; g.font = `600 9px ${MONO}`; g.fillText(oc.id, ox - 2, oy + 3);
  }
  // Path handles of the selected track: S and E, numbered points between, + to bend a segment.
  for (const hd2 of o.handles || []) {
    const [hx, hy] = w2s(hd2.x, hd2.y);
    if (hd2.kind === "mid") {
      g.globalAlpha = 0.85; g.fillStyle = th.panel; g.strokeStyle = o.handleColor || th.ink; g.lineWidth = 1.5;
      g.beginPath(); g.arc(hx, hy, 7, 0, 7); g.fill(); g.stroke(); g.globalAlpha = 1;
      g.fillStyle = o.handleColor || th.ink; g.font = `600 11px ${SANS}`; g.fillText("+", hx, hy + 4);
    } else {
      const big = hd2.label === "S" || hd2.label === "E";
      g.fillStyle = hd2.active ? th.ink : o.handleColor || th.ink; g.strokeStyle = th.paper; g.lineWidth = 2;
      g.beginPath(); g.arc(hx, hy, big ? 10 : 8, 0, 7); g.fill(); g.stroke();
      g.fillStyle = "#fff"; g.font = `600 ${big ? 11 : 9}px ${MONO}`; g.fillText(hd2.label, hx, hy + 4);
    }
  }
  return {W, H, s};
}

// live/tracker.js with exact tracks: a synthetic front end projects a known
// point cloud through a known camera path, so the geometry (two-view start,
// pose per frame, keyframes, triangulation, local bundle adjustment) is graded
// against the truth without a tracker's own errors in the way.
import { LiveTracker, TRACKING } from '../../src/live/tracker.js';
import { jacobiEigen, rodrigues, m3mul } from '../../src/sfm/geometry.js';
import { bundleAdjust } from '../../src/sfm/ba.js';

const W = 480, H = 270, F = 352, CX = (W - 1) / 2, CY = (H - 1) / 2;
let seed = 99;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-9, rnd()))) * Math.cos(2 * Math.PI * rnd());

// a room-sized cloud in front of the walk
const PTS = Array.from({ length: 6000 }, () => [rnd() * 16 - 8, rnd() * 5 - 2.5, 3 + rnd() * 7]);

/** world-to-camera pose looking from C along yaw (about y) and pitch (about x) */
function poseAt(C, yaw, pitch) {
  const R = Array.from(m3mul(rodrigues([pitch, 0, 0]), rodrigues([0, yaw, 0])));
  return { R, t: [-(R[0] * C[0] + R[1] * C[1] + R[2] * C[2]), -(R[3] * C[0] + R[4] * C[1] + R[5] * C[2]), -(R[6] * C[0] + R[7] * C[1] + R[8] * C[2])], C };
}

class SynthFront {
  constructor(path, noise) { this.path = path; this.noise = noise; this.i = -1; }
  project(pi) {
    const { R, t } = this.path[this.i], X = PTS[pi];
    const z = R[6] * X[0] + R[7] * X[1] + R[8] * X[2] + t[2];
    if (z < 0.5) return null;
    const x = F * (R[0] * X[0] + R[1] * X[1] + R[2] * X[2] + t[0]) / z + CX;
    const y = F * (R[3] * X[0] + R[4] * X[1] + R[5] * X[2] + t[1]) / z + CY;
    if (x < 8 || y < 8 || x > W - 9 || y > H - 9) return null;
    return [x + this.noise * gauss(), y + this.noise * gauss()];
  }
  advance(_, tracks) {
    this.i++;
    const kept = [];
    for (const tk of tracks) { const p = this.project(tk.tag); if (p) { tk.x = p[0]; tk.y = p[1]; kept.push(tk); } }
    return kept;
  }
  spawn(tracks, max) {
    const held = new Set(tracks.map((tk) => tk.tag));
    const out = [];
    for (let tries = 0; tries < 4000 && out.length < max; tries++) {
      const pi = (rnd() * PTS.length) | 0;
      if (held.has(pi)) continue;
      const p = this.project(pi);
      if (p) { held.add(pi); out.push({ x: p[0], y: p[1], tag: pi }); }
    }
    return out;
  }
}

/** similarity taking points a onto b (Horn); returns the mapping and its scale */
function align(a, b) {
  const n = a.length, ca = [0, 0, 0], cb = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { ca[k] += a[i][k] / n; cb[k] += b[i][k] / n; }
  const S = new Float64Array(9);
  let va = 0;
  for (let i = 0; i < n; i++) {
    const p = a[i].map((v, k) => v - ca[k]), q = b[i].map((v, k) => v - cb[k]);
    va += p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r * 3 + c] += p[r] * q[c];
  }
  const [Sxx, Sxy, Sxz, Syx, Syy, Syz, Szx, Szy, Szz] = S;
  const { vals, vecs } = jacobiEigen(Float64Array.from([
    Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx,
    Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz,
    Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy,
    Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz]), 4);
  let best = 0;
  for (let k = 1; k < 4; k++) if (vals[k] > vals[best]) best = k;
  const [w, x, y, z] = [vecs[best], vecs[4 + best], vecs[8 + best], vecs[12 + best]];
  const R = [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y), 2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x), 2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)];
  const rot = (p) => [R[0] * p[0] + R[1] * p[1] + R[2] * p[2], R[3] * p[0] + R[4] * p[1] + R[5] * p[2], R[6] * p[0] + R[7] * p[1] + R[8] * p[2]];
  let num = 0;
  for (let i = 0; i < n; i++) { const p = rot(a[i].map((v, k) => v - ca[k])); for (let k = 0; k < 3; k++) num += p[k] * (b[i][k] - cb[k]); }
  const s = num / va;
  return { s, map: (p) => { const q = rot(p.map((v, k) => v - ca[k])); return q.map((v, k) => s * v + cb[k]); } };
}

const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** late: the adjustments' results come back this many frames after they were asked for */
async function run(name, path, { noise = 0.3, maxAte, maxScale, late = 0 }) {
  const waiting = [];
  let i = 0;
  const adjust = late && (async (problem, opts) => {
    const r = await bundleAdjust(problem, opts), due = i + late * (opts.refineF ? 3 : 1);
    return new Promise((res) => waiting.push({ due, give: () => res({ cams: problem.cams, points: problem.points, ...r }) }));
  });
  const tr = new LiveTracker({ w: W, h: H, f: F, frontEnd: new SynthFront(path, noise), ...(late ? { adjust } : {}) });
  const got = [];
  for (; i < path.length; i++) {
    for (let k = waiting.length - 1; k >= 0; k--) if (waiting[k].due <= i) waiting.splice(k, 1)[0].give();
    await new Promise(setImmediate);
    const s = await tr.push(null, i / 30);
    const { R, t } = s;
    got.push({ ok: s.state === TRACKING && s.segment === 0, C: [-(R[0] * t[0] + R[3] * t[1] + R[6] * t[2]), -(R[1] * t[0] + R[4] * t[1] + R[7] * t[2]), -(R[2] * t[0] + R[5] * t[1] + R[8] * t[2])] });
  }
  // what R is off a rotation must not grow along the walk (it doubled per keyframe until 2026-12-22)
  const off = Math.max(...tr.keyframes.map(({ R }) => Math.abs(Math.hypot(R[0], R[1], R[2]) - 1) + Math.abs(R[0] * R[3] + R[1] * R[4] + R[2] * R[5])));
  assert(off < 1e-9, `${name}: after ${tr.keyframes.length} keyframes a pose is ${off.toExponential(1)} off a rotation`);
  const idx = got.map((g, i) => (g.ok ? i : -1)).filter((i) => i >= 0);
  assert(tr.stats.lost === 0, `${name}: lost the map ${tr.stats.lost} times`);
  assert(idx.length > 0.85 * path.length, `${name}: a pose on only ${idx.length} of ${path.length} frames`);
  const a = idx.map((i) => got[i].C), b = idx.map((i) => path[i].C);
  const T = align(a, b);
  let len = 0;
  for (let k = 1; k < b.length; k++) len += dist(b[k], b[k - 1]);
  const rmse = Math.sqrt(a.reduce((s, p, k) => s + dist(T.map(p), b[k]) ** 2, 0) / a.length);
  const ate = 100 * rmse / len;
  // scale held along the walk: the similarity of each third against the whole
  const third = Math.floor(a.length / 3);
  const scales = [0, 1, 2].map((k) => align(a.slice(k * third, (k + 1) * third), b.slice(k * third, (k + 1) * third)).s / T.s);
  const drift = Math.max(...scales) / Math.min(...scales);
  assert(ate <= maxAte, `${name}: ATE ${ate.toFixed(2)} % of the path (scales ${scales.map((v) => v.toFixed(2)).join(' ')})`);
  assert(drift <= maxScale, `${name}: scale drifts x${drift.toFixed(2)} along the walk (${scales.map((v) => v.toFixed(2)).join(' ')})`);
  // the adjustment at the end: no lens distortion here to find, and the walk no worse
  const at = tr.keyframes.map((k) => k.frame - 1), error = () => {
    const p = tr.keyframes.map(({ R, t }) => [0, 1, 2].map((k) => -(R[k] * t[0] + R[3 + k] * t[1] + R[6 + k] * t[2]))), q = at.map((f) => path[f].C), M = align(p, q);
    return 100 * Math.sqrt(p.reduce((s, v, k) => s + dist(M.map(v), q[k]) ** 2, 0) / p.length) / len;
  };
  const before = error();
  for (const w of waiting.splice(0)) w.give();
  tr.adjust = async (problem, opts) => ({ ...await bundleAdjust(problem, opts), cams: problem.cams, points: problem.points });
  const lens = await tr.settle(), after = error();
  assert(lens && Math.abs(lens.k1) < 0.03, `${name}: settled with k1 ${lens && lens.k1}`);
  assert(after <= before + 0.05, `${name}: settling took the keyframes from ${before.toFixed(2)} to ${after.toFixed(2)} % off`);
  return `${name} ATE ${ate.toFixed(2)}% scale x${drift.toFixed(2)} (${tr.stats.keyframes} kf)`;
}

// a sideways walk past the cloud, the camera turning slowly to keep looking in
const walk = Array.from({ length: 360 }, (_, i) => {
  const u = i / 359;
  return poseAt([-4 + 8 * u, 0.15 * Math.sin(u * 9), 0.4 * Math.sin(u * 5)], 0.35 - 0.7 * u, 0.03 * Math.sin(u * 7));
});
// the same walk with a stretch in the middle where the camera only turns
const walkPan = Array.from({ length: 420 }, (_, i) => {
  const u = i / 419;
  const move = u < 0.4 ? u / 0.4 * 0.45 : u < 0.55 ? 0.45 : 0.45 + (u - 0.55) / 0.45 * 0.55;
  const pan = u < 0.4 ? 0 : u < 0.55 ? (u - 0.4) / 0.15 * 0.35 : 0.35;
  return poseAt([-4 + 8 * move, 0.15 * Math.sin(move * 9), 0], 0.35 - 0.7 * move - pan, 0);
});

const r0 = await run('exact', walk, { noise: 0, maxAte: 0.2, maxScale: 1.02 });
const r1 = await run('walk', walk, { maxAte: 1.5, maxScale: 1.1 });
const r2 = await run('walk+pan', walkPan, { maxAte: 2.5, maxScale: 1.15 });
const r3 = await run('walk, late results', walk, { late: 8, maxAte: 1.5, maxScale: 1.1 });
const r4 = await run('there and back', [...walk, ...walk.slice().reverse()], { maxAte: 1.5, maxScale: 1.1 });
console.log(`live tracker ok: ${r0}; ${r1}; ${r2}; ${r3}; ${r4}`);

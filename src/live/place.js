// live/place.js — which keyframe is this, and from where? For a camera that
// lost the map (tracker.js).
//
// A keyframe is known by its detector features next to a map point ("marks"),
// which lend them a depth. A picture is compared with the
// keyframes that look most like it; corner matches give a pose (P3P in a
// RANSAC). That pose is a proposal: the tracker still has to follow the
// keyframe's map points into the picture before it believes it.

import { p3pBearings, refinePose, reprojError } from '../sfm/geometry.js';

const ones = (v) => { v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; };
const apart = (a, i, b, j) => { let d = 0; for (let k = 0; k < 8; k++) d += ones(a[i + k] ^ b[j + k]); return d; };

/** a zero-mean, unit-norm copy of a small image */
export function thumbnail(img) {
  const n = img.length, out = new Float32Array(n);
  let m = 0, s = 0;
  for (let i = 0; i < n; i++) m += img[i] / n;
  for (let i = 0; i < n; i++) { out[i] = img[i] - m; s += out[i] * out[i]; }
  const k = 1 / Math.sqrt(s || 1);
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}
const alike = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

/** the affine map that takes pts { x, y } nearest to their { u, v }: [a, b, c, d, e, f],
 *  u = a x + b y + c, v = d x + e y + f */
function affine(pts) {
  const n = pts.length, m = { x: 0, y: 0, u: 0, v: 0 };
  for (const p of pts) for (const k in m) m[k] += p[k] / n;
  let xx = 1e-6, xy = 0, yy = 1e-6, xu = 0, yu = 0, xv = 0, yv = 0;
  for (const p of pts) {
    const x = p.x - m.x, y = p.y - m.y, u = p.u - m.u, v = p.v - m.v;
    xx += x * x; xy += x * y; yy += y * y; xu += x * u; yu += y * u; xv += x * v; yv += y * v;
  }
  const D = xx * yy - xy * xy;
  const a = (xu * yy - yu * xy) / D, b = (yu * xx - xu * xy) / D, d = (xv * yy - yv * xy) / D, e = (yv * xx - xv * xy) / D;
  return [a, b, m.u - a * m.x - b * m.y, d, e, m.v - d * m.x - e * m.y];
}

/** the picture (0..255) as it looks after that map: { img (0..1), x, y: where the pts are in it } */
export function turnTo(pic, w, h, pts) {
  const [a, b, c, d, e, f] = affine(pts), D = a * e - b * d, img = new Float32Array(w * h);
  for (let v = 0; v < h; v++) {
    for (let u = 0; u < w; u++) {
      const x = Math.min(w - 1.001, Math.max(0, (e * (u - c) - b * (v - f)) / D)), y = Math.min(h - 1.001, Math.max(0, (a * (v - f) - d * (u - c)) / D));
      const x0 = x | 0, y0 = y | 0, p = x - x0, q = y - y0, i = y0 * w + x0;
      img[v * w + u] = ((1 - q) * ((1 - p) * pic[i] + p * pic[i + 1]) + q * ((1 - p) * pic[i + w] + p * pic[i + w + 1])) / 255;
    }
  }
  return { img, x: Float32Array.from(pts, (p) => a * p.x + b * p.y + c), y: Float32Array.from(pts, (p) => d * p.x + e * p.y + f) };
}

/** feats { n, x, y, desc } of a keyframe, seen [{ pt, x, y }] (its map points) →
 *  { n, x, y, pt, desc }: the features within `reach` px of one, and which */
export function marksOf(feats, seen, reach = 8) {
  const x = [], y = [], pt = [], from = [];
  for (let k = 0; k < feats.n; k++) {
    let best = reach * reach, at = null;
    for (const p of seen) {
      const d = (p.x - feats.x[k]) ** 2 + (p.y - feats.y[k]) ** 2;
      if (d < best) { best = d; at = p; }
    }
    if (at) { x.push(feats.x[k]); y.push(feats.y[k]); pt.push(at.pt); from.push(k); }
  }
  const desc = new Uint32Array(8 * x.length);
  from.forEach((k, i) => desc.set(feats.desc.subarray(8 * k, 8 * k + 8), 8 * i));
  return { n: x.length, x, y, pt, desc };
}

/** the pose most matches agree on: [{ X, xn }] → { R, t, n } or null */
function vote(ms, tol, rng, iters) {
  if (ms.length < 8) return null;
  const brg = ms.map(({ xn: [x, y] }) => { const l = Math.hypot(x, y, 1); return [x / l, y / l, 1 / l]; });
  let best = null, n = 0;
  for (let it = 0; it < iters; it++) {
    const s = [0, 1, 2].map(() => (rng() * ms.length) | 0);
    if (s[0] === s[1] || s[1] === s[2] || s[0] === s[2]) continue;
    for (const { R, C } of p3pBearings(s.map((i) => ms[i].X), s.map((i) => brg[i]))) {
      const t = [0, 3, 6].map((k) => -(R[k] * C[0] + R[k + 1] * C[1] + R[k + 2] * C[2]));
      let c = 0;
      for (const m of ms) if (reprojError(R, t, m.X, m.xn) < tol) c++;
      if (c > n) { n = c; best = { R, t }; }
    }
  }
  return best && { ...best, n };
}

/**
 * feats, thumb: the picture's. keyframes: [{ R, t, thumb }]; marksFor(i): the marks of
 * keyframe i, if it has them; points: [{ X, bad }]. cam: { f, cx, cy }; turn: which of the other
 * keyframes to try as well, so that repeated calls get round to all of them.
 * returns { kf, R, t, n (matches that agree) }, in the keyframe map's world, or null
 */
export function findPlace(feats, thumb, keyframes, marksFor, points, { f, cx, cy }, rng, turn) {
  const known = keyframes.map((_, i) => i).filter((i) => keyframes[i].thumb);
  const ranked = known.map((i) => [alike(thumb, keyframes[i].thumb), i]).sort((a, b) => b[0] - a[0]).map((r) => r[1]);
  const tries = new Set(ranked.slice(0, 5));
  for (const i of known.slice(-1)) tries.add(i);
  for (let k = 0; k < 3 && known.length; k++) tries.add(known[(turn * 3 + k) % known.length]);
  let best = null;
  for (const i of tries) {
    const { R, t } = keyframes[i], marks = marksFor(i), ms = [];
    if (!marks) continue;
    for (let m = 0; m < marks.n; m++) {
      const { X, bad } = points[marks.pt[m]];
      const z = R[6] * X[0] + R[7] * X[1] + R[8] * X[2] + t[2];
      if (bad || z <= 0) continue;
      let a = 257, b = 257, at = -1;
      for (let k = 0; k < feats.n; k++) {
        const d = apart(marks.desc, 8 * m, feats.desc, 8 * k);
        if (d < a) { b = a; a = d; at = k; } else if (d < b) b = d;
      }
      if (a > 70 || a > 0.85 * b) continue;
      const q = [(marks.x[m] - cx) / f * z - t[0], (marks.y[m] - cy) / f * z - t[1], z - t[2]];
      ms.push({ X: [0, 1, 2].map((k) => R[k] * q[0] + R[3 + k] * q[1] + R[6 + k] * q[2]), xn: [(feats.x[at] - cx) / f, (feats.y[at] - cy) / f] });
    }
    const got = vote(ms, 5 / f, rng, 150);
    if (!got || got.n < 10 || (best && got.n <= best.n)) continue;
    const use = ms.filter((m) => reprojError(got.R, got.t, m.X, m.xn) < 5 / f);
    best = { kf: i, n: got.n, ...refinePose(got.R, got.t, use.map((m) => m.X), use.map((m) => m.xn), 8) };
    if (best.n >= 40) break;
  }
  return best;
}

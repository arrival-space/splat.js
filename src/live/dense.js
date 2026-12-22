// live/dense.js — the points the live screen shows (docs/plan-live-capture-
// 2026-12-03.md, part 7). The tracker's map holds a few hundred corners a view,
// enough for a pose and too few to look like a place. Here a keyframe's own
// structure (the strongest gradient of every small cell) is searched along its
// epipolar line in an earlier keyframe, and what matches is checked in a third.
// For looking at only: nothing of this goes back into the tracker or a solve.
// CPU only, no DOM.

const RAD = 3, SIDE = 2 * RAD + 1, AREA = SIDE * SIDE;

/** the SIDE x SIDE patch at (u, v), zero-mean and unit-norm, into out; false when flat */
function patch(img, w, u, v, out) {
  const x0 = Math.floor(u), y0 = Math.floor(v), fx = u - x0, fy = v - y0;
  const a = (1 - fx) * (1 - fy), b = fx * (1 - fy), c = (1 - fx) * fy, d = fx * fy;
  let sum = 0;
  for (let j = -RAD, q = 0; j <= RAD; j++) {
    let o = (y0 + j) * w + x0 - RAD;
    for (let i = 0; i < SIDE; i++, o++, q++) {
      const g = img[o] * a + img[o + 1] * b + img[o + w] * c + img[o + w + 1] * d;
      out[q] = g; sum += g;
    }
  }
  const m = sum / AREA;
  let ss = 0;
  for (let q = 0; q < AREA; q++) { out[q] -= m; ss += out[q] * out[q]; }
  if (ss < 1e-3) return false;
  const k = 1 / Math.sqrt(ss);
  for (let q = 0; q < AREA; q++) out[q] *= k;
  return true;
}
const other = new Float32Array(AREA);
/** correlation of a prepared patch with the picture at (u, v); -1 outside */
function score(tpl, img, w, h, u, v) {
  if (!(u >= RAD + 1 && v >= RAD + 1 && u < w - RAD - 2 && v < h - RAD - 2)) return -1;
  if (!patch(img, w, u, v, other)) return -1;
  let s = 0;
  for (let q = 0; q < AREA; q++) s += tpl[q] * other[q];
  return s;
}

/** the other camera's view of a ray of this one: p(rho) = a q + rho b, rho = 1/depth */
function relative(ref, src) {
  const A = ref.R, B = src.R, R = new Float64Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) R[i * 3 + j] = B[i * 3] * A[j * 3] + B[i * 3 + 1] * A[j * 3 + 1] + B[i * 3 + 2] * A[j * 3 + 2];
  const t = [0, 1, 2].map((i) => src.t[i] - (R[i * 3] * ref.t[0] + R[i * 3 + 1] * ref.t[1] + R[i * 3 + 2] * ref.t[2]));
  return { R, t };
}

/**
 * ref, src, check: { gray (Float32Array 0..1), R, t } world-to-camera; check may be null.
 * cam: { w, h, f, cx, cy }; range: { near, far } depths to search between.
 * returns { n, xyz (x/z, y/z, z in ref's camera, 3 each), px (pixel index each) }
 */
export function matchDepths(ref, src, check, cam, range, { cell = 4, minGrad = 0.03, minScore = 0.8, margin = 0.05, checkScore = 0.65 } = {}) {
  const { w, h, f, cx, cy } = cam, img = ref.gray;
  const rel = relative(ref, src), relC = check && relative(ref, check);
  const rho0 = 1 / range.far, rho1 = 1 / range.near;
  const tpl = new Float32Array(AREA), sc = new Float32Array(200);
  const xyz = [], px = [];
  const p = [0, 0, 0], b = rel.t;
  const at = (r, x, y, rho, i) => r.R[i * 3] * x + r.R[i * 3 + 1] * y + r.R[i * 3 + 2] + rho * r.t[i];
  const border = RAD + 2;
  for (let cyl = border; cyl + cell <= h - border; cyl += cell) {
    for (let cxl = border; cxl + cell <= w - border; cxl += cell) {
      // the cell's strongest gradient
      let best = minGrad * minGrad, bi = -1, gx = 0, gy = 0;
      for (let y = cyl; y < cyl + cell; y++) {
        for (let x = cxl, i = y * w + cxl; x < cxl + cell; x++, i++) {
          const dx = img[i + 1] - img[i - 1], dy = img[i + w] - img[i - w], g = dx * dx + dy * dy;
          if (g > best) { best = g; bi = i; gx = dx; gy = dy; }
        }
      }
      if (bi < 0) continue;
      const u = bi % w, v = (bi / w) | 0, x = (u - cx) / f, y = (v - cy) / f;
      // its epipolar line between the two depths, in pixels of the other keyframe
      for (let i = 0; i < 3; i++) p[i] = at(rel, x, y, 0, i);
      const z0 = p[2] + rho0 * b[2], z1 = p[2] + rho1 * b[2];
      if (z0 <= 0.05 || z1 <= 0.05) continue;
      const u0 = f * (p[0] + rho0 * b[0]) / z0 + cx, v0 = f * (p[1] + rho0 * b[1]) / z0 + cy;
      const u1 = f * (p[0] + rho1 * b[0]) / z1 + cx, v1 = f * (p[1] + rho1 * b[1]) / z1 + cy;
      const len = Math.hypot(u1 - u0, v1 - v0);
      if (len < 5) continue;                        // too little parallax to tell depths apart
      // an edge along the line looks the same all the way (the small roll between
      // keyframes is left out of the comparison of directions)
      if (Math.abs(gx * (u1 - u0) + gy * (v1 - v0)) < 0.35 * len * Math.sqrt(best)) continue;
      if (!patch(img, w, u, v, tpl)) continue;
      const n = Math.min(sc.length, Math.ceil(len) + 1), du = (u1 - u0) / (n - 1), dv = (v1 - v0) / (n - 1);
      let top = -1, k0 = -1;
      for (let k = 0; k < n; k++) {
        const s = sc[k] = score(tpl, src.gray, w, h, u0 + k * du, v0 + k * dv);
        if (s > top) { top = s; k0 = k; }
      }
      if (top < minScore || k0 === 0 || k0 === n - 1) continue;
      let second = -1;
      for (let k = 0; k < n; k++) if (Math.abs(k - k0) > 3 && sc[k] > second) second = sc[k];
      if (second > top - margin) continue;          // a look-alike elsewhere on the line
      const l = sc[k0 - 1], r = sc[k0 + 1], den = l - 2 * top + r;
      const s = k0 + (den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / den)) : 0);
      // pixel on the line -> inverse depth, from the axis the line runs along
      const ax = Math.abs(du) > Math.abs(dv) ? 0 : 1;
      const m = ax ? (v0 + s * dv - cy) / f : (u0 + s * du - cx) / f;
      const rho = (p[ax] - m * p[2]) / (m * b[2] - b[ax]);
      if (!(rho > rho0 && rho < rho1)) continue;
      if (relC) {
        const zc = at(relC, x, y, rho, 2);
        if (zc <= 0.05) continue;
        if (score(tpl, check.gray, w, h, f * at(relC, x, y, rho, 0) / zc + cx, f * at(relC, x, y, rho, 1) / zc + cy) < checkScore) continue;
      }
      xyz.push(x, y, 1 / rho); px.push(bi);
    }
  }
  return { n: px.length, xyz: Float32Array.from(xyz), px: Int32Array.from(px) };
}

const centre = ({ R, t }) => [0, 1, 2].map((k) => -(R[k] * t[0] + R[3 + k] * t[1] + R[6 + k] * t[2]));

/**
 * The live screen's cloud: keyframes go in with their pictures, poses follow
 * when they are adjusted, and grow() makes the newest keyframe's points.
 */
export class DenseMap {
  constructor(cam) { this.cam = cam; this.keys = new Map(); this.parts = new Map(); }

  /** one keyframe's picture; pictures of old ones are let go, their points stay */
  add(kf, gray) {
    this.keys.set(kf, { gray, R: null, t: null });
    if (this.keys.size > 16) this.keys.delete(this.keys.keys().next().value);
    this.fresh = kf;
  }

  /** poses: [{R, t}] by keyframe; f: the focal they were adjusted with; depth: a median depth in view */
  place(poses, f) {
    this.cam.f = f;
    this.poses = poses;
    for (const [kf, k] of this.keys) if (poses[kf]) { k.R = poses[kf].R; k.t = poses[kf].t; }
  }

  /** the points of the newest keyframe that is not done yet, or null */
  grow(range) {
    const kf = this.fresh, ref = this.keys.get(kf);
    if (kf == null || !ref || !ref.R) return null;
    this.fresh = null;
    // the partner: an earlier keyframe about a tenth of the depth away, looking the same way
    const c = centre(ref), mid = Math.sqrt(range.near * range.far), cands = [];
    for (const [k, s] of this.keys) {
      if (k >= kf || !s.R) continue;
      const cos = s.R[6] * ref.R[6] + s.R[7] * ref.R[7] + s.R[8] * ref.R[8];
      const base = Math.hypot(...centre(s).map((v, i) => v - c[i])) / mid;
      if (cos > 0.93 && base > 0.03) cands.push({ s, miss: Math.abs(Math.log(base / 0.12)) });
    }
    if (!cands.length) return null;
    cands.sort((a, b) => a.miss - b.miss);
    const m = matchDepths(ref, cands[0].s, cands[1] ? cands[1].s : null, this.cam, range);
    const kept = this._unseen(kf, ref, m);
    this.parts.set(kf, { xyz: kept.xyz, n: kept.n, f: this.cam.f });
    return { kf, ...kept };
  }

  /** drop what an earlier keyframe already put there: same place in view, same depth */
  _unseen(kf, ref, m) {
    const { w, h, f, cx, cy } = this.cam, C = 4, gw = Math.ceil(w / C), gh = Math.ceil(h / C);
    const seen = new Float32Array(gw * gh);   // nearest depth of the earlier points per cell
    for (const [k, part] of this.parts) {
      const from = this.poses[k];
      if (!from) continue;
      const { R, t } = relative(from, ref), a = part.xyz, s = part.f / f;
      for (let i = 0; i < 3 * part.n; i += 3) {
        const z = a[i + 2], X = a[i] * s * z, Y = a[i + 1] * s * z;
        const Z = R[6] * X + R[7] * Y + R[8] * z + t[2];
        if (Z <= 0) continue;
        const u = ((f * (R[0] * X + R[1] * Y + R[2] * z + t[0]) / Z + cx) / C) | 0, v = ((f * (R[3] * X + R[4] * Y + R[5] * z + t[1]) / Z + cy) / C) | 0;
        if (u < 0 || v < 0 || u >= gw || v >= gh) continue;
        const g = v * gw + u;
        if (!seen[g] || Z < seen[g]) seen[g] = Z;
      }
    }
    const xyz = [], px = [];
    for (let i = 0; i < m.n; i++) {
      const z = m.xyz[3 * i + 2], p = m.px[i], d = seen[(((p / w) | 0) / C | 0) * gw + ((p % w) / C | 0)];
      if (d && Math.abs(d - z) < 0.1 * z) continue;
      xyz.push(m.xyz[3 * i], m.xyz[3 * i + 1], z); px.push(p);
    }
    return { n: px.length, xyz: Float32Array.from(xyz), px: Int32Array.from(px) };
  }
}

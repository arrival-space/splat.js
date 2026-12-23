// flight.js — the camera gliding along the path a capture was taken on: the viewer's
// tour (app.js) and the look around a live scan's preview (live.js).
import { camCentre, quatFromR, quatToR, qslerp } from './viewport.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const apart = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);

/** The path of cams [{ R, t }], in the order they were taken, at constant speed and there
 *  and back; null when they do not make one. */
export function flight(cams) {
  if (cams.length < 2) return null;

  // ---- a stable path needs stable NODES first ----
  // 1) collapse co-located cameras (a pano rig contributes six orientations
  //    at one position — flying "through" them whips the view around)
  const centres = cams.map(camCentre);
  const gaps = [];
  for (let i = 1; i < centres.length; i++) {
    const d = apart(centres[i - 1], centres[i]);
    if (d > 1e-9) gaps.push(d);
  }
  gaps.sort((a, b) => a - b);
  const medGap = gaps[gaps.length >> 1] || 1e-3;
  const dedup = [];
  for (let i = 0; i < cams.length; i++) {
    const last = dedup[dedup.length - 1];
    if (!last || apart(camCentre(last), centres[i]) > 0.15 * medGap) dedup.push(cams[i]);
  }
  // 2) never spline across a real break in the capture (a second walk, a
  //    registration gap): split into segments, fly the longest one
  const segs = [[dedup[0]]];
  for (let i = 1; i < dedup.length; i++) {
    if (apart(camCentre(dedup[i - 1]), camCentre(dedup[i])) > 4 * medGap) segs.push([]);
    segs[segs.length - 1].push(dedup[i]);
  }
  cams = segs.reduce((best, s) => (s.length > best.length ? s : best), []);
  return cams.length < 2 ? null : new Flight(cams);
}

class Flight {
  constructor(cams) {
    const n = cams.length;
    // pre-smooth positions over ±3 neighbours — a handheld capture path is
    // jittery, and a spline through jitter is jittery too
    const raw = cams.map(camCentre);
    const pts = raw.map((_, i) => {
      const acc = [0, 0, 0];
      let w = 0;
      for (let k = -3; k <= 3; k++) {
        const j = clamp(i + k, 0, n - 1);
        const wt = 4 - Math.abs(k);
        for (let c = 0; c < 3; c++) acc[c] += raw[j][c] * wt;
        w += wt;
      }
      return [acc[0] / w, acc[1] / w, acc[2] / w];
    });

    // true rotations, sign-aligned then lightly smoothed towards the midpoint
    // of the neighbours — handheld roll jitter, not the roll itself, goes away
    const qs = cams.map((c) => quatFromR(c.R));
    for (let i = 1; i < n; i++) {
      if (qs[i - 1][0] * qs[i][0] + qs[i - 1][1] * qs[i][1] + qs[i - 1][2] * qs[i][2] + qs[i - 1][3] * qs[i][3] < 0) {
        qs[i] = qs[i].map((v) => -v);
      }
    }
    // two smoothing passes: handheld roll/aim jitter goes, deliberate turns stay
    let sq = qs;
    for (let pass = 0; pass < 2; pass++) {
      sq = sq.map((q, i) => {
        if (i === 0 || i === n - 1) return q;
        return qslerp(q, qslerp(sq[i - 1], sq[i + 1], 0.5), 0.5);
      });
    }

    // Catmull-Rom, densely resampled into an arc-length table: playback walks
    // the table at EXACTLY constant velocity, whatever the gap sizes
    const P = (k) => pts[clamp(k, 0, n - 1)];
    const cr = (i, f) => {
      const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
      const t2 = f * f, t3 = t2 * f;
      return [0, 1, 2].map((k) => 0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * f +
        (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 +
        (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3));
    };
    const samples = [], us = [], cum = [0];
    const SUB = 8;
    for (let i = 0; i < n - 1; i++) {
      for (let k = 0; k < SUB; k++) { samples.push(cr(i, k / SUB)); us.push(i + k / SUB); }
    }
    samples.push(cr(n - 2, 1)); us.push(n - 1);
    for (let k = 1; k < samples.length; k++) cum.push(cum[k - 1] + apart(samples[k - 1], samples[k]));
    const total = cum[cum.length - 1] || 1e-6;
    const duration = clamp(1.4 * n, 10, 30);   // one full pass, 30 s at most
    Object.assign(this, { cams, sq, samples, us, cum, total, speed: total / duration, s: 0, k: 0, dir: 1 });
  }

  /** go on from the point of the path nearest to `eye` */
  from(eye) {
    let best = 0, bd = Infinity;
    this.samples.forEach((p, k) => {
      const d = apart(p, eye);
      if (d < bd) { bd = d; best = k; }
    });
    this.s = this.cum[best];
    this.k = Math.min(best, this.cum.length - 2);
  }

  /** `dt` seconds on. The true pose there, roll included: { R, t }, its place `pos`, and
   *  the two cameras it is between: i and i + 1, `f` of the way */
  step(dt) {
    const { cum, samples, us, sq } = this;
    this.s += dt * this.speed * this.dir;               // constant velocity, ping-pong
    if (this.s >= this.total) { this.s = this.total; this.dir = -1; }
    if (this.s <= 0) { this.s = 0; this.dir = 1; }
    while (this.k < cum.length - 2 && cum[this.k + 1] < this.s) this.k++;
    while (this.k > 0 && cum[this.k] > this.s) this.k--;

    const { k } = this, a = (this.s - cum[k]) / Math.max(1e-9, cum[k + 1] - cum[k]);
    const A = samples[k], B = samples[k + 1];
    const pos = [A[0] + (B[0] - A[0]) * a, A[1] + (B[1] - A[1]) * a, A[2] + (B[2] - A[2]) * a];
    const u = us[k] + (us[k + 1] - us[k]) * a;
    const i = clamp(Math.floor(u), 0, this.cams.length - 2), f = u - i;
    const R = quatToR(qslerp(sq[i], sq[i + 1], f));
    return { R, t: [0, 3, 6].map((r) => -(R[r] * pos[0] + R[r + 1] * pos[1] + R[r + 2] * pos[2])), pos, i, f };
  }
}

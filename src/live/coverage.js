// live/coverage.js — which of the points on the screen are photographed well
// enough, and which are left.
//
// MEASURED 2026-12-22 (docs/lab-log.md): how wrong a splat is at a spot follows
// the angle, at that spot, between the direction it is looked at from and the
// nearest direction it was photographed from — 25 dB within 2°, 22 at 4–7°, 19 at
// 11–16°, 14 past 25° — and not how many photographs saw it nor how far apart
// they were. So a spot is done when it was photographed from about the right
// direction for every PLACE STOOD AT that it can be seen from: a far wall needs
// one photograph, the plant next to the path one from each side of it that was
// walked past. That is state(): the whole scan. While walking, from(C) asks only
// about the place the camera is at: what is left there goes away by looking at it.
//
// Points come in batches, one per keyframe, in that keyframe's camera
// (dense.js); photographs as poses. What a pose saw is decided once, when the
// two first meet; later corrections of the map only move things a little.

const ENOUGH = Math.cos(10 * Math.PI / 180);   // photographed from this near to the direction asked about
const FACING = Math.cos(75 * Math.PI / 180);   // a place further round than this sees another side of it
const CELL = 8;                                // px, a photograph's depth grid
const AZ = 60, EL = 30;                        // a place's depth grid, 6° cells

export const centre = ({ R, t }) => [0, 1, 2].map((k) => -(R[k] * t[0] + R[3 + k] * t[1] + R[6 + k] * t[2]));
const ones = (v) => { v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; };
const word = (list, i, n) => list[i >> 5] || (list[i >> 5] = new Uint32Array(n));

export class Coverage {
  constructor({ w, h }) {
    this.w = w; this.h = h;
    this.gw = Math.ceil(w / CELL);
    this.parts = new Map();   // keyframe -> { n, xyz (its camera), X (world), seen, need, got, sum }
    this.photos = [];         // { C, R, t, grid }
    this.places = [];         // { C, grid }
  }

  /** the keyframes' poses as they are now, and the focal */
  place(poses, f) {
    this.poses = poses; this.f = f;
    for (const [kf, p] of this.parts) this._world(kf, p);
  }

  _world(kf, p) {
    const { R, t } = this.poses[kf], a = p.xyz, X = p.X, s = p.f / this.f;
    for (let i = 0; i < 3 * p.n; i += 3) {
      const z = a[i + 2], x = a[i] * s * z - t[0], y = a[i + 1] * s * z - t[1], q = z - t[2];
      for (let k = 0; k < 3; k++) X[i + k] = R[k] * x + R[3 + k] * y + R[6 + k] * q;
    }
  }

  /** a keyframe's points: xyz = [x/z, y/z, z] in its camera, at focal f */
  add(kf, { n, xyz }, f) {
    const p = { n, xyz, f, X: new Float32Array(3 * n), seen: [], need: [], got: [], sum: new Float32Array(3 * n) };
    this.parts.set(kf, p);
    this._world(kf, p);
    for (const ph of this.photos) this._cover(ph, p);
    this.photos.forEach((ph, i) => this._see(ph, i, p));
    for (const pl of this.places) this._cover(pl, p);
    this.places.forEach((_, i) => this._ask(i, p));
  }

  /** a photograph; `near`: the depth of what it shows, for how far apart places are */
  photo(pose, near) {
    const ph = { ...pose, C: centre(pose), grid: new Float32Array(this.gw * Math.ceil(this.h / CELL)) }, i = this.photos.push(ph) - 1;
    for (const p of this.parts.values()) this._cover(ph, p);
    for (const p of this.parts.values()) this._see(ph, i, p);
    if (this.places.every((q) => Math.hypot(...q.C.map((v, k) => v - ph.C[k])) > 0.25 * near)) {
      const pl = { C: ph.C, grid: new Float32Array(AZ * EL), polar: true }, j = this.places.push(pl) - 1;
      for (const p of this.parts.values()) this._cover(pl, p);
      for (const p of this.parts.values()) this._ask(j, p);
    }
  }

  /** the grid cell of a point and its distance into out, -1 when it is not in view */
  _cell(from, X, i, out) {
    const { C, R, t } = from;
    if (from.polar) {
      const x = X[i] - C[0], y = X[i + 1] - C[1], z = X[i + 2] - C[2], d = Math.hypot(x, y, z);
      out[0] = d;
      return Math.min(EL - 1, Math.floor((Math.asin(y / d) / Math.PI + 0.5) * EL)) * AZ + Math.min(AZ - 1, Math.floor((Math.atan2(x, z) / (2 * Math.PI) + 0.5) * AZ));
    }
    const z = R[6] * X[i] + R[7] * X[i + 1] + R[8] * X[i + 2] + t[2];
    out[0] = z;
    if (z < 0.02) return -1;
    const u = this.f * (R[0] * X[i] + R[1] * X[i + 1] + R[2] * X[i + 2] + t[0]) / z + this.w / 2;
    const v = this.f * (R[3] * X[i] + R[4] * X[i + 1] + R[5] * X[i + 2] + t[1]) / z + this.h / 2;
    return u < 0 || v < 0 || u >= this.w || v >= this.h ? -1 : ((v / CELL) | 0) * this.gw + ((u / CELL) | 0);
  }

  /** the nearest point of each cell: what hides what */
  _cover(from, p) {
    const d = [0];
    for (let i = 0; i < 3 * p.n; i += 3) {
      const g = this._cell(from, p.X, i, d);
      if (g >= 0 && (!from.grid[g] || d[0] < from.grid[g])) from.grid[g] = d[0];
    }
  }

  /** photograph i sees these points of p: it answers for the places in its direction */
  _see(ph, i, p) {
    const d = [0], seen = word(p.seen, i, p.n), bit = 1 << (i & 31), { X, sum } = p;
    for (let k = 0; k < p.n; k++) {
      const g = this._cell(ph, X, 3 * k, d);
      if (g < 0 || d[0] > 1.15 * ph.grid[g]) continue;
      seen[k] |= bit;
      const x = ph.C[0] - X[3 * k], y = ph.C[1] - X[3 * k + 1], z = ph.C[2] - X[3 * k + 2], l = Math.hypot(x, y, z);
      sum[3 * k] += x / l; sum[3 * k + 1] += y / l; sum[3 * k + 2] += z / l;
      for (let j = 0; j < this.places.length; j++) {
        if (this._angle(this.places[j].C, X, 3 * k, x, y, z, l) > ENOUGH) word(p.got, j, p.n)[k] |= 1 << (j & 31);
      }
    }
  }

  /** the cosine between the direction of C and the nearest photographed one, for
   *  point k of p: the newest photographs first, until one is near enough */
  _nearest(C, { X, seen }, k, best = -1) {
    const i = 3 * k;
    for (let q = seen.length - 1; q >= 0; q--) {
      let bits = seen[q] ? seen[q][k] : 0;
      while (bits && best < ENOUGH) {
        const b = 31 - Math.clz32(bits);
        bits ^= 1 << b;
        const P = this.photos[32 * q + b].C, x = P[0] - X[i], y = P[1] - X[i + 1], z = P[2] - X[i + 2];
        best = Math.max(best, this._angle(C, X, i, x, y, z, Math.hypot(x, y, z)));
      }
    }
    return best;
  }

  _angle(C, X, i, x, y, z, l) {
    const a = C[0] - X[i], b = C[1] - X[i + 1], c = C[2] - X[i + 2];
    return (a * x + b * y + c * z) / (l * Math.hypot(a, b, c) || 1);
  }

  /** place j is new to these points: do they show there, and is there a photograph for it? */
  _ask(j, p) {
    const pl = this.places[j], d = [0], need = word(p.need, j, p.n), got = word(p.got, j, p.n), bit = 1 << (j & 31), { X, sum } = p;
    for (let k = 0; k < p.n; k++) {
      const i = 3 * k, g = this._cell(pl, X, i, d);
      if (d[0] > 1.15 * pl.grid[g]) continue;
      const l = Math.hypot(sum[i], sum[i + 1], sum[i + 2]);
      if (l && this._angle(pl.C, X, i, sum[i], sum[i + 1], sum[i + 2], l) < FACING) continue;
      need[k] |= bit;
      if (this._nearest(pl.C, p, k) > ENOUGH) got[k] |= bit;
    }
  }

  /** per point, how near to the direction from C it was photographed: 255 within
   *  10°, 0 past 20°; [[keyframe, Uint8Array]] */
  from(C) {
    const parts = [], none = Math.cos(20 * Math.PI / 180);
    for (const [kf, p] of this.parts) {
      const out = new Uint8Array(p.n);
      for (let k = 0; k < p.n; k++) out[k] = 255 * Math.min(1, (this._nearest(C, p, k, none) - none) / (ENOUGH - none));
      parts.push([kf, out]);
    }
    return parts;
  }

  /** the share of the points in a view that are not photographed from about there; parts: from() its place */
  left(view, parts) {
    const from = { ...view, C: centre(view) }, d = [0];
    let n = 0, open = 0;
    for (const [kf, how] of parts) {
      const { X } = this.parts.get(kf);
      for (let k = 0; k < how.length; k++) if (this._cell(from, X, 3 * k, d) >= 0) { n++; if (how[k] < 128) open++; }
    }
    return n ? open / n : 0;
  }

  /** { share: 0..1 of everything, parts: [[keyframe, Uint8Array 0..255 per point]] } */
  state() {
    const parts = [];
    let all = 0, n = 0;
    for (const [kf, p] of this.parts) {
      const out = new Uint8Array(p.n);
      for (let k = 0; k < p.n; k++) {
        let need = 0, got = 0;
        for (let w = 0; w < p.need.length; w++) { need += ones(p.need[w][k]); got += p.got[w] ? ones(p.need[w][k] & p.got[w][k]) : 0; }
        out[k] = need ? Math.round(255 * got / need) : p.seen.some((s) => s[k]) ? 255 : 0;
        all += out[k];
      }
      n += p.n;
      parts.push([kf, out]);
    }
    return { share: n ? all / 255 / n : 0, parts };
  }
}

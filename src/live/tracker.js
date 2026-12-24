// live/tracker.js — the live capture's pose tracker and map
// (docs/plan-live-capture-2026-12-03.md, parts 3–5). CPU only, no DOM.
//
//   const tr = new LiveTracker({ w, h, f });
//   const s = await tr.push(gray, t);     // one camera frame, Float32Array 0..1
//   // s: { state, segment, R, t, tracked, mapped, keyframe }
//
// Every frame: corners followed by KLT, then the pose from the map points
// those corners belong to (PnP). Now and then a frame becomes a KEYFRAME:
// the corners seen from two keyframes with enough parallax are triangulated
// into new map points, fresh corners are picked, and the last few keyframes
// are bundle-adjusted. The map starts from two views of the same corners once
// the camera has moved sideways far enough for an essential matrix.
//
// Where the corners come from is the FRONT END's business (KltFrontEnd below:
// corners + pyramidal LK on the frame). The geometry only sees tracks — an id
// and a position per frame — so tests can feed it exact ones.
//
// The bundle adjustments cost tens to hundreds of milliseconds, so a live
// session hands them to another thread: opts.adjust(problem, opts) resolves to
// { cams, points, f, rmsBefore, rmsAfter }, and the result is taken in at the
// start of the next frame. One runs at a time; the pose and the keyframes added
// meanwhile are built on the old map and are moved along with it (_follow).
// Without opts.adjust they run inside push().
//
// When the pose is lost the map stays: every other frame is searched for a place
// in it (./place.js) and the walk continues from there. restart() gives it up
// for a new one; so does a map too young to be worth finding.
//
// The world is scale-free: the median depth of the first two views is 1.
// Poses are {R, t} world-to-camera, R row-major, as everywhere in src/sfm.

import { makePyramid, fillPyramid, detectCorners, trackLK } from './klt.js';
import {
  I3, ransacE, decomposeE, selectPose, triangulateN, pnpRansac, refinePose, reprojError, makeRng, so3Log, m3mul, m3mulv, m3t, m3rot,
} from '../sfm/geometry.js';
import { bundleAdjust } from '../sfm/ba.js';
import { detectAndDescribeMS } from '../sfm/features.js';
import { findPlace, marksOf, thumbnail, turnTo } from './place.js';

/** where a pose stands seen from another one: { R, t } with pose = that after `from` */
function relative(pose, from) {
  const R = Array.from(m3mul(pose.R, m3t(from.R))), q = m3mulv(R, from.t);
  return { R, t: pose.t.map((v, i) => v - q[i]) };
}
/** …and the pose it stands for, among `keyframes` as they are now. */
export function anchored({ kf, R, t }, keyframes) {
  const k = keyframes[kf], q = m3mulv(R, k.t);
  return { R: Array.from(m3mul(R, k.R)), t: t.map((v, i) => v + q[i]) };
}

export const INIT = 'init', TRACKING = 'tracking', LOST = 'lost';

const DEFAULTS = {
  target: 300,          // corners held
  cell: 20,             // corner grid, px
  pxTol: 2.5,           // reprojection tolerance, px at the tracker frame
  initMinDisp: 0.04,    // init: median corner travel since the reference frame, x long edge
  initMinAngle: 1.5,    // init and triangulation: degrees between the two rays
  initMinPoints: 40,
  kfMinGap: 4,          // frames between keyframes, at least
  kfTrackedDrop: 0.75,  // keyframe when the tracked map points fall to this share of the last keyframe's
  kfBaseline: 0.08,     // …or the camera has moved this far, x median depth
  kfRotation: 10,       // …or turned this many degrees
  baWindow: 8,          // keyframes in the local bundle adjustment
  baIters: 6,
  focalEvery: 10,       // keyframes between full adjustments with the focal free (0 = the focal given is kept)
  focalUntil: 40,       // …and the keyframe count after which the focal is left alone
  minPose: 12,          // map points needed for a pose
  keepMap: 8,           // keyframes a map must have to be searched for when lost, not started over
  minFound: 30,         // map points followed into the picture to believe a place
  foundShare: 0.4,      // …and the share of them the pose must explain
  settle: 5,            // frames after being found again before the map grows
};

const deg = (r) => r * 180 / Math.PI;
const centre = ({ R, t }) => [
  -(R[0] * t[0] + R[3] * t[1] + R[6] * t[2]),
  -(R[1] * t[0] + R[4] * t[1] + R[7] * t[2]),
  -(R[2] * t[0] + R[5] * t[1] + R[8] * t[2]),
];
const depthIn = (R, t, X) => R[6] * X[0] + R[7] * X[1] + R[8] * X[2] + t[2];
const medianOf = (a) => { if (!a.length) return 0; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; };
/** angle between the rays from two camera centres to X, degrees */
function rayAngle(c1, c2, X) {
  const a = [X[0] - c1[0], X[1] - c1[1], X[2] - c1[2]], b = [X[0] - c2[0], X[1] - c2[1], X[2] - c2[2]];
  const d = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b) || 1);
  return deg(Math.acos(Math.min(1, Math.max(-1, d))));
}

export class LiveTracker {
  /** opts: w, h (the tracker frame), f (focal in its pixels; default 0.8 x the
   *  long edge, a phone main lens in video), cx, cy, plus any of DEFAULTS. */
  constructor(opts) {
    this.o = { ...DEFAULTS, ...opts };
    const { w, h } = opts;
    this.w = w; this.h = h;
    this.f = opts.f || 0.8 * Math.max(w, h);
    this.cx = opts.cx ?? (w - 1) / 2; this.cy = opts.cy ?? (h - 1) / 2;
    this.front = opts.frontEnd || new KltFrontEnd(w, h, this.o);
    this.rng = makeRng(opts.seed || 4242);
    this.frame = 0;
    this.stats = { keyframes: 0, lost: 0, found: 0, inits: 0, baMs: 0, points: 0 };
    this.async = !!opts.adjust;
    this.adjust = opts.adjust || (async (problem, bo) => {
      const r = await bundleAdjust(problem, bo);
      return { cams: problem.cams, points: problem.points, f: r.f, k1: r.k1, k2: r.k2, rmsBefore: r.rmsBefore, rmsAfter: r.rmsAfter };
    });
    this.segment = -1;       // a new map starts a new segment: poses of different segments share no frame
    this._reset();
  }

  _reset() {
    this.segment++;
    this.state = INIT;
    this.tracks = [];        // { id, x, y, pt (index into points, -1 = not yet), obs: [{ kf, xn, yn }], miss }
    this.nextTrack = 0;
    this.points = [];        // { X: [x,y,z], obs: [{ kf, xn, yn }], bad }
    this.keyframes = [];     // { R, t, frame, time }
    this.pose = { R: Array.from(I3()), t: [0, 0, 0] };
    this.ref = null;         // init reference: { frame, time, xy: Map(track id -> [x, y]), n }
    this.jobs = new Set();   // adjustments asked for and not started: 'local', 'focal'
    this.busy = false;       // one is running elsewhere (opts.adjust)
    this.arrived = null;     // its result, waiting for the next frame
    this.since = 0;          // frames since the pose was lost, or found again
    this.islandAt = 0;       // the first keyframe after the last time it was found
    this.searched = null;    // how far the last search got: { matched, followed, agreed }
  }

  /** Give up the map; the next frames start a new one. */
  restart() { this._reset(); }

  /** The walk goes on after settle(), from wherever: the place is looked for like a lost one. */
  resume() { if (this.state === TRACKING) { this.stats.lost++; this._lose(); } }

  _lose() { this.state = LOST; this.since = 0; this.tracks = []; }

  /** The present pose as something that stays right when the map is adjusted… */
  anchor() {
    const kf = this.keyframes.length - 1;
    return { kf, ...relative(this.pose, this.keyframes[kf]) };
  }

  _norm(x, y) { return [(x - this.cx) / this.f, (y - this.cy) / this.f]; }

  _addCorners() {
    const want = this.o.target - this.tracks.length;
    if (want <= 0) return 0;
    const c = this.front.spawn(this.tracks, want);
    for (const p of c) this.tracks.push({ id: this.nextTrack++, x: p.x, y: p.y, pt: -1, obs: [], miss: 0, tag: p.tag });
    return c.length;
  }

  /** One camera frame. `gray` is kept by reference until the next push. */
  async push(gray, time = 0) {
    this.frame++;
    let keyframe = false, adjusted = false;
    if (this.arrived) {
      const take = this.arrived;
      this.arrived = null;
      take();
      this.busy = false;
      adjusted = true;
      await this._runJobs();
    }
    this.tracks = this.front.advance(gray, this.tracks);

    if (this.state === INIT) {
      keyframe = this._init(time);
    } else {
      this.since++;
      if (this.state === TRACKING && !this._pose()) {
        this.stats.lost++;
        if (this.keyframes.length < this.o.keepMap || !this.front.keep) {
          this._reset();
          this._init(time);
        } else {
          this._lose();
        }
      }
      if (this.state === LOST) {
        if (this.since % 2 === 0) this._find();
        else this._prepare(this.keyframes.findLastIndex((k) => k.kept && !k.marks));
      } else if (this.state === TRACKING && (this.since > this.o.settle || !this.stats.found) && this._wantsKeyframe()) {
        await this._keyframe(time);
        keyframe = true;
        adjusted = !this.async;
      }
    }
    let mapped = 0;
    for (const tk of this.tracks) if (tk.pt >= 0) mapped++;
    return { state: this.state, segment: this.segment, R: this.pose.R, t: this.pose.t, tracked: this.tracks.length, mapped, keyframe, adjusted };
  }

  // ---- initialisation: two views of the same corners ----

  _init(time) {
    const { o } = this;
    if (!this.ref || this.tracks.length < 0.5 * this.ref.n || this.tracks.length < o.initMinPoints) {
      // (re)start from this frame
      this.tracks = [];
      this._addCorners();
      this.ref = { frame: this.frame, time, n: this.tracks.length, xy: new Map(this.tracks.map((tk) => [tk.id, [tk.x, tk.y]])) };
      return false;
    }
    if ((this.frame - this.ref.frame) % 2) return false;   // every other frame is often enough
    const live = this.tracks.filter((tk) => this.ref.xy.has(tk.id));
    const disp = medianOf(live.map((tk) => { const p = this.ref.xy.get(tk.id); return Math.hypot(tk.x - p[0], tk.y - p[1]); }));
    if (disp < o.initMinDisp * Math.max(this.w, this.h)) return false;

    const x1 = live.map((tk) => this._norm(...this.ref.xy.get(tk.id)));
    const x2 = live.map((tk) => this._norm(tk.x, tk.y));
    const e = ransacE(x1, x2, 1.5 / this.f, this.rng, 300);
    if (!e || e.inliers.length < Math.max(o.initMinPoints, 0.6 * live.length)) return false;
    const sel = selectPose(decomposeE(e.U, e.V), x1, x2, e.inliers);
    if (!sel || sel.goodFrac < 0.9 || deg(sel.medianAngle) < o.initMinAngle) return false;

    const cam1 = { R: Array.from(I3()), t: [0, 0, 0] }, cam2 = { R: Array.from(sel.R), t: Array.from(sel.t) };
    const c1 = [0, 0, 0], c2 = centre(cam2);
    const tol = o.pxTol / this.f;
    const made = [];
    for (const i of e.inliers) {
      const X = triangulateN([cam1, cam2], [x1[i], x2[i]]);
      if (!X || X[2] <= 0 || depthIn(cam2.R, cam2.t, X) <= 0) continue;
      if (reprojError(cam1.R, cam1.t, X, x1[i]) > tol || reprojError(cam2.R, cam2.t, X, x2[i]) > tol) continue;
      if (rayAngle(c1, c2, X) < 0.5 * o.initMinAngle) continue;
      made.push({ i, X });
    }
    if (made.length < o.initMinPoints) return false;

    // scale: median depth in the first view = 1
    const s = 1 / medianOf(made.map((m) => m.X[2]));
    cam2.t = cam2.t.map((v) => v * s);
    this.keyframes = [
      { R: cam1.R, t: cam1.t, frame: this.ref.frame, time: this.ref.time },
      { R: cam2.R, t: cam2.t, frame: this.frame, time },
    ];
    this.points = [];
    for (const m of made) {
      const tk = live[m.i];
      const obs = [{ kf: 0, xn: x1[m.i][0], yn: x1[m.i][1] }, { kf: 1, xn: x2[m.i][0], yn: x2[m.i][1] }];
      tk.pt = this.points.length;
      this.points.push({ X: m.X.map((v) => v * s), obs });
    }
    // corners that are not points yet keep their two sightings for later
    for (let k = 0; k < live.length; k++) {
      const tk = live[k];
      if (tk.pt < 0) tk.obs = [{ kf: 0, xn: x1[k][0], yn: x1[k][1] }, { kf: 1, xn: x2[k][0], yn: x2[k][1] }];
    }
    this.tracks = live;
    this._addCorners();
    for (const tk of this.tracks) if (tk.pt < 0 && !tk.obs.length) tk.obs.push({ kf: 1, xn: this._norm(tk.x, tk.y)[0], yn: this._norm(tk.x, tk.y)[1] });
    this.pose = { R: cam2.R.slice(), t: cam2.t.slice() };
    this.kfMapped = made.length;
    this.state = TRACKING;
    this.ref = null;
    this.stats.inits++; this.stats.keyframes += 2;
    return true;
  }

  // ---- lost: where in the map is this? ----

  /** A keyframe's marks take a frame's time or two on a phone, so they are made when
   *  the place is lost: one for each frame, the newest first, and one for each search. */
  _prepare(i) {
    const k = this.keyframes[i];
    if (k) k.marks = marksOf(this.front.corners(k.kept), k.seen);
    return !!k;
  }

  _find() {
    const { front, o } = this;
    let more = 1;
    const marks = (i) => { const k = this.keyframes[i]; if (!k.marks && more-- > 0) this._prepare(i); return k.marks; };
    const at = findPlace(front.features(), front.thumb(), this.keyframes, marks, this.points, this, this.rng, this.since >> 1);
    // how far this try gets: matches that agree on a pose, points followed, points that confirm it
    const got = this.searched = { matched: at ? at.n : 0, followed: 0, agreed: 0 };
    if (!at) return false;
    // follow the map points of that keyframe and its neighbours from their
    // pictures into this one, starting where the pose puts them
    const held = new Map();   // point -> { x, y }
    for (const kf of [at.kf, at.kf - 1, at.kf + 1, at.kf - 2, at.kf + 2]) {
      const key = this.keyframes[kf];
      if (!key || !key.kept) continue;
      const go = [];
      for (const { pt, x, y } of key.seen) {
        const p = this.points[pt];
        if (p.bad || held.has(pt)) continue;
        const z = depthIn(at.R, at.t, p.X);
        if (z <= 0) continue;
        const u = this.f * (at.R[0] * p.X[0] + at.R[1] * p.X[1] + at.R[2] * p.X[2] + at.t[0]) / z + this.cx;
        const v = this.f * (at.R[3] * p.X[0] + at.R[4] * p.X[1] + at.R[5] * p.X[2] + at.t[1]) / z + this.cy;
        if (u > 12 && v > 12 && u < this.w - 13 && v < this.h - 13) go.push({ pt, x, y, u, v });
      }
      for (const g of front.follow(key.kept, go)) held.set(g.pt, g);
    }
    const hits = [...held.values()];
    got.followed = hits.length;
    if (hits.length < o.minFound) return false;
    const obj = hits.map((g) => this.points[g.pt].X), img = hits.map((g) => this._norm(g.x, g.y));
    let pose = at, use = [];
    for (const tol of [3 * o.pxTol, o.pxTol, o.pxTol]) {
      use = obj.map((_, i) => i).filter((i) => reprojError(pose.R, pose.t, obj[i], img[i]) < tol / this.f);
      got.agreed = use.length;
      if (use.length < o.minFound) return false;
      pose = refinePose(pose.R, pose.t, use.map((i) => obj[i]), use.map((i) => img[i]), 8);
    }
    // a wrong place is worse than staying lost: most of what was followed has to agree
    if (use.length < o.foundShare * hits.length) return false;
    this.pose = { R: Array.from(pose.R), t: Array.from(pose.t) };
    this.tracks = use.slice(0, o.target).map((i) => ({ id: this.nextTrack++, x: hits[i].x, y: hits[i].y, pt: hits[i].pt, obs: [], miss: 0 }));
    this.kfMapped = this.inliers = this.tracks.length;
    this.state = TRACKING;
    this.since = 0;
    this.islandAt = this.keyframes.length;
    this.stats.found++;
    return true;
  }

  /** What a later search needs of the keyframe just made. */
  _remember(kf) {
    const { front } = this, key = this.keyframes[kf];
    if (!front.keep) return;
    key.seen = this.tracks.filter((tk) => tk.pt >= 0 && !this.points[tk.pt].bad).map(({ pt, x, y }) => ({ pt, x, y }));
    key.thumb = front.thumb();
    key.kept = front.keep();
  }

  // ---- per frame: the pose from the map points in view ----

  _pose() {
    const { o } = this;
    const tol = o.pxTol / this.f;
    const tks = this.tracks.filter((tk) => tk.pt >= 0 && !this.points[tk.pt].bad);
    if (tks.length < o.minPose) return false;
    const obj = tks.map((tk) => this.points[tk.pt].X), img = tks.map((tk) => this._norm(tk.x, tk.y));
    let pose = refinePose(this.pose.R, this.pose.t, obj, img, 8);
    let inl = [];
    const classify = (p) => { inl = []; for (let i = 0; i < tks.length; i++) if (reprojError(p.R, p.t, obj[i], img[i]) < tol) inl.push(i); };
    classify(pose);
    if (inl.length < 0.6 * tks.length) {
      // the previous pose was a poor start (a fast turn): find it from scratch
      const r = pnpRansac(obj, img, tol, this.rng, 200);
      if (r) { pose = r; classify(pose); }
    }
    if (inl.length < o.minPose) return false;
    pose = refinePose(pose.R, pose.t, inl.map((i) => obj[i]), inl.map((i) => img[i]), 8);
    classify(pose);
    if (inl.length < o.minPose) return false;
    // a corner that keeps disagreeing with its map point has slid off it
    const good = new Set(inl);
    tks.forEach((tk, i) => { tk.miss = good.has(i) ? 0 : tk.miss + 1; });
    this.tracks = this.tracks.filter((tk) => tk.miss < 3);
    // _follow() and anchor() take a transpose for the inverse, which doubles what R is
    // off a rotation at every adjustment: from rounding to nonsense in 40 keyframes
    this.pose = { R: Array.from(m3rot(pose.R)), t: Array.from(pose.t) };
    this.inliers = inl.length;
    return true;
  }

  /** The depths worth searching in the current view, from the map points in it. */
  depthRange() {
    const z = [];
    for (const tk of this.tracks) if (tk.pt >= 0 && !this.points[tk.pt].bad) z.push(depthIn(this.pose.R, this.pose.t, this.points[tk.pt].X));
    z.sort((p, q) => p - q);
    const at = (p) => z[Math.floor(p * (z.length - 1))] || 1;
    return { near: 0.6 * at(0.05), far: 2.5 * at(0.95) };
  }

  _wantsKeyframe() {
    const { o } = this;
    const last = this.keyframes[this.keyframes.length - 1];
    if (this.frame - last.frame < o.kfMinGap) return false;
    if (this.inliers < o.kfTrackedDrop * this.kfMapped) return true;
    const c = centre(this.pose), cl = centre(last);
    const depths = [];
    for (const tk of this.tracks) if (tk.pt >= 0) depths.push(depthIn(this.pose.R, this.pose.t, this.points[tk.pt].X));
    const md = medianOf(depths) || 1;
    if (Math.hypot(c[0] - cl[0], c[1] - cl[1], c[2] - cl[2]) > o.kfBaseline * md) return true;
    const dR = m3mul(this.pose.R, m3t(last.R));
    return deg(Math.hypot(...so3Log(dR))) > o.kfRotation;
  }

  // ---- per keyframe: new points, fresh corners, local bundle adjustment ----

  async _keyframe(time) {
    const { o } = this;
    const kf = this.keyframes.length;
    this.keyframes.push({ R: this.pose.R.slice(), t: this.pose.t.slice(), frame: this.frame, time });
    this.stats.keyframes++;
    const tol = o.pxTol / this.f;
    const cams = this.keyframes, cNow = centre(this.pose);
    let made = 0;
    for (const tk of this.tracks) {
      const [xn, yn] = this._norm(tk.x, tk.y);
      const ob = { kf, xn, yn };
      if (tk.pt >= 0) { this.points[tk.pt].obs.push(ob); continue; }
      tk.obs.push(ob);
      if (tk.obs.length < 2) continue;
      // enough parallax between its first and this sighting?
      const first = tk.obs[0];
      const X = triangulateN(tk.obs.map((q) => cams[q.kf]), tk.obs.map((q) => [q.xn, q.yn]));
      if (!X) continue;
      if (rayAngle(centre(cams[first.kf]), cNow, X) < o.initMinAngle) continue;
      let fine = true;
      for (const q of tk.obs) {
        const c = cams[q.kf];
        if (depthIn(c.R, c.t, X) <= 0 || reprojError(c.R, c.t, X, [q.xn, q.yn]) > tol) { fine = false; break; }
      }
      if (!fine) { if (tk.obs.length > 4) tk.obs.shift(); continue; }
      tk.pt = this.points.length;
      this.points.push({ X, obs: tk.obs });
      tk.obs = [];
      made++;
    }
    this._remember(kf);
    const added = this._addCorners();
    for (let i = this.tracks.length - added; i < this.tracks.length; i++) {
      const tk = this.tracks[i], [xn, yn] = this._norm(tk.x, tk.y);
      tk.obs.push({ kf, xn, yn });
    }
    this.jobs.add('local');
    const nk = this.keyframes.length;
    if (o.focalEvery && nk % o.focalEvery === 0 && nk <= o.focalUntil) this.jobs.add('focal');
    await this._runJobs();
    let mapped = 0;
    for (const tk of this.tracks) if (tk.pt >= 0 && !this.points[tk.pt].bad) mapped++;
    this.kfMapped = mapped;
    this.stats.points = this.points.length;
    return made;
  }

  /** Run the pending adjustments: here, or one at a time through opts.adjust. */
  async _runJobs() {
    while (this.jobs.size && !this.busy) {
      const [kind] = this.jobs;
      this.jobs.delete(kind);
      const job = kind === 'focal' ? this._refineFocal() : this._localBA();
      if (!job) continue;
      const t0 = performance.now(), segment = this.segment, nk = this.keyframes.length, np = this.points.length;
      const done = this.adjust(job.problem, job.opts).then((r) => {
        this.stats.baMs += performance.now() - t0;
        return () => this._follow(nk, np, () => job.apply(r));
      });
      if (this.async) {
        this.busy = true;
        this.running = done.then((take) => { if (segment === this.segment) this.arrived = take; });
      } else (await done)();
    }
  }

  /** Change the map as it was at nk keyframes and np points. What came after —
   *  keyframes, points, the current pose — keeps its place relative to
   *  keyframe nk - 1, the newest one the change knows. */
  _follow(nk, np, change) {
    const mv = (R, v) => [0, 3, 6].map((k) => R[k] * v[0] + R[k + 1] * v[1] + R[k + 2] * v[2]);
    const at = { R: this.keyframes[nk - 1].R, t: this.keyframes[nk - 1].t };
    change();
    const to = this.keyframes[nk - 1];
    // old world -> new world, through that keyframe's camera
    const D = m3mul(m3t(to.R), at.R), d = mv(m3t(to.R), at.t.map((v, k) => v - to.t[k]));
    const Di = m3t(D);
    const move = (p) => {
      const R = Array.from(m3mul(p.R, Di)), q = mv(R, d);
      return { R, t: p.t.map((v, k) => v - q[k]) };
    };
    for (let k = nk; k < this.keyframes.length; k++) Object.assign(this.keyframes[k], move(this.keyframes[k]));
    for (let j = np; j < this.points.length; j++) this.points[j].X = mv(D, this.points[j].X).map((v, k) => v + d[k]);
    this.pose = move(this.pose);
  }

  /** The walk is over: everything once more together, with the lens distortion, which the
   *  walk itself does without. Resolves to { k1, k2 }, or null without a map; the
   *  keyframes and the focal are the tracker's own.
   *  MEASURED 2026-12-22 on a 24 s phone walk, against the photographs' own solve:
   *  0.68 % of the path off before, 0.25 % after; a solve started from these poses ends
   *  in the same place as one from scratch, from the unadjusted ones it does not.
   *  Its time grows with the cube of the keyframes (a followed video can have a thousand):
   *  above 200 only every 2nd, 3rd… takes part, and those between move with the one before. */
  async settle() {
    if (this.busy) { await this.running; if (this.arrived) this.arrived(); this.arrived = null; this.busy = false; }
    const job = this.keyframes.length > 2 && this._refineFocal({ maxIters: 10, huberPx: 1, refineF: true, refineDistortion: true }, Math.ceil(this.keyframes.length / 200));
    if (!job) return null;
    const r = await this.adjust(job.problem, job.opts);
    return job.apply(r) ? { k1: r.k1, k2: r.k2 } : { k1: 0, k2: 0 };
  }

  // Both adjustments are described as { problem, opts, apply(result) }.

  /** The focal of a phone's video stream is the lens times an unknown crop, and
   *  a focal that is off turns rotation into apparent translation. So every few
   *  keyframes the whole map is adjusted with the focal free, and what was
   *  stored in focal units follows the new value. */
  _refineFocal(opts = { maxIters: 20, huberPx: 1.5, refineF: true, refineDistortion: false }, every = 1) {
    const cams = this.keyframes.filter((_, i) => i % every === 0).map((k) => ({ R: Array.from(k.R), t: Array.from(k.t) }));
    const pts = [], which = [], obs = [];
    this.points.forEach((p, pi) => {
      if (p.bad || p.obs.length < 3) return;
      const part = every === 1 ? p.obs : p.obs.filter((q) => q.kf % every === 0);
      if (part.length < 2) return;
      const j = pts.length;
      pts.push(p.X.slice()); which.push(pi);
      for (const q of part) obs.push({ ci: q.kf / every, pi: j, u: q.xn * this.f, v: q.yn * this.f });
    });
    if (pts.length < 60) return null;
    return {
      problem: { cams, points: pts, obs, f: this.f, cx: 0, cy: 0 },
      opts,
      apply: (r) => this._applyFocal(r, which, every),
    };
  }

  _applyFocal(r, which, every) {
    const long = Math.max(this.w, this.h);
    // a result outside any phone lens (0.3x ultra-wide .. 3x tele) is a failed adjustment, not a focal
    if (!(r.f > 0.3 * long && r.f < 2.2 * long) || !(r.rmsAfter < r.rmsBefore)) return false;
    const k = this.f / r.f;
    const { keyframes } = this, rest = keyframes.map((q, i) => i % every && relative(q, keyframes[i - i % every]));
    r.cams.forEach((c, i) => { keyframes[i * every].R = c.R; keyframes[i * every].t = c.t; });
    rest.forEach((at, i) => { if (at) Object.assign(keyframes[i], anchored({ kf: i - i % every, ...at }, keyframes)); });
    which.forEach((pi, j) => { this.points[pi].X = r.points[j]; });
    for (const p of this.points) for (const q of p.obs) { q.xn *= k; q.yn *= k; }
    for (const tk of this.tracks) for (const q of tk.obs) { q.xn *= k; q.yn *= k; }
    this.focalLog = (this.focalLog || []).concat([{ keyframes: r.cams.length, from: this.f, to: r.f, rms: [r.rmsBefore, r.rmsAfter] }]);
    this.f = r.f;
    return true;
  }

  /** Bundle-adjust the last keyframes and the points they see; the two oldest
   *  of the window are held so it stays in the map's frame and scale. Keyframes
   *  from before a loss see other parts of the map and could not hold it, so
   *  the window starts at the first one after. */
  _localBA() {
    const { o } = this;
    const nk = this.keyframes.length;
    if (nk - this.islandAt < 3 || !o.baWindow) return null;
    const first = Math.max(this.islandAt, nk - o.baWindow);
    const cams = [];
    for (let k = first; k < nk; k++) cams.push({ R: Array.from(this.keyframes[k].R), t: Array.from(this.keyframes[k].t) });
    const pts = [], which = [], obs = [];
    this.points.forEach((p, pi) => {
      if (p.bad) return;
      const inWin = p.obs.filter((q) => q.kf >= first);
      if (inWin.length < 2) return;
      const j = pts.length;
      pts.push(p.X.slice()); which.push(pi);
      // normalised coordinates as pixels of a unit-focal camera: the adjustment
      // then works in the tracker's own units and leaves the focal alone
      for (const q of inWin) obs.push({ ci: q.kf - first, pi: j, u: q.xn * this.f, v: q.yn * this.f });
    });
    if (pts.length < 20) return null;
    return {
      problem: { cams, points: pts, obs, f: this.f, cx: 0, cy: 0, fixedCams: Math.min(2, cams.length - 1) },
      opts: { maxIters: o.baIters, huberPx: 1.5, refineF: false, refineDistortion: false },
      apply: (r) => this._applyLocal(r, which, first),
    };
  }

  _applyLocal(r, which, first) {
    r.cams.forEach((c, k) => { this.keyframes[first + k].R = c.R; this.keyframes[first + k].t = c.t; });
    const tol = 2 * this.o.pxTol / this.f;
    for (let j = 0; j < which.length; j++) {
      const p = this.points[which[j]];
      p.X = r.points[j];
      // a point that no longer agrees with its sightings leaves the map
      let worst = 0;
      for (const q of p.obs) {
        if (q.kf < first || q.kf >= first + r.cams.length) continue;
        const c = this.keyframes[q.kf];
        worst = Math.max(worst, depthIn(c.R, c.t, p.X) > 0 ? reprojError(c.R, c.t, p.X, [q.xn, q.yn]) : Infinity);
      }
      if (worst > tol) p.bad = true;
    }
  }
}

/** The camera front end: Shi-Tomasi corners on a grid, followed frame to frame
 *  by pyramidal LK with a forward-backward check (./klt.js). */
export class KltFrontEnd {
  // MEASURED 2026-12-03 on a phone walk (camping.mov at 480 px, 1.6 px of flow a
  // frame): with klt.js's own gates (9x9 patch, residual 0.35, forward-backward
  // 1 px) a corner lived 6 frames at the median and a quarter died in their
  // first; 13x13, 0.6 and 2 px give 25 (p75 67). Compressed video changes a
  // patch more from frame to frame than the unit test's texture does; the wrong
  // tracks the looser gates let through are the pose solve's to reject.
  constructor(w, h, { cell = 20, kltRadius = 6, kltResidual = 0.6, kltFb = 2 } = {}) {
    this.w = w; this.h = h; this.cell = cell;
    this.klt = { r: kltRadius, maxResidual: kltResidual, fb: kltFb };
    this.prev = makePyramid(w, h); this.cur = makePyramid(w, h);
    this.prev.levels[0].img = null;
  }

  /** Take the next frame; returns the tracks still followed, moved to it. */
  advance(gray, tracks) {
    if (this.cur.levels[0].img) [this.prev, this.cur] = [this.cur, this.prev];
    fillPyramid(this.cur, gray);
    const n = tracks.length;
    if (!this.prev.levels[0].img || !n) return tracks;
    const px = new Float32Array(n), py = new Float32Array(n);
    tracks.forEach((tk, i) => { px[i] = tk.x; py[i] = tk.y; });
    const r = trackLK(this.prev, this.cur, px, py, n, this.klt);
    const kept = [];
    for (let i = 0; i < n; i++) {
      if (!r.ok[i]) continue;
      tracks[i].x = r.x[i]; tracks[i].y = r.y[i];
      kept.push(tracks[i]);
    }
    return kept;
  }

  /** the current frame's part in finding a lost place (./place.js) */
  corners(kept) { return detectAndDescribeMS(Float32Array.from(kept, (v) => v / 255), this.w, this.h, 800); }
  features() { return detectAndDescribeMS(this.cur.levels[0].img, this.w, this.h, 800); }
  thumb() { return thumbnail(this.cur.levels[this.cur.levels.length - 1].img); }
  keep() { return Uint8Array.from(this.cur.levels[0].img, (v) => 255 * v + 0.5); }
  /** pts { x, y } in a kept picture, expected at { u, v } in the current one → those
   *  found there. The kept picture is turned and scaled to the current view first:
   *  the patches that are compared only shift. */
  follow(kept, pts) {
    if (pts.length < 8) return [];
    const { img, x, y } = turnTo(kept, this.w, this.h, pts);
    const from = fillPyramid(makePyramid(this.w, this.h), img);
    const f32 = (k) => Float32Array.from(pts, (p) => p[k]);
    const r = trackLK(from, this.cur, x, y, pts.length, { ...this.klt, guessX: f32('u'), guessY: f32('v') });
    return pts.map((p, i) => ({ ...p, x: r.x[i], y: r.y[i] })).filter((_, i) => r.ok[i]);
  }

  /** Up to `max` new corners on the current frame, clear of the tracks held. */
  spawn(tracks, max) {
    const n = tracks.length;
    const occ = { n, x: new Float32Array(n), y: new Float32Array(n) };
    tracks.forEach((tk, i) => { occ.x[i] = tk.x; occ.y[i] = tk.y; });
    const c = detectCorners(this.cur.levels[0].img, this.w, this.h, { cell: this.cell, max, occupied: occ });
    const out = [];
    for (let k = 0; k < c.n; k++) out.push({ x: c.x[k], y: c.y[k] });
    return out;
  }
}

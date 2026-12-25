// live_worker.js — the live screen's four workers (live.html), one file:
//
//   track   every camera frame: the pose (src/live/tracker.js), and whether to
//           take a photograph (src/live/shutter.js)
//   adjust  the bundle adjustments the tracker asks for, so it never waits
//   dense   a keyframe's points for the screen (src/live/dense.js), and which of
//           them the photographs cover (src/live/coverage.js)
//   photo   a photograph's JPEG, and what the preview's solve needs of it (seen.js)
//
// The page feeds `track` and draws what comes back; track talks to the other
// two over message ports.
import { LiveTracker, TRACKING, INIT, LOST, anchored } from '../../src/live/tracker.js';
import { Shutter } from '../../src/live/shutter.js';
import { Coverage, centre } from '../../src/live/coverage.js';
import { gauss5, focusScore } from '../../src/io/focus.js';
import { DenseMap } from '../../src/live/dense.js';
import { bundleAdjust } from '../../src/sfm/ba.js';
import { see } from './seen.js';

function toGray(rgba, out) {
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = (0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]) / 255;
  return out;
}

const roles = {
  track({ w, h, f, adjust, dense }) {
    let ask = 0;
    const asked = new Map();
    adjust.onmessage = ({ data }) => { asked.get(data.id)(data.result); asked.delete(data.id); };
    const tracker = new LiveTracker({
      w, h, f,
      adjust: (problem, opts) => new Promise((res) => { asked.set(++ask, res); adjust.postMessage({ id: ask, problem, opts }); }),
    });
    const grays = [new Float32Array(w * h), new Float32Array(w * h)];
    const tmp = new Float32Array(w * h), smooth = new Float32Array(w * h);
    const sharpness = (gray) => {
      gauss5(gray, w, h, tmp, smooth);
      for (let i = 0; i < smooth.length; i++) smooth[i] *= 255;
      return focusScore(smooth, w, h).focus;
    };
    let n = 0, segment = 0, shutter = new Shutter({ w, h });
    return async ({ type, id, time, rgba, held }) => {
      if (type === 'end') {
        const lens = await tracker.settle(), poses = tracker.keyframes.map(({ R, t }) => ({ R, t }));
        if (lens) dense.postMessage({ type: 'poses', poses, f: tracker.f, range: tracker.depthRange() });
        dense.postMessage({ type });
        postMessage({ type: 'settled', lens: lens && { f: tracker.f, ...lens }, poses, photos: shutter.photos.map((p) => ({ id: p.id, ...anchored(p.at, poses) })) });
        return;
      }
      if (type === 'resume') { tracker.resume(); return; }
      const t0 = performance.now(), clock = performance.timeOrigin;   // each thread has its own
      const pix = new Uint8ClampedArray(rgba);
      const gray = toGray(pix, grays[n++ & 1]);
      const s = await tracker.push(gray, time);
      const tracking = s.state === TRACKING;
      if (s.segment !== segment) { segment = s.segment; shutter = new Shutter({ w, h }); dense.postMessage({ type: 'reset', segment }); }
      const out = { type: 'frame', id, state: s.state, segment, R: s.R, t: s.t, f: tracker.f, tracked: s.tracked, lost: tracker.stats.lost, found: tracker.stats.found, key: s.keyframe, keyframes: tracker.keyframes.length };
      if (s.state === LOST) out.searched = tracker.searched;
      if (s.state === INIT) out.corners = tracker.tracks.map((tk) => [tk.x, tk.y]);
      if (tracking && (s.keyframe || s.adjusted)) {
        out.poses = tracker.keyframes.map(({ R, t }) => ({ R, t }));
        if (s.keyframe) dense.postMessage({ type: 'key', kf: tracker.keyframes.length - 1, rgba }, [rgba]);
        dense.postMessage({ type: 'poses', poses: out.poses, f: tracker.f, range: tracker.depthRange() });
      }
      if (tracking) {
        const points = tracker.tracks.filter((tk) => tk.pt >= 0 && !tracker.points[tk.pt].bad).map((tk) => tracker.points[tk.pt].X);
        out.shot = shutter.see({ pose: tracker.pose, points, f: tracker.f, focus: sharpness(gray), held }, () => tracker.anchor(), (a) => anchored(a, tracker.keyframes));
        if (out.shot.close) {
          const photo = shutter.photos[shutter.photos.length - 1], { at, soft } = photo;
          photo.id = id;
          Object.assign(out.shot, { at, soft });
          if (!soft) dense.postMessage({ type: 'photo', at, range: tracker.depthRange() });
        }
      } else shutter.drop();
      const t1 = performance.now();
      Object.assign(out, { ms: t1 - t0, began: clock + t0, ended: clock + t1 });
      postMessage(out);
    };
  },

  adjust({ port }) {
    port.onmessage = async ({ data: { id, problem, opts } }) => {
      const t0 = performance.now();
      const r = await bundleAdjust(problem, opts);
      port.postMessage({ id, result: { cams: problem.cams, points: problem.points, f: r.f, k1: r.k1, k2: r.k2, rmsBefore: r.rmsBefore, rmsAfter: r.rmsAfter } });
      postMessage({ type: 'adjust', focal: !!opts.refineF, ms: performance.now() - t0 });
    };
  },

  dense({ w, h, port }) {
    let map = null, segment = 0, colours = null, cover = null;
    const start = () => { map = new DenseMap({ w, h, f: 0, cx: (w - 1) / 2, cy: (h - 1) / 2 }); colours = new Map(); cover = new Coverage({ w, h }); };
    start();
    // while walking: what is left from here; at the end: from anywhere
    let here = null, deep = 0, later = 0;   // deep: how far away what is in view is
    const tell = (here) => {
      const t0 = performance.now(), { share, parts } = cover.state();
      const now = here ? cover.from(centre(here)) : parts;
      postMessage({ type: 'cover', segment, share, parts: now, left: here ? cover.left(here, now) : 0, deep, ms: performance.now() - t0 });
    };
    const soon = (pose, { near, far }) => {   // a few times a second, whatever comes in
      here = pose;
      deep = Math.sqrt(near * far);
      later = later || setTimeout(() => { later = 0; if (here) tell(here); }, 200);
    };
    port.onmessage = ({ data: m }) => {
      if (m.type === 'reset') { segment = m.segment; here = null; start(); return; }
      if (m.type === 'key') {
        const rgba = new Uint8ClampedArray(m.rgba);
        colours.clear();                 // only the newest keyframe is still to be done
        colours.set(m.kf, rgba);
        map.add(m.kf, toGray(rgba, new Float32Array(w * h)));
        return;
      }
      const t0 = performance.now();
      if (m.type === 'photo') {
        const pose = anchored(m.at, map.poses);
        cover.photo(pose, Math.sqrt(m.range.near * m.range.far));
        soon(pose, m.range);
        return;
      }
      if (m.type === 'end') { here = null; tell(); return; }
      map.place(m.poses, m.f);
      cover.place(m.poses, m.f);
      const r = map.grow(m.range);
      if (!r || !r.n) return;
      const c = colours.get(r.kf), rgb = new Uint8Array(3 * r.n);
      for (let k = 0; k < r.n; k++) for (let a = 0; a < 3; a++) rgb[3 * k + a] = c[4 * r.px[k] + a];
      cover.add(r.kf, r, m.f);
      postMessage({ type: 'points', segment, kf: r.kf, n: r.n, f: m.f, xyz: r.xyz, rgb, ms: performance.now() - t0 }, [rgb.buffer]);
      soon(m.poses[r.kf], m.range);
    };
  },

  photo() {
    return async ({ id, bitmap }) => {
      const t0 = performance.now(), cv = new OffscreenCanvas(bitmap.width, bitmap.height);
      cv.getContext('2d').drawImage(bitmap, 0, 0);
      bitmap.close();
      const blob = await cv.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
      postMessage({ type: 'photo', id, blob, ms: performance.now() - t0 });
      const t1 = performance.now(), seen = see(cv), { frame, feats } = seen;
      postMessage({ type: 'seen', id, seen, ms: performance.now() - t1 }, [frame.gray, frame.rgba, feats.x, feats.y, feats.scale, feats.angle, feats.desc].map((a) => a.buffer));
    };
  },
};

let onFrame = null;
self.onmessage = ({ data }) => {
  if (data.type === 'start') onFrame = roles[data.role](data);
  else onFrame(data);
};

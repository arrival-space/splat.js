// rec_worker.js — the recorder page's worker (rec.html, Phase 0 of the live
// capture plan). Two instances run beside the camera:
//
//   frame   does a live tracker's per-frame work on the 480-px frame: gray,
//           pyramid, KLT from the previous frame, corner top-up — and reports
//           what each step cost and the median flow (the signal that lines the
//           recorded video up with the motion log afterwards)
//   key     does a keyframe's work on a full camera frame: JPEG encode, then
//           SIFT at 640 and 960 px, each timed
import { makePyramid, fillPyramid, detectCorners, trackLK } from '../../src/live/klt.js';
import { detectSift } from '../../src/sfm/sift.js';

const TARGET = 300;   // tracked points the tracker tries to hold
const CELL = 20;      // corner grid: 480x270 has 312 cells of 20 px

let pw = 0, ph = 0, prev = null, cur = null, grayA = null, grayB = null;
let px = new Float32Array(0), py = new Float32Array(0), nPts = 0;

function toGray(rgba, n, out) {
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    out[i] = (0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]) / 255;
  }
}

const median = (a) => { if (!a.length) return 0; a.sort((p, q) => p - q); return a[a.length >> 1]; };

function onFrame({ id, w, h, rgba }) {
  const t0 = performance.now();
  if (w !== pw || h !== ph) {
    pw = w; ph = h;
    prev = makePyramid(w, h); cur = makePyramid(w, h);
    grayA = new Float32Array(w * h); grayB = new Float32Array(w * h);
    prev.levels[0].img = null; nPts = 0;
  }
  const gray = prev.levels[0].img === grayA ? grayB : grayA;
  toGray(new Uint8ClampedArray(rgba), w * h, gray);
  const t1 = performance.now();
  fillPyramid(cur, gray);
  const t2 = performance.now();

  let tracked = 0;
  const lost = [0, 0, 0, 0, 0, 0];
  const fx = [], fy = [];
  if (prev.levels[0].img && nPts) {
    const t = trackLK(prev, cur, px, py, nPts, { fb: 1 });
    for (let k = 0; k < nPts; k++) {
      lost[t.why[k]]++;
      if (!t.ok[k]) continue;
      fx.push(t.x[k] - px[k]); fy.push(t.y[k] - py[k]);
      px[tracked] = t.x[k]; py[tracked] = t.y[k]; tracked++;
    }
  }
  const t3 = performance.now();

  let added = 0;
  if (tracked < 0.7 * TARGET) {
    const c = detectCorners(gray, w, h, { cell: CELL, max: TARGET - tracked, occupied: { x: px, y: py, n: tracked } });
    if (px.length < tracked + c.n) {
      const nx = new Float32Array(TARGET * 2), ny = new Float32Array(TARGET * 2);
      nx.set(px.subarray(0, tracked)); ny.set(py.subarray(0, tracked));
      px = nx; py = ny;
    }
    px.set(c.x, tracked); py.set(c.y, tracked);
    added = c.n;
  }
  nPts = tracked + added;
  const t4 = performance.now();
  [prev, cur] = [cur, prev];

  postMessage({
    type: 'frame', id, tracked, added, lost,
    flow: [median(fx), median(fy)],
    ms: [t1 - t0, t2 - t1, t3 - t2, t4 - t3],   // gray, pyramid, track, detect
  });
}

async function onKey({ id, bitmap }) {
  const out = { type: 'key', id, w: bitmap.width, h: bitmap.height };
  try {
    const t0 = performance.now();
    const full = new OffscreenCanvas(bitmap.width, bitmap.height);
    full.getContext('2d').drawImage(bitmap, 0, 0);
    const blob = await full.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
    out.jpegMs = performance.now() - t0;
    out.jpegBytes = blob.size;
    out.sift = [];
    for (const dim of [640, 960]) {
      const s = Math.min(1, dim / Math.max(bitmap.width, bitmap.height));
      const w = Math.round(bitmap.width * s), h = Math.round(bitmap.height * s);
      const t1 = performance.now();
      const cv = new OffscreenCanvas(w, h);
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0, w, h);
      const gray = new Float32Array(w * h);
      toGray(ctx.getImageData(0, 0, w, h).data, w * h, gray);
      const t2 = performance.now();
      // the phone solve's settings: 3900 features, base octave (SOLVE_TIERS.quick)
      const f = detectSift(gray, w, h, 3900, 0);
      out.sift.push({ dim, w, h, grayMs: t2 - t1, siftMs: performance.now() - t2, n: f.n });
    }
  } catch (e) {
    out.error = String((e && e.message) || e);
  }
  bitmap.close();
  postMessage(out);
}

self.onmessage = (e) => {
  if (e.data.type === 'frame') onFrame(e.data);
  else if (e.data.type === 'key') onKey(e.data);
};

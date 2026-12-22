// live/klt.js against an analytic texture: the second frame is the same
// function evaluated at shifted coordinates, so the true flow is exact.
import { makePyramid, fillPyramid, detectCorners, trackLK } from '../../src/live/klt.js';

const W = 480, H = 270;

// random Gaussian bumps at three scales (a photograph has structure at every
// scale; fine bumps alone vanish from the coarse pyramid levels): corners
// everywhere, exact under translation
let seed = 12345;
const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const layer = (count, s0, s1, amp) => Array.from({ length: count }, () => ({
  x: rnd() * (W + 240) - 120, y: rnd() * (H + 240) - 120, s: s0 + rnd() * (s1 - s0), a: (rnd() - 0.5) * amp,
}));
const bumps = [...layer(900, 2, 7, 0.9), ...layer(140, 8, 20, 0.7), ...layer(24, 25, 60, 0.6)];

function render(sx, sy, offset = 0) {
  const g = new Float32Array(W * H).fill(2 + offset);
  for (const b of bumps) {
    const cx = b.x + sx, cy = b.y + sy, R = Math.ceil(b.s * 3.5);
    const x0 = Math.max(0, Math.floor(cx - R)), x1 = Math.min(W - 1, Math.ceil(cx + R));
    const y0 = Math.max(0, Math.floor(cy - R)), y1 = Math.min(H - 1, Math.ceil(cy + R));
    const k = -0.5 / (b.s * b.s);
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++)
        g[y * W + x] += b.a * Math.exp(k * ((x - cx) ** 2 + (y - cy) ** 2));
  }
  return g;
}

const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; };

const a = render(0, 0);
const pa = fillPyramid(makePyramid(W, H), a);
const corners = detectCorners(a, W, H);
assert(corners.n > 150, `corners: ${corners.n}`);
// spread: at least 80 % of the grid cells away from the border hold one
assert(corners.n > 0.8 * Math.floor((W - 20) / 24) * Math.floor((H - 20) / 24), `corner spread: ${corners.n}`);
assert(detectCorners(a, W, H, { occupied: corners }).n < corners.n * 0.1, 'occupied cells are skipped');
assert(detectCorners(a, W, H, { max: 50 }).n === 50, 'max caps the count');

// margin: how far from the frame edge a point must start to count. A coarse
// pyramid level cannot serve a point near its border, so without a prediction
// the outer band only follows small motion — the gyro guess covers it live.
function run(sx, sy, { offset = 0, guess = null, minOk, maxMed, margin = 8, maxWrong = 0.02 }) {
  const b = render(sx, sy, offset);
  const pb = fillPyramid(makePyramid(W, H), b);
  const opts = guess ? {
    guessX: corners.x.map((v) => v + guess[0]), guessY: corners.y.map((v) => v + guess[1]),
  } : {};
  const t = trackLK(pa, pb, corners.x, corners.y, corners.n, { ...opts, fb: 1 });
  const errs = [];
  let inFrame = 0;
  for (let k = 0; k < corners.n; k++) {
    const ex = corners.x[k] + sx, ey = corners.y[k] + sy;
    if (ex < 8 || ey < 8 || ex > W - 9 || ey > H - 9) continue;   // left the frame: not the tracker's job
    if (corners.x[k] < margin || corners.y[k] < margin || corners.x[k] > W - 1 - margin || corners.y[k] > H - 1 - margin) continue;
    inFrame++;
    if (t.ok[k]) errs.push(Math.hypot(t.x[k] - ex, t.y[k] - ey));
  }
  const frac = errs.length / inFrame, med = median(errs);
  assert(frac >= minOk, `shift (${sx}, ${sy}): tracked ${errs.length}/${inFrame}`);
  assert(med <= maxMed, `shift (${sx}, ${sy}): median error ${med.toFixed(3)} px`);
  // a point reported ok must BE ok: no confident wrong tracks
  assert(errs.filter((e) => e > 1).length <= maxWrong * errs.length, `shift (${sx}, ${sy}): ${errs.filter((e) => e > 1).length} wrong tracks`);
  return `${(frac * 100).toFixed(0)}% ${med.toFixed(3)}px`;
}

const r1 = run(3.3, -2.6, { minOk: 0.95, maxMed: 0.05 });
const r2 = run(3.3, -2.6, { offset: 0.08, minOk: 0.95, maxMed: 0.05 });   // an exposure step
// 25 px a frame with no prediction is past what the pyramid follows for every
// point; what must hold is that nearly all of the ones reported tracked are
// right (the pose solve's RANSAC takes the rest)
const r3 = run(21.5, 13.25, { minOk: 0.4, maxMed: 0.08, margin: 56, maxWrong: 0.06 });
const r4 = run(60, 4, { guess: [57, 5], minOk: 0.9, maxMed: 0.08 });      // a gyro prediction 3 px off

console.log(`klt ok: ${corners.n} corners; small ${r1}; exposure ${r2}; large ${r3}; guessed ${r4}`);

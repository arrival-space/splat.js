// live/shutter.js and live/coverage.js on a scene of known points: when a
// photograph is due, which frame it is, and what it leaves uncovered.
import { Shutter } from '../../src/live/shutter.js';
import { Coverage } from '../../src/live/coverage.js';

const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };
const w = 270, h = 480, f = 350;
/** at C, turned by yaw about y (0 looks along +z) */
const look = (C, yaw = 0) => {
  const c = Math.cos(yaw), s = Math.sin(yaw), R = [c, 0, -s, 0, 1, 0, s, 0, c];
  return { R, t: [0, 3, 6].map((k) => -(R[k] * C[0] + R[k + 1] * C[1] + R[k + 2] * C[2])) };
};

// ---- the shutter: a wall 2 away, passed sideways ----
const wall = Array.from({ length: 1600 }, (_, i) => [(i % 80) * 0.1 - 2, Math.floor(i / 80) * 0.1 - 1, 2]);
const inView = (p) => wall.filter((X) => Math.abs((p.R[0] * X[0] + p.R[2] * X[2] + p.t[0]) / (p.R[6] * X[0] + p.R[8] * X[2] + p.t[2])) < w / 2 / f);
function walk(path, focus = () => 100) {
  const sh = new Shutter({ w, h }), taken = [];
  let want = false, best = null;
  path.forEach((pose, i) => {
    const r = sh.see({ pose, points: inView(pose), f, focus: focus(i), held: want }, () => pose, (p) => p);
    if (r.keep) { assert(want, 'kept a frame nobody was told to hold'); best = i; }
    if (r.close) taken.push(best);
    want = r.want;
  });
  return { taken, photos: sh.photos };
}
const step = 0.07 * w / f * 2;   // sideways, for the wall to move by the shutter's step
const pass = Array.from({ length: 120 }, (_, i) => look([i * step / 10, 0, 0]));
const once = walk(pass).taken;
assert(once.length >= 8 && once.length <= 13, `${once.length} photographs over 12 steps of the wall`);
const still = walk(Array.from({ length: 100 }, () => look([0, 0, 0]))).taken;
assert(still.length === 1, `${still.length} photographs from a camera that stands still`);
const back = walk([...pass, ...[...pass].reverse()]).taken;
assert(back.length <= once.length + 2, `walking back over the same wall took ${back.length - once.length} more`);
const turn = walk(Array.from({ length: 60 }, (_, i) => look([0, 0, 0], 0.01 * i))).taken;
assert(turn.length > 3, 'turning to new ground takes no photographs');
const sharp = walk(pass, (i) => (i % 3 === 1 ? 100 : 60)).taken;
assert(sharp.filter((i) => i % 3 === 1).length >= 0.8 * sharp.length, `not the sharpest of the frames at hand: ${sharp}`);
const blurred = walk(pass, (i) => (i > 60 && i < 80 ? 30 : 100)).photos;
assert(blurred.some((p) => p.soft) && blurred.filter((p) => p.soft).length <= 3, 'blurred photographs are not told apart');

// ---- coverage: a near post and a far wall, from two places ----
const cov = new Coverage({ w, h }), here = look([0, 0, 0]), there = look([1, 0, 0], -0.7);
const post = Array.from({ length: 40 }, (_, i) => [-0.3, i * 0.02 - 0.4, 1.5]), far = Array.from({ length: 100 }, (_, i) => [(i % 10) * 0.3 + 0.2, Math.floor(i / 10) * 0.3 - 1.2, 30]);
const pts = [...post, ...far];
cov.place([here], f);
cov.add(0, { n: pts.length, xyz: Float32Array.from(pts.flatMap(([x, y, z]) => [x / z, y / z, z])) }, f);
const share = (parts, a, b) => { const v = parts[0][1].slice(a, b); return v.reduce((s, q) => s + q, 0) / v.length / 255; };
const near = (parts) => share(parts, 0, post.length), wide = (parts) => share(parts, post.length, pts.length);
assert(cov.state().share === 0, 'covered before any photograph');
cov.photo(here, 1.5);
assert(near(cov.state().parts) === 1 && wide(cov.state().parts) === 1, 'photographed from the only place stood at, and not done');
assert(near(cov.from([1, 0, 0])) === 0, 'the post counts as photographed from its other side');
assert(wide(cov.from([1, 0, 0])) === 1, 'a far wall needs a second photograph from one step aside');
cov.photo(look([1, 0, 0], Math.PI), 1.5);       // stood there, looked away
assert(near(cov.state().parts) < 0.6 && wide(cov.state().parts) === 1, `turned away at the second place: post ${near(cov.state().parts)}, wall ${wide(cov.state().parts)}`);
cov.photo(there, 1.5);
assert(near(cov.from([1, 0, 0])) === 1 && near(cov.state().parts) === 1, 'photographed from both places, and not done');
console.log(`live photos ok: ${once.length} along the wall, ${turn.length} turning, ${blurred.filter((p) => p.soft).length} soft of ${blurred.length}`);

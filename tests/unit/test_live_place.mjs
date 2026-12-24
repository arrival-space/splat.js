// live/tracker.js + live/place.js on rendered pictures: a camera that loses the
// map finds its place in it again, and is not taken in by a mirror image of it.
import { LiveTracker, TRACKING, LOST } from '../../src/live/tracker.js';

const W = 270, H = 360, F = 280, N = W * H;
const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };

// blocky random textures on upright boards in front of a wall
const hash = (x, y, s) => { let v = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(s, 1274126177); v = Math.imul(v ^ (v >>> 13), 1103515245); return ((v ^ (v >>> 16)) >>> 0) / 4294967296; };
const paint = (x, y, s) => 0.15 + 0.4 * hash(Math.floor(x * 5), Math.floor(y * 5), s) + 0.35 * hash(Math.floor(x * 13), Math.floor(y * 13), s + 9);
const boards = [{ z: 4, x0: -2.2, x1: -1, y0: -1, y1: 1.4 }, { z: 3.4, x0: 0, x1: 0.9, y0: -0.4, y1: 1.6 }, { z: 4.6, x0: 1.8, x1: 3.2, y0: -1.2, y1: 1 },
  { z: 3.7, x0: -4.6, x1: -3.4, y0: -1.5, y1: 0.8 }, { z: 4.2, x0: 4, x1: 5.2, y0: -0.6, y1: 1.7 }];

/** the scene from x, y, z, turned by yaw */
function render([cx, cy, cz], yaw) {
  const out = new Float32Array(N), c = Math.cos(yaw), s = Math.sin(yaw);
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const a = (u - (W - 1) / 2) / F, b = (v - (H - 1) / 2) / F, dx = c * a + s, dz = c - s * a;
    let g = -1, near = 1e9;
    boards.forEach((p, i) => {
      const k = (p.z - cz) / dz, x = cx + k * dx, y = cy + k * b;
      if (k > 0 && k < near && x > p.x0 && x < p.x1 && y > p.y0 && y < p.y1) { near = k; g = paint(x, y, i + 1); }
    });
    if (g < 0) { const k = (6 - cz) / dz; g = paint((cx + k * dx) / 1.5, (cy + k * b) / 1.5, 77); }
    out[v * W + u] = g;
  }
  return out;
}
const mirror = (g) => { const m = new Float32Array(N); for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) m[v * W + u] = g[v * W + W - 1 - u]; return m; };
const centre = ({ R, t }) => [0, 1, 2].map((k) => -(R[k] * t[0] + R[3 + k] * t[1] + R[6 + k] * t[2]));

const path = Array.from({ length: 110 }, (_, i) => ({ C: [-3 + 0.05 * i, 0.04 * Math.sin(i / 9), 0], yaw: 0.15 - 0.0025 * i }));
const tr = new LiveTracker({ w: W, h: H, f: F });
let s;
for (const p of path) s = await tr.push(render(p.C, p.yaw));
assert(s.state === TRACKING && tr.stats.lost === 0, 'the walk itself is not tracked');
// map units: the walk's length in both worlds
const first = tr.keyframes[1], from = path[first.frame].C, to = path[path.length - 1].C;
const unit = Math.hypot(...centre(s).map((v, k) => v - centre(first)[k])) / Math.hypot(...to.map((v, k) => v - from[k]));
const keyframes = tr.keyframes.length;

for (let i = 0; i < 6; i++) s = await tr.push(new Float32Array(N));
assert(s.state === LOST && tr.keyframes.length === keyframes, `blinded, the map is not kept (${s.state}, ${tr.keyframes.length} keyframes)`);
for (let i = 40; i < 60; i++) s = await tr.push(mirror(render(path[i].C, path[i].yaw)));
assert(s.state === LOST, 'took the mirrored scene for the scene');

// back on the walk's middle, from a little further away than it was seen
let after = 0;
const back = { C: [path[50].C[0], 0.08, -0.15], yaw: path[50].yaw + 0.04 };
while (after < 12 && s.state !== TRACKING) { s = await tr.push(render(back.C, back.yaw)); after++; }
assert(s.state === TRACKING && tr.stats.found === 1 && s.segment === 0, `not found again in ${after} frames`);
const i50 = tr.keyframes.reduce((b, k, i) => (i && Math.abs(k.frame - 50) < Math.abs(tr.keyframes[b].frame - 50) ? i : b), 1), near = tr.keyframes[i50];
const step = Math.hypot(...centre(s).map((v, k) => v - centre(near)[k])) / unit, true_ = Math.hypot(...back.C.map((v, k) => v - path[near.frame].C[k]));
assert(Math.abs(step - true_) < 0.05, `found ${step.toFixed(3)} from keyframe ${i50}, truly ${true_.toFixed(3)}`);
// …and the walk goes on from there
for (let i = 0; i < 40; i++) s = await tr.push(render([back.C[0] + 0.05 * i, 0.08, -0.15], back.yaw - 0.0025 * i));
assert(s.state === TRACKING && tr.stats.lost === 1 && tr.keyframes.length > keyframes, 'the walk does not go on after being found');

// lost again, and back a third closer than it was ever seen
for (let i = 0; i < 6; i++) s = await tr.push(new Float32Array(N));
assert(s.state === LOST, 'not lost the second time');
let closer = 0;
while (closer < 12 && s.state !== TRACKING) { s = await tr.push(render([path[50].C[0], 0, 1.05], path[50].yaw)); closer++; }
assert(s.state === TRACKING && tr.stats.found === 2, 'not found again from closer by');
const in_ = Math.hypot(...centre(s).map((v, k) => v - centre(tr.keyframes[i50])[k])) / unit, trueIn = Math.hypot(path[50].C[0] - path[near.frame].C[0], path[near.frame].C[1], 1.05);
assert(Math.abs(in_ - trueIn) < 0.1, `closer by: found ${in_.toFixed(3)} from keyframe ${i50}, truly ${trueIn.toFixed(3)}`);

// the walk ends (Done), and goes on later from somewhere in its middle, in the same map
const before = tr.keyframes.length;
assert(await tr.settle(), 'nothing adjusted at the end of the walk');
tr.resume();
let on = 0;
do { s = await tr.push(render([path[70].C[0], 0.08, -0.1], path[70].yaw)); on++; } while (on < 12 && s.state !== TRACKING);
for (let i = 0; i < 40; i++) s = await tr.push(render([path[70].C[0] + 0.05 * i, 0.08, -0.1], path[70].yaw - 0.0025 * i));
assert(s.state === TRACKING && tr.stats.found === 3 && s.segment === 0 && tr.keyframes.length > before, 'the walk does not go on after it was ended');

for (let i = 0; i < 4; i++) await tr.push(new Float32Array(N));
tr.restart();
s = await tr.push(render(path[0].C, path[0].yaw));
assert(s.segment === 1 && tr.keyframes.length === 0, 'restart() keeps the old map');
console.log(`live place ok: found after ${after} frame(s), from closer by after ${closer}, ${(100 * Math.abs(step - true_) / true_).toFixed(1)} % off, ${keyframes} → ${tr.stats.keyframes} keyframes`);

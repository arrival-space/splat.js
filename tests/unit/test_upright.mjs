// upright.js and app/js/gravity.js: a scene solved from tilted photographs stands
// upright and looks the same from every camera.
import { upright, stood, standUp } from '../../src/upright.js';
import { cameraUp } from '../../app/js/gravity.js';

const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };
const near = (a, b, e = 1e-9) => a.every((v, k) => Math.abs(v - b[k]) < e);
const app = (R, v) => [0, 3, 6].map((k) => R[k] * v[0] + R[k + 1] * v[1] + R[k + 2] * v[2]);
const back = (R, v) => [0, 1, 2].map((k) => R[k] * v[0] + R[3 + k] * v[1] + R[6 + k] * v[2]);

// ---- the sensor: how a phone is held, and where up is in its picture ----
for (const [what, beta, gamma, angle, want] of [
  ['upright', 90, 0, 0, [0, -1, 0]],
  ['flat on the table, looking down', 0, 0, 0, [0, 0, -1]],
  ['tilted down by 30', 60, 0, 0, [0, -Math.cos(Math.PI / 6), -0.5]],
  ['on its left side, the page turned along', 0, -90, 90, [0, -1, 0]],
  ['on its right side, the page turned along', 0, 90, -90, [0, -1, 0]],
  ['on its left side, the page locked', 0, -90, 0, [1, 0, 0]],
]) assert(near(cameraUp(beta, gamma, angle), want), `${what}: ${cameraUp(beta, gamma, angle)}`);

// ---- the scene ----
const rot = (a, b, c) => {
  const [ca, sa, cb, sb, cc, sc] = [a, b, c].flatMap((v) => [Math.cos(v), Math.sin(v)]);
  return [cb * cc, -cb * sc, sb, sa * sb * cc + ca * sc, -sa * sb * sc + ca * cc, -sa * cb, -ca * sb * cc + sa * sc, ca * sb * sc + sa * cc, ca * cb];
};
for (const up of [[0.1, -0.8, -0.6], [1, 0, 0], [0, 0, -1], [0.001, 1, 0]].map((v) => v.map((x) => x / Math.hypot(...v)))) {
  const cams = Array.from({ length: 9 }, (_, i) => ({ imgIdx: i, R: rot(0.3 * i, 0.7 * i, 0.1 * i), t: [i, 1, 2] }));
  const frames = cams.map((c, i) => ({ pose: i % 3 ? { up: app(c.R, up) } : undefined }));   // some do not know
  const points = [{ X: [1, 2, 3] }, { X: [-4, 0.5, 1] }], seen = () => cams.flatMap((c) => points.map((p) => app(c.R, p.X)));
  const before = seen(), recon = { cams, points };
  standUp(recon, frames);
  assert(recon.upright && near(back(cams[4].R, frames[4].pose.up), [0, -1, 0], 1e-6), `up is ${back(cams[4].R, frames[4].pose.up)}`);
  assert(seen().every((p, k) => near(p, before[k], 1e-6)), 'the scene looks different');
}
const level = upright([{ R: rot(0, 0, 0), up: [0, -1, 0] }]);
assert(near(level, rot(0, 0, 0)), 'a level scene is turned');
const cam = { R: rot(1, 2, 3), t: [0, 0, 0] };
assert(upright([cam]) === null && stood(cam, null) === cam, 'turned without anybody knowing up');
console.log('upright ok');

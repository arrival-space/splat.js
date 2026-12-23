// The flight along a capture's path (app/js/flight.js): a walk round a circle, looking in.
import { flight } from '../../app/js/flight.js';
import { camCentre } from '../../app/js/viewport.js';

let failures = 0;
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) failures++; };

const at = (a) => {   // on the unit circle, looking at its middle, y down
  const z = [-Math.cos(a), 0, -Math.sin(a)], x = [-z[2], 0, z[0]].map((v) => -v), R = [...x, 0, 1, 0, ...z], c = [Math.cos(a), 0, Math.sin(a)];
  return { R, t: [0, 3, 6].map((r) => -(R[r] * c[0] + R[r + 1] * c[1] + R[r + 2] * c[2])) };
};
const walk = Array.from({ length: 30 }, (_, i) => at(i * 0.1));

const f = flight(walk), seen = [];
for (let i = 0; i < 700; i++) seen.push(f.step(0.05));
const c = seen.map(camCentre), steps = c.slice(1).map((p, i) => Math.hypot(...p.map((v, k) => v - c[i][k])));
check('stays on the circle', c.every((p) => Math.abs(Math.hypot(p[0], p[2]) - 1) < 0.02));
// positions are smoothed at the ends too, the view there is not: a step or so beside it
const beside = (from, to) => Math.max(...seen.filter(({ i }) => i >= from && i < to).map(({ t }) => Math.abs(t[0])));
check(`looks at the middle on the way (${beside(4, 25).toFixed(3)}), about at the ends (${beside(0, 30).toFixed(3)})`, beside(4, 25) < 0.02 && beside(0, 30) < 0.12);
check('one speed, no jumps', Math.max(...steps) < 1.1 * f.speed * 0.05);
check('to the end and back', f.dir === -1 && Math.abs(Math.min(...seen.map((s) => s.pos[0])) - Math.cos(2.9)) < 0.03);
f.from([0, 0, 1.4]);
check('goes on from the nearest point', Math.hypot(...f.step(0).pos.map((v, k) => v - [0, 0, 1][k])) < 0.05);
check('a break in the walk is not flown over', flight([...walk, ...walk.map(({ R, t }) => ({ R, t: [t[0] + 50, t[1], t[2]] })).slice(0, 5)]).cams.length === 30);
check('one camera is no path', flight(walk.slice(0, 1)) === null && flight([walk[0], walk[0]]) === null);
process.exit(failures ? 1 : 0);

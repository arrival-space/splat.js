// the small copies a run may start on (trainer.js shrink): mean colour, holes stay holes
import { shrink } from '../../src/gs/trainer.js';
let bad = 0; const ok = (c, m) => { if (!c) { bad++; console.error('FAIL', m); } };
const W = 8, H = 4, a = new Uint8ClampedArray(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) a.set([x * 20, y * 40, 7, x < 2 ? 0 : 255], (y * W + x) * 4);
const s = shrink(a, W, H, 4, 2);
ok(s.length === 32, 'size');
ok(s[3] === 0 && s[7] === 255, 'left column had no picture, the next has');
ok(s[4] === 50 && s[5] === 20 && s[6] === 7, `mean of 2 x 2: ${s.slice(4, 8)}`);
ok(s[16 + 13] === 100, `second row: ${s[16 + 13]}`);
const o = shrink(a, W, H, 3, 2); ok(o.length === 24 && o[2 * 4 + 3] === 255, 'sizes that do not divide');
if (bad) process.exit(1); console.log('shrink ok');

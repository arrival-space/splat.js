// The QR encoder (app/js/qr.js): one address for each version up to 5, and one
// each where a larger one differs in kind (blocks, the version field, a 16-bit length, blocks of
// two lengths). OpenCV's readers read these codes back; the hashes keep them as they were.
import { createHash } from 'node:crypto';
import { qr } from '../../app/js/qr.js';

let failures = 0;
const check = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) failures++; };

const live = 'https://arrival.space/splat-js/live.html';
const CODES = [
  ['arrival.space', 21, 'aab22d7e676b1bed'],
  ['https://arrival.space/splat-js', 25, '806b70f7761061a8'],
  [live, 29, '027526c03f7b6ba6'],
  [`${live}?pair=0123456789abcdefghijkl`, 33, '14fdccbb8e57caf8'],
  [`${live}?pair=0123456789abcdefghijkl&embed=1#ABCDEFGHIJKLMNOPQRSTUV`, 37, 'd50770a10ca3ca20'],
  [`${live}#${'0123456789'.repeat(7)}`, 41, '9919e1f8e1448fe7'],
  [`${live}#${'0123456789'.repeat(11)}`, 45, 'a9d7ab7f3551d2ec'],
  [`${live}#${'0123456789'.repeat(20)}`, 57, '11dd2d7262444feb'],
  [`${live}#${'0123456789'.repeat(24)}`, 61, '15667c9835d4f408'],
  [`${live}#${'0123456789'.repeat(47)}`, 77, '4d7e3eb08e8d117e'],
];
for (const [text, size, hash] of CODES) {
  const m = qr(text);
  check(`${text.length} bytes, ${size} modules`, m.length === size && createHash('sha256').update(m.flat().join('')).digest('hex').startsWith(hash));
}
let refused = false;
try { qr('x'.repeat(521)); } catch { refused = true; }
check('521 bytes are refused', refused);
process.exit(failures ? 1 : 0);

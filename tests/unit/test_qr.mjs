// The QR encoder (app/js/qr.js): one address for each of its five versions. OpenCV's
// reader (cv2.QRCodeDetector) read these codes back; the hashes keep them as they were.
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
];
for (const [text, size, hash] of CODES) {
  const m = qr(text);
  check(`${text.length} bytes, ${size} modules`, m.length === size && createHash('sha256').update(m.flat().join('')).digest('hex').startsWith(hash));
}
let refused = false;
try { qr('x'.repeat(107)); } catch { refused = true; }
check('107 bytes are refused', refused);
process.exit(failures ? 1 : 0);

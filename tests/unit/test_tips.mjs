// The line that says what to do next while scanning (app/js/tips.js), along made-up walks.
import { Guide } from '../../app/js/tips.js';

const ENOUGH = 12, rad = Math.PI / 180;
/** a camera at [x, y, z], y down, turned by yaw to the right */
const cam = ([x, y, z], yaw) => {
  const c = Math.cos(yaw * rad), s = Math.sin(yaw * rad), R = [c, 0, -s, 0, 1, 0, s, 0, c];
  return { R, t: [0, 3, 6].map((k) => -(R[k] * x + R[k + 1] * y + R[k + 2] * z)) };
};
/** at(s): { C, yaw, deep, left, soft } along the walk, for so many seconds; every tip with when it came */
function walk(seconds, at) {
  const g = new Guide(), poses = [], photos = [], said = [];
  for (let i = 0; i < seconds * 10; i++) {
    const s = i / 10, { C, yaw = 0, deep = 2, left = 0, soft = false } = at(s), pose = cam(C, yaw);
    g.move(1000 * s + 1, pose, [0, -1, 0]);
    g.depth(deep);
    if (i % 3 === 0) { poses.push(pose); photos.push({ soft }); }
    const tip = g.say(1000 * s + 1, { photos, enough: ENOUGH, left, poses });
    if (!said.length || said[said.length - 1][1] !== tip) said.push([s, tip]);
  }
  return said;
}
const has = (said, words) => said.some(([, t]) => t.includes(words));
const must = (ok, what, said) => { if (!ok) { console.log(`FAIL ${what}`, said); process.exit(1); } };

let w = walk(60, (s) => ({ C: [0.02 * s, 0, 0] }));   // hardly anywhere
must(w[0][1].startsWith('Scan more'), 'it begins with scanning more', w);
must(has(w, 'more sides') && has(w, 'higher') && has(w, 'closer'), 'what was not done is asked for, one after the other', w);
must(w[w.length - 1][1].startsWith('Looks good'), 'advice nobody follows does not stay', w);

w = walk(8, (s) => ({ C: [0, 0, 0], yaw: 20 * s }));
must(has(w, 'not just turn'), 'turning on the spot', w);
w = walk(20, (s) => ({ C: [2 * Math.sin(20 * s * rad), 0, -2 * Math.cos(20 * s * rad)], yaw: -20 * s }));
must(!has(w, 'not just turn') && !w.some(([s, t]) => s > 9 && t.includes('more sides')), 'round an object is neither turning nor one side', w);

w = walk(20, (s) => ({ C: [0.4 * s, 0, 0], soft: s > 8 && s < 9 }));
must(has(w, 'Slower') && !w[w.length - 1][1].startsWith('Slower'), 'blurry photos, and gone when they are sharp again', w);
w = walk(20, (s) => ({ C: [0.4 * s, 0, 0], left: s > 8 && s < 12 ? 0.6 : 0 }));
must(has(w, 'photos are missing'), 'much in view without a photograph', w);

// out and back, up and down, near and far: nothing left to ask for
w = walk(40, (s) => { const u = s < 20 ? s : 40 - s; return { C: [0.3 * u, s > 8 && s < 12 ? -1 : 0, 0], deep: s > 14 && s < 17 ? 0.7 : 2 }; });
must(w[w.length - 1][1].startsWith('Looks good') && has(w, 'where you began'), 'a whole walk is done', w);
console.log('tips ok');

// tips.js — what to do next while scanning, one line at the top of the screen.
//
// First to scan more; then what usually makes a scan better, each only as long as this walk
// has not done it yet: more sides, more heights, close up, and back to where it began. What
// goes wrong just now comes before all of that. Lengths are measured in how far away the
// things in view are: the scan has no metres.
import { centre } from '../../src/live/coverage.js';

const TIPS = {
  blurry: 'Slower, the photos get blurry',
  turning: 'Do not just turn: take steps sideways',
  more: 'Scan more: walk slowly sideways',
  orange: 'Keep the orange in view until it is gone',
  around: 'Walk on, show it from more sides',
  heights: 'Hold the phone higher, then lower',
  closer: 'Go closer to what matters',
  back: 'Walk back to where you began',
  good: 'Looks good. Press Done, or scan more',
};
const LOOKS = 4000, STAYS = 3000, IGNORED = 12000;   // ms: what counts as just now · a tip is up for at least · is not followed, the next one

const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const degrees = (a, b) => Math.acos(Math.min(1, dot(a, b))) * 180 / Math.PI;

export class Guide {
  constructor() { this.clear(); }

  clear() {
    this.trail = [];            // the last seconds: { now, C, F: where it looks }
    this.near = Infinity; this.deep = 0; this.most = 0;   // how far away the things in view are: at least, now, at most
    this.did = {};              // the advice this walk has followed
    this.up = [0, 0, 0];
    this.tip = null; this.since = this.asked = 0;
    this.shown = {};            // ms each tip was up
  }

  /** a frame's pose, and where up was in it */
  move(now, pose, up) {
    const { R } = pose;
    this.trail.push({ now, C: centre(pose), F: [R[6], R[7], R[8]] });
    while (this.trail[0].now < now - LOOKS) this.trail.shift();
    this.up = this.up.map((v, k) => v + R[k] * up[0] + R[3 + k] * up[1] + R[6 + k] * up[2]);
  }

  /** how far away the things in view are */
  depth(deep) {
    this.deep = deep;
    this.near = Math.min(this.near, deep);
    this.most = Math.max(this.most, deep);
  }

  /** photos: [{ soft }] · enough: so many make a splat · left: the share of what is in view without a photograph
   *  from here · poses: the keyframes. The line to show. */
  say(now, about) {
    const waited = now - this.asked;
    if (this.tip && waited < 250) return TIPS[this.tip];
    if (this.tip) this.shown[this.tip] = (this.shown[this.tip] || 0) + Math.min(waited, 1000);
    this.asked = now;
    const wrong = this.wrong(now, about), next = wrong || (now - this.since < STAYS && this.tip) || this.next(about);
    if (next !== this.tip) { this.tip = next; this.since = now; }
    return TIPS[this.tip];
  }

  wrong(now, { photos }) {
    if (photos.slice(-4).filter((p) => p.soft).length >= 2) return 'blurry';
    const [from] = this.trail;
    if (!from || !this.deep || now - from.now < 0.75 * LOOKS) return null;
    const moved = Math.max(...this.trail.map((p) => far(p.C, from.C))), turned = Math.max(...this.trail.map((p) => degrees(p.F, from.F)));
    return turned > 35 && moved < 0.12 * this.deep ? 'turning' : null;
  }

  next({ photos, enough, left, poses }) {
    if (photos.length < enough || !this.deep) return 'more';
    if (left > 0.3) return 'orange';
    const { span, round, rise, away, home } = this.walk(poses), { did, deep } = this;
    did.around = did.around || span > 1.5 * deep || round > 100;
    did.heights = did.heights || rise > 0.3 * deep;
    did.closer = did.closer || this.near < 0.4 * this.most;
    did.back = did.back || (home && away > deep);
    const open = ['around', 'heights', 'closer', 'back'].filter((k) => !did[k] && !(this.shown[k] > IGNORED) && (k !== 'back' || away > deep));
    return open[0] || (photos.length < 40 ? 'more' : 'good');
  }

  /** how far apart the places stood at are, how far round it looked (degrees), how much higher the highest is than the lowest, how far it went
   *  from the first · whether it is there again now, looking the same way */
  walk(poses) {
    const all = poses.map(centre), up = this.up.map((v) => v / Math.hypot(...this.up)), here = this.trail[this.trail.length - 1];
    const highs = all.map((C) => dot(C, up)), away = Math.max(...all.map((C) => far(C, all[0])));
    const end = all.find((C) => far(C, all[0]) === away), span = Math.max(...all.map((C) => far(C, end)));
    const home = !!here && far(here.C, all[0]) < 0.4 * this.deep && degrees(here.F, poses[0].R.slice(6)) < 45;
    const round = Math.max(...poses.map(({ R }) => degrees(R.slice(6), poses[0].R.slice(6))));
    return { span, round, rise: Math.max(...highs) - Math.min(...highs), away, home };
  }
}

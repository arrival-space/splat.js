// track_worker.js — the live tracker over a finished video, off the page's thread
// (track_video.js feeds it): frames in, one pose per asked-for time out.
import { LiveTracker, TRACKING, anchored } from './tracker.js';
import { m3rot } from '../sfm/geometry.js';

let tracker = null, w = 0, h = 0;
const seen = [];   // { t, segment, at } of every frame with a pose

async function take(m) {
  if (m.type === 'start') { ({ w, h } = m); tracker = new LiveTracker({ w, h }); return; }
  if (m.type === 'frame') {
    const s = await tracker.push(Float32Array.from(m.gray, (v) => v / 255), m.t);
    if (s.state === TRACKING) seen.push({ t: m.t, segment: s.segment, at: tracker.anchor() });
    postMessage({ type: 'done' });
    return;
  }
  // 'end': the whole walk adjusted once more, then where the camera was at each of m.times
  const lens = await tracker.settle();
  const map = seen.filter((s) => s.segment === tracker.segment);
  let i = 0;
  const poses = m.times.map((t) => {
    while (i < map.length && map[i].t < t) i++;
    const b = map[i], a = map[i - 1] || b;
    if (!lens || !b || b.t - a.t > 0.1 || a.t > t + 1e-3) return null;
    const p = anchored(a.at, tracker.keyframes), q = anchored(b.at, tracker.keyframes), k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
    const mix = (x, y) => x.map((v, j) => v + (y[j] - v) * k);   // a few pixels of motion apart
    return { R: Array.from(m3rot(mix(p.R, q.R))), t: mix(p.t, q.t) };
  });
  postMessage({ type: 'poses', poses, f35: tracker.f * 43.27 / Math.hypot(w, h), keyframes: tracker.keyframes.length, lost: tracker.stats.lost });
}

// one after the other: a frame's adjustments are awaited before the next frame
let queue = Promise.resolve();
onmessage = ({ data }) => { queue = queue.then(() => take(data)).catch((e) => { setTimeout(() => { throw e; }); }); };

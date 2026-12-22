// live/shutter.js — when the live capture takes a photograph, and of which frame.
//
// A photograph is DUE when the points in view stand somewhere else in the
// picture than in every photograph so far: moving, turning and new ground all
// show as that one number, and a second pass over a place from the same side
// does not. The sharpest of the next few frames is then taken. The page has to
// have the full picture at hand before it knows, so it is told a frame ahead:
//
//   const { want, keep, close } = shutter.see({ pose, points, f, focus, held }, anchor);
//   // want   have the full picture of the next frame ready (held: true with it)
//   // keep   this one is the best so far, let the previous go
//   // close  done: the kept one is the photograph

const CHECK = 80;    // points compared with each photograph

/** where in the picture, in pixels off its centre; null behind the camera */
function project({ R, t }, f, X) {
  const z = R[6] * X[0] + R[7] * X[1] + R[8] * X[2] + t[2];
  return z > 0.02 ? [f * (R[0] * X[0] + R[1] * X[1] + R[2] * X[2] + t[0]) / z, f * (R[3] * X[0] + R[4] * X[1] + R[5] * X[2] + t[1]) / z] : null;
}
const median = (a) => a.sort((p, q) => p - q)[a.length >> 1];

export class Shutter {
  /** step: how far the points have to have moved, share of the picture's short edge;
   *  window: frames to choose the sharpest from. MEASURED 2026-12-22 on a 24 s phone
   *  walk, solved from these photographs alone: 0.05, 0.07 and 0.085 place every one
   *  of them (104, 81, 72), 0.1 places 38 of 59 and 0.15 16 of 40 */
  constructor({ w, h, step = 0.07, window = 3, soft = 0.6 }) {
    Object.assign(this, { w, h, step, window, soft });
    this.photos = [];     // { at (anchor), focus, soft }
    this.focuses = [];    // of the last frames: what sharp is here
    this.open = null;     // { frames, best: { focus, at } | null }
  }

  /** how far (0..) the points moved since the photograph that shows them most alike */
  novelty(pose, points, f, place) {
    const step = Math.max(1, points.length / CHECK), use = [];
    for (let i = 0; i < points.length; i += step) { const p = project(pose, f, points[i | 0]); if (p) use.push([points[i | 0], p]); }
    if (!use.length) return 0;
    let least = Infinity;
    for (const { at } of this.photos) {
      const was = place(at);
      least = Math.min(least, median(use.map(([X, p]) => {
        const q = project(was, f, X);
        return q && Math.abs(q[0]) < this.w / 2 && Math.abs(q[1]) < this.h / 2 ? Math.hypot(p[0] - q[0], p[1] - q[1]) : Infinity;
      })));
    }
    return least / Math.min(this.w, this.h);
  }

  /** one tracked frame. anchor(): what to remember of its pose; place(anchor): the
   *  pose that is now, after the map was adjusted */
  see({ pose, points, f, focus, held }, anchor, place) {
    this.focuses.push(focus);
    if (this.focuses.length > 60) this.focuses.shift();
    const due = this.step, moved = this.novelty(pose, points, f, place);
    if (!this.open && moved < due) return { want: moved > 0.6 * due, keep: false, close: false, moved };
    this.open = this.open || { frames: 0, best: null };
    const o = this.open;
    let keep = false;
    if (held && (!o.best || focus > o.best.focus)) { o.best = { focus, at: anchor() }; keep = true; }
    // a fast camera cannot wait for the sharpest: the view would be gone
    const close = !!o.best && (++o.frames >= this.window || moved > 1.8 * due);
    if (close) {
      this.photos.push({ ...o.best, soft: o.best.focus < this.soft * median(this.focuses.slice()) });
      this.open = null;
    }
    return { want: !close, keep, close, moved };
  }

  /** the place was lost: whatever was being chosen from is not comparable any more */
  drop() { this.open = null; }
}

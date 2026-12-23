// track_video.js — follow the camera through a finished video.
//
// A solve from the picked frames alone has to work out from a few hundred photographs
// how they hang together, and where a fast turn leaves two of them with little in common
// it comes apart. Between two frames of a video almost nothing changes, so the live
// scan's tracker (tracker.js) walks through all of them, and the solve starts from its
// poses (session.js, frame.pose).
//
// MEASURED 2026-12-22, phone settings: a clip that comes apart today (skulli) 183 → 259 of
// 273 frames placed and 17.1 → 28.1 dB on the same test frames; three that do not: the same
// cameras to 0.01-0.08 % of the path, the solve in a quarter to a half of the time.

const EVERY = 1 / 36;    // s: 60 and 120 fps clips are followed at 30, as the scan is
const AHEAD = 300;       // frames waiting for the tracker (44 MB) before the reader has to

/** Feed frames in order with add(gray 0..255, t), then ask poses(times). */
export class VideoTracker {
  constructor(w, h) {
    this.waiting = 0; this.frames = 0; this.last = -Infinity;
    this.wake = null; this.failed = null; this.answer = null;
    this.worker = new Worker(new URL('./track_worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'poses') { this.answer(data); return; }
      this.waiting--;
      if (this.wake && this.waiting < AHEAD) { this.wake(); this.wake = null; }
      if (this.onProgress) this.onProgress(this.frames - this.waiting, this.frames);
    };
    this.worker.onerror = (e) => {
      if (e.preventDefault) e.preventDefault();
      this.failed = e.message || 'worker failed';
      if (this.wake) this.wake();
      if (this.answer) this.answer(null);
    };
    this.worker.postMessage({ type: 'start', w, h });
  }

  /** A promise when the tracker is too far behind, for the reader to wait on. */
  add(gray, t) {
    if (this.failed || t - this.last < EVERY) return undefined;
    this.last = t;
    const copy = Uint8Array.from(gray);
    this.worker.postMessage({ type: 'frame', gray: copy, t }, [copy.buffer]);
    this.waiting++; this.frames++;
    return this.waiting < AHEAD ? undefined : new Promise((r) => { this.wake = r; });
  }

  /** → { poses: [{ R, t } | null] per time, f35, keyframes, lost }, or null when it failed */
  poses(times, onProgress) {
    if (this.failed) return Promise.resolve(null);
    this.onProgress = onProgress;
    return new Promise((r) => { this.answer = r; this.worker.postMessage({ type: 'end', times }); });
  }

  stop() { this.worker.terminate(); }
}

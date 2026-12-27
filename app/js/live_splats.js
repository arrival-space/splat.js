// live_splats.js — splats while the scan goes on (live.js): one small trainer that runs along. The
// points become splats as they are found, the photographs go into places kept free for them, and it
// trains in the time the GPU has left: one batch between two pictures on the screen, and the next
// only when that one is done. On what is on the screen: with all the photographs in turn it stays a blur. For looking at only; the preview after Done starts anew.
import { GSTrainer } from '../../src/index.js';
import { anchored } from '../../src/live/tracker.js';
import { centre } from '../../src/live/coverage.js';
import { half } from './preview.js';

const PLACES = 48;                // for photographs; when they are taken, later ones take the place of one chosen at random
const SPLATS = 50000;             // at most
const NEAR = 3;                   // photographs trained on, of those taken about from here
const BATCH_MS = 7;               // of training between two pictures
const VIEW = 1.6e5;               // pixels drawn: they are soft, and the time is better spent on training
const STRIDE = 16, WIDE = 1.8;    // floats a splat · its size to begin with, in pixels of the tracker's frame
const logit = (p) => Math.log(p / (1 - p)), within = (x) => Math.min(0.98, Math.max(0.02, x));

export class LiveSplats {
  constructor(canvas) { this.canvas = canvas; this.empty(); }

  /** nothing seen yet, the trainer stays */
  empty() {
    this.fresh = [];              // splats on their way in, as the trainer has them
    this.photos = [];             // by place
    this.ready = new Set();       // the places whose photograph has its pose
    this.seen = 0;
    this.steps = 1; this.ms = 0; this.next = 0;   // when it may go on
    const { trainer: tr } = this;
    if (!tr) return;
    tr.n = 1; tr.iter = 0;
    for (const b of [tr.bufM, tr.bufV]) tr.device.queue.writeBuffer(b, 0, new Float32Array(tr.cap * STRIDE));
  }

  /** Makes the trainer, for a camera picture of vw x vh. To be done before the walk: it holds up the page
   *  and the GPU for longer than the tracker can be without a picture. */
  async prepare(vw, vh) {
    if (this.trainer) return;
    try {
      const k = 240 / Math.max(vw, vh), w = Math.ceil(vw * k) + 1, h = Math.ceil(vh * k) + 1, view = Math.ceil(Math.sqrt(3 * VIEW));
      const tr = await GSTrainer.create({ shDeg: 0, maxSplats: SPLATS, capMult: SPLATS, maxIters: 20000, lrDecayMax: 8000, tileSsim: 0.15, opacityReg: 0, epochs: true, sizeLrScale: 8, posLrScale: 2, turnLrScale: 5, lowMem: true });
      const cams = Array.from({ length: PLACES }, () => ({ R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], f: w, cx: w / 2, cy: h / 2, imgIdx: 0 }));
      const one = new Float32Array(STRIDE);
      one.set([0, 0, -1, -7, -7, -7, 1, 0, 0, 0, 0, 0, 0, -9]);   // it wants one to begin with: behind the camera, and nothing to see of it
      tr.setup({ data: one, n: 1 }, cams, [{ tw: w, th: h, rgba: new Uint8ClampedArray(w * h * 4) }], view, view, 3);
      this.ctx = this.canvas.getContext('webgpu');
      this.fit();
      this.ctx.configure({ device: tr.device, format: tr.canvasFormat, alphaMode: 'opaque' });
      tr.renderView({ ...cams[0], w: this.canvas.width, h: this.canvas.height }, this.ctx);
      tr.stepOnce();
      await tr.device.queue.onSubmittedWorkDone();
      this.trainer = tr;
      this.empty();
      tr.device.lost.then(() => { if (this.trainer === tr) this.trainer = null; });
    } catch (e) { console.warn('no splats while scanning', e); }
  }

  /** gives the memory back */
  stop() {
    if (this.trainer) this.trainer.device.destroy();
    this.trainer = null;
    this.empty();
  }

  /** a keyframe's new points, as the dense worker sends them */
  points({ kf, n, f, xyz, rgb }, poses) {
    const p = poses[kf];
    if (!p) return;
    const out = new Float32Array(n * STRIDE), { R, t } = p;
    for (let i = 0; i < n; i++) {
      const z = xyz[3 * i + 2], q = [xyz[3 * i] * z - t[0], xyz[3 * i + 1] * z - t[1], z - t[2]], o = i * STRIDE, s = Math.log(WIDE * z / f);
      for (let k = 0; k < 3; k++) {
        out[o + k] = R[k] * q[0] + R[3 + k] * q[1] + R[6 + k] * q[2];
        out[o + 3 + k] = s;
        out[o + 10 + k] = logit(within(rgb[3 * i + k] / 255));
      }
      out[o + 6] = 1;
      out[o + 13] = logit(0.5);
    }
    this.fresh.push(out);
  }

  /** a photograph with its small picture (seen.js) and its place on the walk */
  photo(photo) {
    const { trainer: tr } = this;
    if (!tr) return;
    const im = half(photo.seen.frame), at = this.seen < PLACES ? this.seen : Math.floor(Math.random() * PLACES), meta = tr.camMeta[at];
    this.seen++;
    this.photos[at] = { photo, im };
    this.ready.delete(at);
    Object.assign(meta, { w: im.tw, h: im.th, cx: im.tw / 2, cy: im.th / 2 });
    tr._writePicture(meta, im.rgba, null);
  }

  /** the cameras as the tracker has them now */
  place(poses, frame) {
    const { trainer: tr } = this;
    this.photos.forEach(({ photo, im }, i) => {
      Object.assign(tr.camMeta[i], anchored(photo.at, poses), { f: frame.f * im.tw / frame.w });
      tr.camUniforms[i] = tr._camUniform(tr.camMeta[i], 1, tr.camMeta[i].offset, i);
      this.ready.add(i);
    });
  }

  fit() {
    const k = Math.min(1, Math.sqrt(VIEW / (innerWidth * innerHeight)));
    this.canvas.width = Math.floor(innerWidth * k); this.canvas.height = Math.floor(innerHeight * k);
  }

  /** what came in since goes behind the splats there are */
  grow() {
    const { trainer: tr } = this;
    while (this.fresh.length) {
      const a = this.fresh.shift(), k = Math.min(a.length / STRIDE, tr.cap - tr.n);
      if (k <= 0) continue;
      tr.device.queue.writeBuffer(tr.bufParams, tr.n * STRIDE * 4, a.buffer, 0, k * STRIDE * 4);
      tr.n += k;
      tr.adamData[23] = tr.n * STRIDE;
      tr.camUniforms = tr.camMeta.map((m, i) => tr._camUniform(m, 1, m.offset, i));
    }
  }

  /** the places of the photographs taken nearest to a pose and looking the same way. The scan's unit
   *  is how far away things were in its first view */
  near(pose) {
    const { camMeta } = this.trainer, C = centre(pose), off = (i) => {
      const m = camMeta[i], D = centre(m);
      return Math.hypot(C[0] - D[0], C[1] - D[1], C[2] - D[2]) + 1.5 * (1 - m.R[6] * pose.R[6] - m.R[7] * pose.R[7] - m.R[8] * pose.R[8]);
    };
    return [...this.ready].map((i) => [off(i), i]).sort((a, b) => a[0] - b[0]).slice(0, NEAR).map(([, i]) => i);
  }

  /** once for every picture on the screen: draws from the pose, then trains a little.
   *  true when there are splats to be seen */
  frame(pose, frame) {
    const { trainer: tr, canvas: { width: w, height: h } } = this;
    if (!tr || this.ready.size < 4) return false;
    const from = performance.now();
    if (from < this.next) return true;
    this.next = Infinity;
    this.grow();
    tr.renderView({ ...pose, f: frame.f * Math.max(w / frame.w, h / frame.h), cx: w / 2, cy: h / 2, w, h }, this.ctx);
    const near = this.near(pose);
    tr.excluded = { has: (i) => !near.includes(i) };
    for (let i = 0; i < this.steps; i++) tr.stepOnce();
    tr.device.queue.onSubmittedWorkDone().then(() => {
      const now = performance.now(), took = now - from;
      this.next = now + Math.max(0, took - BATCH_MS);   // where it is slow it rests as long: the camera needs the GPU too
      this.ms = 0.9 * this.ms + 0.1 * took;
      this.steps = this.ms > 2 * BATCH_MS ? 1 : this.ms > BATCH_MS ? Math.max(1, this.steps - 1) : Math.min(8, this.steps + 1);
    });
    return true;
  }
}

// pictures.js — training pictures that take turns on the graphics card.
//
// A thousand photographs at full size are six gigabytes; shrunk until they all fit they are
// 560 px wide and the splat is as blurred. So the photo files stay as they are, the trainer
// holds as many pictures as fit (trainer.slots), and while it trains the oldest is exchanged
// for the next one all the time, each as often as the others.
const WORKERS = 2, PAUSE_MS = 40;   // at most 25 pictures a second: half the time the trainer takes to use them

export class Pictures {
  /** frames: with `file` (io/frames.js) · trainer: set up with them */
  constructor(trainer, frames) {
    Object.assign(this, { trainer, frames, order: [], waiting: new Map(), last: 0, id: 0, failed: new Set() });
    this.workers = Array.from({ length: WORKERS }, () => new Worker(new URL('./picworker.js', import.meta.url), { type: 'module' }));
    for (const w of this.workers) {
      w.onmessage = ({ data }) => { const done = this.waiting.get(data.id); this.waiting.delete(data.id); if (done) done(data); };
      w.onerror = (e) => { for (const done of this.waiting.values()) done({ error: e.message || 'picture worker' }); this.waiting.clear(); };
    }
    trainer.bring = (ci) => this.bring(ci);
  }

  /** camera ci's picture onto the card */
  async bring(ci) {
    const im = this.frames[this.trainer.camMeta[ci].imgIdx], id = ++this.id;
    const r = await new Promise((done) => {
      this.waiting.set(id, done);
      this.workers[id % WORKERS].postMessage({ id, source: im.file, w: im.tw, h: im.th, srcW: im.srcW, lens: im.lens || null });
    });
    if (this.closed) return;
    if (r.error) { this.failed.add(ci); throw new Error(`${im.name}: ${r.error}`); }
    this.trainer.putPicture(ci, r.rgba);
  }

  next() {
    const { trainer } = this, off = (ci) => ci === trainer.holdout || (trainer.excluded && trainer.excluded.has(ci)) || this.failed.has(ci);
    for (let round = 0; round < 2; round++) {
      while (this.order.length) { const ci = this.order.pop(); if (!off(ci) && trainer.camMeta[ci].offset < 0) return ci; }
      // every k-th photograph of the walk, then the ones between: what is on the card shows all of
      // the place at any time, each part of it by the next neighbour of the one that leaves
      const n = trainer.camMeta.length, k = Math.max(1, Math.ceil(n / trainer.slots.length)), from = Array.from({ length: k }, (_, i) => i);
      for (let i = k - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [from[i], from[j]] = [from[j], from[i]]; }
      this.order = from.flatMap((f) => Array.from({ length: Math.ceil((n - f) / k) }, (_, i) => f + i * k)).reverse();
    }
    return -1;
  }

  /** every place taken, before the first step */
  async fill() {
    const free = () => this.trainer.slots.indexOf(-1) >= 0;
    await Promise.all(this.workers.map(async () => {
      for (let ci; free() && !this.closed && (ci = this.next()) >= 0;) await this.bring(ci).catch(() => {});
    }));
  }

  /** once a frame while training */
  turn() {
    const now = performance.now();
    if (now - this.last < PAUSE_MS || this.waiting.size >= WORKERS) return;
    const ci = this.next();
    if (ci < 0) return;
    this.last = now;
    this.bring(ci).catch(() => {});
  }

  close() { this.closed = true; this.workers.forEach((w) => w.terminate()); }
}

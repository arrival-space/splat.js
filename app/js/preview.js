// preview.js — the splat to look at right after a live scan (live.js), before
// anyone decides to have it made properly.
//
// Nothing is solved here: the scan's own cameras and points are taken as they are,
// and the trainer runs for a short while on small pictures. It is drawn from the
// first step on, but seldom: drawing takes the time from the training. It stops half way,
// where the scene is all there; the other half (1 dB, finer detail) is made when asked for.
import { createSession, undistortFrames } from '../../src/index.js';

const POINTS = 30000;   // of the scan's, three splats each: more add nothing
// The shape is learned from pictures of half the size, in quicker steps, and only the last
// steps see the full ones: a third less time on a slow GPU, and no worse. Fewer steps smear it.
const HALF_UNTIL = 0.8;
const FIRST = 1400;   // steps before it stops: from 1500 on splats are moved and added, and need steps to settle

// The trainer's buffers for the view are made once, for the whole screen either way up:
// a canvas with more pixels than that hangs the GPU, and the page grows when a phone is
// turned or the browser's bars go.
const { width: screenW, height: screenH } = screen;

/** the canvas as large as the page, within what the buffers are made for */
export function fit(canvas) {
  const k = Math.min(1, Math.sqrt(screenW * screenH / (innerWidth * innerHeight)));   // splats do not get better from more pixels
  canvas.width = Math.floor(innerWidth * k); canvas.height = Math.floor(innerHeight * k);
}

/** photos: [{ blob, R, t }] · points: [{ X, rgb }] · frame { w, h, f, k1, k2 }: what the
 *  cameras' focal length and lens distortion are given in. Draws into `canvas` (WebGPU).
 *  Resolves when there is something to see; onDone after either half. */
export async function startPreview(canvas, { photos, points, frame }, { iters = 3000, onDone = () => {}, onLost = () => {} } = {}) {
  const long = Math.max(frame.w, frame.h);
  if (points.length > POINTS) points = Array.from({ length: POINTS }, (_, i) => points[Math.floor(i * points.length / POINTS)]);
  const session = createSession({
    maxIters: FIRST, holdout: -1, refineEvery: 500, initTarget: 60000, lowMem: true,
    gpuChunkMs: 100, fenceRing: 2, viewEvery: 1000,   // the page stays quick, the view may turn
    maxViewW: screenW + 32, maxViewH: screenH + 32,   // and a tile or two, for another shape of the same size
    frames: { trainMaxDim: long, featMaxDim: long },
    trainer: { maxIters: iters, shDeg: 0, maxSplats: 120000, capMult: 8, growRate: 0.05, mcmcNoise: true, scaleReg: 0.01, moveCap: 0.25 },
  });
  session.on('log', (m) => console.log('[preview]', m));
  session.on('event', (e) => { if (e.kind === 'train-complete') onDone(); if (e.kind === 'device-lost') onLost(); });
  try {
    const frames = await session.load(photos.map((p, i) => ({ source: p.blob, name: `p${i}` })));
    const s = frames[0].fw / frame.w;
    const recon = session.useReconstruction({
      k1: frame.k1, k2: frame.k2, points,
      cams: frames.map((im, i) => ({ ...photos[+im.name.slice(1)], blob: undefined, imgIdx: i, f: frame.f * s, cx: im.fw / 2, cy: im.fh / 2 })),
    });
    undistortFrames(frames, recon);
    // each photograph twice: half the size at the even places, full size at the odd ones
    frames.push(...frames.splice(0).flatMap((im) => [half(im), im]));
    recon.cams = recon.cams.flatMap((c) => [{ ...c, imgIdx: 2 * c.imgIdx }, { ...c, imgIdx: 2 * c.imgIdx + 1 }]);
    await session.seed();
    const { trainer } = session, { excluded: blurred } = trainer;
    trainer.excluded = { has: (i) => blurred.has(i) || (i % 2 === 1) === (trainer.iter < HALF_UNTIL * iters) };
  } catch (e) { session.dispose(); throw e; }
  session.view.attach(canvas);
  session.start();
  let improved = false;
  return {
    /** pose { R, t }: the frame fills the canvas like object-fit: cover */
    look({ R, t }) {
      const { width: w, height: h } = canvas;
      session.view.setCamera({ R, t, f: frame.f * Math.max(w / frame.w, h / frame.h), cx: w / 2, cy: h / 2, w, h });
    },
    /** how much of the half under way is done, 0..1 */
    trained: () => Math.min(1, improved ? (session.trainer.iter - FIRST) / (iters - FIRST) : session.trainer.iter / FIRST),
    /** the other half */
    improve() { improved = true; session.continueFor(iters - FIRST); },
    improved: () => improved,
    /** the training rests while the view is turned by hand */
    hold: (on) => session.hold(on),
    stop() { session.dispose(); },
  };
}

/** a frame at half the size; a pixel without a picture (-1, the lens correction's border) stays one */
function half(im) {
  const w = im.tw >> 1, h = im.th >> 1, rgb = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    const at = 3 * (2 * y * im.tw + 2 * x) + c, below = at + 3 * im.tw;
    const four = [im.rgb[at], im.rgb[at + 3], im.rgb[below], im.rgb[below + 3]];
    rgb[3 * (y * w + x) + c] = Math.min(...four) < 0 ? -1 : (four[0] + four[1] + four[2] + four[3]) / 4;
  }
  return { ...im, tw: w, th: h, rgb };
}

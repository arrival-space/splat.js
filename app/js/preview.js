// preview.js — the splat to look at right after a live scan (live.js), before
// anyone decides to have it made properly.
//
// Nothing is solved here: the scan's own cameras and points are taken as they are,
// and the trainer runs for a short while on small pictures. It is drawn from the
// first step on, so it sharpens while the camera flies.
import { createSession, undistortFrames } from '../../src/index.js';

// A third of the time of 480 px and 120k splats on a slow GPU, only the finest texture is softer.
// Fewer steps instead smear it.
const EDGE = 240, POINTS = 13000, SPLATS = 40000;   // the pictures' long edge · the scan's points used · splats to begin with

/** photos: [{ blob, R, t }] · points: [{ X, rgb }] · frame { w, h, f, k1, k2 }: what the
 *  cameras' focal length and lens distortion are given in. Draws into `canvas` (WebGPU).
 *  Resolves when there is something to see. */
export async function startPreview(canvas, { photos, points, frame }, { iters = 3000, onDone = () => {}, onLost = () => {} } = {}) {
  if (points.length > POINTS) points = Array.from({ length: POINTS }, (_, i) => points[Math.floor(i * points.length / POINTS)]);
  const session = createSession({
    maxIters: iters, holdout: -1, refineEvery: 500, initTarget: SPLATS, lowMem: true,
    gpuChunkMs: 100, fenceRing: 2,   // the camera flies meanwhile
    maxViewW: canvas.width, maxViewH: canvas.height,
    frames: { trainMaxDim: EDGE, featMaxDim: EDGE },
    trainer: { shDeg: 0, maxSplats: 120000, capMult: 8, growRate: 0.05, mcmcNoise: true, scaleReg: 0.01, moveCap: 0.25 },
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
    await session.seed();
  } catch (e) { session.dispose(); throw e; }
  session.view.attach(canvas);
  session.start();
  return {
    /** pose { R, t }: the frame fills the canvas like object-fit: cover */
    look({ R, t }) {
      const { width: w, height: h } = canvas;
      session.view.setCamera({ R, t, f: frame.f * Math.max(w / frame.w, h / frame.h), cx: w / 2, cy: h / 2, w, h });
    },
    /** how much of the training is done, 0..1 */
    trained: () => session.trainer.iter / iters,
    /** the training rests while the view is turned by hand */
    hold: (on) => session.hold(on),
    stop() { session.dispose(); },
  };
}

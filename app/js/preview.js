// preview.js — the splat to look at right after a live scan (live.js), before
// anyone decides to have it made properly.
//
// The scan's own cameras are where a quick solve on small pictures starts from: a few
// seconds, and what the preview gains most from (3 dB on a long walk, more than twice the
// steps). Then the trainer runs for a short while on the same pictures. It is drawn from the
// first step on, but seldom: drawing takes the time from the training. It stops half way,
// where the scene is all there; the other half (1 dB, finer detail) is made when asked for.
import { createSession, solveTierOpts, undistortFrames } from '../../src/index.js';
import { camCentre } from './viewport.js';
import { buildReconJson } from './session_io.js';
import { plyToSog } from './sog.js';
import { recall } from './seen.js';

const POINTS = 10000, SPLATS = 120000;   // to begin with, three splats each · at most: they are added where the picture is wrong
const PER_PHOTO = 1500;   // and no more splats than that: 14 photographs do not hold 40000 together, and got worse with every step
const STAGES = [[2, 300], [1, 900], [0, Infinity]];   // pictures halved so many times, until this step: small ones are quicker
const SIZES = STAGES.length;
const FIRST = 1200;   // steps before it stops

// The trainer's buffers for the view are made once, for the whole screen either way up:
// a canvas with more pixels than that hangs the GPU, and the page grows when a phone is
// turned or the browser's bars go.
const { width: screenW, height: screenH } = screen;

/** the canvas as large as the page, within what the buffers are made for */
export function fit(canvas) {
  const k = Math.min(1, Math.sqrt(screenW * screenH / (innerWidth * innerHeight)));   // splats do not get better from more pixels
  canvas.width = Math.floor(innerWidth * k); canvas.height = Math.floor(innerHeight * k);
}

/** photos: [{ seen (seen.js), R, t, up }] · points: [{ X, rgb }] · frame { w, h, f, k1, k2 }: what the
 *  cameras' focal length and lens distortion are given in. Draws into `canvas` (WebGPU).
 *  Resolves when there is something to see; onStep(what, share of that time gone by) until
 *  then, onDone after either half. */
export async function startPreview(canvas, { photos, points, frame }, { iters = 3000, onStep = () => {}, onDone = () => {}, onLost = () => {} } = {}) {
  const most = Math.min(SPLATS, PER_PHOTO * photos.length), start = Math.min(POINTS, Math.floor(most / 3));
  const DECAY = 0.75 * iters;   // the positions' rate falls over both halves
  const session = createSession({
    maxIters: FIRST, holdout: -1, refineFrom: 599, refineEvery: 700, initTarget: 2 * start, lowMem: true,
    gpuChunkMs: 100, fenceRing: 2, viewEvery: 1000,   // the page stays quick, the view may turn
    maxViewW: screenW + 32, maxViewH: screenH + 32,   // and a tile or two, for another shape of the same size
    // measured 2026-12-25 on three walks, on photographs left out: the structural loss inside the
    // tile +0.3 dB and by far the sharpest, a cool-down before it stops +0.35, every photograph
    // once before any comes again +0.15, no pull on the opacity +0.15 and 8 % quicker, twice the
    // splats from step 600 on, instead of half as many again from the start, +0.2
    trainer: {
      maxIters: FIRST, lrFinalFrom: 0.85, lrDecayFrac: DECAY / FIRST, epochs: true, tileSsim: 0.15, opacityReg: 0,
      shDeg: 0, maxSplats: most, capMult: 8, growRate: 1, mcmcNoise: true, scaleReg: 0.01, moveCap: 0.25, posLrScale: 2, sizeLrScale: 4, turnLrScale: 5,
    },
  });
  session.on('log', (m) => console.log('[preview]', m));
  session.on('stage', ({ stage, done, total }) => {
    // the shares as measured: 25 to 93 photographs, two scans, two GPUs
    if (stage === 'matching') onStep('Comparing the photos', 0.1 + 0.15 * done / total);
    if (stage === 'register') onStep('Placing the photos', 0.3);
    if (stage === 'ba') onStep('Placing the photos', 0.6);
    if (stage === 'seed') onStep('Placing the photos', 0.9);
  });
  session.on('event', (e) => { if (e.kind === 'train-complete') onDone(); if (e.kind === 'device-lost') onLost(); });
  let cams, f;
  try {
    const load = () => photos.map((p, i) => recall(p.seen, `p${i}`)), of = (im) => photos[order(im)], known = load();
    let frames = session.useFrames(known.map((k) => k.frame)), recon = null;
    const s = frames[0].fw / frame.w;
    try {
      for (const im of frames) im.pose = of(im);
      recon = await session.solve({ ...solveTierOpts('quick'), workers: 4, uiYield: true, focalPx: frame.f * s, pairRelax: false, interimBAMaxPoints: 20 * photos.length, _feats: known.map((k) => k.feats) });
      if (recon.cams.length < 0.8 * frames.length) throw new Error(`${recon.cams.length} of ${frames.length} photos placed`);
      const solved = recon.cams.map((c) => ({ from: of(frames[c.imgIdx]), to: c }));
      recon.points = thin([...along(thin(points, start), solved), ...recon.points], start);
    } catch (e) {   // too little to compare: the scan's own cameras
      console.warn('[preview] not solved', e);
      frames = session.useFrames(load().map((k) => k.frame));
      recon = session.useReconstruction({
        k1: frame.k1, k2: frame.k2, points: thin(points, start), upright: true,   // the scan's were turned already
        cams: frames.map((im, i) => ({ R: of(im).R, t: of(im).t, imgIdx: i, f: frame.f * s, cx: im.fw / 2, cy: im.fh / 2 })),
      });
      undistortFrames(frames, recon);
    }
    f = recon.cams[0].f / s;
    cams = [...recon.cams].sort((a, b) => order(frames[a.imgIdx]) - order(frames[b.imgIdx])).map(({ R, t }) => ({ R, t }));
    // each photograph in every size, one after the other, the full one last
    frames.push(...frames.splice(0).flatMap((im) => { const small = half(im); return [half(small), small, im]; }));
    recon.cams = recon.cams.flatMap((c) => STAGES.map((_, k) => ({ ...c, imgIdx: SIZES * c.imgIdx + k })));
    await session.seed();
    const { trainer } = session, { excluded: blurred } = trainer;
    trainer.excluded = { has: (i) => blurred.has(i) || i % SIZES !== STAGES.findIndex(([, until]) => trainer.iter < until) };
  } catch (e) { session.dispose(); throw e; }
  session.view.attach(canvas);
  session.start();
  let improved = false, shown = null, posing = false;   // where the view stands · it is lent to the picture

  /** pose { R, t }: the frame fills the canvas like object-fit: cover */
  function look({ R, t }) {
    shown = { R, t };
    if (posing) return;
    const { width: w, height: h } = canvas;
    session.view.setCamera({ R, t, f: f * Math.max(w / frame.w, h / frame.h), cx: w / 2, cy: h / 2, w, h });
  }

  /** the picture of a link to it, as wide as chats and feeds show one: from the middle of
   *  the walk, between what fills it and all of an upright photograph */
  async function snapshot() {
    const cv = document.createElement('canvas'), out = document.createElement('canvas');
    const w = out.width = cv.width = Math.floor(Math.min(1200, Math.sqrt(1.91 * screenW * screenH))), h = out.height = cv.height = Math.floor(w / 1.91);
    posing = true;
    session.view.attach(cv);
    session.view.setCamera({ ...cams[cams.length >> 1], f: f * Math.sqrt(w / frame.w * h / frame.h), cx: w / 2, cy: h / 2, w, h });
    session.view.renderNow();
    await session.trainer.device.queue.onSubmittedWorkDone();
    out.getContext('2d').drawImage(cv, 0, 0);
    session.view.attach(canvas);
    posing = false;
    if (shown) look(shown);
    return new Promise((r) => out.toBlob(r, 'image/webp', 0.85));
  }

  return {
    /** where the photographs were taken, in their order: the preview's world is not quite the scan's */
    cams,
    look,
    /** how much of the half under way is done, 0..1 */
    trained: () => Math.min(1, improved ? (session.trainer.iter - FIRST) / (iters - FIRST) : session.trainer.iter / FIRST),
    /** the other half */
    improve() { improved = true; session.trainer.opts.lrDecayFrac = DECAY / iters; session.continueFor(iters - FIRST); },
    improved: () => improved,
    finished: () => session.trainer.iter >= iters,
    steps: () => session.trainer.iter,
    /** as it is now, for a link to it (share.js): the splat, its cameras and a picture of it */
    async file() {
      const picture = await snapshot(), { recon, frames, trainer } = session;
      const sog = await plyToSog(new Uint8Array(await (await session.exportPlyBlob()).arrayBuffer()));
      // each photograph once, in its full size
      const is = (i) => i % SIZES === SIZES - 1, full = frames.filter((_, i) => is(i)), once = recon.cams.filter((c) => is(c.imgIdx)).map((c) => ({ ...c, imgIdx: Math.floor(c.imgIdx / SIZES) }));
      const facade = { opts: session.opts, model: session.model, lossHistory: session.lossHistory, trainer, frames: full, recon: { ...recon, cams: once.sort((a, b) => order(full[a.imgIdx]) - order(full[b.imgIdx])) } };
      return { sog, thumbBlob: picture, recon: buildReconJson({ session: facade, loadedFiles: full }), stats: { splats: trainer.n, iter: trainer.iter, psnrTrain: null, psnrTest: null } };
    },
    /** the training rests: the view is being moved, or taken into a file */
    hold: (on) => session.hold(on),
    stop() { session.dispose(); },
  };
}

const order = (im) => +im.name.slice(1);   // p0, p1, … as given to load()

const thin = (points, n) => (points.length <= n ? points : Array.from({ length: n }, (_, i) => points[Math.floor(i * points.length / n)]));

/** the scan's points, each moved like the nearest photograph that has it near its middle */
function along(points, cams) {
  const walk = (side) => cams.slice(1).reduce((sum, c, i) => sum + Math.hypot(...camCentre(c[side]).map((v, k) => v - camCentre(cams[i][side])[k])), 0);
  const scale = walk('to') / walk('from');
  return points.flatMap(({ X, rgb }) => {
    let best = null, least = Infinity;
    for (const { from: { R, t }, to } of cams) {
      const [x, y, z] = [0, 1, 2].map((k) => R[3 * k] * X[0] + R[3 * k + 1] * X[1] + R[3 * k + 2] * X[2] + t[k]);
      if (z > 0 && z < least && Math.hypot(x, y) < 0.6 * z) { least = z; best = { p: [x, y, z], to }; }
    }
    if (!best) return [];
    const { R, t } = best.to, p = best.p.map((v, k) => v * scale - t[k]);
    return [{ X: [0, 1, 2].map((k) => R[k] * p[0] + R[3 + k] * p[1] + R[6 + k] * p[2]), rgb }];
  });
}

/** a frame at half the size; a pixel without a picture (fourth channel 0, the lens correction's border) stays one */
function half(im) {
  const w = im.tw >> 1, h = im.th >> 1, from = im.rgba, rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const at = 4 * (2 * y * im.tw + 2 * x), below = at + 4 * im.tw, o = 4 * (y * w + x);
    if (!(from[at + 3] && from[at + 7] && from[below + 3] && from[below + 7])) continue;
    for (let c = 0; c < 4; c++) rgba[o + c] = (from[at + c] + from[at + 4 + c] + from[below + c] + from[below + 4 + c]) / 4;
  }
  return { ...im, tw: w, th: h, rgba };
}

// seen.js — a photograph as the preview's solve wants it: the small picture and its landmarks.
// Worked out photo by photo while the scan goes on (live_worker.js), this is half of what
// there was to wait for after Done.
import { processSource, colourAt } from '../../src/io/frames.js';
import { detectSift } from '../../src/sfm/sift.js';
import { solveTierOpts } from '../../src/sfm/sfm.js';

const LONG = 480;   // the preview's pictures, long edge
const { siftFeats, siftFirstOctave } = solveTierOpts('quick');

/** canvas: the whole photograph. The result goes through postMessage. */
export function see(canvas) {
  const { thumb, sampleColor, ...frame } = processSource(canvas, canvas.width, canvas.height, '', LONG, { featMaxDim: LONG });
  const { gray, fw, fh } = frame;
  let feats = detectSift(gray, fw, fh, siftFeats, siftFirstOctave);
  if (feats.n * 700 < fw * fh) feats = detectSift(gray, fw, fh, siftFeats, -1);   // little to hold on to: finer, as the solve does (sfm.js)
  return { frame, feats };
}

/** what see() left, as a new frame and new landmarks for a session: a solve writes into both */
export function recall({ frame, feats: { n, x, y, scale, angle, desc } }, name) {
  return {
    frame: { ...frame, name, sampleColor: colourAt(frame) },
    feats: { n, x, y, scale, angle, desc, sift: true, xn: new Float32Array(n), yn: new Float32Array(n) },
  };
}

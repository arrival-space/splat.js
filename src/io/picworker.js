// picworker.js — one training picture out of its photo file: decoded, scaled, the lens undone.
// For sets whose pictures do not all fit on the graphics card at full size (src/io/pictures.js).
import { undistorted } from './undistort.js';

self.onmessage = async ({ data: { id, source, w, h, srcW, lens } }) => {
  try {
    // far larger files are decoded at twice the size, as decodeFrames does
    const bmp = await createImageBitmap(source, srcW > 2.1 * w ? { resizeWidth: 2 * w, resizeQuality: 'high' } : {}), halves = [];
    // halved until within 2x, as drawScaled does: one big step would skip pixels
    let cur = bmp, cw = bmp.width, ch = bmp.height;
    for (; cw >= 2 * w && ch >= 2 * h; cw = Math.max(w, cw >> 1), ch = Math.max(h, ch >> 1)) {
      const cv = new OffscreenCanvas(Math.max(w, cw >> 1), Math.max(h, ch >> 1)), g = cv.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(cur, 0, 0, cv.width, cv.height);
      halves.push(cur = cv);
    }
    const cv = new OffscreenCanvas(w, h), g = cv.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    g.drawImage(cur, 0, 0, w, h);
    bmp.close();
    let { data } = g.getImageData(0, 0, w, h);
    for (const c of [cv, ...halves]) c.width = c.height = 0;
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    if (lens) data = undistorted(data, w, h, lens);
    self.postMessage({ id, rgba: data }, [data.buffer]);
  } catch (e) { self.postMessage({ id, error: String((e && e.message) || e) }); }
};

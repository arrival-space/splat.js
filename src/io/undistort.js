// undistort.js — a picture resampled as a lens without distortion would have taken it.

/** rgba (4 bytes a pixel) of w x h. lens: { k1, k2, f } with f in this picture's pixels. In the
 *  result the fourth channel is 0 where the original has no picture (or had none), else 255. */
export function undistorted(rgba, w, h, { k1, k2, f }) {
  const out = new Uint8ClampedArray(rgba.length), cx = w / 2, cy = h / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const xp = (x + 0.5 - cx) / f, yp = (y + 0.5 - cy) / f;
      const r2 = xp * xp + yp * yp, D = 1 + k1 * r2 + k2 * r2 * r2;
      const rx = f * xp * D + cx - 0.5, ry = f * yp * D + cy - 0.5;
      if (!(rx >= 0 && ry >= 0 && rx <= w - 1.001 && ry <= h - 1.001)) continue;
      const x0 = rx | 0, y0 = ry | 0, fx = rx - x0, fy = ry - y0, o = (y * w + x) * 4;
      const i00 = (y0 * w + x0) * 4, i01 = i00 + 4, i10 = i00 + w * 4, i11 = i10 + 4;
      if (!(rgba[i00 + 3] && rgba[i01 + 3] && rgba[i10 + 3] && rgba[i11 + 3])) continue;
      for (let c = 0; c < 3; c++) {
        out[o + c] = rgba[i00 + c] * (1 - fx) * (1 - fy) + rgba[i01 + c] * fx * (1 - fy) + rgba[i10 + c] * (1 - fx) * fy + rgba[i11 + c] * fx * fy;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

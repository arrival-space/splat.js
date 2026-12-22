// focus.js — how sharp a picture is: the score the video extractor (video.js) and
// the live shutter (../live/shutter.js) pick frames by.

/** 5x5 Gaussian (sigma 1) on a grayscale float buffer, separable. */
export function gauss5(src, w, h, tmp, dst) {
  const k = [0.0614, 0.2448, 0.3877, 0.2448, 0.0614]; // sigma 1.0, normalised
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -2; i <= 2; i++) {
        const xx = Math.min(w - 1, Math.max(0, x + i));
        s += k[i + 2] * src[row + xx];
      }
      tmp[row + x] = s;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let i = -2; i <= 2; i++) {
        const yy = Math.min(h - 1, Math.max(0, y + i));
        s += k[i + 2] * tmp[yy * w + x];
      }
      dst[y * w + x] = s;
    }
  }
}

/** sharp-frames `normalized_laplacian_tenengrad_v1` on a denoised gray buffer
 *  (values 0..255): expm1(0.5·log1p(LaplacianVar) + 0.5·log1p(mean Sobel²)). */
export function focusScore(g, w, h) {
  let lsum = 0, lsq = 0, ten = 0;
  const n = (w - 2) * (h - 2);
  for (let y = 1; y < h - 1; y++) {
    const r = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = r + x;
      const lap = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w];
      lsum += lap; lsq += lap * lap;
      const gx = (g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1]) - (g[i - w - 1] + 2 * g[i - 1] + g[i + w - 1]);
      const gy = (g[i + w - 1] + 2 * g[i + w] + g[i + w + 1]) - (g[i - w - 1] + 2 * g[i - w] + g[i - w + 1]);
      ten += gx * gx + gy * gy;
    }
  }
  const lmean = lsum / n;
  const lapVar = Math.max(0, lsq / n - lmean * lmean);
  const tenengrad = ten / n;
  return { focus: Math.expm1(0.5 * Math.log1p(lapVar) + 0.5 * Math.log1p(tenengrad)), lapVar, tenengrad };
}

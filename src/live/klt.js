// live/klt.js — corners and pyramidal Lucas-Kanade tracking for the live
// capture tracker: the per-frame half of the two-rate design (plan-live-
// capture-2026-12-03). Plain JS on a small grayscale (480 px long edge), no
// DOM, so it runs in a worker and in node tests alike.
//
//   const pa = makePyramid(w, h), pb = makePyramid(w, h);
//   fillPyramid(pa, grayA); fillPyramid(pb, grayB);          // Float32Array 0..1
//   const c = detectCorners(grayA, w, h);                    // { n, x, y }
//   const t = trackLK(pa, pb, c.x, c.y, c.n);                // { x, y, ok }
//
// Convention: pixel CENTRES at integer coordinates (x = 0 is the middle of
// the first pixel), as everywhere in src/sfm.

/** An image pyramid's buffers; level 0 is the frame itself (set by fillPyramid). */
export function makePyramid(w, h, levels = 4) {
  const L = [{ w, h, img: null }];
  for (let l = 1; l < levels; l++) {
    const p = L[l - 1];
    const nw = p.w >> 1, nh = p.h >> 1;
    if (nw < 24 || nh < 24) break;
    L.push({ w: nw, h: nh, img: new Float32Array(nw * nh) });
  }
  return { w, h, levels: L };
}

/** Level 0 takes `gray` by reference; the levels above are 2x2 box averages. */
export function fillPyramid(pyr, gray) {
  pyr.levels[0].img = gray;
  for (let l = 1; l < pyr.levels.length; l++) {
    const s = pyr.levels[l - 1], d = pyr.levels[l];
    const src = s.img, dst = d.img, sw = s.w;
    for (let y = 0; y < d.h; y++) {
      let o = 2 * y * sw;
      const row = y * d.w;
      for (let x = 0; x < d.w; x++, o += 2) {
        dst[row + x] = 0.25 * (src[o] + src[o + 1] + src[o + sw] + src[o + sw + 1]);
      }
    }
  }
  return pyr;
}

// The weakest patch worth tracking: the smaller eigenvalue of the gradient
// structure tensor, per pixel, on 0..1 gray — an rms gradient of ~2 gray
// levels a pixel in the weakest direction, about where sensor noise sits.
const MIN_EIG = 5e-5;

// scratch for detectCorners, sized to the frame once
let dW = 0, dH = 0, dA = null, dB = null, dC = null, dT = null;

/**
 * Shi-Tomasi corners, one per grid cell: the strongest minimum-eigenvalue
 * response of each `cell`-px cell, skipping cells that already hold a tracked
 * point. A grid instead of a global sort keeps the points spread over the
 * frame (pose from PnP wants that) and costs no sort.
 *
 * opts: cell (24), border (10), minScore (relative to the frame's strongest
 * corner, 0.01), minEig (the absolute floor trackLK applies, so no corner is
 * picked that it would refuse as flat), max (Infinity), occupied { x, y, n }
 * (points to keep clear of)
 * returns { n, x, y, score } (Float32Array, integer positions)
 */
export function detectCorners(gray, w, h, opts = {}) {
  const cell = opts.cell || 24, border = opts.border ?? 10;
  const n = w * h;
  if (dW !== w || dH !== h) {
    dW = w; dH = h;
    dA = new Float32Array(n); dB = new Float32Array(n); dC = new Float32Array(n); dT = new Float32Array(n);
  }
  const ixx = dA, iyy = dB, ixy = dC, tmp = dT;
  // structure tensor entries from central differences
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
      const gx = gray[i + 1] - gray[i - 1], gy = gray[i + w] - gray[i - w];
      ixx[i] = gx * gx; iyy[i] = gy * gy; ixy[i] = gx * gy;
    }
  }
  // 5x5 box sums, separable (rows into tmp, columns back in place)
  const box = (a) => {
    for (let y = 1; y < h - 1; y++) {
      const r = y * w;
      for (let x = 3; x < w - 3; x++) {
        const i = r + x;
        tmp[i] = a[i - 2] + a[i - 1] + a[i] + a[i + 1] + a[i + 2];
      }
    }
    for (let y = 3; y < h - 3; y++) {
      const r = y * w;
      for (let x = 3; x < w - 3; x++) {
        const i = r + x;
        a[i] = tmp[i - 2 * w] + tmp[i - w] + tmp[i] + tmp[i + w] + tmp[i + 2 * w];
      }
    }
  };
  box(ixx); box(iyy); box(ixy);

  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
  const best = new Float32Array(gw * gh);
  const bestAt = new Int32Array(gw * gh).fill(-1);
  const b = Math.max(border, 3);
  let top = 0;
  for (let y = b; y < h - b; y++) {
    const gy = (y / cell) | 0;
    for (let x = b, i = y * w + b; x < w - b; x++, i++) {
      const a = ixx[i], c = iyy[i], d = ixy[i];
      const hd = 0.5 * (a - c);
      const s = 0.5 * (a + c) - Math.sqrt(hd * hd + d * d);
      const g = gy * gw + ((x / cell) | 0);
      if (s > best[g]) { best[g] = s; bestAt[g] = i; }
      if (s > top) top = s;
    }
  }
  const occ = opts.occupied;
  if (occ) {
    for (let k = 0; k < occ.n; k++) {
      const gx = (occ.x[k] / cell) | 0, gy = (occ.y[k] / cell) | 0;
      if (gx >= 0 && gy >= 0 && gx < gw && gy < gh) bestAt[gy * gw + gx] = -1;
    }
  }
  // the response is the smaller eigenvalue of a 5x5 sum of unhalved central
  // differences: 4 * 25 times the per-pixel eigenvalue MIN_EIG is stated in
  const floor = Math.max(top * (opts.minScore ?? 0.01), 100 * (opts.minEig ?? MIN_EIG));
  const xs = [], ys = [], sc = [];
  for (let g = 0; g < gw * gh; g++) {
    const i = bestAt[g];
    if (i < 0 || best[g] < floor || best[g] <= 0) continue;
    xs.push(i % w); ys.push((i / w) | 0); sc.push(best[g]);
  }
  let order = null;
  if (opts.max && xs.length > opts.max) {
    order = xs.map((_, k) => k).sort((p, q) => sc[q] - sc[p]).slice(0, opts.max);
  }
  const m = order ? order.length : xs.length;
  const out = { n: m, x: new Float32Array(m), y: new Float32Array(m), score: new Float32Array(m) };
  for (let k = 0; k < m; k++) {
    const j = order ? order[k] : k;
    out.x[k] = xs[j]; out.y[k] = ys[j]; out.score[k] = sc[j];
  }
  return out;
}

/**
 * Pyramidal Lucas-Kanade, translation only, inverse compositional (the
 * template's gradients and 2x2 system are built once per point and level),
 * zero-mean residual so an exposure step between frames does not read as
 * motion.
 *
 * prev/cur: filled pyramids of equal shape. px/py: n positions in `prev`.
 * opts: r (4 → 9x9 patch), iters (8), maxResidual (0.35: the converged patch's
 *   mean |difference| to the template, as a fraction of the template's mean
 *   |deviation from its own mean|), guessX/guessY (positions in `cur` to start
 *   from, level-0 pixels — the gyro's prediction; default px/py), fb (0 = off;
 *   else the forward-backward check: the largest distance, in pixels, a point
 *   tracked back into `prev` may end from where it started — doubles the cost)
 * returns { x, y, ok (Uint8Array), residual (Float32Array, that fraction),
 *   why (Uint8Array: 0 tracked, else one of the LOST_* reasons) }
 */
export const LOST_BORDER = 1;    // the template does not fit in the frame
export const LOST_FLAT = 2;      // no two gradient directions in the patch
export const LOST_LEFT = 3;      // moved out of the frame, or further than a level can follow
export const LOST_RESIDUAL = 4;  // settled somewhere that does not look like the template
export const LOST_FB = 5;        // tracked back, it did not return to where it started

export function trackLK(prev, cur, px, py, n, opts = {}) {
  const r = opts.r ?? 4, iters = opts.iters ?? 8, maxRes = opts.maxResidual ?? 0.35;
  const P = 2 * r + 1, G = P + 2, PP = P * P;
  const tg = new Float32Array(G * G);                 // template + 1-px ring, for its gradients
  const tI = new Float32Array(PP), tx = new Float32Array(PP), ty = new Float32Array(PP);
  const ox = new Float32Array(n), oy = new Float32Array(n);
  const ok = new Uint8Array(n), res = new Float32Array(n), why = new Uint8Array(n);
  const top = prev.levels.length - 1;
  const gX = opts.guessX || px, gY = opts.guessY || py;

  for (let k = 0; k < n; k++) {
    const sTop = 1 / (1 << top);
    // displacement at the current level's scale
    let dx = (gX[k] - px[k]) * sTop, dy = (gY[k] - py[k]) * sTop;
    let good = true, resid = 0;
    for (let l = top; l >= 0 && good; l--) {
      const A = prev.levels[l], B = cur.levels[l];
      const s = 1 / (1 << l);
      // a level-0 pixel centre x sits at (x + 0.5) * s - 0.5 on level l
      const cx = (px[k] + 0.5) * s - 0.5, cy = (py[k] + 0.5) * s - 0.5;
      const m = r + 2;
      if (cx < m || cy < m || cx > A.w - m - 1 || cy > A.h - m - 1) {
        // too close to this level's edge: carry the displacement down untouched
        if (l > 0) { dx *= 2; dy *= 2; continue; }
        good = false; why[k] = LOST_BORDER; break;
      }
      // template with a ring, bilinear at the subpixel position
      {
        const x0 = Math.floor(cx - r - 1), y0 = Math.floor(cy - r - 1);
        const fx = cx - r - 1 - x0, fy = cy - r - 1 - y0;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        const img = A.img, w = A.w;
        for (let j = 0, q = 0; j < G; j++) {
          let o = (y0 + j) * w + x0;
          for (let i = 0; i < G; i++, o++, q++) {
            tg[q] = img[o] * w00 + img[o + 1] * w10 + img[o + w] * w01 + img[o + w + 1] * w11;
          }
        }
      }
      let h00 = 0, h01 = 0, h11 = 0, tMean = 0;
      for (let j = 0, q = 0; j < P; j++) {
        for (let i = 0; i < P; i++, q++) {
          const c = (j + 1) * G + i + 1;
          const gx = 0.5 * (tg[c + 1] - tg[c - 1]), gy = 0.5 * (tg[c + G] - tg[c - G]);
          tI[q] = tg[c]; tx[q] = gx; ty[q] = gy;
          h00 += gx * gx; h01 += gx * gy; h11 += gy * gy;
          tMean += tg[c];
        }
      }
      tMean /= PP;
      const det = h00 * h11 - h01 * h01;
      // a patch without two gradient directions cannot be tracked (an edge, a
      // blank wall): the smaller eigenvalue must clear sensor noise (a gradient
      // of ~2 gray levels a pixel) and not be dwarfed by the larger one
      const hm = 0.5 * (h00 + h11), hd = 0.5 * (h00 - h11);
      const lMin = hm - Math.sqrt(hd * hd + h01 * h01);
      if (lMin < MIN_EIG * PP || lMin < 2e-3 * hm) {
        if (l > 0) { dx *= 2; dy *= 2; continue; }
        good = false; why[k] = LOST_FLAT; break;
      }
      const iDet = 1 / det;
      const img = B.img, w = B.w;
      const dx0 = dx, dy0 = dy;
      let left = false;
      for (let it = 0; it < iters; it++) {
        const ux = cx + dx, uy = cy + dy;
        if (ux < r + 1 || uy < r + 1 || ux > B.w - r - 2 || uy > B.h - r - 2) { left = true; break; }
        const x0 = Math.floor(ux - r), y0 = Math.floor(uy - r);
        const fx = ux - r - x0, fy = uy - r - y0;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        let b0 = 0, b1 = 0, cSum = 0, sx = 0, sy = 0;
        for (let j = 0, q = 0; j < P; j++) {
          let o = (y0 + j) * w + x0;
          for (let i = 0; i < P; i++, o++, q++) {
            const v = img[o] * w00 + img[o + 1] * w10 + img[o + w] * w01 + img[o + w + 1] * w11;
            const e = v - tI[q];
            cSum += v; b0 += tx[q] * e; b1 += ty[q] * e;
            sx += tx[q]; sy += ty[q];
          }
        }
        // zero-mean: remove the brightness offset's share of b
        const off = cSum / PP - tMean;
        b0 -= off * sx; b1 -= off * sy;
        const ddx = (h11 * b0 - h01 * b1) * iDet, ddy = (h00 * b1 - h01 * b0) * iDet;
        dx -= ddx; dy -= ddy;
        if (ddx * ddx + ddy * ddy < 9e-4) break;
      }
      // a level may move a point by about its patch radius; further than that
      // the linearisation never saw the place it landed on (a coarse level with
      // no structure of its own sends points 60 px off)
      if (!left && (dx - dx0) * (dx - dx0) + (dy - dy0) * (dy - dy0) > (r + 2) * (r + 2)) left = true;
      if (left) {
        // the patch ran off a coarse level's edge (its border is wide in frame
        // pixels): that level says nothing, the finer ones may still track
        if (l > 0) { dx = dx0 * 2; dy = dy0 * 2; continue; }
        good = false; why[k] = LOST_LEFT; break;
      }
      if (l === 0) {
        // residual at the converged position
        const ux = cx + dx, uy = cy + dy;
        if (ux < r + 1 || uy < r + 1 || ux > B.w - r - 2 || uy > B.h - r - 2) { good = false; why[k] = LOST_LEFT; break; }
        const x0 = Math.floor(ux - r), y0 = Math.floor(uy - r);
        const fx = ux - r - x0, fy = uy - r - y0;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        let cSum = 0;
        const cur9 = tg;   // reuse: P*P fits in G*G
        for (let j = 0, q = 0; j < P; j++) {
          let o = (y0 + j) * w + x0;
          for (let i = 0; i < P; i++, o++, q++) {
            const v = img[o] * w00 + img[o + 1] * w10 + img[o + w] * w01 + img[o + w + 1] * w11;
            cur9[q] = v; cSum += v;
          }
        }
        const off = cSum / PP - tMean;
        // judged against the template's own contrast: a low-contrast patch that
        // settled on the wrong place differs by little in absolute terms
        let a = 0, mad = 0;
        for (let q = 0; q < PP; q++) { a += Math.abs(cur9[q] - off - tI[q]); mad += Math.abs(tI[q] - tMean); }
        resid = a / (mad + 1e-6);
        if (resid > maxRes) { good = false; why[k] = LOST_RESIDUAL; }
      } else { dx *= 2; dy *= 2; }
    }
    ox[k] = px[k] + dx; oy[k] = py[k] + dy;
    ok[k] = good ? 1 : 0; res[k] = resid;
  }
  // forward-backward: track the result back into `prev`; a point that does not
  // come home settled on a look-alike (the residual alone passes ~1 in 10 of
  // those on repetitive texture)
  const fb = opts.fb || 0;
  if (fb > 0) {
    const bx = new Float32Array(n), by = new Float32Array(n);
    for (let k = 0; k < n; k++) { bx[k] = ox[k] - (gX[k] - px[k]); by[k] = oy[k] - (gY[k] - py[k]); }
    const back = trackLK(cur, prev, ox, oy, n, { r, iters, maxResidual: maxRes, guessX: bx, guessY: by });
    for (let k = 0; k < n; k++) {
      if (!ok[k]) continue;
      const ex = back.x[k] - px[k], ey = back.y[k] - py[k];
      if (!back.ok[k] || ex * ex + ey * ey > fb * fb) { ok[k] = 0; why[k] = LOST_FB; }
    }
  }
  return { x: ox, y: oy, ok, residual: res, why };
}

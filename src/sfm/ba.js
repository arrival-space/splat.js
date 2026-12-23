// ba.js — sparse bundle adjustment: Levenberg-Marquardt with Schur
// complement, robust (Huber) loss, shared focal + radial distortion (k1, k2).
//
// This is the piece that separates a drifting chain reconstruction from a
// COLMAP-grade one: the alternating pose-refine/retriangulate pass is
// coordinate descent and cannot remove smooth global trajectory bends; a
// joint solve over all cameras, points and intrinsics can.
//
// Projection model (pixels, principal point fixed at cx/cy):
//   p_c = R p + t;  x' = X/Z, y' = Y/Z;  r2 = x'^2 + y'^2
//   D = 1 + k1 r2 + k2 r2^2
//   u = f x' D + cx,  v = f y' D + cy
//
// State: per-camera se(3) increments (camera 0 fixed as gauge anchor),
// 3D points, and globals [log f, k1, k2].

import { rodrigues, m3mul } from './geometry.js';
import { SparseChol } from './sparse.js';

/** Dense Cholesky solve (SPD, factors in place); returns x or null. For the few shared numbers
 *  of the lens; the cameras' part is sparse.js. */
function cholSolve(L, g, n) {
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = L[i * n + j];
      for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
      if (i === j) {
        if (s <= 0) return null;
        L[i * n + i] = Math.sqrt(s);
      } else {
        L[i * n + j] = s / L[j * n + j];
      }
    }
  }
  const x = Float64Array.from(g);
  for (let i = 0; i < n; i++) {
    let s = x[i];
    for (let k = 0; k < i; k++) s -= L[i * n + k] * x[k];
    x[i] = s / L[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = x[i];
    for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k];
    x[i] = s / L[i * n + i];
  }
  return x;
}

/**
 * problem: {
 *   cams:   [{R: 9-array, t: 3-array}],   // modified in place; cams[0] fixed
 *   fixedCams: number,                    // optional: hold the first N cameras (default 1)
 *   points: [[x,y,z], ...],               // modified in place
 *   obs:    [{ci, pi, u, v}],             // pixel measurements
 *   f, cx, cy, aspect                     // shared intrinsics; f refined, aspect (fy / f, default 1) with refineAspect
 * }
 * opts: { maxIters, enough (stop when a step gains less than this share), huberPx, refineDistortion, refineF, refineAspect, log }
 * returns { fScale, f, k1, k2, aspect, rmsBefore, rmsAfter, iters }
 */
// async since 2026-08-26: opts.yieldFn (phones) lets the UI breathe between
// LM iterations — one synchronous BA over a 50-camera set is a multi-second
// main-thread freeze on a phone. Without yieldFn the loop never awaits and
// the only cost is promise wrapping.
export async function bundleAdjust(problem, opts = {}) {
  const { cams, points, obs } = problem;
  const cx = problem.cx, cy = problem.cy;
  const maxIters = opts.maxIters ?? 25;
  const huber = opts.huberPx ?? 1.5;
  const doK = opts.refineDistortion ?? true;
  const doF = opts.refineF ?? true;
  const doA = opts.refineAspect ?? false; // fy = f * aspect (non-square pixels)
  const log = opts.log || (() => {});

  const nc = cams.length;
  const np = points.length;
  const K = obs.length;

  // Camera rigs (problem.camRig[ci] = { id, Rf } or null): every member of a
  // rig shares ONE 6-DOF block — there is no per-face pose. A rig
  // perturbation (dw, dt) enters a member camera as (Rf dw, Rf dt), so the
  // member's jacobian is right-transformed by Rf and accumulated into the
  // rig's block. The block containing cams[0] is the gauge anchor (fixed).
  const camRig = problem.camRig || null;
  const baseOfCam = new Int32Array(nc);
  const rigStates = new Map();      // id -> { base, R, t, members }
  let nCamParams = 0;
  {
    const blockOfCam = new Int32Array(nc);
    const rigBlock = new Map();
    let nb = 0;
    for (let ci = 0; ci < nc; ci++) {
      const rg = camRig && camRig[ci];
      if (rg) {
        if (!rigBlock.has(rg.id)) rigBlock.set(rg.id, nb++);
        blockOfCam[ci] = rigBlock.get(rg.id);
      } else blockOfCam[ci] = nb++;
    }
    // problem.fixedCams: the first N cameras are held (default 1, the gauge
    // anchor). A local adjustment over a window of keyframes holds its oldest
    // ones so the window cannot drift or rescale against the rest of the map.
    const fixedBlocks = new Set();
    for (let ci = 0; ci < Math.min(nc, Math.max(1, problem.fixedCams ?? 1)); ci++) fixedBlocks.add(blockOfCam[ci]);
    const baseOfBlock = new Int32Array(nb);
    for (let b = 0; b < nb; b++) {
      baseOfBlock[b] = fixedBlocks.has(b) ? -1 : nCamParams;
      if (!fixedBlocks.has(b)) nCamParams += 6;
    }
    for (let ci = 0; ci < nc; ci++) baseOfCam[ci] = baseOfBlock[blockOfCam[ci]];
    if (camRig) {
      for (let ci = 0; ci < nc; ci++) {
        const rg = camRig[ci];
        if (!rg) continue;
        if (!rigStates.has(rg.id)) {
          rigStates.set(rg.id, { base: baseOfBlock[blockOfCam[ci]], R: null, t: null, members: [] });
        }
        rigStates.get(rg.id).members.push(ci);
      }
      // entry rigidification: the incoming faces may have drifted apart a
      // hair (refine passes are per-camera) — derive the rig pose as the
      // members' mean and rewrite them EXACTLY rigid before optimizing
      for (const st of rigStates.values()) {
        const Rs = [0, 0, 0, 0, 0, 0, 0, 0, 0], ts = [0, 0, 0];
        for (const ci of st.members) {
          const Rf = camRig[ci].Rf, R = cams[ci].R, t = cams[ci].t;
          for (let a = 0; a < 3; a++) {
            for (let b = 0; b < 3; b++)
              Rs[a * 3 + b] += Rf[a] * R[b] + Rf[3 + a] * R[3 + b] + Rf[6 + a] * R[6 + b];
            ts[a] += Rf[a] * t[0] + Rf[3 + a] * t[1] + Rf[6 + a] * t[2];
          }
        }
        const m = st.members.length;
        const r0 = [Rs[0] / m, Rs[1] / m, Rs[2] / m];
        const n0 = Math.hypot(...r0); r0[0] /= n0; r0[1] /= n0; r0[2] /= n0;
        const r1 = [Rs[3] / m, Rs[4] / m, Rs[5] / m];
        const d01 = r1[0] * r0[0] + r1[1] * r0[1] + r1[2] * r0[2];
        r1[0] -= d01 * r0[0]; r1[1] -= d01 * r0[1]; r1[2] -= d01 * r0[2];
        const n1 = Math.hypot(...r1); r1[0] /= n1; r1[1] /= n1; r1[2] /= n1;
        const r2 = [
          r0[1] * r1[2] - r0[2] * r1[1],
          r0[2] * r1[0] - r0[0] * r1[2],
          r0[0] * r1[1] - r0[1] * r1[0],
        ];
        st.R = [...r0, ...r1, ...r2];
        st.t = [ts[0] / m, ts[1] / m, ts[2] / m];
        writeRig(st);
      }
    }
  }
  function writeRig(st) {
    for (const ci of st.members) {
      const Rf = camRig[ci].Rf;
      cams[ci].R = Array.from(m3mul(Rf, st.R));
      cams[ci].t = [
        Rf[0] * st.t[0] + Rf[1] * st.t[1] + Rf[2] * st.t[2],
        Rf[3] * st.t[0] + Rf[4] * st.t[1] + Rf[5] * st.t[2],
        Rf[6] * st.t[0] + Rf[7] * st.t[1] + Rf[8] * st.t[2],
      ];
    }
  }

  const NG = 4;                     // logf, k1, k2, log-aspect
  const camBase = (ci) => baseOfCam[ci];

  let f = problem.f;
  let k1 = 0, k2 = 0, aspect = problem.aspect ?? 1;

  // the observations point after point (from[j] to from[j + 1] are point j's), the cameras and
  // points as plain numbers: these loops are most of a solve
  const from = new Int32Array(np + 1), oc = new Int32Array(K), op = new Int32Array(K), ou = new Float64Array(K), ov = new Float64Array(K);
  for (const ob of obs) from[ob.pi + 1]++;
  for (let j = 0; j < np; j++) from[j + 1] += from[j];
  {
    const next = from.slice();
    for (const ob of obs) { const o = next[ob.pi]++; oc[o] = ob.ci; op[o] = ob.pi; ou[o] = ob.u; ov[o] = ob.v; }
  }
  const P = new Float64Array(np * 3), C = new Float64Array(nc * 12);   // C: R, then t
  points.forEach((p, j) => P.set(p, j * 3));
  const readCams = () => cams.forEach((c, ci) => { C.set(c.R, ci * 12); C.set(c.t, ci * 12 + 9); });
  readCams();

  const evalCostRms = (fv, k1v, k2v, av) => {
    let cost = 0, s = 0, c = 0;
    for (let o = 0; o < K; o++) {
      const q = oc[o] * 12, j = op[o] * 3, X0 = P[j], X1 = P[j + 1], X2 = P[j + 2];
      const z = C[q + 6] * X0 + C[q + 7] * X1 + C[q + 8] * X2 + C[q + 11];
      if (z <= 1e-6) { cost += huber * 10; continue; }
      const xp = (C[q] * X0 + C[q + 1] * X1 + C[q + 2] * X2 + C[q + 9]) / z, yp = (C[q + 3] * X0 + C[q + 4] * X1 + C[q + 5] * X2 + C[q + 10]) / z;
      const r2 = xp * xp + yp * yp, Df = fv * (1 + k1v * r2 + k2v * r2 * r2);
      const ru = xp * Df + cx - ou[o], rv = av * yp * Df + cy - ov[o], ee = ru * ru + rv * rv;
      if (ee <= huber * huber) cost += 0.5 * ee; else cost += huber * (Math.sqrt(ee) - 0.5 * huber);
      s += ee; c++;
    }
    return { cost, rms: Math.sqrt(s / Math.max(1, c)) };
  };

  const before = evalCostRms(f, k1, k2, aspect);
  let cost = before.cost;
  let lambda = 1e-3;
  let iters = 0;

  // per-observation scaled jacobian storage
  const Jp = new Float64Array(K * 6);   // 2x3
  const Jc = new Float64Array(K * 12);  // 2x6 (zero for cam 0)
  const Jg = new Float64Array(K * 8);   // 2x4
  const Rres = new Float64Array(K * 2);
  const valid = new Uint8Array(K);

  // the normal equations: camera blocks (S), their coupling to the lens (B), the lens (D)
  const nb = nCamParams / 6, sees = new Uint8Array(nb * nb), pairs = [];
  let longest = 0;
  for (let j = 0; j < np; j++) {
    longest = Math.max(longest, from[j + 1] - from[j]);
    for (let o = from[j]; o < from[j + 1]; o++) for (let q = from[j]; q < from[j + 1]; q++) {
      const a = baseOfCam[oc[o]] / 6, b = baseOfCam[oc[q]] / 6;
      if (a > b && b >= 0 && !sees[a * nb + b]) { sees[a * nb + b] = 1; pairs.push(a, b); }
    }
  }
  const S = new SparseChol(nb, 6, pairs), B = new Float64Array(nCamParams * NG), D = new Float64Array(NG * NG);
  const g = new Float64Array(nCamParams), gl = new Float64Array(NG);
  const W = new Float64Array(longest * 18), X = new Float64Array(longest * 18), G = new Float64Array(NG * 3), block = new Int32Array(longest);
  const Vinv = new Float64Array(np * 9), V = new Float64Array(9), Vi = new Float64Array(9), gp = new Float64Array(3);   // V: a point's own 3x3
  const gpAll = new Float64Array(np * 3);

  for (let iter = 0; iter < maxIters; iter++) {
    if (opts.yieldFn && iter > 0) await opts.yieldFn();
    iters = iter + 1;
    S.A.fill(0); B.fill(0); D.fill(0); g.fill(0); gl.fill(0);

    // ---- build per-obs jacobians ----
    for (let o = 0; o < K; o++) {
      const c = oc[o], q = c * 12, j = op[o] * 3, X0 = P[j], X1 = P[j + 1], X2 = P[j + 2];
      // turned into the camera, then moved: x = px + t
      const px = C[q] * X0 + C[q + 1] * X1 + C[q + 2] * X2, py = C[q + 3] * X0 + C[q + 4] * X1 + C[q + 5] * X2, pz = C[q + 6] * X0 + C[q + 7] * X1 + C[q + 8] * X2;
      const z = pz + C[q + 11];
      if (z <= 1e-6) { valid[o] = 0; continue; }
      valid[o] = 1;
      const xp = (px + C[q + 9]) / z, yp = (py + C[q + 10]) / z, r2 = xp * xp + yp * yp, dist = 1 + k1 * r2 + k2 * r2 * r2;
      const ru = f * xp * dist + cx - ou[o], rv = f * aspect * yp * dist + cy - ov[o];
      const e = Math.sqrt(ru * ru + rv * rv);
      const sw = Math.sqrt(e <= huber ? 1 : huber / e);

      const kp = k1 + 2 * k2 * r2;
      const d00 = dist + 2 * xp * xp * kp;
      const d01 = 2 * xp * yp * kp;
      const d11 = dist + 2 * yp * yp * kp;
      const iz = 1 / z;
      const fy = f * aspect;
      // Jproj = f * Ddist * d(x',y')/dp_c   (2x3); v-row uses fy
      const a00 = f * d00 * iz, a01 = f * d01 * iz, a02 = -f * (d00 * xp + d01 * yp) * iz;
      const a10 = fy * d01 * iz, a11 = fy * d11 * iz, a12 = -fy * (d01 * xp + d11 * yp) * iz;

      // Jp = Jproj * R
      for (let k = 0; k < 3; k++) {
        Jp[o * 6 + k] = sw * (a00 * C[q + k] + a01 * C[q + 3 + k] + a02 * C[q + 6 + k]);
        Jp[o * 6 + 3 + k] = sw * (a10 * C[q + k] + a11 * C[q + 3 + k] + a12 * C[q + 6 + k]);
      }
      // Jc = [Jproj * (-[p_c - t]x) | Jproj]
      if (baseOfCam[c] >= 0) {
        // dp_c/dw = -[p]x with p = R*point = p_c - t:
        // (-skew(p)) columns: col0 = (0, -pz, py); col1 = (pz, 0, -px); col2 = (-py, px, 0)
        Jc[o * 12 + 0] = sw * (-a01 * pz + a02 * py);
        Jc[o * 12 + 1] = sw * (a00 * pz - a02 * px);
        Jc[o * 12 + 2] = sw * (-a00 * py + a01 * px);
        Jc[o * 12 + 3] = sw * a00;
        Jc[o * 12 + 4] = sw * a01;
        Jc[o * 12 + 5] = sw * a02;
        Jc[o * 12 + 6] = sw * (-a11 * pz + a12 * py);
        Jc[o * 12 + 7] = sw * (a10 * pz - a12 * px);
        Jc[o * 12 + 8] = sw * (-a10 * py + a11 * px);
        Jc[o * 12 + 9] = sw * a10;
        Jc[o * 12 + 10] = sw * a11;
        Jc[o * 12 + 11] = sw * a12;
        // rig member: the block's parameters live in the RIG frame — a rig
        // perturbation d enters this camera as Rf*d, so each jacobian row
        // (a 1x3 row vector per 3-col group) is right-multiplied by Rf
        if (camRig && camRig[c]) {
          const Rf = camRig[c].Rf;
          for (const rb of [0, 3, 6, 9]) {
            const j0 = Jc[o * 12 + rb], j1 = Jc[o * 12 + rb + 1], j2 = Jc[o * 12 + rb + 2];
            Jc[o * 12 + rb] = j0 * Rf[0] + j1 * Rf[3] + j2 * Rf[6];
            Jc[o * 12 + rb + 1] = j0 * Rf[1] + j1 * Rf[4] + j2 * Rf[7];
            Jc[o * 12 + rb + 2] = j0 * Rf[2] + j1 * Rf[5] + j2 * Rf[8];
          }
        }
      } else {
        for (let k = 0; k < 12; k++) Jc[o * 12 + k] = 0;
      }
      // globals: [logf, k1, k2, log-aspect]
      const xd = xp * dist, yd = yp * dist;
      Jg[o * 8 + 0] = doF ? sw * f * xd : 0;
      Jg[o * 8 + 1] = doK ? sw * f * xp * r2 : 0;
      Jg[o * 8 + 2] = doK ? sw * f * xp * r2 * r2 : 0;
      Jg[o * 8 + 3] = 0;                                     // du/dloga = 0
      Jg[o * 8 + 4] = doF ? sw * fy * yd : 0;
      Jg[o * 8 + 5] = doK ? sw * fy * yp * r2 : 0;
      Jg[o * 8 + 6] = doK ? sw * fy * yp * r2 * r2 : 0;
      Jg[o * 8 + 7] = doA ? sw * fy * yd : 0;                // dv/dloga = v - cy
      Rres[o * 2] = sw * ru;
      Rres[o * 2 + 1] = sw * rv;
    }

    // ---- per-point V, gp; direct terms + Schur folds ----
    for (let j = 0; j < np; j++) {
      if (from[j] === from[j + 1]) continue;
      V.fill(0); gp.fill(0);
      let any = false;
      for (let o = from[j]; o < from[j + 1]; o++) {
        if (!valid[o]) continue;
        any = true;
        const r0 = Rres[o * 2], r1 = Rres[o * 2 + 1], p = o * 6;
        for (let a = 0; a < 3; a++) {
          const j0 = Jp[p + a], j1 = Jp[p + 3 + a];
          gp[a] += j0 * r0 + j1 * r1;
          for (let b = a; b < 3; b++) V[a * 3 + b] += j0 * Jp[p + b] + j1 * Jp[p + 3 + b];
        }
      }
      if (!any) { Vinv.fill(0, j * 9, j * 9 + 9); continue; }
      V[3] = V[1]; V[6] = V[2]; V[7] = V[5];
      for (let a = 0; a < 3; a++) V[a * 3 + a] *= (1 + lambda);
      const det =
        V[0] * (V[4] * V[8] - V[5] * V[7]) -
        V[1] * (V[3] * V[8] - V[5] * V[6]) +
        V[2] * (V[3] * V[7] - V[4] * V[6]);
      if (Math.abs(det) < 1e-20) { Vinv.fill(0, j * 9, j * 9 + 9); continue; }
      const id = 1 / det;
      Vi[0] = (V[4] * V[8] - V[5] * V[7]) * id;
      Vi[1] = (V[2] * V[7] - V[1] * V[8]) * id;
      Vi[2] = (V[1] * V[5] - V[2] * V[4]) * id;
      Vi[3] = (V[5] * V[6] - V[3] * V[8]) * id;
      Vi[4] = (V[0] * V[8] - V[2] * V[6]) * id;
      Vi[5] = (V[2] * V[3] - V[0] * V[5]) * id;
      Vi[6] = (V[3] * V[7] - V[4] * V[6]) * id;
      Vi[7] = (V[1] * V[6] - V[0] * V[7]) * id;
      Vi[8] = (V[0] * V[4] - V[1] * V[3]) * id;
      Vinv.set(Vi, j * 9);
      gpAll[j * 3] = gp[0]; gpAll[j * 3 + 1] = gp[1]; gpAll[j * 3 + 2] = gp[2];

      // per observation: W = Jc^T Jp (6x3), X = W V^-1; the lens's G = sum Jg^T Jp (4x3)
      let m = 0;
      G.fill(0);
      for (let o = from[j]; o < from[j + 1]; o++) {
        if (!valid[o]) continue;
        const r0 = Rres[o * 2], r1 = Rres[o * 2 + 1], base = baseOfCam[oc[o]], c = o * 12, q = o * 8, p = o * 6;
        for (let a = 0; a < NG; a++) {
          const j0 = Jg[q + a], j1 = Jg[q + 4 + a];
          gl[a] += j0 * r0 + j1 * r1;
          for (let b = 0; b < NG; b++) D[a * NG + b] += j0 * Jg[q + b] + j1 * Jg[q + 4 + b];
          for (let b = 0; b < 3; b++) G[a * 3 + b] += j0 * Jp[p + b] + j1 * Jp[p + 3 + b];
        }
        if (base < 0) continue;
        const own = S.at(base / 6, base / 6);
        for (let a = 0; a < 6; a++) {
          const j0 = Jc[c + a], j1 = Jc[c + 6 + a], w = m * 18 + a * 3;
          g[base + a] += j0 * r0 + j1 * r1;
          for (let b = 0; b < 6; b++) S.A[own + a * 6 + b] += j0 * Jc[c + b] + j1 * Jc[c + 6 + b];
          for (let b = 0; b < NG; b++) B[(base + a) * NG + b] += j0 * Jg[q + b] + j1 * Jg[q + 4 + b];
          const w0 = W[w] = j0 * Jp[p] + j1 * Jp[p + 3], w1 = W[w + 1] = j0 * Jp[p + 1] + j1 * Jp[p + 4], w2 = W[w + 2] = j0 * Jp[p + 2] + j1 * Jp[p + 5];
          X[w] = w0 * Vi[0] + w1 * Vi[3] + w2 * Vi[6];
          X[w + 1] = w0 * Vi[1] + w1 * Vi[4] + w2 * Vi[7];
          X[w + 2] = w0 * Vi[2] + w1 * Vi[5] + w2 * Vi[8];
        }
        block[m++] = base / 6;
      }

      // the point folded out of the cameras and the lens
      for (let i = 0; i < m; i++) {
        const base = block[i] * 6;
        for (let a = 0; a < 6; a++) {
          const x0 = X[i * 18 + a * 3], x1 = X[i * 18 + a * 3 + 1], x2 = X[i * 18 + a * 3 + 2];
          g[base + a] -= x0 * gp[0] + x1 * gp[1] + x2 * gp[2];
          for (let b = 0; b < NG; b++) B[(base + a) * NG + b] -= x0 * G[b * 3] + x1 * G[b * 3 + 1] + x2 * G[b * 3 + 2];
        }
        for (let j = 0; j < m; j++) {
          const at = S.at(block[i], block[j]);   // -1: the pair the other way round has it
          if (at < 0) continue;
          for (let a = 0; a < 6; a++) {
            const x0 = X[i * 18 + a * 3], x1 = X[i * 18 + a * 3 + 1], x2 = X[i * 18 + a * 3 + 2];
            for (let b = 0, w = j * 18; b < 6; b++, w += 3) S.A[at + a * 6 + b] -= x0 * W[w] + x1 * W[w + 1] + x2 * W[w + 2];
          }
        }
      }
      for (let a = 0; a < NG; a++) {
        const x0 = G[a * 3] * Vi[0] + G[a * 3 + 1] * Vi[3] + G[a * 3 + 2] * Vi[6];
        const x1 = G[a * 3] * Vi[1] + G[a * 3 + 1] * Vi[4] + G[a * 3 + 2] * Vi[7];
        const x2 = G[a * 3] * Vi[2] + G[a * 3 + 1] * Vi[5] + G[a * 3 + 2] * Vi[8];
        gl[a] -= x0 * gp[0] + x1 * gp[1] + x2 * gp[2];
        for (let b = 0; b < NG; b++) D[a * NG + b] -= x0 * G[b * 3] + x1 * G[b * 3 + 1] + x2 * G[b * 3 + 2];
      }
    }

    // damping + solve: the cameras for a fixed lens, then what the lens changes in them
    const damp = (v) => v * (1 + lambda) + 1e-9;
    for (let i = 0; i < nb; i++) for (let a = 0, at = S.at(i, i); a < 6; a++) S.A[at + a * 7] = damp(S.A[at + a * 7]);
    for (let a = 0; a < NG; a++) D[a * NG + a] = damp(D[a * NG + a]);
    let delta = null;
    if (S.factor()) {
      const still = S.solve(g), by = [];
      for (let k = 0; k < NG; k++) by.push(S.solve(Float64Array.from({ length: nCamParams }, (_, r) => B[r * NG + k])));
      const rhs = new Float64Array(NG);
      for (let a = 0; a < NG; a++) {
        rhs[a] = -gl[a];
        for (let r = 0; r < nCamParams; r++) {
          rhs[a] += B[r * NG + a] * still[r];
          for (let b = 0; b < NG; b++) D[a * NG + b] -= B[r * NG + a] * by[b][r];
        }
      }
      const lens = cholSolve(D, rhs, NG);
      if (lens) {
        delta = new Float64Array(nCamParams + NG);
        for (let r = 0; r < nCamParams; r++) {
          delta[r] = -still[r];
          for (let b = 0; b < NG; b++) delta[r] -= by[b][r] * lens[b];
        }
        delta.set(lens, nCamParams);
      }
    }
    if (!delta) { lambda *= 10; if (lambda > 1e8) break; continue; }

    // ---- tentative update ----
    const oldCams = cams.map((c) => ({ R: Array.from(c.R), t: c.t.slice() }));
    const oldPts = P.slice();
    const oldF = f, oldK1 = k1, oldK2 = k2, oldAspect = aspect;
    const oldRigs = [...rigStates.values()].map((st) => ({ st, R: st.R.slice(), t: st.t.slice() }));

    for (let ci = 0; ci < nc; ci++) {
      if (camRig && camRig[ci]) continue;       // rig members follow their rig
      const base = camBase(ci);
      if (base < 0) continue;
      cams[ci].R = Array.from(m3mul(rodrigues([delta[base], delta[base + 1], delta[base + 2]]), cams[ci].R));
      cams[ci].t = [
        cams[ci].t[0] + delta[base + 3],
        cams[ci].t[1] + delta[base + 4],
        cams[ci].t[2] + delta[base + 5],
      ];
    }
    for (const st of rigStates.values()) {
      if (st.base < 0) continue;
      st.R = Array.from(m3mul(rodrigues([delta[st.base], delta[st.base + 1], delta[st.base + 2]]), st.R));
      st.t = [st.t[0] + delta[st.base + 3], st.t[1] + delta[st.base + 4], st.t[2] + delta[st.base + 5]];
      writeRig(st);
    }
    if (doF) f = f * Math.exp(delta[nCamParams]);
    if (doK) { k1 += delta[nCamParams + 1]; k2 += delta[nCamParams + 2]; }
    if (doA) aspect = aspect * Math.exp(delta[nCamParams + 3]);

    // back-substitute points: dp = -Vinv (gp + W^T dc)  where
    // (W^T dc)_b = sum_obs Jp_b . (Jc dc + Jg dg)   (residual-space form)
    for (let j = 0; j < np; j++) {
      if (from[j] === from[j + 1]) continue;
      const v = j * 9;
      let r0 = gpAll[j * 3], r1 = gpAll[j * 3 + 1], r2 = gpAll[j * 3 + 2];
      for (let o = from[j]; o < from[j + 1]; o++) {
        if (!valid[o]) continue;
        const base = baseOfCam[oc[o]];
        let q0 = 0, q1 = 0;
        if (base >= 0) for (let a = 0; a < 6; a++) {
          q0 += Jc[o * 12 + a] * delta[base + a];
          q1 += Jc[o * 12 + 6 + a] * delta[base + a];
        }
        for (let a = 0; a < 4; a++) {
          q0 += Jg[o * 8 + a] * delta[nCamParams + a];
          q1 += Jg[o * 8 + 4 + a] * delta[nCamParams + a];
        }
        r0 += Jp[o * 6] * q0 + Jp[o * 6 + 3] * q1;
        r1 += Jp[o * 6 + 1] * q0 + Jp[o * 6 + 4] * q1;
        r2 += Jp[o * 6 + 2] * q0 + Jp[o * 6 + 5] * q1;
      }
      P[j * 3] -= Vinv[v] * r0 + Vinv[v + 1] * r1 + Vinv[v + 2] * r2;
      P[j * 3 + 1] -= Vinv[v + 3] * r0 + Vinv[v + 4] * r1 + Vinv[v + 5] * r2;
      P[j * 3 + 2] -= Vinv[v + 6] * r0 + Vinv[v + 7] * r1 + Vinv[v + 8] * r2;
    }
    readCams();

    const now = evalCostRms(f, k1, k2, aspect);
    if (now.cost < cost) {
      const rel = 1 - now.cost / cost;
      cost = now.cost;
      lambda = Math.max(1e-9, lambda / 3);
      log(`  BA iter ${iters}: rms ${now.rms.toFixed(3)}px`);
      if (rel < (opts.enough ?? 1e-5)) break;
    } else {
      for (let ci = 0; ci < nc; ci++) { cams[ci].R = oldCams[ci].R; cams[ci].t = oldCams[ci].t; }
      P.set(oldPts); readCams();
      for (const o of oldRigs) { o.st.R = o.R; o.st.t = o.t; }
      f = oldF; k1 = oldK1; k2 = oldK2; aspect = oldAspect;
      lambda *= 10;
      if (lambda > 1e8) break;
    }
  }

  for (let j = 0; j < np; j++) for (let k = 0; k < 3; k++) points[j][k] = P[j * 3 + k];
  const after = evalCostRms(f, k1, k2, aspect);
  return { fScale: f / problem.f, f, k1, k2, aspect, rmsBefore: before.rms, rmsAfter: after.rms, iters };
}

// sparse.js — Cholesky for the solver's camera systems.
//
// Two cameras share a block of the system only when they see a common point, so a long walk's
// system is mostly empty, and with the cameras in a good order (minimum degree) its factor is
// too. The answer is the dense factorization's; only the zeros are skipped. All cameras seeing
// each other costs what a dense one does.

/** The system of n blocks of bs x bs. pairs: flat [i, j, ...] of the blocks that can be nonzero
 *  (the diagonal is always there). Fill with at(), then factor(), then solve(). */
export class SparseChol {
  constructor(n, bs, pairs) {
    Object.assign(this, { n, bs });
    // ---- the order: least connected first, bit rows as the graph ----
    const W = (n + 31) >> 5, adj = new Uint32Array(n * W), set = (i, j) => { adj[i * W + (j >> 5)] |= 1 << (j & 31); };
    for (let k = 0; k < pairs.length; k += 2) if (pairs[k] !== pairs[k + 1]) { set(pairs[k], pairs[k + 1]); set(pairs[k + 1], pairs[k]); }
    const bits = (v) => { v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333); return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24; };
    const degree = (i) => { let d = 0; for (let w = i * W; w < (i + 1) * W; w++) d += bits(adj[w]); return d; };
    const deg = Int32Array.from({ length: n }, (_, i) => degree(i)), done = new Uint8Array(n), order = [], below = [];
    this.rank = new Int32Array(n);
    for (let k = 0; k < n; k++) {
      let p = -1;
      for (let i = 0; i < n; i++) if (!done[i] && (p < 0 || deg[i] < deg[p])) p = i;
      done[p] = 1; this.rank[p] = k; order.push(p);
      const nb = [];
      for (let w = 0; w < W; w++) for (let v = adj[p * W + w]; v; v &= v - 1) nb.push((w << 5) + 31 - Math.clz32(v & -v));
      below.push(nb);
      for (const i of nb) {
        for (let w = 0; w < W; w++) adj[i * W + w] |= adj[p * W + w];
        adj[i * W + (i >> 5)] &= ~(1 << (i & 31)); adj[i * W + (p >> 5)] &= ~(1 << (p & 31));
        deg[i] = degree(i);
      }
    }
    this.order = order;
    // ---- where each block of the factor lives: column by column, the diagonal first ----
    this.place = new Int32Array(n * n).fill(-1);          // [column * n + row], both in the new order
    this.rows = below.map((nb) => Int32Array.from(nb, (i) => this.rank[i]).sort());
    let at = 0;
    for (let k = 0; k < n; k++) { this.place[k * n + k] = at++; for (const r of this.rows[k]) this.place[k * n + r] = at++; }
    this.A = new Float64Array(at * bs * bs);
  }

  /** where block (i, j) starts in A, or -1 when it is kept as (j, i) */
  at(i, j) {
    const r = this.rank[i], c = this.rank[j];
    return r < c ? -1 : this.place[c * this.n + r] * this.bs * this.bs;
  }

  /** in place; false when the system is not positive definite */
  factor() {
    const { n, bs, A, place, rows } = this, bb = bs * bs, six = bs === 6;
    for (let k = 0; k < n; k++) {
      const d = place[k * n + k] * bb;
      for (let i = 0; i < bs; i++) for (let j = 0; j <= i; j++) {
        let s = A[d + i * bs + j];
        for (let q = 0; q < j; q++) s -= A[d + i * bs + q] * A[d + j * bs + q];
        if (i > j) A[d + i * bs + j] = s / A[d + j * bs + j];
        else if (s > 0) A[d + i * bs + i] = Math.sqrt(s);
        else return false;
      }
      const list = rows[k], first = d + bb;                // this column's blocks follow its diagonal
      for (let r = 0, a = first; r < list.length; r++, a += bb) for (let i = 0; i < bs; i++) for (let j = 0; j < bs; j++) {
        let s = A[a + i * bs + j];
        for (let q = 0; q < j; q++) s -= A[a + i * bs + q] * A[d + j * bs + q];
        A[a + i * bs + j] = s / A[d + j * bs + j];
      }
      for (let c = 0; c < list.length; c++) {
        const b = first + c * bb, col = list[c] * n;
        for (let r = c; r < list.length; r++) {
          const a = first + r * bb, t = place[col + list[r]] * bb;
          if (six) for (let i = 0; i < 36; i += 6) {
            const a0 = A[a + i], a1 = A[a + i + 1], a2 = A[a + i + 2], a3 = A[a + i + 3], a4 = A[a + i + 4], a5 = A[a + i + 5];
            A[t + i] -= a0 * A[b] + a1 * A[b + 1] + a2 * A[b + 2] + a3 * A[b + 3] + a4 * A[b + 4] + a5 * A[b + 5];
            A[t + i + 1] -= a0 * A[b + 6] + a1 * A[b + 7] + a2 * A[b + 8] + a3 * A[b + 9] + a4 * A[b + 10] + a5 * A[b + 11];
            A[t + i + 2] -= a0 * A[b + 12] + a1 * A[b + 13] + a2 * A[b + 14] + a3 * A[b + 15] + a4 * A[b + 16] + a5 * A[b + 17];
            A[t + i + 3] -= a0 * A[b + 18] + a1 * A[b + 19] + a2 * A[b + 20] + a3 * A[b + 21] + a4 * A[b + 22] + a5 * A[b + 23];
            A[t + i + 4] -= a0 * A[b + 24] + a1 * A[b + 25] + a2 * A[b + 26] + a3 * A[b + 27] + a4 * A[b + 28] + a5 * A[b + 29];
            A[t + i + 5] -= a0 * A[b + 30] + a1 * A[b + 31] + a2 * A[b + 32] + a3 * A[b + 33] + a4 * A[b + 34] + a5 * A[b + 35];
          } else for (let i = 0; i < bs; i++) for (let j = 0; j < bs; j++) {
            let s = 0;
            for (let q = 0; q < bs; q++) s += A[a + i * bs + q] * A[b + j * bs + q];
            A[t + i * bs + j] -= s;
          }
        }
      }
    }
    return true;
  }

  /** x of A x = b for the factored system (b in the caller's order, untouched) */
  solve(b) {
    const { n, bs, A, place, rows, order } = this, bb = bs * bs, y = new Float64Array(n * bs), x = new Float64Array(n * bs);
    for (let k = 0; k < n; k++) for (let i = 0; i < bs; i++) y[k * bs + i] = b[order[k] * bs + i];
    for (let k = 0; k < n; k++) {
      const d = place[k * n + k] * bb, o = k * bs;
      for (let i = 0; i < bs; i++) { for (let q = 0; q < i; q++) y[o + i] -= A[d + i * bs + q] * y[o + q]; y[o + i] /= A[d + i * bs + i]; }
      rows[k].forEach((r, c) => { const a = d + bb + c * bb; for (let i = 0; i < bs; i++) for (let q = 0; q < bs; q++) y[r * bs + i] -= A[a + i * bs + q] * y[o + q]; });
    }
    for (let k = n - 1; k >= 0; k--) {
      const d = place[k * n + k] * bb, o = k * bs;
      rows[k].forEach((r, c) => { const a = d + bb + c * bb; for (let i = 0; i < bs; i++) for (let q = 0; q < bs; q++) y[o + q] -= A[a + i * bs + q] * y[r * bs + i]; });
      for (let i = bs - 1; i >= 0; i--) { for (let q = i + 1; q < bs; q++) y[o + i] -= A[d + q * bs + i] * y[o + q]; y[o + i] /= A[d + i * bs + i]; }
    }
    for (let k = 0; k < n; k++) for (let i = 0; i < bs; i++) x[order[k] * bs + i] = y[k * bs + i];
    return x;
  }
}

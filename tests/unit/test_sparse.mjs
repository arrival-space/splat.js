// The camera solver's sparse Cholesky against the plain product: A x must give b back.
import { SparseChol } from '../../src/sfm/sparse.js';
import { makeRng } from '../../src/sfm/geometry.js';

const rng = makeRng(3);
let worst = 0;
for (const [n, bs, near, loops] of [[1, 6, 0, 0], [40, 6, 3, 12], [60, 1, 4, 10], [25, 6, 25, 0]]) {
  const N = n * bs, M = new Float64Array(N * N), pairs = [], seen = new Set();
  const pair = (i, j) => { const k = Math.min(i, j) * n + Math.max(i, j); if (i !== j && j < n && !seen.has(k)) { seen.add(k); pairs.push(i, j); } };
  for (let i = 0; i < n; i++) for (let d = 1; d <= near; d++) pair(i, i + d);      // a walk ...
  for (let k = 0; k < loops; k++) pair((rng() * n) | 0, (rng() * n) | 0);          // ... that comes back
  const S = new SparseChol(n, bs, pairs);
  const add = (i, j, f) => {
    const at = S.at(i, j);
    for (let a = 0; a < bs; a++) for (let b = 0; b < bs; b++) {
      M[(i * bs + a) * N + j * bs + b] = f(a, b);
      if (at >= 0) S.A[at + a * bs + b] = f(a, b);
    }
  };
  for (let i = 0; i < n; i++) add(i, i, (a, b) => (a === b ? 300 : 1));
  for (let k = 0; k < pairs.length; k += 2) {
    const V = Array.from({ length: bs * bs }, () => rng() - 0.5);
    add(pairs[k], pairs[k + 1], (a, b) => V[a * bs + b]);
    add(pairs[k + 1], pairs[k], (a, b) => V[b * bs + a]);
  }
  const b = Float64Array.from({ length: N }, () => rng());
  if (!S.factor()) { console.log('FAIL not factored'); process.exit(1); }
  const x = S.solve(b);
  for (let r = 0; r < N; r++) { let s = -b[r]; for (let c = 0; c < N; c++) s += M[r * N + c] * x[c]; worst = Math.max(worst, Math.abs(s)); }
}
const S = new SparseChol(1, 1, []);
S.A[0] = -1;
if (worst > 1e-9 || S.factor()) { console.log(`FAIL residual ${worst}`); process.exit(1); }
console.log(`PASS residual ${worst.toExponential(1)}`);

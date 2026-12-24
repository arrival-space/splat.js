// qr.js — a QR code of an address, made in the page (relay.js: the Capture card on a
// computer; app.js, live.js: a link to a splat).
//
// Only what an address needs: bytes, error correction L, versions 1 to 15 (up to 520 bytes).

// [bytes in all, error correction bytes in a block, blocks] of versions 1 to 15 at level L
const SIZES = [[26, 7, 1], [44, 10, 1], [70, 15, 1], [100, 20, 1], [134, 26, 1], [172, 18, 2], [196, 20, 2], [242, 24, 2],
  [292, 30, 2], [346, 18, 4], [404, 20, 4], [466, 24, 4], [532, 26, 4], [581, 30, 4], [655, 22, 6]];
const MASKS = [
  (x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2, (x, y) => (x * y) % 2 + (x * y) % 3,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2,
];

/** a product in GF(256), as QR codes use it */
function times(a, b) {
  let r = 0;
  for (; b; b >>= 1, a = (a << 1) ^ (a & 128 ? 0x11d : 0)) if (b & 1) r ^= a;
  return r;
}

/** Reed-Solomon: the n bytes that follow the data */
function correction(data, n) {
  let g = [1];
  for (let i = 0, root = 1; i < n; i++, root = times(root, 2)) {
    g = [...g, 0].map((v, k) => v ^ (k ? times(g[k - 1], root) : 0));
  }
  const rest = [...data, ...new Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const lead = rest[i];
    for (let k = 0; k <= n; k++) rest[i + k] ^= times(g[k], lead);
  }
  return rest.slice(data.length);
}

function codewords(text) {
  const bytes = new TextEncoder().encode(text);
  const v = SIZES.findIndex(([size, ecc, blocks], i) => bytes.length + (i < 9 ? 2 : 3) <= size - ecc * blocks);
  if (v < 0) throw new Error('address too long for the QR code');
  const [whole, ecc, blocks] = SIZES[v], size = whole - ecc * blocks, n = bytes.length;
  // mode 0100, the length in 8 bits (16 from version 10), the bytes, 0000: everything sits half a byte off
  const nibbles = [4, ...(v < 9 ? [] : [n >> 12, n >> 8 & 15]), n >> 4 & 15, n & 15, ...[...bytes].flatMap((b) => [b >> 4, b & 15]), 0];
  const data = [];
  for (let i = 0; i < nibbles.length; i += 2) data.push(nibbles[i] << 4 | nibbles[i + 1]);
  for (let pad = 0xec; data.length < size; pad ^= 0xec ^ 0x11) data.push(pad);
  // in blocks, the last ones a byte longer; read across them
  const parts = [], each = Math.floor(size / blocks), short = blocks - size % blocks;
  for (let i = 0, at = 0; i < blocks; i++) parts.push(data.slice(at, at += each + (i >= short)));
  const across = (rows) => rows.at(-1).flatMap((_, k) => rows.filter((r) => k < r.length).map((r) => r[k]));
  return { version: v + 1, all: [...across(parts), ...across(parts.map((p) => correction(p, ecc)))] };
}

/** how hard a code is to read, by the standard's four rules: the mask with the least is used */
function penalty(m) {
  const n = m.length, turned = m.map((_, y) => m.map((row) => row[y]));
  let sum = 0;
  for (const line of [...m, ...turned].map((row) => row.join(''))) {
    for (const run of line.match(/0{5,}|1{5,}/g) || []) sum += run.length - 2;
    for (let i = 0; i + 11 <= n; i++) if (/^(10111010000|00001011101)/.test(line.slice(i))) sum += 40;
  }
  for (let y = 1; y < n; y++) for (let x = 1; x < n; x++) if (m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) sum += 3;
  const dark = m.flat().reduce((a, b) => a + b, 0) / (n * n);
  return sum + 10 * Math.floor(Math.abs(dark - 0.5) * 20);
}

/** the code's modules, rows of 0 and 1 (1 is dark), without the quiet border */
export function qr(text) {
  const { version, all } = codewords(text), n = 17 + 4 * version;
  const base = Array.from({ length: n }, () => new Array(n).fill(null));   // null: free for data
  const square = (cx, cy, r, dark) => {
    for (let y = Math.max(0, cy - r); y <= Math.min(n - 1, cy + r); y++) {
      for (let x = Math.max(0, cx - r); x <= Math.min(n - 1, cx + r); x++) base[y][x] = +dark(Math.max(Math.abs(x - cx), Math.abs(y - cy)));
    }
  };
  for (let i = 8; i < n - 8; i++) base[6][i] = base[i][6] = +(i % 2 === 0);
  for (const [x, y] of [[3, 3], [n - 4, 3], [3, n - 4]]) square(x, y, 4, (d) => d !== 2 && d !== 4);
  const marks = [6];                                           // the small squares: on this grid, but for three corners
  if (version > 1) for (let i = 0, k = Math.floor(version / 7) + 1, step = 2 * Math.ceil((n - 13) / (2 * k)); i < k; i++) marks.splice(1, 0, n - 7 - i * step);
  for (const y of marks) for (const x of marks) if (!(x === 6 && y === 6) && !(x === 6 && y === n - 7) && !(x === n - 7 && y === 6)) square(x, y, 2, (d) => d !== 1);
  if (version > 6) {                                           // the version's 18 bits, twice
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ (rest & 2048 ? 0x1f25 : 0);
    for (let i = 0; i < 18; i++) base[n - 11 + i % 3][Math.floor(i / 3)] = base[Math.floor(i / 3)][n - 11 + i % 3] = (version << 12 | rest) >> i & 1;
  }
  // the format's 15 bits, twice; the dark module beside the second
  const format = (m, mask) => {
    let rest = 8 | mask;                                       // level L is 01
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ (rest & 512 ? 0x537 : 0);
    const bits = ((8 | mask) << 10 | rest) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const b = bits >> i & 1;
      if (i < 8) m[i < 6 ? i : i + 1][8] = b; else m[8][i === 8 ? 7 : 14 - i] = b;
      if (i < 8) m[8][n - 1 - i] = b; else m[n - 15 + i][8] = b;
    }
    m[n - 8][8] = 1;
  };
  format(base, 0);
  const codes = MASKS.map((mask, k) => {
    const m = base.map((row) => [...row]);
    let i = 0;
    for (let right = n - 1, up = true; right > 0; right -= 2, up = !up) {
      if (right === 6) right--;                                // the timing column
      for (let q = 0; q < n; q++) for (const x of [right, right - 1]) {
        const y = up ? n - 1 - q : q;
        if (base[y][x] !== null) continue;
        m[y][x] = (all[i >> 3] >> (7 - (i & 7)) & 1) ^ +(mask(x, y) === 0);   // past the end: 0
        i++;
      }
    }
    format(m, k);
    return m;
  });
  return codes.reduce((a, b) => (penalty(b) < penalty(a) ? b : a));
}

/** the code as an <svg>, dark on white with its quiet border */
export function qrSvg(text) {
  const m = qr(text), n = m.length + 8;
  const d = m.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join('');
  return `<svg viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="QR code"><path fill="#fff" d="M0 0h${n}v${n}H0z"/><path d="${d}"/></svg>`;
}

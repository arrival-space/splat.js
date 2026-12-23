// qr.js — a QR code of an address, made in the page (app.js: the Capture card on a computer).
//
// Only what an address needs: bytes, error correction L, versions 1 to 5 (up to 106
// bytes). There every code is one block of data and carries no version field.

// [data bytes, error correction bytes] of versions 1 to 5 at level L
const SIZES = [[19, 7], [34, 10], [55, 15], [80, 20], [108, 26]];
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
  const v = SIZES.findIndex(([size]) => bytes.length + 2 <= size);
  if (v < 0) throw new Error('address too long for the QR code');
  const [size, ecc] = SIZES[v];
  // mode 0100, the length in 8 bits, the bytes, 0000: everything sits half a byte off
  const nibbles = [4, bytes.length >> 4, bytes.length & 15, ...[...bytes].flatMap((b) => [b >> 4, b & 15]), 0];
  const data = [];
  for (let i = 0; i < nibbles.length; i += 2) data.push(nibbles[i] << 4 | nibbles[i + 1]);
  for (let pad = 0xec; data.length < size; pad ^= 0xec ^ 0x11) data.push(pad);
  return { version: v + 1, all: [...data, ...correction(data, ecc)] };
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
  if (version > 1) square(n - 7, n - 7, 2, (d) => d !== 1);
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

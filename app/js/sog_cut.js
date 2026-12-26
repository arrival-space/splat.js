// sog_cut.js — a .sog without some of its splats. Each picture in the file holds one pixel for a
// splat, always at the same place, so what stays is moved up and the pictures written again: nothing is
// decoded to floats or compressed anew, and what stays is bit for bit what it was.
import { zipStore } from './zip.js';
import { loadST } from './sog.js';

/** the files of a zip by the list at its end: the .sog writer leaves the sizes in front of them empty */
function unzip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = new Map(), text = new TextDecoder();
  let end = bytes.length - 22;
  while (end >= 0 && dv.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a .sog file');
  for (let i = dv.getUint16(end + 10, true), o = dv.getUint32(end + 16, true); i > 0; i--) {
    const size = dv.getUint32(o + 24, true), name = dv.getUint16(o + 28, true), at = dv.getUint32(o + 42, true);
    if (dv.getUint16(o + 10, true)) throw new Error('the .sog file is packed in a way this does not read');
    const from = at + 30 + dv.getUint16(at + 26, true) + dv.getUint16(at + 28, true);
    out.set(text.decode(bytes.subarray(o + 46, o + 46 + name)), bytes.subarray(from, from + size));
    o += 46 + name + dv.getUint16(o + 30, true) + dv.getUint16(o + 32, true);
  }
  return out;
}

/** What is in a .sog: { n, xyz, size (the second longest axis, as wide as it looks), alpha (0..255) },
 *  and cut(keep): the file with only the splats keep(i) says yes to. */
export async function readSog(blob) {
  const files = unzip(new Uint8Array(await blob.arrayBuffer()));
  const meta = JSON.parse(new TextDecoder().decode(files.get('meta.json')));
  if (meta.version !== 2) throw new Error('this .sog is from before version 2');
  const { WebPCodec } = await loadST();
  const codec = await WebPCodec.create();
  const n = meta.count;
  const perSplat = [...meta.means.files, ...meta.scales.files, ...meta.quats.files, ...meta.sh0.files, ...(meta.shN ? [meta.shN.files[1]] : [])];
  const pic = new Map(perSplat.map((name) => [name, codec.decodeRGBA(files.get(name)).rgba]));

  const xyz = new Float32Array(n * 3), size = new Float32Array(n), alpha = new Uint8Array(n);
  const [low, high] = meta.means.files.map((f) => pic.get(f)), scales = pic.get(meta.scales.files[0]), sh0 = pic.get(meta.sh0.files[0]);
  const { mins, maxs } = meta.means;
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    for (let k = 0; k < 3; k++) {
      const v = mins[k] + (maxs[k] - mins[k]) * (low[p + k] + high[p + k] * 256) / 65535;
      xyz[i * 3 + k] = Math.sign(v) * (Math.exp(Math.abs(v)) - 1);
    }
    const a = scales[p], b = scales[p + 1], c = scales[p + 2];   // the codebook rises
    size[i] = Math.exp(meta.scales.codebook[Math.max(Math.min(a, b), Math.min(Math.max(a, b), c))]);
    alpha[i] = sh0[p + 3];
  }

  const cut = (keep) => {
    const kept = [];
    for (let i = 0; i < n; i++) if (keep(i)) kept.push(i);
    const w = Math.ceil(Math.sqrt(kept.length) / 4) * 4, h = Math.ceil(kept.length / w / 4) * 4;
    const out = new Map(files);
    for (const [name, rgba] of pic) {
      const from = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length / 4), to = new Uint32Array(w * h);
      kept.forEach((i, j) => { to[j] = from[i]; });
      out.set(name, codec.encodeLosslessRGBA(new Uint8Array(to.buffer), w, h));
    }
    out.set('meta.json', new TextEncoder().encode(JSON.stringify({ ...meta, count: kept.length })));
    return { n: kept.length, sog: new Blob([zipStore([...out].map(([name, data]) => ({ name, data })))], { type: 'application/octet-stream' }) };
  };
  return { n, xyz, size, alpha, cut };
}

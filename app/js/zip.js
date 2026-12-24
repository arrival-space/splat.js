// zip.js — minimal STORED (no compression) zip writer, no dependencies.
// JPEGs don't recompress, so stored entries are the right choice anyway.

const CRC_TBL = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < data.length; i++) c = CRC_TBL[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** entries: [{ name, data: Uint8Array }] -> zip Blob */
export const zipStore = (entries) => pack(entries.map(({ name, data }) => ({ name, body: data, size: data.length, crc: crc32(data) })));

/** The same of blobs [{ name, blob }], read one at a time and not held: a scan's photographs are
 *  more than a phone's page may have in memory. onEach(how many are done) */
export async function zipBlobs(entries, onEach = () => {}) {
  const out = [];
  for (const { name, blob } of entries) {
    out.push({ name, body: blob, size: blob.size, crc: crc32(new Uint8Array(await blob.arrayBuffer())) });
    onEach(out.length);
  }
  return pack(out);
}

/** entries: [{ name, body (bytes or a blob), size, crc }] */
function pack(entries) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;

  for (const e of entries) {
    const name = enc.encode(e.name);
    const { crc, size } = e;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);           // version needed
    local.setUint16(8, 0, true);            // method: stored
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    parts.push(local.buffer, name, e.body);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(10, 0, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, size, true);
    cd.setUint32(24, size, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(cd.buffer, name);
    offset += 30 + name.length + size;
  }

  let cdSize = 0;
  for (const c of central) cdSize += c.byteLength ?? c.length;
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

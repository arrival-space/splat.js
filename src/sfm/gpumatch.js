// gpumatch.js — brute-force SIFT descriptor matching on WebGPU.
//
// CPU matching dominates SIFT SfM time (~350s of a 484s train-84 run): each
// pair is nA*nB 128-D uint8 L2 distances. On GPU that is a tiled reduction —
// one workgroup handles 64 query descriptors, streaming the other image's
// descriptors through workgroup memory. The whole 1500-pair match graph is
// ~1 TFLOP of int math: ~1s of RTX-class compute.
//
// Semantics identical to matchSift(): squared-L2 nearest + second-nearest,
// Lowe ratio 0.8, mutual cross-check (done on CPU from the GPU's best/second
// tables).

// The distance is |a|^2 + |b|^2 - 2 a.b: with the packed dot product (where the browser has it) a
// quarter of the instructions of the plain differences, and the same integers.
const wgsl = (packed) => /* wgsl */`
${packed ? 'requires packed_4x8_integer_dot_product;' : ''}
struct Job { offA: u32, nA: u32, offB: u32, nB: u32, outOff: u32, p0: u32, p1: u32, p2: u32 }
@group(0) @binding(0) var<storage, read> descsA: array<u32>;
@group(0) @binding(1) var<storage, read> jobs: array<Job>;
@group(0) @binding(2) var<storage, read_write> outBuf: array<u32>;
@group(0) @binding(3) var<storage, read> descsB: array<u32>;

var<workgroup> tileB: array<u32, 2048>; // 64 descriptors x 32 u32
${packed ? 'var<workgroup> normB: array<u32, 64>;' : ''}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_id) li: vec3<u32>) {
  let job = jobs[wg.y];
  let a = wg.x * 64u + li.x;
  var best = 0xFFFFFFFFu;
  var second = 0xFFFFFFFFu;
  var bestIdx = 0xFFFFFFFFu;
  var da: array<u32, 32>;
  ${packed ? 'var normA = 0u;' : ''}
  if (a < job.nA) {
    for (var k = 0u; k < 32u; k = k + 1u) { da[k] = descsA[job.offA + a * 32u + k]; ${packed ? 'normA += dot4U8Packed(da[k], da[k]);' : ''} }
  }
  let nTiles = (job.nB + 63u) / 64u;
  for (var t = 0u; t < nTiles; t = t + 1u) {
    let bBase = t * 64u;
    let bLoad = bBase + li.x;
    ${packed ? 'var nb = 0u;' : ''}
    for (var k = 0u; k < 32u; k = k + 1u) {
      let v = select(0u, descsB[job.offB + bLoad * 32u + k], bLoad < job.nB);
      tileB[li.x * 32u + k] = v;
      ${packed ? 'nb += dot4U8Packed(v, v);' : ''}
    }
    ${packed ? 'normB[li.x] = nb;' : ''}
    workgroupBarrier();
    if (a < job.nA) {
      let tEnd = min(64u, job.nB - bBase);
      for (var bi = 0u; bi < tEnd; bi = bi + 1u) {
        var s = 0u;
${packed ? `        for (var k = 0u; k < 32u; k = k + 1u) { s += dot4U8Packed(da[k], tileB[bi * 32u + k]); }
        s = normA + normB[bi] - 2u * s;` : `        for (var k = 0u; k < 32u; k = k + 1u) {
          let x = da[k];
          let y = tileB[bi * 32u + k];
          let d0 = i32(x & 0xFFu) - i32(y & 0xFFu);
          let d1 = i32((x >> 8u) & 0xFFu) - i32((y >> 8u) & 0xFFu);
          let d2 = i32((x >> 16u) & 0xFFu) - i32((y >> 16u) & 0xFFu);
          let d3 = i32(x >> 24u) - i32(y >> 24u);
          s = s + u32(d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3);
        }`}
        if (s < best) { second = best; best = s; bestIdx = bBase + bi; }
        else if (s < second) { second = s; }
      }
    }
    workgroupBarrier();
  }
  if (a < job.nA) {
    outBuf[job.outOff + a * 3u] = bestIdx;
    outBuf[job.outOff + a * 3u + 1u] = best;
    outBuf[job.outOff + a * 3u + 2u] = second;
  }
}
`;

// pipeline cache per injected device (a host page owns ONE device shared by
// the matcher and the trainer; a second device would double descriptor VRAM)
const pipelines = new WeakMap();

function getPipeline(device) {
  let p = pipelines.get(device);
  if (!p) {
    const module = device.createShaderModule({ code: wgsl(!!navigator.gpu.wgslLanguageFeatures?.has('packed_4x8_integer_dot_product')) });
    p = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    pipelines.set(device, p);
  }
  return p;
}

// One submit is kept near this long, so that a slow chip answers in time (Windows resets the
// graphics card after about two seconds of one job: 113 photos hung an integrated AMD) and a
// fast one is not held up by the round trips. The first one is small on purpose.
const SUBMIT_MS = 150, FIRST_WORK = 1e8, MAX_WORDS = 24_000_000;   // work: descriptor distances; words: 96 MB of answers
const BLOCK_BYTES = 512 * 1024 * 1024;                             // descriptors on the GPU at once: two of these at most

/** Match all pairs on GPU. feats: array of { n, desc: Uint8Array(n*128) }.
 *  pairs: [[i, j], ...]. Returns Array (parallel to pairs) of flat match
 *  arrays [ia0, ib0, ia1, ib1, ...] (Uint16Array).
 *  extDevice: a caller-owned GPUDevice (recommended — share it with the
 *  trainer); when omitted a temporary device is created and destroyed. */
export async function gpuMatchAll(feats, pairs, ratio = 0.8, log = () => {}, extDevice = null, onProgress = null) {
  const t0 = performance.now();
  let device = extDevice, ownDevice = false;
  if (!device) {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('no WebGPU adapter');
    // the concatenated descriptor buffer outgrows the 128MB default binding
    // limit around ~1M features (456 rescued bar faces hit 149MB — every
    // dispatch silently no-oped and the whole solve saw zero matches)
    const want = 1 << 30;
    device = await adapter.requestDevice({
      requiredLimits: {
        maxStorageBufferBindingSize: Math.min(adapter.limits.maxStorageBufferBindingSize, want),
        maxBufferSize: Math.min(adapter.limits.maxBufferSize, want),
      },
    });
    ownDevice = true;
  }
  const pipeline = getPipeline(device), U = GPUBufferUsage;

  // the photographs in blocks that fit one binding; mostly there is one
  const blockBytes = Math.min(BLOCK_BYTES, device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize);
  const blockOf = [], offsets = [], blocks = [];
  feats.forEach((f, i) => {
    const last = blocks[blocks.length - 1];
    if (!last || (last.words + f.n * 32) * 4 > blockBytes) blocks.push({ from: i, words: 0, buf: null });
    const b = blocks[blocks.length - 1];
    blockOf.push(blocks.length - 1); offsets.push(b.words); b.words += f.n * 32; b.to = i + 1;
  });
  const blockBuf = (k) => {
    const b = blocks[k];
    if (!b.buf) {
      const data = new Uint32Array(Math.max(4, b.words));
      for (let i = b.from; i < b.to; i++) data.set(new Uint32Array(feats[i].desc.buffer, feats[i].desc.byteOffset, feats[i].n * 32), offsets[i]);
      b.buf = device.createBuffer({ size: data.byteLength, usage: U.STORAGE | U.COPY_DST });
      device.queue.writeBuffer(b.buf, 0, data);
    }
    return b.buf;
  };
  const groups = new Map();   // the pairs by the two blocks they need
  pairs.forEach(([i, j], p) => {
    const k = blockOf[i] * blocks.length + blockOf[j];
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  });

  const results = new Array(pairs.length), r2 = ratio * ratio;
  let budget = FIRST_WORK, done = 0;
  for (const [key, list] of [...groups].sort((a, b) => a[0] - b[0])) {
    const bi = Math.floor(key / blocks.length), bj = key % blocks.length;
    blocks.forEach((b, k) => { if (b.buf && k !== bi && k !== bj) { b.buf.destroy(); b.buf = null; } });
    for (let at = 0; at < list.length;) {
      let end = at, words = 0, work = 0, maxN = 0;
      while (end < list.length) {
        const [i, j] = pairs[list[end]], w = (feats[i].n + feats[j].n) * 3;
        if (end > at && (words + w > MAX_WORDS || work > budget)) break;
        words += w; work += 2 * feats[i].n * feats[j].n; maxN = Math.max(maxN, feats[i].n, feats[j].n); end++;
      }
      // the i side against j, then the j side against i
      const count = end - at, there = new Uint32Array(count * 8), back = new Uint32Array(count * 8), outAt = new Uint32Array(count * 2);
      for (let k = 0, out = 0; k < count; k++) {
        const [i, j] = pairs[list[at + k]];
        there.set([offsets[i], feats[i].n, offsets[j], feats[j].n, outAt[2 * k] = out], k * 8); out += feats[i].n * 3;
        back.set([offsets[j], feats[j].n, offsets[i], feats[i].n, outAt[2 * k + 1] = out], k * 8); out += feats[j].n * 3;
      }
      const size = Math.max(16, words * 4), outBuf = device.createBuffer({ size, usage: U.STORAGE | U.COPY_SRC });
      const readBuf = device.createBuffer({ size, usage: U.MAP_READ | U.COPY_DST }), jobBufs = [];
      const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
      pass.setPipeline(pipeline);
      for (const [jobs, a, b] of [[there, bi, bj], [back, bj, bi]]) {
        const jobBuf = device.createBuffer({ size: jobs.byteLength, usage: U.STORAGE | U.COPY_DST });
        device.queue.writeBuffer(jobBuf, 0, jobs); jobBufs.push(jobBuf);
        pass.setBindGroup(0, device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [blockBuf(a), jobBuf, outBuf, blockBuf(b)].map((buffer, binding) => ({ binding, resource: { buffer } })),
        }));
        pass.dispatchWorkgroups(Math.ceil(maxN / 64), count);
      }
      pass.end();
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, size);
      const t = performance.now();
      device.queue.submit([enc.finish()]);
      await readBuf.mapAsync(GPUMapMode.READ);
      budget = Math.max(FIRST_WORK / 10, Math.min(4 * budget, work * SUBMIT_MS / Math.max(1, performance.now() - t)));

      // CPU: ratio + cross-check per pair
      const data = new Uint32Array(readBuf.getMappedRange());
      for (let k = 0; k < count; k++) {
        const nA = feats[pairs[list[at + k]][0]].n, offA = outAt[2 * k], offB = outAt[2 * k + 1], m = [];
        for (let a = 0; a < nA; a++) {
          const b = data[offA + a * 3], d1 = data[offA + a * 3 + 1], d2 = data[offA + a * 3 + 2];
          if (b === 0xFFFFFFFF || d1 >= r2 * d2) continue;
          if (data[offB + b * 3] === a && data[offB + b * 3 + 1] < r2 * data[offB + b * 3 + 2]) m.push(a, b);
        }
        results[list[at + k]] = Uint16Array.from(m);
      }
      readBuf.unmap();
      for (const b of [outBuf, readBuf, ...jobBufs]) b.destroy();
      at = end; done += count;
      // the UI otherwise sits on the previous beat for the whole matcher (a
      // 250-photo set is 18 k pairs; minutes on a phone GPU)
      if (onProgress) { try { onProgress(done, pairs.length); } catch {} }
    }
  }
  for (const b of blocks) if (b.buf) b.buf.destroy();
  if (ownDevice) device.destroy();
  log(`  GPU matching: ${pairs.length} pairs in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  return results;
}

const FEW = 256;   // landmarks a photograph is recognised by

/** How many of their few largest landmarks two photographs share, for every pair: enough to say
 *  which are worth comparing in full, at a hundredth of the price. */
export async function gpuGlance(feats, pairs, log, device, onProgress) {
  const few = feats.map((f) => {
    const n = Math.min(FEW, f.n), top = Array.from({ length: f.n }, (_, k) => k).sort((a, b) => f.scale[b] - f.scale[a]).slice(0, n);
    const desc = new Uint8Array(n * 128);
    top.forEach((k, i) => desc.set(f.desc.subarray(k * 128, k * 128 + 128), i * 128));
    return { n, desc };
  });
  return (await gpuMatchAll(few, pairs, 0.8, log, device, onProgress)).map((m) => m.length / 2);
}

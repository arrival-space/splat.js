// Replay a recorded walk through the live tracker (src/live/tracker.js) and
// grade it — node, no browser. ffmpeg decodes the video to the tracker's
// grayscale frame; the tracker sees the frames in order, as it would live.
//
//   node tests/live/replay.mjs <video> [--gt <dir>] [--edge 480] [--f 0.8]
//                              [--max <frames>] [--out <poses.json>] [--stride 1]
//
// --gt <dir>   a set extracted from this video with COLMAP poses beside it
//              (gt_images.txt + selected_metadata.json, as data/camping): the
//              tracker's camera centres at those frames' times are similarity-
//              aligned to COLMAP's and the error is reported as a share of the
//              path length (ATE), per map segment.
// --f          focal as a fraction of the long edge (unknown for a phone
//              video; 0.8 is the tracker's default)
// --stride n   feed every n-th frame (a slower pump)
// --skip p     one frame in p is followed by 1 to 3 lost ones, as when the phone is busy
// --delay a,b  the adjustments' results reach the tracker a frames (local) and b
//              frames (focal) after they were asked for, as from another thread
// --blind a-b  the camera sees nothing between these seconds (repeatable)
// --opt k=v    a tracker option (repeatable), e.g. --opt baWindow=12

import { spawn, spawnSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { LiveTracker, TRACKING, LOST } from '../../src/live/tracker.js';
import { jacobiEigen, makeRng } from '../../src/sfm/geometry.js';
import { bundleAdjust } from '../../src/sfm/ba.js';

const argv = process.argv.slice(2);
const video = argv[0];
const arg = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
if (!video) { console.error('usage: node tests/live/replay.mjs <video> [--gt dir] [--edge 480] [--f 0.8]'); process.exit(2); }
const EDGE = +arg('edge', 480), FREL = +arg('f', 0.8), MAX = +arg('max', 1e9), STRIDE = +arg('stride', 1);
const SKIP = +arg('skip', 0), dice = makeRng(7);
let skipping = 0, skippedN = 0;
const gtDir = arg('gt', null), outPath = arg('out', null);

// ---- the video's shape ----
const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
  'stream=width,height,r_frame_rate:stream_side_data=rotation', '-of', 'json', video], { encoding: 'utf8' });
const st = JSON.parse(probe.stdout).streams[0];
const rot = Math.abs(((st.side_data_list || []).find((d) => d.rotation != null) || {}).rotation || 0);
const [vw, vh] = rot === 90 || rot === 270 ? [st.height, st.width] : [st.width, st.height];   // ffmpeg applies the rotation
const [fn, fd] = st.r_frame_rate.split('/').map(Number);
const fps = fn / (fd || 1);
const sc = EDGE / Math.max(vw, vh);
const W = Math.round(vw * sc / 2) * 2, H = Math.round(vh * sc / 2) * 2;

// --opt name=value (repeatable): any tracker option, for experiments
const extra = {};
argv.forEach((v, i) => { if (v === '--opt') { const [k, val] = argv[i + 1].split('='); extra[k] = +val; } });
const delay = arg('delay', null) && arg('delay').split(',').map(Number);
const waiting = [];   // { due, give }
if (delay) {
  extra.adjust = async (problem, opts) => {
    const r = await bundleAdjust(problem, opts);
    return new Promise((res) => waiting.push({ due: fed + delay[opts.refineF ? 1 : 0], give: () => res({ cams: problem.cams, points: problem.points, ...r }) }));
  };
}
const tracker = new LiveTracker({ w: W, h: H, f: FREL * Math.max(W, H), ...extra });
const blind = argv.flatMap((v, i) => (v === '--blind' ? [argv[i + 1].split('-').map(Number)] : []));
const finds = [];     // { at, after, ms }: lost the map, had it back
let lostAt = null;
const rows = [];      // per frame: { t, state, segment, C }
const ms = [];
let fed = 0;
const bufs = [new Float32Array(W * H), new Float32Array(W * H)];

const ff = spawn('ffmpeg', ['-v', 'error', '-i', video, '-vf', `scale=${W}:${H}:flags=area`, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'],
  { stdio: ['ignore', 'pipe', 'inherit'] });

let pending = Buffer.alloc(0), index = 0;
const frameBytes = W * H;
for await (const chunk of ff.stdout) {
  pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
  while (pending.length >= frameBytes && fed < MAX) {
    const raw = pending.subarray(0, frameBytes);
    pending = pending.subarray(frameBytes);
    const i = index++;
    if (i % STRIDE) continue;
    if (skipping > 0) { skipping--; skippedN++; continue; }
    if (SKIP && dice() < 1 / SKIP) skipping = 1 + (dice() * 3 | 0);
    const gray = bufs[fed & 1];
    const dark = blind.some(([a, b]) => i / fps >= a && i / fps < b);
    for (let k = 0; k < frameBytes; k++) gray[k] = dark ? 0 : raw[k] / 255;
    if (delay) {
      for (let k = waiting.length - 1; k >= 0; k--) if (waiting[k].due <= fed) waiting.splice(k, 1)[0].give();
      await new Promise(setImmediate);
    }
    const t0 = performance.now();
    const s = await tracker.push(gray, i / fps);
    ms.push(performance.now() - t0);
    const { R, t } = s;
    if (s.state === LOST && lostAt == null) lostAt = i / fps;
    if (s.state !== LOST && lostAt != null) { finds.push(`${lostAt.toFixed(1)}→${(i / fps).toFixed(1)}`); lostAt = null; }
    rows.push({
      t: i / fps, state: s.state, segment: s.segment, tracked: s.tracked, mapped: s.mapped, keyframe: s.keyframe,
      C: [-(R[0] * t[0] + R[3] * t[1] + R[6] * t[2]), -(R[1] * t[0] + R[4] * t[1] + R[7] * t[2]), -(R[2] * t[0] + R[5] * t[1] + R[8] * t[2])],
    });
    fed++;
  }
  if (fed >= MAX) { ff.kill(); break; }
}

// ---- what happened ----
const sorted = [...ms].sort((a, b) => a - b);
const tracking = rows.filter((r) => r.state === TRACKING);
const firstTrack = tracking.length ? tracking[0].t : null;
const segs = new Map();
for (const r of tracking) segs.set(r.segment, (segs.get(r.segment) || 0) + 1);
console.log(`${video}: ${vw}x${vh} @ ${fps.toFixed(2)} fps → ${W}x${H}, ${fed} frames fed (stride ${STRIDE}, ${skippedN} skipped), f ${FREL} x long edge`);
console.log(`tracker: ${sorted[sorted.length >> 1].toFixed(2)} ms/frame median, ${sorted[Math.floor(sorted.length * 0.95)].toFixed(2)} p95, ${sorted[sorted.length - 1].toFixed(1)} max` +
  ` (bundle adjustment ${tracker.stats.baMs.toFixed(0)} ms in total)`);
console.log(`map: first pose at ${firstTrack == null ? '—' : firstTrack.toFixed(2) + ' s'}, tracking ${(100 * tracking.length / rows.length).toFixed(1)} % of frames, ` +
  `${tracker.stats.keyframes} keyframes, ${tracker.stats.lost} lost, ${segs.size} segment(s) [${[...segs.values()].join(', ')} frames], ${tracker.points.filter((p) => !p.bad).length} points in the last map`);

if (finds.length || lostAt != null) console.log(`lost and found (s): ${finds.join(', ')}${lostAt != null ? ` ${lostAt.toFixed(1)}→ never` : ''}`);
if (tracker.focalLog) {
  const long = Math.max(W, H);
  console.log(`focal: ${FREL} → ` + tracker.focalLog.map((e) => `${(e.to / long).toFixed(3)} @${e.keyframes}kf (rms ${e.rms[0].toFixed(2)}→${e.rms[1].toFixed(2)})`).join(' → ') + ' x long edge');
}

// ---- against COLMAP ----
/** similarity (scale, rotation, translation) taking points a onto b, least squares (Horn) */
function align(a, b) {
  const n = a.length;
  const ca = [0, 0, 0], cb = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { ca[k] += a[i][k] / n; cb[k] += b[i][k] / n; }
  const S = new Float64Array(9);
  let va = 0;
  for (let i = 0; i < n; i++) {
    const p = [a[i][0] - ca[0], a[i][1] - ca[1], a[i][2] - ca[2]], q = [b[i][0] - cb[0], b[i][1] - cb[1], b[i][2] - cb[2]];
    va += p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r * 3 + c] += p[r] * q[c];
  }
  const [Sxx, Sxy, Sxz, Syx, Syy, Syz, Szx, Szy, Szz] = S;
  const N = Float64Array.from([
    Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx,
    Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz,
    Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy,
    Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz,
  ]);
  const { vals, vecs } = jacobiEigen(N, 4);
  let best = 0;
  for (let k = 1; k < 4; k++) if (vals[k] > vals[best]) best = k;
  const [w, x, y, z] = [vecs[best], vecs[4 + best], vecs[8 + best], vecs[12 + best]];
  const R = [
    1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
  ];
  let num = 0;
  const rot = (p) => [R[0] * p[0] + R[1] * p[1] + R[2] * p[2], R[3] * p[0] + R[4] * p[1] + R[5] * p[2], R[6] * p[0] + R[7] * p[1] + R[8] * p[2]];
  for (let i = 0; i < n; i++) {
    const p = rot([a[i][0] - ca[0], a[i][1] - ca[1], a[i][2] - ca[2]]);
    num += p[0] * (b[i][0] - cb[0]) + p[1] * (b[i][1] - cb[1]) + p[2] * (b[i][2] - cb[2]);
  }
  const s = num / va;
  return (p) => { const q = rot([p[0] - ca[0], p[1] - ca[1], p[2] - ca[2]]); return [s * q[0] + cb[0], s * q[1] + cb[1], s * q[2] + cb[2]]; };
}

if (gtDir) {
  // COLMAP's camera centres by frame name
  const gt = new Map();
  for (const ln of readFileSync(`${gtDir}/gt_images.txt`, 'utf8').split('\n')) {
    const p = ln.trim().split(/\s+/);
    if (p.length < 10 || ln.startsWith('#')) continue;
    const [qw, qx, qy, qz, tx, ty, tz] = p.slice(1, 8).map(Number);
    if ([qw, qx, qy, qz, tx, ty, tz].some(Number.isNaN)) continue;
    const R = [
      1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qw * qz), 2 * (qx * qz + qw * qy),
      2 * (qx * qy + qw * qz), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qw * qx),
      2 * (qx * qz - qw * qy), 2 * (qy * qz + qw * qx), 1 - 2 * (qx * qx + qy * qy),
    ];
    gt.set(p[9], [-(R[0] * tx + R[3] * ty + R[6] * tz), -(R[1] * tx + R[4] * ty + R[7] * tz), -(R[2] * tx + R[5] * ty + R[8] * tz)]);
  }
  // when each of those frames was filmed: the set's extraction took one frame every 0.1 s
  const meta = JSON.parse(readFileSync(`${gtDir}/selected_metadata.json`, 'utf8'));
  const pairs = [];   // { name, gt, row }
  for (const it of meta.selected_items) {
    const g = gt.get(it.output_filename);
    if (!g) continue;
    const t = it.original_index / 10;
    let row = null, bd = 1e9;
    for (const r of rows) { const d = Math.abs(r.t - t); if (d < bd) { bd = d; row = r; } }
    if (row && bd <= STRIDE / fps) pairs.push({ name: it.output_filename, gt: g, row });
  }
  let path = 0;
  const all = meta.selected_items.map((it) => gt.get(it.output_filename)).filter(Boolean);
  for (let i = 1; i < all.length; i++) path += Math.hypot(all[i][0] - all[i - 1][0], all[i][1] - all[i - 1][1], all[i][2] - all[i - 1][2]);
  const covered = pairs.filter((p) => p.row.state === TRACKING);
  console.log(`COLMAP: ${gt.size} cameras, path length ${path.toFixed(2)}; the tracker had a pose at ${covered.length} of ${pairs.length} of them`);
  for (const seg of [...new Set(covered.map((p) => p.row.segment))]) {
    const ps = covered.filter((p) => p.row.segment === seg);
    if (ps.length < 4) { console.log(`  segment ${seg}: ${ps.length} cameras — too few to align`); continue; }
    const T = align(ps.map((p) => p.row.C), ps.map((p) => p.gt));
    const errs = ps.map((p) => { const q = T(p.row.C); return Math.hypot(q[0] - p.gt[0], q[1] - p.gt[1], q[2] - p.gt[2]); });
    const rmse = Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length);
    let segPath = 0;
    for (let i = 1; i < ps.length; i++) segPath += Math.hypot(ps[i].gt[0] - ps[i - 1].gt[0], ps[i].gt[1] - ps[i - 1].gt[1], ps[i].gt[2] - ps[i - 1].gt[2]);
    console.log(`  segment ${seg}: ${ps.length} cameras over ${(100 * segPath / path).toFixed(0)} % of the path — ATE ${(100 * rmse / segPath).toFixed(2)} % of its length ` +
      `(rmse ${rmse.toFixed(3)}, max ${Math.max(...errs).toFixed(3)})`);
  }
}

if (outPath) writeFileSync(outPath, JSON.stringify({ video, W, H, fps, f: tracker.f, rows }));

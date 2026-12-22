// rec.js — the capture recorder (rec.html): Phase 0 of the live capture plan
// (docs/plan-live-capture-2026-12-03.md).
//
// One page that (1) records a walk — the camera video through MediaRecorder,
// the motion sensors and a per-frame log beside it, all on the
// performance.now() clock — and (2) measures on this device what the live
// tracker's parts cost while the camera runs: the frame pump (video → 480 px
// RGBA), the per-frame tracker work (app/js/rec_worker.js), the sensor rate,
// and a keyframe's work (full-frame JPEG, SIFT at 640 and 960 px).
//
// The recording and its log are the replay fixtures the tracker is developed
// against; the numbers decide whether the first-person view is affordable.

import { lockExposure } from './camera.js';
import { handleOAuthCallback, hasToken, getToken, uploadFile, forgetRevokedToken } from './arrival.js';

const PUMP_EDGE = 480;        // the tracker's frame, long edge
const KEY_BENCH_COUNT = 4;    // keyframe benches per session, a few seconds apart
const $ = (id) => document.getElementById(id);

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; };
const p95 = (a) => { if (!a.length) return 0; const s = [...a].sort((p, q) => p - q); return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]; };
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
/** the last `cap` values of a measurement, for the HUD and the summary */
class Ring {
  constructor(cap = 600) { this.a = []; this.cap = cap; }
  push(v) { this.a.push(v); if (this.a.length > this.cap) this.a.shift(); }
  get med() { return median(this.a); }
  get p95() { return p95(this.a); }
}

const S = {
  stream: null, track: null, lock: '',
  frameWorker: null, keyWorker: null,
  frameBusy: false, keyBusy: false,
  frameId: 0, sentAt: new Map(),
  recording: false, rec: null, chunks: [], mime: '',
  recStartCall: 0, recStartEvent: 0, recStopCall: 0,
  log: null,                       // the arrays of the running recording
  stats: {
    frameGap: new Ring(), pump: new Ring(), gray: new Ring(), pyr: new Ring(), track: new Ring(),
    detect: new Ring(), roundTrip: new Ring(), tracked: new Ring(), motionGap: new Ring(),
    dropped: 0, frames: 0,
  },
  keyBench: [],
  motionPermission: 'n/a',
  result: null,                    // { video: File, log: File, summary }
};

function pickMime() {
  const cands = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  for (const m of cands) if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
  return '';
}

const newLog = () => ({
  // one row per presented camera frame
  frames: { t: [], mediaTime: [], captureTime: [], presented: [], pumpMs: [], sent: [], trackMs: [], tracked: [], flowX: [], flowY: [] },
  // one row per devicemotion event: rotation rate in deg/s, accelerations in m/s^2
  motion: { t: [], now: [], ra: [], rb: [], rg: [], gx: [], gy: [], gz: [], ax: [], ay: [], az: [], interval: 0 },
  orientation: { t: [], alpha: [], beta: [], gamma: [] },
  screenAngle: [],   // [t, angle] whenever the screen orientation changes
});

// ---- sensors ----

function onMotion(e) {
  const now = performance.now();
  if (S._lastMotion) S.stats.motionGap.push(now - S._lastMotion);
  S._lastMotion = now;
  if (!S.recording) return;
  const m = S.log.motion, rr = e.rotationRate || {}, g = e.accelerationIncludingGravity || {}, a = e.acceleration || {};
  m.t.push(e.timeStamp); m.now.push(now);
  m.ra.push(rr.alpha); m.rb.push(rr.beta); m.rg.push(rr.gamma);
  m.gx.push(g.x); m.gy.push(g.y); m.gz.push(g.z);
  m.ax.push(a.x); m.ay.push(a.y); m.az.push(a.z);
  m.interval = e.interval;
}

function onOrientation(e) {
  if (!S.recording) return;
  const o = S.log.orientation;
  o.t.push(performance.now()); o.alpha.push(e.alpha); o.beta.push(e.beta); o.gamma.push(e.gamma);
}

const screenAngle = () => (screen.orientation ? screen.orientation.angle : (window.orientation || 0));

/** iOS hands out motion events only after a permission prompt, and the prompt
 *  only inside a tap. Elsewhere the events simply arrive. */
async function askMotion() {
  const D = window.DeviceMotionEvent;
  if (D && typeof D.requestPermission === 'function') {
    try { S.motionPermission = await D.requestPermission(); } catch (e) { S.motionPermission = `error: ${e.message}`; }
    const O = window.DeviceOrientationEvent;
    if (O && typeof O.requestPermission === 'function') { try { await O.requestPermission(); } catch { /* same prompt */ } }
  } else {
    S.motionPermission = D ? 'not needed' : 'no DeviceMotionEvent';
  }
  addEventListener('devicemotion', onMotion);
  addEventListener('deviceorientation', onOrientation);
}

// ---- the frame pump ----

let pumpCv = null, pumpCtx = null, lastFrameT = 0;

function onVideoFrame(now, md) {
  const view = $('view');
  if (!S.stream) return;
  view.requestVideoFrameCallback(onVideoFrame);
  const t = performance.now();
  if (lastFrameT) S.stats.frameGap.push(t - lastFrameT);
  lastFrameT = t;
  S.stats.frames++;

  const vw = view.videoWidth, vh = view.videoHeight;
  if (!vw || !vh) return;
  const sc = PUMP_EDGE / Math.max(vw, vh);
  const w = Math.round(vw * sc), h = Math.round(vh * sc);
  if (!pumpCv || pumpCv.width !== w || pumpCv.height !== h) {
    pumpCv = document.createElement('canvas');
    pumpCv.width = w; pumpCv.height = h;
    pumpCtx = pumpCv.getContext('2d', { willReadFrequently: true });
  }
  let sent = 0, pumpMs = 0;
  const id = ++S.frameId;
  if (!S.frameBusy) {
    pumpCtx.drawImage(view, 0, 0, w, h);
    const data = pumpCtx.getImageData(0, 0, w, h).data;
    pumpMs = performance.now() - t;
    S.stats.pump.push(pumpMs);
    S.frameBusy = true;
    S.sentAt.set(id, performance.now());
    S.frameWorker.postMessage({ type: 'frame', id, w, h, rgba: data.buffer }, [data.buffer]);
    sent = 1;
  } else {
    S.stats.dropped++;
  }
  if (S.recording) {
    const f = S.log.frames;
    S._row.set(id, f.t.length);
    f.t.push(t); f.mediaTime.push(md.mediaTime); f.captureTime.push(md.captureTime ?? null);
    f.presented.push(md.presentedFrames); f.pumpMs.push(pumpMs); f.sent.push(sent);
    f.trackMs.push(null); f.tracked.push(null); f.flowX.push(null); f.flowY.push(null);
  }
}

function onFrameReply(m) {
  S.frameBusy = false;
  const t0 = S.sentAt.get(m.id);
  S.sentAt.delete(m.id);
  const st = S.stats;
  if (t0) st.roundTrip.push(performance.now() - t0);
  st.gray.push(m.ms[0]); st.pyr.push(m.ms[1]); st.track.push(m.ms[2]);
  if (m.added) st.detect.push(m.ms[3]);   // corners are only looked for when the tracked count has dropped
  st.tracked.push(m.tracked);
  if (S.recording && S._row.has(m.id)) {
    const i = S._row.get(m.id), f = S.log.frames;
    S._row.delete(m.id);
    f.trackMs[i] = m.ms[0] + m.ms[1] + m.ms[2] + m.ms[3];
    f.tracked[i] = m.tracked; f.flowX[i] = m.flow[0]; f.flowY[i] = m.flow[1];
  }
}

// ---- the keyframe bench ----

async function keyBench() {
  if (S.keyBusy || !S.stream || S.keyBench.length >= KEY_BENCH_COUNT) return;
  const view = $('view');
  if (!view.videoWidth) return;
  S.keyBusy = true;
  const t0 = performance.now();
  try {
    const bitmap = await createImageBitmap(view);
    S._keyGrabMs = performance.now() - t0;
    S.keyWorker.postMessage({ type: 'key', id: S.keyBench.length, bitmap }, [bitmap]);
  } catch (e) {
    S.keyBench.push({ error: `grab: ${e.message}` });
    S.keyBusy = false;
  }
}

function onKeyReply(m) {
  S.keyBusy = false;
  S.keyBench.push({ ...m, grabMs: S._keyGrabMs, during: S.recording ? 'recording' : 'preview' });
}

// ---- HUD ----

function summaryNumbers() {
  const st = S.stats, kb = S.keyBench.filter((k) => !k.error && k.sift);
  const sift = (dim) => kb.map((k) => k.sift.find((s) => s.dim === dim)).filter(Boolean);
  return {
    fps: st.frameGap.med ? r2(1000 / st.frameGap.med) : 0,
    frameGapP95: r2(st.frameGap.p95),
    pumpMs: r2(st.pump.med), pumpP95: r2(st.pump.p95),
    grayMs: r2(st.gray.med), pyramidMs: r2(st.pyr.med), trackMs: r2(st.track.med), trackP95: r2(st.track.p95),
    detectMs: r2(st.detect.med),
    workerMs: r2(st.gray.med + st.pyr.med + st.track.med), roundTripMs: r2(st.roundTrip.med), roundTripP95: r2(st.roundTrip.p95),
    tracked: st.tracked.med,
    dropped: st.dropped, frames: st.frames,
    motionHz: st.motionGap.a.length > 5 && st.motionGap.med ? r2(1000 / st.motionGap.med) : 0,
    key: {
      n: kb.length,
      grabMs: r2(median(kb.map((k) => k.grabMs))),
      jpegMs: r2(median(kb.map((k) => k.jpegMs))),
      sift640Ms: r2(median(sift(640).map((s) => s.siftMs))), sift640N: median(sift(640).map((s) => s.n)),
      sift960Ms: r2(median(sift(960).map((s) => s.siftMs))), sift960N: median(sift(960).map((s) => s.n)),
      errors: S.keyBench.filter((k) => k.error).map((k) => k.error),
    },
  };
}

function summaryText(n) {
  const view = $('view');
  const lines = [
    `camera   ${view.videoWidth}x${view.videoHeight} @ ${n.fps} fps (gap p95 ${n.frameGapP95} ms)  ${S.lock}`,
    `pump     ${n.pumpMs} ms (p95 ${n.pumpP95})   dropped ${n.dropped}/${n.frames}`,
    `tracker  ${n.workerMs} ms = gray ${n.grayMs} + pyramid ${n.pyramidMs} + klt ${n.trackMs} (p95 ${n.trackP95})`,
    `         corners ${n.detectMs} ms when topping up · ${n.tracked} tracked · round trip ${n.roundTripMs} ms (p95 ${n.roundTripP95})`,
    n.motionHz ? `motion   ${n.motionHz} Hz` : `motion   no events (permission: ${S.motionPermission})`,
  ];
  if (n.key.n) {
    lines.push(`keyframe grab ${n.key.grabMs} ms · jpeg ${n.key.jpegMs} ms · sift 640: ${n.key.sift640Ms} ms (${n.key.sift640N}) · 960: ${n.key.sift960Ms} ms (${n.key.sift960N})  [${n.key.n}/${KEY_BENCH_COUNT}]`);
  } else {
    lines.push('keyframe measuring …');
  }
  for (const e of n.key.errors) lines.push(`keyframe error: ${e}`);
  return lines.join('\n');
}

function paintHud() {
  if (!S.stream) return;
  $('hud').textContent = summaryText(summaryNumbers());
  if (S.recording) {
    const s = Math.floor((performance.now() - S.recStartCall) / 1000);
    $('time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
}

// ---- camera + recording ----

async function startCamera() {
  // inside the tap: the motion prompt first, the camera prompt after
  await askMotion();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
  });
  S.stream = stream;
  S.track = stream.getVideoTracks()[0];
  const view = $('view');
  view.srcObject = stream;
  await view.play().catch(() => {});
  if (!view.requestVideoFrameCallback) throw new Error('this browser has no requestVideoFrameCallback');

  const mk = () => new Worker(new URL('./rec_worker.js', import.meta.url), { type: 'module' });
  S.frameWorker = mk(); S.keyWorker = mk();
  S.frameWorker.onmessage = (e) => onFrameReply(e.data);
  S.keyWorker.onmessage = (e) => onKeyReply(e.data);
  S.frameWorker.onerror = (e) => { $('hud').textContent = `tracker worker: ${e.message}`; };
  S.keyWorker.onerror = (e) => { S.keyBench.push({ error: `worker: ${e.message}` }); S.keyBusy = false; };

  view.requestVideoFrameCallback(onVideoFrame);
  setInterval(paintHud, 500);
  // auto-exposure settles on the scene, then freezes where the platform allows
  setTimeout(async () => { S.lock = await lockExposure(S.track).catch(() => 'exposure lock failed'); }, 1200);
  // a keyframe's work, a few times, while the pump and the tracker keep running
  setInterval(keyBench, 2500);
  if (navigator.wakeLock) navigator.wakeLock.request('screen').catch(() => {});
  if (screen.orientation) screen.orientation.addEventListener('change', () => { if (S.recording) S.log.screenAngle.push([performance.now(), screenAngle()]); });

  $('start').hidden = true;
  $('bottom').hidden = false;
}

function startRecording() {
  S.mime = pickMime();
  if (!S.mime) throw new Error('MediaRecorder cannot record video here');
  S.log = newLog();
  S._row = new Map();
  S.log.screenAngle.push([performance.now(), screenAngle()]);
  S.chunks = [];
  const rec = new MediaRecorder(S.stream, { mimeType: S.mime, videoBitsPerSecond: 16e6 });
  rec.ondataavailable = (e) => { if (e.data.size) S.chunks.push(e.data); };
  rec.onstart = () => { S.recStartEvent = performance.now(); };
  rec.onstop = finishRecording;
  S.rec = rec;
  S.recording = true;
  S.recStartCall = performance.now();
  rec.start(1000);
  $('rec').dataset.on = '1';
  $('label').disabled = true;
}

function stopRecording() {
  S.recStopCall = performance.now();
  S.recording = false;
  S.rec.stop();
  $('rec').dataset.on = '0';
}

const round = (a) => a.map(r2);

function finishRecording() {
  const view = $('view');
  const type = S.mime.split(';')[0];
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_` +
    `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  const base = `splatrec_${stamp}_${$('label').value}`;
  const video = new File([new Blob(S.chunks, { type })], `${base}.${ext}`, { type });
  S.chunks = [];

  const L = S.log, f = L.frames, m = L.motion, o = L.orientation;
  const numbers = summaryNumbers();
  const settings = S.track.getSettings ? S.track.getSettings() : {};
  const log = {
    format: 'splatrec/1',
    build: $('ver').textContent,
    label: $('label').value,
    createdAt: d.toISOString(),
    userAgent: navigator.userAgent,
    cores: navigator.hardwareConcurrency || null,
    screen: { w: screen.width, h: screen.height, dpr: devicePixelRatio },
    video: { file: video.name, mime: S.mime, bytes: video.size, width: view.videoWidth, height: view.videoHeight, settings },
    exposure: S.lock,
    // every time below is performance.now() milliseconds on this page
    clock: { recStartCall: r2(S.recStartCall), recStartEvent: r2(S.recStartEvent), recStopCall: r2(S.recStopCall), timeOrigin: performance.timeOrigin },
    pump: { longEdge: PUMP_EDGE },
    motionPermission: S.motionPermission,
    bench: numbers,
    keyBench: S.keyBench,
    frames: {
      t: round(f.t), mediaTime: f.mediaTime, captureTime: round(f.captureTime), presented: f.presented,
      pumpMs: round(f.pumpMs), sent: f.sent, trackMs: round(f.trackMs), tracked: f.tracked,
      flowX: round(f.flowX), flowY: round(f.flowY),
    },
    motion: {
      t: round(m.t), now: round(m.now), interval: m.interval,
      rotationRate: { alpha: round(m.ra), beta: round(m.rb), gamma: round(m.rg) },
      accelerationIncludingGravity: { x: round(m.gx), y: round(m.gy), z: round(m.gz) },
      acceleration: { x: round(m.ax), y: round(m.ay), z: round(m.az) },
    },
    orientation: { t: round(o.t), alpha: round(o.alpha), beta: round(o.beta), gamma: round(o.gamma) },
    screenAngle: L.screenAngle,
  };
  const logFile = new File([JSON.stringify(log)], `${base}.json`, { type: 'application/json' });
  const seconds = (S.recStopCall - S.recStartCall) / 1000;
  S.result = { video, log: logFile, links: null };

  $('done-title').textContent = `Recorded ${seconds.toFixed(0)} s — ${$('label').value}`;
  $('summary').textContent =
    `${video.name}  ${(video.size / 1e6).toFixed(1)} MB\n` +
    `${f.t.length} frames logged, ${m.t.length} motion samples\n\n` + summaryText(numbers);
  $('status').textContent = m.t.length ? '' : 'No motion samples were recorded — the walk is still useful, the sensor log is not.';
  $('links').hidden = true; $('copy').hidden = true;
  $('upload').disabled = false;
  $('done').hidden = false;
  $('label').disabled = false;
}

async function upload(popup) {
  const status = (s) => { $('status').textContent = s; };
  $('upload').disabled = true;
  try {
    const token = await getToken(status, popup);
    if (popup && !popup.closed) popup.close();
    const { video, log } = S.result;
    const a = await uploadFile(log, log.name, { token, contentType: 'application/json', onStatus: status });
    // the upload API takes no video extensions; .bin is its name for plain bytes
    const b = await uploadFile(video, `${video.name}.bin`, {
      token, onStatus: status,
      onProgress: (p) => status(`Uploading ${video.name} … ${p}%`),
    });
    S.result.links = `${b.fileUrl}\n${a.fileUrl}`;
    $('links').textContent = S.result.links;
    $('links').hidden = false; $('copy').hidden = false;
    status('Uploaded. Send these two links.');
  } catch (e) {
    forgetRevokedToken(e);
    status(`Upload failed: ${e.message}`);
    $('upload').disabled = false;
  }
}

function saveLocal() {
  for (const file of [S.result.video, S.result.log]) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }
}

function boot() {
  $('go').addEventListener('click', async () => {
    $('go').disabled = true;
    try { await startCamera(); } catch (e) {
      console.error(e);
      $('start-err').textContent = `Camera unavailable: ${e.message}`;
      $('go').disabled = false;
    }
  });
  $('rec').addEventListener('click', () => {
    try { if (S.recording) stopRecording(); else startRecording(); } catch (e) { $('hud').textContent = e.message; }
  });
  $('upload').addEventListener('click', () => {
    // the sign-in window opens INSIDE the click or the browser blocks it
    const popup = hasToken() ? null : window.open('', 'arrival-oauth', 'width=480,height=720');
    upload(popup);
  });
  $('save').addEventListener('click', saveLocal);
  $('copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(S.result.links); $('status').textContent = 'Links copied.'; } catch { $('status').textContent = 'Select the links above and copy them.'; }
  });
  $('again').addEventListener('click', () => { $('done').hidden = true; $('time').textContent = '0:00'; });
}

if (!handleOAuthCallback()) boot();

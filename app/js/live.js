// live.js — the live scan screen (live.html; docs/plan-live-capture-2026-12-03.md,
// phase 2, first step): the place builds up as points and splats (live_splats.js), seen from the phone,
// while the camera walks. It takes its own photographs. After Done the
// photographs are kept on the device (store.js), a first splat is made from the scan itself
// (preview.js) and flown through along the walk, and the app makes the real one when asked to.
//
// This page reads the camera and draws; live_worker.js does the rest.
import { lockExposure } from './camera.js';
import { PointView, orbit } from './pointview.js';
import { PhotoLay } from './photolay.js';
import { saveCapture, loadLastCapture, saveRun, patchRun, previewId } from './store.js';
import { hasToken, onLogin } from './arrival.js';
import { qrSvg } from './qr.js';
import { Guide } from './tips.js';
import { feelGravity, upNow } from './gravity.js';
import { upright, stood } from '../../src/upright.js';
import { shareButton } from './capture_file.js';
import { fit, startPreview } from './preview.js';
import { flight } from './flight.js';
import { LiveSplats } from './live_splats.js';
import { camCentre } from './viewport.js';
import { readHandoff, leaveHandoff } from './handoff.js';
import { phoneSide } from './relay.js';
import { log, onLeave } from './stats.js';
import { lookForServer, queue, sendScan, follow, forget, jobOf, canSend, sayJob } from './server.js';

const EDGE = 480;                 // the tracker's frame, long edge
const ENOUGH = 12;                // photographs for a splat, at least (as for a video in app.js)
const EMBED = new URLSearchParams(location.search).has('embed');   // the scan is for a Space of the app's (handoff.js)
const APP = new URLSearchParams(location.search).has('app');       // the QR code was the app's: the photographs go into it
const $ = (id) => document.getElementById(id);
const view = $('view');

const ms = { frame: [], pump: [], track: [], late: [], adjust: [], focal: [], dense: [], find: [], grab: [], jpeg: [], cover: [], there: [], back: [], seen: [] };
const at = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))] : 0);
const middle = (a) => at(a, 0.5);
const pair = (a) => `${at(a, 0.5).toFixed(0)}/${at(a, 0.95).toFixed(0)}`;

const splats = !new URLSearchParams(location.search).has('points') && navigator.gpu && new LiveSplats($('grown'));   // trained along the way; ?points: without, to compare
let cloud, lay, workers, stream, frame = null;      // frame: { w, h, f }
let wider = null, wide = false;   // the camera with the ultra-wide lens, if there is one: { id, zoom } · it is on
let tick = 0;                     // the next camera frame's callback
let walked = null;                // the keyframes as the tracker has them: after Done the scan is turned upright
let pump = null, busy = false, waiting = false, id = 0, last = 0, sent = new Map();
let state = 'init', segment = 0, pose = null, everTracked = false, lost = 0, found = 0, keyframes = 0;
let lostAt = 0, pausedAt = -Infinity;   // when the place was lost, while it is · when the screen last said so
const BLINK = 600;                // ms: lost for less than that is not worth a word
const gaps = [];                  // seconds from each loss to being found again
let views = [], nearest = null;   // the last keyframes' pictures [{ at, cv }] · how far the best search got while lost
let turned = false, size = '';    // the phone is held the other way than at the start · the camera's picture
const encoding = { n: 0, since: 0, ms: 0, skipped: 0 };   // photographs being encoded, how long, frames skipped meanwhile
let want = false, best = null, bestUp = null;   // the shutter wants the full picture · the best one so far (ImageBitmap) · where up was in it
const grabs = new Map();          // frame id -> its full picture, on its way
let photos = [], share = 0, left = 0;   // [{ id, segment, at, soft, blob }] · how much is covered from everywhere walked · how much in view is not from here
const guide = new Guide();        // what to do next
const skipped = { init: 0, tracking: 0, lost: 0 };
let cameraOn = false, begun = false, done = false;   // begun: Start was pressed, until then the first view is lined up
let begunAt = 0;
let making = false;               // the first splat is being made
let rested = false, going = false;   // after Done the tracker is ready to go on · it went on, and looks for the place
const wait = { from: 0, share: 0, all: 0, seen: 0 };  // for the preview: since when · how far it is from something to see, 0..1 · seconds until it is finished, 0: not known · when there was something to see, later by every rest since
let path = null, flown = 0;       // the camera on the walk's own path (flight.js) · when it last moved, 0: it stands
let review = null;                // turned by hand: { R, pivot, up, yaw, pitch, dist }
let touched = 0;                  // when that last moved the view
let preview = null;               // the first splat (preview.js), while it is up
let computer = null, kept = null;  // sends to the computer whose QR code was read (relay.js) · the photographs as stored
let settled = null;               // resolves the wait in finish()
let created = 0;                  // when this scan was first kept, its name in the store
let job = null, sending = '', full = false;   // on the server (server.js): what it does with this scan · how far the photographs are · it is back, in the store
let resting = false;              // the preview is not trained on just now
let packed = null, packing = null, link = null;   // the preview as a file: { sog, … } · one is on its way · its link { link, spaceId, of: that file, guest: not in an account }
let stored = null;                // the file that is in the store, with the scan
let linking = false;              // it is on its way to its link

const SAY = {
  ready: 'Line up the first view',
  start: 'Move slowly sideways',
  found: 'Found it, go on',
  turned: 'Turn the phone back the way it was',
  again: 'Starting over. Move slowly sideways',
};

// ---- frames in ----

function onVideoFrame() {
  tick = view.requestVideoFrameCallback(onVideoFrame);
  const t = performance.now();
  if (last) ms.frame.push(t - last);
  last = t;
  if (!begun) return;
  const vw = view.videoWidth, vh = view.videoHeight;
  if (!vw) return;
  if (frame && (vw > vh) !== (frame.w > frame.h)) { if (!turned) { turned = true; look(); } return; }
  if (turned) { turned = false; look(); }
  // frames come 17 to 50 ms apart: one that comes early waits for the last to be done
  if (busy) {
    if (waiting) { skipped[state]++; if (encoding.n) encoding.skipped++; }
    waiting = true;
    return;
  }
  take();
}

/** the picture the camera shows now, to the tracker */
function take() {
  const t = performance.now(), vw = view.videoWidth, vh = view.videoHeight;
  waiting = false;
  if (!frame) {
    const s = EDGE / Math.max(vw, vh), w = Math.round(vw * s), h = Math.round(vh * s);
    size = `${vw}x${vh}`;
    startWorkers(w, h);
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    pump = cv.getContext('2d', { willReadFrequently: true });
    $('last').width = w; $('last').height = h;
  }
  const { w, h } = frame;
  pump.drawImage(view, 0, 0, w, h);
  const rgba = pump.getImageData(0, 0, w, h).data.buffer;
  ms.pump.push(performance.now() - t);
  busy = true;
  sent.set(++id, { t, up: upNow() });
  if (want) grab(id);
  workers.track.postMessage({ type: 'frame', id, time: t / 1000, rgba, held: want }, [rgba]);
}

// ---- photographs: live_worker.js says which frames (src/live/shutter.js) ----

function grab(id) {
  const t = performance.now();
  grabs.set(id, createImageBitmap(view).then((b) => { ms.grab.push(performance.now() - t); return b; }, (e) => { console.error('grab', e); return null; }));
}

async function shot(id, s, up) {
  want = !!s && s.want;
  const picture = grabs.get(id);
  grabs.delete(id);
  if (!s && best) { best.then((b) => b && b.close()); best = null; }
  if (picture && !(s && s.keep)) picture.then((b) => b && b.close());
  if (!s) return;
  if (s.keep) { if (best) best.then((b) => b && b.close()); best = picture; bestUp = up; }
  if (!s.close) return;
  const photo = { id, segment, at: s.at, up: bestUp, soft: !!s.soft, blob: null }, taken = best;
  best = null;
  photos.push(photo);
  const bitmap = await taken;
  if (!bitmap) return;
  if (!encoding.n++) encoding.since = performance.now();
  workers.photo.postMessage({ id, bitmap }, [bitmap]);
}

// ---- the picture to come back to when the place is lost ----

/** the pump still holds this keyframe */
function keepView() {
  const cv = views.length < 10 ? document.createElement('canvas') : views.shift().cv;
  cv.width = frame.w; cv.height = frame.h;
  cv.getContext('2d').drawImage(pump.canvas, 0, 0);
  views.push({ at: performance.now(), cv });
}

/** the last one from before it went wrong: a hand coming over the lens is in the newest */
function showView() {
  const v = views.filter((q) => q.at < performance.now() - 600).pop() || views[0];
  if (v) $('last').getContext('2d').drawImage(v.cv, 0, 0);
}

/** the camera's picture to line up: at first, and again after Start over, which gives up
 *  the scan whatever state it is in, so it waits for neither a frame nor a worker */
function lineUp() {
  if (workers) for (const k of Object.values(workers)) k.terminate();
  dropPictures();
  sent.clear(); cloud.clear(); lay.clear(); if (splats) splats.empty();
  begun = busy = turned = everTracked = cameraOn = going = false;
  state = 'init'; pose = nearest = kept = link = stored = null; created = 0; full = false;
  segment = lost = found = keyframes = share = left = encoding.n = gaps.length = 0;
  photos = []; views = [];
  guide.clear();
  drawCorners(null);
  look();
  if (!splats) return;
  $('begin').disabled = true;
  splats.prepare(view.videoWidth, view.videoHeight).finally(() => { $('begin').disabled = false; });
}

function dropPictures() {
  for (const picture of [best, ...grabs.values()]) if (picture) picture.then((b) => b && b.close());
  grabs.clear();
  best = null;
  want = waiting = false;
}

function begin() {
  frame = null;   // the next one starts the workers, whichever way the phone is held now
  begun = true;
  begunAt = performance.now();
  log('scan_start', { wide: !!wide });
  lockExposure(stream.getVideoTracks()[0]).catch(() => {});
  stayAwake();
  look();
}

/** Safari allows it right after a tap; it ends whenever the page is hidden */
function stayAwake() {
  if (navigator.wakeLock) navigator.wakeLock.request('screen').catch(() => {});
}
document.addEventListener('visibilitychange', () => { if (begun && !document.hidden) stayAwake(); });

function startWorkers(w, h) {
  frame = { w, h, f: (wide ? 0.8 * wider.zoom : 0.8) * EDGE };
  const mk = (role, extra, transfer) => {
    const k = new Worker(new URL('./live_worker.js', import.meta.url), { type: 'module' });
    k.onmessage = (e) => on[e.data.type](e.data);
    k.onerror = (e) => { $('say').textContent = `${role}: ${e.message || 'worker failed'}`; };
    k.postMessage({ type: 'start', role, w, h, ...extra }, transfer);
    return k;
  };
  const a = new MessageChannel(), d = new MessageChannel();
  workers = {
    adjust: mk('adjust', { port: a.port2 }, [a.port2]),
    dense: mk('dense', { port: d.port2 }, [d.port2]),
    photo: mk('photo'),
    track: mk('track', { f: frame.f, adjust: a.port1, dense: d.port1 }, [a.port1, d.port1]),
  };
}

const on = {
  frame(m) {
    busy = false;
    (m.state === 'lost' ? ms.find : ms.track).push(m.ms);
    const now = performance.now(), { t: posted, up } = sent.get(m.id);
    ms.late.push(now - posted);
    ms.there.push(m.began - performance.timeOrigin - posted - at(ms.pump, 0.5));
    ms.back.push(performance.timeOrigin + now - m.ended);
    sent.delete(m.id);
    if (done) return;
    if (m.segment !== segment) { segment = m.segment; cloud.clear(); lay.clear(); if (splats) splats.empty(); photos = []; views = []; share = left = 0; guide.clear(); }
    if (m.lost > lost) { lostAt = now; nearest = null; showView(); }   // it can be found again within the same frame
    if (m.searched && (!nearest || m.searched.agreed - nearest.agreed || m.searched.matched - nearest.matched) > 0) nearest = m.searched;
    if (m.found > found) { gaps.push((now - lostAt) / 1000); if (going) lockExposure(stream.getVideoTracks()[0]).catch(() => {}); going = false; }
    state = m.state; lost = m.lost; found = m.found; keyframes = m.keyframes;
    if (m.key) keepView();
    frame.f = m.f;
    if (state === 'tracking') { pose = { R: m.R, t: m.t }; everTracked = true; guide.move(now, pose, up); } else pose = null;
    if (m.poses) { cloud.poses = m.poses; if (splats && splats.trainer) splats.place(m.poses, frame); }
    shot(m.id, m.shot, up);
    drawCorners(m.corners);
    look();
    if (waiting && !turned) take();
  },
  photo(m) {
    ms.jpeg.push(m.ms);
    if (!--encoding.n) encoding.ms += performance.now() - encoding.since;
    const p = photos.find((q) => q.id === m.id);
    if (p) p.blob = m.blob;
  },
  seen(m) {
    ms.seen.push(m.ms);
    const p = photos.find((q) => q.id === m.id);
    if (p) { p.seen = m.seen; if (splats && !p.soft && !done) splats.photo(p); }
  },
  cover(m) { ms.cover.push(m.ms); if (m.segment === segment) { share = m.share; left = m.left; guide.depth(m.deep); look(); } },
  settled(m) { rested = true; settled(m); },
  points(m) { ms.dense.push(m.ms); if (m.segment === segment) { cloud.add(m, performance.now()); if (splats && !done) splats.points(m, cloud.poses); } },
  adjust(m) { (m.focal ? ms.focal : ms.adjust).push(m.ms); },
};

// ---- the screen ----

/** which of the two pictures is up: the camera until there is a map, the cloud after */
function look() {
  job = jobOf(created);
  const tracking = state === 'tracking';
  view.style.opacity = done ? 0 : (!tracking || cameraOn) ? 1 : 0.12;
  $('cloud').style.opacity = done ? (preview ? 0 : making ? 0.35 : 1) : cameraOn || !begun ? 0 : 1;
  $('first').hidden = !preview;
  $('numbers').hidden = !$('first').hidden;
  $('photos').hidden = !done || !photos.length || making;
  $('making').hidden = !making;
  $('making').classList.toggle('up', !!preview);   // there is something to see: out of its way
  $('begin').hidden = begun;
  $('stop').disabled = !enough();
  $('lens').hidden = begun || !wider;
  $('lens').textContent = wide ? 'Normal lens' : 'Wide lens';
  const now = performance.now(), paused = begun && !done && !turned && state === 'lost' && (going || now - lostAt > BLINK);
  if (paused) pausedAt = now;
  sayPaused(paused);
  $('camera').hidden = !begun || done || paused;
  $('stop').hidden = !begun || done;
  $('fly').hidden = !done || making || !path;
  $('fly').textContent = flown ? 'Pause' : 'Fly';
  $('fly').classList.toggle('on', !!flown);
  $('more').hidden = !done || making || !rested || !cloud.count;
  $('share').hidden = !done || making || !saved() || EMBED || APP;
  const first = computer ? 'topc' : full ? 'splat' : preview && !$('share').hidden ? 'share' : 'splat';   // what to press next
  $('splat').textContent = full ? 'Open full quality' : 'Train full quality';
  $('share').classList.toggle('btn-accent', first === 'share');
  $('topc').hidden = !done || !saved() || first !== 'topc';
  $('splat').hidden = !done || making || !saved() || first !== 'splat';
  $('after').hidden = EMBED ? $('splat').hidden : $('more').hidden;
  $('after').textContent = EMBED ? 'A few minutes, then it is in your Space.' : 'You can scan more until you leave.';
  if ($('ask').open) ask();
  $('full').hidden = !saved() || APP || first === 'splat';
  $('server').hidden = !saved() || APP || EMBED || full || !!sending || !canSend(created);
  $('server-queue').textContent = queue() ? `. Scans before yours: ${queue()}` : '';
  $('improve').hidden = !done || making || full || ($('full').hidden && $('server').hidden);
  sayPhotos();
  $('camera').textContent = cameraOn ? 'Splats' : 'Camera';
  $('camera').classList.toggle('points', cameraOn);
  $('again').hidden = !paused;
  $('say').textContent = done ? (making ? '' : name())
    : paused ? '' : begun && !turned && state === 'tracking' ? now - pausedAt < 1500 ? SAY.found : guide.say(now, { photos, enough: ENOUGH, left: cameraOn ? 0 : left, poses: cloud.poses })
    : state === 'lost' && !turned ? '' : SAY[!begun ? 'ready' : turned ? 'turned' : everTracked ? 'again' : 'start'];
}

/** The place is lost and nothing is scanned: large, with the view to go back to beside the camera's */
function sayPaused(on) {
  if (on === !$('paused').hidden) return;
  document.body.classList.toggle('lost', on);
  $('paused').hidden = $('last').hidden = !on;
  if (!on) return;
  document.body.style.setProperty('--tall', frame.h / frame.w);
  const [b, p] = $('paused').children;
  b.textContent = going ? 'Go back to your scan' : 'Scan paused';
  p.textContent = going ? 'Point at a place you scanned before.' : 'It lost track of where you are. Turn back until both pictures match.';
}

/** the line under the title */
function sayPhotos() {
  const there = full ? 'full quality is here' : sending ? `sending ${sending}` : job && job.state !== 'failed' && sayJob(job);
  $('photos').textContent = `${photos.length} photos${there ? ` · ${there}` : saved() ? ' · saved' : ''}`;
}

const enough = () => photos.length >= ENOUGH && !!cloud && cloud.count > 0;

/** all the photographs are in the store */
const saved = () => !!kept && kept.length >= photos.filter((p) => p.blob).length;

const name = () => $('sh-title').value.trim() || `Scan, ${new Date(created || Date.now()).toLocaleDateString([], { day: 'numeric', month: 'long' })}`;

function drawCorners(corners) {
  const cv = $('corners'), c = cv.getContext('2d');
  c.clearRect(0, 0, cv.width, cv.height);
  if (!corners) return;
  const s = Math.max(cv.width / frame.w, cv.height / frame.h);
  c.fillStyle = '#2fd4c1';
  for (const [x, y] of corners) {
    c.beginPath();
    c.arc(cv.width / 2 + (x - frame.w / 2) * s, cv.height / 2 + (y - frame.h / 2) * s, 2 * devicePixelRatio, 0, 7);
    c.fill();
  }
}

const NUMBERS = new URLSearchParams(location.search).has('numbers');   // ?numbers: the tracker's readings, for tests
function numbers() {
  return `${splats && splats.trainer ? `splats ${splats.trainer.n}, ${splats.trainer.iter} steps, ${splats.steps} at once in ${splats.ms.toFixed(0)} ms\n` : ''}${cloud.count} points · ${keyframes} keyframes · ${lost} lost, ${found} found${gaps.length ? ` after ${gaps.map((s) => s.toFixed(1)).join(', ')} s` : ''}\n${ms.frame.length ? (1000 / at(ms.frame, 0.5)).toFixed(0) : 0} fps · skipped ${skipped.init} before the map, ${skipped.tracking} in it, ${skipped.lost} lost\n` +
    `ms (median/p95): camera ${pair(ms.pump)} · track ${pair(ms.track)} · on screen after ${pair(ms.late)} · to the worker ${pair(ms.there)} · back ${pair(ms.back)}\n` +
    `adjust ${pair(ms.adjust)} · focal ${pair(ms.focal)} · points ${pair(ms.dense)} · search ${pair(ms.find)}${nearest ? `, best ${nearest.matched} matched, ${nearest.followed} followed, ${nearest.agreed} agreed` : ''}\nphotos ${photos.length}, ${(100 * share).toFixed(0)} % covered, ${photos.filter((p) => p.soft).length} soft, ${(photos.reduce((s, p) => s + (p.blob ? p.blob.size : 0), 0) / 1e6).toFixed(0)} MB · grab ${pair(ms.grab)} · jpeg ${pair(ms.jpeg)}, landmarks ${pair(ms.seen)}, ${(encoding.ms / 1000).toFixed(0)} s in all with ${encoding.skipped} skipped · cover ${pair(ms.cover)} · focal length ${frame ? (frame.f / EDGE).toFixed(3) : '—'}`;
}

let painted = 0;
function paint(now) {
  requestAnimationFrame(paint);
  if (!frame) return;
  if (making) sayProgress(now);
  if (flown) { pose = path.step(Math.min(0.1, (now - flown) / 1000)); flown = now; }
  const p = review ? byHand() : pose;
  if (preview) {   // drawn when the view moves; while it is trained it refreshes itself
    const at = JSON.stringify([p, innerWidth, innerHeight]);
    if (at !== preview.at) { preview.at = at; preview.look(p); }
    // trained while the view stands still, also under a finger, and nothing is made of it
    if (resting) wait.seen += now - painted;
    resting = now - touched < 400 || !!packing;
    preview.hold(resting);
  } else {
    const grown = splats && !done && !cameraOn && p && splats.frame(p, frame);
    $('grown').hidden = !grown;
    cloud.draw(grown ? null : p, frame, now);   // points until there are splats
    if (p) lay.draw(photos, p, frame, cloud, now);
  }
  painted = now;
}

function resize() {
  for (const id of ['cloud', 'corners']) {
    $(id).width = Math.round(innerWidth * devicePixelRatio);
    $(id).height = Math.round(innerHeight * devicePixelRatio);
  }
  fit($('first'));
}

// ---- after Done: the first splat is made, then flown through ----

/** before there is something to see: what is being done, and the share of that time gone by */
function progress(step, share) {
  making = true;
  $('step').textContent = step;
  wait.share = Math.max(wait.share, share);
}

/** The last preview on this device: seconds for one photograph until there was something to
 *  see, where twice as many take 2.4 times as long, and for the training, the same for all. */
const GROWS = 1.25, took = (what) => Number(localStorage.getItem(`splat.${what}`));
const SEEN = 0.15;   // of the bar, until there is something to see

/** 80 s are about 2 minutes, not one */
function inWords(s) {
  const minutes = Math.round(s / 60 + 0.25);
  return s < 40 ? 'less than a minute' : minutes < 2 ? 'about a minute' : `about ${minutes} minutes`;
}

/** one bar, from Done until the preview is finished */
function sayProgress(now) {
  const share = preview ? SEEN + (1 - SEEN) * preview.trained() : SEEN * wait.share, s = Math.max(0, now - wait.from) / 1000;
  if (preview) $('step').textContent = `${resting ? 'Paused while you turn it' : 'Making the preview'} · ${Math.round(100 * share)} %`;
  $('time').textContent = `${Math.floor(s)} s${wait.all ? ` · ${inWords(Math.max(wait.all, s))}` : ''}`;
  $('making').classList.toggle('rest', !!preview && resting);
  $('bar').style.transform = `scaleX(${share})`;
}

/** along the walk, from the point of it nearest to here */
function fly() {
  const { R, t } = review ? byHand() : pose;
  path.from(camCentre({ R, t }));
  review = null;
  flown = performance.now();
  look();
}

/** nothing more is coming: the splat, or without one the points, to look at */
function made() {
  making = false;
  if (preview) preview.at = null;   // drawn once more, now that it is done
  if (path && !review) fly();   // turned by hand: not taken away from where somebody looks
  else look();
  keepPreview();
}

async function finish() {
  done = true;
  log('scan_done', { photos: photos.length, s: Math.round((performance.now() - begunAt) / 1000) });
  view.cancelVideoFrameCallback(tick);
  stream.getTracks().forEach((t) => t.stop());
  drawCorners(null);
  $('copy').hidden = !NUMBERS;
  cameraOn = false;
  wait.from = performance.now();
  wait.share = 0;
  wait.all = took('pace') && took('train') && took('pace') * photos.length ** GROWS + took('train');
  progress('Adjusting the cameras', 0.02);
  toStart();
  look();
  // the scan's last adjustment, and with it where each photograph was taken
  if (splats) splats.stop();   // the preview needs its memory
  const waiting = new Promise((r) => { settled = r; });
  workers.track.postMessage({ type: 'end' });
  const m = await Promise.race([waiting, new Promise((r) => setTimeout(r, 30000))]);
  let frameNow = { ...frame, k1: 0, k2: 0 };
  walked = cloud.poses;
  if (m && m.lens) {
    Object.assign(frame, { f: m.lens.f });
    frameNow = { ...frame, k1: m.lens.k1, k2: m.lens.k2 };
    const by = new Map(m.photos.map((p) => [p.id, p]));
    const placed = photos.filter((p) => by.has(p.id)), G = upright(placed.map((p) => ({ R: by.get(p.id).R, up: p.up })));
    for (const p of placed) { const { R, t } = stood(by.get(p.id), G); p.pose = { R, t, up: p.up }; }
    walked = m.poses;
    cloud.poses = m.poses.map((c) => stood(c, G));
    toStart();
  }
  // the last are being encoded, and their landmarks found
  const ready = async (what) => { for (let i = 0; i < 100 && photos.some((p) => !p[what]); i++) await new Promise((r) => setTimeout(r, 100)); };
  await ready('blob');
  const saved = keepPhotos();   // meanwhile
  await ready('seen');
  const use = photos.filter((p) => p.seen && p.pose);
  if (use.length < ENOUGH) { log('preview_failed', { why: `only ${use.length} of ${photos.length} photos have their place` }); await saved; made(); return; }
  try {   // the first splat, from the scan's own cameras and points
    preview = await startPreview($('first'), { photos: use.map((q) => ({ seen: q.seen, ...q.pose })), points: cloud.points(frame.f), frame: frameNow }, {
      onStep: (step, share) => progress(step, 0.1 + 0.9 * share),
      onDone: () => { localStorage.setItem('splat.train', (performance.now() - wait.seen) / 1000); made(); },
      onLost: () => { preview = null; if (making) made(); else look(); },
    });
    localStorage.setItem('splat.pace', (performance.now() - wait.from) / 1000 / use.length ** GROWS);
    wait.seen = performance.now();
    log('preview_done', { photos: use.length, s: Math.round((wait.seen - wait.from) / 1000) });
    toStart(preview.cams);
    look();
  } catch (e) {   // no WebGPU, no memory: the points stay
    console.error('preview', e);
    log('preview_failed', { why: String(e && e.message) });
    $('err2').textContent = `No preview here: ${e && e.message}`;
    made();
  }
}

/** Back to the camera: the walk goes on, from wherever it knows the place again, and after
 *  Done there is a new first splat, of all the photographs. */
async function scanMore() {
  $('more').disabled = true;
  $('err2').textContent = '';
  try {
    await openCamera(wide ? { deviceId: { exact: wider.id } } : BACK);
    if (wide) await zoom(wider.zoom);
  } catch (e) {
    console.error('camera', e);
    stream.getTracks().forEach((t) => t.stop());
    $('err2').textContent = `Cannot start: ${e.message}`;
    return;
  } finally { $('more').disabled = false; }
  if (preview) preview.stop();
  if (splats) {   // anew, from what is there
    await splats.prepare(view.videoWidth, view.videoHeight);
    for (const b of cloud.batches) splats.points(b, walked);
    for (const p of photos) if (p.seen && !p.soft) splats.photo(p);
    if (splats.trainer) splats.place(walked, frame);
  }
  forget(created);
  full = false;
  preview = review = path = pose = packed = stored = null;
  flown = 0;
  done = rested = making = false;
  going = true;
  dropPictures();
  cloud.poses = walked;
  state = 'lost';
  showView();
  workers.track.postMessage({ type: 'resume' });
  stayAwake();
  tick = view.requestVideoFrameCallback(onVideoFrame);
  look();
}

/** the view stands where the walk began until there is something to fly through */
function toStart(cams = cloud.poses) {
  path = flight(cams);
  pose = path ? path.step(0) : cams[0];
}

/** where the camera is, turned by hand */
const byHand = () => orbit(review.R, review.pivot, review.up, review.yaw, review.pitch, review.dist);

/** the view from a pose, to be turned about the middle of what it sees */
function around({ R, t }) {
  const deep = [];
  for (const { X } of cloud.points(frame.f)) {
    const [x, y, z] = [0, 3, 6].map((k) => R[k] * X[0] + R[k + 1] * X[1] + R[k + 2] * X[2] + t[k / 3]);
    if (z > 0 && Math.abs(x / z) * frame.f < frame.w / 4 && Math.abs(y / z) * frame.f < frame.h / 4) deep.push(z);
  }
  const dist = middle(deep) || 1;
  return { R, pivot: [0, 1, 2].map((k) => R[6 + k] * dist - (R[k] * t[0] + R[3 + k] * t[1] + R[6 + k] * t[2])), up: [0, -1, 0], yaw: 0, pitch: 0, dist };
}

/** the photographs into the app's store, where app.js (?capture=1) and its start page have them from */
async function keepPhotos() {
  // what the scan knows goes along: the focal length, as the 35 mm-equivalent a photograph's
  // EXIF would give, and where each was taken. The solve starts from both.
  const { w, h, f } = frame, exif = { f35: f * 43.27 / Math.hypot(w, h) };
  const files = photos.filter((p) => p.blob).map((p, i) => ({ name: `scan_${String(i + 1).padStart(4, '0')}.jpg`, blob: p.blob, exif, pose: p.pose }));
  try {
    const rec = { kind: 'video', scan: true, created: created = created || Date.now(), files };
    await saveCapture(rec);
    navigator.storage?.persist?.();   // not to be cleared when space runs short
    kept = files;
    $('sh-photos').textContent = 'Share the photos';
    shareButton($('sh-photos'), rec, (e) => { $('sh-err').textContent = `Not packed: ${e.message}`; });
    look();
    return true;
  } catch (e) {
    console.error('save', e);
    $('err2').textContent = `This browser does not keep the photos: ${e && e.message}`;
    return false;
  }
}

/** The preview into the store, with its scan: a tap on the scan opens it there (app.js). When it is
 *  finished, and as it is when the page is left before. */
async function keepPreview() {
  const of = preview;
  if (!of || !saved() || full) return;   // the store has the better one
  await pack();
  if (preview !== of || !packed || packed === stored || full) return;
  const { sog, recon, thumbBlob: thumb, stats: { splats, iter } } = packed, file = packed, now = Date.now();
  try {
    await saveRun({
      id: previewId(created), scan: created, name: name(), status: 'finished', createdAt: now, updatedAt: now,
      iter, maxIters: iter, splats, psnr: null, frames: recon.frames.length, ownSrc: true, sog, thumb, recon: { ...recon, name: name() },
      ...linkOf(link),
    });
    stored = file;
  } catch (e) {
    console.error('save', e);
    $('err2').textContent = `This browser does not keep the preview: ${e && e.message}`;
  }
}

// ---- the computer whose QR code brought the phone here ----

async function connect(secret) {
  try {
    const send = await phoneSide(secret);
    await send({ hello: true });
    computer = send;
    $('where').textContent = APP ? 'The photos go to your computer, encrypted: it is connected, and makes the splat.'
      : 'The photos stay on this phone, or go to your computer, which is connected: encrypted, through our server, which cannot read them and keeps nothing.';
    $('topc').textContent = APP ? 'Send to the computer' : 'Train on the computer';
    if (kept) look();
    else offerLast(await loadLastCapture());
  } catch (e) {
    $('where').textContent = `The photos stay on this phone. Your computer is not connected (${e.message}): to train there, scan a new code on it.`;
  }
}

/** before a new scan: the one this phone still has can go to the computer instead */
function offerLast(rec) {
  const go = $('last-scan');
  if (!rec || !rec.files || rec.files.length < 2 || !$('bottom').hidden) return;
  go.textContent = `Send the last scan · ${rec.files.length} photos`;
  go.hidden = false;
  go.onclick = async () => {
    $('go').hidden = true;
    $('go').hidden = await toComputer(rec.files, go, $('err'));
  };
}

/** true when all of them are there */
async function toComputer(kept, go, err) {
  const scan = Date.now(), label = go.textContent;
  go.disabled = true;
  err.textContent = '';
  try {
    for (const [i, { blob, ...about }] of kept.entries()) {
      sending = `${i + 1} of ${kept.length}`;
      go.textContent = `Sending ${sending}`;
      look();
      await computer({ scan, i, of: kept.length, ...about }, blob);
    }
    go.textContent = 'The computer has it';
    return true;
  } catch (e) {
    err.textContent = `Not sent: ${e.message}. The photos are kept here.`;
    go.textContent = label;
    go.disabled = false;
    return false;
  } finally { sending = ''; }
}

// ---- full quality on the server (server.js) ----

async function toServer() {
  const scan = created;
  $('err2').textContent = '';
  sending = `1 of ${kept.length}`;
  look();
  try {
    await sendScan({ created: scan, files: kept, name: name() }, (i, of) => { sending = `${i + 1} of ${of}`; look(); });
  } catch (e) {
    console.error('server', e);
    $('err2').textContent = `Not on the server: ${e.message}. The photos are kept here.`;
  }
  sending = '';
  look();
}

/** something is new about a scan on the server */
function fromServer(scan) {
  if (scan !== created) return;
  job = jobOf(scan);
  if (!job) full = true;
  if (job && job.state === 'failed') $('err2').textContent = `The server could not make it: ${job.why}`;
  look();
}

async function sendKept() {
  $('full').disabled = $('more').disabled = true;
  if (await toComputer(kept, $('topc'), $('err2'))) rested = false;   // it makes the splat of these, more would not get there
  $('full').disabled = $('more').disabled = false;
  look();
}

// ---- a link to the preview: a shared scene like any other (share.js), seen without an account ----

function openShare() {
  $('sh-title').value = name();
  $('sh-err').textContent = '';
  $('sharing').hidden = false;
  pack().then(() => { if (packed && !$('sharing').hidden && !link && !linking) makeLink($('sh-go'), hasToken()); });
}

/** Made before the button can be pressed: signing in opens another tab, and a phone may
 *  take the GPU from a page that is behind one. */
async function pack() {
  const of = preview;
  if (of && !packing && !(packed && packed.stats.iter === of.steps())) {
    packing = of.file().then((file) => { if (preview === of) packed = file; }, (e) => {
      console.error('pack', e);
      if (preview === of) $('sh-err').textContent = `Not ready: ${e.message}`;
    }).finally(() => { packing = null; });
  }
  sayShare();
  await packing;
  sayShare();
}

function sayShare() {
  if (linking) return;   // the button tells how far it is
  const go = $('sh-go'), keep = $('sh-keep'), ready = !!packed && !packing, mine = link && !link.guest;
  $('sh-preview').hidden = !preview;
  $('sh-done').hidden = !link;
  $('sh-send').hidden = !navigator.share;
  go.disabled = !ready;
  const renamed = !!link && link.title !== name();
  go.hidden = !!link && link.of === packed && !renamed;
  go.textContent = !ready ? 'One moment …' : !link ? 'Get the link' : !mine ? 'Get a new link' : renamed ? 'Change the name' : 'Show this one under the link';
  keep.hidden = !ready || !!mine || (hasToken() && !link);
  keep.textContent = hasToken() ? 'Keep it in my account' : 'Log in to keep it';
  $('sh-say').textContent = `Anyone with the link can look around in it, without an account. ${link && link.instead ? 'This is a new link: the first one may stop working. ' : ''}${
    mine || hasToken() ? 'The preview goes to your Arrival.Space account, the photos stay here.' : 'The photos stay here. Without a login the preview may be deleted after a while: log in to keep it.'}`;
}

/** what the scan on the start page keeps of its link */
const linkOf = (l) => ({ link: l ? l.link : null, spaceId: l && !l.guest ? l.spaceId : null });

/** `go`: the button that was pressed · inAccount: the preview goes into an Arrival.Space account, which may take a login */
async function makeLink(go, inAccount) {
  const of = packed, scan = created, was = link, title = name();
  // the window has to open within the press
  const popup = !inAccount || hasToken() ? null : window.open('', 'arrival-oauth', 'width=480,height=720');
  if (inAccount && !hasToken() && !popup) { $('sh-err').textContent = 'The login window was blocked. Allow pop-ups for this page and press again.'; return; }
  $('sh-err').textContent = '';
  linking = $('sh-go').disabled = $('sh-keep').disabled = $('sh-title').disabled = true;
  const onStatus = (m) => { go.textContent = m; };
  try {
    const { shareCreation, shareAsGuest } = await import('./share.js');
    const about = { ...of, title, onStatus };
    const made = inAccount ? await shareCreation({}, of.sog, { ...about, popup, update: was && !was.guest && was.spaceId }) : await shareAsGuest({}, of.sog, about);
    if (scan === created) {   // not started over meanwhile
      link = { ...made, of, title, guest: !inAccount, instead: !!was && was.guest };
      patchRun(previewId(scan), { name: title, ...linkOf(link) });   // there it has the link too
      $('sh-url').value = link.link;
      $('sh-code').innerHTML = qrSvg(link.link);
      $('sh-copy').textContent = 'Copy link';
    }
  } catch (e) {
    console.error('share', e);
    if (popup && !popup.closed) popup.close();
    $('sh-err').textContent = `No link: ${e.message}`;
  }
  linking = $('sh-title').disabled = $('sh-keep').disabled = false;
  sayShare();
}

async function copyLink() {
  try { await navigator.clipboard.writeText(link.link); $('sh-copy').textContent = 'Copied'; }
  catch { $('sh-url').select(); }
}

/** by hand from here on, from where the flight is */
function turnable() {
  if (!done || (making && !preview) || !cloud.count) return false;
  if (!review) { review = around(pose); flown = 0; look(); }
  return true;
}

/** the camera sideways, so that what is in the middle of the view goes along by x, y pixels */
function slide(x, y) {
  const { R } = byHand(), s = review.dist / (frame.f * Math.max(innerWidth / frame.w, innerHeight / frame.h));
  review.pivot = review.pivot.map((v, k) => v - s * (R[k] * x + R[3 + k] * y));
}

/** one finger turns the view, two move it and pinch it nearer */
function dragging() {
  const held = new Map();
  let spread = 0;
  const cv = $('cloud');
  cv.addEventListener('pointerdown', (e) => { held.set(e.pointerId, { at: [e.clientX, e.clientY], from: [e.clientX, e.clientY] }); spread = 0; cv.setPointerCapture(e.pointerId); });
  const up = (e) => { held.delete(e.pointerId); spread = 0; };
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
  cv.addEventListener('pointermove', (e) => {
    const finger = held.get(e.pointerId);
    if (!finger || !turnable()) return;
    const { at: was, from } = finger, at = finger.at = [e.clientX, e.clientY];
    if (Math.hypot(at[0] - from[0], at[1] - from[1]) > 4) { finger.from = at; touched = performance.now(); }   // a finger held still trembles
    if (held.size === 1) {
      review.yaw += (e.clientX - was[0]) * 0.006;
      review.pitch = Math.max(-1.4, Math.min(1.4, review.pitch - (e.clientY - was[1]) * 0.006));
    } else {
      const [a, b] = [...held.values()].map((f) => f.at), d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (spread) review.dist *= spread / d;
      spread = d;
      slide((at[0] - was[0]) / held.size, (at[1] - was[1]) / held.size);
    }
  });
  cv.addEventListener('wheel', (e) => { if (turnable()) { review.dist *= Math.exp(e.deltaY * 0.001); touched = performance.now(); } }, { passive: true });
}

// ---- start ----

const BACK = { facingMode: { ideal: 'environment' } };
const zoom = (to) => stream.getVideoTracks()[0].applyConstraints({ advanced: [{ zoom: to }] });

async function openCamera(which) {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { ...which, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
  });
  view.srcObject = stream;
  await view.play().catch(() => {});
}

/** The ultra-wide lens is the zoom below 1 of a back camera: on an iPhone of the one that
 *  joins its lenses, which is not the one a page is given first. */
async function findWider() {
  const now = stream.getVideoTracks()[0].getSettings().deviceId, all = await navigator.mediaDevices.enumerateDevices();
  wider = all.filter((d) => d.kind === 'videoinput' && d.getCapabilities).map((d) => ({ id: d.deviceId, from: now, ...d.getCapabilities() }))
    .filter((c) => c.zoom && c.zoom.min < 1 && c.facingMode && c.facingMode.includes('environment'))
    .sort((a, b) => (b.id === now) - (a.id === now)).map(({ id, from, zoom }) => ({ id, from, zoom: zoom.min }))[0] || null;
  look();
}

async function changeLens() {
  $('lens').disabled = $('begin').disabled = true;
  try {
    if (wider.id !== wider.from) {
      const old = stream;
      await openCamera({ deviceId: { exact: wide ? wider.from : wider.id } });
      old.getTracks().forEach((t) => t.stop());
    }
    if (!wide || wider.id === wider.from) await zoom(wide ? 1 : wider.zoom);
    wide = !wide;
  } catch (e) {
    console.error('lens', e);
    $('err2').textContent = `The lens cannot be changed: ${e.message}`;
  }
  $('lens').disabled = $('begin').disabled = false;
  look();
}

async function start() {
  await openCamera(BACK);
  if (!view.requestVideoFrameCallback) throw new Error('this browser has no requestVideoFrameCallback');
  $('start').hidden = true;
  $('bottom').hidden = false;
  lineUp();
  findWider().catch((e) => console.warn('lens', e));
  tick = view.requestVideoFrameCallback(onVideoFrame);
  if (NUMBERS) setInterval(() => { $('numbers').textContent = numbers(); }, 500);
}

$('go').addEventListener('click', async () => {
  $('go').disabled = true;
  try {
    cloud = cloud || new PointView($('cloud'));
    lay = lay || new PhotoLay(cloud.gl);
    await feelGravity();
    await start();
    requestAnimationFrame(paint);
  } catch (e) {
    console.error(e);
    const denied = e.name === 'NotAllowedError';
    $('err').textContent = denied ? 'The camera is not allowed. Try again and tap Allow. If it does not ask, allow the camera in the browser\'s settings for this page, beside the address.'
      : !navigator.mediaDevices || !view.requestVideoFrameCallback ? 'This browser cannot scan. Open this page in Safari or Chrome.' : `Cannot start: ${e.message}`;
    if (denied) { $('go').textContent = 'Try again'; $('go').onclick = () => location.reload(); }   // it only asks again after a reload
    $('go').disabled = false;
  }
});
$('camera').addEventListener('click', () => { cameraOn = !cameraOn; look(); });
$('fly').addEventListener('click', () => (flown ? turnable() : fly()));
$('improve').addEventListener('click', () => { $('better').showModal(); lookForServer().then(look); });
$('better').addEventListener('click', (e) => { if (e.target === $('better')) $('better').close(); });   // beside it
$('more').addEventListener('click', scanMore);
$('share').addEventListener('click', openShare);
$('sh-close').addEventListener('click', () => { $('sharing').hidden = true; look(); });
$('sh-go').addEventListener('click', () => makeLink($('sh-go'), hasToken()));
$('sh-keep').addEventListener('click', () => makeLink($('sh-keep'), true));
onLogin((e) => { $('sh-err').textContent = e ? `Login failed: ${e.message}` : ''; sayShare(); });
$('sh-copy').addEventListener('click', copyLink);
$('sh-qr').addEventListener('click', () => { $('sh-code').hidden = !$('sh-code').hidden; });
$('sh-title').addEventListener('input', sayShare);
$('sh-send').addEventListener('click', () => navigator.share({ title: $('sh-title').value, url: link.link }).catch(() => {}));
$('begin').addEventListener('click', begin);
$('lens').addEventListener('click', changeLens);
$('again').addEventListener('click', lineUp);
$('stop').addEventListener('click', finish);
for (const id of ['splat', 'full']) $(id).addEventListener('click', () => { if (preview) preview.stop(); location.href = full && id === 'splat' ? `index.html?scan=${created}` : EMBED ? 'index.html?embed=1&capture=1' : 'index.html?capture=1'; });   // the app needs the GPU to itself
$('server').addEventListener('click', toServer);
follow(fromServer);
$('copy').addEventListener('click', async () => {
  const text = `${numbers()}\n${size} ${navigator.userAgent} ${$('ver').textContent}`;
  try { await navigator.clipboard.writeText(text); $('say').textContent = 'Copied'; } catch { $('say').textContent = 'Copying is blocked here — take a screenshot'; }
});
/** What would be lost if the page were left now, and what to do instead; nothing when all of it is saved */
function atRisk() {
  if (sending) return { title: 'Still sending the photos', text: `Photo ${sending}. Stay until they are all there.`, stay: 'Wait', go: 'Leave' };
  if (making) return { title: 'The preview is not finished', text: preview ? 'If you leave now, it is kept as it is.' : 'If you leave now, only the photos are kept.', stay: 'Wait', go: 'Leave' };
  if (!photos.length || saved()) return null;
  if (done) return { title: 'Throw this scan away?', text: 'This browser does not keep the photos.', stay: 'Stay', go: 'Throw away' };
  const n = photos.length - (kept ? kept.length : 0), some = n === 1 ? '1 photo' : `${n} photos`;
  if (kept) return { title: 'Keep the new photos?', text: `${some} since the preview. The other ${kept.length} are saved.`, make: true, stay: 'Keep scanning', go: 'Throw the new ones away' };
  return enough() ? { title: 'Keep this scan?', text: `${some}, not saved yet.`, make: true, stay: 'Keep scanning', go: 'Throw away' }
    : { title: 'Throw this scan away?', text: `${some} so far, a preview needs ${ENOUGH}.`, stay: 'Keep scanning', go: 'Throw away' };
}

/** the question before the page is left, for as long as something would be lost */
function ask() {
  const risk = atRisk();
  if (!risk) { $('ask').close(); return; }
  $('ask-title').textContent = risk.title;
  $('lost').textContent = risk.text;
  $('ask-make').hidden = !risk.make;
  $('stay').textContent = risk.stay;
  $('go-away').textContent = risk.go;
  $('go-away').classList.toggle('bin', risk.go !== 'Leave');
  if (!$('ask').open) $('ask').showModal();
}

async function leave() {
  $('ask').close();
  $('leave').disabled = true;   // it blinks while something is still being saved
  while (done && making && !saved()) await new Promise((r) => setTimeout(r, 100));   // the photographs are on their way into the store
  await keepPreview();   // if it is not finished yet
  if (EMBED) { leaveHandoff(await readHandoff()); return; }
  if (kept) sessionStorage.setItem('splatjs.wall', JSON.stringify({ tab: 'device' }));   // where the start page has the scan (app.js)
  location.href = 'index.html';
}
$('leave').addEventListener('click', () => (atRisk() ? ask() : leave()));
$('ask').addEventListener('click', (e) => { if (e.target === $('ask')) $('ask').close(); });   // beside it
$('ask-make').addEventListener('click', finish);
$('go-away').addEventListener('click', leave);
$('topc').addEventListener('click', sendKept);
Promise.resolve(navigator.gpu?.requestAdapter()).catch(() => null).then((gpu) => { if (!gpu) $('err').textContent = 'This browser can take the photos, but not make the splat: it has no WebGPU. On an iPhone that needs iOS 26, on Android Chrome.'; });
if (location.hash.length > 1) connect(location.hash.slice(1));
addEventListener('resize', resize);
onLeave(() => { if (begun && !done) log('scan_left', { photos: photos.length, s: Math.round((performance.now() - begunAt) / 1000) }); });
resize();
dragging();

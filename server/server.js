// server.js — trains the scans that connected phones send (app/js/server.js is their side).
//
// A page, because the training is one: it opens the app in a frame, as a visitor of this
// computer would, and sends the result back. run.mjs keeps it open in a browser nobody sees.
// What came and is not delivered yet is in the browser's storage, and survives a restart.
import { phoneSide, computerSide, newSecret } from '../app/js/relay.js';
import { API_BASE } from '../app/js/arrival.js';
import { saveCapture, deleteCapture, listCaptures, listRuns, deleteRun } from '../app/js/store.js';

const QUALITY = { v: 2, res: 1280, feat: 0, buf: 1, sh: 3, iters: +new URLSearchParams(location.search).get('cycles') || 40000, splats: 0, lod: false, mcmc: false, solve: 'standard' };   // the app's High
const PART = 8e6;                       // bytes of the splat in one message
const CODE_FOR = 24 * 3600e3;           // how long a link to connect a phone is good
const LONGEST = 2 * 3600e3;             // for one scan
const TRIES = 2;

// for everybody (run.mjs --public): phones nobody here knows
const PLACES = 3;                       // free ones at a time, each with a request that waits for its phone
const PLACE_FOR = 8 * 60e3;             // the relay ends a code after ten minutes
const QUEUE = 10;                       // no places while this many scans wait
const SCANS = 3, MOST = 4e9;            // of one phone, and bytes of one scan
const GUEST_FOR = 3600e3;               // a phone without a scan here that was not heard of
const KEPT_FOR = 48 * 3600e3;           // a splat whose phone does not come back for it

// Who and what there is. Not in localStorage: that is on the disk seconds later, and a computer
// that stops in between has forgotten it.
// phones: [{ up, down, me, guest, seen }] · key: a worker's, for the relay
// jobs: [{ phone: its up, scan, id: what the scan is here, name, tries, state, share, ahead, why, run }]
const done = (request) => new Promise((res, rej) => { request.onsuccess = () => res(request.result); request.onerror = () => rej(request.error); });
const opening = indexedDB.open('splat_server', 1);
opening.onupgradeneeded = () => opening.result.createObjectStore('all');
const db = await done(opening);
const all = (await done(db.transaction('all').objectStore('all').get(0))) || { phones: [], jobs: [] };
const save = () => done(db.transaction('all', 'readwrite', { durability: 'strict' }).objectStore('all').put(all, 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => { console.log(m); document.getElementById('log').prepend(`${new Date().toLocaleTimeString()} ${m}\n`); };
const app = document.getElementById('app');
const news = new Set();                 // the jobs whose phone does not know the latest

/** waits at a code for the phone that has it. false: none came in ten minutes */
async function meet(code, guest) {
  const side = await computerSide(code, API_BASE, new AbortController().signal);
  return side.receive(({ connect: { up, down, me } }) => {
    const phone = { up, down, me, guest, seen: Date.now() };
    all.phones.push(phone);
    save();
    serve(phone);
    log(guest ? 'somebody took a place' : 'a phone is connected');
    return true;
  });
}

/** for run.mjs: the secret of a link that connects one phone */
window.connectCode = () => {
  const code = newSecret(), until = Date.now() + CODE_FOR;
  (async () => { while (Date.now() < until && !(await meet(code, false))); })();
  return code;
};

const toDo = () => all.jobs.filter((j) => !j.run && j.state !== 'failed');

/** places for everybody, as long as this runs */
async function offer() {
  const places = new Map();             // the code -> since when
  for (;; await sleep(20e3)) {
    for (const p of all.phones) if (p.guest && Date.now() - p.seen > (all.jobs.some((j) => j.phone === p.up) ? KEPT_FOR : GUEST_FOR)) await leave(p);
    for (const [code, at] of places) if (Date.now() - at > PLACE_FOR) places.delete(code);
    const waiting = toDo().length;
    while (places.size < PLACES) {
      const code = newSecret();
      places.set(code, Date.now());
      meet(code, true).then(() => places.delete(code));
    }
    const r = await fetch(`${API_BASE}/scan/worker`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: all.key, places: waiting < QUEUE ? [...places.keys()] : [], waiting }),
    }).catch(() => null);
    if (r && r.status === 403) log('the relay does not know this worker yet');
  }
}

/** nothing of a phone stays here */
async function leave(phone) {
  all.phones = all.phones.filter((p) => p !== phone);
  for (const job of all.jobs.filter((j) => j.phone === phone.up)) await drop(job);
  await save();
  phone.gone.abort();
}

/** the scans to make in their turn: those of connected phones first */
const inTurn = () => toDo().sort((a, b) => guestOf(a) - guestOf(b));
const guestOf = (job) => +!!all.phones.find((p) => p.up === job.phone)?.guest;

function sayTurns() {
  for (const [ahead, job] of inTurn().entries()) if (job.state === 'waiting' && job.ahead !== ahead) tell(job, { ahead });
}

function tell(job, about) {
  Object.assign(job, about);
  save();
  news.add(job);
}

function serve(phone) {
  Object.defineProperty(phone, 'gone', { value: new AbortController(), configurable: true });   // not stored
  listen(phone);
  talk(phone);
}

/** what the phone sends: { hello } when a page of it opens, and the photographs of a scan */
async function listen(phone) {
  const side = await computerSide(phone.up, API_BASE, phone.gone.signal, phone.me);
  const files = [];
  let scan = 0, size = 0;
  const take = async ({ hello, scan: which, title, i, of, ...about }, blob) => {
    phone.seen = Date.now();
    if (hello) {
      phone.visit = (phone.visit || 0) + 1;
      for (const job of all.jobs) if (job.phone === phone.up) news.add(job);
      return;
    }
    if (which !== scan) { scan = which; files.length = size = 0; }
    files[i] = { ...harmless(about), blob };
    size += blob.size;
    const own = all.jobs.filter((j) => j.phone === phone.up && j.scan !== which);
    if (phone.guest && (size > MOST || own.length >= SCANS)) { log('a phone sends too much'); await leave(phone); return; }
    if (i < of - 1) return;
    if (files.filter(Boolean).length !== of) throw new Error('photos are missing');
    for (const j of all.jobs.filter((j) => j.phone === phone.up && j.scan === which)) await drop(j);
    const id = Math.max(Date.now(), ...all.jobs.map((j) => j.id + 1));
    await saveCapture({ kind: 'video', scan: true, created: id, files: files.splice(0) });
    const job = { phone: phone.up, scan: which, id, name: title, tries: 0 };
    all.jobs.push(job);
    tell(job, { state: 'waiting', share: 0 });
    sayTurns();
    log(`${of} photos${phone.guest ? '' : ` of "${title}"`}`);
    scan = 0;
  };
  while (!phone.gone.signal.aborted) await side.receive(take);   // it ends when the phone was away for ten minutes
}

/** what a phone says of a photograph, with no text in it that a page could take for its own */
const harmless = (about) => JSON.parse(JSON.stringify(about), (k, v) => (typeof v === 'string' ? v.replace(/[^\w.: -]/g, '_') : v));

/** tells the phone what is new, whenever it is there */
async function talk(phone) {
  const send = await phoneSide(phone.down, phone.me);
  for (; !phone.gone.signal.aborted; await sleep(500)) {
    const job = [...news].find((j) => j.phone === phone.up);
    if (!job) continue;
    news.delete(job);
    if (!all.jobs.includes(job)) continue;
    const { scan, state, share, ahead, why } = job;
    try {
      await send({ scan, state: job.run ? 'training' : state, share, ahead, why });
      phone.seen = Date.now();
      if (job.run) await deliver(phone, send, job);
      else if (state === 'failed') await drop(job);
    } catch {   // nobody there
      news.add(job);
      await sleep(4000);
    }
  }
}

async function deliver(phone, send, job) {
  const { id, thumb, sog, state, ...run } = (await listRuns()).find((r) => r.id === job.run);
  const parts = [thumb], { visit } = phone;
  for (let at = 0; at < sog.size; at += PART) parts.push(sog.slice(at, at + PART));
  for (const [part, blob] of parts.entries()) {
    if (phone.visit !== visit) throw new Error('its page is a new one, which has none of the parts');
    await send({ scan: job.scan, part, of: parts.length, run: part === parts.length - 1 ? { ...run, name: job.name, recon: { ...run.recon, name: job.name } } : {} }, blob);
  }
  log(`${called(job)} is on the phone, ${(sog.size / 1e6).toFixed(1)} MB`);
  await drop(job);
}

/** nothing of a scan stays here */
async function drop(job) {
  all.jobs = all.jobs.filter((j) => j !== job);
  save();
  await deleteCapture({ scan: true, created: job.id });
  if (job.run) await deleteRun(job.run);
}

/** the app's own run in the frame, up to the packed splat. Returns its id in the store */
async function make(job) {
  localStorage.setItem('splatjs_settings', JSON.stringify(QUALITY));
  app.src = `../app/index.html?capture=${job.id}`;
  const from = Date.now(), page = () => app.contentWindow.__splat;
  let packing = false;
  for (; Date.now() - from < LONGEST; await sleep(1000)) {
    const failed = app.contentDocument.querySelector('.fail-why'), S = page();
    if (failed) throw new Error(failed.textContent);
    if (!S) continue;
    if (S.state === 'prep') { if (job.state !== 'solving') tell(job, { state: 'solving', share: 0 }); }
    if (S.state === 'train') {
      const share = Math.floor(100 * S.session.trainer.iter / S.maxIters) / 100;
      if (share !== job.share || job.state !== 'training') tell(job, { state: 'training', share });
    }
    if (S.state !== 'done') continue;
    const run = (await listRuns()).find((r) => r.id === S.runId);
    if (run && run.sog) return run.id;
    const pack = app.contentDocument.getElementById('c-sog');
    if (pack && !packing) { packing = true; pack.click(); }
  }
  throw new Error('it took too long');
}

/** a stranger's scan has no name in the log */
const called = (job) => (guestOf(job) ? 'a scan' : `"${job.name}"`);

async function work() {
  for (;; await sleep(1000)) {
    const [job] = inTurn();
    if (!job) continue;
    const from = Date.now();
    job.tries++;
    save();
    log(`${called(job)} begins`);
    try {
      if (job.tries > TRIES) throw new Error('the computer stopped while it was made');
      const run = await make(job);
      log(`${called(job)} is made, ${Math.round((Date.now() - from) / 1000)} s`);
      if (all.jobs.includes(job)) tell(job, { run, share: 1 });
      else await deleteRun(run);   // sent again meanwhile, or its phone is gone
    } catch (e) {
      log(`${called(job)} failed: ${e.message}`);
      tell(job, { state: 'failed', why: e.message });
    }
    app.src = 'about:blank';   // the GPU is free until the next one
    sayTurns();
  }
}

// what no job asks for any more: a run that was cut off, photographs of a job that is gone
for (const r of await listRuns()) if (!all.jobs.some((j) => j.run === r.id)) await deleteRun(r.id);
for (const c of await listCaptures()) if (!all.jobs.some((j) => j.id === c.created)) await deleteCapture(c);
for (const job of all.jobs) news.add(job);
all.phones.forEach(serve);
log(`${all.phones.length} phones, ${all.jobs.length} scans`);
window.phones = () => all.phones.filter((p) => !p.guest).length;
work();
if (new URLSearchParams(location.search).has('public')) {
  all.key ||= newSecret() + newSecret();
  await save();
  const id = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(all.key)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  log(`a worker for everybody, ${id}`);
  offer();
}

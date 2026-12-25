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

// Who and what there is. Not in localStorage: that is on the disk seconds later, and a computer
// that stops in between has forgotten it.
// phones: [{ up, down, me }] · jobs: [{ phone: its up, scan, name, tries, state, share, why, run }]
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

/** for run.mjs: the secret of a link that connects one phone */
window.connectCode = () => {
  const code = newSecret(), until = Date.now() + CODE_FOR;
  (async () => {
    const side = await computerSide(code, API_BASE, new AbortController().signal);
    while (Date.now() < until) {
      const there = await side.receive(({ connect: { up, down, me } }) => {
        const phone = { up, down, me };
        all.phones.push(phone);
        save();
        serve(phone);
        log('a phone is connected');
        return true;
      });
      if (there) return;
    }
  })();
  return code;
};

function tell(job, about) {
  Object.assign(job, about);
  save();
  news.add(job);
}

function serve(phone) {
  listen(phone);
  talk(phone);
}

/** what the phone sends: { hello } when a page of it opens, and the photographs of a scan */
async function listen(phone) {
  const side = await computerSide(phone.up, API_BASE, new AbortController().signal, phone.me);
  const files = [];
  let scan = 0;
  const take = async ({ hello, scan: which, title, i, of, ...about }, blob) => {
    if (hello) {
      phone.visit = (phone.visit || 0) + 1;
      for (const job of all.jobs) if (job.phone === phone.up) news.add(job);
      return;
    }
    if (which !== scan) { scan = which; files.length = 0; }
    files[i] = { ...about, blob };
    if (i < of - 1) return;
    if (files.filter(Boolean).length !== of) throw new Error('photos are missing');
    await saveCapture({ kind: 'video', scan: true, created: scan, files: files.splice(0) });
    all.jobs = all.jobs.filter((j) => j.scan !== which);
    const job = { phone: phone.up, scan: which, name: title, tries: 0 };
    all.jobs.push(job);
    tell(job, { state: 'waiting', share: 0 });
    log(`${of} photos of "${title}"`);
    scan = 0;
  };
  for (;;) await side.receive(take);   // it ends when the phone was away for ten minutes
}

/** tells the phone what is new, whenever it is there */
async function talk(phone) {
  const send = await phoneSide(phone.down, phone.me);
  for (;; await sleep(500)) {
    const job = [...news].find((j) => j.phone === phone.up);
    if (!job) continue;
    news.delete(job);
    if (!all.jobs.includes(job)) continue;
    const { scan, state, share, why } = job;
    try {
      await send({ scan, state: job.run ? 'training' : state, share, why });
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
  log(`"${job.name}" is on the phone, ${(sog.size / 1e6).toFixed(1)} MB`);
  await drop(job);
}

/** nothing of a scan stays here */
async function drop(job) {
  all.jobs = all.jobs.filter((j) => j !== job);
  save();
  await deleteCapture({ scan: true, created: job.scan });
  if (job.run) await deleteRun(job.run);
}

/** the app's own run in the frame, up to the packed splat. Returns its id in the store */
async function make(job) {
  localStorage.setItem('splatjs_settings', JSON.stringify(QUALITY));
  app.src = `../app/index.html?capture=${job.scan}`;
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

async function work() {
  for (;; await sleep(1000)) {
    const job = all.jobs.find((j) => !j.run && j.state !== 'failed');
    if (!job) continue;
    const from = Date.now();
    job.tries++;
    save();
    log(`"${job.name}" begins`);
    try {
      if (job.tries > TRIES) throw new Error('the computer stopped while it was made');
      const run = await make(job);
      log(`"${job.name}" is made, ${Math.round((Date.now() - from) / 1000)} s`);
      tell(job, { run, share: 1 });
    } catch (e) {
      log(`"${job.name}" failed: ${e.message}`);
      tell(job, { state: 'failed', why: e.message });
    }
    app.src = 'about:blank';   // the GPU is free until the next one
  }
}

// what no job asks for any more: a run that was cut off, photographs of a job that is gone
for (const r of await listRuns()) if (!all.jobs.some((j) => j.run === r.id)) await deleteRun(r.id);
for (const c of await listCaptures()) if (!all.jobs.some((j) => j.scan === c.created)) await deleteCapture(c);
for (const job of all.jobs) news.add(job);
all.phones.forEach(serve);
log(`${all.phones.length} phones, ${all.jobs.length} scans`);
window.phones = () => all.phones.length;
work();

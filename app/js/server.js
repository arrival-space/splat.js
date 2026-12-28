// server.js — a computer that trains the scans of this phone: the server of the folder server/
// in the repository, running somewhere.
//
// Anybody's phone gets a place at a computer that is there for everybody, when there is one, for
// the scans it sends. Or the phone is connected to a computer for good, by a link of it that is
// good for one phone (index.html#server=…). The two meet at the relay (relay.js) under two
// secrets, one for each direction. The phone sends a scan's photographs, and gets the finished
// splat whenever a page of Splat.js is open: it is kept with the scan, beside its preview.
import { phoneSide, computerSide, newSecret } from './relay.js';
import { API_BASE } from './arrival.js';
import { log } from './stats.js';
import { listCaptures, listRuns, saveRun, runsOf, dropFull } from './store.js';

const KEY = 'splatjs_server';   // { up, down: the secrets, me, jobs: { [scan]: { state, share } }, guest: a place at a computer for everybody }
const load = () => JSON.parse(localStorage.getItem(KEY) || 'null');
const save = (s) => localStorage.setItem(KEY, JSON.stringify(s));

let free = null;       // what is there for everybody: { free, waiting }
let away = false;      // the computer that has scans of this phone does not answer
let listening = null, news = null;

/** asks for a computer that is there for everybody, unless the phone has its own */
export async function lookForServer() {
  const s = load();
  if (!s || s.guest) free = await fetch(`${API_BASE}/scan/worker`).then((r) => (r.ok ? r.json() : null), () => null);
}

/** how many scans are before a new one, as far as known */
export const queue = () => (free ? free.waiting : 0);

/** what the server is doing with a scan: { state: 'sending' | 'waiting' | 'solving' | 'training' | 'failed', share, ahead, why }, or nothing */
export const jobOf = (scan) => { const s = load(); return s && s.jobs[scan]; };

const under = (job) => ['waiting', 'solving', 'training'].includes(job.state);

/** there is a server, and the scan is not there or did not work out */
export function canSend(scan) {
  const s = load(), job = jobOf(scan);
  return !!(s && !s.guest || free && free.free) && (!job || !under(job) || s.guest && away);
}

function setJob(scan, job) {
  const s = load();
  if (job) s.jobs[scan] = job; else delete s.jobs[scan];
  save(s);
}

/** a job in words */
export const sayJob = ({ state, share, ahead, why }) => away && under({ state }) ? 'the server is off, it goes on when it is back' : ({
  sending: 'not all of it is on the server', waiting: `waits on the server${ahead ? `, ${ahead} before it` : ''}`, solving: 'the server places the photos',
  training: `on the server ${Math.round(100 * share)} %`, failed: `the server could not make it: ${why}`,
})[state];

/** `code`: from the link, or a place */
export async function connect(code, guest = false) {
  const s = { up: newSecret(), down: newSecret(), me: newSecret(), jobs: {}, guest };
  await (await phoneSide(code))({ connect: s });
  save(s);
  listen(true);
}

/** a place at a computer for everybody. One that still has scans of this phone takes this one too */
async function takePlace(scan) {
  const s = load();
  if (s && (!s.guest || !away && Object.entries(s.jobs).some(([of, job]) => +of !== scan && under(job)))) return;
  const r = await fetch(`${API_BASE}/scan/worker/place`, { method: 'POST' });
  const { place, msg } = await r.json();
  if (!r.ok) throw new Error(msg);
  await connect(place, true);
}

/** A scan as the store has it, with its name. Done when the server has every photograph. */
export async function sendScan({ created, files, name }, onSent) {
  await takePlace(created);
  const { up, me } = load(), send = await phoneSide(up, me);
  setJob(created, { state: 'sending', share: 0 });
  for (const [i, { blob, ...about }] of files.entries()) {
    onSent(i, files.length);
    await send({ scan: created, title: name, i, of: files.length, ...about }, blob);
  }
  log('server_sent', { run: created, photos: files.length });
  if (jobOf(created)?.state === 'sending') setJob(created, { state: 'waiting', share: 0 });   // or it told already
}

/** the photographs changed: what the server makes of the old ones is not wanted */
export const forget = (scan) => { if (jobOf(scan)) setJob(scan, null); };

/** Listens for as long as the page is there. onNews(scan) when something changed; there is no job
 *  any more when the splat is in the store. */
export function follow(onNews) {
  news = onNews;
  listen();
}

/** one page of a phone at a time, and to one computer */
function listen(fresh) {
  if (listening) listening.abort();
  if (!news || !load()) return;
  const { signal } = listening = new AbortController();
  away = false;
  navigator.locks.request(KEY, async () => {
    if (signal.aborted || !load()) return;
    const { up, down, me, guest } = load(), got = [];
    const side = await computerSide(down, API_BASE, signal, me);
    const isAway = (is) => {
      if (signal.aborted || is === away) return;
      away = is;
      for (const scan of Object.keys(load()?.jobs || {})) news(+scan);
    };
    if (!fresh) phoneSide(up, me).then((send) => send({ hello: true })).then(() => isAway(false), () => isAway(true));   // it begins again with what was under way
    const take = async ({ scan, part, of, run, ...job }, blob) => {
      isAway(false);
      if (!jobOf(scan)) return;
      if (run) {
        if (!part) got.length = 0;
        got[part] = blob;
        if (part < of - 1) return;
        await keep(scan, run, got);   // when it throws, the last part comes again: the others are still needed
        got.length = 0;
        setJob(scan, null);
        log('server_done', { run: scan, splats: run.splats, minutes: run.minutes });
      } else {
        if (job.state === 'failed') log('server_failed', { run: scan, why: job.why });
        setJob(scan, job);
      }
      news(scan);
      if (!guest || Object.keys(load().jobs).length) return;
      localStorage.removeItem(KEY);   // the place is not needed any more
      return true;
    };
    while (!signal.aborted && load()) await side.receive(take);   // it ends when the server was away for ten minutes
  });
}

/** beside the preview; what the scan had of a link is its link too */
async function keep(scan, run, [thumb, ...sog]) {
  const rec = (await listCaptures()).find((c) => c.created === scan);
  if (!rec) return;   // deleted meanwhile
  const { name, link, spaceId } = runsOf(rec, await listRuns()).best || {}, id = `full_${scan}`, now = Date.now();
  await saveRun({ name, link, spaceId, behind: !!(link || spaceId), ...run, id, scan, full: true, ownSrc: true, photos: rec.files.length, createdAt: now, updatedAt: now, thumb, sog: new Blob(sog) });
  await dropFull(scan, id);
}

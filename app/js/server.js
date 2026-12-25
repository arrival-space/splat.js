// server.js — a computer that trains the scans of this phone: the server of the folder server/
// in the repository, running on a computer of the visitor's.
//
// The phone is connected to it once, by a link of the computer's that is good for one phone
// (index.html#server=…). From then on the two meet at the relay (relay.js) under two secrets
// only they know, one for each direction. The phone sends a scan's photographs, and gets the
// finished splat whenever a page of Splat.js is open: it takes the place of the scan's preview.
import { phoneSide, computerSide, newSecret } from './relay.js';
import { API_BASE } from './arrival.js';
import { listCaptures, listRuns, saveRun, previewId } from './store.js';

const KEY = 'splatjs_server';   // { up, down: the secrets, me, jobs: { [scan]: { state, share } } }
const load = () => JSON.parse(localStorage.getItem(KEY) || 'null');
const save = (s) => localStorage.setItem(KEY, JSON.stringify(s));

export const hasServer = () => !!load();

/** what the server is doing with a scan: { state: 'sending' | 'waiting' | 'solving' | 'training' | 'failed', share, why }, or nothing */
export const jobOf = (scan) => { const s = load(); return s && s.jobs[scan]; };

/** it is not there, or did not work out */
export const canSend = (scan) => { const job = jobOf(scan); return !job || job.state === 'failed' || job.state === 'sending'; };

function setJob(scan, job) {
  const s = load();
  if (job) s.jobs[scan] = job; else delete s.jobs[scan];
  save(s);
}

/** a job in words */
export const sayJob = ({ state, share, why }) => ({
  sending: 'not all of it is on the server', waiting: 'waits on the server', solving: 'the server places the photos',
  training: `on the server ${Math.round(100 * share)} %`, failed: `the server could not make it: ${why}`,
})[state];

/** `code`: from the link */
export async function connect(code) {
  const s = { up: newSecret(), down: newSecret(), me: newSecret(), jobs: {} };
  await (await phoneSide(code))({ connect: s });
  save(s);
}

/** A scan as the store has it, with its name. Done when the server has every photograph. */
export async function sendScan({ created, files, name }, onSent) {
  const { up, me } = load(), send = await phoneSide(up, me);
  setJob(created, { state: 'sending', share: 0 });
  for (const [i, { blob, ...about }] of files.entries()) {
    onSent(i, files.length);
    await send({ scan: created, title: name, i, of: files.length, ...about }, blob);
  }
  if (jobOf(created)?.state === 'sending') setJob(created, { state: 'waiting', share: 0 });   // or it told already
}

/** the photographs changed: what the server makes of the old ones is not wanted */
export const forget = (scan) => { if (jobOf(scan)) setJob(scan, null); };

/** Listens for as long as the page is there. onNews(scan) when something changed; there is no job
 *  any more when the splat is in the store. One page of a phone at a time. */
export function follow(onNews) {
  navigator.locks.request(KEY, async () => {
    const { up, down, me } = load(), got = [];
    const side = await computerSide(down, API_BASE, new AbortController().signal, me);
    phoneSide(up, me).then((send) => send({ hello: true })).catch((e) => console.warn('server', e));   // it begins again with what was under way
    const take = async ({ scan, part, of, run, ...job }, blob) => {
      if (!jobOf(scan)) return;
      if (run) {
        if (!part) got.length = 0;
        got[part] = blob;
        if (part < of - 1) return;
        await keep(scan, run, got.splice(0));
        setJob(scan, null);
      } else setJob(scan, job);
      onNews(scan);
    };
    for (;;) await side.receive(take);   // it ends when the server was away for ten minutes
  });
}

/** in place of the preview; what the scan had of a link stays */
async function keep(scan, run, [thumb, ...sog]) {
  if (!(await listCaptures()).some((c) => c.created === scan)) return;   // deleted meanwhile
  const id = previewId(scan), was = (await listRuns()).find((r) => r.id === id);
  await saveRun({ createdAt: Date.now(), ...was, ...run, id, scan, full: true, updatedAt: Date.now(), thumb, sog: new Blob(sog) });
}

// stats.js — what happens here, for those who build it: the pages opened, the scans and trainings
// with how they ended, and the errors. Read at the dashboard's /splatjs-stats.
//
// Nothing in it says who it was: no cookie, no account, no address, nothing of the photographs.
// A visit is a random number in this tab, and gone with it. Only arrival.space sends it
// (and ?api=dev, for tests): a copy of Splat.js elsewhere tells nobody.
import { API_BASE, hasToken } from './arrival.js';

const Q = new URLSearchParams(location.search);
const ON = location.hostname === 'arrival.space' || Q.get('api') === 'dev';
const AT_ONCE = 15;               // of errors, for one page
const visit = sessionStorage.getItem('splatjs_visit') || crypto.randomUUID();
const page = location.pathname.endsWith('live.html') ? 'scan' : Q.get('space') || Q.get('model') ? 'shared splat' : 'start';
const version = document.querySelector('#ver, .about-ver')?.textContent.split(' ')[0];
const waiting = [];
let timer = 0, errors = 0;

/** what happened, and what is known of it */
export function log(name, data = {}) {
  if (!ON) return;
  waiting.push({ name, ts: Date.now(), data: { visit, page, ...data } });
  timer ||= setTimeout(send, 2000);
}

function send() {
  clearTimeout(timer);
  timer = 0;
  if (waiting.length) fetch(`${API_BASE}/splatjs/events`, { method: 'POST', body: JSON.stringify({ events: waiting.splice(0) }), keepalive: true, credentials: 'omit' }).catch(() => {});
}

const leaving = [];
/** f logs what is cut off when the page goes */
export const onLeave = (f) => leaving.push(f);

const told = new Set();
function error(...what) {
  const e = what.find((x) => x instanceof Error);
  const message = what.map((x) => (x instanceof Error ? `${x.name}: ${x.message}` : String(x))).join(' ').replace(/\?\S+/g, '').slice(0, 300);
  if (told.has(message) || ++errors > AT_ONCE) return;
  told.add(message);
  log('error', { message, version, stack: e && e.stack ? e.stack.replace(/\?[^\s:)]+/g, '').slice(0, 1500) : undefined });
}

if (ON) {
  sessionStorage.setItem('splatjs_visit', visit);
  log('page_view', {
    space: Q.get('space') || undefined, referrer: document.referrer.replace(/[?#].*/, ''), utm_source: Q.get('utm_source') || undefined,
    embed: Q.has('embed') || undefined, signed_in: hasToken(), ua: navigator.userAgent, touch: navigator.maxTouchPoints > 1, lang: navigator.language, screen: `${screen.width}x${screen.height}@${devicePixelRatio}`, version,
  });
  if (!sessionStorage.getItem('splatjs_device')) {
    sessionStorage.setItem('splatjs_device', 1);
    Promise.resolve(navigator.gpu && navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })).catch(() => null).then((a) => log('device', {
      gpu: a ? `${a.info?.vendor || '?'} ${a.info?.architecture || ''}`.trim() : 'no WebGPU', buffer_gb: a ? +(a.limits.maxBufferSize / 2 ** 30).toFixed(2) : undefined, cores: navigator.hardwareConcurrency, memory_gb: navigator.deviceMemory,
    }));
  }
  addEventListener('error', (e) => error(e.error || e.message));
  addEventListener('unhandledrejection', (e) => error(e.reason));
  const was = console.error;
  console.error = (...what) => { was.apply(console, what); error(...what); };   // what the page caught and could not do
  addEventListener('pagehide', () => { for (const f of leaving) f(); send(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) send(); });
}

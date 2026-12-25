// relay.js — a phone's scan to the computer whose QR code it read, for the solve there.
//
// The QR code carries a secret after the #, which no server is told. The two pages encrypt
// with it, and its hash is the code under which arrival.space's server (backend_git
// user_server/scan_relay.js) passes one message at a time from the phone to the computer.
// It keeps nothing and cannot read them.
//
// A message is what is known of it (JSON) and a blob: { hello } when the phone opens the
// scan, then { scan, i, of, name, exif, pose } with each photograph.
//
// server.js uses both sides, for a computer that trains the scans of a phone.
//
// The arrival.space app loads this file too (client_git react-ui vid2-splat/phone-scan.tsx),
// for the QR code in its own window.
import { API_BASE } from './arrival.js';
import { qrSvg } from './qr.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

export const newSecret = () => b64(crypto.getRandomValues(new Uint8Array(16)));

/** the secret as the two use it: the key, and the address they meet at */
async function meeting(secret, me, api) {
  const raw = Uint8Array.from(atob(secret.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const code = [...new Uint8Array(await crypto.subtle.digest('SHA-256', raw)).slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return {
    key: await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
    url: `${api}/scan/relay/${code}?me=${me}`,
  };
}

/** the same phone after a reload, or a second look at the code */
function known(secret) {
  const [of, was] = (localStorage.getItem('splatjs_relay') || '').split(' ');
  const me = of === secret ? was : newSecret();
  localStorage.setItem('splatjs_relay', `${secret} ${me}`);
  return me;
}

/** The phone's side: send(about, blob) is done when the computer has it. It keeps trying for
 *  a minute, and throws when the computer is gone or the code is another phone's. */
export async function phoneSide(secret, me = known(secret)) {
  const { key, url } = await meeting(secret, me, API_BASE);
  return async (about, blob = new Blob()) => {
    const head = new TextEncoder().encode(JSON.stringify(about));
    const plain = await new Blob([new Uint32Array([head.length]), head, blob]).arrayBuffer();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = new Blob([iv, await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain)]);
    for (const end = Date.now() + 60000; ; await sleep(1500)) {
      const status = await fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' } }).then((r) => r.status, () => 0);
      if (status === 200) return;
      if (status === 404 || status === 403 || Date.now() > end) throw new Error(status === 403 ? 'another phone has this code' : 'the computer does not answer');
    }
  };
}

/** The computer's side: open() tells whether the server is there; receive() hands every
 *  message to take(about, blob) until that returns true, the last one. false: the code
 *  expired before a phone read it. */
export async function computerSide(secret, api, signal, me = newSecret()) {
  const { key, url } = await meeting(secret, me, api);
  const ask = (more) => fetch(url + more, { signal });
  return {
    open: () => ask('&wait=0').then((r) => r.ok, () => false),
    async receive(take) {
      for (let got = 0; !signal.aborted;) {
        try {
          const r = await ask(`&got=${got}`);
          got = 0;
          if (r.status === 410) return false;
          if (!r.ok) throw new Error(`relay ${r.status}`);
          if (r.status === 204) continue;
          const data = await r.arrayBuffer();
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, key, data.slice(12));
          const n = new Uint32Array(plain, 0, 1)[0];
          const last = await take(JSON.parse(new TextDecoder().decode(plain.slice(4, 4 + n))), new Blob([plain.slice(4 + n)], { type: 'image/jpeg' }));
          got = 1;
          if (last) {
            await fetch(url, { method: 'DELETE' });
            return true;
          }
        } catch (e) {   // the network, a server restart: the phone sends that one again
          if (signal.aborted) break;
          console.warn('relay', e);
          await sleep(1500);
        }
      }
      return true;
    },
  };
}

/** The whole of it on the computer: a QR code of `page` (live.html), a new one when nobody
 *  reads it for ten minutes, and the photographs of the phone that does, as the last
 *  capture has them: [{ name, blob, exif, pose }]. null: closed (signal), or no server.
 *  onCode(svg, there): there is false when it is only the page, with no way back here. */
export async function scanFromPhone({ page, api = API_BASE, signal, onCode, onPhone, onPhoto }) {
  const files = [];
  let scan = 0, have = 0;
  const take = ({ hello, scan: which, i, of, ...about }, blob) => {
    if (hello) { onPhone(); return false; }
    if (which !== scan) { scan = which; files.length = have = 0; }
    if (!files[i]) have++;
    files[i] = { ...about, blob };
    onPhoto(have, of);
    return have === of;
  };
  for (;;) {
    const secret = newSecret(), to = new URL(page);
    if (api.includes('-dev')) to.searchParams.set('api', 'dev');
    const side = await computerSide(secret, api, signal), there = await side.open();
    if (signal.aborted) return null;
    if (there) to.hash = secret;
    onCode(qrSvg(to.href), there);
    if (!there) return null;
    if (await side.receive(take)) return signal.aborted ? null : files;
  }
}

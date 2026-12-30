// sw.js — makes the app installable, and work without a network.
//
// With a network nothing changes: every request goes there, so a deploy is
// what everybody gets (a stale trainer would be worse than a round-trip).
// Beside that lies one whole copy of the app, for when there is no network.
// It is made from files.json, the list the deploy writes (scripts/app_files.mjs):
// every file with its hash. A new copy takes the unchanged files from the one
// before, and replaces it only when it is complete: never half of two versions.
// Not in it: the avatar's models and the example photos. No list (serve.mjs): no copy.
const LIST = 'files.json', NAME = 'splatjs-app-', root = new URL('./', self.location).href;
const offline = new Set();   // pages that came out of the copy: so does all they ask for

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(clients.claim()));

/** the complete copy, or nothing: the list goes in last */
async function copy() {
  for (const name of await caches.keys()) {
    if (!name.startsWith(NAME)) continue;
    const cache = await caches.open(name);
    if (await cache.match(root + LIST)) return { name, cache };
  }
}

// without the CR bytes: the same file has other line ends when it comes out of another git checkout
const hashOf = async (bytes) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).filter((b) => b !== 13)))].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');

let making = null;
async function makeCopy() {
  const answer = await fetch(root + LIST, { cache: 'no-store' });
  if (!answer.ok) return;
  const list = await answer.clone().json(), name = NAME + list.version, old = await copy();
  if (old && old.name === name) return;
  const had = old ? (await (await old.cache.match(root + LIST)).json()).files : {};
  const cache = await caches.open(name), todo = Object.entries(list.files);
  const take = async () => {
    for (let next; (next = todo.pop());) {
      const [path, hash] = next, url = root + path;
      if (await cache.match(url)) continue;   // an earlier try got this far
      const same = had[path] === hash && await old.cache.match(url);
      if (same) { await cache.put(url, same); continue; }
      const file = await fetch(url, { cache: 'reload' });
      // a deploy going on right now: the next visit tries again
      if (!file.ok || await hashOf(await file.clone().arrayBuffer()) !== hash) throw new Error(`${path} is not what the list says`);
      await cache.put(url, file);
    }
  };
  await Promise.all(Array.from({ length: 6 }, take));
  await cache.put(root + LIST, answer);
  for (const other of await caches.keys()) if (other.startsWith(NAME) && other !== name) await caches.delete(other);
}

// the page asks for it once it is up (js/offline.js)
self.addEventListener('message', (e) => {
  if (e.data !== 'keep') return;
  making ||= makeCopy().catch(() => {}).finally(() => { making = null; });
  e.waitUntil(making);
});

async function fromCopy(request) {
  const kept = await copy(), path = request.url === root ? root + 'index.html' : request.url;
  return kept && kept.cache.match(path, { ignoreSearch: true });
}

async function answer(e) {
  const { request } = e, page = request.mode === 'navigate';
  if (offline.has(e.clientId)) {
    const file = await fromCopy(request);
    if (file) { if (e.resultingClientId) offline.add(e.resultingClientId); return file; }   // a worker's own imports too
  }
  try {
    return await fetch(request);
  } catch (err) {
    const file = await fromCopy(request);
    if (!file) throw err;
    if (page) offline.add(e.resultingClientId);
    return file;
  }
}

self.addEventListener('fetch', (e) => {
  if (e.request.method === 'GET' && e.request.url.startsWith(root)) e.respondWith(answer(e));
});

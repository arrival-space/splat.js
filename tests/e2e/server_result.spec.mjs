// A splat from the server comes in parts. When the phone cannot store it the first time, the relay
// brings the last part again: what is stored then is the whole splat.
import { test, expect } from '@playwright/test';

test('a splat that could not be stored at first is whole when it is', async ({ page }) => {
  const api = /^https:\/\/api-live\.arrival\.space/, cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  // scan_relay.js in short: a message goes to who asks, and again until that says it has it
  const relays = {};
  await page.route(api, async (route) => {
    const q = route.request(), u = new URL(q.url()), code = u.pathname.split('/scan/relay/')[1];
    if (!code) return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ data: { items: [] } }) });
    if (q.method() === 'OPTIONS') return route.fulfill({ status: 200, headers: { ...cors, 'access-control-allow-methods': '*' } });
    const r = relays[code] ||= { posts: [] };
    if (q.method() === 'POST') return r.posts.push({ route, body: q.postDataBuffer() });
    if (u.searchParams.get('got') === '1') r.posts.shift()?.route.fulfill({ status: 200, headers: cors }).catch(() => {});
    for (let i = 0; i < 20 && !r.posts.length; i++) await new Promise((res) => setTimeout(res, 100));
    return route.fulfill(r.posts.length ? { status: 200, headers: cors, body: r.posts[0].body } : { status: 204, headers: cors }).catch(() => {});
  });
  await page.goto('/app/index.html');
  await page.evaluate(async () => {
    const { saveCapture } = await import('/app/js/store.js'), { newSecret } = await import('/app/js/relay.js');
    await saveCapture({ scan: true, created: 1000, files: Array.from({ length: 20 }, (_, i) => ({ name: `scan_${i}.jpg`, blob: new Blob(['x']) })) });
    localStorage.setItem('splatjs_server', JSON.stringify({ up: newSecret(), down: newSecret(), me: newSecret(), jobs: { 1000: { state: 'training', share: 1 } } }));
  });
  await page.reload();
  const stored = await page.evaluate(async () => {
    const put = IDBObjectStore.prototype.put;
    let failed = false;
    IDBObjectStore.prototype.put = function (r, ...key) {
      if (!failed && r && r.id === 'full_1000') { failed = true; throw new DOMException('full', 'QuotaExceededError'); }
      return put.call(this, r, ...key);
    };
    const { phoneSide } = await import('/app/js/relay.js'), { listRuns } = await import('/app/js/store.js');
    const { down, me } = JSON.parse(localStorage.getItem('splatjs_server')), send = await phoneSide(down, me);
    const parts = ['thumb', 'first ', 'second ', 'third'];
    for (const [part, text] of parts.entries()) await send({ scan: 1000, part, of: parts.length, run: part === 3 ? { status: 'finished', splats: 5, recon: {} } : {} }, new Blob([text]));
    const run = (await listRuns()).find((r) => r.id === 'full_1000');
    return { failed, sog: run && await run.sog.text(), thumb: run && run.thumb && await run.thumb.text() };
  });
  expect(stored).toEqual({ failed: true, sog: 'first second third', thumb: 'thumb' });
});

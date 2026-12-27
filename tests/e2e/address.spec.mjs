// While a shared splat is on the screen the page's address is its link, for the browser's own
// Share and a copied address. On arrival.space that is another folder than the page's: what it
// loads and its way home must not follow.
import { test, expect } from '@playwright/test';
import { seedCapture, startCaptureRun } from './helpers.mjs';

const HOME = 'https://arrival.space/splat-js/index.html', LINK = 'https://arrival.space/splat-9_1';

test('the address is the link of the splat that is shown', async ({ page, context, baseURL }) => {
  await context.route(/^https:\/\/(api-live\.arrival\.space|cdn\.test)/, (route) => {
    const q = route.request(), p = new URL(q.url()).pathname, headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const ok = (data) => route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify({ status: 'success', data }) });
    if (p.endsWith('/generate-anonymous-key')) return ok({ apiKey: 'anon' });
    if (p.endsWith('/files/upload')) return ok({ params: { method: 'PUT', url: `https://cdn.test/${q.postDataJSON().file_name}`, headers: {} } });
    if (p.endsWith('/files/upload-complete')) return ok({ resource_key: 'rk' });
    if (p.endsWith('/create-space')) return ok({ space_url: 'https://arrival.space/9_1' });
    return ok({ items: [] });
  });
  // a real splat, made on the test server and handed over
  await seedCapture(page, '?iters=1200');
  await startCaptureRun(page);
  await page.waitForFunction(() => window.__splat.state === 'done' && !window.__splat.saving, null, { timeout: 90_000 });
  await page.click('#controls button:has-text("Compress")');
  await page.waitForFunction(() => window.__splat.sogBlob, null, { timeout: 60_000 });
  const made = await page.evaluate(async () => {
    const [{ sog, recon }] = await (await import('/app/js/store.js')).listRuns();
    return { recon, sog: btoa(Array.from(new Uint8Array(await sog.arrayBuffer()), (v) => String.fromCharCode(v)).join('')) };
  });

  await context.route(/^https:\/\/arrival\.space\//, async (route) => {
    const { pathname } = new URL(route.request().url());
    const res = await route.fetch({ url: baseURL + (/^\/(src|data)/.test(pathname) ? '' : '/app') + pathname.replace('/splat-js', '') });
    await route.fulfill({ response: res, ...(/html/.test(res.headers()['content-type']) ? { body: (await res.text()).replace('<head>', '<head><base href="/splat-js/">') } : {}) });
  });
  await page.goto(HOME);
  await page.evaluate(async ({ recon, sog }) => {
    const { saveRun } = await import('./js/store.js'.replace('.', '/splat-js')), blob = new Blob([Uint8Array.from(atob(sog), (c) => c.charCodeAt(0))]);
    const run = { status: 'finished', splats: 5, iter: 1200, sog: blob, recon };
    await saveRun({ ...run, id: 'run_1', name: 'Kitchen', createdAt: 2000, link: 'https://arrival.space/splat-9_1' });
    await saveRun({ ...run, id: 'run_2', name: 'Garden', createdAt: 1000 });
  }, made);
  await page.reload();
  const names = () => page.evaluate(() => [location.href, document.querySelector('link[rel=canonical]').href, document.title]);
  const own = await names(), view = async (name) => {
    await page.locator('[data-pane="device"] .galname', { hasText: name }).click();
    await page.waitForFunction(() => window.__splat.state === 'done', null, { timeout: 30_000 });
  };

  await view('Kitchen');
  expect(await names()).toEqual([LINK, LINK, 'Kitchen · Splat.js']);
  await page.goBack();
  await expect(page.locator('#start')).toBeVisible();
  expect(await names()).toEqual(own);

  await view('Garden');   // nobody has a link to this one, until it is shared
  expect(await names()).toEqual(own);
  await page.click('#controls button:has-text("Share")');
  await page.click('#sh-go');
  await expect(page.locator('#sh-done')).toBeVisible();
  expect(await names()).toEqual([LINK, LINK, 'Garden · Splat.js']);
  await page.click('#sh-x');
  await Promise.all([page.waitForURL(HOME), page.click('#btn-new')]);
});

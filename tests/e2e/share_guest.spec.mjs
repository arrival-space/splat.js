// A scan is shared from the start page without an account: a space of its own, made with an
// anonymous key and remembered with the scan. Logging in from the card offers the rest.
import { test, expect } from '@playwright/test';

test.use({ viewport: { width: 393, height: 852 }, hasTouch: true });

test('a scan on the start page is shared without a login', async ({ page, context }) => {
  const keys = new Set(), stamps = [];
  await context.route(/^https:\/\/(api-live\.arrival\.space|cdn\.test)/, (route) => {
    const q = route.request(), u = new URL(q.url()), p = u.pathname, headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const json = (o, status = 200) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(o) }), ok = (data) => json({ status: 'success', data });
    const key = (q.headers().authorization || '').slice(7);
    if (q.method() === 'OPTIONS' || u.hostname === 'cdn.test') return route.fulfill({ status: 200, headers, body: '' });
    if (p === '/authorize') return route.fulfill({ contentType: 'text/html', body: `<a href="${u.searchParams.get('redirect_uri')}?code=k&state=${u.searchParams.get('state')}">Log in</a>` });
    if (p === '/register') return json({ client_id: 'c1', redirect_uris: q.postDataJSON().redirect_uris });
    if (p === '/token') return json({ access_token: 'mine' });
    if (p.endsWith('/generate-anonymous-key')) return ok({ apiKey: 'anon' });
    if (p.endsWith('/user/me')) return ok({ id: 1, name: 'Tester' });
    if (/\/files\/|create-space|\/spaces\//.test(p)) keys.add(key);
    if (p.endsWith('/files/upload')) return ok({ params: { method: 'PUT', url: `https://cdn.test/${q.postDataJSON().file_name}?sig=1`, headers: {} } });
    if (p.endsWith('/files/upload-complete')) return ok({ resource_key: 'rk' });
    if (p.endsWith('/create-space')) return ok({ space_url: 'https://arrival.space/9_1?claim=x' });
    if (q.method() === 'PUT') stamps.push({ key, ...q.postDataJSON() });
    return ok({ items: [] });
  });
  await page.goto('/app/index.html');
  await page.evaluate(async () => {
    const { saveCapture, saveRun, previewId } = await import('/app/js/store.js');
    const blob = new Blob(['x']);
    await saveCapture({ scan: true, created: 1000, files: Array.from({ length: 20 }, (_, i) => ({ name: `scan_${i}.jpg`, blob })) });
    await saveRun({ id: previewId(1000), scan: 1000, name: 'Kitchen', status: 'finished', createdAt: 1000, splats: 5, iter: 9, ownSrc: true, sog: blob, recon: { frames: [], cams: [] } });
  });
  await page.reload();
  const item = async (name) => {
    await page.locator('[data-pane="device"] .run-menu').first().click();
    return page.locator('.tilemenu button', { hasText: new RegExp(`^${name}$`) });
  };

  await (await item('Share')).click();
  await expect(page.locator('#sh-priv-row')).toBeHidden();   // Community takes an account
  await expect(page.locator('#sh-hint')).toContainText('Without a login it may be deleted');
  await expect(page.locator('#sh-go')).toHaveText('Get link');
  await page.click('#sh-go');
  await expect(page.locator('#sh-done')).toBeVisible();
  const link = await page.inputValue('#sh-done-url');
  expect(new URL(link).searchParams.get('space')).toBe('9_1');
  expect(stamps).toMatchObject([{ key: 'anon', privacy: 'Link Only', splatjs: { sogUrl: 'https://cdn.test/kitchen.sog' } }]);
  expect([...keys]).toEqual(['anon']);
  expect(context.pages().length).toBe(1);   // no login window

  await page.click('#sh-x');
  await expect(await item('Copy link')).toBeVisible();
  await page.locator('.tilemenu button', { hasText: /^Share$/ }).click();
  const [login] = await Promise.all([context.waitForEvent('page'), page.click('#sh-login')]);
  await login.click('text=Log in');
  await expect(page.locator('#sh-priv-row')).toBeVisible();
  await expect(page.locator('#sh-login')).toHaveCount(0);
  await expect(page.locator('#sh-title')).toHaveValue('Kitchen');
  await page.uncheck('#sh-priv');
  await page.click('#sh-go');
  await expect(page.locator('#sh-done')).toBeVisible();
  expect(new URL(await page.inputValue('#sh-done-url')).searchParams.get('space')).toBe('9_1');
  expect([...keys]).toEqual(['anon', 'mine']);
});

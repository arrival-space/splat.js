// Logging in opens a window that comes back to login.html with a code, and the page that asked
// redeems it. On phones that page may have lost sight of the window, or been loaded anew.
import { test, expect } from '@playwright/test';

async function server(context, cut, refuse) {
  await context.route(/^https:\/\/api-live\.arrival\.space/, (route) => {
    const q = route.request(), u = new URL(q.url()), headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    const json = (o) => route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(o) });
    if (q.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (u.pathname === '/register') return json({ client_id: 'c1', redirect_uris: q.postDataJSON().redirect_uris });
    if (u.pathname === '/token') return json({ access_token: new URLSearchParams(q.postData()).get('code') === 'k' ? 't1' : '' });
    if (u.pathname.endsWith('/user/me')) return json({ status: 'ok', data: { id: 1, name: 'Tester' } });
    if (u.pathname !== '/authorize') return json({ status: 'ok', data: { items: [] } });
    const back = `${u.searchParams.get('redirect_uri')}?${refuse ? 'error=access_denied' : 'code=k'}&state=${u.searchParams.get('state')}`;
    return route.fulfill({ status: 200, contentType: 'text/html', headers: cut ? { 'cross-origin-opener-policy': 'same-origin' } : {}, body: `<a href="${back}">Log in</a>` });
  });
}

for (const cut of [false, true]) {
  test(`login ${cut ? 'when the window lost its opener' : 'in a window'}`, async ({ page, context }) => {
    await server(context, cut);
    await page.goto('/app/index.html');
    const [login] = await Promise.all([context.waitForEvent('page'), page.click('#acct')]);
    await login.click('text=Log in');
    await expect(page.locator('#acct')).toContainText('Tester');
    await expect.poll(() => login.isClosed()).toBe(true);
  });
}

test('login when the page that asked was loaded anew', async ({ page, context }) => {
  await server(context);
  await page.goto('/app/index.html');
  const [login] = await Promise.all([context.waitForEvent('page'), page.click('#acct')]);
  await login.waitForSelector('text=Log in');
  await page.reload();
  await login.click('text=Log in');
  await expect(page.locator('#acct')).toContainText('Tester');
});

test('a login that is refused says so', async ({ page, context }) => {
  await server(context, false, true);
  await page.goto('/app/index.html');
  const [login] = await Promise.all([context.waitForEvent('page'), page.click('#acct')]);
  await login.click('text=Log in');
  await expect(page.locator('body')).toContainText('Sign-in failed: access_denied');
  await expect(page.locator('#acct')).toContainText('Login');
});

// On arrival.space the window must not come back to an address of arrival.space: an iPhone
// opens those in the Arrival.Space app, if it is there, and the login ended in the app. The host
// it comes back to shares no storage with the app's page in Safari, also not through a frame.
test('login on arrival.space, past the iPhone app', async ({ page, context, baseURL }) => {
  const seen = [];
  await context.addInitScript(() => { if (window !== top) Object.defineProperty(window, 'localStorage', { value: { getItem: () => null, setItem() {}, removeItem() {} } }); });
  context.on('page', (p) => p.on('framenavigated', (f) => { if (f === p.mainFrame()) seen.push(new URL(f.url()).hostname); }));
  await context.route(/^https:\/\/arrival\.space\//, async (route) => {
    const { pathname } = new URL(route.request().url());
    const res = await route.fetch({ url: baseURL + (pathname.startsWith('/src') ? '' : '/app') + pathname.replace('/splat-js', '') });
    const type = res.headers()['content-type'];
    await route.fulfill({ response: res, ...(/html/.test(type) ? { body: (await res.text()).replace('<head>', '<head><base href="/splat-js/">') } : {}) });
  });
  await context.route('https://ugc.arrival.space/splatjs/login.html*', async (route) => route.fulfill({ response: await route.fetch({ url: `${baseURL}/app/login.html` }) }));
  await server(context);
  await page.goto('https://arrival.space/splat-js/index.html');
  const [login] = await Promise.all([context.waitForEvent('page'), page.click('#acct')]);
  await login.click('text=Log in');
  await expect(page.locator('#acct')).toContainText('Tester');
  await expect.poll(() => login.isClosed()).toBe(true);
  expect(seen).toContain('ugc.arrival.space');
  expect(seen).not.toContain('arrival.space');
});

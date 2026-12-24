// Logging in opens a window that comes back to the app with a code. On phones that window
// may no longer know the page that opened it: it used to show the app, logged out.
import { test, expect } from '@playwright/test';

for (const cut of [false, true]) {
  test(`login ${cut ? 'when the window lost its opener' : 'in a window'}`, async ({ page, context }) => {
    await context.route(/^https:\/\/api-live\.arrival\.space/, (route) => {
      const q = route.request(), u = new URL(q.url()), headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
      const json = (o) => route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify(o) });
      if (q.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (u.pathname === '/register') return json({ client_id: 'c1', redirect_uris: q.postDataJSON().redirect_uris });
      if (u.pathname === '/token') return json({ access_token: new URLSearchParams(q.postData()).get('code') === 'k' ? 't1' : '' });
      if (u.pathname.endsWith('/user/me')) return json({ status: 'ok', data: { id: 1, name: 'Tester' } });
      if (u.pathname !== '/authorize') return json({ status: 'ok', data: { items: [] } });
      const back = `${u.searchParams.get('redirect_uri')}?code=k&state=${u.searchParams.get('state')}`;
      return route.fulfill({ status: 200, contentType: 'text/html', headers: cut ? { 'cross-origin-opener-policy': 'same-origin' } : {}, body: `<a href="${back}">Log in</a>` });
    });
    await page.goto('/app/index.html');
    const [login] = await Promise.all([context.waitForEvent('page'), page.click('#acct')]);
    await login.click('text=Log in');
    await expect(page.locator('#acct')).toContainText('Tester');
    await expect.poll(() => login.isClosed()).toBe(true);
  });
}

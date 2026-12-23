// A scene shared before, trained again from its own photographs: Share offers
// to update it. The space keeps its link, its privacy and where the splat
// stands; no second space appears, and what somebody wrote about it stays.
import { test, expect } from '@playwright/test';
import { seedCapture, startCaptureRun } from './helpers.mjs';

const SPACE = '42485456_3665';
const OLD = { version: 1, sogUrl: 'https://cdn.test/42485456/old_dorsch.sog', splats: 1000, pin: 7 };

test('a retrained scene updates its share instead of making a new one', async ({ page }) => {
  const calls = [];
  await page.route(/api-live\.arrival\.space/, async (route) => {
    const req = route.request(), url = req.url(), method = req.method();
    const json = (o) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (method !== 'GET') calls.push({ method, path: new URL(url).pathname.replace('/api/v1', ''), body: JSON.parse(req.postData() || '{}') });
    if (/\/user\/me$/.test(url)) return json({ status: 'ok', data: { id: '42485456', name: 'Tester' } });
    if (/\/splatjs\/mine$/.test(url)) return json({ status: 'ok', data: { items: [
      { id: '42485456_1', title: 'Another', privacy: 'Open', splatjs: OLD },
      { id: SPACE, title: 'Dorsch', privacy: 'Link Only', splatjs: OLD }] } });
    if (/\/splatjs\/gallery/.test(url)) return json({ status: 'ok', data: { items: [], nextBefore: null } });
    if (/\/files\/upload$/.test(url)) return json({ status: 'ok', data: { params: { method: 'PUT', url: 'https://cdn.test/f?sig=1', headers: {} } } });
    if (/\/files\/upload-complete$/.test(url)) return json({ status: 'ok', data: { resource_key: 'rk', url: 'https://cdn.test/new.bin' } });
    if (/\/entities\?/.test(url)) return json({ status: 'ok', data: { entities: [
      { entity_id: 'gate', entity_data: { title: '' } },
      { entity_id: 'user-model-old', entity_data: {
        glbUrl: 'https://other-cdn.test/42485456/old_dorsch.sog', collisionUrl: 'https://cdn.test/old_collision.glb',
        position: { x: 0, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 180 }, scale: 3 } }] } });
    if (method === 'GET' && url.endsWith(`/spaces/${SPACE}`)) return json({ status: 'ok', data: { data: { splatjs: OLD, roomDescription: 'Our house, 1998' } } });
    return json({ status: 'ok', data: {} });
  });
  await page.route(/cdn\.test/, (route) => route.fulfill({ status: 200, body: '' }));

  await seedCapture(page, '?iters=1200');
  await page.evaluate(() => localStorage.setItem('arrival_token:https://api-live.arrival.space', 'test-token'));
  await startCaptureRun(page);
  await page.evaluate((id) => { window.__splat.sourceSpace = id; }, SPACE);   // as Train on the shared scene leaves it
  await page.waitForFunction(() => window.__splat.state === 'done', null, { timeout: 240_000 });

  await page.click('.exportwrap button');
  await expect(page.locator('#sh-into')).toHaveValue(SPACE);
  await expect(page.locator('#sh-title')).toHaveValue('Dorsch');
  await expect(page.locator('#sh-go')).toHaveText('Update');
  await expect(page.locator('#sh-priv-row')).toBeHidden();
  // and it is a choice: a new scene is one pick away
  await page.selectOption('#sh-into', '');
  await expect(page.locator('#sh-go')).toHaveText('Share');
  await expect(page.locator('#sh-priv-row')).toBeVisible();
  await page.selectOption('#sh-into', SPACE);

  calls.length = 0;
  await page.click('#sh-go');
  await expect(page.locator('#sh-done')).toBeVisible({ timeout: 120_000 });
  await expect(page.locator('#upcard > b')).toHaveText('Dorsch is updated');
  expect(await page.inputValue('#sh-done-url')).toContain(`?space=${SPACE}`);

  expect(calls.filter((c) => /create-space|update-privacy/.test(c.path))).toEqual([]);
  const model = calls.find((c) => c.path === `/spaces/${SPACE}/entities` && c.body.entity_id === 'user-model-old');
  expect(model.body).toEqual({ resource_key: 'rk', entity_id: 'user-model-old',
    entity_data: { position: { x: 0, y: 2, z: 0 }, rotation: { x: 0, y: 0, z: 180 }, scale: 3 } });
  const stamp = calls.find((c) => c.method === 'PUT' && c.path === `/spaces/${SPACE}`).body;
  expect(stamp).toMatchObject({ title: 'Dorsch', splatjs: { sogUrl: 'https://cdn.test/new.bin', pin: 7 } });
  expect(stamp.splatjs.splats).not.toBe(1000);
  expect(stamp).not.toHaveProperty('privacy');
  expect(stamp).not.toHaveProperty('description');
  // the new splat first, then what the wall says about it
  expect(calls.indexOf(model)).toBeLessThan(calls.findIndex((c) => c.method === 'PUT'));
  // the intro flight stands where the splat does
  expect(calls.some((c) => c.body.entity_id === `user-model-introcam-${SPACE}`)).toBe(true);
});

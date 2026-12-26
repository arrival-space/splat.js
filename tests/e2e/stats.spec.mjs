// the statistics (app/js/stats.js): what is told of a visit and a training, and that a copy of the app elsewhere tells nothing
import { test, expect } from '@playwright/test';
import { seedCapture, startCaptureRun } from './helpers.mjs';

async function listen(page) {
  const got = [];
  await page.route('**/splatjs/events', (r) => { got.push(...r.request().postDataJSON().events); return r.fulfill({ json: { status: 'ok' } }); });
  return got;
}
const named = (got, name) => got.filter((e) => e.name === name).map((e) => e.data);

test('a visit, an error once, and a training that is left', async ({ page }) => {
  const got = await listen(page);
  await page.goto('/app/index.html?api=dev');
  await page.evaluate(() => { for (let i = 0; i < 3; i++) console.error('could not', new Error('do it')); Promise.reject(new TypeError('nobody waits for this')); });
  await expect.poll(() => named(got, 'error').length).toBe(2);
  expect(named(got, 'error').map((e) => e.message)).toEqual(['could not Error: do it', 'TypeError: nobody waits for this']);
  const [view] = named(got, 'page_view');
  expect(view.page).toBe('start');
  expect(view.ua).toContain('Chrome');
  expect(new Set(got.map((e) => e.data.visit)).size).toBe(1);

  page.on('dialog', (d) => d.accept());
  const flat = async (i) => ({ name: `f${i}.png`, mimeType: 'image/png', buffer: await page.screenshot({ clip: { x: i, y: 0, width: 320, height: 240 } }) });
  await page.setInputFiles('input[type=file][multiple]', [await flat(0), await flat(1), await flat(2)]);
  await page.locator('#btn-go').click();
  await expect.poll(() => named(got, 'train_start').length).toBe(1);
  const [run] = named(got, 'train_start');
  expect(run).toMatchObject({ source: 'photos', photos: 3 });
  await expect.poll(async () => { await page.goto('about:blank'); return got.filter((e) => /train_(left|failed)/.test(e.name)).map((e) => e.data.run); }).toEqual([run.run]);
});

test('a training from its start to its end', async ({ page }) => {
  const got = await listen(page);
  await seedCapture(page, '?iters=2000&api=dev');
  await startCaptureRun(page);
  await expect.poll(() => named(got, 'train_done').length, { timeout: 120_000 }).toBe(1);
  const run = got.filter((e) => e.name.startsWith('train_'));
  const progress = run.filter((e) => e.name === 'train_progress');   // four, or fewer where the training is that fast
  expect(run.map((e) => e.name.slice(6))).toEqual(['start', 'solved', ...progress.map(() => 'progress'), 'done']);
  expect(progress.at(-1).data.share).toBe(1);
  expect(new Set(run.map((e) => e.data.run)).size).toBe(1);
  expect(run[1].data.placed).toBe(12);
  expect(run.at(-1).data.splats).toBeGreaterThan(1000);
});

test('elsewhere nothing is sent', async ({ page }) => {
  const got = await listen(page);
  await page.goto('/app/index.html');
  await page.evaluate(() => console.error('x'));
  await page.waitForTimeout(2500);
  expect(got).toEqual([]);
});

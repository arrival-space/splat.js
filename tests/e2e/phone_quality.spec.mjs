// The phone's Standard: up to 960 px, the first half on small copies, and more splats than the old
// 480 px run had. A phone that saved the old Standard gets the new one; a chosen Draft stays.
import { test, expect, devices } from '@playwright/test';
import { seedCapture, startCaptureRun } from './helpers.mjs';

const { defaultBrowserType, ...iphone } = devices['iPhone 14'];
test.use({ ...iphone });

const old = { v: 2, res: 480, feat: 0, buf: 1, sh: 0, iters: 8000, splats: 0, lod: false, mcmc: false, solve: 'quick' };
const settings = (page) => page.evaluate(() => { const { v, res, sh, iters } = window.__splat.settings; return [v, res, sh, iters, document.getElementById('set-q').value]; });

test('settings: new phone, saved old Standard, chosen Draft', async ({ page }) => {
  await page.goto('/app/');
  expect(await settings(page)).toEqual([3, 960, 1, 8000, 'standard']);
  await page.evaluate((s) => localStorage.setItem('splatjs_settings', JSON.stringify(s)), old);
  await page.reload();
  expect(await settings(page)).toEqual([3, 960, 1, 8000, 'standard']);
  await page.evaluate((s) => localStorage.setItem('splatjs_settings', JSON.stringify({ ...s, iters: 10000 })), old);
  await page.reload();
  expect(await settings(page)).toEqual([3, 480, 0, 10000, 'draft']);
});

test('a phone run: small copies first, then the full size', async ({ page }) => {
  await seedCapture(page, '?iters=2000');
  await startCaptureRun(page);
  await page.waitForFunction(() => window.__splat.state === 'done', null, { timeout: 240_000 });
  const r = await page.evaluate(() => { const { session: s, iter, psnrTrain, splats } = window.__splat, t = s.trainer, m = t.camMeta[0]; return { iter, psnrTrain, splats, size: Math.max(m.w, m.h), small: m.small && Math.max(m.small.w, m.small.h), until: t.smallUntil, grow: t.opts.growRate, sh: t.shDeg, saved: 'startSmall' in s.opts.trainer }; });
  expect(r.psnrTrain).toBeGreaterThan(20);
  expect(r.size).toBeLessThanOrEqual(960);
  if (r.size > 576) expect([r.small, r.until]).toEqual([480, 1000]);
  expect([r.grow, r.sh, r.saved]).toEqual([0.15, 1, false]);
  console.log(JSON.stringify(r));
});

// clean up (app/js/clean.js, sog_cut.js): what is deleted is gone from the stored splat, the rest is as it was, and everything can come back
import { test, expect } from '@playwright/test';
import { seedCapture, startCaptureRun } from './helpers.mjs';

const stored = (page) => page.evaluate(async () => {
  const { listRuns } = await import('/app/js/store.js'), { readSog } = await import('/app/js/sog_cut.js'), [r] = await listRuns();
  const { n, xyz } = await readSog(r.sog);
  return { n, splats: r.splats, size: r.sog.size, sum: xyz.reduce((a, x) => a + x, 0), before: r.clean && r.clean.sog.size, gone: r.clean && r.clean.marks.filter((m) => m).length };
});
const open = async (page) => { await page.locator('.cbtn', { hasText: 'Clean up' }).click(); await page.locator('.cl-panel').waitFor(); };
const done = async (page) => { await page.locator('.cl-done').click(); await page.locator('.clean').waitFor({ state: 'detached' }); await page.locator('.cbtn', { hasText: 'Clean up' }).waitFor(); };

test('a trained splat is cleaned up, saved, and restored another time', async ({ page }) => {
  page.on('dialog', (d) => d.accept());
  await seedCapture(page, '?iters=2000');
  await startCaptureRun(page);
  await page.waitForFunction(() => window.__splat.state === 'done', null, { timeout: 120_000 });
  await open(page);
  const all = await stored(page);

  await page.locator('[data-tool="box"]').click();
  const { x, y, width: w, height: h } = await page.locator('.cl-over').boundingBox();
  const box = async () => {
    await page.mouse.move(x + w * 0.4, y + h * 0.2);
    await page.mouse.down();
    await page.mouse.move(x + w * 0.6, y + h * 0.5, { steps: 4 });
    await page.mouse.up();
    return +(await page.locator('.cl-n').innerText()).replace(/\D/g, '');
  };
  await page.locator('.cl-through').click();   // only what is in front
  const front = await box();
  await page.locator('.cl-none').click();
  await page.locator('.cl-through').click();
  const picked = await box();
  expect(front).toBeLessThan(picked);
  // what was behind is in front once that is deleted, from the same view too
  await page.locator('.cl-none').click();
  await page.locator('.cl-through').click();
  await box();
  await page.locator('.cl-del').click();
  const next = await box();
  expect(next).toBeGreaterThan(0);
  await page.locator('.cl-all').click();
  await page.locator('.cl-through').click();
  expect(await box()).toBe(picked);
  expect(picked).toBeGreaterThan(100);
  await page.locator('.cl-del').click();
  await page.locator('.cl-undo').click();
  expect(await page.locator('.cl-n').innerText()).toContain('selected');
  await page.locator('.cl-redo').click();
  await done(page);
  const less = await stored(page);
  expect(less).toMatchObject({ n: all.n - picked, splats: all.n - picked, before: all.size, gone: picked });

  await page.reload();
  await page.locator('[data-pane="device"] .galtile', { hasText: 'splats' }).click();
  await open(page);
  await page.locator('.cl-all').click();
  await done(page);
  expect(await stored(page)).toEqual({ ...all, splats: all.n, before: null, gone: null });
});

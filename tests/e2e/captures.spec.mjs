// A scan exists nowhere but on the device that made it: the next one, or photographs
// picked later, must not take its place. Picked photographs replace each other.
import { test, expect } from '@playwright/test';

test('every scan is kept until it is deleted', async ({ page }) => {
  await page.route(/api-live\.arrival\.space/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'success', data: { items: [] } }) }));
  await page.goto('/app/index.html');
  await page.evaluate(async () => {
    const { saveCapture } = await import('/app/js/store.js');
    const files = (n) => Array.from({ length: n }, (_, i) => ({ name: `scan_${i}.jpg`, blob: new Blob(['x'], { type: 'image/jpeg' }) }));
    await saveCapture({ scan: true, created: 1000, files: files(20) });
    await saveCapture({ scan: true, created: 2000, files: files(30) });
    await saveCapture({ scan: true, created: 2000, files: files(35) });   // the same scan, walked on
    await saveCapture({ created: 3000, files: files(4) });
    await saveCapture({ created: 4000, files: files(5) });
  });
  await page.reload();
  const names = page.locator('[data-pane="device"] .galname');
  await expect(names).toHaveText(['5 photos', 'Scan · 35 photos', 'Scan · 20 photos']);

  await page.locator('[data-pane="device"] .run-menu').nth(1).click();
  await page.locator('.tilemenu .danger').click();
  await page.locator('.tilemenu .armed').click();
  await expect(names).toHaveCount(2);
  await page.reload();
  await expect(names).toHaveText(['5 photos', 'Scan · 20 photos']);
});

test('a scan is shown with its preview, which goes when the scan goes', async ({ page }) => {
  await page.route(/api-live\.arrival\.space/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'success', data: { items: [] } }) }));
  await page.goto('/app/index.html');
  await page.evaluate(async () => {
    const { saveCapture, saveRun, previewId } = await import('/app/js/store.js');
    const blob = new Blob(['x']), files = Array.from({ length: 20 }, (_, i) => ({ name: `scan_${i}.jpg`, blob }));
    await saveCapture({ scan: true, created: 1000, files });
    await saveRun({ id: previewId(1000), scan: 1000, name: 'Kitchen', status: 'finished', createdAt: 1000, splats: 5, frames: 20, ownSrc: true, sog: blob, recon: {} });
    // runs are kept to the newest twelve; a preview is not one of them
    for (let i = 0; i < 13; i++) await saveRun({ id: `run_${i}`, name: `Run ${i}`, status: 'finished', createdAt: 2000 + i, splats: 5, ownSrc: true, sog: blob, recon: {} });
  });
  await page.reload();
  const names = page.locator('[data-pane="device"] .galname');
  await expect(names).toHaveCount(13);
  await expect(names.first()).toHaveText('Kitchen');

  await page.locator('[data-pane="device"] .run-menu').first().click();
  await expect(page.locator('.tilemenu button').first()).toHaveText('View');
  await page.locator('.tilemenu .danger').click();
  await page.locator('.tilemenu .armed').click();
  await expect(names).toHaveCount(12);
  expect(await page.evaluate(async () => (await (await import('/app/js/store.js')).listRuns()).filter((r) => r.scan).length)).toBe(0);
});

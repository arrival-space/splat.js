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

test('a scan keeps its preview and its full training, and shows the full one', async ({ page }) => {
  await page.route(/api-live\.arrival\.space/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'success', data: { items: [] } }) }));
  await page.goto('/app/index.html');
  const store = (what, arg) => page.evaluate(async ([what, arg]) => {
    const { saveCapture, saveRun, dropFull, listRuns, previewId } = await import('/app/js/store.js');
    const blob = new Blob(['x']), run = (r) => saveRun({ scan: 1000, name: 'Kitchen', createdAt: 1000, splats: 5, ownSrc: true, recon: {}, ...r });
    const files = (n) => Array.from({ length: n }, (_, i) => ({ name: `scan_${i}.jpg`, blob }));
    if (what === 'photos') await saveCapture({ scan: true, created: 1000, files: files(arg) });
    if (what === 'preview') await run({ id: previewId(1000), status: 'finished', sog: blob });
    if (what === 'full') await run({ status: 'finished', full: true, photos: 20, state: blob, ...arg });
    if (what === 'drop') await dropFull(1000, arg);
    return (await listRuns()).map((r) => r.id).sort();
  }, [what, arg]);
  const state = page.locator('[data-scan="1000"] .galstate'), menu = async () => {
    await page.reload();
    await page.locator('[data-scan="1000"] .run-menu').click();
    return page.locator('.tilemenu button').allTextContents();
  };
  await store('photos', 20);
  await store('preview');
  expect(await menu()).toEqual(expect.arrayContaining(['View', 'Train full quality', 'Share']));

  await store('full', { id: 'run_1' });
  expect((await menu()).slice(0, 3)).toEqual(['View full quality', 'View preview', 'Train again']);
  await expect(state).toHaveText('full quality');
  await store('full', { id: 'run_2', status: 'training', iter: 300, maxIters: 1000, createdAt: 2000 });
  expect(await menu()).toContain('Go on training');
  await expect(state).toHaveText('full quality paused at 30 %');
  expect(await store('drop', 'run_1')).toEqual(['run_1', 'scan_1000']);

  // photographs came in since: the new preview shows more than the full training does
  await store('photos', 25);
  expect((await menu()).slice(0, 2)).toEqual(['View preview', 'View full quality']);
});

test('Train new takes the photos the run was made of, not the newest ones', async ({ page }) => {
  await page.route(/api-live\.arrival\.space/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'success', data: { items: [] } }) }));
  await page.goto('/app/index.html');
  await page.evaluate(async () => {
    const { saveCapture, saveRun } = await import('/app/js/store.js');
    const png = await (await fetch('/data/synthetic/synthetic_00.png')).blob();
    const files = (name, n) => Array.from({ length: n }, (_, i) => ({ name: `${name}_${i}.png`, blob: png }));
    const run = (r) => saveRun({ status: 'training', splats: 5, iter: 300, maxIters: 1000, ownSrc: true, ...r });
    await saveCapture({ created: 1000, files: files('IMG', 4) });
    await saveCapture({ scan: true, created: 2000, files: files('scan', 20) });
    await saveCapture({ scan: true, created: 3000, files: files('scan', 30) });
    await run({ id: 'photos', name: 'Of the photos', createdAt: 4000 });
    await run({ id: 'gone', name: 'Of photos picked before', createdAt: 500 });
    await run({ id: 'figure', name: 'Avatar of the first scan', capture: 2000, createdAt: 5000 });
  });
  await page.reload();
  const trainNew = async (name) => {
    await page.locator('[data-pane="device"] .galtile', { hasText: name }).locator('.run-menu').click();
    await page.locator('.tilemenu button', { hasText: /^Train$/ }).click();
    await page.waitForFunction(() => (window.__splat.preset && window.__splat.preset.files) || document.body.textContent.includes('no longer stored'));
    const n = await page.evaluate(() => (window.__splat.preset && window.__splat.preset.files || []).length);
    await page.goto('/app/index.html');
    return n;
  };
  expect.soft(await trainNew('Of the photos')).toBe(4);
  expect.soft(await trainNew('Of photos picked before')).toBe(0);
  expect.soft(await trainNew('Avatar of the first scan')).toBe(20);
});

test('a full training that could not be kept leaves the one before', async ({ page }) => {
  await page.route(/api-live\.arrival\.space/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'success', data: { items: [] } }) }));
  await page.goto('/app/?iters=600');
  await page.evaluate(async () => {
    const { saveCapture, saveRun } = await import('/app/js/store.js');
    const files = await Promise.all(Array.from({ length: 12 }, async (_, i) => ({ name: `scan_${i}.png`, blob: await (await fetch(`/data/synthetic/synthetic_${String(i).padStart(2, '0')}.png`)).blob() })));
    await saveCapture({ scan: true, created: 1000, files });
    await saveRun({ id: 'before', scan: 1000, full: true, photos: 12, name: 'Kitchen', status: 'finished', createdAt: 1000, splats: 5, ownSrc: true, state: new Blob(['x']), recon: {} });
  });
  await page.reload();
  await page.locator('[data-scan="1000"] .run-menu').click();
  await page.locator('.tilemenu button', { hasText: 'Train again' }).click();
  await page.waitForFunction(() => { const b = document.getElementById('btn-go'); return b && !b.disabled && window.__splat.state === 'ready'; });
  await page.evaluate(() => document.getElementById('btn-go').click());
  await page.waitForFunction(() => window.__splat.state === 'train' && window.__splat.session, null, { timeout: 120_000 });
  await page.evaluate(() => { window.__splat.session.exportRawState = async () => { throw new Error('out of memory'); }; });
  await page.waitForFunction(() => /could not keep|saved/.test((window.__splat.flash && window.__splat.flash.text) || document.body.textContent), null, { timeout: 120_000 });
  await page.waitForTimeout(500);
  expect(await page.evaluate(async () => (await (await import('/app/js/store.js')).listRuns()).map((r) => r.id))).toContain('before');
  expect(await page.evaluate(() => document.body.textContent)).toContain('could not keep the result');
});

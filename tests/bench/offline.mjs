// offline.mjs — the built app without a network, in a real browser (app/sw.js, scripts/app_files.mjs).
//   node scripts/deploy_live.mjs --dry-run --no-data && node tests/bench/offline.mjs [folder of photos]
// Serves dist/ the way the live site does, then takes the server away.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';

const PHOTOS = process.argv[2] || 'data/dorsch', PORT = 8797, HOST = `http://localhost:${PORT}`, APP = HOST + '/splat-js/index.html';
const work = mkdtempSync(join(tmpdir(), 'splatjs-offline-')), dist = join(work, 'site');
cpSync('dist/splat-js-live', dist, { recursive: true });
// as it comes out of the client release's checkout: other line ends than when the list was made
for (const f of ['js/app.js', 'js/store.js', 'src/index.js', 'css/app.css', 'index.html']) { const s = readFileSync(join(dist, f), 'utf8'); writeFileSync(join(dist, f), s.includes('\r\n') ? s.replaceAll('\r\n', '\n') : s.replaceAll('\n', '\r\n')); }
const TYPE = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
let asked = [], server;
const up = () => new Promise((ok) => {
  server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, HOST).pathname);
    if (path === '/splat-js/') { res.writeHead(301, { location: '/splat-js' }); res.end(); return; }   // as CloudFront does
    const file = join(dist, path === '/splat-js' ? 'index.html' : path.replace('/splat-js/', ''));
    asked.push(path);
    if (!path.startsWith('/splat-js') || !existsSync(file)) { res.writeHead(403); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPE[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(readFileSync(file));
  }).listen(PORT, ok);
});
const down = () => new Promise((ok) => { server.close(ok); server.closeAllConnections(); });
let bad = 0;
const check = (what, ok, more = '') => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${more ? `  (${more})` : ''}`); };
const open = () => chromium.launchPersistentContext(join(work, 'browser'), {
  channel: 'chrome', headless: true, viewport: { width: 430, height: 860 }, permissions: ['camera'],
  args: ['--enable-unsafe-webgpu', '--use-angle=d3d11', '--ignore-gpu-blocklist', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const copyOf = (p) => p.evaluate(async () => { for (const n of await caches.keys()) { const c = await caches.open(n), l = await c.match(new URL('files.json', document.baseURI).href); if (l) return { version: (await l.json()).version, files: (await c.keys()).length, all: (await caches.keys()).length }; } return null; });
const waitCopy = async (p, version) => { const t = Date.now(); for (;;) { const c = await copyOf(p); if (c && c.version === version) return { ...c, s: ((Date.now() - t) / 1000).toFixed(0) }; if (Date.now() - t > 60000) return null; await p.waitForTimeout(300); } };
const list = () => JSON.parse(readFileSync(join(dist, 'files.json'), 'utf8'));
const errors = [];
const watch = (p) => { p.on('pageerror', (e) => errors.push(String(e).slice(0, 160))); return p; };
const photos = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).slice(0, 14).map((f) => join(PHOTOS, f));
const scan = async (p) => {
  await p.setInputFiles('#file-input', photos); await p.waitForSelector('#btn-go', { state: 'visible' }); await p.waitForTimeout(1500); await p.click('#btn-go');
  for (let t = 0; t < 150; t++) { await p.waitForTimeout(1000); const s = await p.evaluate(() => (document.getElementById('failcard') ? 'failed' : window.__splat.state)); if (s === 'done' || s === 'failed') return s; }
  return 'too long';
};

await up();
let ctx = await open(), p = watch(await ctx.newPage());

// 1 somebody who opened a link does not get the whole app; without a network the message says so
await p.goto(APP + '?iters=600&space=none'); await p.waitForTimeout(8000);
check('opened by a link: no copy', !(await copyOf(p)));
await p.goto(APP + '?iters=600'); await p.waitForTimeout(1500); await ctx.setOffline(true); await down();
check('no copy, no network: the scan stops', await scan(p) === 'failed');
const card = await p.evaluate(() => document.getElementById('failcard').innerText);
check('and says it is the connection', /^No connection/.test(card) && !/sideways/.test(card), card.split('\n')[0]);
await p.screenshot({ path: 'scratch/offline_message.png' });

// 2 the copy, from the address people type (it lies beside the worker's folder)
await up(); await ctx.setOffline(false);
await p.goto(HOST + '/splat-js'); const one = await waitCopy(p, list().version);
check('the copy is complete', one && one.files === Object.keys(list().files).length + 1, one && `${one.files} entries, ${one.s} s`);

// 2b the network goes away in the middle of a scan
await p.goto(APP + '?iters=600'); await p.waitForTimeout(1000);
const running = scan(p); await p.waitForFunction(() => window.__splat.state === 'prep'); await ctx.setOffline(true); await down();
check('the network goes away during a scan: it goes on', await running === 'done');
await up(); await ctx.setOffline(false);

// 3 closed, the network gone, opened again: everything from the copy
await ctx.close(); await down(); ctx = await open(); await ctx.setOffline(true); p = watch(await ctx.newPage());
check('opens without a network', await p.goto(APP + '?iters=600').then(() => true, () => false));
await p.waitForTimeout(2000);
check('its own typefaces', await p.evaluate(async () => { await document.fonts.ready; return ['Archivo', 'Bricolage Grotesque', 'Spline Sans Mono'].every((f) => [...document.fonts].some((x) => x.family.includes(f) && x.status === 'loaded')); }), await p.evaluate(() => [...document.fonts].filter((x) => x.status === 'loaded').map((x) => x.family).join(', ')));
await p.screenshot({ path: 'scratch/offline_home.png' });
check('a whole scan without a network', await scan(p) === 'done'); await p.waitForTimeout(4000);
await p.screenshot({ path: 'scratch/offline_done.png' });
for (const m of ['js/clean.js', 'js/sog.js', 'js/pcview.js', 'js/share.js', 'vendor/splat-transform.bundle.mjs']) check(`${m} is there`, await p.evaluate((u) => import(new URL(u, document.baseURI).href).then(() => true, () => false), m));
const stored = await p.evaluate(async () => (await (await import(new URL('js/store.js', document.baseURI).href)).listRuns()).map((r) => r.status));
check('the splat is kept', stored.includes('finished'), stored.join(', '));
await p.close(); p = watch(await ctx.newPage()); await p.goto(APP); await p.waitForTimeout(2000);
check('and still there when opened again', await p.evaluate(async () => (await (await import(new URL('js/store.js', document.baseURI).href)).listRuns()).length > 0));

// 4 filming, with the browser's test camera
await p.goto(HOST + '/splat-js/live.html'); await p.waitForTimeout(1500); await p.click('#go'); await p.waitForTimeout(9000);
const said = await p.evaluate(() => ({ say: document.getElementById('say').textContent, err: document.getElementById('err')?.textContent }));
check('filming starts without a network', !/did not load|failed|Cannot/.test(said.say + said.err), said.say.slice(0, 80));
await p.screenshot({ path: 'scratch/offline_live.png' });
await ctx.close();

// 5 a new version: fresh page at once, only what changed is fetched again
await up(); const l = list(), file = join(dist, 'js/tips.js'), hash = (b) => createHash('sha256').update(b.filter((x) => x !== 13)).digest('hex').slice(0, 16);
writeFileSync(file, readFileSync(file, 'utf8') + '\n// new\n'); l.files['js/tips.js'] = hash(readFileSync(file)); l.version = hash(Buffer.from(JSON.stringify(l.files))); writeFileSync(join(dist, 'files.json'), JSON.stringify(l));
ctx = await open(); p = watch(await ctx.newPage()); await p.goto(APP); await p.waitForTimeout(3000); asked = [];
const two = await waitCopy(p, l.version); check('a new version takes the place of the old copy', two && two.all === 1, two && `${two.s} s`);
check('and only what changed was loaded for it', asked.filter((a) => !/files\.json$/.test(a)).length <= 2, asked.join(' ').slice(0, 160));

// 6 a deploy that is not finished: the list names a file that is not up yet
l.files['js/tips.js'] = '0000000000000000'; l.version = 'halfway'; writeFileSync(join(dist, 'files.json'), JSON.stringify(l));
await p.goto(APP); await p.waitForTimeout(8000); const three = await copyOf(p);
check('half a deploy: the good copy stays', three && three.version === two.version);
await ctx.close(); await down(); ctx = await open(); await ctx.setOffline(true); p = watch(await ctx.newPage());
check('and still opens without a network', await p.goto(APP).then(() => true, () => false));
await ctx.close();
check('no errors on the page', !errors.length, [...new Set(errors)].join(' | ').slice(0, 300));
console.log(bad ? `${bad} FAILED` : 'all passed');
process.exit(bad ? 1 : 0);

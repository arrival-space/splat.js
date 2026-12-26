// run.mjs — the server that trains the scans of connected phones on this computer.
//
//   node server/run.mjs             runs it; the first time it prints a link to connect a phone
//   node server/run.mjs --connect   … and a link for one more phone
//   node server/run.mjs --public    … and trains the scans of anybody who asks, after those of
//                                   its own phones. The relay takes only workers it knows: the
//                                   id this prints has to be in its list (backend_git scan_relay.js)
//   --cycles=100000                 longer than the usual 40000
//
// It only goes out, to the relay of arrival.space, and nothing on this computer can be reached
// from outside. Photographs and splats come and go encrypted with secrets that only the phone
// and this computer have, and are deleted here once the phone has its splat. Everything it
// keeps is in ~/.splatjs-server: the browser's profile, server.log, and the link in connect.txt.
// Of --public the relay hands out the secrets, so it could read what comes and goes.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2), opt = (n, d) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
const port = opt('port', '8790'), home = opt('home', join(homedir(), '.splatjs-server')), page = opt('page', 'https://arrival.space/splat-js/index.html');
const root = new URL('..', import.meta.url), link = join(home, 'connect.txt');
mkdirSync(home, { recursive: true });
const log = (m) => { const line = `${new Date().toLocaleString('sv')} ${m}`; console.log(line); appendFileSync(join(home, 'server.log'), `${line}\n`); };

const files = spawn(process.execPath, ['serve.mjs', port, '127.0.0.1'], { cwd: root, stdio: 'ignore' });
files.on('exit', (code) => { log(`port ${port} is taken: is it running already? (${code})`); process.exit(1); });
let more = args.includes('--connect');
const everybody = args.includes('--public');
for (;;) {
  try {
    const browser = await chromium.launchPersistentContext(join(home, 'browser'), { channel: 'chrome', headless: true, viewport: { width: 1280, height: 900 }, args: ['--enable-unsafe-webgpu'] });
    const gone = new Promise((r) => { browser.on('close', r); });
    const [tab] = browser.pages();
    tab.on('console', (m) => { if (m.type() === 'log' && m.location().url.includes('/server/server.js')) log(m.text()); if (m.text() === 'a phone is connected') rmSync(link, { force: true }); });
    tab.on('dialog', (d) => d.accept());   // the app asks before a run is left
    const crashed = new Promise((r) => { tab.on('crash', r); });
    await tab.goto(`http://127.0.0.1:${port}/server/index.html?${new URLSearchParams({ ...(new URL(page).searchParams.has('api') && { api: 'dev' }), ...(everybody && { public: 1 }), cycles: opt('cycles', '') })}`);
    await tab.waitForFunction(() => window.phones);
    rmSync(link, { force: true });   // an old one is good for nothing
    if (more || !everybody && !(await tab.evaluate(() => window.phones()))) {
      const to = `${page}#server=${await tab.evaluate(() => window.connectCode())}`;
      writeFileSync(link, to);
      log('a link that connects one phone, good for a day, is in connect.txt');
      console.log(`\n  ${to}\n`);
      more = false;
    }
    await Promise.race([gone, crashed]);
    log('the browser stopped, again');
    await browser.close().catch(() => {});
  } catch (e) { log(`cannot run: ${e.message.split('\n')[0]}`); }
  await new Promise((r) => setTimeout(r, 5000));
}

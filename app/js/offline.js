// offline.js — the app on the device, for when there is no network (sw.js).

/** keep: a copy of the whole app too (11 MB the first time, then what changed) */
export async function installApp(keep) {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js');
    if (!keep) return;
    // not .ready: the page at /splat-js lies beside the worker's folder, for it that never comes
    const worker = reg.installing || reg.waiting || reg.active;
    const ask = () => setTimeout(() => worker.postMessage('keep'), 4000);   // the page itself loads first
    if (worker.state === 'activated') ask();
    else worker.addEventListener('statechange', () => { if (worker.state === 'activated') ask(); });
  } catch { /* no worker (a private window): the app needs the network then */ }
}

/** a part of the app that was not there when it was needed: the photos have nothing to do with it */
export const partMissing = (why) => /could not be loaded|dynamically imported module|importing a module|failed to fetch|load failed/i.test(why);

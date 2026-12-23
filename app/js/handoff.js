// handoff.js — ?embed=1: the arrival.space app's Video to 3D sent this tab here
// to train its files, in the app's place, and takes the splat back. (Explore's
// Space page hands its files over by message instead, ?embed=page in app.js,
// and they are kept here the same way.)
//
// The app (client_git react-ui/src/space-overlay/vid2-splat/splat-js-handoff.ts)
// and this page share one origin, so one IndexedDB carries the Files across
// the page loads in between:
//   "in":  { files, space, returnTo } — the app's. Kept until the run is done
//          or given up, so a reload mid-run is still the app's run. No files: a
//          phone sent to the live scan (live.html?embed=1) to take them.
//          Files a phone scanned for the app come with `scan`, { exif, pose } of each.
//   "out": { file, space } — the .sog for that Space, put before going back
//          to returnTo; the app places it there.
// The app does the upload with its own login: nothing here signs in.

const open = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('splat-js-handoff', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('handoff');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function run(use) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const request = use(db.transaction('handoff', 'readwrite').objectStore('handoff'));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

/** What the app gave this run: { files, space, returnTo }, or undefined. */
export const readHandoff = () => run((store) => store.get('in'));

/** The run's files, kept for a reload. */
export const keepHandoff = (given) => run((store) => store.put(given, 'in'));

/** Back to the app without a splat. */
export async function leaveHandoff(given) {
  await run((store) => store.delete('in'));
  location.href = given.returnTo;
}

/** Back to the app with the splat for its Space. */
export async function returnSplat(given, file) {
  await run((store) => store.put({ file, space: given.space }, 'out'));
  await leaveHandoff(given);
}

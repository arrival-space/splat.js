// capture_file.js — a scan that is not made into a splat yet, as one file: to a computer, or to
// somebody else. A zip of the photographs as they are and scan.json with what the scan knows of
// them (the focal length, where each was taken), so the solve there starts like it would here.
import { zipBlobs } from './zip.js';
import { unzipStore } from './session_io.js';

const ABOUT = 'scan.json';

/** rec as store.js keeps it: { created, files: [{ name, blob, exif, pose }] } */
async function packCapture(rec, onPhoto) {
  const about = { type: 'splat-js scan', created: rec.created, kind: rec.kind, photos: rec.files.map(({ name, exif, pose }) => ({ name, exif, pose })) };
  const zip = await zipBlobs([{ name: ABOUT, blob: new Blob([JSON.stringify(about)]) }, ...rec.files], (i) => onPhoto(Math.min(i, rec.files.length)));
  return new File([zip], `scan-${new Date(rec.created || Date.now()).toISOString().slice(0, 10)}-${rec.files.length}-photos.zip`, { type: 'application/zip' });
}

/** The scan in such a file, or the photographs of a zip that has nothing else (photos.zip of a
 *  finished run); null for any other zip. */
export async function readCapture(file) {
  const all = unzipStore(new Uint8Array(await file.arrayBuffer())), about = all.get(ABOUT);
  const known = about ? JSON.parse(new TextDecoder().decode(about)) : null;
  all.delete(ABOUT);
  if (all.size < 2 || ![...all.keys()].every((name) => /\.(jpe?g|png|webp)$/i.test(name))) return null;
  const of = new Map(known ? known.photos.map((p) => [p.name, p]) : []);
  const type = (name) => `image/${/png$/i.test(name) ? 'png' : /webp$/i.test(name) ? 'webp' : 'jpeg'}`;
  return {
    kind: (known && known.kind) || 'photos', created: (known && known.created) || Date.now(),
    files: [...all].map(([name, bytes]) => ({ name, blob: new Blob([bytes], { type: type(name) }), exif: of.get(name)?.exif, pose: of.get(name)?.pose })),
  };
}

/** A button that hands the scan on. The first press packs it; the phone's share sheet opens only
 *  right after a press, so that is the second. Where files cannot be shared it is saved. */
export function shareButton(b, rec, onError) {
  const label = b.textContent, n = rec.files.length;
  let file = null, share = false;
  const say = () => { b.textContent = `${share ? 'Share' : 'Save'} the file · ${Math.max(1, Math.round(file.size / 1e6))} MB`; };
  const save = () => {
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };
  b.onclick = async () => {
    b.disabled = true;
    try {
      if (!file) {
        file = await packCapture(rec, (i) => { b.textContent = `Packing ${i} of ${n}`; });
        share = !!(navigator.canShare && navigator.canShare({ files: [file] }));
        say();
      } else if (share) await navigator.share({ files: [file] });
      else save();
    } catch (e) {
      if (e.name === 'AbortError') { /* the share sheet was closed */ }
      else if (file) { share = false; say(); }   // refused, too large for it: the next press saves
      else { b.textContent = label; onError(e); }
    }
    b.disabled = false;
  };
}

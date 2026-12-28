// clean.js — cleaning up a splat: pick what does not belong with a brush, a lasso or a box, and delete
// it. One finger picks, two move the view (with a mouse: the right button), as everywhere on a phone.
import { createSogView } from './pcview.js';
import { readSog } from './sog_cut.js';

const PICKED = 1, GONE = 2;
const STEPS = 30;                 // of undo
const CELL = 4;                   // pixels, of the map of what is in front
const HINT = matchMedia('(pointer: coarse)').matches ? 'Two fingers move the view' : 'The right mouse button turns the view';

const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
const TOOLS = {
  orbit: ['Move', 'M12 3v18M3 12h18M12 3l-2.5 2.5M12 3l2.5 2.5M12 21l-2.5-2.5M12 21l2.5-2.5M3 12l2.5-2.5M3 12l2.5 2.5M21 12l-2.5-2.5M21 12l-2.5 2.5'],
  brush: ['Brush', 'M20.5 3.5c-3 1-8 5.500-10.500 8.500l2 2c3-2.500 7.500-7.500 8.500-10.500zM9.500 13c-2.500-.2-4 1.300-4 3.500 0 1.700-1 2.500-2.500 3 3 1.500 8 1 8.500-4z'],
  lasso: ['Lasso', 'M12 4.500c-4.700 0-8.500 2.500-8.500 5.800S7.300 16 12 16s8.500-2.400 8.500-5.700S16.700 4.500 12 4.500zM7.500 15c-2 .3-2.500 2.800-.7 3.200 1.800.3 2.400-2 .7-3.200zM6.800 18.200c.2 1.500-.5 2.500-1.800 3'],
  box: ['Box', 'M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M11 4h2M11 20h2M4 11v2M20 11v2'],
};

const SHOWN = `
uniform float uSee;
void modifySplatCenter(inout vec3 center) {}
void modifySplatRotationScale(vec3 was, vec3 is, inout vec4 rotation, inout vec3 scale) {}
void modifySplatColor(vec3 center, inout vec4 color) {
  int mark = int(loadMark().r * 255.0 + 0.5);
  if (mark == ${GONE}) color.a = 0.0;
  else if (mark == ${PICKED}) color.rgb = mix(color.rgb, vec3(1.0, 0.42, 0.12), 0.8);
  else color.a *= uSee;
}`;

/**
 * The splat of `sog` on `canvas`, with the tools over the stage. marks: what was deleted from it before.
 * onView(view) hands over what draws it, for the app's own loop and camera (vp).
 * → what to keep of it, { sog, marks, n }; null when nothing was changed. `end()` on the promise is Done.
 */
export function cleanUp({ sog, marks: before, vp, stage, canvas, radius, onView }) {
  let end;
  const result = (async () => {
    const [view, splats] = await Promise.all([createSogView(URL.createObjectURL(sog), { radius }), readSog(sog)]);
    const { n, xyz, size, alpha } = splats;
    onView(view);
    view.view.attach(canvas);
    await view._boot;
    if (view._bootError) throw view._bootError;

    // ── the splats' marks, on the GPU ─────────────────────────────────────────
    const { pc, entity: { gsplat } } = view;
    gsplat.resource.format.addExtraStreams([{ name: 'mark', format: pc.PIXELFORMAT_R8, storage: pc.GSPLAT_STREAM_INSTANCE }]);
    const texture = gsplat.getInstanceTexture('mark');
    gsplat.setParameter('uSee', 1);
    gsplat.setWorkBufferModifier({ glsl: SHOWN });
    let marks = before ? before.slice() : new Uint8Array(n);
    const steps = [marks.slice()];
    let step = 0;

    const count = (m) => { let c = 0; for (let i = 0; i < n; i++) if (marks[i] === m) c++; return c; };
    const show = () => {
      texture.lock().set(marks);
      texture.unlock();
      gsplat.workBufferUpdate = pc.WORKBUFFER_UPDATE_ONCE;
      const picked = count(PICKED), here = n - count(GONE);
      $('.cl-n').textContent = picked ? `${picked.toLocaleString()} splats selected` : tool === 'orbit' ? 'Drag to look around' : HINT;
      $('.cl-del').disabled = $('.cl-keep').disabled = !picked || picked === here;
      $('.cl-none').disabled = !picked;
      $('.cl-all').disabled = here === n;
      $('.cl-undo').disabled = !step;
      $('.cl-redo').disabled = step === steps.length - 1;
    };
    const done = () => {   // one thing was done: undo goes back to before it
      if (marks.every((m, i) => m === steps[step][i])) return;
      steps.splice(step + 1, Infinity, marks.slice());
      if (steps.length > STEPS) steps.shift();
      step = steps.length - 1;
      show();
    };
    // both may delete or bring back, which changes what is in front: look() again at the next stroke
    const each = (f) => { for (let i = 0; i < n; i++) marks[i] = f(marks[i]); seenFrom = ''; done(); };
    const go = (d) => { step = Math.max(0, Math.min(steps.length - 1, step + d)); marks.set(steps[step]); seenFrom = ''; show(); };

    // ── the panel ─────────────────────────────────────────────────────────────
    const ui = document.createElement('section');
    ui.className = 'clean';
    ui.innerHTML = `
      <header><button class="iconbtn cl-undo" aria-label="Undo" title="Undo">${svg('M8 5 4 9l4 4M4 9h10a5.500 5.500 0 0 1 0 11h-3')}</button>
        <button class="iconbtn cl-redo" aria-label="Redo" title="Redo">${svg('m16 5 4 4-4 4M20 9H10a5.500 5.500 0 0 0 0 11h3')}</button>
        <b>Clean up</b><button class="btn btn-accent cl-done">Done</button></header>
      <div class="cl-panel">
        <div class="cl-tools">${Object.entries(TOOLS).map(([k, [name, d]]) => `<button data-tool="${k}">${svg(d)}${name}</button>`).join('')}</div>
        <div class="cl-row"><span class="cl-seg"><button data-add="1">Add</button><button data-add="">Remove</button></span>
          <button class="cl-chip cl-through" title="Select what is hidden behind, too; off: only what is in front">Through</button>
          <button class="cl-chip cl-see" title="See what is inside and behind">See-through</button></div>
        <label class="cl-size"><i></i><input type="range" min="8" max="90" value="28" aria-label="Brush size"><i></i></label>
        <p class="cl-n"></p>
        <div class="cl-row"><button class="btn cl-del">Delete</button><button class="btn btn-outline cl-keep">Keep only</button></div>
        <div class="cl-row cl-more"><button class="cl-invert">Invert</button><button class="cl-none">Deselect</button><button class="cl-all">Restore all</button></div>
      </div>`;
    const over = document.createElement('canvas');   // what is being drawn, and what takes the fingers
    over.className = 'cl-over';
    stage.append(over, ui);
    const $ = (q) => ui.querySelector(q);
    let tool = 'brush', add = true, through = true, see = false;
    const paint = () => {
      ui.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
      ui.querySelectorAll('[data-add]').forEach((b) => b.classList.toggle('on', !!b.dataset.add === add));
      $('.cl-through').classList.toggle('on', through);
      $('.cl-see').classList.toggle('on', see);
      $('.cl-size').style.visibility = tool === 'brush' ? '' : 'hidden';
      over.style.pointerEvents = tool === 'orbit' ? 'none' : '';
      show();
    };
    ui.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.tool) tool = b.dataset.tool;
      else if (b.dataset.add != null) add = !!b.dataset.add;
      else if (b.matches('.cl-through')) through = !through;
      else if (b.matches('.cl-see')) gsplat.setParameter('uSee', (see = !see) ? 0.12 : 1);
      else return;
      paint();
    });
    $('.cl-undo').onclick = () => go(-1);
    $('.cl-redo').onclick = () => go(1);
    $('.cl-del').onclick = () => each((m) => (m === PICKED ? GONE : m));
    $('.cl-keep').onclick = () => each((m) => (m === PICKED ? 0 : GONE));
    $('.cl-invert').onclick = () => each((m) => (m === GONE ? GONE : PICKED - m));
    $('.cl-none').onclick = () => each((m) => (m === PICKED ? 0 : m));
    $('.cl-all').onclick = () => each(() => 0);
    const keys = (e) => {
      const ctrl = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
      const b = ctrl && (k === 'y' || (k === 'z' && e.shiftKey)) ? '.cl-redo' : ctrl && k === 'z' ? '.cl-undo' : k === 'delete' || k === 'backspace' ? '.cl-del' : k === 'escape' ? '.cl-none' : null;
      if (b) { e.preventDefault(); $(b).click(); }
    };
    addEventListener('keydown', keys);

    // ── where the splats are on the screen ────────────────────────────────────
    const X = new Float32Array(n), Y = new Float32Array(n), Z = new Float32Array(n);
    let front = null, cols = 0, seenFrom = '';   // front: how far away the surface is, for each cell
    const look = () => {
      const { R, t, f, cx, cy } = vp.viewPose();
      const from = [...R, ...t, f, cx, cy].join();
      if (from !== seenFrom) {
        seenFrom = from;
        front = null;
        for (let i = 0, o = 0; i < n; i++, o += 3) {
          const x = xyz[o], y = xyz[o + 1], z = xyz[o + 2];
          const d = Z[i] = R[6] * x + R[7] * y + R[8] * z + t[2];
          X[i] = d > 0 ? f * (R[0] * x + R[1] * y + R[2] * z + t[0]) / d + cx : -1;
          Y[i] = d > 0 ? f * (R[3] * x + R[4] * y + R[5] * z + t[1]) / d + cy : -1;
        }
      }
      if (!through && !front) findFront(f);
    };
    /** From the nearest splat to the farthest, each takes its share of the light of the cells it covers.
     *  Where little is left, there is the surface. */
    const findFront = (f) => {
      cols = Math.ceil(vp.w / CELL);
      const rows = Math.ceil(vp.h / CELL), light = new Float32Array(cols * rows).fill(1);
      front = new Float32Array(cols * rows).fill(Infinity);
      const on = [];
      for (let i = 0; i < n; i++) if (marks[i] !== GONE && alpha[i] > 25 && X[i] >= 0 && Y[i] >= 0 && X[i] < vp.w && Y[i] < vp.h) on.push(i);
      const far = on.reduce((m, i) => Math.max(m, Z[i]), 0);   // distance and number in one, which sorts fast
      for (const key of Float64Array.from(on, (i) => Math.floor(Z[i] / far * 2 ** 30) * 2 ** 22 + i).sort()) {
        const i = key % 2 ** 22;
        const r = Math.min(12, f * size[i] * 1.5 / Z[i] / CELL), x = X[i] / CELL, y = Y[i] / CELL;
        const share = 1 - alpha[i] / 255 * Math.min(1, (r * 2) ** 2) * 0.8;
        for (let v = Math.max(0, Math.floor(y - r + 0.5)); v <= Math.min(rows - 1, y + r - 0.5) || v === Math.floor(y); v++) {
          for (let u = Math.max(0, Math.floor(x - r + 0.5)); u <= Math.min(cols - 1, x + r - 0.5) || u === Math.floor(x); u++) {
            const c = v * cols + u;
            if (light[c] < 0.4) continue;
            light[c] *= share;
            if (light[c] < 0.4) front[c] = Z[i];
          }
        }
      }
    };
    /** the splats inside, picked or no more; without Through only those in front */
    const pick = (inside) => {
      const to = add ? PICKED : 0;
      for (let i = 0; i < n; i++) {
        const x = X[i], y = Y[i];
        if (marks[i] === GONE || x < 0 || y < 0 || x >= vp.w || y >= vp.h || !inside(x, y)) continue;
        if (through || Z[i] <= front[Math.floor(y / CELL) * cols + Math.floor(x / CELL)] * 1.03) marks[i] = to;
      }
    };

    // ── drawing ───────────────────────────────────────────────────────────────
    const ctx = over.getContext('2d', { willReadFrequently: true });
    const down = new Set();       // pointers on the stage
    let line = null, drawn = 0, frame = 0;
    const clear = () => { over.width = vp.w; over.height = vp.h; };
    const outline = () => {
      const [a, b] = [line[0], line.at(-1)];
      ctx.beginPath();
      if (tool === 'box') ctx.rect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
      else line.forEach(([x, y]) => ctx.lineTo(x, y));
    };
    const redraw = () => {
      frame = 0;
      if (!line) return;
      clear();
      ctx.strokeStyle = '#fff';
      if (tool === 'brush') {
        const r = +$('input').value, [x, y] = line.at(-1);
        for (; drawn < line.length; drawn++) {   // along each piece of the way there
          const [ax, ay] = line[Math.max(0, drawn - 1)], dx = line[drawn][0] - ax, dy = line[drawn][1] - ay, len = dx * dx + dy * dy || 1;
          pick((px, py) => { const s = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)); return (px - ax - s * dx) ** 2 + (py - ay - s * dy) ** 2 < r * r; });
        }
        show();
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 7);
        ctx.stroke();
        return;
      }
      outline();
      if (tool === 'lasso') ctx.closePath();
      ctx.fillStyle = 'rgba(47, 212, 193, .16)';
      ctx.fill();
      ctx.setLineDash([6, 5]);
      ctx.stroke();
    };
    const at = (e) => { const r = over.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const drop = () => { line = null; clear(); };
    const toView = (e) => vp.cv.dispatchEvent(new PointerEvent('pointerdown', { pointerId: e.pointerId, pointerType: e.pointerType, clientX: e.clientX, clientY: e.clientY }));   // which takes the pointer from here on
    let first = null;
    over.addEventListener('pointerdown', (e) => {
      down.add(e.pointerId);
      if (down.size === 1 && e.button === 0) {
        first = e;
        look();
        line = [at(e)];
        drawn = 0;
        redraw();
        return;
      }
      if (line) { drop(); marks.set(steps[step]); show(); toView(first); }   // the first of two fingers, and not a stroke
      toView(e);
    });
    over.addEventListener('pointermove', (e) => {
      if (!line) return;
      if (e.pointerId === first.pointerId) { first = e; line.push(at(e)); frame ||= requestAnimationFrame(redraw); }
    });
    over.addEventListener('contextmenu', (e) => e.preventDefault());
    over.addEventListener('wheel', (e) => { e.preventDefault(); vp.cv.dispatchEvent(new WheelEvent('wheel', e)); }, { passive: false });
    const up = (e) => {
      down.delete(e.pointerId);
      if (!line || e.pointerId !== first.pointerId) return;
      if (e.type === 'pointercancel') { drop(); marks.set(steps[step]); show(); return; }
      if (tool === 'brush') redraw();
      else if (line.length > 1) {
        clear();
        outline();
        ctx.fill();
        const { data } = ctx.getImageData(0, 0, over.width, over.height), w = over.width;
        pick((x, y) => data[((y | 0) * w + (x | 0)) * 4 + 3] > 0);
      }
      drop();
      done();
    };
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);

    clear();
    paint();
    await new Promise((r) => { end = r; $('.cl-done').onclick = r; });
    $('.cl-done').disabled = true;
    const gone = marks.map((m) => (m === GONE ? GONE : 0)), same = gone.every((m, i) => m === (before ? before[i] : 0));
    if (!same) { $('.cl-n').textContent = 'Saving …'; await new Promise((r) => setTimeout(r, 30)); }
    try {
      return same ? null : gone.some((m) => m) ? { ...splats.cut((i) => !gone[i]), marks: gone } : { sog, n, marks: null };
    } finally {
      removeEventListener('keydown', keys);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      over.remove();
      ui.remove();
    }
  })();
  result.end = () => end?.();
  return result;
}

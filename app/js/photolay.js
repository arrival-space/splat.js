// photolay.js — the scan's own photographs over its splats while it goes on (live.js, WebGL2). The
// ones taken nearest to where the phone is now, each a sheet bent to the depth of the points found
// in it and seen from the phone's place: sharp at once, where the splats take their time to become
// so, and nothing shows that was not photographed. The nearer one covers the others.
import { anchored } from '../../src/live/tracker.js';
import { program, mul, tr, app } from './pointview.js';

const COLS = 18, ROWS = 32;       // of a sheet
const SHOWN = 10, KEPT = 24;      // photographs at once · on the GPU
const NEAR = 0.3, FAR = 0.6;     // how far from where it was taken, against how far away things are, a photograph is all there · gone
const STALE = 700;                // ms until its depth is asked again: more points were found

const VS = `#version 300 es
layout(location=0) in vec2 g; layout(location=1) in float inv;   // where on the sheet, 0..1 · one over the depth there
uniform mat3 R; uniform vec3 t; uniform vec2 proj, lens;   // lens: x/z and y/z at the photograph's edge
out vec2 at;
void main() {
  vec3 q = R * vec3((2.0 * g - 1.0) * lens, 1.0) + t * inv;   // over the depth: far away is no special case
  at = g;
  gl_Position = vec4(proj.x * q.x, -proj.y * q.y, 0.0, q.z);
}`;
const FS = `#version 300 es
precision mediump float;
in vec2 at; uniform sampler2D picture; uniform float there; out vec4 o;
void main() {
  vec2 e = min(at, 1.0 - at);
  float a = there * smoothstep(0.0, 0.1, e.x) * smoothstep(0.0, 0.06, e.y);
  o = vec4(texture(picture, at).rgb * a, a);
}`;

/** from one camera's space into another's */
const between = (from, to) => { const R = mul(to.R, tr(from.R)), p = app(R, from.t); return { R, t: to.t.map((v, k) => v - p[k]) }; };

export class PhotoLay {
  constructor(gl) {
    this.gl = gl;
    Object.assign(this, program(gl, VS, FS, ['R', 't', 'proj', 'lens', 'there']));
    const g = [], tri = [];
    for (let y = 0; y <= ROWS; y++) for (let x = 0; x <= COLS; x++) g.push(x / COLS, y / ROWS);
    for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) { const i = y * (COLS + 1) + x, j = i + COLS + 1; tri.push(i, i + 1, j, j, i + 1, j + 1); }
    this.grid = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.grid); gl.bufferData(gl.ARRAY_BUFFER, Float32Array.from(g), gl.STATIC_DRAW);
    this.tri = gl.createBuffer(); this.many = tri.length;
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.tri); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, Uint16Array.from(tri), gl.STATIC_DRAW);
    this.on = new Map();          // photograph -> { vao, inv, tex, deep: of the middle point, asked, born, used }
  }

  clear() { for (const p of [...this.on.keys()]) this.drop(p); }

  drop(photo) {
    const { gl } = this, s = this.on.get(photo);
    gl.deleteVertexArray(s.vao); gl.deleteBuffer(s.inv); gl.deleteTexture(s.tex);
    this.on.delete(photo);
  }

  sheet(photo, now) {
    const { gl } = this, { tw, th, rgba } = photo.seen.frame, vao = gl.createVertexArray(), inv = gl.createBuffer(), tex = gl.createTexture();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.grid); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, inv); gl.bufferData(gl.ARRAY_BUFFER, 4 * (COLS + 1) * (ROWS + 1), gl.DYNAMIC_DRAW); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.tri);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, tw, th, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength));
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    const s = { vao, inv, tex, deep: 0, asked: -Infinity, born: now };
    this.on.set(photo, s);
    return s;
  }

  /** the sheet of a photograph taken from `pose` bends to the points: batches, poses as pointview.js has them */
  bend(s, pose, lens, batches, poses, now) {
    const W = COLS + 1, H = ROWS + 1, sum = new Float32Array(W * H), n = new Float32Array(W * H);
    for (const b of batches) {
      if (!poses[b.kf]) continue;
      const { R, t } = between(poses[b.kf], pose), { xyz } = b;
      for (let i = 0; i < 3 * b.n; i += 3) {
        const z0 = xyz[i + 2], x0 = xyz[i] * z0, y0 = xyz[i + 1] * z0, z = R[6] * x0 + R[7] * y0 + R[8] * z0 + t[2];
        if (z < 0.02) continue;
        const u = Math.round(((R[0] * x0 + R[1] * y0 + R[2] * z0 + t[0]) / z / lens[0] + 1) / 2 * COLS), v = Math.round(((R[3] * x0 + R[4] * y0 + R[5] * z0 + t[1]) / z / lens[1] + 1) / 2 * ROWS);
        if (u >= 0 && v >= 0 && u < W && v < H) { sum[v * W + u] += 1 / z; n[v * W + u]++; }
      }
    }
    s.asked = now;
    let a = spread(sum, n, W, H);
    if (!a) return;
    for (let k = 0; k < 4; k++) a = a.map((v, i) => { const x = i % W, y = (i / W) | 0; return (2 * v + a[x ? i - 1 : i] + a[x < W - 1 ? i + 1 : i] + a[y ? i - W : i] + a[y < H - 1 ? i + W : i]) / 6; });
    s.deep = 1 / [...a].sort((p, q) => p - q)[a.length >> 1];
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, s.inv); this.gl.bufferSubData(this.gl.ARRAY_BUFFER, 0, a);
  }

  /** photos as live.js has them; the rest as in pointview.js draw() */
  draw(photos, pose, { w, h, f }, { batches, poses }, now) {
    const { gl, u } = this, { canvas } = gl, C = app(tr(pose.R), pose.t), all = [];
    for (const p of photos) {
      if (!p.seen || p.soft) continue;
      const at = anchored(p.at, poses), D = app(tr(at.R), at.t), deep = this.on.get(p)?.deep || 1;
      const off = Math.hypot(...C.map((v, k) => v - D[k])) / deep, turn = at.R[6] * pose.R[6] + at.R[7] * pose.R[7] + at.R[8] * pose.R[8];
      if (off < FAR && turn > 0.5) all.push({ p, at, off });
    }
    all.sort((a, b) => a.off - b.off).splice(SHOWN);
    const s = Math.max(canvas.width / w, canvas.height / h), lens = [w / 2 / f, h / 2 / f];
    let stale = null;
    for (const a of all) {
      a.s = this.on.get(a.p) || this.sheet(a.p, now);
      if (now - a.s.asked > STALE && (!stale || a.s.asked < stale.s.asked)) stale = a;
      a.s.used = now;
    }
    if (stale) this.bend(stale.s, stale.at, lens, batches, poses, now);
    for (const p of [...this.on.keys()].sort((a, b) => this.on.get(a).used - this.on.get(b).used).slice(0, Math.max(0, this.on.size - KEPT))) this.drop(p);   // those out of use the longest
    gl.useProgram(this.pr);
    gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform2f(u.proj, 2 * f * s / canvas.width, 2 * f * s / canvas.height); gl.uniform2f(u.lens, ...lens);
    for (const { s: sh, at, off } of all.reverse()) {
      if (!sh.deep) continue;
      const { R, t } = between(at, pose);
      gl.uniformMatrix3fv(u.R, true, R); gl.uniform3f(u.t, ...t);
      gl.uniform1f(u.there, Math.min(1, (now - sh.born) / 300) * Math.min(1, Math.max(0, (FAR - off) / (FAR - NEAR))));
      gl.bindVertexArray(sh.vao); gl.bindTexture(gl.TEXTURE_2D, sh.tex);
      gl.drawElements(gl.TRIANGLES, this.many, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST);
  }
}

/** the mean of each cell, and where there is none that of the nearest around; nothing without any */
function spread(sum, n, w, h) {
  if (!n.some((v) => v)) return null;
  if (n.every((v) => v)) return sum.map((v, i) => v / n[i]);
  const W = Math.ceil(w / 2), H = Math.ceil(h / 2), S = new Float32Array(W * H), N = new Float32Array(W * H), up = (i) => (Math.floor(i / w) >> 1) * W + ((i % w) >> 1);
  for (let i = 0; i < n.length; i++) if (n[i]) { S[up(i)] += sum[i] / n[i]; N[up(i)]++; }
  const c = spread(S, N, W, H);
  return sum.map((v, i) => (n[i] ? v / n[i] : c[up(i)]));
}

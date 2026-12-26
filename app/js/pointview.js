// pointview.js — the live screen's cloud, drawn from a camera pose (WebGL2).
//
// Points come in one batch per keyframe, in that keyframe's camera, and are
// placed by its pose at draw time: when the map is adjusted the points follow
// their keyframe and nothing is uploaded again. Points not photographed well
// enough yet are orange, the others have their own colour.

const VS = `#version 300 es
layout(location=0) in vec3 p; layout(location=1) in vec3 c; layout(location=2) in float done;
uniform mat3 R; uniform vec3 t; uniform vec2 proj; uniform vec4 look; uniform float rest;   // proj: clip per x/z, y/z · look: focal ratio, size, grow, largest size
out vec3 col;
void main() {
  vec3 q = R * vec3(p.xy * look.x * p.z, p.z) + t;
  col = mix(vec3(1.0, 0.45, 0.05) * (0.45 + 0.55 * dot(c, vec3(0.3, 0.6, 0.1))), c, smoothstep(0.35, 0.8, done));
  float z = max(q.z, 1e-4);
  if (done > rest) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  gl_Position = vec4(proj.x * q.x, -proj.y * q.y, q.z - 0.02, q.z);   // near 0.02 (the first view's median depth is 1), no far plane
  gl_PointSize = clamp(look.y * p.z / z, 1.5, look.w) * look.z;   // about as big as the cell it came from
}`;
const FS = `#version 300 es
precision mediump float;
in vec3 col; out vec4 o;
void main() { vec2 d = gl_PointCoord - 0.5; if (dot(d, d) > 0.25) discard; o = vec4(col, 1.0); }`;

const mul = (A, B) => { const o = new Float32Array(9); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j]; return o; };
const tr = (A) => [A[0], A[3], A[6], A[1], A[4], A[7], A[2], A[5], A[8]];
const app = (A, v) => [0, 3, 6].map((k) => A[k] * v[0] + A[k + 1] * v[1] + A[k + 2] * v[2]);

export class PointView {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = this.gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false });
    if (!gl) throw new Error('no WebGL2 here');
    const pr = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(pr, s);
    }
    gl.linkProgram(pr); gl.useProgram(pr);
    this.u = Object.fromEntries(['R', 't', 'proj', 'look', 'rest'].map((n) => [n, gl.getUniformLocation(pr, n)]));
    gl.enable(gl.DEPTH_TEST);
    this.clear();
  }

  clear() {
    for (const b of this.batches || []) { this.gl.deleteVertexArray(b.vao); this.gl.deleteBuffer(b.a); this.gl.deleteBuffer(b.b); this.gl.deleteBuffer(b.c); }
    this.batches = []; this.poses = []; this.count = 0;
  }

  /** m: { kf, n, f, xyz, rgb } as the dense worker sends it */
  add(m, now) {
    const gl = this.gl, vao = gl.createVertexArray(), a = gl.createBuffer(), b = gl.createBuffer(), c = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, a); gl.bufferData(gl.ARRAY_BUFFER, m.xyz, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, m.rgb, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, c); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(m.n), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.UNSIGNED_BYTE, true, 0, 0);
    this.batches.push({ kf: m.kf, n: m.n, f: m.f, vao, a, b, c, xyz: m.xyz, rgb: m.rgb, born: now });
    this.count += m.n;
  }

  /** parts: [[keyframe, 0..255 per point: how well it is photographed]] */
  cover(parts) {
    const { gl } = this, of = new Map(parts);
    for (const b of this.batches) {
      if (!of.has(b.kf)) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, b.c);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, of.get(b.kf));
    }
  }

  /** every point in the world: [{ X, rgb 0..1 }]; f: the focal length as it is now */
  points(f) {
    const out = [];
    for (const b of this.batches) {
      const pose = this.poses[b.kf];
      if (!pose) continue;
      const Ri = tr(pose.R), s = b.f / f;
      for (let i = 0; i < 3 * b.n; i += 3) {
        const z = b.xyz[i + 2];
        out.push({ X: app(Ri, [b.xyz[i] * s * z - pose.t[0], b.xyz[i + 1] * s * z - pose.t[1], z - pose.t[2]]), rgb: [b.rgb[i] / 255, b.rgb[i + 1] / 255, b.rgb[i + 2] / 255] });
      }
    }
    return out;
  }

  /** pose {R, t}, frame { w, h, f }: the frame fills the canvas like object-fit: cover ·
   *  rest: only those not photographed well enough */
  draw(pose, { w, h, f }, now, rest = false) {
    const { gl, canvas, u } = this;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!pose) return;
    const s = Math.max(canvas.width / w, canvas.height / h);   // canvas px per frame px
    gl.uniform1f(u.rest, rest ? 0.35 : 2);
    gl.uniform2f(u.proj, 2 * f * s / canvas.width, 2 * f * s / canvas.height);
    for (const b of this.batches) {
      const from = this.poses[b.kf];
      if (!from) continue;
      const R = mul(pose.R, tr(from.R)), p = app(R, from.t);
      gl.uniformMatrix3fv(u.R, true, R);
      gl.uniform3f(u.t, pose.t[0] - p[0], pose.t[1] - p[1], pose.t[2] - p[2]);
      const grow = Math.min(1, (now - b.born) / 400);
      gl.uniform4f(u.look, b.f / f, 3.5 * s, 0.2 + 0.8 * grow, 7 * devicePixelRatio);
      gl.bindVertexArray(b.vao);
      gl.drawArrays(gl.POINTS, 0, b.n);
    }
  }
}

/** Looking at `pivot` from `dist` away, the way R looks, turned by yaw about the
 *  world direction `up` and then by pitch. */
export function orbit(R, pivot, up, yaw, pitch, dist) {
  const [x, y, z] = up, c = Math.cos(yaw), s = Math.sin(yaw), k = 1 - c;
  const Y = [c + x * x * k, x * y * k - z * s, x * z * k + y * s, y * x * k + z * s, c + y * y * k, y * z * k - x * s, z * x * k - y * s, z * y * k + x * s, c + z * z * k];
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const R2 = mul([1, 0, 0, 0, cp, -sp, 0, sp, cp], mul(R, Y)), q = app(R2, pivot);
  return { R: R2, t: [-q[0], -q[1], dist - q[2]] };
}

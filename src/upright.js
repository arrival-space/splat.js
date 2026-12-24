// upright.js — a solved scene turned so that up is up. The solve knows nothing of gravity:
// its world stands the way the first photograph was held, and so did the splat in a space.
// A photograph from the live scan knows which way up was (app/js/gravity.js).

/** views: [{ R, up }], up as a direction in that camera (x right, y down, z ahead).
 *  The rotation (row-major) after which the world's up is -y, as everywhere here; null
 *  when no view knows. */
export function upright(views) {
  const sum = [0, 0, 0];
  for (const { R, up } of views) if (up) for (let k = 0; k < 3; k++) sum[k] += R[k] * up[0] + R[3 + k] * up[1] + R[6 + k] * up[2];
  const n = Math.hypot(...sum);
  if (!n) return null;
  // the shortest way there: about the level axis (z, 0, -x)
  const [x, y, z] = sum.map((v) => v / n), k = 1 / Math.max(1e-9, 1 - y);
  return [1 - k * x * x, x, -k * x * z, -x, -y, -z, -k * x * z, z, 1 - k * z * z];
}

/** a camera { R, t } in the world turned by G */
export const stood = (cam, G) => (G ? { ...cam, R: [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => cam.R[3 * i] * G[3 * j] + cam.R[3 * i + 1] * G[3 * j + 1] + cam.R[3 * i + 2] * G[3 * j + 2])) } : cam);

/** a reconstruction { cams, points } of `frames`, turned in place when their poses know up */
export function standUp(recon, frames) {
  const G = upright(recon.cams.map((c) => ({ R: c.R, up: frames[c.imgIdx].pose?.up })));
  if (!G) return;
  for (const c of recon.cams) c.R = stood(c, G).R;
  for (const p of recon.points) p.X = [0, 3, 6].map((r) => G[r] * p.X[0] + G[r + 1] * p.X[1] + G[r + 2] * p.X[2]);
  recon.upright = true;
}

// gravity.js — which way is up, as the phone feels it, seen from its back camera.

let held = null;   // the last deviceorientation event
const listen = (e) => { if (e.beta !== null) held = e; };

/** Right after a tap: an iPhone asks for it. */
export async function feelGravity() {
  const D = window.DeviceOrientationEvent;
  try { if (D && D.requestPermission) await D.requestPermission(); } catch (e) { console.warn('motion', e); }
  addEventListener('deviceorientation', listen);
}

/** Up in the camera's picture (x right, y down, z ahead). Without the sensor: a phone held upright. */
export const upNow = () => (held ? cameraUp(held.beta, held.gamma, window.orientation ?? screen.orientation.angle) : [0, -1, 0]);

/** beta, gamma: of deviceorientation · angle: how far the page is turned against the phone. Degrees.
 *  Not from devicemotion, whose gravity points the other way on an iPhone than on Android. */
export function cameraUp(beta, gamma, angle) {
  const [b, g, a] = [beta, gamma, angle].map((d) => d * Math.PI / 180);
  const x = -Math.cos(b) * Math.sin(g), y = Math.sin(b), z = Math.cos(b) * Math.cos(g);   // in the phone: right, top, out of the screen
  return [x * Math.cos(a) - y * Math.sin(a), -x * Math.sin(a) - y * Math.cos(a), -z];
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCarState, stepVehicle } from '../src/engine/physics/vehicle.js';
import { buildTrack } from '../src/track/spline.js';

const carCfg = JSON.parse(readFileSync(new URL('../src/config/car.json', import.meta.url)));
const trackCfg = JSON.parse(readFileSync(new URL('../src/config/track.json', import.meta.url)));
const tyresCfg = JSON.parse(readFileSync(new URL('../src/config/tyres.json', import.meta.url)));
const tyreCfg = tyresCfg.compounds[tyresCfg.defaultCompound];
const track = buildTrack(trackCfg);
const DT = 1 / 120;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function wrapAngle(a) { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; }

// Follow the centreline: steer toward the tangent, throttle profile with one brake zone.
function followInput(s, step) {
  const t = step * DT;
  const near = track.nearest(s.x, s.z, s.nearestIdx);
  // Physics forward is (-sin h, -cos h), so the heading that follows the tangent is
  // atan2(-t.x, -t.z). +steer turns right, which is a negative yaw in this frame.
  const desired = Math.atan2(-near.t.x, -near.t.z);
  const err = wrapAngle(desired - s.heading);
  const steer = clamp(err * 2.2, -1, 1);
  // Speed governor: slow for the corner ahead using the track's curvature, the way a
  // real driver would, instead of holding full throttle into the barrier.
  let maxCurv = 0;
  const near2 = track.nearest(s.x, s.z, s.nearestIdx);
  for (let k = 0; k < 45; k += 3) maxCurv = Math.max(maxCurv, track.curv[(near2.idx + k) % track.samples]);
  const vTarget = maxCurv > 1e-4 ? Math.min(80, Math.sqrt(9.0 / maxCurv)) : 80;
  const speed = Math.abs(s.vx * Math.sin(s.heading) + s.vz * Math.cos(s.heading));
  if (t < 1) return { steer: 0, throttle: 1, brake: 0, handbrake: false };
  if (speed < vTarget - 1) return { steer, throttle: 1, brake: 0, handbrake: false };
  if (speed > vTarget + 1) return { steer, throttle: 0, brake: clamp((speed - vTarget) / 8, 0, 1), handbrake: false };
  return { steer, throttle: 0.35, brake: 0, handbrake: false };
}

function runReplay() {
  const s = createCarState(track.pts[0].x, track.pts[0].z, Math.atan2(-track.tangents[0].x, -track.tangents[0].z));
  s.nearestIdx = 0;
  const snaps = [];
  for (let i = 0; i < 120 * 10; i++) {
    const tel = stepVehicle(s, followInput(s, i), DT, track, carCfg, tyreCfg);
    if ((i + 1) % 120 === 0) {
      snaps.push({ x: +s.x.toFixed(4), z: +s.z.toFixed(4), heading: +s.heading.toFixed(4), vf: +tel.vf.toFixed(4), rpm: Math.round(tel.rpm), gear: tel.gear });
    }
  }
  return snaps;
}

test('replay: deterministic input => identical position snapshots', () => {
  const a = runReplay(), b = runReplay();
  assert.deepEqual(a, b);
  assert.equal(a.length, 10);
});

test('replay: scripted run actually travels (no stall)', () => {
  const snaps = runReplay();
  const first = snaps[0], last = snaps[snaps.length - 1];
  const dist = Math.hypot(last.x - first.x, last.z - first.z);
  assert.ok(dist > 100, `travelled ${dist.toFixed(0)}m in 10s`);
});

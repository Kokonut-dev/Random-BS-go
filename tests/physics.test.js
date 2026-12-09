import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCarState, torqueAt, pacejkaFy, ackermannAngles, stepVehicle } from '../src/engine/physics/vehicle.js';
import { buildTrack } from '../src/track/spline.js';

const carCfg = JSON.parse(readFileSync(new URL('../src/config/car.json', import.meta.url)));
const trackCfg = JSON.parse(readFileSync(new URL('../src/config/track.json', import.meta.url)));
const tyresCfg = JSON.parse(readFileSync(new URL('../src/config/tyres.json', import.meta.url)));
const tyreCfg = tyresCfg.compounds[tyresCfg.defaultCompound];
const track = buildTrack(trackCfg);
const DT = 1 / 120;

function startState() {
  const s = createCarState(track.pts[0].x, track.pts[0].z, Math.atan2(track.tangents[0].x, track.tangents[0].z));
  s.nearestIdx = 0;
  return s;
}

test('torque curve: idle < peak, peak near 5,500 rpm', () => {
  assert.ok(torqueAt(1050, carCfg) < torqueAt(5500, carCfg));
  assert.equal(torqueAt(5500, carCfg), Math.max(...carCfg.torqueCurve.map(c => c[1])));
});

test('pacejka: Fy(0)=0, symmetric, peaks then falls off', () => {
  const load = 7000;
  assert.equal(pacejkaFy(0, load, 1, tyreCfg.pacejka), 0);
  const pos = pacejkaFy(0.08, load, 1, tyreCfg.pacejka);
  const neg = pacejkaFy(-0.08, load, 1, tyreCfg.pacejka);
  assert.ok(Math.abs(pos + neg) < 1e-6, 'symmetric');
  const peak = pacejkaFy(0.30, load, 1, tyreCfg.pacejka);
  const over = pacejkaFy(0.70, load, 1, tyreCfg.pacejka);
  assert.ok(peak > 0 && over < peak, 'falls off past peak (progressive, not binary)');
  assert.ok(pacejkaFy(0.02, load, 1, tyreCfg.pacejka) < peak, 'linear region below peak');
});

test('ackermann: inner > outer, straight => equal', () => {
  const [l, r] = ackermannAngles(0.2, carCfg);
  assert.ok(Math.max(l, r) > Math.min(l, r), 'inner wheel turns more');
  const [l0, r0] = ackermannAngles(0, carCfg);
  assert.equal(l0, r0);
});

test('launch: car moves from standstill, 0-60 mph < 4.5 s', () => {
  // Drivetrain isolation: open straight (track=null) so the test measures launch,
  // not whether the driver steers around the first corner.
  const s = createCarState(0, 0, 0);
  const input = { steer: 0, throttle: 1, brake: 0, handbrake: false };
  let tMove = null, t60 = null;
  for (let i = 0; i < 120 * 6; i++) {
    const tel = stepVehicle(s, input, DT, null, carCfg, tyreCfg);
    const t = (i + 1) * DT;
    if (tMove === null && Math.abs(tel.vf) > 0.5) tMove = t;
    if (t60 === null && Math.abs(tel.vf) >= 27.78) t60 = t;
  }
  assert.ok(tMove !== null && tMove < 0.5, `car moves within 0.5s (got ${tMove})`);
  assert.ok(t60 !== null && t60 < 4.5, `0-60 mph in <4.5s (got ${t60})`);
});

test('launch control: W+S holds at bite point, release gives impulse', () => {
  const s = startState();
  const hold = { steer: 0, throttle: 1, brake: 1, handbrake: false };
  for (let i = 0; i < 120; i++) stepVehicle(s, hold, DT, track, carCfg, tyreCfg);
  const speed = Math.hypot(s.vx, s.vz);
  assert.ok(speed < 0.5, `held car stays put (got ${speed.toFixed(2)} m/s)`);
  assert.ok(s.rpm > 2600 && s.rpm < 3000, `rpm holds at 2,800 bite point (got ${Math.round(s.rpm)})`);
  assert.equal(s.launchHold, true);
  const go = { steer: 0, throttle: 1, brake: 0, handbrake: false };
  for (let i = 0; i < 240; i++) stepVehicle(s, go, DT, track, carCfg, tyreCfg);
  assert.ok(Math.hypot(s.vx, s.vz) > 3, 'release launches the car');
});

test('weight transfer: braking loads the front axle', () => {
  const s = startState();
  s.vx = Math.sin(s.heading) * 20; s.vz = Math.cos(s.heading) * 20;
  const brake = { steer: 0, throttle: 0, brake: 1, handbrake: false };
  const tel = stepVehicle(s, brake, DT, track, carCfg, tyreCfg);
  const staticFront = carCfg.mass * carCfg.g * carCfg.frontWeightRatio;
  assert.ok(tel.frontLoad > staticFront, `front load ${Math.round(tel.frontLoad)} > static ${Math.round(staticFront)}`);
});

test('deterministic: same inputs => identical final state (no Math.random in physics)', () => {
  const run = () => {
    const s = startState();
    for (let i = 0; i < 120 * 3; i++) {
      const steer = Math.sin(i / 60) * 0.4;
      stepVehicle(s, { steer, throttle: 1, brake: 0, handbrake: false }, DT, track, carCfg, tyreCfg);
    }
    return { x: s.x, z: s.z, heading: s.heading, rpm: s.rpm, gear: s.gear };
  };
  assert.deepEqual(run(), run());
});

// --- Regression: the M0 "car snaps sideways at 2 m/s with no steering input" bug.
// Root cause was an inverted lateral-force sign in the bicycle model: a rear slip
// angle produced a *positive* yaw moment, which is a positive feedback loop.

test('straight-line stability: no steering input + full throttle must not yaw', () => {
  const s = createCarState(0, 0, 0);
  const input = { steer: 0, throttle: 1, brake: 0, handbrake: false };
  let maxYaw = 0, maxAlpha = 0;
  for (let i = 0; i < 120 * 8; i++) {
    const tel = stepVehicle(s, input, DT, null, carCfg, tyreCfg);
    maxYaw = Math.max(maxYaw, Math.abs(tel.yawRate));
    maxAlpha = Math.max(maxAlpha, Math.abs(tel.alphaR));
  }
  assert.ok(maxYaw < 0.05, `yaw rate stayed near zero (max ${maxYaw.toFixed(3)} rad/s)`);
  assert.ok(Math.abs(s.heading) < 0.05, `heading held (got ${s.heading.toFixed(3)} rad)`);
  assert.ok(maxAlpha < 0.05, `rear slip stayed small (max ${maxAlpha.toFixed(3)} rad)`);
});

test('straight-line stability: a small yaw disturbance self-damps (no spin)', () => {
  const s = createCarState(0, 0, 0);
  s.vz = 30;                       // 30 m/s forward, matching a fast straight
  s.yawRate = 0.15;                // kick the tail
  const input = { steer: 0, throttle: 0.3, brake: 0, handbrake: false };
  let maxAbs = 0;
  for (let i = 0; i < 120 * 4; i++) {
    stepVehicle(s, input, DT, null, carCfg, tyreCfg);
    maxAbs = Math.max(maxAbs, Math.abs(s.yawRate));
  }
  assert.ok(maxAbs < 0.2, `disturbance did not grow (max ${maxAbs.toFixed(3)} rad/s)`);
  assert.ok(Math.abs(s.yawRate) < 0.05, `yaw rate decayed (got ${s.yawRate.toFixed(3)})`);
});

test('steering direction: input.steer > 0 turns the car to its right (+yaw)', () => {
  // Convention: heading h points forward (sin h, cos h); +x is the car's right.
  // A right turn therefore increases heading and yaw rate. Keyboard D/Right = +1.
  const s = createCarState(0, 0, 0);
  s.vz = 25;
  const input = { steer: 1, throttle: 0.4, brake: 0, handbrake: false };
  for (let i = 0; i < 60; i++) stepVehicle(s, input, DT, null, carCfg, tyreCfg);
  assert.ok(s.yawRate > 0, `right turn => positive yaw rate (got ${s.yawRate.toFixed(3)})`);
  assert.ok(s.heading > 0, `heading increased (got ${s.heading.toFixed(3)})`);

  const t = createCarState(0, 0, 0);
  t.vz = 25;
  const left = { steer: -1, throttle: 0.4, brake: 0, handbrake: false };
  for (let i = 0; i < 60; i++) stepVehicle(t, left, DT, null, carCfg, tyreCfg);
  assert.ok(t.yawRate < 0, `left turn => negative yaw rate (got ${t.yawRate.toFixed(3)})`);
});

// --- Regression: compound mu was only applied to longitudinal traction, so
// Soft/Medium/Hard all cornered at the same ~1.0 g.
test('cornering grip: compound mu reaches the lateral Pacejka path', () => {
  const cornerG = (tyre) => {
    const s = createCarState(0, 0, 0);
    s.vz = 40;
    let maxG = 0;
    for (let i = 0; i < 120 * 4; i++) {
      const tel = stepVehicle(s, { steer: 1, throttle: 0.2, brake: 0, handbrake: false }, DT, null, carCfg, tyre);
      maxG = Math.max(maxG, Math.abs(tel.latAccel) / 9.81);
    }
    return maxG;
  };
  const soft = cornerG(tyresCfg.compounds.soft);
  const hard = cornerG(tyresCfg.compounds.hard);
  assert.ok(soft > hard, `soft (${soft.toFixed(2)} g) out-grips hard (${hard.toFixed(2)} g)`);
  // A 550 hp GT3 car on slicks should pull GT3-ish cornering loads, not road-car ones.
  assert.ok(soft > 1.3 && soft < 2.2, `soft peak lateral ${soft.toFixed(2)} g in 1.3-2.2 g band`);
  assert.ok(cornerG(tyresCfg.compounds.medium) > 1.3, 'medium corners above 1.3 g');
});

test('telemetry: latAccel/longAccel are exported for the debug HUD', () => {
  const s = createCarState(0, 0, 0);
  s.vz = 30;
  const tel = stepVehicle(s, { steer: 0.6, throttle: 0.5, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  assert.equal(typeof tel.latAccel, 'number');
  assert.equal(typeof tel.longAccel, 'number');
  assert.ok(Number.isFinite(tel.latAccel) && Number.isFinite(tel.longAccel));
});

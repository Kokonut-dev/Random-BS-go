// Handedness / screen-mapping regression tests.
//
// The M0 build was internally self-consistent but visually mirrored: physics called
// right = (cos h, -sin h), which for the chase camera's actual placement renders on
// the LEFT of the screen. Pressing D therefore drove the car right in world space and
// LEFT on screen, which reads as "the left/right controls are backwards".
//
// Every unit test passed because they all spoke the same mirrored language. The only
// test that can catch this projects world points through a real three.js camera and
// asks which side of the screen they land on. That is what these tests do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { createCarState, stepVehicle, rightAxis } from '../src/engine/physics/vehicle.js';
import { ChaseCamera } from '../src/engine/camera.js';

const carCfg = JSON.parse(readFileSync(new URL('../src/config/car.json', import.meta.url)));
const tyresCfg = JSON.parse(readFileSync(new URL('../src/config/tyres.json', import.meta.url)));
const tyreCfg = tyresCfg.compounds[tyresCfg.defaultCompound];
const DT = 1 / 120;

// Build the camera exactly the way main.js does: spring camera behind the car,
// lookAt the spring look point. Returns a real three.js camera.
function gameCamera(x, z, heading) {
  const cam = new THREE.PerspectiveCamera(64, 16 / 9, 0.1, 1500);
  const st = { x, z, heading, yawRate: 0, nearestIdx: 0, vx: 0, vz: 0 };
  const chase = new ChaseCamera();
  chase.reset(st);
  const out = chase.update(1 / 60, st, null, 25);
  cam.position.set(out.pos.x, out.pos.y, out.pos.z);
  cam.lookAt(out.look.x, out.look.y, out.look.z);
  cam.updateMatrixWorld(true);
  return cam;
}

// NDC x: +1 is the right edge of the screen, -1 the left edge.
function ndcX(cam, x, y, z) {
  return new THREE.Vector3(x, y, z).project(cam).x;
}

test('screen: facing -z, world +x renders on the RIGHT', () => {
  // Pin the projection convention the rest of the suite relies on, straight from
  // three.js. The car drives toward -z and the chase camera sits at +z looking -z;
  // in that view world +x lands on the right half of the screen, and +x is the
  // physics driver-right axis.
  const cam = new THREE.PerspectiveCamera(64, 16 / 9, 0.1, 1500);
  cam.position.set(0, 3.6, 10); cam.lookAt(0, 1.2, -10); cam.updateMatrixWorld(true);
  assert.ok(ndcX(cam, 1.5, 0.5, -20) > 0, 'world +x must project to the right half');
  assert.ok(ndcX(cam, -1.5, 0.5, -20) < 0, 'world -x must project to the left half');
});

test('rightAxis: the driver right points to the right of the camera view', () => {
  for (const heading of [0, 0.7, 1.9, Math.PI / 2, -2.4, 3.0]) {
    const sx = 12, sz = -7;
    const cam = gameCamera(sx, sz, heading);
    const r = rightAxis(heading);
    // A point one metre to the driver's right of the car must render right of centre.
    const toRight = ndcX(cam, sx + r.x, 0.6, sz + r.z);
    const toLeft = ndcX(cam, sx - r.x, 0.6, sz - r.z);
    // r is the driver-right axis, so it must project to the right half of the view.
    assert.ok(toRight > 0.01,
      `heading ${heading.toFixed(2)}: driver-right must render right of centre (ndc ${toRight.toFixed(3)})`);
    assert.ok(toLeft < -0.01,
      `heading ${heading.toFixed(2)}: driver-left must render left of centre (ndc ${toLeft.toFixed(3)})`);
  }
});

test('chase camera sits behind the car and looks ahead of it', () => {
  const cam = new ChaseCamera();
  const state = { x: 5, z: -3, heading: 1.1, yawRate: 0, nearestIdx: 0, vx: 0, vz: 0 };
  cam.reset(state);
  // The camera works in the RENDERER frame, which is the negated physics forward
  // because the car model carries a 180-degree offset (see rendering/car.js).
  // Physics forward is (-sin h, -cos h).
  const fwdX = -Math.sin(state.heading), fwdZ = -Math.cos(state.heading);
  const behind = (cam.posSpring.p.x - state.x) * fwdX + (cam.posSpring.p.z - state.z) * fwdZ;
  const ahead = (cam.lookSpring.p.x - state.x) * fwdX + (cam.lookSpring.p.z - state.z) * fwdZ;
  assert.ok(behind < 0, `camera must sit behind the car (forward offset ${behind.toFixed(2)}m)`);
  assert.ok(ahead > 0, `look point must be ahead of the car (forward offset ${ahead.toFixed(2)}m)`);
});

test('cornering: holding D moves the car to the RIGHT on screen', () => {
  // The user-facing bug. Drive straight, then hold D, and check which side of the
  // screen the car ends up on relative to where it would have gone.
  const s = createCarState(0, 0, 0);
  s.vz = -25;
  const straight = { x: 0, z: -25 }; // where it would be with no steering
  for (let i = 0; i < 120; i++) {
    stepVehicle(s, { steer: 1, throttle: 0.4, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  }
  assert.ok(Math.abs(s.x) > 1, `sanity: the car actually turned (x ${s.x.toFixed(2)})`);

  // Camera placed exactly as the game places it at the entry of the corner.
  const cam = gameCamera(0, 0, 0);
  const sidewaysNdc = ndcX(cam, s.x, 0.6, s.z) - ndcX(cam, straight.x, 0.6, straight.z);
  assert.ok(sidewaysNdc > 0.02,
    `holding D must drift the car right on screen (ndc delta ${sidewaysNdc.toFixed(3)})`);
});

test('cornering: holding A moves the car to the LEFT on screen', () => {
  const s = createCarState(0, 0, 0);
  s.vz = -25;
  const straight = { x: 0, z: -25 };
  for (let i = 0; i < 240; i++) {
    stepVehicle(s, { steer: -1, throttle: 0.4, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  }
  const cam = gameCamera(0, 0, 0);
  const sidewaysNdc = ndcX(cam, s.x, 0.6, s.z) - ndcX(cam, straight.x, 0.6, straight.z);
  assert.ok(sidewaysNdc < -0.02,
    `holding A must drift the car left on screen (ndc delta ${sidewaysNdc.toFixed(3)})`);
});

test('chase camera holds its follow distance at speed (no backwards lag)', () => {
  // Regression: a plain spring chasing a moving target has a steady-state error of
  // v*c/k. At 40 m/s with the old k=28/c=12 that was 17 m, so the camera fell 25.5 m
  // behind instead of 9 m and the car appeared to run away from the player. Feeding the
  // target velocity forward cancels the error.
  const cam = new ChaseCamera();
  for (const speed of [0, 15, 40, 70]) {
    const st = { x: 0, z: 0, heading: 0, vx: 0, vz: -speed, nearestIdx: 0 };
    cam.reset(st);
    let out;
    const dt = 1 / 60;
    for (let i = 0; i < 400; i++) {
      st.x += st.vx * dt; st.z += st.vz * dt;
      out = cam.update(dt, st, null, speed);
    }
    const dist = Math.hypot(out.pos.x - st.x, out.pos.z - st.z);
    assert.ok(dist > 6.5 && dist < 11,
      `camera should hold ~9 m at ${speed} m/s (got ${dist.toFixed(1)} m)`);
    // And it must stay BEHIND the car, not drift in front of it.
    const fx = -Math.sin(st.heading), fz = -Math.cos(st.heading);
    const behind = (out.pos.x - st.x) * fx + (out.pos.z - st.z) * fz;
    assert.ok(behind < 0, `camera must sit behind the car at ${speed} m/s`);
  }
});

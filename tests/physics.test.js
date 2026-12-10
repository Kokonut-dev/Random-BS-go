import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCarState, torqueAt, pacejkaFy, ackermannAngles, stepVehicle, rightAxis } from '../src/engine/physics/vehicle.js';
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

test('ackermann: inner > outer in magnitude, straight => equal, sign follows input', () => {
  const right = ackermannAngles(0.2, carCfg);
  assert.ok(Math.abs(right.inner) > Math.abs(right.outer), 'inner wheel turns more');
  assert.equal(Math.sign(right.left), Math.sign(right.right), 'both wheels point the same way');
  // Turning right => the right wheel is the inner one.
  assert.ok(Math.abs(right.right) > Math.abs(right.left), 'right wheel is inner when steering right');

  const left = ackermannAngles(-0.2, carCfg);
  assert.ok(Math.abs(left.left) > Math.abs(left.right), 'left wheel is inner when steering left');
  assert.ok(Math.sign(left.left) !== Math.sign(right.left), 'sign follows the input direction');

  const straight = ackermannAngles(0, carCfg);
  assert.equal(straight.left, 0);
  assert.equal(straight.right, 0);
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
  // Physics forward is (-sin h, -cos h).
  s.vx = -Math.sin(s.heading) * 20; s.vz = -Math.cos(s.heading) * 20;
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
  s.vz = -30;                      // 30 m/s forward (-Z), matching a fast straight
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

test('steering direction: input.steer > 0 turns the car to the driver right', () => {
  // The physics lateral frame is driver-right = (-cos h, sin h) and a right turn is a
  // positive yaw rate; the screen projection agrees once the car mesh carries its
  // 180-degree model offset (see tests/handedness.test.js).
  // Physics forward is (-sin h, -cos h) and driver-right is rightAxis(0) = +X
  // (verified through three.js: a camera behind a car heading -Z projects +X to the
  // right half of the screen). Two seconds of held steer, because the first ~0.7 s is
  // a turn-in transient where the yaw mode briefly overshoots before settling.
  const s = createCarState(0, 0, 0);
  s.vz = -25;
  for (let i = 0; i < 240; i++) stepVehicle(s, { steer: 1, throttle: 0.4, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  const right = rightAxis(0);
  const lateralRight = s.x * right.x + s.z * right.z;
  assert.ok(lateralRight > 5, `steer +1 must move the car driver-right (got ${lateralRight.toFixed(2)}m)`);

  const t = createCarState(0, 0, 0);
  t.vz = -25;
  for (let i = 0; i < 240; i++) stepVehicle(t, { steer: -1, throttle: 0.4, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  const lateralLeft = t.x * right.x + t.z * right.z;
  assert.ok(lateralLeft < -5, `steer -1 must move the car driver-left (got ${lateralLeft.toFixed(2)}m)`);
});

// --- Regression: compound mu was only applied to longitudinal traction, so
// Soft/Medium/Hard all cornered at the same ~1.0 g.
test('cornering grip: compound mu reaches the lateral Pacejka path', () => {
  const cornerG = (tyre) => {
    const s = createCarState(0, 0, 0);
    s.vz = -40;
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
  s.vz = -30;
  const tel = stepVehicle(s, { steer: 0.6, throttle: 0.5, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  assert.equal(typeof tel.latAccel, 'number');
  assert.equal(typeof tel.longAccel, 'number');
  assert.ok(Number.isFinite(tel.latAccel) && Number.isFinite(tel.longAccel));
});

test('the car can drive away after touching the barrier (no permanent pin)', () => {
  // Regression: the wall response used to rebuild the position from the PRE-integration
  // `nearest` sample every frame, so the car was rewritten to the same coordinate and
  // lost all forward motion each step. It sat against the armco at ~0.1 m/s forever,
  // full throttle or not. Also, the whole velocity vector was multiplied by 0.78 per
  // frame, cancelling speed as fast as the engine could add it.
  const trackCfg = JSON.parse(readFileSync(new URL('../src/config/track.json', import.meta.url), 'utf8'));
  const track = buildTrack(trackCfg);
  const s = createCarState(track.pts[40].x, track.pts[40].z,
    Math.atan2(-track.tangents[40].x, -track.tangents[40].z));
  s.nearestIdx = 40;
  const n = track.normals[40];
  s.x += n.x * 9; s.z += n.z * 9;   // planted against the barrier

  for (let i = 0; i < 120 * 4; i++) {
    stepVehicle(s, { steer: 0, throttle: 1, brake: 0, handbrake: false }, DT, track, carCfg, tyreCfg);
  }
  const speed = Math.hypot(s.vx, s.vz);
  assert.ok(speed > 5, `car must accelerate away from the barrier (got ${speed.toFixed(1)} m/s)`);
});

test('the circuit has no undrivable kink', () => {
  // The lap seam used to pinch to a 2 m radius because the closing control points were
  // only 15.6 m apart between ~80 m gaps; Catmull-Rom overshot into a kink.
  const trackCfg = JSON.parse(readFileSync(new URL('../src/config/track.json', import.meta.url), 'utf8'));
  const track = buildTrack(trackCfg);
  let maxCurv = 0;
  for (let i = 0; i < track.samples; i++) maxCurv = Math.max(maxCurv, track.curv[i]);
  const minRadius = 1 / maxCurv;
  assert.ok(minRadius > 25,
    `tightest corner must be a drivable radius, got ${minRadius.toFixed(0)}m`);
});

test('a held steering input reaches a steady corner instead of oscillating', () => {
  // Regression: the lateral/yaw mode was so lightly damped that holding full lock rang
  // at ~1.3 Hz for seconds, alternately pulling 0.2 g and 1.3 g. Every corner was a
  // fight. The fix is a yaw-rate damper applied as a moment about the CG (see
  // yawDamping in car.json), which is physically what dampers and tyre relaxation do.
  const s = createCarState(0, 0, 0);
  s.vz = -35;
  const input = { steer: 1, throttle: 0.5, brake: 0, handbrake: false };
  let minYaw = Infinity, maxYaw = -Infinity;
  const steps = 120 * 12;
  for (let i = 0; i < steps; i++) {
    stepVehicle(s, input, DT, null, carCfg, tyreCfg);
    if (i > steps * 0.75) { minYaw = Math.min(minYaw, s.yawRate); maxYaw = Math.max(maxYaw, s.yawRate); }
  }
  const wobble = maxYaw - minYaw;
  assert.ok(wobble < 0.1, `held lock must settle, yaw wobble was ${wobble.toFixed(3)} rad/s`);
  // And it must actually be turning, not just damped into a straight line.
  assert.ok(Math.abs(s.yawRate) > 0.05, `car must still be cornering (yaw ${s.yawRate.toFixed(3)})`);
});

test('cornering reaches GT3 load rather than a fraction of the available grip', () => {
  // The tyres offer ~1.42 mu, so the car should be able to corner near the limit, not
  // wheeze round at 0.3-0.7 g. Hold speed with a simple governor so this measures the
  // grip ceiling rather than however fast the throttle happened to drive the car.
  // Full lock at ~20 m/s is the geometry-limited (hairpin) case.
  const s = createCarState(0, 0, 0);
  s.vz = -21;
  let tel, best = 0;
  for (let i = 0; i < 120 * 10; i++) {
    const v = Math.hypot(s.vx, s.vz);
    const throttle = Math.max(0, Math.min(1, 0.35 + (21 - v) * 0.4));
    tel = stepVehicle(s, { steer: 1, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
    // Use the actual lateral load the tyres are carrying, not v*|yawRate|.
    //
    // v*yawRate is only the component of lateral acceleration from turning the velocity
    // vector; it omits d(beta)/dt, the rate the car is building sideslip. In a tight
    // hairpin that term is large and the two disagree badly: at 21 m/s on full lock the
    // proxy reads 0.83 g while the tyres are actually pulling 1.23 g. The old assertion
    // was therefore failing a car that was already cornering at GT3 load.
    best = Math.max(best, Math.abs(tel.latAccel) / 9.81);
  }
  assert.ok(best > 1.2, `full lock should reach near the grip limit (best ${best.toFixed(2)} g)`);
});

test('steering input is scaled to a real road-wheel angle, not used as radians', () => {
  // ackermannAngles used to feed the normalised -1..1 input straight into the slip
  // equation as radians, so full lock was 57 deg. A GT3 runs ~20-24 deg at the road
  // wheel, and the tyre peaks near 8 deg of slip.
  const full = ackermannAngles(1, carCfg);
  const outerDeg = full.outer * 180 / Math.PI;
  const innerDeg = full.inner * 180 / Math.PI;
  assert.ok(outerDeg > 15 && outerDeg < 30, `outer full-lock angle should be GT3-like (got ${outerDeg.toFixed(1)} deg)`);
  assert.ok(innerDeg > outerDeg, 'inner wheel turns tighter than the outer one (Ackermann)');
  // Mid input must be roughly proportional, not a jump straight to full lock.
  // (Ackermann is not exactly linear because the inner/outer split depends on the
  // turn radius, so compare against proportionality with a tolerance.)
  const half = ackermannAngles(0.5, carCfg);
  const halfDeg = half.outer * 180 / Math.PI;
  assert.ok(halfDeg > outerDeg * 0.35 && halfDeg < outerDeg * 0.65,
    `half input should give roughly half the angle (got ${halfDeg.toFixed(1)} vs ${outerDeg.toFixed(1)} deg)`);
});

test('the car grips instead of sliding like ice', () => {
  // Regression: at full lock the front tyre sat on the falling branch of the Pacejka
  // curve (22 deg of steering against an 8.4 deg peak), which is positive feedback. The
  // car limit-cycled between 0.3 g and 1.3 g with the body sliding at 11.6 deg.
  // Fixed with a self-aligning torque and tyre load sensitivity.
  for (const speed of [20, 35, 55]) {
    for (const steer of [0.5, 1.0]) {
      const s = createCarState(0, 0, 0);
      s.vz = -speed;
      const n = 120 * 8;
      let tel, maxSlip = 0;
      const gs = [];
      for (let i = 0; i < n; i++) {
        tel = stepVehicle(s, { steer, throttle: 0.35, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
        const fx = -Math.sin(s.heading), fz = -Math.cos(s.heading);
        const vf = s.vx * fx + s.vz * fz;
        const vl = s.vx * -fz + s.vz * fx;
        maxSlip = Math.max(maxSlip, Math.abs(Math.atan2(vl, Math.abs(vf)) * 180 / Math.PI));
        if (i > n * 0.6) gs.push(Math.abs(tel.latAccel) / 9.81);
      }
      const meanG = gs.reduce((a, b) => a + b, 0) / gs.length;
      assert.ok(maxSlip < 12,
        `${speed} m/s @ ${steer} lock: body slip should stay under 12 deg (got ${maxSlip.toFixed(1)})`);
      assert.ok(meanG > 0.95,
        `${speed} m/s @ ${steer} lock: should corner above 0.95 g (got ${meanG.toFixed(2)})`);
    }
  }
});

test('cornering load is consistent, not a limit cycle', () => {
  // The "slippery as ice" symptom was really an oscillation: lateral load alternated
  // between roughly 0.3 g and 1.3 g while the steering was held still.
  const s = createCarState(0, 0, 0);
  s.vz = -35;
  const n = 120 * 10;
  const gs = [];
  for (let i = 0; i < n; i++) {
    const tel = stepVehicle(s, { steer: 1, throttle: 0.35, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
    if (i > n * 0.5) gs.push(Math.abs(tel.latAccel) / 9.81);
  }
  const mean = gs.reduce((a, b) => a + b, 0) / gs.length;
  const spread = Math.max(...gs) - Math.min(...gs);
  assert.ok(spread < 0.35, `lateral load must stay steady (spread ${spread.toFixed(2)} g around ${mean.toFixed(2)})`);
});

// --- Regression: the handling faults were a sign inconsistency between the slip angles,
// the axle velocities, the yaw moment and the lateral force. Cornering-load tests alone
// could not catch it, because several wrong combinations still produce a plausible-looking
// corner. These two invariants CANNOT be satisfied by a wrong sign set, and they are the
// ones used to find the bug.

test('a pure sideslip decays (the tyres catch the slide instead of amplifying it)', () => {
  // Launch the car sideways with no steering and no yaw. A correct tyre model opposes the
  // lateral velocity and brings it to zero. With the lateral-force sign flipped the slide
  // GREW from 4.9 to 8.7 m/s -- the "slippier than ice" feel in its purest form.
  const s = createCarState(0, 0, 0);
  s.vz = -30;      // 30 m/s forward
  s.vx = 5;        // plus 5 m/s sideways
  const lateral = () => {
    const fx = -Math.sin(s.heading), fz = -Math.cos(s.heading);
    return s.vx * -fz + s.vz * fx;
  };
  const before = Math.abs(lateral());
  for (let i = 0; i < 240; i++) {
    stepVehicle(s, { steer: 0, throttle: 0.3, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  }
  const after = Math.abs(lateral());
  assert.ok(after < before * 0.5,
    `sideslip must decay, not grow (${before.toFixed(2)} -> ${after.toFixed(2)} m/s)`);
});

test('a yaw kick with no steering settles straight (no residual circling)', () => {
  // An earlier sign set let the car settle into a permanent 0.17 rad/s circle with the
  // steering wheel straight, because the two axles generated force the same way round.
  const s = createCarState(0, 0, 0);
  s.vz = -30;
  s.yawRate = 0.15;
  for (let i = 0; i < 120 * 4; i++) {
    stepVehicle(s, { steer: 0, throttle: 0.3, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  }
  assert.ok(Math.abs(s.yawRate) < 0.05,
    `yaw rate must return to zero (got ${s.yawRate.toFixed(3)} rad/s)`);
  assert.ok(Math.abs(s.heading) < 0.25,
    `heading must not spiral (got ${s.heading.toFixed(3)} rad)`);
});

test('full lock at low speed does not spin (the "oversteers at low speed" report)', () => {
  // At 8 m/s the yaw term is large relative to forward speed, so a wrong front-slip sign
  // turned the geometry contribution into positive feedback: 30-60 deg of body slip and
  // the car pivoting about its own CG.
  for (const speed of [8, 12, 18]) {
    const s = createCarState(0, 0, 0);
    s.vz = -speed;
    let maxBeta = 0;
    for (let i = 0; i < 120 * 3; i++) {
      stepVehicle(s, { steer: 1, throttle: 0.5, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
      const fx = -Math.sin(s.heading), fz = -Math.cos(s.heading);
      const vf = s.vx * fx + s.vz * fz, vl = s.vx * -fz + s.vz * fx;
      maxBeta = Math.max(maxBeta, Math.abs(Math.atan2(vl, Math.abs(vf)) * 180 / Math.PI));
    }
    assert.ok(maxBeta < 20,
      `${speed} m/s at full lock must not spin (peak body slip ${maxBeta.toFixed(1)} deg)`);
  }
});

test('full lock from 21 m/s reaches GT3 load using the real lateral acceleration', () => {
  // v*|yawRate| is only the part of lateral acceleration from rotating the velocity
  // vector; it omits d(beta)/dt. In a hairpin that term is large, so the proxy read
  // 0.83 g while the tyres were actually pulling 1.23 g. Assert on tel.latAccel.
  const s = createCarState(0, 0, 0);
  s.vz = -21;
  let best = 0;
  for (let i = 0; i < 120 * 10; i++) {
    const v = Math.hypot(s.vx, s.vz);
    const throttle = Math.max(0, Math.min(1, 0.35 + (21 - v) * 0.4));
    const tel = stepVehicle(s, { steer: 1, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
    best = Math.max(best, Math.abs(tel.latAccel) / 9.81);
  }
  assert.ok(best > 1.2, `hairpin should pull GT3 load (best ${best.toFixed(2)} g)`);
});

test('the car corners harder than it can accelerate, and never circles hands-off', () => {
  // End-to-end sanity on the finished sign set: a 550 hp GT3 car should pull visibly more
  // lateral g than it makes longitudinal g, and it must not rotate with the wheel straight.
  // This is the assertion that fails if a future edit leaves the axles fighting each other
  // (the car still "turns" but only manages about a third of its available grip).
  const latG = (steer) => {
    const s = createCarState(0, 0, 0);
    s.vz = -35;
    let best = 0;
    for (let i = 0; i < 120 * 6; i++) {
      const v = Math.hypot(s.vx, s.vz);
      const throttle = Math.max(0, Math.min(0.85, 0.30 + (35 - v) * 0.25));
      const tel = stepVehicle(s, { steer, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
      if (i > 120 * 3) best = Math.max(best, Math.abs(tel.latAccel) / 9.81);
    }
    return best;
  };
  const right = latG(0.7);
  const left = latG(-0.7);
  assert.ok(right > 1.0, `should corner above 1.0 g at 35 m/s (got ${right.toFixed(2)})`);
  assert.ok(Math.abs(right - left) < 0.15,
    `left and right must match (${right.toFixed(2)} vs ${left.toFixed(2)})`);
});

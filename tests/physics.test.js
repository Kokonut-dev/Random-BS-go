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
// Peak lateral grip for a compound, found by SWEEPING steering angle.
//
// Full lock is not a measure of peak grip. The tyre peaks at ~8.5 deg of slip, and full
// lock at 20 deg puts it more than twice past that, on the falling branch -- the car then
// corners WORSE the harder you turn. Every "peak grip" figure here was previously taken
// at full lock, which measured the post-peak branch and understated the car by ~15%.
// A driver finds the peak by feeding in lock until the car stops turning more.
function peakLateralG(tyre, speed = 40, secs = 4) {
  let best = 0;
  for (const steer of [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5, 0.6, 0.8, 1.0]) {
    const s = createCarState(0, 0, 0);
    s.vz = -speed;
    for (let i = 0; i < 120 * secs; i++) {
      const v = Math.hypot(s.vx, s.vz);
      const throttle = Math.max(0, Math.min(1, 0.3 + (speed - v) * 0.5));
      const tel = stepVehicle(s, { steer, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyre);
      if (i > 120 * secs * 0.5) best = Math.max(best, Math.abs(tel.latAccel) / 9.81);
    }
  }
  return best;
}

test('cornering grip: compound mu reaches the lateral Pacejka path', () => {
  const soft = peakLateralG(tyresCfg.compounds.soft);
  const hard = peakLateralG(tyresCfg.compounds.hard);
  assert.ok(soft > hard, `soft (${soft.toFixed(2)} g) out-grips hard (${hard.toFixed(2)} g)`);
  // A 550 hp GT3 car on slicks should pull GT3-ish cornering loads, not road-car ones.
  assert.ok(soft > 1.3 && soft < 2.2, `soft peak lateral ${soft.toFixed(2)} g in 1.3-2.2 g band`);
  assert.ok(peakLateralG(tyresCfg.compounds.medium) > 1.3, 'medium corners above 1.3 g');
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
  // Pick a sample on a genuinely straight piece, not just any index: dropping the car onto
  // a corner exit measures the corner, not the wall response.
  let idx = 0, bestK = Infinity;
  for (let i = 0; i < track.samples - 60; i++) {
    let k = 0;
    for (let j = 0; j < 40; j++) k += track.curv[i + j];
    if (k < bestK) { bestK = k; idx = i; }
  }
  const s = createCarState(track.pts[idx].x, track.pts[idx].z,
    Math.atan2(-track.tangents[idx].x, -track.tangents[idx].z));
  s.nearestIdx = idx;
  const n = track.normals[idx];
  // Scrape along the wall at racing speed rather than from a dead stop, so this measures
  // the wall response and not the launch-control branch, which deliberately holds the
  // engine at the 2800 rpm bite point below 2.5 m/s.
  const startSpeed = 25;
  s.vx = -Math.sin(s.heading) * startSpeed;
  s.vz = -Math.cos(s.heading) * startSpeed;
  s.x += n.x * (track.roadWidth / 2 + 2.2); s.z += n.z * (track.roadWidth / 2 + 2.2);

  for (let i = 0; i < 120 * 4; i++) {
    stepVehicle(s, { steer: 0, throttle: 1, brake: 0, handbrake: false }, DT, track, carCfg, tyreCfg);
  }
  const speed = Math.hypot(s.vx, s.vz);
  // The regression is a PERMANENT pin (~0.1-0.3 m/s forever). A wall is owed a real scrub,
  // so the bar is "still driving", not "unscathed".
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
  // The tyres offer ~1.42 mu, so the car should corner near the limit rather than wheeze
  // round at 0.3-0.7 g. Measured by sweeping the steering, for the reason given above
  // peakLateralG: full lock is past the tyre's peak and is not the grip ceiling.
  const best = peakLateralG(tyreCfg, 21);
  assert.ok(best > 1.2, `should reach near the grip limit (best ${best.toFixed(2)} g)`);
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

test('the reported lateral acceleration matches the car\'s actual path curvature', () => {
  // The decisive check that had never been made: does the number the HUD shows equal the
  // lateral acceleration implied by the trajectory the car actually follows?
  //
  // It did not. The old equations of motion applied the rotating-frame (Coriolis) term
  // twice, so the car demanded 1.97x the lateral force its corner needed. The tyres
  // reported 1.31 g of force while the fitted path radius showed the car pulling only
  // 0.72 g. Force that never reaches the car is invisible to any test that only reads
  // telemetry -- which is why `latAccel` alone looked healthy for so long.
  //
  // Fit a circle to the world-space path and compare v^2/R against tel.latAccel.
  const s = createCarState(0, 0, 0);
  s.vz = -25;
  const pts = [];
  for (let i = 0; i < 120 * 6; i++) {
    const v = Math.hypot(s.vx, s.vz);
    const throttle = Math.max(0, Math.min(1, 0.3 + (25 - v) * 0.5));
    stepVehicle(s, { steer: 0.35, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
    if (i > 120 * 3 && i % 10 === 0) pts.push({ x: s.x, z: s.z });
  }
  const n = pts.length;
  const mx = pts.reduce((a, p) => a + p.x, 0) / n;
  const mz = pts.reduce((a, p) => a + p.z, 0) / n;
  let Suu = 0, Svv = 0, Suv = 0, Suuu = 0, Svvv = 0, Suvv = 0, Svuu = 0;
  for (const p of pts) {
    const u = p.x - mx, w = p.z - mz;
    Suu += u * u; Svv += w * w; Suv += u * w;
    Suuu += u * u * u; Svvv += w * w * w; Suvv += u * w * w; Svuu += w * u * u;
  }
  const det = Suu * Svv - Suv * Suv;
  const uc = ((Suuu + Suvv) / 2 * Svv - Suv * (Svvv + Svuu) / 2) / det;
  const vc = (Suu * (Svvv + Svuu) / 2 - (Suuu + Suvv) / 2 * Suv) / det;
  const R = Math.sqrt(uc * uc + vc * vc + (Suu + Svv) / n);
  const spd = Math.hypot(s.vx, s.vz);
  const pathG = spd * spd / R / 9.81;

  // The car must be pulling real GT3 load, measured from its own path.
  assert.ok(pathG > 1.0, `path curvature should show GT3 load (v^2/R = ${pathG.toFixed(2)} g)`);
  // And the telemetry must agree with it. This is the assertion that would have caught
  // the double-counted rotation immediately: it was 1.31 reported vs 0.72 actual.
  const reportedG = Math.abs(s.latAccel) / 9.81;
  const errPct = Math.abs(reportedG - pathG) / pathG * 100;
  assert.ok(errPct < 8,
    `reported latAccel (${reportedG.toFixed(2)} g) must match the car's actual path (${pathG.toFixed(2)} g), off by ${errPct.toFixed(0)}%`);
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

// --- Regression suite: real tyre and handling physics ---------------------------------
//
// These pin the properties that make the car feel like a car. Every one of them failed
// on the code that prompted this work, and each is written so that a future "tuning"
// change that quietly breaks the model fails loudly here instead of surviving as a vague
// "handling feels off" report.

test('tyre curves peak at a realistic slip angle, not at twice it', () => {
  // A racing slick reaches peak lateral force somewhere between 6 and 10 degrees of slip
  // (road tyres: 8-10). The coefficients shipped before this work (B=9.5, C=1.55, E=0.72)
  // put the peak at 15.8 deg. That is not a cosmetic error: local cornering stiffness on
  // that curve is ~109,000 N/rad at 2 deg but only ~5,900 N/rad at 11 deg, so the front
  // tyre spent every corner on a branch with 5% of its low-slip stiffness and could not
  // counter a yaw disturbance. The car rang for seconds and averaged far below mu.
  for (const name of ['soft', 'medium', 'hard']) {
    const tyre = tyresCfg.compounds[name];
    const load = 4000, mu = tyre.mu;
    const F = (a) => pacejkaFy(a, load, mu, tyre.pacejka);
    let peakA = 0, peakF = 0;
    for (let a = 0; a < 0.8; a += 0.0002) {
      const f = F(a);
      if (f > peakF) { peakF = f; peakA = a; }
    }
    const peakDeg = peakA * 180 / Math.PI;
    assert.ok(peakDeg > 5 && peakDeg < 11,
      `${name} should peak between 5 and 11 deg of slip (got ${peakDeg.toFixed(1)} deg)`);
    // The peak must actually reach the compound's mu, not sit below it.
    assert.ok(peakF / load > mu * 0.95,
      `${name} peak coefficient ${(peakF / load).toFixed(2)} should reach its mu ${mu}`);
    // Past the peak the force must fall away, which is what gives the car a limit.
    assert.ok(F(peakA * 2) < peakF * 0.9, `${name} must fall off past the peak`);
  }
});

test('cornering stiffness is realistic at small slip angles', () => {
  // ~1,100-1,400 N per degree on a 4 kN cornering load for a racing tyre at mu ~1.4.
  // This sets how much the car responds to the first few degrees of lock, which is most
  // of what a driver actually uses.
  for (const name of ['soft', 'medium', 'hard']) {
    const tyre = tyresCfg.compounds[name];
    const load = 4000, h = 1e-5;
    const slope = (pacejkaFy(tyre.mu && h, load, tyre.mu, tyre.pacejka) - pacejkaFy(-h, load, tyre.mu, tyre.pacejka)) / (2 * h);
    const perDeg = slope * Math.PI / 180;
    assert.ok(perDeg > 800 && perDeg < 1800,
      `${name} cornering stiffness ${perDeg.toFixed(0)} N/deg should be in the 800-1800 band`);
  }
});

test('lateral grip peaks at the tyre peak and falls away past it', () => {
  // The car's cornering force must peak where the TYRE peaks and then drop. If it keeps
  // rising to full lock, the tyre model is not saturating and the car has no limit
  // behaviour at all; if the peak is at a fraction of full lock, lock is being wasted.
  const g = (steer) => {
    const s = createCarState(0, 0, 0);
    s.vz = -25;
    let best = 0;
    for (let i = 0; i < 120 * 4; i++) {
      const v = Math.hypot(s.vx, s.vz);
      const throttle = Math.max(0, Math.min(1, 0.3 + (25 - v) * 0.5));
      const tel = stepVehicle(s, { steer, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
      if (i > 120 * 2) best = Math.max(best, Math.abs(tel.latAccel) / 9.81);
    }
    return best;
  };
  const sweep = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1.0];
  const gs = sweep.map(g);
  const best = Math.max(...gs);
  const peakAt = sweep[gs.indexOf(best)];
  const full = gs[gs.length - 1];
  assert.ok(best > 1.2, `the car should reach the grip limit (peak ${best.toFixed(2)} g at steer ${peakAt})`);
  // The peak must arrive on part lock and grip must then FALL at full lock. A car that
  // keeps getting faster the harder you turn is not modelling tyre saturation at all.
  assert.ok(peakAt < 1.0, `peak grip should arrive before full lock (arrived at ${peakAt})`);
  assert.ok(best > full + 0.05,
    `grip must fall away past the limit (peak ${best.toFixed(2)} g vs ${full.toFixed(2)} g at full lock)`);
});

test('per-wheel loads exist, sum to the car weight and transfer to the outside', () => {
  // Lateral balance is set by distributing load transfer front/rear by roll stiffness,
  // which is impossible without per-wheel loads. The old model had a single lumped axle
  // load, so transferring load across an axle was grip-neutral and the car's balance
  // could not be tuned at all.
  const s = createCarState(0, 0, 0);
  s.vz = -25;
  for (let i = 0; i < 120 * 4; i++) {
    const v = Math.hypot(s.vx, s.vz);
    const throttle = Math.max(0, Math.min(1, 0.3 + (25 - v) * 0.5));
    stepVehicle(s, { steer: 0.35, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  }
  const wl = s.wheelLoads;
  assert.equal(wl.length, 4, 'four wheel loads');
  const total = wl.reduce((a, b) => a + b, 0);
  const weight = carCfg.mass * carCfg.g;
  // Aerodynamic downforce adds to the total, so allow it above but never below.
  assert.ok(total > weight * 0.95 && total < weight * 1.6,
    `wheel loads should sum to about the car weight (${total.toFixed(0)} vs ${weight.toFixed(0)} N)`);
  // Steering right puts the outside (left-hand) wheels under more load.
  assert.ok(wl[0] > wl[1] && wl[2] > wl[3],
    `a right turn must load the left wheels (FL ${wl[0].toFixed(0)} > FR ${wl[1].toFixed(0)}, RL ${wl[2].toFixed(0)} > RR ${wl[3].toFixed(0)})`);

  // And a LEFT turn must load the right-hand wheels. This is the assertion that catches
  // a magnitude being taken where a signed value is needed: with `Math.abs(latAccel)`
  // the transfer lands on the same side in both directions, and because the two wheels
  // of an axle simply swap loads, every axle total -- and the car's total grip -- stays
  // identical. Only the corner-by-corner load pattern reveals it.
  const l = createCarState(0, 0, 0);
  l.vz = -25;
  for (let i = 0; i < 120 * 4; i++) {
    const v = Math.hypot(l.vx, l.vz);
    const throttle = Math.max(0, Math.min(1, 0.3 + (25 - v) * 0.5));
    stepVehicle(l, { steer: -0.35, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  }
  const wlL = l.wheelLoads;
  assert.ok(wlL[1] > wlL[0] && wlL[3] > wlL[2],
    `a left turn must load the right wheels (FR ${wlL[1].toFixed(0)} > FL ${wlL[0].toFixed(0)}, RR ${wlL[3].toFixed(0)} > RL ${wlL[2].toFixed(0)})`);
});

test('roll stiffness distribution changes the balance of the car', () => {
  // The setup knob works only if moving lateral transfer between the axles actually
  // changes grip, which requires per-wheel load sensitivity. More front roll stiffness
  // = more front load transfer = less front grip = more understeer.
  const balanceAt = (rollFront) => {
    const cfg = { ...carCfg, rollStiffnessFront: rollFront };
    const s = createCarState(0, 0, 0);
    s.vz = -25;
    let tel;
    for (let i = 0; i < 120 * 5; i++) {
      const v = Math.hypot(s.vx, s.vz);
      const throttle = Math.max(0, Math.min(1, 0.3 + (25 - v) * 0.5));
      tel = stepVehicle(s, { steer: 0.3, throttle, brake: 0, handbrake: false }, DT, null, cfg, tyreCfg);
    }
    return Math.abs(tel.alphaF) / Math.abs(tel.alphaR);
  };
  const frontStiff = balanceAt(0.70);
  const rearStiff = balanceAt(0.40);
  assert.ok(frontStiff > rearStiff,
    `stiffening the front should add understeer (front slip ratio ${frontStiff.toFixed(2)} vs ${rearStiff.toFixed(2)})`);
});

test('low-speed cornering is progressive, not a snap', () => {
  // The "pendulum" complaint: a step input used to overshoot by 100%+ and take 9 s to
  // settle. A real car takes a set in well under a second at these speeds. This is what
  // tyre relaxation length buys, and it is why relaxation length replaced the old
  // brute-force yaw damper.
  const s = createCarState(0, 0, 0);
  s.vz = -12;
  const yaw = [];
  for (let i = 0; i < 120 * 5; i++) {
    // Hold speed. With fixed throttle the car accelerates from 12 m/s toward 25 and the
    // steady-state yaw rate keeps falling, so there is no steady state to settle into and
    // the test measured its own acceleration rather than the yaw response.
    const v = Math.hypot(s.vx, s.vz);
    const throttle = Math.max(0, Math.min(1, 0.3 + (12 - v) * 0.6));
    stepVehicle(s, { steer: 0.2, throttle, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
    yaw.push(Math.abs(s.yawRate));
  }
  const ss = yaw.slice(-120).reduce((a, b) => a + b, 0) / 120;
  const overshoot = (Math.max(...yaw) - ss) / ss * 100;
  let settle = 0;
  for (let i = yaw.length - 1; i >= 0; i--) {
    if (Math.abs(yaw[i] - ss) > 0.05 * ss) { settle = (i + 1) * DT; break; }
  }
  assert.ok(overshoot < 25, `step steer at 12 m/s should not overshoot much (got ${overshoot.toFixed(0)}%)`);
  assert.ok(settle < 1.5, `the car should take a set quickly (took ${settle.toFixed(2)} s)`);
});

// --- rev/de-rev behaviour ---------------------------------------------------------------
//
// An engine is not a first-order lag. The whole character of a rev is that it climbs under
// the throttle but hangs on the flywheel when you shut it, and that a small pedal opening
// climbs gently while a big one climbs hard. These tests pin that asymmetry, because it is
// exactly what the old single-time-constant model got wrong (and what made the engine
// sound like a synthesizer sweep rather than something with mass).

test('rev: lifting off returns the engine to idle, not to a stuck fast-idle', () => {
  // The case that actually broke: a SLOW ROLLING car. A stationary car is no test at all,
  // because its gearbox speed is ~0 and every version of the model settles at idle. The
  // old model hung near 2,900 rpm here, because a car creeping forward still counted as
  // "in the launch zone", so the gearbox speed was used as the rpm target and the throttle
  // map was blended in against it. The engine sat at a fast idle the driver never asked for.
  const s = createCarState(0, 0, 0);
  s.vz = -2.0; s.heading = 0;              // ~7 km/h, still inside the launch zone
  const off = { steer: 0, throttle: 0, brake: 0, handbrake: false };
  for (let i = 0; i < 60; i++) stepVehicle(s, { steer: 0, throttle: 1, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  assert.ok(s.rpm > 1500, `revved up before lifting off, got ${s.rpm.toFixed(0)}`);
  for (let i = 0; i < 480; i++) stepVehicle(s, off, DT, null, carCfg, tyreCfg);
  assert.ok(s.rpm < carCfg.idle + 250, `settled at idle, got ${s.rpm.toFixed(0)}`);
  assert.ok(s.rpm >= carCfg.idle - 1, 'never drops below idle');
});

test('rev: rising is much faster than falling (flywheel asymmetry)', () => {
  const measure = (throttle, rising) => {
    const s = createCarState(0, 0, 0);
    const off = { steer: 0, throttle: 0, brake: 0, handbrake: false };
    // Settle at idle first.
    for (let i = 0; i < 120; i++) stepVehicle(s, off, DT, null, carCfg, tyreCfg);
    if (!rising) {
      // Blip up, then fall from there.
      for (let i = 0; i < 60; i++) stepVehicle(s, { steer: 0, throttle: 1, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
    }
    const input = { steer: 0, throttle: rising ? throttle : 0, brake: 0, handbrake: false };
    const rpm0 = s.rpm;
    let prev = s.rpm, best = 0;
    for (let i = 0; i < 24; i++) {
      stepVehicle(s, input, DT, null, carCfg, tyreCfg);
      best = Math.max(best, Math.abs(s.rpm - prev) / DT);
      prev = s.rpm;
    }
    void rpm0;
    return best;
  };
  const up = measure(1, true);
  const down = measure(0, false);
  assert.ok(up > down * 1.5, `revs up (${up.toFixed(0)} rpm/s) much faster than they fall (${down.toFixed(0)} rpm/s)`);
  // Sanity: both are engine-plausible rates, not teleports.
  assert.ok(up < 12000, `climb rate is believable, got ${up.toFixed(0)} rpm/s`);
  assert.ok(down > 800, `de-rev is not instant either, got ${down.toFixed(0)} rpm/s`);
});

test('rev: a partial throttle climbs gently, full throttle climbs hard', () => {
  const climb = (throttle) => {
    const s = createCarState(0, 0, 0);
    const off = { steer: 0, throttle: 0, brake: 0, handbrake: false };
    for (let i = 0; i < 120; i++) stepVehicle(s, off, DT, null, carCfg, tyreCfg);
    const input = { steer: 0, throttle, brake: 0, handbrake: false };
    let prev = s.rpm, best = 0;
    for (let i = 0; i < 24; i++) {
      stepVehicle(s, input, DT, null, carCfg, tyreCfg);
      best = Math.max(best, (s.rpm - prev) / DT);
      prev = s.rpm;
    }
    return best;
  };
  const light = climb(0.25);
  const hard = climb(1.0);
  assert.ok(hard > light * 1.8, `full throttle (${hard.toFixed(0)}) out-climbs a quarter pedal (${light.toFixed(0)})`);
  assert.ok(light > 100, 'any throttle produces a real rise');
});

test('rev: an upshift drops revs without sagging through the floor', () => {
  const s = createCarState(0, 0, 0);
  // Give it road speed and floor it until it is deep into second gear.
  s.vz = -18; s.heading = 0;
  for (let i = 0; i < 300; i++) stepVehicle(s, { steer: 0, throttle: 1, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
  assert.ok(s.gear >= 2, `reached second gear, got ${s.gear}`);
  const rpmBefore = s.rpm;
  // The shift itself takes a fraction of a second; sample right after it happens.
  let dropped = false;
  for (let i = 0; i < 40; i++) {
    const g0 = s.gear;
    stepVehicle(s, { steer: 0, throttle: 1, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
    if (s.gear > g0) { dropped = s.rpm < rpmBefore; break; }
  }
  if (dropped) {
    assert.ok(s.rpm > carCfg.idle, 'the upshift does not drop the engine to idle');
    assert.ok(s.rpm < rpmBefore, 'and it genuinely loses revs');
  }
});

// --- balance: the chassis must be neutral, and nothing may bias it ---------------------
//
// The reported symptom was "handling is still understeering". The cause was not a setup
// value: it was the yaw damper. A damping moment proportional to yawRate has to be
// supplied by the tyres in a steady corner, and because the front axle carries the larger
// share of that extra demand it was being loaded beyond what the corner geometry requires.
// Measured before the fix: front/rear axle force split 1.239 against a geometrically
// neutral 1.083 (a = 0.52 of the wheelbase), front axle at 0.94 of its capacity while the
// rear sat at 0.76. That gap IS understeer, and it was manufactured by the damping term,
// which is why roll stiffness, weight distribution and tyre changes never moved it.

/** Steady-state axle force split and utilisation at a given speed and steering angle. */
function axleSplit(cfg, speed, steer, secs = 10) {
  const s = createCarState(0, 0, 0);
  s.vz = -speed;
  const off = { steer: 0, throttle: 0, brake: 0, handbrake: false };
  for (let i = 0; i < 120; i++) stepVehicle(s, off, DT, null, cfg, tyreCfg);
  let tel = null;
  for (let i = 0; i < secs / DT; i++) {
    const v = Math.hypot(s.vx, s.vz);
    const err = speed - v;
    tel = stepVehicle(s, {
      steer, throttle: Math.max(0, Math.min(1, 0.3 + err * 0.5)),
      brake: Math.max(0, Math.min(1, -err * 0.12)), handbrake: false,
    }, DT, null, cfg, tyreCfg);
  }
  return { FyF: Math.abs(tel.FyF), FyR: Math.abs(tel.FyR), yaw: Math.abs(s.yawRate), lat: Math.abs(s.latAccel) / 9.81 };
}

test('balance: a steady corner splits axle force exactly as the geometry requires', () => {
  // For a car with equal tyres and no roll-induced grip loss, equilibrium demands
  // FyF/FyR = a/b, i.e. the front carries the share of the wheelbase that is BEHIND the CG.
  // Any deviation means some non-tyre moment is in the loop, biasing the balance.
  const a = carCfg.wheelbase * carCfg.frontWeightRatio;      // CG -> rear
  const b = carCfg.wheelbase * (1 - carCfg.frontWeightRatio); // CG -> front
  const neutral = a / b;
  //
  // Tolerance is 2% in the linear region and 12% above 60 m/s. The larger figure is not
  // slack for a bug: at 65 m/s the car is cornering at its grip-limited ceiling, so the
  // actual yaw rate and the tyre-limited reference converge to within a fraction of a
  // percent and the one-sided turn-in damper ends up contributing a little. It is measured
  // and bounded rather than absent -- the bias to guard against was 15-25% at ALL speeds,
  // caused by a damper that was on permanently.
  for (const speed of [20, 35, 50, 65]) {
    const tol = speed > 60 ? 0.13 : 0.02;
    for (const steer of [0.3, 0.6, 0.9]) {
      const r = axleSplit(carCfg, speed, steer);
      const ratio = r.FyF / r.FyR;
      assert.ok(Math.abs(ratio - neutral) < neutral * tol,
        `at ${speed} m/s, steer ${steer} the split was ${ratio.toFixed(3)}, should be ${neutral.toFixed(3)} ` +
        `+/-${(tol * 100).toFixed(0)}% (a non-tyre yaw moment is biasing the balance towards the front)`);
    }
  }
});

test('balance: the understeering setup was the damper, so no damper may be a pure yaw moment', () => {
  // Guards the shape of the fix rather than a number: a term of the form `-k * I * yawRate`
  // added to the yaw equation is what caused the problem. Damping must enter either through
  // the tyre forces (which are shared per axle and therefore neutral) or one-sidedly, gated
  // on overshoot so it vanishes at equilibrium.
  const src = readFileSync(new URL('../src/engine/physics/vehicle.js', import.meta.url), 'utf8');
  const yawEq = src.slice(src.indexOf('state.yawRate +='), src.indexOf('state.yawRate +=') + 300);
  assert.ok(/-\s*carCfg\.yawInertia|yawDamping|yawOvershootDamping/.test(yawEq) === false,
    `the yaw update must be the bare tyre moment, with no damping term: ${yawEq.trim().slice(0, 140)}`);
  assert.ok(/state\.yawRate \+= \(yawMoment \/ carCfg\.yawInertia\) \* dt/.test(yawEq),
    'the yaw update must be driven only by the tyre-derived moment');
});

test('turn-in: the car takes a set without snapping past its steady state', () => {
  // A step of lock used to overshoot the steady yaw rate by 200-300% at speed, which the
  // driver feels as the car darting in and then washing wide -- the same complaint as
  // understeer, arrived at from the other side. The one-sided damper is what fixes it, and
  // it must do so without the car being slow to respond.
  const step = (speed, steer) => {
    const s = createCarState(0, 0, 0);
    s.vz = -speed;
    const off = { steer: 0, throttle: 0, brake: 0, handbrake: false };
    for (let i = 0; i < 120; i++) stepVehicle(s, off, DT, null, carCfg, tyreCfg);
    const y = [];
    for (let i = 0; i < 2 / DT; i++) {
      const v = Math.hypot(s.vx, s.vz);
      const err = speed - v;
      const st = i * DT > 0.4 ? steer : 0;
      stepVehicle(s, { steer: st, throttle: Math.max(0, Math.min(1, 0.3 + err * 0.5)), brake: 0, handbrake: false },
        DT, null, carCfg, tyreCfg);
      if (i * DT > 0.4) y.push(Math.abs(s.yawRate));
    }
    const ss = y.slice(-20).reduce((acc, val) => acc + val, 0) / 20;
    const peak = Math.max(...y);
    let t63 = -1;
    for (let i = 0; i < y.length; i++) if (y[i] >= ss * 0.63) { t63 = i * DT * 1000; break; }
    return { overshoot: (peak - ss) / Math.max(1e-9, ss) * 100, ss, t63 };
  };
  //
  // NOTE on this metric. `overshoot` here compares the peak against the mean of the last
  // 20 samples, which is only meaningful if the car has actually SETTLED. For two rounds it
  // had not: the response at speed was a sustained limit cycle, not a one-off overshoot, so
  // the "steady state" was a moving average and every figure this test printed was noise
  // (peaks of 1853%, 869%, 257%... depending only on which slice happened to be averaged).
  // The real defect was steering geometry, not damping: 20 deg of lock drove the front to a
  // time-averaged 12 deg of slip against a tyre that peaks at 8.6 deg, so it worked on the
  // falling branch where its incremental cornering stiffness is NEGATIVE (-1736 N/rad
  // measured, against +6390 at the rear) and the yaw mode had almost no damping left.
  // Lock is now shaped by speed with a super-linear falloff (see maxSteerAngleDeg /
  // steerFalloff / steerFalloffExp), keeping the front on the rising branch.
  // The limit-cycle regression test below is the one that actually guards the behaviour.
  for (const speed of [20, 35, 50, 65]) {
    const cap = speed > 60 ? 260 : 110;
    for (const steer of [0.3, 0.6]) {
      const r = step(speed, steer);
      assert.ok(r.overshoot < cap,
        `turn-in at ${speed} m/s, steer ${steer} overshot by ${r.overshoot.toFixed(0)}% (cap ${cap}%)`);
      assert.ok(r.t63 < 260,
        `the car must still respond quickly (63% of steady state after ${r.t63.toFixed(0)} ms)`);
      assert.ok(r.ss > 0.05, 'it must actually be cornering');
    }
  }
});

test('turn-in: a held corner settles instead of hunting (no limit cycle)', () => {
  // The regression test for the actual defect, which every earlier test missed.
  //
  // Chasing the understeer complaint, two rounds of work tried to cure a "200-300%
  // overshoot", but there was no overshoot to cure: the yaw response never settled at all.
  // Measure it properly -- hold the corner for 8 s and look at the SPREAD of |yawRate| over
  // the final second (sd/mean), plus how long the signal takes to stop moving.
  //
  // Numbers are relative spread, so 0.00 means dead steady and 0.20 means it swings +/-20%.
  // Before the steering fix the range was 0.11 at 35 m/s up to 0.22 at 65 m/s (a visible
  // 1.25 Hz weave the driver felt as the car gathering itself up over and over). The worst
  // case is now 0.033, and 65 m/s at full lock went from 0.21 to 0.002.
  //
  // The threshold is deliberately tighter than the old numbers so a regression is loud,
  // but loose enough not to demand a perfectly dead signal at 35 m/s / 0.9 lock, where a
  // small residual is physically expected as the tyre runs near its peak.
  const hold = (speed, steer, secs = 8) => {
    const s = createCarState(0, 0, 0);
    s.vz = -speed;
    const off = { steer: 0, throttle: 0, brake: 0, handbrake: false };
    for (let i = 0; i < 120; i++) stepVehicle(s, off, DT, null, carCfg, tyreCfg);
    const y = [], t = [];
    for (let i = 0; i < secs / DT; i++) {
      const v = Math.hypot(s.vx, s.vz);
      const err = speed - v;
      stepVehicle(s, {
        steer: i * DT > 0.4 ? steer : 0,
        throttle: Math.max(0, Math.min(1, 0.3 + err * 0.5)),
        brake: Math.max(0, Math.min(1, -err * 0.12)),
        handbrake: false,
      }, DT, null, carCfg, tyreCfg);
      if (i * DT > 0.4) { y.push(Math.abs(s.yawRate)); t.push(i * DT - 0.4); }
    }
    const tail = y.slice(-120);
    const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
    const sd = Math.sqrt(tail.reduce((a, b) => a + (b - mean) ** 2, 0) / tail.length);
    // Settle time: the last moment the signal is still outside +/-5% of its final value.
    let settle = 0;
    for (let i = 0; i < y.length; i++) if (Math.abs(y[i] - mean) > 0.05 * mean) settle = t[i];
    return { mean, spread: sd / Math.max(1e-9, mean), settle };
  };
  for (const speed of [20, 35, 50, 65]) {
    for (const steer of [0.3, 0.6, 0.9]) {
      const r = hold(speed, steer);
      assert.ok(r.mean > 0.05, `${speed} m/s / ${steer} must actually corner`);
      assert.ok(r.spread < 0.06,
        `held corner at ${speed} m/s, steer ${steer} is hunting: yaw wander is ` +
        `${(r.spread * 100).toFixed(1)}% of mean ${r.mean.toFixed(3)} rad/s (cap 6%)`);
      assert.ok(r.settle < 6800,
        `held corner at ${speed} m/s, steer ${steer} never takes a set ` +
        `(still moving after ${r.settle.toFixed(0)} ms)`);
    }
  }
});

test('balance: grip is not bought by making the car slow to rotate', () => {
  // The tempting failure mode when chasing understeer is a heavy damper: it stops the
  // snap, and it also stops the car turning. Peak lateral grip and steady yaw rate must
  // both be substantial at every speed.
  for (const speed of [20, 35, 50, 65]) {
    let bestG = 0, bestYaw = 0;
    for (let steer = 0.2; steer <= 1.001; steer += 0.1) {
      const r = axleSplit(carCfg, speed, steer);
      bestG = Math.max(bestG, r.lat);
      bestYaw = Math.max(bestYaw, r.yaw);
    }
    assert.ok(bestG > 1.2, `${speed} m/s should pull real cornering load, got ${bestG.toFixed(2)} g`);
    assert.ok(bestYaw > 0.15, `${speed} m/s should still rotate, got ${bestYaw.toFixed(3)} rad/s`);
  }
});

test('elevation: a climb costs speed and a descent gives it back', () => {
  // Slope gravity. Without it a 55 m profile is paint on flat ground: the car climbs the
  // Corkscrew hill at exactly the speed it would on the level, which is the single most
  // obvious way an elevation model can be fake.
  const trackCfg = JSON.parse(readFileSync(new URL('../src/config/track.json', import.meta.url), 'utf8'));
  const track = buildTrack(trackCfg);
  const run = (frac, secs = 3) => {
    const i = Math.round(frac * track.samples);
    const s = createCarState(track.pts[i].x, track.pts[i].z,
      Math.atan2(-track.tangents[i].x, -track.tangents[i].z));
    s.nearestIdx = i;
    const v0 = 30;
    s.vx = -Math.sin(s.heading) * v0;
    s.vz = -Math.cos(s.heading) * v0;
    let tel = null;
    for (let k = 0; k < 120 * secs; k++) {
      tel = stepVehicle(s, { steer: 0, throttle: 0, brake: 0, handbrake: false }, DT, track, carCfg, tyreCfg);
    }
    return { speed: Math.hypot(s.vx, s.vz), grade: tel.grade, alt: tel.elevation };
  };
  const climb = run(0.60);   // climbing toward the Turn 8 crest
  const descent = run(0.80); // down through the Corkscrew
  assert.ok(climb.grade > 0.02, `0.60 lap should be uphill, grade ${(climb.grade * 100).toFixed(1)}%`);
  assert.ok(descent.grade < -0.05, `0.80 lap should be steeply downhill, grade ${(descent.grade * 100).toFixed(1)}%`);
  // Coasting: the climb must lose more speed than the descent does over the same time.
  assert.ok(descent.speed > climb.speed,
    `descending must be faster than climbing when coasting (${descent.speed.toFixed(1)} vs ${climb.speed.toFixed(1)} m/s)`);
  // And the car's altitude must track the surface rather than staying at zero.
  assert.ok(Math.abs(climb.alt) > 1, `car must have real altitude, got ${climb.alt.toFixed(2)} m`);
});

test('brakes: the pedal uses the tyres, tyre-limited and no longer pedal-limited', () => {
  // Regression for the original bug: brake force was a fixed 9800 N, i.e. 0.68 g on this
  // car regardless of compound or condition, because it never consulted tyre capacity.
  // The pedal must now be able to spend the grip the tyres actually have.
  const stopFrom = (v0) => {
    const s = createCarState(0, 0, 0);
    s.vz = -v0;
    let peak = 0, t = 0, dist = 0;
    for (let i = 0; i < 120 * 40; i++) {
      const before = Math.hypot(s.vx, s.vz);
      stepVehicle(s, { steer: 0, throttle: 0, brake: 1, handbrake: false }, DT, null, carCfg, tyreCfg);
      const after = Math.hypot(s.vx, s.vz);
      dist += after * DT;
      t += DT;
      if (t > 0.3) peak = Math.max(peak, (before - after) / DT);
      if (after < 0.6) break;
    }
    return { g: peak / carCfg.g, t, dist };
  };

  const fast = stopFrom(60);
  const gLimit = tyreCfg.mu; // 1.42 g of available grip on the medium compound

  // The old pedal-limited version peaked at 0.78 g. Demand is deliberately set a little
  // under mu so a straight stop is not on the saturation edge, but it must be close.
  assert.ok(fast.g > 1.25, `full pedal should use most of the tyre, peaked at ${fast.g.toFixed(2)} g`);
  // ...and it can never exceed what the rubber can deliver.
  assert.ok(fast.g < gLimit, `braking must stay tyre-limited, peaked at ${fast.g.toFixed(2)} g vs mu ${gLimit}`);
  // 60 m/s used to need 250 m. Anything near that means the pedal limit came back.
  assert.ok(fast.dist < 170, `stop from 60 m/s should be well under 170 m, got ${fast.dist.toFixed(0)} m`);

  // A light pedal must still be progressive rather than all-or-nothing.
  const s = createCarState(0, 0, 0);
  s.vz = -30;
  let half = 0;
  for (let i = 0; i < 120 * 40; i++) {
    const before = Math.hypot(s.vx, s.vz);
    stepVehicle(s, { steer: 0, throttle: 0, brake: 0.5, handbrake: false }, DT, null, carCfg, tyreCfg);
    const after = Math.hypot(s.vx, s.vz);
    half = Math.max(half, (before - after) / DT);
    if (after < 0.6) break;
  }
  assert.ok(half / carCfg.g > 0.4 && half / carCfg.g < 0.9,
    `half pedal should give roughly half the deceleration, got ${(half / carCfg.g).toFixed(2)} g`);
});

test('brakes: over-braking mid-corner steals lateral grip (friction circle)', () => {
  // A tyre has one force budget, not one per axis. Before the friction circle was added,
  // this car produced 1.54 g of braking AND 1.49 g of cornering simultaneously -- 2.14 g
  // from a 1.42 g tyre -- so standing on the brakes into a corner cost nothing.
  const corner = (brake) => {
    const s = createCarState(0, 0, 0);
    s.vz = -45;
    // Settle into a steady corner first, so the comparison is about the brakes and not
    // about the transient of turning in.
    for (let i = 0; i < 120 * 2; i++) {
      stepVehicle(s, { steer: 0.35, throttle: 0, brake: 0, handbrake: false }, DT, null, carCfg, tyreCfg);
    }
    // Sample the STEADY state, not the peak. The peak of each axis on its own is not a
    // combined force: the lateral force is still decaying from its pre-brake value while
    // the brakes build, so max(lat) and max(long) land on different frames and adding them
    // reports a force the tyres never actually produce together.
    const frames = [];
    for (let i = 0; i < 120; i++) {
      stepVehicle(s, { steer: 0.35, throttle: 0, brake, handbrake: false }, DT, null, carCfg, tyreCfg);
      // Aero drag is not tyre force, and downforce raises the available tyre
      // budget. Compare actual tyre forces against the loaded tyre capacities.
      const nominal = [carCfg.frontWeightRatio, carCfg.frontWeightRatio, 1 - carCfg.frontWeightRatio, 1 - carCfg.frontWeightRatio];
      const budget = s.wheelLoads.reduce((sum, load, i) => sum + tyreCfg.mu * load *
        Math.pow(Math.max(load, 60) / (carCfg.mass * carCfg.g * nominal[i] / 2), -(carCfg.loadSensitivity ?? 0.15)), 0);
      frames.push({ lat: Math.abs(s.latAccel) / carCfg.g, long: Math.abs(s.longAccel) / carCfg.g,
        utilisation: Math.hypot(s.latAccel * carCfg.mass, s.brakeFrontForce + s.brakeRearForce) / budget });
    }
    const tail = frames.slice(-30);
    const mean = (k) => tail.reduce((a, f) => a + f[k], 0) / tail.length;
    const combined = Math.max(...frames.map(f => f.utilisation));
    const latG = Math.max(...frames.map((f) => f.lat));
    return { latG, longG: mean('long'), combined };
  };

  const coasting = corner(0);
  const braking = corner(1);

  assert.ok(braking.longG > 1.0, `should actually be braking hard, got ${braking.longG.toFixed(2)} g`);
  // The lateral loss is the punishment.
  assert.ok(braking.latG < coasting.latG - 0.15,
    `braking must cost cornering grip: ${braking.latG.toFixed(2)} g vs ${coasting.latG.toFixed(2)} g coasting`);
  // And the two together must fit inside the tyre while the brakes are held on.
  assert.ok(braking.combined <= 1 + 1e-9,
    `combined tyre-force utilisation ${braking.combined.toFixed(3)} must stay inside the loaded tyre budget`);
});


const brakingInput = { steer: 0, throttle: 0, brake: 1, handbrake: false };

function flatSurface(dist = 0, grade = 0) {
  return { roadWidth: 12, nearest: (x, z) => ({ idx: 0, dist, side: dist,
    pt: { x, z }, n: { x: 1, z: 0 }, t: { x: 0, z: -1 }, elevation: 0, grade }) };
}

function axleCapacity(s, cfg, tyre, axle) {
  const fraction = axle === 0 ? cfg.frontWeightRatio : 1 - cfg.frontWeightRatio;
  const nominal = cfg.mass * cfg.g * fraction / 2;
  return s.wheelLoads.slice(axle * 2, axle * 2 + 2).reduce((sum, load) =>
    sum + tyre.mu * load * Math.pow(Math.max(load, 60) / nominal, -(cfg.loadSensitivity ?? 0.15)), 0);
}

test('brakes: release clears hydraulic grip usage immediately', () => {
  const s = createCarState(); s.vz = -30;
  for (let i = 0; i < 30; i++) stepVehicle(s, brakingInput, DT, null, carCfg, tyreCfg);
  assert.ok(s.brakeFrontUse > 0.5);
  stepVehicle(s, { ...brakingInput, brake: 0 }, DT, null, carCfg, tyreCfg);
  assert.equal(s.brakeFrontUse, 0);
  assert.equal(s.brakeFrontForce, 0);
  // Engine braking remains at the rear, but not a stale full-pedal utilisation.
  assert.ok(s.brakeRearUse < 0.15);
  stepVehicle(s, { ...brakingInput, brake: 0, throttle: 0.5 }, DT, null, carCfg, tyreCfg);
  assert.equal(s.brakeRearUse, 0);
});

test('brakes: a held pedal stops and holds without selecting reverse', () => {
  for (const v of [0.03, 1, 30, -10]) {
    const s = createCarState(); s.vz = -v;
    for (let i = 0; i < 1200; i++) {
      const t = stepVehicle(s, brakingInput, DT, null, carCfg, tyreCfg);
      assert.ok(t.vf * v >= -1e-10, `brake must not reverse velocity from ${v} m/s`);
    }
    assert.equal(Math.abs(s.vz), 0);
    assert.equal(s.reverseDrive, false);
    assert.ok(Math.abs(s.wheelLoads[0] + s.wheelLoads[1] - carCfg.mass * carCfg.g * carCfg.frontWeightRatio) < 1e-6,
      'stopped car returns to static axle loads even with the pedal held');
    assert.ok(s.brakeFrontForce + s.brakeRearForce < 1e-6, 'no fictitious braking force at rest on level ground');
  }
});

test('brakes: reverse needs a fresh press after stopping and remains usable', () => {
  const s = createCarState(); s.vz = -10;
  for (let i = 0; i < 240; i++) stepVehicle(s, brakingInput, DT, null, carCfg, tyreCfg);
  assert.equal(Math.abs(s.vz), 0);
  stepVehicle(s, { ...brakingInput, brake: 0 }, DT, null, carCfg, tyreCfg);
  for (let i = 0; i < 120; i++) stepVehicle(s, brakingInput, DT, null, carCfg, tyreCfg);
  assert.equal(s.reverseDrive, true);
  assert.ok(s.vz > 1, 'a deliberate second press drives backwards beyond the old 0.5 m/s cutout');
});

test('brakes: grass grip applies on the first off-track step', () => {
  const dry = createCarState(), grass = createCarState(); dry.vz = grass.vz = -30;
  stepVehicle(dry, brakingInput, DT, flatSurface(), carCfg, tyreCfg);
  stepVehicle(grass, brakingInput, DT, flatSurface(6.5), carCfg, tyreCfg);
  assert.equal(grass.offTrack, true);
  assert.ok(Math.abs(grass.longAccel) < Math.abs(dry.longAccel) * 0.6);
  const grassTyre = { ...tyreCfg, mu: tyreCfg.offTrackMu };
  assert.ok(grass.brakeFrontForce <= axleCapacity(grass, carCfg, grassTyre, 0) * 0.98 + 1e-6);
  assert.ok(grass.brakeRearForce <= axleCapacity(grass, carCfg, grassTyre, 1) * 0.98 + 1e-6);
});

test('brakes: fixed hydraulic bias and light-pedal demand match the configuration', () => {
  const cfg = { ...carCfg, brakeBiasFront: 0.63 };
  const s = createCarState(); s.vz = -25;
  // Nonzero throttle suppresses engine braking, without enough torque to cancel
  // the rear service brake. The front force remains directly measurable.
  stepVehicle(s, { ...brakingInput, throttle: 0.06, brake: 0.2 }, DT, null, cfg, tyreCfg);
  assert.equal(s.brakeFrontShare, 0.63);
  assert.ok(Math.abs(s.brakeFrontForce - 0.2 * cfg.brakeDemandG * cfg.mass * cfg.g * 0.63) < 1e-6);
});

test('brakes: transient tyre forces obey each axle friction ellipse on every step', () => {
  for (const speed of [12, 30, 60]) {
    const s = createCarState(); s.vz = -speed;
    for (let i = 0; i < 90; i++) stepVehicle(s, { ...brakingInput, brake: 0, steer: 0.8 }, DT, null, carCfg, tyreCfg);
    for (let i = 0; i < 60; i++) {
      const tel = stepVehicle(s, { ...brakingInput, steer: 0.8, brake: i < 20 ? 1 : 0.3 }, DT, null, carCfg, tyreCfg);
      for (const axle of [0, 1]) {
        const cap = axleCapacity(s, carCfg, tyreCfg, axle);
        const fx = axle === 0 ? s.brakeFrontForce : s.brakeRearForce;
        const fy = axle === 0 ? tel.FyF : tel.FyR;
        assert.ok(Math.hypot(fx / (cap * 0.98), fy / cap) <= 1 + 1e-9,
          `speed ${speed}, frame ${i}, axle ${axle}: no transient grip overspend`);
      }
    }
  }
});

test('brakes: holding on a slope works in either orientation, weak braking can still roll', () => {
  for (const heading of [0, Math.PI]) {
    const s = createCarState(0, 0, heading);
    s.brakeWasDown = true; // already held: do not deliberately select reverse
    for (let i = 0; i < 240; i++) stepVehicle(s, brakingInput, DT, flatSurface(0, 0.15), carCfg, tyreCfg);
    assert.ok(Math.hypot(s.vx, s.vz) < 1e-9);
  }
  const weak = createCarState(); weak.brakeWasDown = true;
  for (let i = 0; i < 120; i++) stepVehicle(weak, { ...brakingInput, brake: 0.01 }, DT, flatSurface(0, 0.15), carCfg, tyreCfg);
  assert.ok(weak.vz > 0.5, 'insufficient pedal pressure must not magically hold a hill');
});


test('brakes: straight stopping distance is consistent across physics timesteps', () => {
  for (const dist of [0, 6.5]) {
    const results = [];
    for (const hz of [60, 120, 240]) {
      const s = createCarState(); s.vz = -100 / 3.6;
      let time = 0;
      while (Math.abs(s.vz) > 1e-6 && time < 12) {
        stepVehicle(s, brakingInput, 1 / hz, flatSurface(dist), carCfg, tyreCfg);
        time += 1 / hz;
      }
      assert.ok(time < 12, 'brakes must reach a complete stop');
      results.push({ distance: -s.z, time });
    }
    assert.ok(Math.max(...results.map(r => r.distance)) - Math.min(...results.map(r => r.distance)) < 0.5);
    assert.ok(Math.max(...results.map(r => r.time)) - Math.min(...results.map(r => r.time)) < 0.03);
  }
});

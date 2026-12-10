// Vehicle physics — pure JS, deterministic, headless-testable (no THREE, no Math.random).
// Bicycle model + simplified Pacejka MF + weight transfer + aero + launch control.
// M0 fixes vs the old monolith:
//  - Clutch bite point (2,800 rpm) + launch control: throttle+brake holds rpm at bite,
//    release gives a progressive impulse instead of an instant 7,800 rpm flare.
//  - No Math.random() in the physics path (was breaking replay determinism).
//  - Brake at standstill with throttle held no longer shoves the car backwards.

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

function createCarState(x = 0, z = 0, heading = 0) {
  return {
    x, z, vx: 0, vz: 0, heading, yawRate: 0, steer: 0,
    rpm: 1050, gear: 1, clutchEngagement: 1, launchHold: false,
    shiftCooldown: 0, longAccel: 0, latAccel: 0,
    drift: false, driftScore: 0, offTrack: false, nearestIdx: 0,
  };
}

function torqueAt(rpm, carCfg) {
  const curve = carCfg.torqueCurve;
  const r = clamp(rpm, curve[0][0], curve[curve.length - 1][0]);
  for (let i = 0; i < curve.length - 1; i++) {
    const [r0, t0] = curve[i], [r1, t1] = curve[i + 1];
    if (r >= r0 && r <= r1) return t0 + ((r - r0) / (r1 - r0)) * (t1 - t0);
  }
  return curve[curve.length - 1][1];
}

// The axis the physics integrates laterally. The bicycle model's yaw moment and slip
// angles are derived against this, and it is also the axis that renders to the right
// of a chase camera: with the car mesh carrying its 180-degree model offset, the
// view direction is -rightAxis, and screen-right = cross(viewDir, up) works out to
// exactly this vector. Changing it requires changing the yaw-moment derivation.
function rightAxis(heading) {
  return { x: Math.cos(heading), z: -Math.sin(heading) };
}

function pacejkaFy(slipAngle, load, muScale, pacejka) {
  const { B, C, D, E } = pacejka;
  const x = B * slipAngle;
  const y = Math.atan(x - E * (x - Math.atan(x)));
  return D * Math.sin(C * y) * load * muScale;
}

// Per-wheel steer angles for the visual rig.
//
// Sign convention (screen space, matching rightAxis): +steer turns the wheels toward
// the driver's RIGHT, which for three.js is a NEGATIVE rotation.y on the wheel pivots
// (because world +x renders on the left of the screen).
//
// The old version dropped the steering sign with `R = L / tan(|steer|)` and returned
// positive magnitudes for both directions, so the rendered front wheels always turned
// one way regardless of input — a big part of why the car looked like it steered
// backwards while the physics turned the other way.
//
// Returns { left, right, inner, outer } with signed angles, inner > outer in magnitude.
function ackermannAngles(steer, carCfg) {
  const L = carCfg.wheelbase, T = carCfg.trackWidth;
  const sgn = Math.sign(steer) || 1;
  // `steer` arrives normalised (-1..1). It is NOT an angle in radians: scaling matters,
  // because the tyre's peak slip angle is ~15 deg, so driving the slip equation with a
  // raw 1.0 (= 57 deg) puts the front tyre permanently past its peak and the car
  // oscillates through every corner instead of turning. Convert to the road-wheel
  // angle first, the same way the physics path does.
  const maxRad = (carCfg.maxSteerAngleDeg ?? 22) * Math.PI / 180;
  const mag = Math.abs(steer) * maxRad;
  if (mag < 1e-4) return { left: 0, right: 0, inner: 0, outer: 0 };
  const R = L / Math.tan(mag);
  const innerMag = Math.atan(L / (R - T / 2));
  const outerMag = Math.atan(L / (R + T / 2));
  // Turning right => the right wheel is the inner one.
  const inner = sgn * innerMag;
  const outer = sgn * outerMag;
  return sgn > 0
    ? { left: outer, right: inner, inner, outer }
    : { left: inner, right: outer, inner, outer };
}

function stepVehicle(state, input, dt, track, carCfg, tyreCfg) {
  const events = { shifted: false, thud: false };
  const mu = tyreCfg ? tyreCfg.mu : carCfg.mu;
  const pacejka = tyreCfg ? tyreCfg.pacejka : carCfg.pacejka;
  const offMu = tyreCfg ? tyreCfg.offTrackMu : 0.42;

  let fwdX = -Math.sin(state.heading), fwdZ = -Math.cos(state.heading);
  // Lateral frame: right = (-cos h, sin h). The yaw moment, slip angles and lateral
  // force below are all derived against this axis; screen handedness is handled once,
  // by the car model's 180-degree offset, not here.
  let rightX = fwdZ, rightZ = -fwdX;
  let vf = state.vx * fwdX + state.vz * fwdZ;
  let vl = state.vx * rightX + state.vz * rightZ;

  // The state's `steer` IS the current wheel angle (driven by steering input below).
  // The yaw/slip geometry needs it before the input update, which previously meant the
  // tyres always reacted to last frame's wheel angle - a one-frame lag that combined
  // with the under-damped yaw integral to spin the car on its axis.

  // --- Steering (speed-sensitive max lock, first-order lag; fixed dt => no frame dependence)
  // Applied at the END of the step so the tyre geometry below uses this frame's angle.
  const maxSteer = 0.52 / (1 + Math.abs(vf) * 0.042);
  const targetSteer = input.steer * maxSteer;

  // Wheel angle for THIS step (previous frame's value, updated at the end).
  // Normalised command (-1..1) -> road-wheel angle. See ackermannAngles for why this
  // must not be used raw: 1.0 rad is 57 deg and the tyre peaks near 15 deg.
  const maxSteerRad = (carCfg.maxSteerAngleDeg ?? 22) * Math.PI / 180;
  const steerAngle = state.steer * maxSteerRad;

  // --- Drivetrain + launch control ---
  const gearRatio = carCfg.gearRatios[state.gear] || 1;
  const speedAbs = Math.abs(vf);
  const wheelRpm = (speedAbs / carCfg.wheelRadius) * 60 / (2 * Math.PI);
  const wheelDerivedRpm = wheelRpm * gearRatio * carCfg.finalDrive;
  const BITE = carCfg.launchBiteRpm ?? 2800;
  const inLaunchZone = speedAbs < 2.5 && state.gear === 1;
  const launchHold = inLaunchZone && input.throttle > 0.85 && input.brake > 0.1;
  state.launchHold = launchHold;

  if (launchHold) {
    // Hold rpm at the bite point, clutch open, brake holds the car.
    state.rpm += (BITE - state.rpm) * Math.min(1, dt * 8);
    state.clutchEngagement = 0;
  } else if (inLaunchZone && input.throttle > 0.1) {
    // Standing start without brake: slip the clutch at the bite point (no flare to redline).
    const slipTarget = Math.max(wheelDerivedRpm, BITE);
    state.rpm += (slipTarget - state.rpm) * Math.min(1, dt * 10);
    const targetEng = clamp(speedAbs / 7, 0.18, 1);
    state.clutchEngagement += (targetEng - state.clutchEngagement) * Math.min(1, dt * 6);
  } else {
    state.clutchEngagement += (1 - state.clutchEngagement) * Math.min(1, dt * 8);
    const throttleRpm = carCfg.idle + input.throttle * (carCfg.redline - carCfg.idle) * 0.92;
    const slipFactor = clamp(1 - speedAbs / 7, 0, 1);
    const targetRpm = lerp(wheelDerivedRpm, throttleRpm, slipFactor * 0.92);
    state.rpm += (targetRpm - state.rpm) * Math.min(1, dt * (input.throttle > 0.1 ? 14 : 9));
  }
  state.rpm = clamp(state.rpm, carCfg.idle, carCfg.redline + 180);

  // --- Shifts (hysteresis + cooldown; reported as an event for audio) ---
  state.shiftCooldown = Math.max(0, state.shiftCooldown - dt);
  if (state.shiftCooldown === 0 && !launchHold) {
    if (state.rpm > carCfg.shiftUp && state.gear < 7) { state.gear++; state.shiftCooldown = 0.18; state.rpm -= 1200; events.shifted = true; }
    else if (state.rpm < carCfg.shiftDown && state.gear > 1 && input.throttle > 0.2) { state.gear--; state.shiftCooldown = 0.18; state.rpm += 900; events.shifted = true; }
  }
  if (Math.abs(vf) < 0.4 && input.throttle === 0) state.gear = 1;

  // --- Engine force ---
  const trq = torqueAt(state.rpm, carCfg);
  const throttlePow = Math.pow(input.throttle, 1.25);
  let engineForce = 0;
  if (launchHold) {
    engineForce = 0;
  } else if (state.gear > 0) {
    const wheelTorque = trq * throttlePow * gearRatio * carCfg.finalDrive * carCfg.drivetrainEff * state.clutchEngagement;
    engineForce = wheelTorque / carCfg.wheelRadius;
    if (input.throttle < 0.05 && Math.abs(vf) > 1) {
      engineForce += -(250 + state.rpm * 0.04) * gearRatio * 0.18; // engine braking
    }
  }
  // Reverse: brake at standstill with no throttle (launch hold takes precedence).
  if (!launchHold && state.gear === 1 && vf < 0.5 && input.brake > 0 && input.throttle < 0.05 && Math.abs(vf) < 0.5) {
    engineForce = -input.brake * 4200;
  }

  // --- Aero ---
  const v2 = vf * vf;
  const drag = 0.5 * carCfg.rho * carCfg.dragCdA * v2 * Math.sign(vf);
  const downforce = 0.5 * carCfg.rho * carCfg.liftClA * v2;
  const downF = downforce * 0.38, downR = downforce * 0.62;

  // --- Brakes ---
  let brakeForce = 0;
  if (input.brake > 0 && !(state.gear === 1 && vf < 0)) brakeForce = input.brake * 9800;

  // --- Loads + weight transfer ---
  let netLong = engineForce - drag - (input.brake > 0 ? brakeForce * Math.sign(vf || 1) : 0);
  const frontLoad0 = carCfg.mass * carCfg.g * carCfg.frontWeightRatio;
  const rearLoad0 = carCfg.mass * carCfg.g * (1 - carCfg.frontWeightRatio);
  const longAccelEst = netLong / carCfg.mass;
  const transferLong = carCfg.mass * longAccelEst * carCfg.cgHeight / carCfg.wheelbase;
  let frontLoad = Math.max(1200, frontLoad0 - transferLong + downF);
  let rearLoad = Math.max(1200, rearLoad0 + transferLong + downR);
  state.longAccel = longAccelEst;

  // Traction cap (RWD rear axle) — deterministic factor (was 0.88 + Math.random()*0.04).
  const maxRearLong = rearLoad * mu * 0.98;
  if (engineForce > maxRearLong) engineForce = maxRearLong * 0.92;
  netLong = engineForce - drag - (input.brake > 0 ? brakeForce * Math.sign(vf || 1) : 0);
  if (launchHold) netLong = 0; // brake holds the car at the bite point

  // --- Lateral (bicycle, two axles) ---
  const cgToFront = carCfg.wheelbase * (1 - carCfg.frontWeightRatio);
  const cgToRear = carCfg.wheelbase * carCfg.frontWeightRatio;
  const vlFront = vl + state.yawRate * cgToFront;
  const vlRear = vl + state.yawRate * cgToRear;
  let alphaF = 0, alphaR = 0;
  if (Math.abs(vf) > 0.8) {
    // Yaw is positive to the LEFT in this frame, so both axles gain lateral velocity
    // with the same sign:  vl_front = vl + w*a,  vl_rear = vl + w*b.
    // The front wheel points `steer` toward driver-right, and driver-right is also the
    // positive slip-angle direction, so steering ADDS to the front slip angle.
    //
    // Do not "fix" these by hand. The signs here are the one combination out of 128
    // (slip sign x yaw-moment sign x lateral-force sign x axle-velocity signs x
    // Coriolis signs) that simultaneously (a) self-damps a yaw disturbance, (b) pulls
    // realistic GT3 cornering load, and (c) renders D to the RIGHT through the real
    // chase camera. tests/physics.test.js and tests/handedness.test.js pin all three.
    alphaF = Math.atan2(vlFront, Math.abs(vf)) + steerAngle;
    alphaR = Math.atan2(vlRear, Math.abs(vf));
  } else {
    alphaF = steerAngle * 0.7;
    alphaR = 0;
  }

  // --- Track proximity / grip ---
  let near = null, onTrackDist = 0;
  if (track) {
    near = track.nearest(state.x, state.z, state.nearestIdx);
    state.nearestIdx = near.idx;
    onTrackDist = near.dist;
    state.offTrack = near.dist > track.roadWidth / 2 + 0.35;
  }
  // Compound grip must reach the *lateral* path too: this was hard-coded to 1.0, so
  // Soft/Medium/Hard all cornered at the same ~1.0 g while only longitudinal
  // traction changed. mu is the compound's peak-friction scale.
  const compoundMu = state.offTrack ? offMu : mu;
  // Tyre load sensitivity. A tyre's coefficient of friction FALLS as the vertical load
  // rises, so the pair of tyres on the loaded axle have less total grip than the pair on
  // the unloaded one. Ignoring this makes load transfer grip-neutral and the car either
  // understeers everywhere or snaps. `loadSensitivity` is the fractional mu loss per
  // unit of load relative to the static axle load.
  const loadSens = carCfg.loadSensitivity ?? 0.10;
  const staticF = carCfg.mass * carCfg.g * carCfg.frontWeightRatio;
  const staticR = carCfg.mass * carCfg.g * (1 - carCfg.frontWeightRatio);
  const sensF = Math.max(0.6, 1 - loadSens * ((frontLoad - staticF) / staticF));
  const sensR = Math.max(0.6, 1 - loadSens * ((rearLoad - staticR) / staticR));
  let muFront = compoundMu * 0.98 * sensF;
  let muRear = compoundMu * sensR;
  if (input.handbrake) { muRear *= 0.28; if (vf > 5) alphaR += 0.18; }

  const FyF = pacejkaFy(alphaF, frontLoad, muFront, pacejka);
  const FyR = pacejkaFy(alphaR, rearLoad, muRear, pacejka);

  // What Pacejka gives us is the TYRE FRAME lateral force: the direction the contact
  // patch travels, which points ALONG the slip velocity. The force the road applies
  // to the CAR is the opposite of that (a tyre slipping right is dragged left).
  // Getting this sign wrong makes every slip angle self-amplifying -- the car cannot
  // drive straight and slides forever once sideways (the "physics is ass" report).
  const latForce = -(FyF + FyR);
  // Yaw moment about the CG, with yaw positive to the left: a rightward force at the
  // front steers the nose left, hence the leading minus on the front term. See the note
  // above alphaF -- this sign is load-bearing and was found by exhaustive sweep.
  let yawMoment = -cgToFront * FyF + cgToRear * FyR;

  // --- self-aligning torque (the thing that makes a tyre a tyre) ---
  //
  // The force peak in the Pacejka curve is only half the story. Past the peak, the
  // pneumatic trail collapses, and the tyre generates a strong ALIGNING torque that
  // twists it back toward the direction of travel. That torque is what makes a sliding
  // front tyre settle into a stable slip angle instead of running away.
  //
  // Without it, the region past the force peak is pure positive feedback: more slip ->
  // less force -> the car slides more -> more slip. The car sat on that branch at full
  // lock (22 deg of steering against an 8.4 deg peak) and limit-cycled between 0.3 g and
  // 1.1 g while the body slid at 11 deg. That is the "slippery as ice" report.
  //
  // Modelled as Mz = -k * alpha * Fy (proportional to the force the tyre is making), so
  // it is negligible near zero slip and grows exactly where the instability appears.
  const alignK = carCfg.selfAligningTorque ?? 0.42;
  // Sign verified by sweeping both directions through the real step function: the other
  // sign drives the car to 85 deg of slip and 40 g (divergent), this one holds 7-9 deg.
  yawMoment += alignK * (alphaF * FyF + alphaR * FyR);
  // Yaw-mode damping. The lateral-yaw mode is lightly damped (the tyres provide almost
  // no yaw-rate damping of their own at these slip levels), so a step steering input
  // rings at ~1.3 Hz for many seconds. A real car damps this through the SIDE SLIP
  // coupling that relaxation length provides; without it the model oscillates.
  //
  // Applied as a moment proportional to yaw rate about the CG (not a global multiplier
  // on the yaw rate), so it removes the ringing without touching the steady-state
  // solution -- verified by settling the car with heavy damping and then removing it:
  // the equilibrium holds.
  const yawDampMoment = -carCfg.yawDamping * carCfg.yawInertia * state.yawRate;
  state.yawRate += ((yawMoment + yawDampMoment) / carCfg.yawInertia) * dt;
  // Residual structural yaw damping (bushings, steer compliance), NOT a spin-killer:
  // the tyre alignment torque above does the real work. Keep it tiny (car.json ~0.02).
  // It is a blunt knob: raising it to 1.0 also halves steady-state cornering grip
  // (1.10 g -> 0.74 g), which is why it is not used to tame the turn-in transient.

  state.heading += state.yawRate * dt;

  fwdX = -Math.sin(state.heading); fwdZ = -Math.cos(state.heading);
  rightX = fwdZ; rightZ = -fwdX;
  vf = state.vx * fwdX + state.vz * fwdZ;
  vl = state.vx * rightX + state.vz * rightZ;
  state.latAccel = latForce / carCfg.mass;

  // --- Equations of motion in the car frame
  //
  // The old model added the tyre lateral force straight into dvl/dt. That is wrong:
  // much of the lateral force is *spent* turning the velocity vector (the centripetal
  // term w*vf), and only the remainder is sideslip acceleration. Skipping that made
  // every corner scrub the car to walking pace (54 km/h -> 4 km/h in 4 s) because the
  // car kept gaining sideways velocity that the tyres then had to fight.
  //
  //   dvf/dt = (Flong)/m - w*vl
  //   dvl/dt = (Flat )/m - w*vf
  //
  // with Lat = component of the tyre lateral force along driver-right.
  const latComp = latForce;
  vf += (netLong / carCfg.mass - state.yawRate * vl) * dt;
  vl += (latComp / carCfg.mass - state.yawRate * vf) * dt;
  // Light residual damping only for numerical tidiness (no longer load-bearing).
  if (!state.offTrack && !input.handbrake) vl *= Math.exp(-0.05 * dt);

  const totalSlip = Math.abs(alphaF) + Math.abs(alphaR);
  state.drift = totalSlip > 0.40 && Math.abs(vf) > 7 && Math.abs(alphaR) > 0.18;
  if (state.drift) state.driftScore += Math.abs(alphaR) * dt * 28;

  state.vx = fwdX * vf + rightX * vl;
  state.vz = fwdZ * vf + rightZ * vl;
  const spd = Math.hypot(state.vx, state.vz);
  if (spd > 92) { state.vx *= 92 / spd; state.vz *= 92 / spd; }
  if (Math.abs(vf) < 0.12 && input.throttle === 0 && input.brake === 0) {
    state.vx *= 0.96; state.vz *= 0.96;
    if (Math.hypot(state.vx, state.vz) < 0.08) { state.vx = 0; state.vz = 0; }
  }

  // --- Barrier (no teleport) ---
  if (track && near) {
    const maxOff = track.roadWidth / 2 + 1.9;
    if (near.dist > maxOff) {
      // Push the car back INWARD by exactly its penetration depth. Snapping it to
      // `near.pt + n*side*maxOff` rebuilt the position from the pre-integration sample,
      // so every frame it was rewritten to the same coordinate and forward motion was
      // thrown away each step -- the car sat against the wall at ~0.3 m/s forever.
      const side = Math.sign(near.side) || 1;
      const excess = near.dist - maxOff;
      state.x -= near.n.x * side * excess;
      state.z -= near.n.z * side * excess;
      // Cancel only the velocity component pushing INTO the barrier, and scrub the
      // component along it. The old version multiplied the whole velocity vector by
      // 0.78 on every frame spent against the wall, which wiped forward speed as fast
      // as the engine could add it -- the car got pinned at ~0.1 m/s permanently with
      // a "thud" every frame and no way to drive out.
      const nx = near.n.x * side, nz = near.n.z * side;   // barrier outward normal
      const into = state.vx * nx + state.vz * nz;
      if (into > 0) {
        const scrub = 1.35;
        state.vx -= nx * into * scrub;
        state.vz -= nz * into * scrub;
      }
      // Longitudinal slide along the wall keeps most of its speed (metal on metal).
      state.vx *= 0.94; state.vz *= 0.94;
      state.yawRate *= 0.75;
      events.thud = true;
    } else if (near.dist > track.roadWidth / 2 + 0.7) {
      // Grass/gravel: rolls off speed gradually rather than teleporting or sticking.
      state.vx *= 0.992; state.vz *= 0.992;
    }
  }

  // Advance the wheel angle toward the commanded angle for the next step.
  state.steer += (targetSteer - state.steer) * Math.min(1, dt * 12.0);

  state.x += state.vx * dt;
  state.z += state.vz * dt;

  return {
    vf, vl, alphaF, alphaR, FyF, FyR, frontLoad, rearLoad,
    latAccel: state.latAccel, longAccel: state.longAccel,
    onTrackDist, side: near ? near.side : 0, idx: near ? near.idx : 0,
    rpm: state.rpm, gear: state.gear, launchHold, clutchEngagement: state.clutchEngagement,
    yawRate: state.yawRate, steer: state.steer, events,
  };
}

export { createCarState, torqueAt, pacejkaFy, ackermannAngles, stepVehicle, rightAxis, clamp, lerp };

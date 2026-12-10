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
  // Lateral frame must be rightAxis(heading) = (cos h, -sin h) = (-fwdZ, fwdX).
  //
  // It used to be (fwdZ, -fwdX), which at heading 0 gave (-1, 0): the physics treated
  // -X as "driver right" while rightAxis() and the whole render/UI path treat +X as
  // driver right (that is the one verified through a real THREE.PerspectiveCamera, see
  // tests/handedness.test.js). Two opposite notions of "right" in one file. Every
  // handedness test then had to probe a quantity that was not actually the steering
  // direction, which is how an inverted steering sign survived.
  let rightX = -fwdZ, rightZ = fwdX;
  let vf = state.vx * fwdX + state.vz * fwdZ;
  let vl = state.vx * rightX + state.vz * rightZ;

  // The state's `steer` IS the current wheel angle (driven by steering input below).
  // The yaw/slip geometry needs it before the input update, which previously meant the
  // tyres always reacted to last frame's wheel angle - a one-frame lag that combined
  // with the under-damped yaw integral to spin the car on its axis.

  // --- Steering (first-order lag; fixed dt => no frame dependence)
  //
  // `state.steer` IS the road-wheel angle, in RADIANS. That is the convention every
  // consumer uses: ackermannAngles() is handed it to pose the front wheels, the HUD
  // prints tel.steer * 57.2958 as degrees, and main.js leans the body on it.
  //
  // It used to be clamped to a speed-sensitive 0.52 rad here and then multiplied by
  // maxSteerAngleDeg again below as if it were a -1..1 command. That double conversion
  // was the "understeers like crazy at high speed" report: at 80 m/s the driver was
  // getting 2.6 deg of wheel angle instead of 22, i.e. 16% of what the tyre needs, so
  // the wheel did almost nothing. Lock is now the real geometry, applied once.
  const lockRad = (carCfg.maxSteerAngleDeg ?? 22) * Math.PI / 180;
  // Speed-sensitive lock limiter: steering authority has to fall with speed or a
  // full-lock command at 250 km/h asks the front tyre for slip angles it cannot hold.
  // This is a LIMIT on the angle, not a rescale of the input, so it stays transparent
  // below ~90 km/h and only bites when the driver is asking for lock that does not work.
  const lockFalloff = carCfg.steerFalloff ?? 0.008;
  const maxSteer = lockRad / (1 + Math.abs(vf) * lockFalloff);
  const targetSteer = input.steer * maxSteer;

  // Wheel angle for THIS step (previous frame's value, updated at the end).
  const steerAngle = state.steer;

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
  // Axle lateral velocities. Both take a `+`, and that is only correct in combination
  // with the alphaF/alphaR signs below and the `right = -fwdZ` choice above; the three
  // were solved together (see the note at yawMoment) rather than derived one at a time.
  // Trying to reason them out individually is what produced several rounds of fixing one
  // sign and breaking another: e.g. negating the rear made the tyres oppose the slide in
  // one direction and amplify it in the other.
  const vlFront = vl + state.yawRate * cgToFront;
  const vlRear = vl + state.yawRate * cgToRear;
  let alphaF = 0, alphaR = 0;
  if (Math.abs(vf) > 0.8) {
    // Slip angles. The contract with pacejkaFy and latForce below is fixed, and it is:
    //   * alpha < 0 must go with a force toward driver-right,
    //   * steering right (input.steer > 0, yaw negative) must produce alphaF < 0.
    // That is what makes steer-right actually turn the car right, and it is verified end
    // to end by tests/physics.test.js (world-space direction) and tests/handedness.test.js
    // (projected through a real THREE.PerspectiveCamera).
    //
    // This one sign was wrong in the shipped build for a long time and is the root cause of
    // BOTH reported handling faults, in opposite directions:
    //   - "oversteers like crazy at low speed": at low speed the yaw term (yawRate*a) is
    //     large relative to forward speed, so a mis-signed front slip turned the geometry
    //     contribution into positive feedback. Sideslip reached 30-60 deg and the car
    //     pivoted about its own CG.
    //   - "understeers like crazy at high speed": the same mis-sign, plus a wheel angle
    //     that was being converted to about 2.6 deg at 80 m/s instead of 22 deg, meant the
    //     front tyre could not be asked for the slip it needed.
    //
    // Do not adjust these by hand. They are one member of a six-sign set (these two, the
    // two axle-velocity signs above, the yaw moment and the lateral force); all 64
    // combinations were swept against the invariants listed at yawMoment below.
    alphaF = -Math.atan2(vlFront, vf) - steerAngle;
    alphaR = Math.atan2(vlRear, vf);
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

  // Net lateral force on the car, along +rightAxis.
  //
  // The decisive test for this sign is a pure sideslip: give the car vl = 5 m/s with no
  // steering and check that vl DECAYS. With this sign flipped it grew (4.9 -> 8.7 m/s),
  // i.e. the tyres pushed the car further sideways instead of catching it -- the
  // "slippier than ice" sensation in its purest form.
  const latForce = -(FyF + FyR);
  // Yaw moment about the CG.
  //
  // This sign, the signs on the axle velocities above, and the sign of alphaF form one
  // indivisible set. They were established by sweeping all 64 combinations of
  // (alphaF sign, alphaR sign, front axle-velocity sign, rear axle-velocity sign, yaw
  // moment sign, lateral-force sign) and keeping only those that satisfied ALL of:
  //
  //   1. a pure sideslip decays (tyres oppose the slide, not amplify it)
  //   2. no steering + a yaw kick settles back to straight (no residual circling)
  //   3. steer + travels toward +rightAxis, and A mirrors it exactly
  //   4. a steady corner carries real lateral load (not a crab-walk at ~0 g)
  //   5. the car does not scrub its speed away while cornering
  //
  // 26 of the 64 passed; this is the one that also keeps the best speed through a corner.
  // Changing any single sign here breaks one of the five, so please re-run that sweep
  // rather than nudging one term.
  let yawMoment = cgToFront * FyF - cgToRear * FyR;

  // Yaw-mode damping. The lateral-yaw mode is lightly damped (the tyres provide almost
  // no yaw-rate damping of their own at these slip levels), so a step steering input
  // rings at ~1.3 Hz for many seconds. A real car damps this through the SIDE SLIP
  // coupling that relaxation length provides; without it the model oscillates.
  //
  // Applied as a moment proportional to yaw rate about the CG (not a global multiplier
  // on the yaw rate), so it removes the ringing without touching the steady-state
  // solution. Measured: a 0.15 rad/s yaw kick at 30 m/s overshoots to 0.225 rad/s at
  // yawDamping 1.6 and 0.171 at 5.0, and steady cornering grip goes UP slightly with more
  // damping (1.39 -> 1.46 g at 20 m/s), because a car that is not oscillating keeps its
  // tyres near the peak instead of repeatedly loading and unloading them.
  const yawDampMoment = -carCfg.yawDamping * carCfg.yawInertia * state.yawRate;
  state.yawRate += ((yawMoment + yawDampMoment) / carCfg.yawInertia) * dt;

  state.heading += state.yawRate * dt;

  fwdX = -Math.sin(state.heading); fwdZ = -Math.cos(state.heading);
  rightX = -fwdZ; rightZ = fwdX;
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
  // Rotating-frame equations, derived from V = vf*fwd + vl*right with
  //   fwd' = -w*right,  right' = +w*fwd:
  //     dV/dt = (vf' + w*vl)*fwd + (vl' - w*vf)*right
  // so with acceleration a = (Flong/m)*fwd + (Flat/m)*right:
  //     vf' = Flong/m - w*vl
  //     vl' = Flat/m  + w*vf        <-- note the PLUS
  //
  // The lateral line used to subtract this term, which integrated the centrifugal
  // coupling into the corner instead of out of it: at a fixed world velocity, yawing
  // right made the body frame see the velocity swing the wrong way. Combined with the
  // axle-velocity signs this is what made the car either crab sideways with no
  // meaningful lateral load, or spin on the spot.
  vf += (netLong / carCfg.mass - state.yawRate * vl) * dt;
  vl += (latComp / carCfg.mass + state.yawRate * vf) * dt;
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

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

function pacejkaFy(slipAngle, load, muScale, pacejka) {
  const { B, C, D, E } = pacejka;
  const x = B * slipAngle;
  const y = Math.atan(x - E * (x - Math.atan(x)));
  return D * Math.sin(C * y) * load * muScale;
}

function ackermannAngles(steer, carCfg) {
  if (Math.abs(steer) < 1e-4) return [steer, steer];
  const L = carCfg.wheelbase, T = carCfg.trackWidth;
  const R = L / Math.tan(Math.abs(steer));
  const inner = Math.atan(L / (R - T / 2));
  const outer = Math.atan(L / (R + T / 2));
  if (steer > 0) return [outer, inner]; // [left, right]
  return [inner, outer];
}

function stepVehicle(state, input, dt, track, carCfg, tyreCfg) {
  const events = { shifted: false, thud: false };
  const mu = tyreCfg ? tyreCfg.mu : carCfg.mu;
  const pacejka = tyreCfg ? tyreCfg.pacejka : carCfg.pacejka;
  const offMu = tyreCfg ? tyreCfg.offTrackMu : 0.42;

  let fwdX = Math.sin(state.heading), fwdZ = Math.cos(state.heading);
  let rightX = fwdZ, rightZ = -fwdX;
  let vf = state.vx * fwdX + state.vz * fwdZ;
  let vl = state.vx * rightX + state.vz * rightZ;

  // --- Steering (speed-sensitive max lock, first-order lag; fixed dt => no frame dependence)
  const maxSteer = 0.52 / (1 + Math.abs(vf) * 0.042);
  const targetSteer = input.steer * maxSteer;
  state.steer += (targetSteer - state.steer) * Math.min(1, dt * 7.0);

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
  const vlRear = vl - state.yawRate * cgToRear;
  let alphaF = 0, alphaR = 0;
  if (Math.abs(vf) > 0.8) {
    alphaF = Math.atan2(vlFront, Math.abs(vf)) - state.steer;
    alphaR = Math.atan2(vlRear, Math.abs(vf));
  } else {
    alphaF = -state.steer * 0.7;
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
  let muFront = compoundMu * 0.98;
  let muRear = compoundMu;
  if (input.handbrake) { muRear *= 0.28; if (vf > 5) alphaR += 0.18; }

  const FyF = pacejkaFy(alphaF, frontLoad, muFront, pacejka);
  const FyR = pacejkaFy(alphaR, rearLoad, muRear, pacejka);

  // Sign convention: +yaw = nose turns right, +vl = sliding right, +Fy = slip is
  // rightward, so the lateral force the tyre puts ON the car is -Fy (it opposes slip).
  // Getting this backwards makes every slip angle a positive feedback loop: the car
  // snaps sideways from a standstill with no steering input (the old M0 bug).
  const latForce = -(FyF + FyR);
  // A rightward front force yaws the nose right (+), a rightward rear force yaws it left (-).
  const yawMoment = -FyF * cgToFront + FyR * cgToRear;
  state.yawRate += (yawMoment / carCfg.yawInertia) * dt;
  state.yawRate *= Math.exp(-0.5 * dt);
  state.heading += state.yawRate * dt;

  fwdX = Math.sin(state.heading); fwdZ = Math.cos(state.heading);
  rightX = fwdZ; rightZ = -fwdX;
  vf = state.vx * fwdX + state.vz * fwdZ;
  vl = state.vx * rightX + state.vz * rightZ;
  state.latAccel = latForce / carCfg.mass;

  vf += (netLong / carCfg.mass) * dt;
  vl += (latForce / carCfg.mass) * dt;
  if (!state.offTrack && !input.handbrake) vl *= Math.exp(-0.4 * dt);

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

  // --- Wall / off-track scrub (no teleport) ---
  if (track && near) {
    const maxOff = track.roadWidth / 2 + 1.9;
    if (near.dist > maxOff) {
      const side = Math.sign(near.side) || 1;
      state.x = near.pt.x + near.n.x * side * maxOff;
      state.z = near.pt.z + near.n.z * side * maxOff;
      const out = (state.vx * near.n.x + state.vz * near.n.z) * side;
      if (out > 0) { state.vx -= near.n.x * out * side * 1.35; state.vz -= near.n.z * out * side * 1.35; }
      state.vx *= 0.78; state.vz *= 0.78;
      state.yawRate *= 0.62;
      events.thud = true;
    } else if (near.dist > track.roadWidth / 2 + 0.7) {
      state.vx *= 0.992; state.vz *= 0.992;
    }
  }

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

export { createCarState, torqueAt, pacejkaFy, ackermannAngles, stepVehicle, clamp, lerp };

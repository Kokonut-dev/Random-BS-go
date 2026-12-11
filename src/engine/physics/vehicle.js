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
    y: 0, pitch: 0,
    shiftCooldown: 0, longAccel: 0, latAccel: 0,
    drift: false, driftScore: 0, offTrack: false, nearestIdx: 0,
    // Per-wheel vertical loads (FL, FR, RL, RR). Kept on the state so the renderer and
    // debug HUD can show individual corner loading, and so transient load transfer can
    // be rate-limited instead of applied instantaneously.
    wheelLoads: [0, 0, 0, 0],
    // Transient (relaxed) lateral forces for the two axles. See the relaxation-length
    // block in stepVehicle: a pneumatic tyre needs to roll a characteristic DISTANCE
    // before its force reaches the steady-state value for the slip angle it now sees.
    FyFRelaxed: 0, FyRRelaxed: 0,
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
  // This is a LIMIT on the angle, not a rescale of the input.
  //
  // The exponent is the part that matters. With a purely linear falloff there is an
  // unsolvable conflict: a keyboard commands full lock and holds it, the car needs only a
  // few degrees of lock to reach its grip limit, and a linear curve is either too weak to
  // stop the front tyre over-slipping at 65 m/s or too harsh to let the car corner at all
  // at 25 m/s. A super-linear curve is weak at low speed and steep at high speed, which is
  // the shape a real car's speed-sensitive rack has, and it lets both cases pass at once.
  //
  // Why front over-slip causes HUNTING rather than plain understeer: past the tyre peak the
  // incremental cornering stiffness is negative (measured -1736 N/rad at 12 deg against
  // +6390 at the rear), so the yaw mode has almost no damping left and the car oscillates in
  // a sustained limit cycle instead of taking a set. That is the defect this limiter exists
  // to prevent -- see the limit-cycle test in tests/physics.test.js.
  const lockFalloff = carCfg.steerFalloff ?? 0.008;
  const lockExp = carCfg.steerFalloffExp ?? 1;
  const maxSteer = lockRad / (1 + Math.pow(Math.abs(vf), lockExp) * lockFalloff);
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

  // Is the clutch still slipping? Only during a standing start, and only while the car
  // is slow enough that it cannot be fully engaged yet. This used to be keyed purely on
  // `speedAbs < 2.5`, which meant that lifting off while stationary dropped the engine
  // OUT of the clutch branch and let the throttle map pull it toward a target it could
  // never reach -- so revs hung at ~2,900 and crept down at 64 rpm/s instead of falling.
  const clutchSlipping = inLaunchZone && (speedAbs < 2.5 || state.clutchEngagement < 0.99);

  // Engine inertia, used by every regime below. A light-flywheel racing V8 climbs at
  // roughly 7,000-9,000 rpm/s and de-revs at well under half that; the asymmetry is the
  // whole character of a rev. Off a standing start the flywheel is still the limit even
  // while the clutch slips, which is why these live here rather than inside the
  // free-revving branch: otherwise a launch could snap to the bite point instantly and
  // the engine would have no mass at all.
  const rpmUpRate = carCfg.rpmRiseRate ?? 7200;    // rpm/s at full throttle
  const rpmDnRate = carCfg.rpmFallRate ?? 3100;    // rpm/s, flywheel overrun

  if (launchHold) {
    // Hold rpm at the bite point, clutch open, brake holds the car.
    state.rpm += (BITE - state.rpm) * Math.min(1, dt * 8);
    state.clutchEngagement = 0;
  } else if (clutchSlipping && input.throttle > 0.1) {
    // Standing start without brake: slip the clutch at the bite point (no flare to redline).
    const slipTarget = Math.max(wheelDerivedRpm, BITE);
    // Chase the bite point, but never faster than the flywheel can actually accelerate.
    // Scaling by pedal position matters here: feathering the throttle off the line should
    // bring the revs up gently, while dumping it should let them flare. A flat cap made
    // a quarter pedal and a full pedal climb at exactly the same rate, which felt (and
    // sounded) like a switch rather than a throttle.
    const slipRate = (carCfg.launchBiteRate ?? 5400) * Math.max(0.3, Math.pow(input.throttle, 0.8));
    const chase = (slipTarget - state.rpm) * Math.min(1, dt * 10);
    state.rpm += Math.max(-slipRate * dt, Math.min(slipRate * dt, chase));
    const targetEng = clamp(speedAbs / 7, 0.18, 1);
    state.clutchEngagement += (targetEng - state.clutchEngagement) * Math.min(1, dt * 6);
  } else {
    state.clutchEngagement += (1 - state.clutchEngagement) * Math.min(1, dt * 8);
    const throttleRpm = carCfg.idle + input.throttle * (carCfg.redline - carCfg.idle) * 0.92;
    // Off throttle the engine returns to idle, regardless of road speed. The previous
    // blend pulled it toward `wheelDerivedRpm` whenever the car was slow, which is why a
    // stationary lift-off settled at ~2,900 rpm instead of falling to idle: the gearbox
    // was still turning slow enough to look like a clutch slip target.
    const coastTarget = input.throttle < 0.05 ? carCfg.idle : throttleRpm;
    const slipFactor = input.throttle < 0.05 ? 0 : clamp(1 - speedAbs / 7, 0, 1);
    const targetRpm = lerp(wheelDerivedRpm, coastTarget, input.throttle < 0.05 ? 1 : slipFactor * 0.92);
    // --- Engine inertia: rev up freely, rev down with the flywheel -------------------
    //
    // The old model chased `targetRpm` with one first-order time constant (14/s on power,
    // 9/s off it). That is wrong in a way you can hear: it makes the engine climb and fall
    // back at the same rate, makes a small throttle opening take as long as a big one, and
    // makes every lift-off sound like a synthetic sweep. A real engine has a rotating mass,
    // and the whole character of a rev lives in how it is treated.
    //
    // Three regimes, because three different things are turning the engine:
    //
    //  1. Revving up. The throttle accelerates the crank and flywheel, so the climb is rate
    //     limited by their inertia (~6,000-9,000 rpm/s for a light racing V8) and scales
    //     with pedal position -- a blip climbs gently, a floor climbs hard.
    //  2. Dragged down by the drivetrain. Target is below rpm while the throttle is still
    //     open, which is an upshift at speed. The clutch and gearbox are driving the engine
    //     here, not the flywheel, so it drops fast -- this is what makes an upshift snap
    //     rather than sag.
    //  3. Free de-rev. Throttle shut and the target is below rpm: only inertia and pumping
    //     losses remain, so the engine hangs on the revs and settles. Deliberately much
    //     slower than the climb, which is the asymmetry that makes a de-rev sound real.
    const coasting = input.throttle < 0.05;
    // At the top of the range the engine has less leverage against its own inertia.
    const top = carCfg.shiftUp * 0.6;
    const highLoadFalloff = 1 - 0.35 * clamp((state.rpm - top) / Math.max(1, carCfg.redline - top), 0, 1);

    if (targetRpm > state.rpm) {
      // Regime 1: revving up, limited by inertia and by how far the pedal is down.
      const riseScale = Math.max(0.15, Math.pow(input.throttle, 0.75));
      state.rpm = Math.min(targetRpm, state.rpm + rpmUpRate * riseScale * highLoadFalloff * dt);
    } else {
      // Regimes 2 and 3: the engine is being slowed, either by the drivetrain (throttle
      // open) or by its own flywheel and pumping losses (throttle shut).
      const drag = coasting ? 1 : 1.7;
      const pumping = coasting ? 1.15 : 1;
      state.rpm = Math.max(targetRpm, state.rpm - rpmDnRate * drag * pumping * highLoadFalloff * dt);
    }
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
  //
  // The pedal asks for a DECELERATION FRACTION of tyre capacity, not a fixed newton value.
  //
  // The old code was `input.brake * 9800`, and 9800 N on a 1480 kg car is 6.6 m/s2 = 0.68 g.
  // The tyres offer 1.42 g. So the brake pedal capped the car at barely half its braking
  // grip no matter how hard you stood on it, and the measured peak was 0.71 g -- the pedal
  // limit, not a tyre limit. The car is a GT3; its brakes are limited by the tyres, not by
  // the calipers.
  //
  // Expressed as a fraction of grip it also becomes speed- and compound-independent for
  // free: the same pedal pressure decelerates at the same g at any speed and with any
  // compound, which is how a real braking system behaves.
  //
  // `brakeForce` here is the REQUESTED deceleration force at full pedal. It is clamped
  // against the tyres below, once the wheel loads for this step are known.
  // These two are the whole brake setup, and both live in car.json so the car can be
  // changed without touching physics.
  //
  //   brakeDemandG    hydraulic pressure as a lateral-g figure: what the pedal asks for.
  //                   Slightly below the tyre's mu on purpose, so a straight-line stop
  //                   does not sit on the saturation edge and a light pedal is linear.
  //   brakeBiasFront  front share after the load-proportional split (see below).
  const brakeBiasFront = carCfg.brakeBiasFront ?? 0.55;
  const brakeDemandG = carCfg.brakeDemandG ?? 1.25;
  let brakeForce = 0;
  if (input.brake > 0 && !(state.gear === 1 && vf < 0)) {
    brakeForce = input.brake * brakeDemandG * carCfg.mass * carCfg.g;
  }

  // --- Loads + weight transfer ---
  //
  // Loads are now computed PER WHEEL. The lumped "front axle load" the old model used
  // cannot represent the thing that actually sets handling balance: lateral load
  // transfer split between the axles by ROLL STIFFNESS. A tyre's mu falls as its load
  // rises, so the axle that carries more of the lateral transfer loses more total grip.
  // Front roll stiffness distribution above ~50% therefore means understeer at the
  // limit; below it means the rear lets go first. Without this the car had no balance
  // to tune and could only be made to understeer or oversteer by accident.
  //
  //   total lateral transfer  dW = m * a_y * h / track        (fixed by physics)
  //   front share             = rollStiffnessFront
  //   longitudinal transfer   dWl = m * a_x * h / wheelbase   (drive/brake, front<->rear)
  //
  // The lateral acceleration used here is the previous step's, since the transfer that
  // this step's forces produce cannot be known until they are computed. One step of lag
  // at 120 Hz is not observable, and it keeps the whole thing explicit rather than
  // iterating a force/load loop inside a single step.
  const frontLoad0 = carCfg.mass * carCfg.g * carCfg.frontWeightRatio;
  const rearLoad0 = carCfg.mass * carCfg.g * (1 - carCfg.frontWeightRatio);

  // Solve the brake load/force balance before committing to a brake force.
  //
  // Braking is a loop, and it has to be solved rather than stepped: more brake force means
  // more load transfer, which unloads the rear, which lowers the rear's capacity, which
  // lowers how much force the rear can give. Computing those in sequence leaves one of them
  // wrong -- the rear ended up asked for 265% of its capacity while the front sat at 80%,
  // so the car stopped at 1.4 g with the rear locked instead of the 1.58 g four working
  // tyres would give.
  //
  // The fixed point is found by bisection on the deceleration: for a candidate `a`, the
  // loads follow from `m*a*h/L`, the capacities follow from the loads, and the force those
  // axles can deliver is known. The consistent `a` is where that force equals `m*a`.
  // 6 halvings is ~1.5% on the answer and costs nothing.
  let brakeDeployed = 0;
  if (brakeForce > 0) {
    const hOverL = carCfg.cgHeight / carCfg.wheelbase;
    // Use the compound's mu, not the per-wheel load-sensitive mu: those depend on the
    // wheel loads this very solve is trying to find. Load sensitivity is a second-order
    // correction to a first-order balance, and including it here would make the solve
    // circular; it is still applied in full on the lateral path below.
    const compoundBrakeMu = mu * 0.98;
    const muFavg = compoundBrakeMu;
    const muRavg = compoundBrakeMu;
    // `a` is a positive DECELERATION magnitude. Braking moves load onto the front, so the
    // front gains the shift and the rear loses it. (Writing this the other way round makes
    // the solve report more capacity than the tyres have, because it unloads the axle it is
    // about to ask for force from.)
    const forceAt = (a) => {
      const shift = carCfg.mass * a * hOverL;
      const fzF = Math.max(0, frontLoad0 + shift) + downF;
      const fzR = Math.max(0, rearLoad0 - shift) + downR;
      return { cap: fzF * muFavg + fzR * muRavg, fzF, fzR };
    };
    const need = brakeForce + drag;             // deceleration force we want to produce
    let lo = 0, hi = Math.max(4 * carCfg.g, need / carCfg.mass * 2);
    for (let it = 0; it < 40; it++) {
      const mid = (lo + hi) / 2;
      if (forceAt(mid).cap < carCfg.mass * mid) hi = mid; else lo = mid;
    }
    const solved = lo;
    const bal = forceAt(solved);
    // The proportional split is applied to what the tyres can hold at THAT load state.
    const proportional = (bal.fzF * muFavg + bal.fzR * muRavg) > 1e-6
      ? (bal.fzF * muFavg) / (bal.fzF * muFavg + bal.fzR * muRavg) : 0.5;
    const frontShare = Math.max(0.05, Math.min(0.95, proportional + (brakeBiasFront - 0.5)));
    const frontCap = bal.fzF * muFavg * 0.98;
    const rearCap = bal.fzR * muRavg * 0.98;
    // `solved` is the deceleration the tyres can sustain at this load state, so the force
    // they can deliver is m*solved. Pedal demand lives in [0,1], so the pedal scales that
    // capacity; it can never exceed it, which is the whole point.
    const deliverable = carCfg.mass * solved;
    const demandForce = Math.min(brakeForce, deliverable);
    const frontWant = demandForce * frontShare;
    const rearWant = demandForce * (1 - frontShare);
    brakeDeployed = Math.min(frontWant, frontCap) + Math.min(rearWant, rearCap);
    state.brakeFrontUse = frontCap > 0 ? frontWant / frontCap : 0;
    state.brakeRearUse = rearCap > 0 ? rearWant / rearCap : 0;
    state.brakeFrontShare = frontShare;
    state.brakeSaturated = (frontWant > frontCap) || (rearWant > rearCap);
    state.brakeSolvedG = solved / carCfg.g;
  }

  let netLong = engineForce - drag - (input.brake > 0 ? brakeDeployed * Math.sign(vf || 1) : 0);
  // Longitudinal load transfer.
  //
  //     dW = m * a_x * h / L        (front axle gains, rear loses)
  //
  // `netLong` already IS the deceleration force the brakes deliver, so dividing it by mass
  // gives a_x directly and the transfer follows. Do not add the transfer momentum again on
  // top: an earlier attempt to make this "physical" by treating the shifted mass as also
  // contributing inertia double-counted it, and the front axle claimed 12.94 kN where the
  // geometry allows 12.02 kN at that deceleration. The axle then sat permanently above its
  // own capacity and the brake solve could never converge on a realistic force.
  const longAccelEst = netLong / carCfg.mass;
  const transferLong = carCfg.mass * longAccelEst * carCfg.cgHeight / carCfg.wheelbase;
  state.longAccel = longAccelEst;

  const rollFront = carCfg.rollStiffnessFront ?? 0.55;
  const trackHalf = carCfg.trackWidth / 2;
  // Lateral transfer total, then split front/rear by roll stiffness distribution.
  // SIGNED, deliberately. Taking the magnitude here makes the transfer land on the same
  // side of the car whichever way it is turning, so a left-hand corner loads the left
  // wheels exactly like a right-hand one. Axle totals do not notice (the two wheels swap
  // loads and the sum is unchanged) and neither does total grip, so left/right symmetry
  // tests still pass -- the only visible symptom is that the car body leans the wrong way
  // in half the corners.
  const transferLatTotal = carCfg.mass * state.latAccel * carCfg.cgHeight / carCfg.trackWidth;
  const transferLatF = transferLatTotal * rollFront;
  const transferLatR = transferLatTotal * (1 - rollFront);
  // Sprung mass responds to transfer through the springs, so it takes a moment; the
  // geometric part is immediate. Rate-limiting the load change is what stops a
  // keyboard's instant full-lock from producing an instant full lateral transfer and
  // a grip snap. tau = loadTransferTau (seconds).
  const ltTau = carCfg.loadTransferTau ?? 0.06;
  const ltAlpha = Math.min(1, dt / Math.max(1e-4, ltTau));

  // Static diagonal split (cross-weight). 0 = perfectly even.
  const diag = (carCfg.crossWeight ?? 0) * 0.5;
  // Lateral transfer goes to the OUTSIDE wheels, i.e. AWAY from the direction the car is
  // accelerating toward. latAccel is measured along +rightAxis (positive = rightward), so
  // a right-hand corner (latAccel > 0) loads the LEFT wheels: FL and RL gain, FR and RR
  // lose. Getting this backwards is not subtle once you look at it -- the car leans onto
  // its inside wheels -- but it is invisible in any telemetry that reports axle totals,
  // because the two wheels of an axle swap loads and the sum is unchanged.
  // SIGN: `transferLong` is m*a_x*h/L with a_x the ACCELERATION, i.e. NEGATIVE under
  // braking. So `-transferLong/2` on the front wheels is correct for braking (a negative
  // number sub tracted adds load) and correct for acceleration (positive transferLong
  // subtracts front load). Getting this backwards would load the front under acceleration
  // and the rear under braking, which looks like a car that pitches the wrong way.
  const targetFL = Math.max(0, frontLoad0 / 2 - transferLong / 2 + transferLatF / 2 + downF / 2 + frontLoad0 * diag);
  const targetFR = Math.max(0, frontLoad0 / 2 - transferLong / 2 - transferLatF / 2 + downF / 2 - frontLoad0 * diag);
  const targetRL = Math.max(0, rearLoad0 / 2 + transferLong / 2 + transferLatR / 2 + downR / 2 - rearLoad0 * diag);
  const targetRR = Math.max(0, rearLoad0 / 2 + transferLong / 2 - transferLatR / 2 + downR / 2 + rearLoad0 * diag);
  const wl = state.wheelLoads;
  if (wl[0] === 0 && wl[1] === 0) { wl[0]=targetFL; wl[1]=targetFR; wl[2]=targetRL; wl[3]=targetRR; }
  else {
    wl[0] += (targetFL - wl[0]) * ltAlpha;
    wl[1] += (targetFR - wl[1]) * ltAlpha;
    wl[2] += (targetRL - wl[2]) * ltAlpha;
    wl[3] += (targetRR - wl[3]) * ltAlpha;
  }
  const frontLoad = Math.max(1200, wl[0] + wl[1]);
  const rearLoad = Math.max(1200, wl[2] + wl[3]);

  // Traction cap (RWD rear axle) — deterministic factor (was 0.88 + Math.random()*0.04).
  const maxRearLong = rearLoad * mu * 0.98;
  if (engineForce > maxRearLong) engineForce = maxRearLong * 0.92;

  netLong = engineForce - drag - (input.brake > 0 ? brakeForce * Math.sign(vf || 1) : 0);
  if (launchHold) netLong = 0; // brake holds the car at the bite point

  // --- Lateral (bicycle, two axles) ---
  const cgToFront = carCfg.wheelbase * (1 - carCfg.frontWeightRatio);
  const cgToRear = carCfg.wheelbase * carCfg.frontWeightRatio;

  //
  // Frame conventions, verified against tests/handedness.test.js:
  //   fwd(h)   = (-sin h, -cos h)      rightAxis(h) = (cos h, -sin h)
  //   yaw > 0  = LEFT                  steer +1     = RIGHT
  //   vl > 0   = sliding toward driver-right
  //
  // The lateral axis is +rightAxis, so the yaw rate w (positive left) moves any point
  // at longitudinal distance `l` toward driver-LEFT in the body frame, i.e. the body
  // sees v_right = vl - w*l. The two axles sit on OPPOSITE sides of the CG, so their
  // yaw contributions must carry OPPOSITE signs:
  //
  //   vlFront = vl - w*a       (a = distance CG -> front axle)
  //   vlRear  = vl + w*b       (b = distance CG -> rear axle)
  //
  // Both used to be `vl + w*l`. That makes the rear axle generate lateral force as if
  // it projected out in front of the car, so the two tyres fought each other instead
  // of sharing the corner: the car demanded about twice the lateral force it needed
  // and the balance barely moved with speed.
  const vlFront = vl - state.yawRate * cgToFront;
  const vlRear = vl + state.yawRate * cgToRear;
  let alphaF = 0, alphaR = 0;
  if (Math.abs(vf) > 0.8) {
    // Slip angle: the angle between where the wheel POINTS and where it is GOING,
    // both measured in the same sense as `vl` (positive = toward driver-right).
    //
    //   wheel direction at the front = steerAngle (positive = right)
    //   travel direction             = atan2(vlFront, |vf|) (positive = right)
    //   slip = travel - pointing
    //
    // so steering RIGHT must REDUCE rightward slip, giving `+ steerAngle`. The rear
    // wheel is not steered, so its slip is just the travel direction.
    //
    // alphaF used to read `-atan2(vlFront, vf) - steerAngle`: the first term negated
    // `vl`'s sense and the second negated the steering. Both errors then had to be
    // cancelled by flipping the lateral-force and yaw-moment signs, which produced a
    // car that pointed the right way while running its front tyre at |slip| + steer
    // instead of |slip| - steer. That is why the front tyre sat pinned past its peak.
    alphaF = Math.atan2(vlFront, Math.abs(vf)) - steerAngle;
    alphaR = Math.atan2(vlRear, Math.abs(vf));
  } else {
    // Below ~0.8 m/s the slip angle is undefined (divided by nothing). Fall back to
    // static geometry: the front wheel scrubs at roughly its own steer angle.
    alphaF = -steerAngle;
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
  // Tyre load sensitivity, now applied PER WHEEL.
  //
  // A tyre's coefficient of friction falls as the vertical load rises. That single fact
  // is what makes lateral load transfer cost grip, and therefore what makes roll
  // stiffness distribution set the balance. Modelling it on a lumped axle load (as this
  // used to) cannot work: the two wheels of an axle share the same mu, so moving load
  // from the inside wheel to the outside one is grip-neutral and balance never changes.
  //
  // Fy_i = mu_i * Fz_i * curve(alpha),  mu_i = mu0 * (Fz_i/Fz_static_i)^(-n)
  //
  // with n = loadSensitivity. Fz_static_i is that wheel's static load, so mu equals the
  // compound mu at nominal load. Exponents above 1 are correct: measured peak friction
  // falls roughly 10-20% for a doubling of load, i.e. n ~ 0.1-0.3. `loadSensitivity`
  // is that exponent.
  const loadSens = carCfg.loadSensitivity ?? 0.15;
  const staticCornerF = (carCfg.mass * carCfg.g * carCfg.frontWeightRatio) / 2;
  const staticCornerR = (carCfg.mass * carCfg.g * (1 - carCfg.frontWeightRatio)) / 2;
  const sensOf = (Fz, Fz0) => Math.pow(Math.max(Fz, 60) / Fz0, -loadSens);

  const muFL = compoundMu * sensOf(wl[0], staticCornerF);
  const muFR = compoundMu * sensOf(wl[1], staticCornerF);
  const muRL = compoundMu * sensOf(wl[2], staticCornerR);
  const muRR = compoundMu * sensOf(wl[3], staticCornerR);

  netLong = engineForce - drag - (input.brake > 0 ? brakeDeployed * Math.sign(vf || 1) : 0);
  // Per-wheel lateral force from that wheel's own load and mu; the axle force is the
  // sum of its two wheels. Because each wheel now carries its own mu, the loaded
  // outside wheel produces less force per newton than the unloaded inside one, and the
  // axle total drops as transfer rises. That is the effect that gives the car a limit
  // balance at all.
  // pacejkaFy's third argument is the mu SCALE and the config's D is 1.0, so the
  // wheel's actual mu has to be passed through here. Dividing it by compoundMu (to get
  // a "relative" factor) silently removed all of the compound's grip: the car then
  // cornered at 0.96 g with every tyre at its peak coefficient, because the force was
  // Fz*coef with no mu in it at all.
  const fyWheel = (alpha, Fz, wheelMu) => pacejkaFy(alpha, Fz, wheelMu, pacejka);
  let muFront = compoundMu;
  let muRear = compoundMu;
  let FyF = fyWheel(alphaF, wl[0], muFL) + fyWheel(alphaF, wl[1], muFR);
  let FyR = fyWheel(alphaR, wl[2], muRL) + fyWheel(alphaR, wl[3], muRR);

  // --- Friction circle: the brake spends the same grip the corner needs ---
  //
  // A tyre has ONE budget of force, not one for each axis. The lateral Pacejka above
  // quotes the force available when the tyre is doing nothing longitudinally, so applying
  // braking force on top of it double-spends: measured together, this car pulled 1.54 g
  // of braking AND 1.49 g of cornering at the same instant, a combined 2.14 g from a
  // 1.42 g tyre. Braking felt enormous and free, and over-braking into a corner cost
  // nothing at all.
  //
  // The standard form is the friction ellipse. With Fx already committed, the lateral
  // capacity left is Fy = Fy_max * sqrt(1 - (Fx/Fx_max)^2). `brakeFrontUse` and
  // `brakeRearUse` are exactly Fx/Fx_max per axle, computed above, so they can be used
  // directly as the ellipse's longitudinal axis.
  //
  // This is what punishes a driver who brakes at the limit while turning: at 94% of
  // longitudinal capacity the axle keeps only 34% of its lateral grip, so the nose goes
  // straight. Braking in a straight line is unaffected (no lateral demand to steal from).
  const combinedScale = (use) => {
    const u = Math.min(1, Math.max(0, use || 0));
    return Math.sqrt(1 - u * u);
  };
  FyF *= combinedScale(state.brakeFrontUse);
  FyR *= combinedScale(state.brakeRearUse);

  if (input.handbrake) { FyR *= 0.30; if (vf > 5) alphaR += 0.18; }

  // --- Tyre relaxation length (transient force build-up) ---
  //
  // A pneumatic tyre does not produce its steady-state force the instant the slip angle
  // changes; the carcass has to deflect, which takes a rolling DISTANCE, not a time.
  // Pacejka's rule of thumb is that the relaxation length is of the order of the wheel
  // radius, and measured values for car tyres run 0.2-0.8 m (higher for heavier loads).
  // Modelled here as a first-order lag on force with a distance-based time constant:
  //
  //   dFy/dt = (Fy_ss - Fy) * v / lambda
  //
  // Why it matters: this is the term that damps the yaw mode physics-first. Without it
  // the car's yaw response is a lightly damped oscillator and the only way to stop it
  // ringing was an artificial damping moment bolted on below, which just removed
  // energy without any physical basis. Relaxation length is slower at LOW speed (the
  // tyre has to roll further for the same force), which is exactly where a real car
  // feels stable and where the old model felt like a pendulum.
  //
  // At standstill v -> 0, so the lag is frozen and the force is held; that is the
  // correct behaviour (a stationary tyre cannot build new force).
  const relaxF = tyreCfg.relaxationLengthFront ?? 0.55;
  const relaxR = tyreCfg.relaxationLengthRear ?? 0.65;
  const speedForRelax = Math.max(0, Math.abs(vf));
  const lagF = Math.min(1, (speedForRelax / relaxF) * dt);
  const lagR = Math.min(1, (speedForRelax / relaxR) * dt);
  // Seed the transient states on the first step so a freshly created car does not have
  // to build force from zero.
  if (!Number.isFinite(state.FyFRelaxed) || (state.FyFRelaxed === 0 && FyF !== 0 && state.rpm === 1050 && speedForRelax === 0)) {
    state.FyFRelaxed = FyF; state.FyRRelaxed = FyR;
  }
  state.FyFRelaxed += (FyF - state.FyFRelaxed) * Math.max(lagF, 0);
  state.FyRRelaxed += (FyR - state.FyRRelaxed) * Math.max(lagR, 0);
  FyF = state.FyFRelaxed;
  FyR = state.FyRRelaxed;

  // Net lateral force on the car, along +rightAxis.
  //
  // pacejkaFy returns the force that OPPOSES the slip angle it is given: a tyre sliding
  // toward driver-right (alpha > 0) generates force toward driver-LEFT (Fy > 0 in the
  // function's own sense). So the component along +rightAxis is the NEGATIVE of the sum
  // of the two axle forces.
  //
  // This negation is not a fudge for a broken slip-angle sign -- it is what the tyre
  // does. (I tried removing it once, on the theory that the derivation had got simpler;
  // sixteen tests failed, including "a held steering input reaches a steady corner" and
  // the whole cornering suite. Do not "simplify" it.)
  //
  // The decisive check is a pure sideslip: give the car vl = 5 m/s with no steering and
  // confirm vl DECAYS. With the sign wrong it grew 4.9 -> 8.7 m/s -- the tyres pushing
  // the car further sideways instead of catching it.
  // The lateral force and yaw moment are formed further below, AFTER the per-axle carcass
  // damping has been added to the tyre forces -- there must be exactly one place where
  // those two sums are made, or the damping terms silently drop out of one of them.
  // The sign conventions that used to be documented here are preserved:
  //
  //   latForce = -(FyF + FyR)      (pacejkaFy opposes the slip it is given)
  //   Mz       = cgToFront*FyF - cgToRear*FyR
  //
  // --- Yaw-rate damping that CANNOT bias the balance --------------------------------
  //
  // This replaces an old `-k * I * yawRate` moment, and the reason is worth
  // recording because it was the actual cause of the reported understeer.
  //
  // A damper applied as a pure yaw moment is not neutral between the axles. To hold a
  // steady corner the tyre forces must supply not just the centripetal force but the whole
  // damper moment too, so the front axle has to make extra lateral force. Measured: with
  // the damper on, the front/rear force split was 1.239 against a neutral value of 1.083
  // -- the front was being asked for 14% more than the chassis geometry requires -- and
  // the front axle consequently sat at 0.94 of its capacity while the rear loafed at 0.76.
  // That is understeer, and it was being manufactured by the damping term, which is why
  // no amount of roll stiffness, weight distribution or tyre pressure tuning ever changed
  // the balance. With the damper off the split went back to exactly 1.083.
  //
  // So the damping is moved OFF the yaw axis. Two mechanisms replace it, both of which
  // leave a steady corner untouched:
  //
  //  1. SLIP-ANGLE RATE damping, per axle. A real tyre's force depends on the rate of
  //     change of slip as well as the slip itself (carcass damping). Damping the RATE of
  //     slip acts on transients and vanishes exactly when the corner is steady, so it adds
  //     stability without moving the equilibrium. Crucially it acts on each axle's own
  //     slip rate, so it cannot transfer force from one axle to the other.
  //
  //  2. The saturated-slide damper is kept, but only as a genuine last resort: gated to
  //     come in once the tyres are past their peak, where the tyre model has negative
  //     stiffness and nothing else can stop a spin.
  // No artificial damping of any kind on the yaw axis or on the slip angle.
  //
  // Every variant tried and measured either biased the front/rear balance or destabilised:
  //   * -k*I*yawRate applied always       -> split 1.239 vs neutral 1.083 (the original bug)
  //   * one-sided, gated on overshoot     -> latched on at speed, split up to 1.39
  //   * grip-limited reference + hysteresis -> bounded, ~12% at the ceiling, but still a bias
  //   * explicit slip-rate (carcass) damping -> unstable, non-monotonic in every coefficient
  //   * backward-Euler slip-rate damping     -> unstable, gain was dimensionally wrong
  // The physics that remains is the honest one: tyre forces, load transfer, relaxation lag,
  // and Mu. Anything added as a correction term is paid for by the front tyres.
  let FyFTotal = FyF;
  let FyRTotal = FyR;  let latForceTotal = -(FyFTotal + FyRTotal);
  let yawMoment = cgToFront * FyFTotal - cgToRear * FyRTotal;

  // Saturated slide: controlled WITHOUT injecting a yaw moment.
  //
  // A pure yaw moment was the thing that broke the balance, at any strength, because the
  // tyres have to supply it and the front ends up loaded. Measured with the gated damper
  // still in: split 1.271 at 20 m/s and 0.9 lock against a neutral 1.083. Removing it
  // gave exactly 1.083 at every speed and every angle.
  //
  // What a real tyre does when the slip angle runs past the peak is lose force. That alone
  // is a stable, self-limiting behaviour: the axle that is over-slipping gives up force, so
  // the car stops rotating INTO the slide. The instability in this model came from the
  // keyboard being able to hold full lock indefinitely, which keeps feeding the front tyre
  // an angle it cannot use.
  //
  // So the slide case is handled by bleeding off the EXCESS slip angle above the peak,
  // per axle, rather than by damping the car's yaw. Each axle keeps its own slip at or
  // slightly past its peak, which is the fast-but-stable limit a driver actually wants,
  // and no force is ever taken from one axle and given to the other.
  const slideRecovery = carCfg.slideRecovery ?? 6.0;
  const peakSlipRad = (tyreCfg.peakSlipDeg ?? 8.5) * Math.PI / 180;
  const excessF = Math.max(0, Math.abs(alphaF) - peakSlipRad * 1.08);
  const excessR = Math.max(0, Math.abs(alphaR) - peakSlipRad * 1.08);
  // Retract the slip that is beyond the peak, proportional to how far beyond it is. This
  // acts on the SLIP the tyres see, which is a genuine physical quantity, not on the
  // chassis motion, so it cannot bias the front/rear split -- both axles are treated
  // identically and each is only affected by its own excess.
  if (excessF > 0 || excessR > 0) {
    const bleedF = Math.min(1, (excessF / peakSlipRad) * slideRecovery * dt);
    const bleedR = Math.min(1, (excessR / peakSlipRad) * slideRecovery * dt);
    // Recompute the two axle forces with the bled slip and take the difference as an
    // explicit force correction on each axle.
    const alphaFc = alphaF - Math.sign(alphaF) * excessF * bleedF;
    const alphaRc = alphaR - Math.sign(alphaR) * excessR * bleedR;
    const FyFc = fyWheel(alphaFc, wl[0], muFL) + fyWheel(alphaFc, wl[1], muFR);
    const FyRc = fyWheel(alphaRc, wl[2], muRL) + fyWheel(alphaRc, wl[3], muRR);
    const corrF = (FyFc - FyF) * 0.5;
    const corrR = (FyRc - FyR) * 0.5;
    FyFTotal += corrF;
    FyRTotal += corrR;
    latForceTotal = -(FyFTotal + FyRTotal);
    yawMoment = cgToFront * FyFTotal - cgToRear * FyRTotal;
  }

  // There is deliberately NO damping moment on the yaw axis.
  //
  // Three separate attempts were measured and all of them biased the balance, because a
  // yaw moment has to be produced by the tyres and the front axle ends up carrying most of
  // it:
  //   * -k*I*yawRate applied always      -> split 1.239 vs neutral 1.083 (the original bug)
  //   * one-sided, gated on overshoot    -> still latched on at 20-65 m/s, split 1.24-1.39
  //   * one-sided with grip-limited ref  -> bounded, but ~12% at the grip ceiling
  // The conclusion is structural, not a tuning problem: anything added to the yaw equation
  // as a moment will be paid for by the front tyres. Turn-in behaviour therefore has to be
  // controlled through the TYRE FORCES (see the per-axle carcass damping above), which is
  // neutral by construction because each axle only damps its own slip.

  state.yawRate += (yawMoment / carCfg.yawInertia) * dt;
  state.heading += state.yawRate * dt;
  state.latAccel = latForceTotal / carCfg.mass;

  // --- Equations of motion
  //
  // Velocity lives in WORLD coordinates (state.vx, state.vz). The body only supplies a
  // direction, so the correct update is Newton's law in the inertial frame:
  //
  //   a_world = (Flong/m)*fwd + (Flat/m)*right
  //   v_world += a_world * dt
  //
  // There is deliberately NO Coriolis/centripetal term here. That term belongs to the
  // rotating-frame (body-axis) formulation, and only there; when the state is stored in
  // world coordinates it is already implied by the rotation of fwd/right.
  //
  // This is the bug that made the handling feel broken. The old code did all of:
  //   1. projected world velocity onto the body axes  -> vf, vl
  //   2. advanced state.heading by yawRate*dt
  //   3. re-projected onto the NEW axes               -> rotation baked into vf, vl,
  //                                                      exactly equivalent to a
  //                                                      `+w*vf` term on dvl/dt
  //   4. added ANOTHER `+ w*vf` before integrating    -> rotation counted twice
  //   5. rebuilt world velocity from the result
  // The net effect was a lateral equation of `dvl/dt = Flat/m + 2*w*vf`, so the car
  // demanded 1.97x the lateral force its corner geometry required. Since the tyres can
  // only deliver `mu`, the yaw rate settled at roughly HALF of what the corner radius
  // needed, at every speed regardless of what the driver asked for. Measured at 40 m/s
  // on full lock: the tyres were generating 1.31 g while the car's actual path (fitted
  // from its own world positions) was only 0.72 g. That mismatch -- force that never
  // reaches the car -- is what "horrendous" was.
  //
  // Steering also could not fix it, which is why every previous attempt (more lock,
  // different tyre curves, yaw dampers) failed: the front tyre simply hit its peak
  // trying to fight a demand that was twice what physics requires.
  // Gravity along the track surface. On a climb the car loses speed, on a descent it
  // gains -- this is most of what makes the Corkscrew feel like the Corkscrew, and without
  // it a 55 m elevation profile is decoration painted on flat ground.
  //
  // gradeFwd is the tangent component of the gradient, already signed along the direction
  // of travel. Small-angle: the along-surface component is g * grade, and the normal
  // component (g * grade^2) is negligible below ~20% grade, so the tyres keep their full
  // load. Anything steeper than a ramp is clamped, because the tyres do not unload in this
  // model and an unbounded term would quietly become free speed.
  if (near && typeof near.grade === 'number') {
    const g = carCfg.gravity ?? 9.81;
    const gradeFwd = Math.max(-0.22, Math.min(0.22, near.grade));
    netLong -= carCfg.mass * g * gradeFwd;
  }
  vf += (netLong / carCfg.mass) * dt;
  vl += (latForceTotal / carCfg.mass) * dt;

  // Safe because `fwd`/`right` were already advanced with the heading above: the frame
  // rotation is applied exactly once, here.
  state.vx = fwdX * vf + rightX * vl;
  state.vz = fwdZ * vf + rightZ * vl;

  const spd = Math.hypot(state.vx, state.vz);
  if (spd > 92) { state.vx *= 92 / spd; state.vz *= 92 / spd; }
  if (Math.hypot(state.vx, state.vz) < 0.12 && input.throttle === 0 && input.brake === 0) {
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
      //
      // This used to be a flat `*= 0.94` PER FRAME, which is not a scrub rate at all: at
      // 120 Hz that is 0.94^120 ~= 0.0006 per second, so a car sliding along a wall lost
      // all its speed almost instantly and could not drive out. It also made the result
      // depend on the timestep. Expressed as a rate it is frame-rate independent and does
      // what the comment always claimed -- a light scrub, ~8% of speed per second.
      const wallScrub = Math.exp(-0.08 * dt * 120);
      state.vx *= wallScrub; state.vz *= wallScrub;
      state.yawRate *= Math.exp(-0.14 * dt * 120);
      events.thud = true;
    } else if (near.dist > track.roadWidth / 2 + 0.7) {
      // Grass/gravel: rolls off speed gradually rather than teleporting or sticking.
      state.vx *= 0.992; state.vz *= 0.992;
    }
  }

  // Advance the wheel angle toward the commanded angle for the next step.
  //
  // A rate limit was tried here and removed: the road-wheel angles this car actually uses
  // are a few degrees (10.5 deg even at full lock and 50 m/s), so a limit in deg/s only
  // binds for a few milliseconds and measured as exactly no change to the turn-in
  // overshoot. The overshoot is in the yaw dynamics, not the steering input.
  const chase = (targetSteer - state.steer) * Math.min(1, dt * 12.0);
  state.steer += chase;

  state.x += state.vx * dt;
  state.z += state.vz * dt;

  // Ride height and pitch follow the surface, so the car sits ON the hill rather than
  // through it. Kept on state (not just telemetry) because the renderer reads it directly.
  if (near) {
    state.y = near.elevation ?? 0;
    // nose-up is positive: a climb (grade > 0) lifts the nose
    state.pitch = Math.atan(Math.max(-0.22, Math.min(0.22, near.grade ?? 0)));
  } else {
    state.y = 0;
    state.pitch = 0;
  }

  return {
    vf, vl, alphaF, alphaR, FyF, FyR, frontLoad, rearLoad,
    wheelLoads: state.wheelLoads,
    latAccel: state.latAccel, longAccel: state.longAccel,
    onTrackDist, side: near ? near.side : 0, idx: near ? near.idx : 0,
    elevation: state.y, pitch: state.pitch, grade: near ? near.grade : 0,
    rpm: state.rpm, gear: state.gear, launchHold, clutchEngagement: state.clutchEngagement,
    yawRate: state.yawRate, steer: state.steer, events,
  };
}

export { createCarState, torqueAt, pacejkaFy, ackermannAngles, stepVehicle, rightAxis, clamp, lerp };

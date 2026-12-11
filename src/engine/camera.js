// Camera — spring-damped chase/hood/cockpit with curvature look-ahead, RMB orbit, V reset.
// Replaces the old dt-lerp follow (no look-ahead, FOV tied to speed only, no orbit/reset).

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

class Spring3 {
  constructor(stiffness, damping, mass = 1) {
    this.k = stiffness; this.c = damping; this.m = mass;
    this.p = { x: 0, y: 0, z: 0 };
    this.v = { x: 0, y: 0, z: 0 };
  }
  snap(x, y, z) { this.p = { x, y, z }; this.v = { x: 0, y: 0, z: 0 }; }
  /**
   * Critically-damped follow with velocity feed-forward.
   *
   * A plain spring chasing a moving target has a steady-state error of v*c/k. At
   * 40 m/s with k=28, c=12 that is 17 m: the chase camera fell 25 m behind the car
   * instead of the intended 9 m, so everything appeared to accelerate away from you
   * and the car sat in the far distance. Feeding the target's velocity forward
   * (multiplied by c/k) cancels that error exactly, so the camera holds its intended
   * distance at any speed while keeping the spring's smoothness for transients.
   */
  update(tx, ty, tz, dt, ffx = 0, ffy = 0, ffz = 0) {
    const ff = this.c / this.k;   // cancels the steady-state lag for a ramp input
    const ex = tx + ffx * ff - this.p.x;
    const ey = ty + ffy * ff - this.p.y;
    const ez = tz + ffz * ff - this.p.z;
    const ax = (ex * this.k - this.v.x * this.c) / this.m;
    const ay = (ey * this.k - this.v.y * this.c) / this.m;
    const az = (ez * this.k - this.v.z * this.c) / this.m;
    this.v.x += ax * dt; this.v.y += ay * dt; this.v.z += az * dt;
    this.p.x += this.v.x * dt; this.p.y += this.v.y * dt; this.p.z += this.v.z * dt;
    return this.p;
  }
}

function wrapAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

class ChaseCamera {
  constructor() {
    this.posSpring = new Spring3(46, 2 * Math.sqrt(46), 1); // chase: critically damped
    this.lookSpring = new Spring3(90, 18, 1);  // look point tracks tightly
    this.orbitYaw = 0; this.orbitPitch = 0;
    this.fov = 64;
    this.mode = 0; // 0 chase, 1 hood, 2 cockpit
    // Previous pose, for the feed-forward finite difference (see update()).
    this._prevX = null; this._prevZ = 0; this._prevHeading = 0;
  }

  orbit(dYaw, dPitch) {
    this.orbitYaw += dYaw;
    this.orbitPitch = clamp(this.orbitPitch + dPitch, -0.35, 0.45);
  }

  reset(state) {
    // Camera frame = physics forward (see update()).
    const fwdX = -Math.sin(state.heading), fwdZ = -Math.cos(state.heading);
    this.orbitYaw = 0; this.orbitPitch = 0;
    this.posSpring.snap(state.x - fwdX * 9.0, 3.55, state.z - fwdZ * 9.0);
    this.lookSpring.snap(state.x + fwdX * 7.5, 1.15, state.z + fwdZ * 7.5);
    this.fov = 64;
    this._prevX = state.x; this._prevZ = state.z; this._prevHeading = state.heading;
  }

  update(dt, state, track, speed) {
    // Camera frame = physics forward (-sin h, -cos h).
    //
    // Verified against three.js: a camera sitting at +z looking toward -z projects
    // world +x to SCREEN RIGHT, and the physics driver-right axis is (cos h, -sin h),
    // which at h=0 is +x. So the camera looking along the physics forward makes the
    // driver's right the screen's right. Any other sign mirrors the whole view, which
    // is exactly the "left/right controls are backwards" report.
    const fwdX = -Math.sin(state.heading), fwdZ = -Math.cos(state.heading);
    // Physics lateral frame (see rightAxis in engine/physics/vehicle.js).
    const rightX = -fwdZ, rightZ = fwdX;
    let tx, ty, tz, lx, ly, lz;

    if (this.mode === 0) {
      // Chase: offset direction rotated by orbit yaw; pitch raises the camera.
      const cosY = Math.cos(this.orbitYaw), sinY = Math.sin(this.orbitYaw);
      const bx = -fwdX, bz = -fwdZ;
      const ox = bx * cosY - bz * sinY, oz = bx * sinY + bz * cosY;
      const dist = 9.0 - this.orbitPitch * 2.0;
      const height = clamp(3.55 + this.orbitPitch * 4.0, 1.4, 8.0);
      // Follow the hill: the camera rides above the car's own altitude, not above sea level.
      const g0 = state.y ?? 0;
      tx = state.x + ox * dist; ty = g0 + height; tz = state.z + oz * dist;
      // Look-ahead: 0.6 s of travel, biased toward the inside of the upcoming corner.
      // track.signedCurv is positive for a LEFT turn, so the inside edge is toward
      // the driver's left, so we step along driver-right with a NEGATIVE amount.
      // (Previously this used a left vector with an un-negated curvature, pushing the
      // look point to the OUTSIDE of every corner, which read as "steering backwards".)
      const lookDist = 7.5 + speed * 0.35;
      let latOffset = 0;
      if (track) {
        const aheadSteps = Math.round((speed * 0.6) / track.segLen);
        const aheadIdx = (state.nearestIdx + aheadSteps) % track.samples;
        // signedCurv is positive for a left turn, so the inside of the corner is to
        // the driver's left => negative along this right vector.
        const inside = track.signedCurv[aheadIdx] > 0 ? -1 : 1;
        latOffset = inside * clamp(Math.abs(track.signedCurv[aheadIdx]) * 55, 0, 2.8);
      }
      lx = state.x + fwdX * lookDist + rightX * latOffset;
      ly = (state.y ?? 0) + 1.15; lz = state.z + fwdZ * lookDist + rightZ * latOffset;
      // Critically damped (c = 2*sqrt(k)). The old 28/12 pair was under-damped, so the
      // rig visibly sagged backwards on every acceleration and overshot on braking.
      this.posSpring.k = 46; this.posSpring.c = 2 * Math.sqrt(46);
    } else if (this.mode === 1) {
      tx = state.x + fwdX * 0.35; ty = (state.y ?? 0) + 1.08; tz = state.z + fwdZ * 0.35;
      lx = state.x + fwdX * 22; ly = (state.y ?? 0) + 0.85; lz = state.z + fwdZ * 22;
      this.posSpring.k = 140; this.posSpring.c = 22;
    } else {
      tx = state.x - fwdX * 0.35; ty = (state.y ?? 0) + 1.32; tz = state.z - fwdZ * 0.35;
      lx = state.x + fwdX * 24; ly = (state.y ?? 0) + 1.0; lz = state.z + fwdZ * 24;
      this.posSpring.k = 140; this.posSpring.c = 22;
    }

    // Feed-forward: the target point's own velocity, taken as a finite difference of the
    // very same offset formula used above.
    //
    // A spring chasing a moving target settles at a distance of v*c/k behind it, so the
    // rig must be told how fast its target is travelling. Using the car's linear velocity
    // is only correct in a straight line: the 9 m offset is rigidly attached to the
    // chassis, so when the car yaws the offset itself sweeps sideways at up to omega*r,
    // and subtracting only the linear velocity left the camera dragging toward the apex
    // (it collapsed to 2.4 m behind in a sustained hard corner). Differentiating the
    // offset formula gets the rigid-body sweep right for every camera mode, including
    // the spring-damper blend above, without re-deriving omega x r per mode here.
    if (this._prevX === null) {
      this._prevX = state.x; this._prevZ = state.z; this._prevHeading = state.heading;
    }
    const dx = state.x - this._prevX, dz = state.z - this._prevZ;
    const dh = wrapAngle(state.heading - this._prevHeading);
    const yawRate = dt > 1e-6 ? dh / dt : 0;
    this._prevX = state.x; this._prevZ = state.z; this._prevHeading = state.heading;
    // Rigid-body point velocity: d/dt (car + R(heading)*offset) = v_car + omega x offset.
    const ox = tx - state.x, oz = tz - state.z;
    const rx = ox * fwdX + oz * fwdZ;          // offset along forward
    const ry = ox * -fwdZ + oz * fwdX;         // offset along right
    const ffx = (dt > 1e-6 ? dx / dt : 0) + yawRate * (ry * fwdX + rx * fwdZ);
    const ffz = (dt > 1e-6 ? dz / dt : 0) + yawRate * (ry * fwdZ - rx * fwdX);
    const p = this.posSpring.update(tx, ty, tz, dt, ffx, 0, ffz);
    const l = this.lookSpring.update(lx, ly, lz, dt, ffx, 0, ffz);
    const fovTarget = 64 + speed * 0.10;
    this.fov += (fovTarget - this.fov) * Math.min(1, dt * 3.5);
    return { pos: { ...p }, look: { ...l }, fov: this.fov };
  }
}

export { ChaseCamera, Spring3, clamp };

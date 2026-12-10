// Car model — GT3 silhouette, PBR clearcoat, steer/spin wheel rigs.
//
// `car.rotation.y = heading` must point the nose along the physics forward vector
// (-sin h, -cos h). The parts below are authored nose-at--Z, and rotating (0,0,-1) by
// +h about Y gives exactly (-sin h, -cos h), so no extra offset is needed.
//
// The shell is a LOFT through cross-sections (see carShapes.loftBody) rather than a
// stack of boxes. A box stack has square shoulders, no rake and no plan taper, which
// is why the old model read as a van. Stations run nose -> tail at real GT3
// proportions: 4.60 m long, 2.05 m wide, 1.19 m tall over a 2.03 m track.

import * as THREE from 'three';
import { extrudePlan, taperedBox, loftBody } from './carShapes.js';

const MODEL_YAW_OFFSET = 0;

// Overall envelope, in metres. Kept in one place so the wheels, arch positions and
// body stations cannot drift apart.
const DIM = {
  halfLength: 2.30,
  halfWidth: 1.025,
  trackHalf: 0.855,
  wheelRadius: 0.355,
  wheelWidth: 0.30,
  frontAxle: -1.44,
  rearAxle: 1.46,
  beltline: 0.80,
  roof: 1.19,
};

function buildCar(scene) {
  const car = new THREE.Group();
  const bodyG = new THREE.Group(); car.add(bodyG);
  bodyG.rotation.y = MODEL_YAW_OFFSET;
  const wheelGroups = [];
  const steerPivots = [];

  // --- materials -----------------------------------------------------------
  const paint = new THREE.MeshPhysicalMaterial({
    color: 0x0b3fd4, roughness: 0.20, metalness: 0.55, clearcoat: 1.0,
    clearcoatRoughness: 0.04, envMapIntensity: 1.4,
  });
  const paintDark = new THREE.MeshPhysicalMaterial({
    color: 0x061a4a, roughness: 0.40, metalness: 0.45, clearcoat: 0.8, clearcoatRoughness: 0.16,
  });
  const carbon = new THREE.MeshPhysicalMaterial({
    color: 0x14181c, roughness: 0.40, metalness: 0.35, clearcoat: 0.95, clearcoatRoughness: 0.10,
  });
  const carbonWeave = new THREE.MeshStandardMaterial({ color: 0x1b2027, roughness: 0.86, metalness: 0.05 });
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x081524, roughness: 0.03, metalness: 0.35, transparent: true, opacity: 0.55,
    envMapIntensity: 1.9, side: THREE.DoubleSide, depthWrite: false,
  });
  const lightMat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff, emissive: 0xdbe8ff, emissiveIntensity: 2.6, transparent: true, opacity: 0.92,
    roughness: 0.08, metalness: 0.1,
  });
  const tailMat = new THREE.MeshPhysicalMaterial({ color: 0xff1a2e, emissive: 0xff0022, emissiveIntensity: 2.2, roughness: 0.3 });
  const chrome = new THREE.MeshStandardMaterial({ color: 0xd6dde6, roughness: 0.09, metalness: 0.94 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x0c0c0d, roughness: 0.96 });
  const grille = new THREE.MeshStandardMaterial({ color: 0x08090b, roughness: 0.9, metalness: 0.1 });

  const add = (geo, mat, x, y, z, rx = 0, ry = 0, rz = 0) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z); m.rotation.set(rx, ry, rz); m.castShadow = true;
    bodyG.add(m); return m;
  };

  // --- main shell (lofted) -------------------------------------------------
  // Stations from nose to tail. yTop is the top of the SHELL only; the greenhouse is
  // a separate lofted volume sitting on top of it, so the bonnet line stays low and
  // the cabin reads as a distinct shape rather than a taller box.
  add(loftBody([
    { z: -2.300, w: 0.62, wTop: 0.58, yTop: 0.44, yBelt: 0.405, yFloor: 0.17, wFloor: 0.54 },
    { z: -2.180, w: 0.80, wTop: 0.76, yTop: 0.485, yBelt: 0.44, yFloor: 0.16, wFloor: 0.68 },
    { z: -1.980, w: 0.95, wTop: 0.90, yTop: 0.560, yBelt: 0.495, yFloor: 0.148, wFloor: 0.82 },
    { z: -1.780, w: 1.000, wTop: 0.945, yTop: 0.620, yBelt: 0.545, yFloor: 0.140, wFloor: 0.87 },
    { z: -1.500, w: 1.010, wTop: 0.955, yTop: 0.665, yBelt: 0.575, yFloor: 0.135, wFloor: 0.88 },
    { z: -1.000, w: 1.025, wTop: 0.965, yTop: 0.685, yBelt: 0.59, yFloor: 0.130, wFloor: 0.90 },
    { z: -0.400, w: 1.025, wTop: 0.955, yTop: 0.700, yBelt: 0.600, yFloor: 0.130, wFloor: 0.91 },
    { z: 0.400, w: 1.025, wTop: 0.945, yTop: 0.720, yBelt: 0.615, yFloor: 0.130, wFloor: 0.91 },
    { z: 1.000, w: 1.025, wTop: 0.940, yTop: 0.745, yBelt: 0.630, yFloor: 0.130, wFloor: 0.90 },
    { z: 1.500, w: 1.020, wTop: 0.930, yTop: 0.760, yBelt: 0.640, yFloor: 0.135, wFloor: 0.88 },
    { z: 1.950, w: 0.980, wTop: 0.895, yTop: 0.755, yBelt: 0.635, yFloor: 0.150, wFloor: 0.82 },
    { z: 2.200, w: 0.880, wTop: 0.810, yTop: 0.735, yBelt: 0.620, yFloor: 0.175, wFloor: 0.72 },
    { z: 2.300, w: 0.800, wTop: 0.740, yTop: 0.700, yBelt: 0.595, yFloor: 0.200, wFloor: 0.64 },
  ]), paint, 0, 0, 0);

  // --- greenhouse ----------------------------------------------------------
  // Lofted cabin: narrow at the windscreen base, widest over the driver, tapering to
  // the rear screen. Roofline is the tallest point of the car at 1.19 m.
  add(loftBody([
    { z: -0.560, w: 0.70, wTop: 0.58, yTop: 0.775, yBelt: 0.765, yFloor: 0.70, wFloor: 0.66 },
    { z: -0.180, w: 0.80, wTop: 0.66, yTop: 0.985, yBelt: 0.975, yFloor: 0.70, wFloor: 0.74 },
    { z: 0.180, w: 0.835, wTop: 0.695, yTop: 1.145, yBelt: 1.135, yFloor: 0.70, wFloor: 0.76 },
    { z: 0.560, w: 0.845, wTop: 0.705, yTop: 1.190, yBelt: 1.180, yFloor: 0.70, wFloor: 0.76 },
    { z: 0.980, w: 0.830, wTop: 0.690, yTop: 1.155, yBelt: 1.145, yFloor: 0.70, wFloor: 0.74 },
    { z: 1.320, w: 0.780, wTop: 0.640, yTop: 0.985, yBelt: 0.975, yFloor: 0.70, wFloor: 0.68 },
    { z: 1.480, w: 0.700, wTop: 0.570, yTop: 0.835, yBelt: 0.825, yFloor: 0.72, wFloor: 0.62 },
  ]), paint, 0, 0, 0);

  // Glass: a thin lofted shell sitting just outside the cabin, inset at the pillars.
  // Slightly larger than the cabin so it shows as a continuous band of glazing.
  const glassStations = [
    { z: -0.545, w: 0.715, wTop: 0.585, yTop: 0.790, yBelt: 0.780, yFloor: 0.735, wFloor: 0.675 },
    { z: -0.185, w: 0.812, wTop: 0.663, yTop: 0.995, yBelt: 0.985, yFloor: 0.735, wFloor: 0.750 },
    { z: 0.175, w: 0.847, wTop: 0.697, yTop: 1.150, yBelt: 1.140, yFloor: 0.735, wFloor: 0.770 },
    { z: 0.555, w: 0.857, wTop: 0.707, yTop: 1.183, yBelt: 1.173, yFloor: 0.735, wFloor: 0.770 },
    { z: 0.975, w: 0.842, wTop: 0.692, yTop: 1.148, yBelt: 1.138, yFloor: 0.735, wFloor: 0.750 },
    { z: 1.315, w: 0.792, wTop: 0.642, yTop: 0.990, yBelt: 0.980, yFloor: 0.735, wFloor: 0.690 },
  ];
  const glass = add(loftBody(glassStations), glassMat, 0, 0, 0);
  glass.castShadow = false;
  glass.renderOrder = 2;

  // Roof panel proud of the glass, so there is a visible shut line.
  add(loftBody([
    { z: 0.230, w: 0.700, wTop: 0.660, yTop: 1.156, yBelt: 1.150, yFloor: 1.140, wFloor: 0.660 },
    { z: 0.560, w: 0.712, wTop: 0.672, yTop: 1.200, yBelt: 1.194, yFloor: 1.184, wFloor: 0.672 },
    { z: 0.930, w: 0.700, wTop: 0.660, yTop: 1.166, yBelt: 1.160, yFloor: 1.150, wFloor: 0.660 },
  ]), paintDark, 0, 0, 0);

  // --- aero ---------------------------------------------------------------
  // Front splitter: wide, thin, protrudes past the nose and turns up at the edges.
  add(taperedBox(
    [[-1.030, 0.105, -2.360], [1.030, 0.105, -2.360], [-0.960, 0.105, -1.980], [0.960, 0.105, -1.980]],
    [[-1.030, 0.150, -2.360], [1.030, 0.150, -2.360], [-0.960, 0.150, -1.980], [0.960, 0.150, -1.980]],
  ), carbon, 0, 0, 0);
  // Splitter fences.
  for (const s of [-1, 1]) {
    for (const dz of [-2.26, -2.08]) {
      add(new THREE.BoxGeometry(0.035, 0.075, 0.20), carbon, s * 0.86, 0.165, dz);
    }
  }
  // Front grille and intakes.
  add(new THREE.BoxGeometry(0.92, 0.17, 0.05), grille, 0, 0.335, -2.245);
  for (const s of [-1, 1]) {
    add(new THREE.BoxGeometry(0.30, 0.13, 0.05), grille, s * 0.66, 0.360, -2.225);
  }
  // Canards.
  for (const s of [-1, 1]) {
    for (const [y, z] of [[0.400, -2.060], [0.470, -2.010]]) {
      const c = add(new THREE.BoxGeometry(0.22, 0.018, 0.20), carbon, s * 0.94, y, z);
      c.rotation.z = s * 0.20;
    }
  }
  // Rear wing: cambered aerofoil on two swan-neck uprights.
  const wingProfile = new THREE.Shape();
  wingProfile.moveTo(-0.185, 0.0);
  wingProfile.bezierCurveTo(-0.10, 0.062, 0.10, 0.062, 0.185, 0.0);
  wingProfile.lineTo(0.185, -0.022);
  wingProfile.bezierCurveTo(0.10, 0.030, -0.10, 0.030, -0.185, -0.022);
  wingProfile.closePath();
  const wingGeo = new THREE.ExtrudeGeometry(wingProfile, { depth: 1.86, bevelEnabled: false, curveSegments: 12 });
  wingGeo.translate(0, 0, -0.93);
  wingGeo.rotateX(-0.14);
  add(wingGeo, carbon, 0, 1.075, 2.075);
  // Endplates.
  for (const s of [-1, 1]) {
    add(taperedBox(
      [[s * 0.93, 0.945, 2.19], [s * 0.955, 0.945, 2.19], [s * 0.93, 0.945, 1.96], [s * 0.955, 0.945, 1.96]],
      [[s * 0.93, 1.115, 2.21], [s * 0.955, 1.115, 2.21], [s * 0.93, 1.135, 1.96], [s * 0.955, 1.135, 1.96]],
    ), carbon, 0, 0, 0);
  }
  // Swan-neck uprights.
  for (const s of [-1, 1]) {
    add(new THREE.BoxGeometry(0.042, 0.30, 0.30), carbon, s * 0.60, 0.965, 2.055, 0.20, 0, 0);
  }
  // Gurney flap.
  add(new THREE.BoxGeometry(1.86, 0.038, 0.011), carbon, 0, 1.105, 2.245);
  // Rear diffuser.
  add(taperedBox(
    [[-0.86, 0.115, 2.020], [0.86, 0.115, 2.020], [-0.74, 0.115, 2.320], [0.74, 0.115, 2.320]],
    [[-0.86, 0.330, 2.020], [0.86, 0.330, 2.020], [-0.74, 0.235, 2.320], [0.74, 0.235, 2.320]],
  ), carbon, 0, 0, 0);
  for (let i = -2; i <= 2; i++) {
    add(new THREE.BoxGeometry(0.032, 0.19, 0.30), carbonWeave, i * 0.30, 0.205, 2.180);
  }
  // Side skirts.
  for (const s of [-1, 1]) {
    add(taperedBox(
      [[s * 1.010, 0.105, 0.90], [s * 1.045, 0.105, 0.90], [s * 1.010, 0.105, -0.95], [s * 1.045, 0.105, -0.95]],
      [[s * 1.010, 0.235, 0.90], [s * 1.045, 0.235, 0.90], [s * 1.010, 0.235, -0.95], [s * 1.045, 0.235, -0.95]],
    ), carbon, 0, 0, 0);
  }

  // --- lights -------------------------------------------------------------
  // Slim headlight pods that follow the nose taper.
  for (const s of [-1, 1]) {
    add(taperedBox(
      [[s * 0.30, 0.470, -2.180], [s * 0.80, 0.430, -2.055], [s * 0.82, 0.430, -1.965], [s * 0.30, 0.470, -2.090]],
      [[s * 0.30, 0.560, -2.180], [s * 0.80, 0.520, -2.055], [s * 0.82, 0.520, -1.965], [s * 0.30, 0.560, -2.090]],
    ), lightMat, 0, 0, 0).castShadow = false;
    // DRL blade.
    add(new THREE.BoxGeometry(0.44, 0.020, 0.028), lightMat, s * 0.55, 0.472, -2.115, 0, s * -0.30, s * -0.10).castShadow = false;
  }
  // Full-width tail bar plus outer brake blocks.
  add(new THREE.BoxGeometry(1.56, 0.070, 0.035), tailMat, 0, 0.640, 2.290).castShadow = false;
  for (const s of [-1, 1]) {
    add(new THREE.BoxGeometry(0.17, 0.115, 0.045), tailMat, s * 0.62, 0.545, 2.300).castShadow = false;
  }
  // Rain light.
  add(new THREE.BoxGeometry(0.10, 0.055, 0.03), tailMat, 0, 0.455, 2.305).castShadow = false;

  // Mirrors.
  for (const s of [-1, 1]) {
    add(new THREE.CylinderGeometry(0.013, 0.013, 0.13, 6), carbon, s * 0.90, 0.845, 0.230, 0, 0, s * 1.15);
    add(new THREE.BoxGeometry(0.145, 0.075, 0.09), carbon, s * 0.965, 0.895, 0.195);
  }

  // Air jack / exhaust tips.
  for (const s of [-1, 1]) {
    add(new THREE.CylinderGeometry(0.056, 0.056, 0.18, 12), chrome, s * 0.36, 0.315, 2.295, Math.PI / 2, 0, 0);
    add(new THREE.CylinderGeometry(0.042, 0.042, 0.02, 12), grille, s * 0.36, 0.315, 2.385, Math.PI / 2, 0, 0);
  }

  // Sill number and plate.
  const cv = document.createElement('canvas'); cv.width = 256; cv.height = 96;
  const cx = cv.getContext('2d');
  cx.fillStyle = '#fff'; cx.fillRect(0, 0, 256, 96); cx.fillStyle = '#0b3fd4';
  cx.font = 'bold 54px Orbitron'; cx.textAlign = 'center'; cx.fillText('APEX 7', 128, 64);
  const numTex = new THREE.CanvasTexture(cv); numTex.colorSpace = THREE.SRGBColorSpace;
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.52, 0.19), new THREE.MeshBasicMaterial({ map: numTex }));
  plate.position.set(0, 0.520, 2.307); plate.rotation.y = Math.PI; bodyG.add(plate);

  // --- contact shadow -----------------------------------------------------
  const shadowCV = document.createElement('canvas'); shadowCV.width = 256; shadowCV.height = 256;
  const sx = shadowCV.getContext('2d');
  const grd = sx.createRadialGradient(128, 128, 14, 128, 128, 126);
  grd.addColorStop(0, 'rgba(0,0,0,.66)'); grd.addColorStop(0.5, 'rgba(0,0,0,.34)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
  sx.fillStyle = grd; sx.fillRect(0, 0, 256, 256);
  const shadowPlane = new THREE.Mesh(new THREE.PlaneGeometry(2.5, 5.1),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(shadowCV), transparent: true, depthWrite: false, opacity: 0.95 }));
  shadowPlane.rotation.x = -Math.PI / 2; shadowPlane.position.set(0, 0.012, 0); car.add(shadowPlane);

  // --- wheels -------------------------------------------------------------
  const rimMat = new THREE.MeshPhysicalMaterial({
    color: 0xcfd6df, roughness: 0.16, metalness: 0.96, envMapIntensity: 1.4,
  });
  const discMat = new THREE.MeshStandardMaterial({ color: 0xb8bec7, roughness: 0.30, metalness: 0.78 });
  const calMat = new THREE.MeshStandardMaterial({ color: 0xc91e2b, roughness: 0.42, metalness: 0.25 });

  function makeWheel(x, z, isFront) {
    const steerPivot = new THREE.Group();
    steerPivot.position.set(x, DIM.wheelRadius, z);
    car.add(steerPivot);
    if (isFront) steerPivots.push(steerPivot);
    const spinGroup = new THREE.Group();
    steerPivot.add(spinGroup);

    // Tyre with rounded shoulders, lathed from a profile.
    const R = DIM.wheelRadius, hw = DIM.wheelWidth / 2;
    const profile = [
      [0.238, -hw], [0.320, -hw - 0.004], [0.346, -hw + 0.014], [0.356, -hw + 0.052],
      [0.356, hw - 0.052], [0.346, hw - 0.014], [0.320, hw + 0.004], [0.238, hw],
    ].map(([r, y]) => new THREE.Vector2(r, y));
    const tyreGeo = new THREE.LatheGeometry(profile, 30);
    tyreGeo.rotateZ(Math.PI / 2);
    const tyre = new THREE.Mesh(tyreGeo, rubber);
    tyre.castShadow = true; spinGroup.add(tyre);

    // Rim barrel, dished face and ten tapered spokes.
    const rimBarrel = new THREE.Mesh(new THREE.CylinderGeometry(0.240, 0.240, hw * 2 - 0.02, 24, 1, true), rimMat);
    rimBarrel.rotation.z = Math.PI / 2; spinGroup.add(rimBarrel);
    const faceX = (x > 0 ? 1 : -1) * (hw - 0.045);
    const face = new THREE.Mesh(new THREE.CylinderGeometry(0.239, 0.239, 0.018, 24), rimMat);
    face.rotation.z = Math.PI / 2; face.position.x = faceX; spinGroup.add(face);
    for (let s = 0; s < 10; s++) {
      const spokeGeo = new THREE.BoxGeometry(0.022, 0.215, 0.026);
      spokeGeo.translate(0, 0.108, 0);
      const spoke = new THREE.Mesh(spokeGeo, rimMat);
      spoke.position.x = faceX + (x > 0 ? 0.006 : -0.006);
      spoke.rotation.x = s / 10 * Math.PI * 2;
      spinGroup.add(spoke);
    }
    const nut = new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.052, 0.046, 6), calMat);
    nut.rotation.z = Math.PI / 2; nut.position.x = faceX + (x > 0 ? 0.028 : -0.028); spinGroup.add(nut);

    // Brake disc and caliper stay with the upright; the disc glows under hard braking.
    const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.196, 0.196, 0.026, 22), discMat);
    disc.rotation.z = Math.PI / 2; steerPivot.add(disc);
    const glow = new THREE.Mesh(new THREE.CylinderGeometry(0.196, 0.196, 0.029, 22),
      new THREE.MeshBasicMaterial({ color: 0xff3b00, transparent: true, opacity: 0, depthWrite: false }));
    glow.rotation.z = Math.PI / 2; steerPivot.add(glow);
    const caliper = new THREE.Mesh(new THREE.BoxGeometry(0.070, 0.110, 0.052), calMat);
    caliper.position.set(0, 0.080, (x > 0 ? 1 : -1) * 0.02); steerPivot.add(caliper);

    wheelGroups.push({ steerPivot, spinGroup, tyre, disc, glow, isFront, heat: 0 });
  }
  makeWheel(-DIM.trackHalf, DIM.frontAxle, true);
  makeWheel(DIM.trackHalf, DIM.frontAxle, true);
  makeWheel(-DIM.trackHalf, DIM.rearAxle, false);
  makeWheel(DIM.trackHalf, DIM.rearAxle, false);

  // --- cockpit ------------------------------------------------------------
  const seatMat = new THREE.MeshStandardMaterial({ color: 0x0d1116, roughness: 0.92 });
  add(new THREE.BoxGeometry(0.42, 0.38, 0.42), seatMat, 0.25, 0.79, 0.62);
  add(new THREE.BoxGeometry(0.42, 0.38, 0.42), seatMat, -0.25, 0.79, 0.62);
  const cageMat = new THREE.MeshStandardMaterial({ color: 0x9aa0a8, metalness: 0.82, roughness: 0.22 });
  for (const s of [-1, 1]) {
    add(new THREE.CylinderGeometry(0.020, 0.020, 0.80, 8), cageMat, s * 0.50, 0.96, 1.20, 0.14, 0, 0);
  }
  add(new THREE.CylinderGeometry(0.020, 0.020, 1.00, 8), cageMat, 0, 1.32, 1.16, 0, 0, Math.PI / 2);
  const sw = new THREE.Mesh(new THREE.TorusGeometry(0.110, 0.015, 8, 18), new THREE.MeshStandardMaterial({ color: 0x1d1f24, roughness: 0.7 }));
  sw.position.set(0.25, 0.86, 0.44); sw.rotation.x = 0.62; bodyG.add(sw);
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.128, 14, 12), new THREE.MeshStandardMaterial({ color: 0xf2f4f8, roughness: 0.24 }));
  helmet.position.set(0.25, 0.965, 0.66); bodyG.add(helmet);
  const visor = new THREE.Mesh(new THREE.SphereGeometry(0.130, 14, 12, 0, Math.PI * 2, 0, Math.PI * 0.42),
    new THREE.MeshStandardMaterial({ color: 0x0b3fd4, roughness: 0.06, metalness: 0.7, transparent: true, opacity: 0.88 }));
  visor.position.copy(helmet.position); visor.rotation.x = Math.PI / 2; bodyG.add(visor);

  scene.add(car);
  return { car, bodyG, wheelGroups, steerPivots, dim: DIM };
}

export { buildCar };

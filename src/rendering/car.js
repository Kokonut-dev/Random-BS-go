// Car model — GT proportions, PBR clearcoat, steer/spin wheel rigs (ported from the monolith).

import * as THREE from 'three';

// `car.rotation.y = heading` must point the nose along the physics forward vector
// (-sin h, -cos h). The parts below are authored nose-at--Z, and rotating (0,0,-1) by
// +h about Y gives exactly (-sin h, -cos h), so no extra offset is needed.
const MODEL_YAW_OFFSET = 0;

function buildCar(scene) {
  const car = new THREE.Group();
  const bodyG = new THREE.Group(); car.add(bodyG);
  bodyG.rotation.y = MODEL_YAW_OFFSET;
  const wheelGroups = [];
  const steerPivots = [];

  const paint = new THREE.MeshPhysicalMaterial({ color: 0x0b4dff, roughness: 0.32, metalness: 0.18, clearcoat: 1.0, clearcoatRoughness: 0.08, envMapIntensity: 1.0 });
  const paintDark = new THREE.MeshPhysicalMaterial({ color: 0x071a3a, roughness: 0.7, metalness: 0.1, clearcoat: 0.6, clearcoatRoughness: 0.3 });
  const carbon = new THREE.MeshStandardMaterial({ color: 0x14181c, roughness: 0.55, metalness: 0.15 });
  const carbonWeave = new THREE.MeshStandardMaterial({ color: 0x1e242b, roughness: 0.9, metalness: 0 });
  const glassMat = new THREE.MeshPhysicalMaterial({ color: 0x0a1a2a, roughness: 0.05, metalness: 0.2, transparent: true, opacity: 0.72, envMapIntensity: 1.2 });
  const lightMat = new THREE.MeshPhysicalMaterial({ color: 0xffffff, emissive: 0xdbe8ff, emissiveIntensity: 1.6, transparent: true, opacity: 0.9 });
  const tailMat = new THREE.MeshPhysicalMaterial({ color: 0xff1a2e, emissive: 0xff0022, emissiveIntensity: 1.3 });
  const chrome = new THREE.MeshStandardMaterial({ color: 0xd6dde6, roughness: 0.12, metalness: 0.85 });

  const add = (geo, mat, x, y, z, rx = 0, ry = 0, rz = 0) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z); m.rotation.set(rx, ry, rz); m.castShadow = true;
    bodyG.add(m); return m;
  };

  add(new THREE.BoxGeometry(1.88, 0.30, 4.20), paint, 0, 0.48, 0);
  add(new THREE.BoxGeometry(1.82, 0.18, 4.00), paint, 0, 0.68, 0.05);
  add(new THREE.BoxGeometry(1.70, 0.12, 2.45), paint, 0, 0.82, -0.05);
  add(new THREE.BoxGeometry(1.86, 0.14, 0.65), carbon, 0, 0.38, 2.18);
  add(new THREE.BoxGeometry(1.84, 0.28, 0.55), paint, 0, 0.58, 2.12);
  add(new THREE.BoxGeometry(1.78, 0.16, 0.45), paintDark, 0, 0.42, 2.28);
  add(new THREE.BoxGeometry(0.62, 0.12, 0.06), carbonWeave, 0.48, 0.44, 2.46);
  add(new THREE.BoxGeometry(0.62, 0.12, 0.06), carbonWeave, -0.48, 0.44, 2.46);
  const hlGeo = new THREE.BoxGeometry(0.58, 0.12, 0.08);
  add(hlGeo, lightMat, 0.62, 0.62, 2.42);
  add(hlGeo, lightMat, -0.62, 0.62, 2.42);
  add(new THREE.BoxGeometry(0.42, 0.02, 0.55), carbon, 0.28, 0.78, 1.10);
  add(new THREE.BoxGeometry(0.42, 0.02, 0.55), carbon, -0.28, 0.78, 1.10);
  add(new THREE.BoxGeometry(1.55, 0.02, 1.05), glassMat, 0, 1.02, 0.18, 0.55, 0, 0);
  add(new THREE.BoxGeometry(1.50, 0.38, 1.45), paint, 0, 0.98, -0.55);
  add(new THREE.BoxGeometry(1.44, 0.30, 1.40), glassMat, 0, 1.00, -0.55);
  add(new THREE.CylinderGeometry(0.015, 0.015, 0.12, 6), carbon, 0, 1.22, -0.75);
  add(new THREE.BoxGeometry(0.16, 0.08, 0.09), paint, 0.94, 0.86, 0.42);
  add(new THREE.BoxGeometry(0.16, 0.08, 0.09), paint, -0.94, 0.86, 0.42);
  add(new THREE.BoxGeometry(1.84, 0.22, 0.55), carbon, 0, 0.52, -2.05);
  for (let i = -1; i <= 1; i++) add(new THREE.BoxGeometry(0.06, 0.18, 0.50), carbon, i * 0.42, 0.44, -2.18);
  add(new THREE.BoxGeometry(1.88, 0.08, 0.62), carbon, 0, 1.08, -2.18);
  add(new THREE.BoxGeometry(0.08, 0.34, 0.48), carbon, 0.72, 0.92, -2.18);
  add(new THREE.BoxGeometry(0.08, 0.34, 0.48), carbon, -0.72, 0.92, -2.18);
  add(new THREE.BoxGeometry(1.62, 0.10, 0.06), tailMat, 0, 0.66, -2.37);
  add(new THREE.BoxGeometry(0.08, 0.12, 3.2), carbon, 0.96, 0.38, 0.05);
  add(new THREE.BoxGeometry(0.08, 0.12, 3.2), carbon, -0.96, 0.38, 0.05);
  add(new THREE.CylinderGeometry(0.055, 0.055, 0.18, 10), chrome, 0.34, 0.46, -2.45, Math.PI / 2, 0, 0);
  add(new THREE.CylinderGeometry(0.055, 0.055, 0.18, 10), chrome, -0.34, 0.46, -2.45, Math.PI / 2, 0, 0);

  const cv = document.createElement('canvas'); cv.width = 256; cv.height = 96;
  const cx = cv.getContext('2d');
  cx.fillStyle = '#fff'; cx.fillRect(0, 0, 256, 96); cx.fillStyle = '#0b4dff';
  cx.font = 'bold 54px Orbitron'; cx.textAlign = 'center'; cx.fillText('APEX 7', 128, 64);
  const numTex = new THREE.CanvasTexture(cv); numTex.colorSpace = THREE.SRGBColorSpace;
  const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.56, 0.20), new THREE.MeshBasicMaterial({ map: numTex }));
  plate.position.set(0, 0.62, -2.41); bodyG.add(plate);

  const shadowCV = document.createElement('canvas'); shadowCV.width = 256; shadowCV.height = 256;
  const sx = shadowCV.getContext('2d');
  const grd = sx.createRadialGradient(128, 128, 20, 128, 128, 128);
  grd.addColorStop(0, 'rgba(0,0,0,.55)'); grd.addColorStop(1, 'rgba(0,0,0,0)');
  sx.fillStyle = grd; sx.fillRect(0, 0, 256, 256);
  const shadowPlane = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 4.8),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(shadowCV), transparent: true, depthWrite: false, opacity: 0.9 }));
  shadowPlane.rotation.x = -Math.PI / 2; shadowPlane.position.set(0, 0.02, 0); car.add(shadowPlane);

  const tyreMat = new THREE.MeshStandardMaterial({ color: 0x101010, roughness: 0.92 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xccd3dc, roughness: 0.22, metalness: 0.78, envMapIntensity: 1.0 });
  const discMat = new THREE.MeshStandardMaterial({ color: 0xc0c6cf, roughness: 0.35, metalness: 0.6 });
  const calMat = new THREE.MeshStandardMaterial({ color: 0xc91e2b, roughness: 0.6 });

  function makeWheel(x, z, isFront) {
    const steerPivot = new THREE.Group();
    steerPivot.position.set(x, 0.34, z);
    car.add(steerPivot);
    if (isFront) steerPivots.push(steerPivot);
    const spinGroup = new THREE.Group();
    steerPivot.add(spinGroup);
    const tyre = new THREE.Mesh(new THREE.CylinderGeometry(0.355, 0.355, 0.34, 22), tyreMat);
    tyre.rotation.z = Math.PI / 2; tyre.castShadow = true; spinGroup.add(tyre);
    const sidewall = new THREE.Mesh(new THREE.CylinderGeometry(0.356, 0.356, 0.342, 22), new THREE.MeshStandardMaterial({ color: 0x1a1a1a }));
    sidewall.rotation.z = Math.PI / 2; spinGroup.add(sidewall);
    const rim = new THREE.Mesh(new THREE.CylinderGeometry(0.245, 0.245, 0.355, 18), rimMat);
    rim.rotation.z = Math.PI / 2; spinGroup.add(rim);
    for (let s = 0; s < 5; s++) {
      const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.34, 0.025), rimMat);
      spoke.rotation.z = s / 5 * Math.PI * 2;
      rim.add(spoke);
    }
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.36, 10), new THREE.MeshStandardMaterial({ color: 0x0b4dff, roughness: 0.3, metalness: 0.2 }));
    cap.rotation.z = Math.PI / 2; spinGroup.add(cap);
    const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.20, 0.20, 0.02, 16), discMat);
    disc.rotation.z = Math.PI / 2; steerPivot.add(disc);
    const cal = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.12, 0.06), calMat);
    cal.position.set(0.16, 0.08, 0); steerPivot.add(cal);
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.55, 6), new THREE.MeshStandardMaterial({ color: 0x9aa0a8, metalness: 0.4, roughness: 0.4 }));
    arm.position.set(x > 0 ? -0.18 : 0.18, 0.16, 0); arm.rotation.z = x > 0 ? 0.35 : -0.35; bodyG.add(arm);
    wheelGroups.push({ steerPivot, spinGroup, tyre, rim, disc, isFront });
  }
  makeWheel(-0.92, 1.42, true);
  makeWheel(0.92, 1.42, true);
  makeWheel(-0.92, -1.38, false);
  makeWheel(0.92, -1.38, false);

  const seatMat = new THREE.MeshStandardMaterial({ color: 0x101418, roughness: 0.9 });
  add(new THREE.BoxGeometry(0.46, 0.42, 0.46), seatMat, 0.28, 0.78, -0.40);
  add(new THREE.BoxGeometry(0.46, 0.42, 0.46), seatMat, -0.28, 0.78, -0.40);
  const sw = new THREE.Mesh(new THREE.TorusGeometry(0.12, 0.015, 8, 16), new THREE.MeshStandardMaterial({ color: 0x222222 }));
  sw.position.set(0.28, 0.86, -0.10); sw.rotation.x = 0.55; bodyG.add(sw);
  const helm = new THREE.Mesh(new THREE.SphereGeometry(0.14, 12, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3 }));
  helm.position.set(0.28, 0.98, -0.36); bodyG.add(helm);
  const visor = new THREE.Mesh(new THREE.SphereGeometry(0.142, 12, 10, 0, Math.PI * 2, 0, Math.PI * 0.4), new THREE.MeshStandardMaterial({ color: 0x0b4dff, roughness: 0.1, metalness: 0.6, transparent: true, opacity: 0.85 }));
  visor.position.copy(helm.position); visor.rotation.x = Math.PI / 2; bodyG.add(visor);

  scene.add(car);
  return { car, bodyG, wheelGroups, steerPivots };
}

export { buildCar };

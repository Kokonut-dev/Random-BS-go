// Track mesh — ribbons, kerbs, barriers, gantry, scenery, and the F2 debug overlay.

import * as THREE from 'three';

function buildTrackMesh(scene, track) {
  const { pts, normals, tangents, curv, samples, roadWidth, ctrl } = track;

  // Ribbons sit on the elevation profile, not on y=0. `y` is now an offset ABOVE the
  // surface, so the asphalt, the centre line and the kerb strip all climb the hill with
  // the physics surface underneath them and cannot drift apart from it.
  const elev = track.elev || null;
  const surf = (i) => (elev ? elev[i % elev.length] : 0);

  function buildRibbon(halfW, y, mat, uvRepeat, innerW = null, splitCentre = false) {
    const pos = [], uv = [], idx = [];
    // Separate edge strips must not span underneath the asphalt. On graded bends
    // differently sized, triangulated quads are not coplanar and poke through it.
    const strips = innerW !== null ? [[halfW, innerW], [-innerW, -halfW]]
      : splitCentre ? [[halfW, 0.08], [0.08, -0.08], [-0.08, -halfW]] : [[halfW, -halfW]];
    for (const [left, right] of strips) {
      const base = pos.length / 3;
      for (let i = 0; i < samples; i++) {
        const p = pts[i], n = normals[i], hy = surf(i) + y;
        pos.push(p.x + n.x * left, hy, p.z + n.z * left, p.x + n.x * right, hy, p.z + n.z * right);
        uv.push((halfW - left) / (2 * halfW), i * uvRepeat, (halfW - right) / (2 * halfW), i * uvRepeat);
        const a = base + i * 2, b = base + ((i + 1) % samples) * 2;
        idx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx); g.computeVertexNormals();
    const m = new THREE.Mesh(g, mat); m.receiveShadow = true; scene.add(m);
    return m;
  }

  function makeAsphaltTex() {
    const cv = document.createElement('canvas'); cv.width = 512; cv.height = 512;
    const x = cv.getContext('2d');
    x.fillStyle = '#2f3336'; x.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 22000; i++) {
      const v = 180 + Math.random() * 60 | 0, a = Math.random() * 0.07;
      x.fillStyle = `rgba(${v},${v},${v},${a})`;
      x.fillRect(Math.random() * 512, Math.random() * 512, 1.2, 1.2);
    }
    x.fillStyle = 'rgba(245,245,245,.96)'; x.fillRect(8, 0, 6, 512); x.fillRect(498, 0, 6, 512);
    x.fillStyle = 'rgba(0,0,0,.10)'; x.fillRect(118, 0, 26, 512); x.fillRect(368, 0, 26, 512);
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }
  const asphalt = buildRibbon(roadWidth / 2, 0.02, new THREE.MeshStandardMaterial({ map: makeAsphaltTex(), roughness: 0.92, metalness: 0.04 }), 0.14, null, true);

  {
    const cv = document.createElement('canvas'); cv.width = 64; cv.height = 256;
    const x = cv.getContext('2d');
    x.clearRect(0, 0, 64, 256);
    x.fillStyle = 'rgba(255,255,255,.95)'; x.fillRect(28, 0, 8, 86);
    const tex = new THREE.CanvasTexture(cv);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.anisotropy = 4;
    const mat = new THREE.MeshStandardMaterial({ map: tex, transparent: true, roughness: 0.9, metalness: 0, depthWrite: false });
    mat.polygonOffset = true; mat.polygonOffsetFactor = -1;
    const centre = buildRibbon(0.08, 0.035, mat, 0.28);
    centre.name = 'track-centre-line';
  }
  const shoulders = buildRibbon(roadWidth / 2 + 1.2, 0.02, new THREE.MeshStandardMaterial({ color: 0x8a2a2a, roughness: 1 }), 0.02, roadWidth / 2);
  asphalt.name = 'track-asphalt';
  shoulders.name = 'track-shoulders';

  // Kerbs on apexes only (curvature threshold)
  {
    const red = new THREE.MeshStandardMaterial({ color: 0xc91e2b, roughness: 0.85 });
    const wht = new THREE.MeshStandardMaterial({ color: 0xf2f2f0, roughness: 0.85 });
    const kerbGeo = new THREE.BoxGeometry(1.0, 0.10, 2.2);
    const TH = 0.018;
    for (let i = 0; i < samples; i += 3) {
      if (curv[i] < TH) continue;
      const p = pts[i], n = normals[i], t = tangents[i];
      const t0 = tangents[(i - 1 + samples) % samples];
      const cross = t0.x * t.z - t0.z * t.x;
      const side = cross > 0 ? 1 : -1;
      const k = new THREE.Mesh(kerbGeo, ((i / 3) | 0) % 2 ? red : wht);
      k.position.set(p.x + n.x * side * (roadWidth / 2 + 0.45), surf(i) + 0.06, p.z + n.z * side * (roadWidth / 2 + 0.45));
      k.rotation.order = 'YXZ';
      k.rotation.y = Math.atan2(t.x, t.z);
      k.rotation.x = -Math.atan(track.grade?.[i] ?? 0);
      k.rotation.z = side * 0.12;
      k.receiveShadow = true; scene.add(k);
    }
  }

  // Armco barriers
  {
    const postGeo = new THREE.BoxGeometry(0.14, 1.05, 0.14);
    const postMat = new THREE.MeshStandardMaterial({ color: 0x9aa0a8, roughness: 0.6, metalness: 0.35 });
    const railGeo = new THREE.BoxGeometry(0.12, 0.22, 3.8);
    const railMat = new THREE.MeshStandardMaterial({ color: 0xd8dde2, roughness: 0.5, metalness: 0.25 });
    for (const side of [-1, 1]) {
      for (let i = 0; i < samples; i += 7) {
        const p = pts[i], n = normals[i], t = tangents[i];
        const bx = p.x + n.x * side * (roadWidth / 2 + 2.4), bz = p.z + n.z * side * (roadWidth / 2 + 2.4);
        const post = new THREE.Mesh(postGeo, postMat);
        post.position.set(bx, surf(i) + 0.52, bz); post.rotation.y = Math.atan2(t.x, t.z); post.castShadow = true; scene.add(post);
        if (i % 14 === 0) {
          const rail = new THREE.Mesh(railGeo, railMat);
          rail.position.set(bx, surf(i) + 0.70, bz); rail.rotation.y = Math.atan2(t.x, t.z); rail.castShadow = true; scene.add(rail);
          const rail2 = rail.clone(); rail2.position.y = surf(i) + 0.42; scene.add(rail2);
        }
      }
    }
  }

  // Braking boards (100 / 50) before the hairpin
  {
    const boardGeo = new THREE.BoxGeometry(3.2, 1.8, 0.12);
    const mk = (d, col, x, y, z, yaw) => {
      const m = new THREE.Mesh(boardGeo, new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.08 }));
      m.name = `track-braking-board-${d}`;
      m.position.set(x, y + 1.2, z); m.rotation.y = yaw; m.castShadow = true; scene.add(m);
      const cv = document.createElement('canvas'); cv.width = 256; cv.height = 128;
      const cx = cv.getContext('2d');
      cx.fillStyle = '#' + col.toString(16).padStart(6, '0'); cx.fillRect(0, 0, 256, 128);
      cx.fillStyle = '#111'; cx.font = 'bold 86px Orbitron'; cx.textAlign = 'center'; cx.fillText(String(d), 128, 94);
      const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
      const num = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 1.4), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
      num.position.set(x + Math.sin(yaw) * 0.07, y + 1.2, z + Math.cos(yaw) * 0.07); num.rotation.y = yaw; scene.add(num);
    };
    const idxA = Math.floor(samples * 0.52), idxB = Math.floor(samples * 0.545);
    const pa = pts[idxA], na = normals[idxA], ta = tangents[idxA];
    const pb = pts[idxB], nb = normals[idxB], tb = tangents[idxB];
    mk(100, 0xff2d2d, pa.x + na.x * 9, surf(idxA), pa.z + na.z * 9, Math.atan2(ta.x, ta.z));
    mk(50, 0xffcc00, pb.x + nb.x * 9, surf(idxB), pb.z + nb.z * 9, Math.atan2(tb.x, tb.z));
  }

  // Start gantry + lights + chequered line
  {
    const p = pts[0], t = tangents[0];
    const g = new THREE.Group();
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x252a30, roughness: 0.55, metalness: 0.5 });
    for (const s of [-1, 1]) {
      const pole = new THREE.Mesh(new THREE.BoxGeometry(0.46, 7.2, 0.46), poleMat);
      pole.position.set(s * (roadWidth / 2 + 1.1), 3.6, 0);
      pole.castShadow = true; g.add(pole);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(roadWidth + 2.6, 1.0, 0.62), poleMat);
    beam.position.y = 6.9; beam.castShadow = true; g.add(beam);
    const banner = new THREE.Mesh(new THREE.BoxGeometry(roadWidth + 1.8, 0.95, 0.66),
      new THREE.MeshStandardMaterial({ color: 0x00a8e8, emissive: 0x004466, emissiveIntensity: 0.6 }));
    banner.position.y = 6.9; g.add(banner);
    for (let i = 0; i < 5; i++) {
      const l = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 10),
        new THREE.MeshStandardMaterial({ color: 0xff1a1a, emissive: 0xff0000, emissiveIntensity: 1.2 }));
      l.position.set((i - 2) * 1.1, 6.1, 0.2); g.add(l);
    }
    g.position.set(p.x, surf(0), p.z); g.rotation.y = Math.atan2(t.x, t.z); scene.add(g);
    const markings = new THREE.Group();
    markings.name = 'track-start-line';
    const next = 1;
    const rise = surf(next) - surf(0);
    const forward = new THREE.Vector3(pts[next].x - p.x, rise, pts[next].z - p.z).normalize();
    const across = new THREE.Vector3(forward.z, 0, -forward.x).normalize();
    const up = new THREE.Vector3().crossVectors(forward, across).normalize();
    markings.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(across, up, forward));
    // A metre of chequers following the first segment, rather than a horizontal
    // plane buried in the uphill half of the road.
    markings.position.set(p.x, surf(0) + 0.05, p.z);
    for (let i = 0; i < 12; i++) {
      const sq = new THREE.Mesh(new THREE.PlaneGeometry(roadWidth / 12, 0.9), new THREE.MeshBasicMaterial({ color: i % 2 ? 0xffffff : 0x111111 }));
      sq.rotation.x = -Math.PI / 2;
      sq.position.set((i - 5.5) * (roadWidth / 12), 0, 0.45);
      markings.add(sq);
    }
    scene.add(markings);
  }

  // Scenery
  function distToTrack(x, z) {
    let m = 1e9;
    for (let i = 0; i < samples; i += 6) {
      const dx = pts[i].x - x, dz = pts[i].z - z, d = dx * dx + dz * dz;
      if (d < m) m = d;
    }
    return Math.sqrt(m);
  }
  {
    const trunkM = new THREE.MeshStandardMaterial({ color: 0x6b4a2b, roughness: 1 });
    const leafM = new THREE.MeshStandardMaterial({ color: 0x2e6b2e, roughness: 1 });
    const leafM2 = new THREE.MeshStandardMaterial({ color: 0x3d842f, roughness: 1 });
    for (let i = 0; i < 240; i++) {
      const x = (Math.random() - 0.5) * 900, z = (Math.random() - 0.5) * 900;
      if (distToTrack(x, z) < roadWidth / 2 + 12) continue;
      const h = 4.5 + Math.random() * 5.5;
      const tr = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.36, h * 0.38, 6), trunkM);
      tr.position.set(x, h * 0.19, z); tr.castShadow = true; scene.add(tr);
      const lf = new THREE.Mesh(new THREE.ConeGeometry(1.9 + Math.random() * 1.2, h, 7), Math.random() > 0.5 ? leafM : leafM2);
      lf.position.set(x, h * 0.38 + h * 0.32, z); lf.castShadow = true; scene.add(lf);
    }
    const mMat = new THREE.MeshStandardMaterial({ color: 0x6d7d8a, roughness: 1, flatShading: true });
    for (let i = 0; i < 12; i++) {
      const a = i / 12 * Math.PI * 2, r = 560 + Math.random() * 160;
      const m = new THREE.Mesh(new THREE.ConeGeometry(88 + Math.random() * 70, 120 + Math.random() * 80, 6), mMat);
      m.position.set(Math.cos(a) * r, 42, Math.sin(a) * r); scene.add(m);
    }
    const gs = new THREE.Group();
    const base = new THREE.Mesh(new THREE.BoxGeometry(42, 9, 12), new THREE.MeshStandardMaterial({ color: 0xd2dbe6, roughness: 0.7 }));
    base.position.y = 4.5; base.castShadow = true; gs.add(base);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(44, 1.0, 14), new THREE.MeshStandardMaterial({ color: 0xc91e2b, roughness: 0.6 }));
    roof.position.y = 10.2; gs.add(roof);
    for (let i = 0; i < 6; i++) {
      const row = new THREE.Mesh(new THREE.BoxGeometry(38, 0.45, 1.2), new THREE.MeshStandardMaterial({ color: 0x2f5f9d }));
      row.position.set(0, 1.8 + i * 1.35, 3.2 - i * 0.5); gs.add(row);
    }
    for (let i = 0; i < 120; i++) {
      const c = new THREE.Mesh(new THREE.SphereGeometry(0.22, 6, 6), new THREE.MeshStandardMaterial({ color: Math.random() > 0.5 ? 0xffffff : 0xffd000 }));
      c.position.set((Math.random() - 0.5) * 34, 2.2 + Math.random() * 6.5, (Math.random() - 0.5) * 4); gs.add(c);
    }
    const gsi = Math.floor(samples * 0.12);
    const sp = pts[gsi], sn = normals[gsi];
    gs.position.set(sp.x + sn.x * 30, surf(gsi), sp.z + sn.z * 30); gs.rotation.y = Math.atan2(-sn.x, -sn.z); scene.add(gs);

    const pit = new THREE.Group();
    const pitBase = new THREE.Mesh(new THREE.BoxGeometry(48, 7, 10), new THREE.MeshStandardMaterial({ color: 0xe8eef5, roughness: 0.7 }));
    pitBase.position.y = 3.5; pitBase.castShadow = true; pit.add(pitBase);
    const pitRoof = new THREE.Mesh(new THREE.BoxGeometry(50, 0.9, 11), new THREE.MeshStandardMaterial({ color: 0x222a33 }));
    pitRoof.position.y = 7.4; pit.add(pitRoof);
    for (let i = 0; i < 6; i++) {
      const door = new THREE.Mesh(new THREE.BoxGeometry(5.5, 4.2, 0.3), new THREE.MeshStandardMaterial({ color: 0x1a2330 }));
      door.position.set((i - 2.5) * 7, 2.1, 5.1); pit.add(door);
    }
    const p2i = Math.floor(samples * 0.02);
    const sp2 = pts[p2i], sn2 = normals[p2i];
    pit.position.set(sp2.x - sn2.x * 28, surf(p2i), sp2.z - sn2.z * 28);
    pit.rotation.y = Math.atan2(-sn2.x, -sn2.z) + Math.PI; scene.add(pit);

    const tyreM = new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.96 });
    for (let k = 0; k < 2; k++) {
      const idx = k === 0 ? Math.floor(samples * 0.58) : Math.floor(samples * 0.60);
      const p = pts[idx], n = normals[idx];
      for (const s of [-1, 1]) for (let j = 0; j < 4; j++) for (let h = 0; h < 3; h++) {
        const ty = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.62, 0.42, 14), tyreM);
        ty.position.set(p.x + n.x * s * (roadWidth / 2 + 1.7 + (j % 2 ? 0.4 : -0.4)), surf(idx) + 0.21 + h * 0.42, p.z + n.z * s * (roadWidth / 2 + 1.7));
        ty.castShadow = true; scene.add(ty);
      }
    }
  }

  // --- F2 track debugger overlay: control points, Frenet normals, curvature heatmap ---
  const debugGroup = new THREE.Group();
  debugGroup.visible = false;
  {
    const ctrlPos = ctrl.map(p => new THREE.Vector3(p.x, track.nearestFull(p.x, p.z).elevation + 1.2, p.z));
    const loopGeo = new THREE.BufferGeometry().setFromPoints([...ctrlPos, ctrlPos[0]]);
    debugGroup.add(new THREE.Line(loopGeo, new THREE.LineBasicMaterial({ color: 0xffd400 })));
    const dotGeo = new THREE.SphereGeometry(1.1, 10, 10);
    const dotMat = new THREE.MeshBasicMaterial({ color: 0xffd400 });
    for (const v of ctrlPos) { const d = new THREE.Mesh(dotGeo, dotMat); d.position.copy(v); debugGroup.add(d); }

    const nPos = [];
    for (let i = 0; i < samples; i += 15) {
      nPos.push(pts[i].x, surf(i) + 0.4, pts[i].z, pts[i].x + normals[i].x * 6, surf(i) + 0.4, pts[i].z + normals[i].z * 6);
    }
    const nGeo = new THREE.BufferGeometry();
    nGeo.setAttribute('position', new THREE.Float32BufferAttribute(nPos, 3));
    debugGroup.add(new THREE.LineSegments(nGeo, new THREE.LineBasicMaterial({ color: 0x00e5ff })));

    let cMax = 0; for (const c of curv) cMax = Math.max(cMax, c);
    const hPos = [], hCol = [];
    for (let i = 0; i < samples; i += 3) {
      hPos.push(pts[i].x, surf(i) + 0.5, pts[i].z);
      const f = cMax > 0 ? curv[i] / cMax : 0;
      hCol.push(f, 1 - f, 0.15); // green (straight) -> red (hairpin)
    }
    const hGeo = new THREE.BufferGeometry();
    hGeo.setAttribute('position', new THREE.Float32BufferAttribute(hPos, 3));
    hGeo.setAttribute('color', new THREE.Float32BufferAttribute(hCol, 3));
    const heat = new THREE.Points(hGeo, new THREE.PointsMaterial({ size: 2.6, vertexColors: true, sizeAttenuation: true }));
    debugGroup.add(heat);
  }
  scene.add(debugGroup);

  return { debugGroup };
}

export { buildTrackMesh };

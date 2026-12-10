// Shared bodywork geometry helpers for the GT3 model.
//
// The original car was ~30 axis-aligned BoxGeometry slabs, which reads as a stack of
// crates rather than a car: every panel is square, and the silhouette has no rake,
// tumblehome or plan taper. These helpers extrude a proper plan-view profile with
// bevelled edges and add the tapers/rakes a real body has.
//
// Pure geometry, no materials, no scene: buildCar() composes these.

import * as THREE from 'three';

/**
 * Extrude a closed 2D outline into a bevelled solid.
 *
 * @param pts    [{x, z}] closed outline in PLAN view (world X across, world Z along
 *               the car). Must not repeat the first point.
 * @param height extrusion height along +Y
 * @param bevel  bevel size in the same units; rounds the top and bottom edges so
 *               panels catch a highlight instead of reading as flat card.
 * @returns mesh positioned with its base at y=0, centred on the outline centroid.
 */
function extrudePlan(pts, height, bevel = 0.04) {
  const shape = new THREE.Shape();
  pts.forEach((p, i) => {
    if (i === 0) shape.moveTo(p.x, p.z); else shape.lineTo(p.x, p.z);
  });
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: height,
    bevelEnabled: bevel > 0,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 3,
  });
  // ExtrudeGeometry builds in XY with +Z as the extrusion axis. Rotate so the outline
  // lies in the XZ plane and the extrusion runs up +Y, then drop it onto the ground.
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, bevel, 0);
  geo.computeVertexNormals();
  return geo;
}

/**
 * A tapered, raked box: 8 corners displaced independently, triangulated.
 *
 * Used for the greenhouse and splitter, where a box is the right primitive but the
 * silhouette needs rake (windscreen leaning back) and taper (roof narrower than the
 * beltline) to stop looking like cardboard.
 *
 * `top` describes the upper face's four corners as [frontLeft, frontRight, rearLeft,
 * rearRight]; `bottom` the same at ground contact. Each corner is [x, y, z].
 */
function taperedBox(bottom, top) {
  const [bfl, bfr, brl, brr] = bottom;
  const [tfl, tfr, trl, trr] = top;
  const verts = [bfl, bfr, brr, brl, tfl, tfr, trr, trl];
  // Quad indices into the vertex array above.
  const quads = [
    [0, 1, 2, 3], // bottom (reversed below for outward winding)
    [4, 5, 6, 7], // top
    [0, 1, 5, 4], // front
    [1, 2, 6, 5], // right
    [2, 3, 7, 6], // rear
    [3, 0, 4, 7], // left
  ];
  const pos = [];
  const push = (v) => pos.push(v[0], v[1], v[2]);
  for (const q of quads) {
    const [a, b, c, d] = q;
    // Two triangles per quad. The bottom face is wound inward on purpose, so flip it.
    if (q === quads[0]) { push(verts[a]); push(verts[c]); push(verts[b]); push(verts[a]); push(verts[d]); push(verts[c]); }
    else { push(verts[a]); push(verts[b]); push(verts[c]); push(verts[a]); push(verts[c]); push(verts[d]); }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  return geo;
}


/**
 * Build a closed cross-section loop for one body station.
 *
 * The loop runs counter-clockwise viewed from +Z: bottom-centre, up the right-hand
 * side through the shoulder, over the top-centre, then mirrored down the left side.
 * `tumble` pulls the top edge inward relative to the shoulder, which is what gives a
 * car its tumblehome instead of vertical slab sides.
 */
function sectionLoop(s) {
  const { w, wTop = w, yTop, yBelt, yFloor, wFloor = w * 0.86 } = s;
  const half = [
    [wTop, yTop],                                        // top shoulder
    [w, yBelt],                                          // widest point
    [w * 0.985, yBelt - (yBelt - yFloor) * 0.34],        // door upper
    [w * 0.93, yFloor + (yBelt - yFloor) * 0.16],        // rocker
    [wFloor, yFloor],                                    // floor edge
    [0, yFloor],                                         // floor centre
  ];
  const loop = [];
  // right side, bottom -> top
  for (let i = half.length - 1; i >= 0; i--) loop.push({ x: half[i][0], y: half[i][1] });
  // top centre then left side, top -> bottom (skip the duplicated centres)
  loop.push({ x: 0, y: yTop });
  for (let i = 0; i < half.length; i++) loop.push({ x: -half[i][0], y: half[i][1] });
  return loop;
}

/**
 * Loft a body shell through a list of stations.
 *
 * Each station is { z, w, yTop, yBelt, yFloor, wTop?, wFloor? } and describes the
 * cross-section of the car at that z. Triangles are stitched between consecutive
 * stations and the ends are capped with a fan, giving a single watertight shell with
 * real rake, taper and tumblehome.
 *
 * This is the difference between a car and a stack of crates: the silhouette is a
 * continuous curve in both plan and profile, so it catches highlights the way sheet
 * metal does.
 */
function loftBody(stations, { capFront = true, capRear = true } = {}) {
  const loops = stations.map(s => ({ z: s.z, pts: sectionLoop(s) }));
  const n = loops[0].pts.length;
  const pos = [];
  const idx = [];
  const push = (p, z) => { pos.push(p.x, p.y, z); return pos.length / 3 - 1; };

  const base = [];
  for (const loop of loops) {
    const row = [];
    for (const p of loop.pts) row.push(push(p, loop.z));
    base.push(row);
  }

  // Side wall: stitch consecutive stations.
  for (let i = 0; i < loops.length - 1; i++) {
    for (let j = 0; j < n; j++) {
      const j2 = (j + 1) % n;
      const a = base[i][j], b = base[i][j2], c = base[i + 1][j2], d = base[i + 1][j];
      // Wound so the outward face is front-facing with a CCW loop and +Z stations.
      idx.push(a, b, c, a, c, d);
    }
  }

  // Caps: fan to the centroid of the end loop.
  const cap = (row, flip) => {
    const cx = row.reduce((acc, vi) => acc + pos[vi * 3], 0) / n;
    const cy = row.reduce((acc, vi) => acc + pos[vi * 3 + 1], 0) / n;
    const cz = pos[row[0] * 3 + 2];
    const c = push({ x: cx, y: cy }, cz);
    for (let j = 0; j < n; j++) {
      const j2 = (j + 1) % n;
      if (flip) idx.push(c, row[j2], row[j]);
      else idx.push(c, row[j], row[j2]);
    }
  };
  if (capFront) cap(base[0], false);
  if (capRear) cap(base[base.length - 1], true);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

export { extrudePlan, taperedBox, loftBody };

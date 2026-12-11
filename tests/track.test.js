import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTrack, groundHeightFor, validateTrack } from '../src/track/spline.js';

const trackCfg = JSON.parse(readFileSync(new URL('../src/config/track.json', import.meta.url)));
const track = buildTrack(trackCfg);
const validation = validateTrack(track, track.roadWidth);

test('track validation passes (no self-intersection, no ROAD_W overlap)', () => {
  assert.deepEqual(validation.errors, []);
  assert.equal(validation.ok, true);
});

test('track is a full-scale circuit, not a debug loop', () => {
  // The M0 debug layout was an 880 m club loop. Real circuits are kilometres long; this is
  // Laguna Seca at its published 3.602 km, and the tolerance is tight because the length is
  // the one figure everybody agrees on.
  assert.ok(Math.abs(validation.length - 3602) < 10,
    `length ${validation.length.toFixed(0)}m should be 3602 m (Laguna Seca)`);
});

test('track runs counter-clockwise, like the real circuit', () => {
  // Getting this backwards is easy and silent: the car drives fine, but it is not Laguna
  // Seca, every corner name is on the wrong side and the elevation profile runs the wrong
  // way. Laguna Seca runs counter-clockwise, so the heading must increase (turn left) more
  // often than it decreases.
  let left = 0, right = 0;
  for (let i = 0; i < track.samples; i++) {
    const a = Math.atan2(-track.tangents[i].x, -track.tangents[i].z);
    const b = Math.atan2(-track.tangents[(i + 1) % track.samples].x, -track.tangents[(i + 1) % track.samples].z);
    let d = b - a;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    if (d > 0) left++; else if (d < 0) right++;
  }
  assert.ok(left > right * 1.5,
    `lap must run counter-clockwise (turning left ${left} steps vs right ${right})`);
});

test('track is not a circle: radii vary, curvature has a hairpin', () => {
  assert.ok(validation.radiiCv > 0.04, `radii CV ${(validation.radiiCv * 100).toFixed(1)}%`);
  assert.ok(validation.curvMax > validation.curvMedian * 3, `curv max/median ${(validation.curvMax / validation.curvMedian).toFixed(1)}`);
});

test('nearest: start point resolves to idx 0, lateral offset gives signed side', () => {
  const p0 = track.pts[0];
  const at = track.nearest(p0.x, p0.z, 0);
  assert.equal(at.idx, 0);
  assert.ok(at.dist < 1);
  const n = track.normals[0];
  const off = track.nearest(p0.x + n.x * 3, p0.z + n.z * 3, 0);
  assert.ok(off.side > 2.5 && off.side < 3.5, `side ${off.side.toFixed(1)}`);
});

test('elevation: the circuit climbs 55 m and the Corkscrew drops blind', () => {
  // Laguna Seca's elevation is not decoration -- the Corkscrew is the whole reason the
  // circuit is famous. The profile is authored as reference points and eased, so these
  // figures are what the model actually produces, not what the file asks for.
  assert.ok(track.elev, 'track must expose an elevation profile');
  const range = track.elevMax - track.elevMin;
  assert.ok(Math.abs(range - 55) < 3, `total elevation change ${range.toFixed(1)} m should be ~55 m`);

  // The crest is at Turn 8 and the plunge follows it: find the steepest descent and check
  // it is both steep and in the right part of the lap.
  let steepest = 0, at = 0;
  for (let i = 0; i < track.samples; i++) {
    const f = i / track.samples;
    const g = track.grade[i];
    if (f > 0.72 && f < 0.86 && -g > steepest) { steepest = -g; at = f; }
  }
  assert.ok(steepest > 0.08 && steepest < 0.22,
    `Corkscrew descent should be 8-22%, got ${(steepest * 100).toFixed(1)}%`);
  // And the drop from the crest into Rainey Curve should be a real plunge, not a slope.
  const crest = Math.round(0.76 * track.samples);
  const bottom = Math.round(0.84 * track.samples);
  const drop = track.elev[crest] - track.elev[bottom];
  assert.ok(drop > 12 && drop < 26, `Corkscrew drop ${drop.toFixed(1)} m should be ~18 m`);
});

test('ground: the ground plane sits below the lowest point of the track', () => {
  // The road must never pass under the ground. The circuit drops 13 m below the
  // start/finish line at the Andretti hairpin, so a ground plane fixed near y = 0 (the
  // original bug: -0.06) swallowed the infield and the car drove under the scenery for a
  // third of the lap. This ties the plane to the track's own elevation profile instead.
  assert.ok(track.elevMin < -5,
    `this test is meaningless unless the circuit really does drop, elevMin ${track.elevMin}`);

  const groundY = groundHeightFor(track);

  // Below every sample of tarmac on the whole lap...
  const lowest = track.pts.reduce((m, p) => Math.min(m, p.y ?? p.elev ?? 0), 0);
  const min = Math.min(lowest, track.elevMin);
  assert.ok(groundY < min,
    `ground ${groundY.toFixed(2)} m must sit below the lowest tarmac ${min.toFixed(2)} m`);

  // ...and not so far below that the car appears to float over a chasm.
  assert.ok(min - groundY < 5,
    `ground should be just under the road, gap ${(min - groundY).toFixed(2)} m`);

  // The helper must be robust to a missing profile rather than emitting NaN, which would
  // silently put the plane at an undefined height in the renderer.
  assert.ok(Number.isFinite(groundHeightFor({})), 'must handle a track with no elevation data');
});

// Exercise the real renderer geometry, not just the elevation helper. A lowered
// ground plane alone cannot catch one road layer cutting through another.
async function renderedTrack(t) {
  const THREE = await import('three');
  const { buildTrackMesh } = await import('../src/track/mesh.js');
  const previous = globalThis.document;
  globalThis.document = { createElement: () => ({
    width: 0, height: 0,
    getContext: () => ({ fillRect() {}, clearRect() {}, fillText() {} }),
  }) };
  try {
    const scene = new THREE.Scene();
    buildTrackMesh(scene, t);
    scene.updateMatrixWorld(true);
    return { scene, THREE };
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

test('mesh: shoulders share the road edge without spanning beneath the asphalt', async () => {
  const { scene, THREE } = await renderedTrack(track);
  const asphalt = scene.getObjectByName('track-asphalt');
  const shoulders = scene.getObjectByName('track-shoulders');
  const road = asphalt.geometry.getAttribute('position');
  const edge = shoulders.geometry.getAttribute('position');
  const centre = scene.getObjectByName('track-centre-line').geometry.getAttribute('position');
  // The narrow painted ribbon must share the asphalt's centre tessellation;
  // two different diagonals on a warped uphill quad can otherwise cross.
  for (let i = 0; i < centre.count; i++) {
    assert.equal(centre.getX(i), road.getX(track.samples * 2 + i));
    assert.equal(centre.getZ(i), road.getZ(track.samples * 2 + i));
    assert.ok(centre.getY(i) > road.getY(track.samples * 2 + i));
  }
  for (let i = 0; i < track.samples; i++) {
    for (const [ri, si] of [[i * 2, i * 2 + 1], [track.samples * 4 + i * 2 + 1, track.samples * 2 + i * 2]]) {
      assert.equal(edge.getX(si), road.getX(ri));
      assert.equal(edge.getY(si), road.getY(ri));
      assert.equal(edge.getZ(si), road.getZ(ri));
    }
    const p = track.pts[i];
    const ray = new THREE.Raycaster(new THREE.Vector3(p.x, track.elevMax + 10, p.z), new THREE.Vector3(0, -1, 0));
    assert.equal(ray.intersectObject(shoulders).length, 0, `no hidden shoulder under road at ${i}`);
    assert.ok(ray.intersectObject(asphalt).length > 0, `asphalt visible from above at ${i}`);
  }
});

test('mesh: start markings follow an uphill surface instead of cutting into it', async () => {
  const uphill = buildTrack({ ...trackCfg, elevation: [[0, 0], [0.04, 20], [0.5, -10], [1, 0]] });
  const { scene, THREE } = await renderedTrack(uphill);
  const markings = scene.getObjectByName('track-start-line');
  const a = new THREE.Vector3(0, 0, 0).applyMatrix4(markings.matrixWorld);
  const b = new THREE.Vector3(0, 0, 0.9).applyMatrix4(markings.matrixWorld);
  const segmentGrade = (uphill.elev[1] - uphill.elev[0]) / Math.hypot(uphill.pts[1].x - uphill.pts[0].x, uphill.pts[1].z - uphill.pts[0].z);
  assert.ok(segmentGrade > 0);
  assert.ok(Math.abs((b.y - a.y) / Math.hypot(b.x - a.x, b.z - a.z) - segmentGrade) < 1e-9);
  assert.equal(markings.children.length, 12);
});


test('mesh: braking boards are anchored to the local track elevation', async () => {
  const { scene } = await renderedTrack(track);
  for (const [distance, fraction] of [[100, 0.52], [50, 0.545]]) {
    const board = scene.getObjectByName(`track-braking-board-${distance}`);
    assert.equal(board.position.y, track.elev[Math.floor(track.samples * fraction)] + 1.2);
  }
});

test('scene: both rendered ground layers stay below every asphalt vertex', async () => {
  const { createScene } = await import('../src/rendering/scene.js');
  const saved = Object.fromEntries(['devicePixelRatio', 'innerWidth', 'innerHeight', 'document'].map(k => [k, globalThis[k]]));
  Object.assign(globalThis, { devicePixelRatio: 1, innerWidth: 1280, innerHeight: 720, document: { createElement: () => ({}) } });
  try {
    const { scene } = createScene(groundHeightFor(track), {});
    const { scene: trackScene } = await renderedTrack(track);
    const asphalt = trackScene.getObjectByName('track-asphalt').geometry.getAttribute('position');
    for (const name of ['ground-base', 'ground-overlay']) {
      const ground = scene.getObjectByName(name);
      for (let i = 0; i < asphalt.count; i++) assert.ok(ground.position.y < asphalt.getY(i));
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
    }
  }
});

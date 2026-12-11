import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTrack, validateTrack } from '../src/track/spline.js';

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

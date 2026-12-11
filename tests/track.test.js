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

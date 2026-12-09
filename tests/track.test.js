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

test('track length is a lap-able club circuit (800-1100 m in M0)', () => {
  assert.ok(validation.length > 800 && validation.length < 1100, `length ${validation.length.toFixed(0)}m`);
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

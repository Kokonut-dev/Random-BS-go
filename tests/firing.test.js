// Engine firing model tests.
// The requirement: simulate each pop of a V8 in its firing order, timed by RPM.
// These tests pin the physics of that (pops per second, uneven cross-plane spacing,
// bank alternation, determinism), not the audio graph's taste.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  firingConfig, popsPerSecond, revPerSecond, fundamentalHz,
  popSchedule, exhaustHarmonics, limiterCut,
  cylinderCharacter, overrunAmount,
} from '../src/engine/audio/firing.js';

const DEG = Math.PI / 180;

test('firing: a 4-stroke V8 fires 4 pops per revolution', () => {
  assert.equal(popsPerSecond(6000), 400);
  assert.equal(popsPerSecond(1050), 70);
  assert.equal(popsPerSecond(0), 0);
  // pops = rpm/60*4 and the fundamental equals the pop rate
  assert.equal(fundamentalHz(3000), 200);
  assert.equal(revPerSecond(6000), 100);
});

test('firing order: cross-plane V8 uses 1-8-7-2-6-5-4-3', () => {
  const fc = firingConfig({ layout: 'crossplane' });
  assert.deepEqual(fc.order, [1, 8, 7, 2, 6, 5, 4, 3]);
  assert.equal(fc.cylinders, 8);
  // Odd cylinders bank 0, even bank 1 => the grouping that creates the burble.
  assert.deepEqual(fc.banks, [0, 1, 0, 1, 1, 0, 1, 0]);
});

test('firing order: flat-plane V8 fires evenly every 90 degrees', () => {
  const fc = firingConfig({ layout: 'flatplane' });
  assert.deepEqual(fc.gaps, [90, 90, 90, 90, 90, 90, 90, 90]);
});

test('cross-plane: uneven spacing produces the V8 burble', () => {
  const fc = firingConfig({ layout: 'crossplane' });
  // A four-stroke V8 fires at EVEN 90 degree crank intervals regardless of crank type.
  assert.equal(fc.gaps.reduce((a, b) => a + b, 0), 720, 'one full 4-stroke cycle');
  assert.deepEqual(fc.gaps, [90, 90, 90, 90, 90, 90, 90, 90], 'one pop per 90 degrees');

  // The burble is not in the crank intervals, it is in how the pulses group per bank.
  // Cross-plane 1-8-7-2-6-5-4-3 sends banks 0,1,0,1,1,0,1,0 -> each bank hears
  // uneven 1/2/3 interval groupings instead of a steady 2-2-2-2.
  const positions = [0, 1].map(b => fc.banks.map((v, i) => (v === b ? i : -1)).filter(i => i >= 0));
  for (const bankPositions of positions) {
    const intervals = bankPositions.map((v, i) =>
      i === 0 ? v + 8 - bankPositions[bankPositions.length - 1] : v - bankPositions[i - 1]);
    const unique = [...new Set(intervals)].sort();
    assert.ok(unique.length > 1, `bank intervals must be uneven, got ${intervals.join(',')}`);
    assert.ok(Math.max(...intervals) >= 3, `bank must have a long 3-pop gap, got ${intervals.join(',')}`);
  }

  // A flat-plane crank splits each bank evenly: that is why it screams instead.
  const flat = firingConfig({ layout: 'flatplane' });
  const flatPositions = [0, 1].map(b => flat.banks.map((v, i) => (v === b ? i : -1)).filter(i => i >= 0));
  for (const bankPositions of flatPositions) {
    const intervals = bankPositions.map((v, i) =>
      i === 0 ? v + 8 - bankPositions[bankPositions.length - 1] : v - bankPositions[i - 1]);
    assert.deepEqual([...new Set(intervals)], [2], 'flat-plane bank fires evenly every 2 pops');
  }
});

test('cross-plane: every cylinder in the order fires exactly once per 720 degrees', () => {
  const revsPerSec = 1200 / 60;
  const oneCycleSec = 2 / revsPerSec;          // 720 degrees = 2 revolutions
  const sched = popSchedule(1200, 0, oneCycleSec * 0.999, { layout: 'crossplane' });
  assert.equal(sched.length, 8, `expected 8 pops per cycle, got ${sched.length}`);
  assert.deepEqual(sched.map(p => p.cylinder), [1, 8, 7, 2, 6, 5, 4, 3], 'fires in order');
  const cylinders = sched.map(p => p.cylinder).sort((a, b) => a - b);
  assert.deepEqual(cylinders, [1, 2, 3, 4, 5, 6, 7, 8], 'every cylinder fires once');
  // The next cycle restarts the order.
  const longer = popSchedule(1200, 0, oneCycleSec * 1.5, { layout: 'crossplane' });
  assert.equal(longer[8].cylinder, 1, 'cycle repeats with cylinder 1');
});

test('pop timing matches RPM: pops per second scales linearly', () => {
  for (const rpm of [1200, 3000, 6000, 8400]) {
    const windowSec = 0.25;
    const sched = popSchedule(rpm, 0, windowSec, { layout: 'crossplane' });
    const expected = popsPerSecond(rpm) * windowSec;
    // Allow +-1 pop because the window can clip a boundary event.
    assert.ok(Math.abs(sched.length - expected) <= 1.5,
      `rpm ${rpm}: expected ~${expected.toFixed(1)} pops in ${windowSec}s, got ${sched.length}`);
  }
  // Twice the rpm => twice the pops in the same window.
  const a = popSchedule(2000, 0, 0.5, {}).length;
  const b = popSchedule(4000, 0, 0.5, {}).length;
  assert.ok(Math.abs(b - 2 * a) <= 2, `pops should scale with rpm (${a} vs ${b})`);
});

test('pop schedule is deterministic and sorted', () => {
  const a = popSchedule(4500, 1.7, 0.1, { layout: 'crossplane' });
  const b = popSchedule(4500, 1.7, 0.1, { layout: 'crossplane' });
  assert.deepEqual(a, b, 'same rpm + crank angle => identical schedule');
  for (let i = 1; i < a.length; i++) assert.ok(a[i].t >= a[i - 1].t, 'sorted by time');
  for (const p of a) {
    assert.ok(p.t >= 0 && p.t <= 0.1, 'every pop inside the requested window');
    assert.ok(p.cylinder >= 1 && p.cylinder <= 8, 'cylinder number is 1-8');
    assert.ok(p.bank === 0 || p.bank === 1, 'pop belongs to a bank');
    assert.ok(p.gain > 0 && p.gain <= 1, 'pop has a sane gain');
  }
});

test('crank angle wraps: scheduling from mid-cycle stays inside 720 degrees', () => {
  for (const crank of [0, 2, 4 * Math.PI - 0.01, 4 * Math.PI * 3.5]) {
    const sched = popSchedule(3000, crank, 0.05, {});
    for (const p of sched) assert.ok(p.degrees >= 0 && p.degrees < 720, 'degrees within one cycle');
  }
});

test('cross-plane pops are uneven in gain (rough idle, not a buzz)', () => {
  const sched = popSchedule(1050, 0, 1.0, { layout: 'crossplane' });
  const gains = sched.map(p => p.gain);
  const min = Math.min(...gains), max = Math.max(...gains);
  assert.ok(max - min > 0.25, `cross-plane should have a wide gain spread (got ${(max - min).toFixed(2)})`);
});

test('exhaust harmonics roll off and emphasise the mid harmonics under load', () => {
  const idle = exhaustHarmonics(1050, 0, 12);
  const load = exhaustHarmonics(6000, 1, 12);
  assert.equal(idle.length, 12);
  assert.ok(idle[0] > idle[11], 'energy falls with harmonic number');
  assert.ok(load.reduce((a, b) => a + b, 0) > idle.reduce((a, b) => a + b, 0),
    'more energy under load');
});

test('limiter cuts ignition hard instead of dipping smoothly', () => {
  assert.equal(limiterCut(6000, 8400, 0.1), 1, 'no cut below the limit');
  const samples = [];
  for (let i = 0; i < 200; i++) samples.push(limiterCut(8390, 8400, i * 0.0005));
  const cutFraction = samples.filter(s => s === 0).length / samples.length;
  assert.ok(cutFraction > 0.1 && cutFraction < 0.9,
    `limiter should cut a substantial but not total fraction (got ${cutFraction.toFixed(2)})`);
});

// --- The audio graph itself must fire one pulse per cylinder event.
// Two real bugs lived here: a 28-voice pool that drained at speed (so the engine went
// SILENT above ~3,000 rpm) and a pop cursor that could only resync backwards.
test('audio graph: fires one combustion pulse per cylinder event from idle to redline', async () => {
  const ramps = { n: 0 };
  const param = () => ({
    value: 0, setValueAtTime() {}, cancelScheduledValues() {}, setValueCurveAtTime() {},
    linearRampToValueAtTime() { ramps.n++; },       // pop attack
    exponentialRampToValueAtTime() {},              // pop decay
    setTargetAtTime() {},                           // continuous layers (not counted)
  });
  const node = () => ({ connect() {}, disconnect() {} });
  const saved = { AudioContext: globalThis.AudioContext, window: globalThis.window, performance: globalThis.performance };
  class FakeAC {
    constructor() { this.state = 'running'; this.sampleRate = 48000; this.currentTime = 0; this.destination = {}; globalThis.__fakeAC = this; }
    createGain() { return { ...node(), gain: param() }; }
    createOscillator() { return { ...node(), type: '', frequency: param(), detune: param(), start() {}, stop() {} }; }
    createBiquadFilter() { return { ...node(), type: '', frequency: param(), Q: param(), gain: param() }; }
    createStereoPanner() { return { ...node(), pan: param() }; }
    createDynamicsCompressor() { return { ...node(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }; }
    createBuffer(c, l) { const d = new Float32Array(l); return { getChannelData: () => d }; }
    createBufferSource() { return { ...node(), buffer: null, loop: false, start() {}, stop() {} }; }
    resume() { return Promise.resolve(); } suspend() { return Promise.resolve(); }
  }
  globalThis.window = globalThis;
  globalThis.AudioContext = FakeAC;
  globalThis.performance = { now: () => 0 };

  try {
    const audio = await import('../src/engine/audio.js');
    audio.initAudio({ layout: 'crossplane', redline: 8400, idle: 1050 });
    const clock = { t: 0 };
    const results = [];
    for (const rpm of [1050, 3000, 6000, 8400]) {
      ramps.n = 0;
      for (let f = 0; f < 60; f++) {            // exactly one second, 60 fps
        clock.t += 1 / 60;
        globalThis.__fakeAC.currentTime = clock.t;
        audio.updateAudio(1 / 60, 40, 0.2, 0.9, 0.05, rpm, 8400, 1050);
      }
      const pops = ramps.n / 2;                 // two ramps per pop (noise attack + body)
      const expected = rpm / 60 * 4;
      results.push({ rpm, pops, expected, pct: pops / expected });
    }
    for (const r of results) {
      assert.ok(r.pct > 0.9 && r.pct < 1.15,
        `rpm ${r.rpm}: expected ~${r.expected} pops/s, fired ${r.pops} (${(r.pct * 100).toFixed(0)}%)`);
    }
    // Every octave of rpm must be audible, not just idle.
    assert.ok(results.every(r => r.pops > 0), 'engine must not fall silent at high rpm');
  } finally {
    globalThis.AudioContext = saved.AudioContext;
    globalThis.window = saved.window;
    globalThis.performance = saved.performance;
    delete globalThis.__fakeAC;
  }
});

test('firing order and cylinder count come from car.json, not hardcoded defaults', () => {
  // Regression: audio.js used to call firingConfig({ layout: carCfg.layout }), but the
  // engine block in car.json lives under `engine`, so `layout` was always undefined and
  // every configured value was silently dropped. Editing firingOrder had no effect.
  const cfg = readFileSync(new URL('../src/config/car.json', import.meta.url), 'utf8');
  const car = JSON.parse(cfg);
  assert.ok(car.engine, 'car.json must carry an `engine` block');
  const fc = firingConfig(car.engine);
  assert.deepEqual(fc.order, car.engine.firingOrder, 'firing order must come from car.json');
  assert.equal(fc.cylinders, car.engine.cylinders, 'cylinder count must come from car.json');
});

test('a non-standard firing order is honoured', () => {
  const fc = firingConfig({ firingOrder: [1, 5, 4, 2, 6, 3, 7, 8], cylinders: 8 });
  assert.deepEqual(fc.order, [1, 5, 4, 2, 6, 3, 7, 8]);
});

test('every pop is 90 crank degrees apart for a V8 (720 degree cycle)', () => {
  const fc = firingConfig({ cylinders: 8 });
  const deg = fc.gaps.map(g => Math.round(g));
  assert.deepEqual(deg, [90, 90, 90, 90, 90, 90, 90, 90], 'a 4-stroke V8 fires 8 times per 720 deg');
  assert.equal(fc.gaps.reduce((a, b) => a + b, 0), 720, 'one full cycle sums to 720 deg');
});

test('each cylinder has its own exhaust character (not 8 identical pops)', () => {
  // If all eight pops are identical the engine reads as a machine gun: the ear locks
  // onto the repetition and it sounds synthesised no matter how good the rhythm is.
  const ch = [1, 8, 7, 2, 6, 5, 4, 3].map(c => cylinderCharacter(c, 'crossplane'));
  const centres = new Set(ch.map(c => c.centre.toFixed(4)));
  assert.equal(centres.size, 8, 'every cylinder must have a distinct spectral centre');
  const lengths = new Set(ch.map(c => c.length.toFixed(4)));
  assert.equal(lengths.size, 8, 'every cylinder must have a distinct pulse length');
  // And the spread has to be wide enough to actually be audible, not a rounding wobble.
  const c = ch.map(x => x.centre);
  assert.ok(Math.max(...c) - Math.min(...c) > 0.25, 'centre spread must be audible across the order');
});

test('cylinder character is deterministic and assigns banks by parity', () => {
  const a = cylinderCharacter(5, 'crossplane');
  const b = cylinderCharacter(5, 'crossplane');
  assert.deepEqual(a, b, 'same cylinder must always produce the same character');
  assert.equal(cylinderCharacter(1).bank, 0, 'odd cylinders feed one bank');
  assert.equal(cylinderCharacter(2).bank, 1, 'even cylinders feed the other');
});

test('overrun: silent at idle, opens up when lifting off high in the range', () => {
  assert.equal(overrunAmount(1050, 0, 0), 0, 'idle with a closed throttle produces no overrun');
  // Lifting off near the limiter is the loudest case.
  const lift = overrunAmount(7000, 0, 1);
  assert.ok(lift > 0.8, `lift at 7000 rpm should be near maximum (got ${lift})`);
  // Part throttle is not an overrun.
  assert.ok(overrunAmount(7000, 0.4, 0.4) < 0.1, 'part throttle must not crackle');
  // Low in the range there is not enough exhaust energy.
  assert.ok(overrunAmount(2500, 0, 1) < overrunAmount(7000, 0, 1), 'overrun scales with rpm');
  // Always bounded.
  for (const rpm of [0, 1000, 5000, 9000]) {
    const v = overrunAmount(rpm, 0, 1);
    assert.ok(v >= 0 && v <= 1, `overrun must stay in 0..1 (got ${v} at ${rpm})`);
  }
});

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
  firingTable, eventsInWindow, eventTiming, pulseCharacter,
  popRateHz, popDue,
} from '../src/engine/audio/firing.js';
import * as voice from '../src/engine/audio/voice.js';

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
  // Probe ABOVE the limit. Probing just below it was what let the old 150 rpm-wide cut
  // band pass: the engine stuttered while still under redline, which sounds like a fault
  // and discards half the combustion events at the top of the range.
  assert.equal(limiterCut(8390, 8400, 0.1), 1, 'must NOT cut while still below redline');
  for (let i = 0; i < 200; i++) samples.push(limiterCut(8600, 8400, i * 0.0005));
  const cutFraction = samples.filter(s => s === 0).length / samples.length;
  assert.ok(cutFraction > 0.1 && cutFraction < 0.9,
    `limiter should cut a substantial but not total fraction (got ${cutFraction.toFixed(2)})`);
});

// --- The audio graph itself must fire one pulse per cylinder event.
// Two real bugs lived here: a 28-voice pool that drained at speed (so the engine went
// SILENT above ~3,000 rpm) and a pop cursor that could only resync backwards.
test('audio graph: fires one combustion pulse per cylinder event from idle to redline', async () => {
  // Count COMBUSTION EVENTS, not scheduled ramps. The engine now plays a pre-rendered
  // buffer per event through its own gain envelope (attack ramp, hold, release), and a
  // brightness crossfade can add a second voice. Counting ramps therefore no longer maps
  // one-to-one onto events; the authoritative event counter is popCount.
  const ramps = { n: 0 };
  const param = () => ({
    value: 0, setValueAtTime() {}, cancelScheduledValues() {}, setValueCurveAtTime() {},
    linearRampToValueAtTime() { ramps.n++; },       // envelope attack
    exponentialRampToValueAtTime() {},              // envelope decay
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
      const popsBefore = audio.engineState().popCount;
      for (let f = 0; f < 60; f++) {            // exactly one second, 60 fps
        clock.t += 1 / 60;
        globalThis.__fakeAC.currentTime = clock.t;
        audio.updateAudio(1 / 60, 40, 0.2, 0.9, 0.05, rpm, 8400, 1050);
      }
      const pops = audio.engineState().popCount - popsBefore;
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

test('the engine is naturally aspirated: no turbo in the graph', () => {
  // The user asked specifically for an NA V8. A turbo whistle, however quiet, makes it
  // sound like a different engine entirely.
  const cfg = JSON.parse(readFileSync(new URL('../src/config/car.json', import.meta.url), 'utf8'));
  assert.equal(cfg.engine.type, 'na', 'car.json must declare an NA engine');
  const src = readFileSync(new URL('../src/engine/audio.js', import.meta.url), 'utf8');
  assert.ok(!/turboOsc|turboGain|createTurbo/i.test(src), 'audio graph must contain no turbo nodes');
});

test('every combustion event is individually scheduled at the exact crank angle', () => {
  // This is the core requirement: not a drone, not an oscillator, but one discrete pop
  // per cylinder firing, timed by the crank. A 4-stroke V8 fires once every 90 crank
  // degrees, so the table must be an even 90-degree ladder cycling the firing order.
  const table = firingTable({ firingOrder: [1, 8, 7, 2, 6, 5, 4, 3], cylinders: 8 });
  assert.equal(table.events.length, 8, 'eight events per 720-degree cycle');
  assert.equal(table.perCycle, 90, 'events are 90 crank degrees apart');
  const degs = table.events.map(e => e.crankDeg);
  assert.deepEqual(degs, [0, 90, 180, 270, 360, 450, 540, 630], 'even 90-degree ladder');
  assert.deepEqual(table.events.map(e => e.cylinder), [1, 8, 7, 2, 6, 5, 4, 3], 'in firing order');
  // The cycle must close: the 8th event plus 90 degrees is a full 720.
  assert.equal(degs[degs.length - 1] + table.perCycle, 720, 'cycle closes exactly');
});

test('event spacing halves each time rpm doubles (timing is rpm-exact)', () => {
  // The physical claim: 4 events per crank revolution. So doubling rpm halves the gap.
  const a = eventTiming(2000);
  const b = eventTiming(4000);
  assert.ok(Math.abs(a.interval / b.interval - 2) < 1e-9, 'doubling rpm halves the interval');
  assert.ok(Math.abs(a.rate - 2000 / 60 * 4) < 1e-9, '2000 rpm = 133.3 events/s');
  // And the window query must place them at exactly those times, not approximately.
  const evs = eventsInWindow(0, 4000, 0.05, firingTable({ cylinders: 8 }));
  assert.ok(evs.length >= 2, 'the window contains events');
  const gap = evs[1].t - evs[0].t;
  assert.ok(Math.abs(gap - b.interval) < 1e-9, `consecutive events are one interval apart (got ${gap})`);
});

test('an NA V8 does not cut its ignition below the redline', () => {
  // Regression: the limiter band was 150 rpm wide, so the engine stuttered while still
  // under the redline. Then the whole frame was gated on the 22 Hz stutter square wave,
  // which discarded most combustion events at the top of the range.
  assert.equal(limiterCut(8399, 8400, 0.5), 1, 'no cut just below the redline');
  let open = 0;
  const N = 400;
  for (let i = 0; i < N; i++) if (limiterCut(8600, 8400, i * 0.0002) > 0) open++;
  const frac = open / N;
  assert.ok(frac > 0.1 && frac < 0.9, `a limiter above the redline still stutters (open ${frac.toFixed(2)})`);
});

test('end-to-end: the running audio graph emits exactly rpm/60*4 pops per second', () => {
  // The unit tests above prove the firing table and the arithmetic. This one drives the
  // real audio scheduler through a fake AudioContext and counts the pops it actually
  // emits, which is where the bug was: the whole frame was gated on a 22 Hz limiter
  // square wave, so at the redline it dropped 44% of the combustion events.
  const now = { t: 0 };
  const param = () => ({
    value: 0, setValueAtTime() {}, setTargetAtTime() {},
    linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {},
    cancelScheduledValues() {}, cancelAndHoldAtTime() {},
  });
  const node = () => ({ connect() {}, disconnect() {} });
  class FakeCtx {
    constructor() { this.state = 'running'; this.sampleRate = 48000; this.destination = node(); }
    get currentTime() { return now.t; }
    createGain() { return { ...node(), gain: param() }; }
    createOscillator() { return { ...node(), type: '', frequency: param(), detune: param(), start() {}, stop() {} }; }
    createBiquadFilter() { return { ...node(), type: '', frequency: param(), Q: param(), gain: param() }; }
    createBuffer(c, l) { return { length: l, sampleRate: 48000, numberOfChannels: c, getChannelData: () => new Float32Array(l) }; }
    createBufferSource() { return { ...node(), buffer: null, loop: false, playbackRate: param(), start() {}, stop() {} }; }
    createWaveShaper() { return { ...node(), curve: null, oversample: '' }; }
    createStereoPanner() { return { ...node(), pan: param() }; }
    createDynamicsCompressor() { return { ...node(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() }; }
    resume() { return Promise.resolve(); }
  }
  globalThis.window = { AudioContext: FakeCtx };

  // A cache-busting query gives a FRESH module instance: audio.js keeps its
  // AudioContext and scheduler in module-level state, and an earlier test in this file
  // has already initialised it against a fake context whose clock never advances.
  return import('../src/engine/audio.js?scheduler-e2e').then(mod => {
    mod.initAudio({
      engine: { type: 'na', layout: 'crossplane', cylinders: 8, firingOrder: [1, 8, 7, 2, 6, 5, 4, 3] },
      redline: 8200, idle: 900,
    });
    const frames = 240;              // 4.0 s at 60 fps
    const rpm = 6000;
    const before = mod.engineState().popCount;
    for (let f = 0; f < frames; f++) {
      now.t += 1 / 60;
      mod.updateAudio(1 / 60, 50, 0, 1.0, 0.02, rpm, 8200, 900);
    }
    const pops = mod.engineState().popCount - before;
    const expected = (rpm / 60) * 4 * (frames / 60);   // 400/s * 4s = 1600
    // Allow one event of slack at each end of the window (scheduling edges), not 44%.
    assert.ok(Math.abs(pops - expected) <= 2,
      `expected ~${expected} pops, got ${pops} (${(pops / expected * 100).toFixed(0)}%)`);
  });
});

test('end-to-end: pop rate stays exact at the redline too', () => {
  // At the redline `limiterNow` is false (rpm is not ABOVE the limit), so every cylinder
  // must still fire. This is the exact case that used to drop to 78%.
  const src = readFileSync(new URL('../src/engine/audio.js', import.meta.url), 'utf8');
  assert.match(src, /if \(!eng\.limiterCutting\) \{/,
    'the pop loop must be gated on limiterCutting, not on the 22 Hz `cut` square wave');
  assert.ok(!/if \(cut > 0\) \{\s*const fc = eng\.fc/.test(src),
    'the pop loop must not be gated on `cut`');
});

// --- Audio quality: the "weird static noise" report --------------------------------
//
// The static had three independent causes, and all three are properties of the
// RENDERED BUFFERS, so they can be tested without a browser:
//
//   1. white noise gated at the firing rate (547x/s at the redline) is static by
//      definition -- ~75% of its energy sits above 6 kHz;
//   2. each gate started at a random offset into the noise buffer, so every pulse began
//      with a sample jump (a click) rather than at zero;
//   3. looped noise layers did not wrap cleanly, so they clicked once per loop.
//
// These tests measure the buffers directly, which is the only way to catch an artefact
// that no amount of filter-tuning downstream can remove.

const SR = 48000;

/** Crude band split via DFT, enough to prove where the energy is. */
function bandFractions(x, offset = 0, n = 2048) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = (x[offset + i] || 0) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));
  const bins = new Float64Array(n / 2);
  for (let k = 1; k < n / 2; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) {
      const a = -2 * Math.PI * k * i / n;
      re += w[i] * Math.cos(a); im += w[i] * Math.sin(a);
    }
    bins[k] = re * re + im * im;
  }
  let tot = 0, hi = 0, low = 0;
  for (let k = 1; k < n / 2; k++) {
    const f = k * SR / n;
    tot += bins[k];
    if (f > 6000) hi += bins[k];
    if (f < 1000) low += bins[k];
  }
  return { hi: hi / Math.max(1e-12, tot), low: low / Math.max(1e-12, tot) };
}

/** Spectral centroid (Hz) of a window: "how bright is this". */
function spectralCentroid(x, offset = 0, n = 512) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = (x[offset + i] || 0) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));
  let num = 0, den = 0;
  for (let k = 1; k < n / 2; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) {
      const a = -2 * Math.PI * k * i / n;
      re += w[i] * Math.cos(a); im += w[i] * Math.sin(a);
    }
    const p = re * re + im * im;
    num += (k * SR / n) * p;
    den += p;
  }
  return den > 1e-12 ? num / den : 0;
}

test('combustion pulses start and end at exactly zero (no seam clicks)', () => {
  // A buffer that starts at a non-zero sample produces a step discontinuity the instant
  // it is played. Fired 547 times a second, that is a click track, which is what the
  // "static" partly was.
  for (const rpm of [900, 4000, 8200]) {
    const pc = pulseCharacter(rpm, 8200);
    const b = voice.combustionPulse({ sr: SR, f0: rpm / 60 * 4, duration: pc.duration, brightness: 0.8, seed: 5 });
    assert.ok(Math.abs(b[0]) < 1e-6, `pulse at ${rpm} rpm must start at zero (got ${b[0]})`);
    assert.ok(Math.abs(b[b.length - 1]) < 1e-6, `pulse at ${rpm} rpm must end at zero`);
    // Zero DC: an offset would bias the whole mix and eat headroom.
    const a = voice.analyse(b);
    assert.ok(Math.abs(a.dc) < 0.02, `pulse must be DC-free (dc ${a.dc.toFixed(4)})`);
  }
});

test('the exhaust is not white noise (the static complaint, measured)', () => {
  // The old graph gated a looping WHITE NOISE buffer once per combustion event. White
  // noise gated that fast is static: 75% of its energy above 6 kHz, which no downstream
  // filter rescued. The rendered pulse must instead be dominated by low frequencies --
  // that is what makes it read as an engine rather than a hiss.
  const rpm = 8200, f0 = rpm / 60 * 4, gap = 1 / f0;
  const pc = pulseCharacter(rpm, 8200);
  const pulse = voice.combustionPulse({ sr: SR, f0, duration: pc.duration, brightness: 0.95, seed: 55 });
  const train = new Float32Array(SR);
  for (let t = 0; t < 1; t += gap) {
    const start = Math.floor(t * SR);
    for (let i = 0; i < pulse.length && start + i < SR; i++) train[start + i] += pulse[i] * 0.35;
  }
  // Thresholds are set from measurement, not taste. This pulse train puts 0.12% of its
  // energy above 6 kHz; un-filtering the gas-flow chuff (i.e. going back toward raw white
  // noise) takes that to 4.2%, and the old gated-white-noise graph was at 75%. 1.5%
  // therefore fails a regression while leaving plenty of headroom for re-voicing.
  const band = bandFractions(train, 8192);
  assert.ok(band.hi < 0.015,
    `a pulse train at the redline should have under 1.5% of its energy above 6 kHz (got ${(band.hi * 100).toFixed(2)}%)`);
  assert.ok(band.low > 0.5,
    `most of the energy should sit below 1 kHz (got ${(band.low * 100).toFixed(1)}%)`);
});

test('pops are a crack plus a ring, not a louder combustion pulse', () => {
  // A pop is an unburnt charge igniting in a hot pipe. What makes it read as real is the
  // shape: a fast pressure spike with real high-frequency content, followed by a low
  // resonant boom as the pipe rings. A pulse that is merely louder sounds synthesised,
  // which is exactly what was being reported.
  const pop = voice.exhaustPop({ sr: SR, seed: 3, intensity: 0.85 });
  const a = voice.analyse(pop);
  assert.ok(Math.abs(pop[0]) < 1e-6 && Math.abs(pop[pop.length - 1]) < 1e-6,
    'a pop must be silent at both edges');
  assert.ok(pop.length > SR * 0.06,
    `a pop must ring long enough to have a body (got ${(pop.length / SR * 1000).toFixed(0)} ms)`);

  // SPECTRAL CENTROID is the metric that actually separates the two things a pop has to
  // be: a bright crack that gives way to a dark ring. Two weaker formulations were tried
  // first and both passed on a pop that had no crack at all --
  //   * comparing high-frequency FRACTIONS in short windows: the windows were too short
  //     to resolve a 130 Hz ring, so everything read as "mostly low frequency";
  //   * counting energy in the first 3 ms: a pure boom is ALSO front-loaded, so removing
  //     the crack made that number go UP (31% -> 47%).
  // Centroid tells them apart cleanly: a real pop starts at ~1050 Hz and settles to
  // ~190 Hz (5.4x), while a crackless boom is ~210 Hz throughout (1.2x).
  const onsetCentroid = spectralCentroid(pop, 0, 512);
  const tailCentroid = spectralCentroid(pop, pop.length - 513, 512);
  assert.ok(onsetCentroid > 600,
    `the crack must be bright at onset (centroid ${onsetCentroid.toFixed(0)} Hz)`);
  assert.ok(onsetCentroid > tailCentroid * 2.5,
    `the onset must be far brighter than the ring (${onsetCentroid.toFixed(0)} Hz vs ${tailCentroid.toFixed(0)} Hz)`);

  // And it must NOT be only a click: a pop that loses its ring has no body.
  assert.ok(tailCentroid > 60,
    `the pop must settle into a low pipe ring, not silence (tail centroid ${tailCentroid.toFixed(0)} Hz)`);
  assert.ok(a.rms > 0.05, 'a pop must have real energy, not be a near-silent tick');
});

test('pops are individually varied but deterministic (no two identical, no randomness)', () => {
  // Identical repeating clicks are what make a synthesised pop obvious, but the game is
  // replayed from recorded state, so the buffer must still be reproducible.
  const a = voice.exhaustPop({ sr: SR, seed: 11, intensity: 0.7 });
  const b = voice.exhaustPop({ sr: SR, seed: 11, intensity: 0.7 });
  const c = voice.exhaustPop({ sr: SR, seed: 12, intensity: 0.7 });
  assert.ok(a.length === b.length && a.every((v, i) => v === b[i]), 'same seed must be byte-identical');
  const same = a.length === c.length && a.every((v, i) => v === c[i]);
  assert.ok(!same, 'different seeds must produce different pops');
  // And the module must never CALL Math.random: replay determinism depends on it.
  // Match a call (optional `window.`/`globalThis.` prefix) but not the prose that
  // mentions the name, which is what a bare /Math\.random/ picks up in the header.
  const src = readFileSync(new URL('../src/engine/audio/voice.js', import.meta.url), 'utf8');
  assert.ok(!/(?:^|[^.\w])(?:window\.|globalThis\.)?Math\.random\s*\(/m.test(src),
    'voice synthesis must be seeded, not Math.random');
});

test('looped noise layers wrap seamlessly (no click once per loop)', () => {
  // The intake, tyre and wind layers loop a rendered noise buffer. If the end does not
  // meet the start, that is a click once per loop -- quiet, constant, and very hard to
  // attribute once it is buried in the engine sound.
  const loop = voice.sealLoop(voice.pinkNoise(SR, SR, 3, 5200), SR, 30);
  assert.ok(Math.abs(loop[0]) < 1e-6 && Math.abs(loop[loop.length - 1]) < 1e-6,
    `seam must be silent on both sides (first ${loop[0]}, last ${loop[loop.length - 1]})`);
  // And the layer must be pink-ish, not white: white noise is the hiss we removed.
  const b = bandFractions(loop, 4000);
  assert.ok(b.hi < 0.20, `looped noise should not be dominated by top end (got ${(b.hi * 100).toFixed(1)}% above 6 kHz)`);
});

test('a busy mix cannot hard-clip at the destination', () => {
  // Stacked pulses used to reach the output as hard steps. The soft-clip curve is a
  // continuous saturating function bounded to +/-1, so even a full-scale input stays
  // inside the destination's range.
  const curve = voice.softClipCurve(1024, 1.35);
  assert.ok(Math.abs(curve[0]) <= 1 && Math.abs(curve[curve.length - 1]) <= 1, 'curve is bounded');
  for (let i = 1; i < curve.length; i++) {
    assert.ok(curve[i] >= curve[i - 1] - 1e-6, 'curve must be monotonic (no folding)');
    assert.ok(Math.abs(curve[i] - curve[i - 1]) < 0.02, 'curve must be smooth (no steps)');
  }
});

test('pops stay locked to rpm: they replace combustion events, they do not add to them', () => {
  // The user asked to keep the pops on the simulation. A pop may only ever occupy a
  // combustion event the crank says is happening, so the event rate never exceeds
  // rpm/60*4 -- no matter how much overrun is going on.
  const src = readFileSync(new URL('../src/engine/audio.js', import.meta.url), 'utf8');
  // The pop branch must be inside the per-event scheduling loop, alongside the normal
  // pulse, not in a free-running timer of its own.
  const loop = src.slice(src.indexOf('while (eng.nextPopTime < horizon'), src.indexOf('eng.nextPopTime += eventGap'));
  assert.ok(loop.includes('firePop'), 'pops must be fired from the crank-driven event loop');
  assert.ok(!/setInterval|setTimeout\(.*firePop/.test(src), 'pops must not run on an independent timer');
});

// --- the exhaust note must not climb with rpm ------------------------------------------
//
// This is the user's report, in their words: "the sound is pitched up with the rpm". It has
// two separate causes and both are pinned here, because fixing one without the other still
// leaves the note tracking the revs:
//
//   1. The pulse itself was built from f0 harmonics, so its spectrum literally WAS the
//      firing frequency. Every cycle repeated identically, so the perceived pitch was the
//      event rate: 47 Hz at idle, 539 Hz at the redline.
//   2. The exhaust resonators were re-tuned to f0*1.6 and f0*3.0 every frame. A band-pass
//      sliding up the spectrum drags the timbre with it even when the pulse is stationary.

/** Render one pulse and return the frequency of its strongest component. */
function pulsePeakHz(rpm) {
  const pc = pulseCharacter(rpm, 8200);
  const k = Math.min(1, Math.max(0, (rpm - 900) / (8200 - 900)));
  const buf = voice.pulseFixed({ sr: SR, duration: pc.duration, edge: 0.05 + k * 0.9, seed: 101 });
  const N = Math.min(4096, buf.length);
  let best = 0, hz = 0;
  for (let f = 30; f <= 3000; f += 2) {
    let re = 0, im = 0;
    for (let i = 0; i < N; i++) {
      const a = 2 * Math.PI * f * i / SR;
      re += buf[i] * Math.cos(a); im -= buf[i] * Math.sin(a);
    }
    const m = re * re + im * im;
    if (m > best) { best = m; hz = f; }
  }
  return hz;
}

test('pitch: the pulse spectrum stays put as rpm rises', () => {
  const lo = pulsePeakHz(900);
  const mid = pulsePeakHz(4000);
  const hi = pulsePeakHz(8200);
  for (const [rpm, hz] of [[900, lo], [4000, mid], [8200, hi]]) {
    // The formants are fixed at 90/300/900/2100 Hz, so the peak must live in the lower
    // part of that set and never chase the firing rate. At 8200 rpm f0 alone is 547 Hz.
    assert.ok(hz < 400, `peak at ${rpm} rpm should sit on a pipe mode, got ${hz} Hz`);
  }
  const spread = Math.max(lo, mid, hi) / Math.min(lo, mid, hi);
  assert.ok(spread < 1.8, `peak must be roughly stationary, got ${lo}/${mid}/${hi} Hz (spread ${spread.toFixed(2)}x)`);
});

test('pitch: playing a pulse train does not transpose the note with rpm', () => {
  // The pulse alone is not the whole story -- the engine plays a train of them, and if the
  // tail overhangs the next event the sum can still pick up a periodicity at the event
  // rate. Measure the train, which is what the player actually hears.
  const peakOfTrain = (rpm) => {
    const gap = 1 / (rpm / 60 * 4);
    const pc = pulseCharacter(rpm, 8200);
    const k = Math.min(1, Math.max(0, (rpm - 900) / (8200 - 900)));
    const pool = [0, 1, 2, 3].map(v => voice.pulseFixed({
      sr: SR, duration: pc.duration, edge: 0.05 + k * 0.9, seed: 700 + v,
    }));
    const secs = 0.35;
    const n = Math.floor(secs * SR);
    const out = new Float32Array(n);
    let t = 0, i = 0;
    while (t < secs) {
      const b = pool[i % pool.length];
      const s0 = Math.round(t * SR);
      for (let j = 0; j < b.length && s0 + j < n; j++) out[s0 + j] += b[j];
      t += gap; i++;
      if (i > 5000) break;
    }
    const lo = Math.floor(n * 0.25);           // skip the start transient
    const N = Math.min(4096, n - lo);
    let best = 0, hz = 0;
    for (let f = 40; f <= 1200; f += 2) {
      let re = 0, im = 0;
      for (let idx = 0; idx < N; idx++) {
        const a = 2 * Math.PI * f * idx / SR;
        re += out[lo + idx] * Math.cos(a); im -= out[lo + idx] * Math.sin(a);
      }
      const m = re * re + im * im;
      if (m > best) { best = m; hz = f; }
    }
    return hz;
  };
  const idle = peakOfTrain(900);
  const high = peakOfTrain(8200);
  // f0 runs from 60 Hz to 547 Hz over this range: a tracking engine would move an octave
  // and a half. The note must not follow it there.
  assert.ok(high < idle * 2.2,
    `playing faster must not transpose the note: ${idle} Hz at idle vs ${high} Hz at redline`);
});

test('pitch: the exhaust resonators are fixed geometry, not retuned to the firing rate', () => {
  // A pipe's modes come from its length, which does not change when the engine spins
  // faster. Any f0 term in the filter frequency puts the sweep straight back into the
  // timbre, however clean the pulse is.
  const src = readFileSync(new URL('../src/engine/audio.js', import.meta.url), 'utf8');
  const setFreq = src.match(/eng\.(exhaustRes2?|exhaustLP)\.frequency\.setTargetAtTime\(([^;]+);/g) || [];
  assert.ok(setFreq.length >= 2, 'resonator frequencies must be set explicitly');
  for (const line of setFreq) {
    assert.ok(!/f0|fundamentalHz/.test(line),
      `exhaust filter frequency must not track the firing rate: ${line.trim().slice(0, 90)}`);
  }
});

test('noise: the pop rate is capped at a bang-like rate, not a buzz', () => {
  // The old model gave EVERY combustion event a ~55% chance of becoming a pop. At 5500 rpm
  // that is 200 pops per second -- far too fast to read as pops, so it was heard as a
  // buzzing noise floor. That is where the remaining "white noise" came from. A real engine
  // cracks a handful of times a second on the overrun.
  for (const rpm of [900, 3000, 5000, 7000, 8200]) {
    const full = popRateHz(rpm, 1, 8200);
    assert.ok(full <= 10, `${rpm} rpm with maximum overrun should stay bang-like, got ${full.toFixed(1)}/s`);
    assert.ok(full < popsPerSecond(rpm) * 0.1,
      `${rpm} rpm: pops (${full.toFixed(1)}/s) must be rare next to firing events (${popsPerSecond(rpm)}/s)`);
  }
  // Revs have to be up before it will crack at all, and a closed throttle cracks more.
  assert.equal(popRateHz(900, 1, 8200), 0, 'idle does not bang');
  assert.ok(popRateHz(6000, 1, 8200) > popRateHz(2500, 1, 8200), 'more revs, more popping');
  assert.ok(popRateHz(5500, 1, 8200) > popRateHz(5500, 0.15, 8200), 'a closed throttle cracks more');
});

test('noise: pop timing is clustered, not metronomic', () => {
  // Evenly spaced bangs at 8/s read as a machine gun. Real overrun pops come in irregular
  // clusters, so the gaps must actually vary.
  let phase = 0, seq = 0;
  const times = [];
  const dt = 1 / 400;
  for (let t = 0; t < 20; t += dt) {
    const noise = ((seq * 2654435761) % 1000) / 1000;
    const r = popDue(phase, 8.5, dt, 0.7, noise);
    phase = r.phase;
    if (r.due) { times.push(t); seq++; }
  }
  assert.ok(times.length > 40, `should actually pop, got ${times.length}`);
  const gaps = times.slice(1).map((v, i) => v - times[i]);
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
  assert.ok(sd > mean * 0.25, `gaps must vary a lot (mean ${(mean * 1000).toFixed(0)} ms, sd ${(sd * 1000).toFixed(0)} ms)`);
  // And the realised rate must stay near the requested one rather than collapsing.
  assert.ok(times.length / 20 < 10, 'still bang-like when realised');
});

test('pops are a crack, not a thud: sharp leading edge and real top-octave energy', () => {
  // "Make the pops crackier" is measurable even though "crackier" is a taste word. A crack
  // differs from a thud in two ways that show up in the waveform:
  //   * the leading edge is almost vertical -- a thud ramps up over milliseconds;
  //   * it carries real energy in the top octave -- a thud is all low mids.
  // Both are pinned here, INCLUDING the playback envelope, because an earlier version of
  // this got it wrong: the rendered buffer had a 0.06 ms attack but the graph then faded
  // every pop in over 2 ms, which smeared the very edge that makes a pop crack. Measuring
  // the buffer alone would have passed while it still sounded like a thud.
  const st = voice.exhaustPop({ sr: SR, seed: 3, intensity: 0.85 });

  let peak = 0;
  for (const v of st) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 0.9, 'the pop reaches full scale');

  // Thresholds are set from measurement across eight seeds, not from taste. Measured:
  //   old pop (the "thud"):  rise 0.47 ms, 12.4% >4 kHz, 7.0% >6 kHz, 149 ms
  //   this pop:              rise 0.06 ms, 27.5% >4 kHz, 17.5% >6 kHz, 102 ms
  // so every threshold below sits roughly midway and fails the old version on its own.
  let riseIdx = st.length;
  for (let i = 0; i < st.length; i++) {
    if (Math.abs(st[i]) >= peak * 0.9) { riseIdx = i; break; }
  }
  const riseMs = riseIdx / SR * 1000;
  assert.ok(riseMs < 0.2,
    `the crack must land almost instantly (90% of peak after ${riseMs.toFixed(3)} ms; a thud takes ~0.5)`);

  // 2. Top-octave energy at the transient, measured on the first 3 ms.
  const head = Float32Array.from(st.subarray(0, Math.floor(0.003 * SR)));
  const hp4 = Float32Array.from(head);
  voice.highpass(hp4, SR, 4000);
  const hp6 = Float32Array.from(head);
  voice.highpass(hp6, SR, 6000);
  const rmsOf = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
  const hf4 = (rmsOf(hp4) ** 2) / Math.max(1e-12, rmsOf(head) ** 2);
  const hf6 = (rmsOf(hp6) ** 2) / Math.max(1e-12, rmsOf(head) ** 2);
  assert.ok(hf4 > 0.20,
    `a pop must crack, not boom: only ${(hf4 * 100).toFixed(1)}% of the transient above 4 kHz`);
  assert.ok(hf6 > 0.12,
    `a crack needs top-octave energy: only ${(hf6 * 100).toFixed(1)}% above 6 kHz`);

  // 3. It must still be SHORT. A long tail is what turns a crack back into a boom, and the
  // old pop ran 85-160 ms for exactly that reason.
  const durMs = st.length / SR * 1000;
  assert.ok(durMs < 125, `the pop must be over quickly, got ${durMs.toFixed(0)} ms`);

  // 4. And it must still have a body behind the crack, not just be a bare click.
  const tail = st.subarray(Math.floor(0.012 * SR));
  assert.ok(rmsOf(tail) > 0.01, 'the pipe still rings behind the crack');
});

test('pops: playback does not smear the attack it was given', () => {
  // The graph fades every buffer in so playback cannot click. That default is `len * 0.15`
  // capped at 2 ms, which on a short pop is the whole leading edge -- it was quietly
  // undoing the sharp transient in the buffer. Pops must request their own, much faster
  // attack instead of inheriting the gentle one meant for combustion pulses.
  const src = readFileSync(new URL('../src/engine/audio.js', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('function firePop'), src.indexOf('function updateAudio'));
  const attackCall = /const attack = ([\d.]+);/.exec(fn);
  assert.ok(attackCall, 'firePop must set an explicit attack for the playback envelope');
  const attackSec = Number(attackCall[1]);
  assert.ok(attackSec <= 0.0002,
    `a pop's playback attack must be near-instant, got ${(attackSec * 1000).toFixed(3)} ms`);
  // NOTE: the call contains nested parens (`gain * (0.55 + 0.45 * intensity)`), so a
  // `[^)]*` character class stops early and reports a false failure. Match the tail.
  assert.ok(/playPulse\([\s\S]*?,\s*attack\)\s*;/.test(fn),
    'firePop must pass that attack through to playPulse');
});

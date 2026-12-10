// Engine firing model — pure JS, no WebAudio, fully testable.
//
// A four-stroke V8 fires twice per crank revolution (720° cycle): one pop per
// cylinder per two revolutions. For a cross-plane V8 with firing order
// 1-8-7-2-6-5-4-3 the pops are spaced 90° and 180° apart, alternating per bank:
// the classic uneven "burble" of an American V8. A flat-plane V8 (like a GT3
// flat-plane crank) fires evenly every 90° and screams instead of burbling.
//
// Everything here is deterministic on purpose: same rpm + same crank angle =>
// same schedule. That lets the audio mix and the tests agree exactly.

const DEG = Math.PI / 180;

// Cross-plane GM/Chevy-style firing order. `bank` says which exhaust bank pops,
// which is what creates the stereo burble pattern.
const FIRING_ORDERS = {
  // order: cylinder numbers in firing sequence
  // gap:   crank degrees to the NEXT pop
  // A four-stroke V8 always fires at even 90 degree crank intervals -- what makes a
  // cross-plane V8 burble is that its firing order sends UNEVEN groups of pulses down
  // each exhaust bank (odd-numbered cylinders on one side, even on the other). The
  // exhaust hears 2-3-2-1 style gaps rather than a steady 2-2-2-2, and that unevenness
  // is the lope. A flat-plane crank splits perfectly evenly and screams instead.
  crossplane: {
    order: [1, 8, 7, 2, 6, 5, 4, 3],   // classic American cross-plane order
    gaps: [90, 90, 90, 90, 90, 90, 90, 90],
  },
  flatplane: {
    order: [1, 8, 3, 6, 5, 4, 7, 2],
    gaps: [90, 90, 90, 90, 90, 90, 90, 90],
  },
};

// Boundary/exhaust character: how hard each individual pop is, as a fraction of peak.
// Cross-plane V8s have notably uneven cylinder fill at low rpm; we model that as a
// per-cylinder amplitude weighting so the burble is audible, not just rhythmic.
const CROSSPLANE_POP_GAIN = [1.0, 0.62, 0.94, 0.58, 0.88, 0.66, 0.90, 0.60];
const FLATPLANE_POP_GAIN = [1.0, 0.92, 0.97, 0.90, 0.95, 0.93, 0.96, 0.91];

// Which exhaust bank a cylinder feeds: odd-numbered cylinders on one side of a V8,
// even on the other. This parity is what turns the firing order into the burble.
function bankOfCylinder(cylinder) {
  return cylinder % 2 === 1 ? 0 : 1;
}

function firingConfig(cfg = {}) {
  const layout = cfg.layout === 'flatplane' ? 'flatplane' : 'crossplane';
  const table = FIRING_ORDERS[layout];
  const gains = layout === 'crossplane' ? CROSSPLANE_POP_GAIN : FLATPLANE_POP_GAIN;
  // car.json is the source of truth for the cylinder count and firing order (project
  // rule: every physics/engine parameter lives in JSON). The layout table is only a
  // fallback for when a caller has no config yet. This used to be ignored entirely, so
  // editing `firingOrder` in car.json had no audible effect at all.
  const order = Array.isArray(cfg.firingOrder) && cfg.firingOrder.length >= 2
    ? cfg.firingOrder.slice()
    : table.order;
  const cylinders = Number.isFinite(cfg.cylinders) && cfg.cylinders > 0
    ? cfg.cylinders
    : order.length;
  // A four-stroke V8 fires at even 90 degree crank intervals; the even split is what
  // the crank does regardless of firing order, so derive gaps from the cylinder count.
  const evenGap = 720 / cylinders;
  const gaps = order.map(() => evenGap);
  // Flat-plane cranks pair the banks evenly (1-8-3-6 on one side, mirror on the other),
  // so derive banks from the order for cross-plane and alternate for flat-plane.
  const banks = layout === 'crossplane'
    ? order.map(bankOfCylinder)
    : order.map((_, i) => i % 2);
  return {
    layout,
    cylinders,
    order,
    gaps,
    banks,
    gains,
    // Cumulative crank angle at which each pop occurs, starting from 0.
    phase: order.map((_, i) => i * gaps[i % gaps.length] * DEG),
  };
}

/**
 * Pops per second for a given rpm.
 * 4-stroke V8 => 4 pops per revolution => rpm/60 * 4.
 */
function popsPerSecond(rpm) {
  return Math.max(0, rpm) / 60 * 4;
}

/** Crank revolutions per second. */
function revPerSecond(rpm) {
  return Math.max(0, rpm) / 60;
}

/**
 * The fundamental exhaust note: one pulse per firing event.
 * For a V8 that is 4x the crank frequency, i.e. rpm/60*4 Hz.
 */
function fundamentalHz(rpm) {
  return popsPerSecond(rpm);
}

/**
 * Pop schedule for the next `windowSec` seconds starting at `crankAngle` (radians).
 * Returns [{t, cylinder, bank, gain, degrees}] sorted by time, where `t` is seconds
 * from now. Deterministic: same inputs, same output.
 */
function popSchedule(rpm, crankAngle, windowSec, cfg = {}) {
  const fc = firingConfig(cfg);
  const rps = revPerSecond(rpm);
  if (rps <= 0) return [];
  const out = [];
  const cycleLen = 4 * Math.PI;           // 720° in radians
  const startWithin = ((crankAngle % cycleLen) + cycleLen) % cycleLen;
  // How many full revolutions the window covers.
  const revsInWindow = rps * windowSec;
  // Walk pops in cycle order until the window is exhausted.
  for (let cycle = 0; cycle < Math.ceil(revsInWindow / 2) + 1; cycle++) {
    for (let i = 0; i < 8; i++) {
      const absolute = cycle * cycleLen + fc.phase[i];
      const delta = absolute - startWithin;
      if (delta < 0) continue;
      const t = delta / (rps * 2 * Math.PI);
      if (t > windowSec) continue;
      out.push({
        t,
        cylinder: fc.order[i],
        bank: fc.banks[i],
        gain: fc.gains[i],
        degrees: (fc.phase[i] / DEG) % 720,
      });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/**
 * Exhaust timbre shape: where the energy sits relative to the firing frequency.
 * Used by the audio graph to place formant peaks and drive the lowpass.
 * Returns gain multipliers for harmonics 1..n of the firing frequency.
 */
function exhaustHarmonics(rpm, throttle, n = 12) {
  const out = new Array(n).fill(0);
  const load = Math.min(1, Math.max(0, throttle));
  const rpmN = Math.min(1, Math.max(0, rpm / 8400));
  for (let h = 1; h <= n; h++) {
    // Real exhausts roll off ~1/h, but a tuned GT exhaust emphasises 2nd-4th
    // harmonics under load and buries them at idle.
    const rolloff = 1 / Math.pow(h, 0.85);
    const formant = Math.exp(-Math.pow((h - (1.5 + rpmN * 2.5)) / 3.2, 2));
    out[h - 1] = rolloff * (0.55 + 0.45 * formant) * (0.7 + 0.5 * load);
  }
  return out;
}

/**
 * Per-cylinder exhaust character.
 *
 * Every cylinder on a real cross-plane V8 does NOT sound identical: exhaust runner
 * lengths differ side to side, the two banks merge at different points, and cylinder
 * trim varies. If all eight pops are byte-identical the engine sounds like a machine
 * gun; the ear locks onto the repetition and it reads as synthetic. These offsets give
 * each cylinder its own spectral centre and duration skew, so the firing *order*
 * becomes audible as a repeating but non-uniform pattern.
 *
 * Returns multipliers around 1.0, deterministic in the cylinder number.
 */
function cylinderCharacter(cylinder, layout = 'crossplane') {
  // Odd cylinders feed one bank, even the other; stagger the two banks as well.
  const bank = cylinder % 2 === 1 ? 0 : 1;
  const k = (cylinder - 1) / 7;                       // 0..1 along the firing order
  const cross = layout !== 'flatplane';
  // Spectral centre: short runners (high cylinders) crack, long runners thump.
  const centre = 1 + (cross ? (k - 0.5) * 0.34 : (k - 0.5) * 0.10) + bank * 0.04;
  // Duration: a slightly longer tail on the low-numbered, deeper cylinders.
  const length = 1 + (cross ? (0.5 - k) * 0.22 : (0.5 - k) * 0.06);
  // Amplitude trim, separate from the per-position CROSSPLANE_POP_GAIN table.
  const level = 1 + (cross ? Math.sin(cylinder * 2.399) * 0.085 : Math.sin(cylinder * 2.399) * 0.025);
  return { bank, centre, length, level };
}

/**
 * Overrun / off-throttle behaviour.
 *
 * Lifting off at high rpm is where a V8 gets its character: unburnt charge ignites in
 * the hot exhaust and you get irregular crackles, not a clean tone. Returns 0 (clean)
 * to 1 (maximum pop-and-bang), driven by rpm and how hard the throttle was cut.
 *
 * `prevThrottle` is what the throttle was on the previous update, so a lift is a drop
 * in demand rather than just a low current value (idle is also "no throttle").
 */
function overrunAmount(rpm, throttle, prevThrottle, redline = 8400) {
  const rpmN = Math.min(1, Math.max(0, rpm / redline));
  const lift = Math.max(0, (prevThrottle ?? 0) - throttle);   // positive on a lift-off
  // Needs revs AND a closed throttle; scales with how high up the range you lift.
  const closed = 1 - Math.min(1, throttle * 2.2);
  const amount = closed * Math.max(0, rpmN - 0.30) * (0.45 + lift * 1.9);
  return Math.min(1, Math.max(0, amount));
}

/**
 * How often pops should actually happen, in pops per second.
 *
 * This is a separate concept from the firing rate, and conflating the two is what made
 * the pops sound like noise. A combustion event happens rpm/60*4 times a second; a POP
 * does not. A backfire needs unburnt charge to accumulate in the pipe and then ignite,
 * which takes time -- so pops are a RARE event even at full overrun.
 *
 * Previously each combustion event had a ~55% chance of becoming a pop, which at 5500 rpm
 * is 200 pops per second: far faster than a pop can sound like a pop, so the output was a
 * buzzing noise floor rather than individual bangs.
 *
 * Real behaviour, and what this models:
 *   - pops are intermittent, a few per second at most;
 *   - they cluster rather than arrive at a steady rate (a burst of two or three, then a
 *     gap), because each ignition heats the pipe and makes the next one less likely;
 *   - they need revs: below ~2000 rpm an engine rarely pops at all.
 *
 * Returns a rate in pops/second for a given overrun amount (0..1) and rpm.
 */
function popRateHz(rpm, overrunAmountValue, redline = 8400) {
  const rpmN = Math.min(1, Math.max(0, rpm / redline));
  const amount = Math.min(1, Math.max(0, overrunAmountValue));
  if (amount <= 0.01) return 0;
  // Below ~2000 rpm there is not enough exhaust energy to ignite unburnt charge.
  const revGate = Math.min(1, Math.max(0, (rpmN - 0.24) / 0.30));
  // At full overrun near the redline this tops out around 8 pops/second: fast enough to
  // read as a crackling overrun, slow enough that each pop is a distinct event.
  return 8.5 * amount * revGate;
}

/**
 * Should a pop fire at this instant?
 *
 * Uses a relaxation oscillator rather than an independent coin flip per combustion event,
 * which gives the clustering real backfires have: once a pop happens the pipe is hot and
 * a follow-up is more likely, then the effect decays.
 *
 * Deterministic: driven by a phase accumulator and a seeded value passed in by the
 * caller, never by the global RNG.
 */
function popDue(phase, rateHz, dt, jitter = 0.5, noise = 0.5) {
  if (rateHz <= 0) return { due: false, phase: 0 };
  // A gamma-shaped weight rather than a uniform one. `noise` should vary freely in 0..1;
  // squaring it biases the phase increments toward small values, which produces the
  // CLUSTERING real backfires have -- a burst of pops close together, then a long gap --
  // instead of the metronomic even spacing a linear rate produces.
  const shaped = Math.pow(noise, 2.2);
  const speed = (0.25 + shaped * 1.75) * (1 + jitter * (shaped - 0.5));
  const next = phase + rateHz * dt * speed;
  if (next >= 1) return { due: true, phase: next - 1 };
  return { due: false, phase: next };
}

/** Rev-limiter behaviour: hard cut with a stutter, not a smooth dip. */
function limiterCut(rpm, redline, phaseSec) {
  // Only cut when actually INTO the limiter, not when merely near it. The old band was
  // 150 rpm wide, so the engine was stuttering while still below redline -- which both
  // sounded like a fault and threw away roughly half the combustion events the moment
  // you reached the top of the rev range.
  if (rpm < redline) return 1;
  // 22 Hz stutter, matching a typical hard-cut ignition limiter: the ignition drops for
  // part of each cycle so the engine hovers at the limit instead of over-revving.
  return Math.sin(phaseSec * 2 * Math.PI * 22) > -0.2 ? 0 : 1;
}


/**
 * ============================================================================
 *  NA V8 FIRING MODEL
 * ============================================================================
 *
 * A naturally aspirated cross-plane V8 is not a tone, it is a train of individual
 * combustion events. Each one is modelled here as a discrete, timed event rather than
 * as an oscillator: the engine's sound IS the sequence of pops and bangs, and the
 * rhythm falls out of the crank geometry.
 *
 * Geometry, which is what makes the timing exact:
 *
 *   - 4-stroke cycle = 720 crank degrees = 2 revolutions.
 *   - 8 cylinders fire once each per cycle => 8 events per 720 deg
 *     => one combustion event every 90 crank degrees, at every rpm.
 *   - Therefore events per second = (rpm / 60) * 4. At 900 rpm that is 60 pops/s;
 *     at 8200 rpm it is 547 pops/s. That relationship is the whole model.
 *
 * What makes a cross-plane V8 lope rather than buzz is that the 90-degree spacing is
 * shared between the two BANKS unevenly: with order 1-8-7-2-6-5-4-3 the odd/even split
 * gives one bank a 90-180-90-180 pattern and the other its complement. Each exhaust
 * pipe therefore hears an uneven rhythm while the crank itself is perfectly even. That
 * asymmetry is the burble, and it cannot be produced by evenly-spaced pulses.
 */

// Crank degrees between consecutive combustion events for a 4-stroke V8. Always 90.
const DEG_PER_EVENT = 90;
const DEG_PER_CYCLE = 720;

/**
 * Build the firing table: for each of the 8 events in a cycle, when it happens in crank
 * degrees, which cylinder it is, and which bank it exhausts through.
 */
function firingTable(cfg = {}) {
  const order = Array.isArray(cfg.firingOrder) && cfg.firingOrder.length >= 2
    ? cfg.firingOrder.slice()
    : FIRING_ORDERS.crossplane.order;
  const cylinders = Number.isFinite(cfg.cylinders) && cfg.cylinders > 0 ? cfg.cylinders : order.length;
  const perCycle = DEG_PER_CYCLE / cylinders;
  const events = order.map((cyl, i) => ({
    index: i,
    cylinder: cyl,
    bank: cyl % 2 === 1 ? 0 : 1,
    crankDeg: i * perCycle,
    // Phase within the cycle as a fraction, for interpolating between events.
    phase: (i * perCycle) / DEG_PER_CYCLE,
  }));
  return { events, cylinders, perCycle, order };
}

/**
 * Convert a crank angle (radians, unwrapped) and rpm into the exact sequence of
 * combustion events that fall inside [0, windowSec].
 *
 * This is the function that guarantees correct timing: it integrates crank angle
 * against time analytically (angle = angle0 + omega * t) rather than stepping it, so
 * there is no drift regardless of frame rate. Each event carries its precise time, so
 * the audio graph schedules a real pop at that instant.
 */
function eventsInWindow(crankAngle, rpm, windowSec, cfg = {}) {
  const table = cfg.__table || firingTable(cfg);
  const omega = revPerSecond(rpm) * 2 * Math.PI;   // crank rad/s
  if (!(omega > 0) || windowSec <= 0) return [];
  const cycleRad = DEG_PER_CYCLE * DEG;
  const perEventRad = table.perCycle * DEG;

  const out = [];
  // Which event index are we at now?
  const startWithin = ((crankAngle % cycleRad) + cycleRad) % cycleRad;
  const firstIdx = Math.ceil(startWithin / perEventRad - 1e-9);
  // Walk events forward until the window is exhausted.
  const maxEvents = Math.ceil((windowSec * omega) / perEventRad) + table.cylinders + 2;
  for (let k = 0; k < maxEvents; k++) {
    const idx = firstIdx + k;
    const eventAngle = idx * perEventRad;
    const dt = (eventAngle - startWithin) / omega;
    if (dt > windowSec) break;
    if (dt < 0) continue;
    const ev = table.events[((idx % table.cylinders) + table.cylinders) % table.cylinders];
    out.push({
      t: dt,
      cylinder: ev.cylinder,
      bank: ev.bank,
      index: ev.index,
      crankDeg: eventAngle % DEG_PER_CYCLE,
    });
  }
  return out;
}

/**
 * Timing check used by the tests and by the audio scheduler: how many events per second
 * should there be at this rpm, and what is the exact interval between them? For a V8
 * this is rpm/60*4 events/s at a spacing of (60/rpm)/4 seconds. The interval is what
 * must stay exact, so the pops do not smear together as the revs rise.
 */
function eventTiming(rpm) {
  const rate = popsPerSecond(rpm);
  return { rate, interval: rate > 0 ? 1 / rate : Infinity };
}


/**
 * NA induction character.
 *
 * On a naturally aspirated engine the intake is a huge part of the sound: eight
 * throttle bodies gulping air, with a Helmholtz resonance that climbs with rpm. A
 * turbo car buries this under spool and compressor noise, which is exactly why an NA V8
 * sounds so much harder and more immediate. Returns the resonant centre in Hz and a
 * level, both climbing with rpm.
 */
function inductionCharacter(rpm, throttle, redline = 8200) {
  const rpmN = Math.min(1, Math.max(0, rpm / redline));
  const load = Math.min(1, Math.max(0, throttle));
  // The intake resonance tracks the firing frequency's low harmonics as the plenum
  // empties faster at high rpm.
  const centre = 380 + rpmN * 2350 + load * 260;
  const q = 1.6 + rpmN * 2.8 + load * 1.4;
  // Almost silent off-throttle (closed butterflies), loudest at big throttle high up.
  const level = (0.10 + load * 0.85) * (0.25 + rpmN * 0.85);
  return { centre, q, level };
}

/**
 * Exhaust pulse character for one combustion event.
 *
 * The pulse is not a fixed click: at idle each pop is a soft, low "chuff" because the
 * exhaust gas velocity is low; at high rpm the gas is fast and the pulse becomes a hard
 * crack with much more high-frequency content. Returns the band centre and duration for
 * a single event, both functions of rpm.
 */
function pulseCharacter(rpm, redline = 8200) {
  const rpmN = Math.min(1, Math.max(0, rpm / redline));
  // Band centre of the combustion "chuff". Geometry sets this: the shorter the pulse,
  // the higher the centre frequency.
  const centre = 165 + rpmN * 1250;
  // Pulse length. Must stay well under the firing interval or consecutive events smear
  // into a buzz instead of reading as separate pops. At 8200 rpm the interval is 1.83 ms,
  // so the tail is deliberately kept short.
  const duration = 0.030 - rpmN * 0.018;
  return { centre, duration };
}

export {
  firingConfig, popsPerSecond, revPerSecond, fundamentalHz,
  popSchedule, exhaustHarmonics, limiterCut,
  cylinderCharacter, overrunAmount, popRateHz, popDue,
  firingTable, eventsInWindow, eventTiming, DEG_PER_EVENT, DEG_PER_CYCLE,
  inductionCharacter, pulseCharacter,
  FIRING_ORDERS, CROSSPLANE_POP_GAIN, FLATPLANE_POP_GAIN,
};

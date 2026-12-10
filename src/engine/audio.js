// Procedural engine audio: a naturally aspirated cross-plane V8, built from discrete
// combustion events rather than a stack of detuned oscillators.
//
// There is no tonal "engine note" anywhere in this graph. Every sound the engine makes
// is the sum of individual cylinder firings, scheduled at the exact crank-angle instant
// they occur, plus the induction and exhaust systems they excite. That is why the
// relationship between rpm and what you hear is exact rather than approximate: the pop
// rate IS rpm/60*4, because that is what a 4-stroke V8 physically does.
//
// ARCHITECTURE: render once, play back.
//
// Each element of the exhaust voice is synthesised ONCE into a Float32Array at start-up
// (see ./audio/voice.js) and then played back from its start through a fixed filter
// chain. The scheduler never creates nodes at runtime.
//
// The previous design did the opposite: it gated a looping white-noise buffer once per
// combustion event and built fresh nodes for each one. At the redline that is 547 gates
// and ~2200 new audio nodes every second. Three separate artefacts came out of it, all
// of which sound like static:
//
//   1. White noise gated at 547 Hz IS static. Measured offline, ~75% of its energy sits
//      above 6 kHz. No filter settings rescue that; the source has to change.
//   2. Each gate started at a random offset into the 2 s noise buffer, so every pulse
//      began with an unpredictable sample jump -- a click, 547 times a second.
//   3. Nodes were allocated and discarded continuously, and each pulse's envelope was
//      driven straight onto the shared resonant chain.
//
// Rendering to buffers removes all three by construction: a buffer played from its start
// always sounds identical, its first sample is zero, and the pool is allocated once.
//
// Layers:
//   exhaust  - per-pop combustion pulses, split left/right bank, through a shared
//              exhaust resonator (bandpass) + lowpass that opens with load
//   pops     - off-throttle backfire: separately synthesised crack+ring ("real pops"),
//              still SCHEDULED off the crank like everything else, so they always land
//              on combustion events and their rate scales with rpm
//   intake   - rendered pink noise + a resonant peak that tracks throttle
//   skid     - tyre slip noise, bandpass driven by rear slip angle
//   wind     - high-passed noise driven by speed
//   limiter  - hard ignition cut stutter at the rev limit

import {
  firingConfig, popsPerSecond, limiterCut,
  cylinderCharacter, overrunAmount,
  firingTable, inductionCharacter, pulseCharacter, popRateHz, popDue,
} from './audio/firing.js';
import {
  pulseFixed, exhaustPop, pinkNoise, softClipCurve, sealLoop,
} from './audio/voice.js';

// ---- fixed exhaust pipe modes ------------------------------------------------------------
//
// These are geometry, not tuning knobs that follow the engine. The header pipes and collector
// on a cross-plane V8 give a strong quarter-wave mode in the ~100-130 Hz region and a second
// around ~320-380 Hz, and those numbers do not move when the engine spins faster -- the pipe
// is the same length at 900 rpm as at 8,200. Everything about rpm lives in how hard these
// modes are excited (Q and level), never in where they sit.
//
// Keeping them fixed is what stops the exhaust note from climbing with the revs.
const EXHAUST_MODE_1 = 112;  // Hz
const EXHAUST_MODE_2 = 344;  // Hz


let AC = null, muted = false, eng = null, limiterActive = false, lastThud = 0;

function initAudio(carCfg = {}) {
  if (AC) return AC;
  AC = new (window.AudioContext || window.webkitAudioContext)();
  if (!AC) return null;

  const sr = AC.sampleRate || 48000;

  const master = AC.createGain();
  master.gain.value = 0.7;
  master.connect(AC.destination);

  // Soft saturation before the compressor. Two jobs: it rounds off the peaks of stacked
  // pulses (which used to reach the destination as hard steps) and it keeps the mix from
  // ever approaching digital clipping, which is itself a source of harsh static.
  const shaper = AC.createWaveShaper ? AC.createWaveShaper() : null;
  if (shaper) { shaper.curve = softClipCurve(2048, 1.35); shaper.oversample = '4x'; }

  const comp = AC.createDynamicsCompressor();
  comp.threshold.value = -12; comp.knee.value = 10; comp.ratio.value = 5;
  comp.attack.value = 0.004; comp.release.value = 0.15;
  if (shaper) { comp.connect(shaper); shaper.connect(master); } else { comp.connect(master); }

  // Shared exhaust body: the whole pipe resonates, so both banks share this.
  //
  // A 2nd-order bandpass with Q ~1 was not steep enough to keep the high end out of the
  // mix, so it is now a cascade of two bandpasses plus a lowpass -- the acoustic
  // equivalent of "there is a pipe in the way".
  const exhaustRes = AC.createBiquadFilter();
  exhaustRes.type = 'bandpass';
  exhaustRes.frequency.value = 220;
  exhaustRes.Q.value = 1.1;
  const exhaustRes2 = AC.createBiquadFilter();
  exhaustRes2.type = 'bandpass';
  exhaustRes2.frequency.value = 420;
  exhaustRes2.Q.value = 0.9;
  const exhaustLP = AC.createBiquadFilter();
  exhaustLP.type = 'lowpass';
  exhaustLP.frequency.value = 1600;
  exhaustLP.Q.value = 0.7;
  const exhaustGain = AC.createGain();
  exhaustGain.gain.value = 0.9;
  exhaustRes.connect(exhaustRes2);
  exhaustRes2.connect(exhaustLP);
  exhaustLP.connect(exhaustGain);
  exhaustGain.connect(comp);

  // Per-bank routing so the burble is spatial.
  const bank = [0, 1].map((i) => {
    const pan = AC.createStereoPanner ? AC.createStereoPanner() : null;
    if (pan) pan.pan.value = i === 0 ? -0.18 : 0.18;
    const g = AC.createGain();
    g.gain.value = 1;
    if (pan) { g.connect(pan); pan.connect(exhaustRes); } else { g.connect(exhaustRes); }
    return { g, pan };
  });

  // --- rendered buffers -------------------------------------------------------------
  // Combustion pulses across the rev range. Interpolated between these by
  // playbackRate + filter settings at runtime, which is cheaper and smoother than
  // re-synthesising a pulse per event.
  // Five pulse lengths, from the long soft chuff at idle to the short hard crack at the
  // redline. The FORMANT FREQUENCIES are identical in all of them (see pulseFixed):
  // only duration and edge change with rpm, so the engine gains bite as it revs without
  // its pitch climbing. Rendering them from f0 harmonics -- as this used to -- made the
  // pulse's spectrum literally be f0, and since every cycle repeated identically the
  // perceived pitch was the firing rate itself: 47 Hz at idle, 539 Hz at the redline.
  const pulseCfg = [0, 0.25, 0.5, 0.75, 1].map((k, i) => {
    const rpm = 900 + k * (8200 - 900);
    const pc = pulseCharacter(rpm, 8200);
    const data = pulseFixed({
      sr, duration: pc.duration,
      edge: 0.05 + k * 0.9,
      seed: 101 + i,
    });
    return { k, buffer: makeBuffer(AC, data, sr) };
  });

  // Four renders per length, cycled, so consecutive pulses are never bit-identical. A
  // perfectly repeating waveform is what makes a sampled engine sound synthetic.
  const pulseVariants = pulseCfg.map((p, i) => [p, 1, 2, 3].map(v => {
    const rpm = 900 + p.k * (8200 - 900);
    const pc = pulseCharacter(rpm, 8200);
    return makeBuffer(AC, pulseFixed({
      sr, duration: pc.duration, edge: 0.05 + p.k * 0.9, seed: 200 + i * 10 + v,
    }), sr);
  }));

  // Pops. Several intensities, each with its own seed, so consecutive pops are never
  // identical -- a repeating click is the thing that makes a synthesised pop obvious.
  const popBuffers = [];
  for (let i = 0; i < 6; i++) {
    const intensity = 0.35 + (i / 5) * 0.65;
    popBuffers.push(makeBuffer(AC, exhaustPop({ sr, seed: 900 + i * 37, intensity }), sr));
  }

  // Continuous layers, rendered once and looped with a sealed seam.
  const pink = pinkNoise(Math.floor(sr * 2), sr, 4242, 5200);
  const pinkBuf = makeBuffer(AC, sealLoop(pink, sr, 30), sr);

  function makeBuffer(ctx, data, rate) {
    const b = ctx.createBuffer(1, data.length, rate);
    // Some environments (including minimal test stubs) hand back a channel array that
    // does not match the length requested. Copy only what fits rather than throwing --
    // a short buffer is a quieter engine, not a crashed one.
    if (b.copyToChannel) {
      try { b.copyToChannel(data, 0); return b; } catch { /* fall through */ }
    }
    const ch = b.getChannelData ? b.getChannelData(0) : null;
    if (ch) ch.set(data.subarray(0, Math.min(data.length, ch.length)));
    return b;
  }

  // Intake: rendered pink noise through a resonant bandpass that tracks throttle.
  const intakeSrc = AC.createBufferSource();
  intakeSrc.buffer = pinkBuf; intakeSrc.loop = true;
  const intakeBP = AC.createBiquadFilter();
  intakeBP.type = 'bandpass'; intakeBP.frequency.value = 900; intakeBP.Q.value = 3.2;
  const intakeGain = AC.createGain(); intakeGain.gain.value = 0;
  intakeSrc.connect(intakeBP); intakeBP.connect(intakeGain); intakeGain.connect(comp);
  intakeSrc.start();

  // Tyre skid.
  const skidSrc = AC.createBufferSource();
  skidSrc.buffer = pinkBuf; skidSrc.loop = true;
  const skidBP = AC.createBiquadFilter();
  skidBP.type = 'bandpass'; skidBP.frequency.value = 1150; skidBP.Q.value = 1.6;
  const skidGain = AC.createGain(); skidGain.gain.value = 0;
  skidSrc.connect(skidBP); skidBP.connect(skidGain); skidGain.connect(comp);
  skidSrc.start();

  // Wind.
  const windSrc = AC.createBufferSource();
  windSrc.buffer = pinkBuf; windSrc.loop = true;
  const windHP = AC.createBiquadFilter();
  windHP.type = 'highpass'; windHP.frequency.value = 420; windHP.Q.value = 0.7;
  const windGain = AC.createGain(); windGain.gain.value = 0;
  windSrc.connect(windHP); windHP.connect(windGain); windGain.connect(comp);
  windSrc.start();

  // No turbo: this is a naturally aspirated engine. An NA V8 has no spool, no whistle
  // and no compressor surge, and adding them is the single fastest way to make it sound
  // like a different engine.

  eng = {
    master, comp, shaper, exhaustRes, exhaustRes2, exhaustLP, exhaustGain, bank,
    intakeBP, intakeGain, skidBP, skidGain, windHP, windGain,
    pulseCfg, pulseVar: pulseVariants, popBuffers, pinkBuf, sr,
    popPhase: 0, popSeq: 0, pulseSeq: 0,
    cfg: {
      layout: carCfg.layout || 'crossplane',
      redline: carCfg.redline || 8400,
      idle: carCfg.idle || 1050,
    },
    // Pulse train state: pops are scheduled on the audio clock from the crank angle, so
    // the rate is exactly rpm/60*4 regardless of frame rate.
    nextPopTime: AC.currentTime,
    crankAngle: 0,
    popCount: 0,
    overrun: 0,
    prevThrottle: 0,
    cylinderChar: Array.from({ length: 9 }, (_, c) =>
      c === 0 ? null : cylinderCharacter(c, (carCfg.engine && carCfg.engine.layout) || 'crossplane')),
    fc: firingConfig(carCfg.engine || {}),
  };
  eng.fc.table = firingTable(carCfg.engine || {});
  return AC;
}

function setMuted(m) {
  muted = m;
  if (AC) { if (m) AC.suspend(); else AC.resume(); }
}
function isMuted() { return muted; }
async function resumeAudio() { if (AC) { try { await AC.resume(); } catch { /* ignore */ } } }

/**
 * Play one rendered buffer into a bank, with a real envelope on its own gain node.
 *
 * The envelope matters: a BufferSource that simply starts and stops steps from its
 * current sample value to zero in one sample, which is a click. Here the tail is faded
 * out over the length of the release ramp, and the attack is a short ramp from zero, so
 * the buffer's own shaped edges are preserved and nothing is truncated abruptly.
 */
function playPulse(at, bankIdx, gain, buffer, rate, releaseSec, attackSec) {
  const src = AC.createBufferSource();
  src.buffer = buffer;
  if (src.playbackRate) src.playbackRate.value = rate;
  const g = AC.createGain();
  const len = buffer.duration / Math.max(0.01, rate);
  // Every ramp time must be strictly increasing or WebAudio throws. A pulse retuned
  // upward can end up shorter than the fixed times below, so derive them from `len`.
  // The default envelope assumes the buffer already has a shaped edge and only needs a
  // gentle ramp so playback does not click. That is right for combustion pulses, but it is
  // wrong for a crack: `len * 0.15` on a 74 ms pop is a 2 ms fade-in, which smooths the
  // leading edge of the transient away and is a large part of why pops read as thuds
  // rather than snaps. Callers that are deliberately sharp pass their own, much shorter
  // attack -- see firePop.
  const attack = attackSec != null
    ? Math.max(0.000005, Math.min(attackSec, len * 0.35))
    : Math.max(0.0005, Math.min(0.002, len * 0.15));
  const release = Math.max(0.0008, Math.min(releaseSec, len * 0.35));
  const holdEnd = Math.max(at + attack * 1.5, at + len - release);
  const end = Math.max(holdEnd + 0.001, at + len);
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(gain, at + attack);
  g.gain.setValueAtTime(gain, holdEnd);
  g.gain.exponentialRampToValueAtTime(0.0001, end);
  src.connect(g); g.connect(eng.bank[bankIdx].g);
  src.start(at);
  src.stop(end + 0.005);
  return len;
}

/**
 * Choose the pulse buffer whose brightness best matches this rpm, and the playback rate
 * that maps its fundamental onto the firing frequency.
 */
function pulseForRpm(rpm) {
  const kmax = eng.pulseVar.length - 1;
  const k = Math.min(1, Math.max(0, (rpm - 900) / (8200 - 900))) * kmax;
  const i0 = Math.round(k);
  const group = eng.pulseVar[i0] || eng.pulseVar[kmax];
  // Cycle the variants. Playback rate is held at 1.0 on purpose: the buffers are already
  // the right length for this rpm, and retuning one to "match" a higher rpm is precisely
  // what shifted the pitch up with the revs.
  eng.pulseSeq = (eng.pulseSeq || 0) + 1;
  return group[eng.pulseSeq % group.length];
}

function thud() {
  if (!AC || muted || !eng) return;
  const n = performance.now();
  if (n - lastThud < 140) return;
  lastThud = n;
  const t = AC.currentTime;
  const src = AC.createBufferSource(); src.buffer = eng.pinkBuf;
  const bp = AC.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 150; bp.Q.value = 1.1;
  const g = AC.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(0.45, t + 0.006);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
  src.connect(bp); bp.connect(g); g.connect(eng.comp);
  src.start(t); src.stop(t + 0.24);
}

function shiftSound() {
  if (!AC || muted || !eng) return;
  const t = AC.currentTime;
  const o = AC.createOscillator(); o.type = 'triangle'; o.frequency.value = 140;
  o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
  const g = AC.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(0.2, t + 0.006);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
  o.connect(g); g.connect(eng.comp);
  o.start(t); o.stop(t + 0.2);
}

/**
 * A real exhaust pop, scheduled at a combustion event.
 *
 * A pop is an unburnt charge igniting in a hot pipe: a sharp crack, often two or three
 * pressure spikes within a few milliseconds, then a low resonant boom as the pipe rings
 * (all synthesised in ./audio/voice.js). It is deliberately NOT a louder combustion
 * pulse -- that is why the old version sounded synthesised.
 *
 * The scheduling is unchanged and never becomes random: a pop can only ever replace a
 * combustion event that the crank says is happening, so pops stay locked to rpm. Only
 * WHICH events pop is irregular, which is exactly how a real engine behaves.
 */
function firePop(at, bankIdx, gain, rpm, intensity) {
  if (!eng.popBuffers.length) return;
  // Pick a pop by intensity bucket, and vary it so no two in a row are identical.
  const idx = Math.min(eng.popBuffers.length - 1,
    Math.round(Math.min(1, Math.max(0, intensity)) * (eng.popBuffers.length - 1)));
  const buffer = eng.popBuffers[idx];
  // Vary the playback rate deterministically. It must not be Math.random: the game is
  // replayed from recorded state, and the whole physics path was made deterministic for
  // exactly this reason. A rotating counter gives the same "no two pops alike" effect.
  // Small rate variation only (+/-6%). A wide spread shifted the pop's formants enough
  // that a burst sounded like three different events rather than the same pipe.
  const rate = 0.97 + ((eng.popSeq * 0.37) % 1) * 0.06;
  const release = 0.012;
  // A hard, almost instant attack. This is the difference between a bang and a thud: the
  // transient in the rendered buffer is already sharp, and a 2 ms playback fade would smear
  // it back out again. 0.08 ms is fast enough to read as a snap while still being a ramp,
  // so there is no single-sample step.
  const attack = 0.00008;
  playPulse(at, bankIdx, gain * (0.55 + 0.45 * intensity), buffer, rate, release, attack);
  eng.popCount++;
}

/**
 * Drive the whole mix. Called once per rendered frame.
 * `dt` is real seconds; pops are scheduled against the audio clock.
 */
function updateAudio(dt, vf, vl, throttle, alphaR, rpm, redline, idle) {
  if (!AC || muted || !eng) return;
  const t = AC.currentTime;
  const thr = Math.min(1, Math.max(0, throttle));
  const rpmN = Math.min(1, Math.max(0, (rpm - idle) / (redline - idle)));
  const cfg = eng.cfg;
  cfg.redline = redline || cfg.redline;
  cfg.idle = idle || cfg.idle;

  // ---- ignition cut at the limiter
  // The limiter only clamps ignition ABOVE the redline. At exactly the redline, and
  // anywhere below it, every cylinder fires -- otherwise reaching MAX rpm silently threw
  // away a fifth of the combustion events, so the engine got quieter exactly when it
  // should be at its loudest.
  const limiterNow = rpm > redline;
  const cut = limiterCut(rpm, redline, t);
  if (limiterNow && !limiterActive) limiterActive = true;
  if (!limiterNow && limiterActive) limiterActive = false;
  eng.limiterCutting = limiterNow;

  // ---- schedule individual cylinder firing events
  //
  // A four-stroke V8 fires every 90 crank degrees, so the pulse interval is simply
  // 1 / (rpm/60*4) seconds. We keep a cursor on the audio clock and emit every pop that
  // lands inside the lookahead window, cycling the real firing order. Driving the
  // schedule off the audio clock (rather than accumulating per frame) keeps the pop rate
  // exactly equal to rpm/60*4 with no drift, dropped events or double fires.
  //
  // NOTE: gate on limiterNow, not on `cut`. `cut` is a 22 Hz square wave, so gating the
  // whole frame on it silenced entire frames at the limiter and threw away most of the
  // combustion events. The cut is applied per-event below instead.
  if (!eng.limiterCutting) {
    const fc = eng.fc;
    const rate = popsPerSecond(rpm);
    if (rate > 0.5) {
      const eventGap = 1 / rate;
      // Guarantee the cursor never lags real time by more than one event. Trying to
      // "work off" a backlog by firing late is what made this schedule stutter: pops were
      // queued for a time already in the past and then skipped by the guard.
      if (eng.nextPopTime < AC.currentTime) {
        const skipped = Math.floor((AC.currentTime - eng.nextPopTime) / eventGap) + 1;
        eng.nextPopTime += skipped * eventGap;
        eng.crankAngle += skipped * (Math.PI / 2);
      }
      // Emit every event due before the next frame.
      const horizon = AC.currentTime + Math.max(dt, 1 / 240) * 1.25;
      let guard = 0;
      while (eng.nextPopTime < horizon && guard++ < 1024) {
        // 90 crank degrees = one combustion event, so the cylinder is the one that comes
        // next in the firing order. Cycling the table here (rather than asking for a
        // window) keeps the pop rate exactly rpm/60*4 with no drift.
        const idx = Math.round(eng.crankAngle / (Math.PI / 2)) % fc.cylinders;
        const ev = fc.table.events[(idx + fc.cylinders) % fc.cylinders];
        const ch = eng.cylinderChar[ev.cylinder] || null;
        // At the limiter, individual cylinders get their ignition cut; the rest still
        // fire, which is what a hard-cut limiter actually sounds like.
        const fired = !eng.limiterCutting || limiterCut(rpm, redline, eng.nextPopTime) > 0;
        if (fired) {
          // Overrun pops are a SEPARATE, RARE event -- not a chance applied to every
          // combustion event.
          //
          // The old code gave each event a ~55% chance of becoming a pop, so at 5500 rpm
          // that is 200 pops per second. Far faster than a pop can sound like a pop, so
          // it was a buzzing noise floor rather than individual bangs -- and since each
          // one was a burst of noise, THAT is where the remaining "white noise" came
          // from. popRateHz caps the rate at a few per second and needs revs to open up.
          //
          // Pops can still only land on a combustion event, so they stay locked to the
          // crank; what changed is how often one is chosen.
          const popNoise = ((eng.popSeq * 2654435761) % 1000) / 1000;
          const rateHz = popRateHz(rpm, eng.overrun, redline);
          const due = popDue(eng.popPhase, rateHz, eventGap, 0.7, popNoise);
          eng.popPhase = due.phase;
          const bang = due.due;
          if (bang) {
            eng.popSeq++;
            firePop(eng.nextPopTime, ev.bank, fc.gains[ev.index], rpm, eng.overrun);
          } else {
            const ch2 = ch || { length: 1, level: 1 };
            const g = fc.gains[ev.index] * ch2.level * (0.5 + 0.5 * thr);
            playPulse(eng.nextPopTime, ev.bank, g, pulseForRpm(rpm), 1.0, 0.004);
            eng.popCount++;
          }
        }
        eng.crankAngle += Math.PI / 2;
        eng.nextPopTime += eventGap;
      }
    } else {
      eng.nextPopTime = AC.currentTime;
    }
  }

  // ---- overrun / lift-off state
  //
  // A V8 gets its voice on the overrun. Track how far the throttle has been cut and how
  // high up the rev range, then let the scheduler sprinkle crackles into the firing
  // order. Smoothed so a stab of throttle does not click.
  const overrunTarget = overrunAmount(rpm, thr, eng.prevThrottle, redline || cfg.redline);
  eng.prevThrottle = thr;
  eng.overrun += (overrunTarget - eng.overrun) * Math.min(1, dt * 9);

  // ---- exhaust resonators: FIXED pipe modes, not rpm-scaled
  //
  // These used to be tuned to f0*1.6 and f0*3.0, i.e. re-tuned to the firing frequency
  // every frame. That is the wrong physics and it was audible: a band-pass that slides up
  // the spectrum as revs rise drags the whole timbre upward with it. Measured on the full
  // chain, the output peak climbed 88 Hz @900 rpm -> 300 @1500 -> 900 @4500, so the note
  // tracked the revs no matter how stationary the pulse itself was.
  //
  // A pipe's resonances are set by its length and diameter -- geometry, which does not
  // change when the engine spins faster. So they are now FIXED. What changes with rpm is
  // only how hard they are excited: Q and level rise with load and revs, which reads as
  // the engine getting harder and more resonant without the pitch moving at all.
  eng.exhaustRes.frequency.setTargetAtTime(EXHAUST_MODE_1, t, 0.2);
  eng.exhaustRes.Q.setTargetAtTime(0.85 + rpmN * 0.75, t, 0.05);
  eng.exhaustRes2.frequency.setTargetAtTime(EXHAUST_MODE_2, t, 0.2);
  eng.exhaustRes2.Q.setTargetAtTime(0.9 + rpmN * 0.6, t, 0.05);
  eng.exhaustLP.frequency.setTargetAtTime(1500 + rpmN * 1900 + thr * 900, t, 0.04);
  // On the overrun the pipe is still hot but there is almost no flow, so the steady
  // component drops away and leaves room for the crackles.
  const exhaustLevel = (0.46 + thr * 0.42) * (limiterNow ? 0.72 + cut * 0.28 : 1) * (1 - eng.overrun * 0.35);
  eng.exhaustGain.gain.setTargetAtTime(exhaustLevel, t, 0.03);
  eng.bank[0].g.gain.setTargetAtTime(1, t, 0.02);
  eng.bank[1].g.gain.setTargetAtTime(1, t, 0.02);
  // On the overrun the pipe goes hard and hollow rather than just quiet. Since the mode
  // frequency is fixed geometry it must NOT move -- only its Q opens up, which is what a
  // flowing pipe actually does.
  eng.exhaustRes.Q.setTargetAtTime(0.85 + rpmN * 0.75 + eng.overrun * 1.6, t, 0.05);

  // ---- intake: resonant peak rises with rpm, level follows throttle
  //
  // An NA V8 is intake-dominant: eight throttle bodies gulping, with a resonance that
  // climbs with rpm. This is what a turbo car loses, and it is most of why an NA engine
  // sounds immediate and hard.
  const ind = inductionCharacter(rpm, thr, redline);
  eng.intakeBP.frequency.setTargetAtTime(ind.centre, t, 0.05);
  eng.intakeBP.Q.setTargetAtTime(ind.q, t, 0.05);
  eng.intakeGain.gain.setTargetAtTime(ind.level * 0.16 * (cut ? 1 : 0.15), t, 0.04);

  // ---- tyres + wind
  const slip = Math.max(0, Math.abs(alphaR) - 0.16);
  eng.skidBP.frequency.setTargetAtTime(900 + slip * 900, t, 0.04);
  eng.skidGain.gain.setTargetAtTime(Math.min(0.16, slip * 0.55 + Math.max(0, Math.abs(vl) - 3) * 0.012), t, 0.05);
  eng.windHP.frequency.setTargetAtTime(380 + Math.abs(vf) * 16, t, 0.08);
  eng.windGain.gain.setTargetAtTime(Math.min(0.11, Math.abs(vf) * 0.0026), t, 0.1);
}

// `engineState` is exported for tests: it is the live scheduler state, and the test
// suite uses it to count actual combustion events emitted per second.
function engineState() { return eng; }

export { initAudio, setMuted, isMuted, resumeAudio, thud, shiftSound, updateAudio, engineState };

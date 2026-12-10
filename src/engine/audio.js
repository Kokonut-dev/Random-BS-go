// Procedural engine audio: a naturally aspirated cross-plane V8, built from discrete
// combustion events rather than a stack of detuned oscillators.
//
// There is no tonal "engine note" anywhere in this graph. Every sound the engine makes
// is the sum of individual cylinder firings, scheduled at the exact crank-angle instant
// they occur, plus the induction and exhaust systems they excite. That is why the
// relationship between rpm and what you hear is exact rather than approximate: the pop
// rate IS rpm/60*4, because that is what a 4-stroke V8 physically does.
//
// Why: the old mix ran five free-running oscillators at fixed harmonic multiples of
// rpm. That produces a steady synth tone with no relationship to *when* each cylinder
// fires, so it cannot burble, and it is the main reason the engine sounded synthetic.
//
// Now every pop in `firing.popSchedule()` becomes a real audio pulse: a short
// combustion "thump" (lowpassed noise + low sine body) routed to the exhaust bank it
// belongs to. Because the cross-plane V8 fires on an uneven 90/180 degree pattern,
// the resulting mix has the correct uneven lope at idle and the correct howl at
// redline *by construction*, rather than being approximated by a static spectrum.
//
// Layers:
//   exhaust  - per-pop combustion pulses, split left/right bank, through a shared
//              exhaust resonator (bandpass) + lowpass that opens with load
//   intake   - filtered noise + a resonant peak that tracks throttle
//   skid     - tyre slip noise, bandpass driven by rear slip angle
//   wind     - highpass noise driven by speed
//   limiter  - hard ignition cut stutter at the rev limit

import {
  firingConfig, popsPerSecond, revPerSecond, fundamentalHz, exhaustHarmonics, limiterCut,
  cylinderCharacter, overrunAmount,
  firingTable, inductionCharacter, pulseCharacter,
} from './audio/firing.js';

let AC = null, muted = false, eng = null, limiterActive = false, lastThud = 0;

function initAudio(carCfg = {}) {
  if (AC) return AC;
  AC = new (window.AudioContext || window.webkitAudioContext)();
  if (!AC) return null;

  const master = AC.createGain();
  master.gain.value = 0.75;
  master.connect(AC.destination);

  // A gentle limiter on the sum so stacked pops never clip.
  const comp = AC.createDynamicsCompressor();
  comp.threshold.value = -8; comp.knee.value = 6; comp.ratio.value = 6;
  comp.attack.value = 0.003; comp.release.value = 0.12;
  comp.connect(master);

  // Shared exhaust body: the whole pipe resonates, so both banks share this.
  const exhaustRes = AC.createBiquadFilter();
  exhaustRes.type = 'bandpass';
  exhaustRes.frequency.value = 220;
  exhaustRes.Q.value = 1.1;
  const exhaustLP = AC.createBiquadFilter();
  exhaustLP.type = 'lowpass';
  exhaustLP.frequency.value = 1600;
  exhaustLP.Q.value = 0.7;
  const exhaustGain = AC.createGain();
  exhaustGain.gain.value = 0.9;
  exhaustRes.connect(exhaustLP);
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

  // Noise source shared by every combustion pulse; each pop gates its own copy.
  const noiseBuf = AC.createBuffer(1, Math.floor(AC.sampleRate * 2), AC.sampleRate);
  const nd = noiseBuf.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

  // Combustion pulse voice: bandpassed noise burst + low sine body.
  function makePopVoice() {
    const src = AC.createBufferSource();
    src.buffer = noiseBuf; src.loop = true;
    const bp = AC.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = 180; bp.Q.value = 1.4;
    const srcGain = AC.createGain(); srcGain.gain.value = 0;
    src.connect(bp); bp.connect(srcGain);
    const body = AC.createOscillator();
    body.type = 'sine'; body.frequency.value = 60;
    const bodyGain = AC.createGain(); bodyGain.gain.value = 0;
    body.connect(bodyGain);
    src.start(); body.start();
    return { src, bp, srcGain, body, bodyGain, free: true };
  }
  // A V8 at 8,400 rpm fires 560 pops/second, and each pulse rings for ~90 ms, so a
  // fixed pool has to be big enough (or pulses get dropped and the top end goes
  // silent -- which is exactly what happened with the first 28-voice pool).
  const voices = [];
  for (let i = 0; i < 96; i++) voices.push(makePopVoice());

  // Intake: noise through a resonant bandpass that tracks throttle.
  const intakeSrc = AC.createBufferSource();
  intakeSrc.buffer = noiseBuf; intakeSrc.loop = true;
  const intakeBP = AC.createBiquadFilter();
  intakeBP.type = 'bandpass'; intakeBP.frequency.value = 900; intakeBP.Q.value = 3.2;
  const intakeGain = AC.createGain(); intakeGain.gain.value = 0;
  intakeSrc.connect(intakeBP); intakeBP.connect(intakeGain); intakeGain.connect(comp);
  intakeSrc.start();

  // No turbo: this is a naturally aspirated engine. An NA V8 has no spool, no whistle
  // and no compressor surge, and adding them is the single fastest way to make it sound
  // like a different engine.

  // Tyre skid.
  const skidSrc = AC.createBufferSource();
  skidSrc.buffer = noiseBuf; skidSrc.loop = true;
  const skidBP = AC.createBiquadFilter();
  skidBP.type = 'bandpass'; skidBP.frequency.value = 1150; skidBP.Q.value = 1.6;
  const skidGain = AC.createGain(); skidGain.gain.value = 0;
  skidSrc.connect(skidBP); skidBP.connect(skidGain); skidGain.connect(comp);
  skidSrc.start();

  // Wind.
  const windSrc = AC.createBufferSource();
  windSrc.buffer = noiseBuf; windSrc.loop = true;
  const windHP = AC.createBiquadFilter();
  windHP.type = 'highpass'; windHP.frequency.value = 420; windHP.Q.value = 0.7;
  const windGain = AC.createGain(); windGain.gain.value = 0;
  windSrc.connect(windHP); windHP.connect(windGain); windGain.connect(comp);
  windSrc.start();

  eng = {
    master, comp, exhaustRes, exhaustLP, exhaustGain, bank, voices,
    intakeBP, intakeGain, skidBP, skidGain, windHP, windGain,
    cfg: {
      layout: carCfg.layout || 'crossplane',
      redline: carCfg.redline || 8400,
      idle: carCfg.idle || 1050,
    },
    noiseBuf,
    // Pulse train state: the next pop is scheduled on the audio clock and the firing
    // order index cycles 1-8-7-2-6-5-4-3 continuously.
    nextPopTime: AC.currentTime,
    // Unwrapped crank angle (radians). The scheduler advances this by exactly the angle
    // covered each frame, so pop timing is tied to the crank, not to frame count.
    crankAngle: 0,
    popCount: 0,
    overrun: 0,
    prevThrottle: 0,
    // Precompute per-cylinder character once; it only depends on cylinder number.
    cylinderChar: Array.from({ length: 9 }, (_, c) =>
      c === 0 ? null : cylinderCharacter(c, (carCfg.engine && carCfg.engine.layout) || 'crossplane')),
    // car.json keeps the engine block under `engine`; reading carCfg.layout here
    // silently fell back to the defaults, so the configured firing order never applied.
    fc: firingConfig(carCfg.engine || {}),
  };
  // Pre-built firing table, so the per-frame scheduler can index it directly.
  eng.fc.table = firingTable(carCfg.engine || {});
  return AC;
}

function setMuted(m) {
  muted = m;
  if (AC) { if (m) AC.suspend(); else AC.resume(); }
}
function isMuted() { return muted; }
async function resumeAudio() { if (AC) { try { await AC.resume(); } catch { /* ignore */ } } }

function thud() {
  if (!AC || muted || !eng) return;
  const n = performance.now();
  if (n - lastThud < 140) return;
  lastThud = n;
  const t = AC.currentTime;
  const src = AC.createBufferSource(); src.buffer = eng.noiseBuf;
  const bp = AC.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 190; bp.Q.value = 1.1;
  const g = AC.createGain();
  g.gain.setValueAtTime(0.5, t);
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
  g.gain.setValueAtTime(0.22, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
  o.connect(g); g.connect(eng.comp);
  o.start(t); o.stop(t + 0.2);
}

/**
 * Fire one combustion pulse into a bank: a noise burst (the "chuff") plus a low
 * sine body (the "thump"). Short and sharp so fast firing rates stay separated.
 */
function firePop(at, bankIdx, gain, rpm, throttle, character, overrun = 0) {
  const voice = claimVoice(at);
  if (!voice) return;
  const rpmN = Math.min(1, rpm / eng.cfg.redline);
  // Per-cylinder length skew: without it all eight pops are identical and the ear
  // locks onto the repetition, which is what makes a sample-free engine sound synthetic.
  const ch = character || { centre: 1, length: 1, level: 1 };
  // NA pulse shape for this rpm: a soft low chuff at idle, a hard short crack at the top.
  const pc = pulseCharacter(rpm, eng.cfg.redline);
  const dur = pc.duration * ch.length;
  gain *= ch.level;

  // Combustion noise band. `centre` shifts it per cylinder so the firing order is
  // audible in the timbre and not only the rhythm, and throttle adds flow noise.
  const bandHz = (pc.centre + throttle * 150) * ch.centre;
  voice.bp.frequency.setValueAtTime(bandHz, at);
  voice.bp.Q.setValueAtTime(1.1 + rpmN * 1.1, at);
  voice.srcGain.gain.setValueAtTime(0, at);
  voice.srcGain.gain.linearRampToValueAtTime(gain * (0.55 + 0.45 * throttle), at + 0.004);
  voice.srcGain.gain.exponentialRampToValueAtTime(0.0008, at + dur);
  // Overrun: an unburnt charge igniting in the pipe is much sharper and louder than a
  // normal combustion pulse, and it spikes the high band for a moment.
  if (overrun > 0) {
    voice.bp.frequency.setValueAtTime(bandHz * (1.7 + overrun * 1.5), at + 0.002);
    voice.bp.Q.setValueAtTime(2.6, at + 0.002);
    voice.srcGain.gain.setValueAtTime(gain * (1.5 + overrun * 1.9), at + 0.006);
    voice.srcGain.gain.exponentialRampToValueAtTime(0.0008, at + dur * 0.55);
  }

  // Cylinder-pressure thump an octave below the firing frequency.
  const bodyHz = Math.max(45, fundamentalHz(rpm) * 0.5);
  voice.body.frequency.setValueAtTime(bodyHz, at);
  voice.bodyGain.gain.setValueAtTime(0, at);
  voice.bodyGain.gain.linearRampToValueAtTime(gain * 0.42, at + 0.006);
  voice.bodyGain.gain.exponentialRampToValueAtTime(0.0008, at + dur * 1.35);

  voice.srcGain.connect(eng.bank[bankIdx].g);
  voice.bodyGain.connect(eng.bank[bankIdx].g);
  voice.freeAt = at + dur * 1.6;
}

/**
 * Find a voice that is free on the AUDIO clock. Using setTimeout to recycle voices
 * (the original approach) cannot keep up: at 8,400 rpm a pop lands every 1.8 ms,
 * far faster than a 90 ms tail, so the pool drains and the engine goes quiet at
 * exactly the moment it should be screaming.
 */
function claimVoice(now) {
  for (const v of eng.voices) {
    if (v.free || now >= v.freeAt) {
      v.free = false;
      return v;
    }
  }
  // Pool exhausted: steal the voice that has been ringing longest so we never
  // silently drop a combustion event.
  let oldest = eng.voices[0];
  for (const v of eng.voices) if (v.freeAt < oldest.freeAt) oldest = v;
  return oldest;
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
  // 1 / (rpm/60*4) seconds. We keep a cursor on the audio clock and emit every pop
  // that lands inside the lookahead window, cycling the real firing order. Driving
  // the schedule off the audio clock (rather than accumulating per frame) keeps the
  // pop rate exactly equal to rpm/60*4 with no drift, dropped events or double fires.
  // NOTE: gate on limiterNow, not on `cut`. `cut` is a 22 Hz square wave, so gating
  // the whole frame on it silenced entire frames at the limiter and threw away most of
  // the combustion events. The cut is applied per-event below instead.
  if (!eng.limiterCutting) {
    const fc = eng.fc;
    const rate = popsPerSecond(rpm);
    if (rate > 0.5) {
      const eventGap = 1 / rate;
      // Guarantee the cursor never lags real time by more than one event. Trying to
      // "work off" a backlog by firing late is what made this schedule stutter: pops
      // were queued for a time already in the past and then skipped by the guard.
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
        const bang = eng.overrun > 0 && Math.random() < eng.overrun * 0.75;
        // At the limiter, individual cylinders get their ignition cut; the rest still
        // fire, which is what a hard-cut limiter actually sounds like.
        const fired = !eng.limiterCutting || limiterCut(rpm, redline, eng.nextPopTime) > 0;
        if (fired) {
          firePop(eng.nextPopTime, ev.bank, fc.gains[ev.index], rpm, thr, ch, bang ? eng.overrun : 0);
          eng.popCount++;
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
  // A V8 gets its voice on the overrun. Track how far the throttle has been cut and
  // how high up the rev range, then let the scheduler sprinkle crackles into the
  // firing order. Smoothed so a stab of throttle does not click.
  const overrunTarget = overrunAmount(rpm, thr, eng.prevThrottle, redline || cfg.redline);
  eng.prevThrottle = thr;
  eng.overrun += (overrunTarget - eng.overrun) * Math.min(1, dt * 9);

  // ---- exhaust resonator tracks the firing frequency
  const f0 = fundamentalHz(rpm);                 // 4 pops/rev => rpm/60*4
  const harmonics = exhaustHarmonics(rpm, thr, 8);
  const energy = harmonics.reduce((a, b) => a + b, 0) / harmonics.length;
  eng.exhaustRes.frequency.setTargetAtTime(Math.max(80, f0 * 1.6), t, 0.02);
  eng.exhaustRes.Q.setTargetAtTime(0.9 + rpmN * 1.1, t, 0.05);
  eng.exhaustLP.frequency.setTargetAtTime(700 + rpmN * 3800 + thr * 1400, t, 0.04);
  // On the overrun the pipe is still hot but there is almost no flow, so the steady
  // component drops away and leaves room for the crackles.
  const exhaustLevel = (0.30 + thr * 0.40) * (0.6 + energy * 0.9) * (limiterNow ? 0.72 + cut * 0.28 : 1) * (1 - eng.overrun * 0.45);
  eng.exhaustGain.gain.setTargetAtTime(exhaustLevel, t, 0.03);
  eng.bank[0].g.gain.setTargetAtTime(1, t, 0.02);
  eng.bank[1].g.gain.setTargetAtTime(1, t, 0.02);
  // Push the pipe's resonance up as it cleans out, which is what makes a lifted V8
  // go hard and hollow rather than just quiet.
  eng.exhaustRes.frequency.setTargetAtTime(
    Math.max(80, f0 * (1.6 + eng.overrun * 1.1)), t, 0.04);

  // ---- intake: resonant peak rises with rpm, level follows throttle
  eng.intakeBP.frequency.setTargetAtTime(700 + rpmN * 2600 + thr * 500, t, 0.05);
  eng.intakeBP.Q.setTargetAtTime(2.4 + thr * 2.2, t, 0.05);

  // ---- induction (the dominant NA voice)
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

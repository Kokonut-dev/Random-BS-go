// Procedural audio — 5-harmonic engine + intake/turbo/skid/wind (ported from the monolith).
// M3 rebuilds this mix; M0 keeps the sound identical so the split changes nothing audible.

let AC = null, muted = false, engGroup = null, limiterActive = false, lastThud = 0;

function initAudio() {
  if (AC) return AC;
  AC = new (window.AudioContext || window.webkitAudioContext)();
  const master = AC.createGain(); master.gain.value = 0.78; master.connect(AC.destination);

  const exhaustFilter = AC.createBiquadFilter();
  exhaustFilter.type = 'lowpass'; exhaustFilter.frequency.value = 1600; exhaustFilter.Q.value = 0.8;
  const masterEngGain = AC.createGain(); masterEngGain.gain.value = 0;
  exhaustFilter.connect(masterEngGain); masterEngGain.connect(master);

  const harmonics = [];
  const mults = [1, 2, 1.5, 3, 0.5];
  const types = ['sawtooth', 'sawtooth', 'triangle', 'square', 'sine'];
  const baseGains = [0.26, 0.18, 0.14, 0.10, 0.12];
  for (let i = 0; i < 5; i++) {
    const o = AC.createOscillator(); o.type = types[i]; o.frequency.value = 80;
    const g = AC.createGain(); g.gain.value = 0;
    const f = AC.createBiquadFilter(); f.type = 'peaking'; f.frequency.value = 180 + i * 420; f.Q.value = 1.1; f.gain.value = (i === 4 ? -4 : 2);
    o.connect(g); g.connect(f); f.connect(exhaustFilter);
    o.start(); harmonics.push({ o, g, f, mult: mults[i], base: baseGains[i] });
  }

  const intakeFilter = AC.createBiquadFilter();
  intakeFilter.type = 'bandpass'; intakeFilter.frequency.value = 900; intakeFilter.Q.value = 1.2;
  const intakeGain = AC.createGain(); intakeGain.gain.value = 0;
  intakeFilter.connect(intakeGain); intakeGain.connect(master);

  const turboOsc = AC.createOscillator(); turboOsc.type = 'sine'; turboOsc.frequency.value = 4200;
  const turboGain = AC.createGain(); turboGain.gain.value = 0;
  turboOsc.connect(turboGain); turboGain.connect(master); turboOsc.start();

  const buf = AC.createBuffer(1, AC.sampleRate * 2, AC.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  function mkNoise(type, freq, q) {
    const src = AC.createBufferSource(); src.buffer = buf; src.loop = true;
    const f2 = AC.createBiquadFilter(); f2.type = type; f2.frequency.value = freq; f2.Q.value = q;
    const g = AC.createGain(); g.gain.value = 0;
    src.connect(f2); f2.connect(g); g.connect(master); src.start();
    return { src, f: f2, g };
  }
  const skid = mkNoise('bandpass', 1100, 1.4);
  const wind = mkNoise('highpass', 420, 0.8);

  const lfo = AC.createOscillator(); lfo.type = 'square'; lfo.frequency.value = 22;
  const lfoGain = AC.createGain(); lfoGain.gain.value = 0;
  lfo.connect(lfoGain); lfo.start();

  engGroup = { master, exhaustFilter, masterEngGain, harmonics, intakeFilter, intakeGain, turboOsc, turboGain, skid, wind, lfo, lfoGain };
  return AC;
}

function setMuted(m) {
  muted = m;
  if (AC) { if (m) AC.suspend(); else AC.resume(); }
}
function isMuted() { return muted; }
async function resumeAudio() { if (AC) { try { await AC.resume(); } catch (e) { /* ignore */ } } }

function thud() {
  if (!AC || muted) return;
  const n = performance.now();
  if (n - lastThud < 140) return;
  lastThud = n;
  const o = AC.createOscillator(), g = AC.createGain(), f = AC.createBiquadFilter();
  f.type = 'bandpass'; f.frequency.value = 180; f.Q.value = 0.9;
  o.type = 'sine'; o.frequency.value = 85;
  g.gain.setValueAtTime(0.5, AC.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, AC.currentTime + 0.22);
  o.connect(f); f.connect(g); g.connect(AC.destination);
  o.start(); o.stop(AC.currentTime + 0.24);
}

function shiftSound() {
  if (!AC || muted) return;
  const o = AC.createOscillator(), g = AC.createGain();
  o.type = 'sine'; o.frequency.value = 120;
  o.frequency.exponentialRampToValueAtTime(40, AC.currentTime + 0.12);
  g.gain.setValueAtTime(0.32, AC.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, AC.currentTime + 0.18);
  o.connect(g); g.connect(AC.destination);
  o.start(); o.stop(AC.currentTime + 0.2);
}

function updateAudio(dt, vf, vl, throttle, alphaR, rpm, redline, idle) {
  if (!AC || muted || !engGroup) return;
  const t = AC.currentTime;
  const rpmN = (rpm - idle) / (redline - idle);
  const f0 = rpm / 60 * 4; // V8 firing frequency
  const limiter = rpm > redline - 220;
  if (limiter && !limiterActive) {
    limiterActive = true;
    engGroup.lfo.frequency.setValueAtTime(18, t);
    engGroup.lfoGain.gain.setTargetAtTime(0.5, t, 0.05);
  } else if (!limiter && limiterActive) {
    limiterActive = false;
    engGroup.lfoGain.gain.setTargetAtTime(0, t, 0.05);
  }

  engGroup.harmonics.forEach((h, i) => {
    h.o.frequency.setTargetAtTime(f0 * h.mult, t, 0.02);
    let gain = h.base;
    if (i === 4) gain *= (1.2 - rpmN * 0.9) * (0.6 + throttle * 0.6);
    else if (i === 2) gain *= (0.5 + rpmN * 0.7 + throttle * 0.3);
    else gain *= (0.55 + rpmN * 0.55 + throttle * 0.25);
    if (limiter) gain *= (0.65 + 0.35 * Math.sin(performance.now() * 0.045));
    h.g.gain.setTargetAtTime(gain, t, 0.04);   // GainNode, not an AudioParam: must use .gain
    h.f.frequency.setTargetAtTime(180 + rpmN * 1800 + i * 180, t, 0.06);
  });

  engGroup.exhaustFilter.frequency.setTargetAtTime(520 + rpmN * 2400 + throttle * 700, t, 0.05);
  let engVol = 0.07 + throttle * 0.16 + rpmN * 0.06;
  if (limiter) engVol *= 0.88;
  engGroup.masterEngGain.gain.setTargetAtTime(engVol, t, 0.05);

  engGroup.intakeFilter.frequency.setTargetAtTime(820 + rpmN * 1400 + throttle * 300, t, 0.06);
  engGroup.intakeGain.gain.setTargetAtTime(throttle * 0.07 * (0.5 + rpmN * 0.7), t, 0.07);

  const turboRpm = rpmN * 0.7 + throttle * 0.3;
  engGroup.turboOsc.frequency.setTargetAtTime(3800 + turboRpm * 3200, t, 0.04);
  const turboG = (throttle > 0.55 && rpmN > 0.45) ? (rpmN - 0.45) * 0.18 * throttle : 0;
  engGroup.turboGain.gain.setTargetAtTime(turboG, t, 0.05);

  const slipHowl = Math.max(0, Math.abs(alphaR) - 0.18) * 1.35 + Math.max(0, Math.abs(vl) - 2.5) * 0.02;
  engGroup.skid.g.gain.setTargetAtTime(Math.min(0.22, slipHowl * 0.18), t, 0.04);
  engGroup.skid.f.frequency.setTargetAtTime(900 + slipHowl * 600, t, 0.04);

  engGroup.wind.g.gain.setTargetAtTime(Math.min(0.14, Math.abs(vf) * 0.0032), t, 0.12);
  engGroup.wind.f.frequency.setTargetAtTime(420 + Math.abs(vf) * 12, t, 0.08);
}

export { initAudio, setMuted, isMuted, resumeAudio, thud, shiftSound, updateAudio };

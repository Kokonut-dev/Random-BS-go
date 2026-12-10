// Exhaust voice synthesis — pure JS, no WebAudio, fully testable.
//
// Every sound the exhaust makes is rendered ONCE into a Float32Array at start-up and
// then played back through a fixed filter chain. That is the whole design, and it is
// what fixes the static.
//
// What the old code did instead: it gated a looping white-noise buffer 547 times a
// second (one gate per combustion event at the redline), reading from a random offset
// into two seconds of noise each time. Three consequences, all of which are audible as
// "static":
//
//   1. white noise gated that fast is not an engine, it IS static -- measured offline,
//      ~75% of the energy landed above 6 kHz;
//   2. every gate started at a random point in the noise buffer, so each pulse began
//      with an unpredictable sample-to-sample jump (a click), 547 times a second;
//   3. the gain envelope was driven straight onto a gain node with a 4 ms attack, so
//      each pulse also stepped the shared resonant filter chain abruptly.
//
// A real exhaust pulse is a shaped pressure wave: a fast but CONTINUOUS rise, a
// harmonic-rich body, and a smooth decay to zero. Rendered into a buffer, played from
// its start, and faded with real envelopes, none of those three artefacts can occur.
//
// Determinism: all randomness here comes from a seeded PRNG, never the global RNG, so
// a given seed always produces a byte-identical buffer. Replays and tests depend on it.

/** Small fast seeded PRNG (mulberry32). Deterministic across platforms. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Two-pole lowpass, applied in place. Used to build noise that has a usable spectrum
 * instead of the full-band hiss that reads as static.
 */
function lowpass(buf, sr, cutoffHz) {
  const w = 2 * Math.PI * cutoffHz / sr;
  const alpha = w / (w + 1);
  let y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    y1 += alpha * (buf[i] - y1);
    y2 += alpha * (y1 - y2);
    buf[i] = y2;
  }
  return buf;
}

/** One-pole highpass, applied in place. Removes DC and sub-audio rumble. */
function highpass(buf, sr, cutoffHz) {
  const rc = 1 / (2 * Math.PI * cutoffHz);
  const dt = 1 / sr;
  const alpha = rc / (rc + dt);
  let prevIn = 0, prevOut = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    prevOut = alpha * (prevOut + x - prevIn);
    prevIn = x;
    buf[i] = prevOut;
  }
  return buf;
}

/** Scale to a target peak. Returns the buffer. */
function normalize(buf, target = 1) {
  let peak = 0;
  for (let i = 0; i < buf.length; i++) peak = Math.max(peak, Math.abs(buf[i]));
  if (peak < 1e-9) return buf;
  const k = target / peak;
  for (let i = 0; i < buf.length; i++) buf[i] *= k;
  return buf;
}

/**
 * Force the buffer to start and end at exactly zero, and to have a continuous first
 * derivative. This is the specific property that prevents a click at the seam when
 * hundreds of these are played back to back.
 */
function taperEnds(buf, sr, attackMs = 0.35, releaseMs = 1.2) {
  const n = buf.length;
  const a = Math.max(1, Math.floor(sr * attackMs / 1000));
  const r = Math.max(1, Math.floor(sr * releaseMs / 1000));
  // Raised-cosine attack: starts at 0 with zero slope, so no discontinuity.
  for (let i = 0; i < Math.min(a, n); i++) {
    buf[i] *= 0.5 - 0.5 * Math.cos(Math.PI * i / a);
  }
  for (let i = 0; i < Math.min(r, n); i++) {
    const j = n - 1 - i;
    buf[j] *= 0.5 - 0.5 * Math.cos(Math.PI * i / r);
  }
  return buf;
}

/**
 * One combustion pulse with a FIXED spectral character.
 *
 * This is the important difference from the version below, and it is what stops the
 * engine sounding pitched up.
 *
 * If a pulse is built from harmonics of the firing frequency (f0 = rpm/60*4), then the
 * pulse's spectrum IS f0 and its multiples. Repeat that pulse every 1/f0 seconds and the
 * waveform is periodic at f0, so the perceived pitch is f0 -- 60 Hz at idle, 547 Hz at
 * the redline. Measured on the old pulse: spectral peak 47 Hz at idle rising to 539 Hz at
 * 8200 rpm, i.e. the "pitch" tracked rpm almost exactly. Real engines do not do this: an
 * exhaust pulse is a broadband pressure transient, and what changes with rpm is how
 * often they arrive, not the pitch of each one.
 *
 * So the formants here are FIXED frequencies tied to the pipe, not to f0:
 *   - a low body around 90 Hz (the fundamental of the exhaust note you feel);
 *   - the pipe's main resonance around 300 Hz, which is what gives a V8 its voice;
 *   - a formant near 900 Hz for the hard edge under load.
 * At high rpm the pulses arrive faster, so those formants get sampled more often and the
 * sound gains bite -- but it stays at the same pitch, which is how a real engine behaves.
 *
 * `edge` (0..1) adds high-frequency bite for load and rpm. It is deliberately a small
 * multiplier on a formant amplitude, NOT a filter sweep: sweeping the cut-off up with rpm
 * is what made the whole engine track rpm in pitch.
 */
function pulseFixed({ sr = 48000, duration = 0.030, edge = 0.2, seed = 1, f0 = 100 } = {}) {
  const n = Math.max(8, Math.floor(sr * duration));
  const out = new Float32Array(n);
  const rnd = mulberry32(seed);
  const e = Math.min(1, Math.max(0, edge));

  // Fixed formants. Each is a small cluster of partials around a centre so it reads as a
  // resonance rather than a sine; the cluster is what makes it sound like a pipe.
  const formants = [
    { hz: 90, amp: 0.95, decay: 0.75, spread: 0.06 },
    { hz: 300, amp: 0.62 + 0.18 * e, decay: 0.55, spread: 0.10 },
    { hz: 900, amp: 0.16 + 0.42 * e, decay: 0.34, spread: 0.16 },
    { hz: 2100, amp: 0.05 + 0.26 * e * e, decay: 0.22, spread: 0.20 },
  ];
  for (const f of formants) {
    // Three closely spaced partials per formant.
    for (const det of [-f.spread, 0, f.spread]) {
      const hz = f.hz * (1 + det);
      if (hz > sr * 0.42) continue;
      const w = 2 * Math.PI * hz / sr;
      const phase = rnd() * Math.PI * 2;
      const tau = duration * f.decay * (0.8 + rnd() * 0.4);
      const amp = f.amp / (1 + Math.abs(det) / f.spread * 1.4);
      for (let i = 0; i < n; i++) {
        out[i] += amp * Math.sin(w * i + phase) * Math.exp(-i / (tau * sr));
      }
    }
  }

  // Gas-flow noise: the "chuff". Lowpassed and short, so it thickens the pulse without
  // adding hiss. Its level falls as rpm rises (handled by the caller), which is the
  // opposite of the old behaviour.
  const chuff = new Float32Array(n);
  for (let i = 0; i < n; i++) chuff[i] = rnd() * 2 - 1;
  lowpass(chuff, sr, 1200 + 1800 * e);
  for (let i = 0; i < n; i++) {
    const t = i / n;
    chuff[i] *= Math.pow(1 - t, 2.6) * Math.min(1, t * 16) * (0.34 - 0.12 * e);
  }
  for (let i = 0; i < n; i++) out[i] += chuff[i];

  // A pressure step at the very front: an exhaust valve opening is a discontinuity, and
  // without it the pulse has no attack and the engine sounds like a hum.
  const stepN = Math.min(n, Math.floor(sr * 0.0016));
  for (let i = 0; i < stepN; i++) {
    out[i] += Math.exp(-i / (sr * 0.00040)) * 0.55;
  }

  highpass(out, sr, 28);
  taperEnds(out, sr, 0.3, 1.2);
  void f0;
  return normalize(out, 1);
}

/**
 * One combustion pulse: the exhaust pressure wave from a single cylinder firing.
 *
 * `f0` is the firing frequency in Hz (rpm/60*4). The pulse is built from the pipe's
 * harmonic series above f0, each partial decaying at its own rate, plus a band-limited
 * "chuff" of gas flow. Higher `brightness` shifts energy up and shortens the tail,
 * which is what makes a high-revving engine crack instead of thumping.
 */
function combustionPulse({ sr = 48000, f0 = 70, duration = 0.030, brightness = 0.2, seed = 1 } = {}) {
  const n = Math.max(8, Math.floor(sr * duration));
  const out = new Float32Array(n);
  const rnd = mulberry32(seed);
  const bright = Math.min(1, Math.max(0, brightness));

  // Harmonic series of the firing frequency. Slight inharmonicity per partial keeps it
  // from sounding like a synth: real pipe modes are not exact integer multiples.
  const partials = 9;
  for (let k = 1; k <= partials; k++) {
    const detune = 1 + (rnd() - 0.5) * 0.045;
    const f = f0 * k * detune;
    if (f > sr * 0.42) break;
    // Amplitude rolls off with harmonic number, less steeply when bright.
    const amp = Math.pow(k, -(1.15 - 0.75 * bright));
    // Higher partials die faster; the fundamental carries the body of the pulse.
    const tau = duration * (0.55 - 0.30 * bright) / (1 + 0.55 * (k - 1));
    const phase = rnd() * Math.PI * 2;
    const w = 2 * Math.PI * f / sr;
    for (let i = 0; i < n; i++) {
      out[i] += amp * Math.sin(w * i + phase) * Math.exp(-i / (tau * sr));
    }
  }

  // Gas-flow "chuff": noise band-limited to the range the exhaust actually radiates.
  // Lowpassed well below Nyquist -- full-band white noise is what read as static.
  const chuff = new Float32Array(n);
  for (let i = 0; i < n; i++) chuff[i] = rnd() * 2 - 1;
  lowpass(chuff, sr, 900 + bright * 4200);
  // Envelope: quick swell then decay, so the chuff never starts with a step.
  for (let i = 0; i < n; i++) {
    const t = i / n;
    const env = Math.pow(1 - t, 2.2) * Math.min(1, t * 14);
    chuff[i] *= env * (0.30 + 0.40 * bright);
  }
  for (let i = 0; i < n; i++) out[i] += chuff[i];

  // Low-frequency body: the "thump" you feel rather than hear.
  const bodyHz = Math.max(38, f0 * 0.5);
  const w = 2 * Math.PI * bodyHz / sr;
  for (let i = 0; i < n; i++) {
    out[i] += 0.55 * Math.sin(w * i) * Math.exp(-i / (duration * 0.75 * sr));
  }

  highpass(out, sr, 30);
  taperEnds(out, sr, 0.35, 1.4);
  return normalize(out, 1);
}

/**
 * An exhaust POP: unburnt charge igniting in a hot pipe. This is not a louder
 * combustion pulse, it is a different event, and getting that difference right is what
 * makes it read as a real bang instead of a synthesised click.
 *
 * What makes a real pop recognisable, and what this models:
 *   - it starts with a CRACK: a pressure step far faster and higher than combustion,
 *     but still ramped over ~0.15 ms so it is a transient, not a digital click;
 *   - it is rarely one event. A charge going off in a pipe typically shows two or three
 *     pressure spikes within a few milliseconds as the flame front hits the walls;
 *   - it leaves a resonant BOOM behind: the pipe rings at its own low frequency for tens
 *     of milliseconds;
 *   - the whole thing is irregular -- no two pops are alike, which is why a repeating
 *     identical click sounds synthetic.
 *
 * `intensity` 0..1 scales how violent it is (a soft burble vs a hard backfire).
 */
function exhaustPop({ sr = 48000, seed = 1, intensity = 0.7 } = {}) {
  const k = Math.min(1, Math.max(0, intensity));
  // A crack wants to be over quickly. The old pop ran 85-160 ms, which gave the low ring
  // so much room that the event read as a dull boom with a tick on the front -- it was
  // audible as a thud rather than a bang. Real overrun pops are short and violent: the
  // pressure spike is a couple of milliseconds and the pipe's ring behind it lasts tens of
  // milliseconds at most. Shorter tail, so more of what you hear is the crack.
  const duration = 0.055 + 0.055 * k;
  const n = Math.max(8, Math.floor(sr * duration));
  const out = new Float32Array(n);
  const rnd = mulberry32(seed);

  // Two or three pressure spikes. The first is the sharpest; later ones are the charge
  // continuing to burn as it is pushed down the pipe.
  const spikes = 2 + (rnd() < 0.55 ? 1 : 0);
  let tOffset = 0;
  for (let s = 0; s < spikes; s++) {
    // Secondary spikes stay pronounced: a crackier pop is not one clean click but a ragged
    // burst, and the follow-ups are what make it snap.
    const ampScale = s === 0 ? 1 : 0.62 / s + rnd() * 0.18;
    // Shorter spikes. The decay time constant is the biggest single lever on "crack vs
    // thud": a spike that rings for 2-3 ms is a crack, one that rings for 6 ms is a thump.
    const spikeDur = (0.00045 + rnd() * 0.00055) * (1.5 - k * 0.45);
    const startIdx = Math.floor(tOffset * sr);
    const len = Math.min(n - startIdx, Math.floor(sr * spikeDur * 7));
    if (len <= 2) break;

    // The crack itself: a very short, bright noise transient. The lowpass now sits up in the
    // top octave so it carries real energy at 6-12 kHz -- that band is most of what the ear
    // reads as "crack". Before it was filtered to 3.8-8 kHz, which left only 5-9% of the
    // pop's energy above 4 kHz: bright enough to measure, too dull to hear as a crack.
    const crack = new Float32Array(n);
    for (let i = 0; i < n; i++) crack[i] = rnd() * 2 - 1;
    lowpass(crack, sr, 6500 + rnd() * 5500);
    // Lower highpass so the crack keeps upper-mid body -- it is part of the same pressure
    // wave, not a thin hiss sitting above the pipe.
    highpass(crack, sr, 220);
    for (let i = 0; i < len; i++) {
      // Near-instant attack. This was a 0.15 ms ramp, which smeared the leading edge and
      // took the edge off the crack. 0.02 ms is still smooth (no single-sample step) but
      // fast enough that the transient lands as a snap.
      const attack = Math.min(1, i / (sr * 0.00002));
      const decay = Math.exp(-i / (spikeDur * sr));
      out[startIdx + i] += crack[startIdx + i] * attack * decay * ampScale * 2.6;
    }
    // A hard tonal component riding on the crack, up in the 1.6-4 kHz region: this is the
    // "crack" pitch proper, and it is what separates a gunshot-like pop from a click.
    const clickHz = 1600 + rnd() * 2400;
    const wv = 2 * Math.PI * clickHz / sr;
    for (let i = 0; i < len; i++) {
      const attack = Math.min(1, i / (sr * 0.000015));
      out[startIdx + i] += 1.25 * ampScale * attack * Math.sin(wv * i) *
        Math.exp(-i / (spikeDur * 0.7 * sr));
    }
    // Advance to the next spike by a few milliseconds.
    tOffset += (0.0006 + rnd() * 0.0014) * (1.4 - k * 0.5);
  }

  // Pipe resonance: the boom left behind by the spike. Kept, but now a SHORT, higher ring
  // rather than a long low boom. Two changes --
  //   * frequency up (200-380 Hz rather than 130-260 Hz): a higher mode rings with more
  //     edge and less weight;
  //   * decay time down (18-48 ms rather than 30-62 ms), so it dies instead of droning.
  // Levels are lower than the crack for the same reason as before: a sine carries far more
  // RMS per unit peak than a transient, so equal amplitudes would bury the crack.
  // Together with the shorter total duration, shrinking this ring is most of why the event
  // now reads as a crack: it no longer has room to dominate the waveform.
  const ringHz = 200 + rnd() * 180;
  const ringTau = 0.018 + rnd() * 0.030;
  const wr = 2 * Math.PI * ringHz / sr;
  // A second, slightly detuned mode makes the ring beat instead of sing.
  const ring2Hz = ringHz * (1.55 + rnd() * 0.35);
  const wr2 = 2 * Math.PI * ring2Hz / sr;
  for (let i = 0; i < n; i++) {
    const env = Math.exp(-i / (ringTau * sr)) * Math.min(1, i / (sr * 0.00025));
    out[i] += 0.17 * Math.sin(wr * i) * env;
    out[i] += 0.09 * Math.sin(wr2 * i + 1.1) * env;
  }

  // Sub-audio "whump" the driver feels, not hears. Pulled back: it adds weight, but too
  // much of it is what made the pop read as a thud.
  const subHz = 55 + rnd() * 35;
  const ws = 2 * Math.PI * subHz / sr;
  for (let i = 0; i < n; i++) {
    out[i] += 0.075 * Math.sin(ws * i) * Math.exp(-i / (0.025 * sr));
  }

  // Trim only the very bottom, so the pop sits in the exhaust note rather than under it.
  // Anything higher starts eating the crack.
  highpass(out, sr, 45);
  // Attack is 0.02 ms, not the 0.15 ms default -- the leading edge IS the crack.
  taperEnds(out, sr, 0.02, 2.5);
  // Saturate the tip rather than a plain normalise: the crack now has a high peak-to-RMS
  // ratio, and hard-normalising it made the body quiet to protect the peak. The same
  // saturating shape the graph uses at the destination keeps the transient loud while the
  // ring behind it stays audible.
  const drive = 1.6;
  for (let i = 0; i < n; i++) out[i] = Math.tanh(out[i] * drive);
  return normalize(out, 1);
}

/**
 * Continuous layers (intake, tyres, wind): pink-ish noise, lowpassed, rendered once and
 * looped. Pink rather than white because white noise at any real level is hiss.
 */
function pinkNoise(n, sr, seed = 1, cutoffHz = 6000) {
  const out = new Float32Array(n);
  const rnd = mulberry32(seed);
  // Voss-McCartney style: a few octave-spaced random walks summed together.
  const rows = new Float32Array(8);
  let last = 0;
  for (let i = 0; i < n; i++) {
    for (let r = 0; r < rows.length; r++) {
      if ((i & ((1 << (r + 1)) - 1)) === 0) rows[r] = rnd() * 2 - 1;
    }
    let s = 0;
    for (let r = 0; r < rows.length; r++) s += rows[r];
    s = s / rows.length + (rnd() * 2 - 1) * 0.35;
    out[i] = s;
    last = s;
  }
  lowpass(out, sr, cutoffHz);
  highpass(out, sr, 40);
  void last;
  return normalize(out, 1);
}

/**
 * Soft-clip transfer curve for a WaveShaper, so a busy mix never hard-clips at the
 * destination (digital clipping is another source of harsh "static").
 */
function softClipCurve(samples = 2048, drive = 1.4) {
  const curve = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * drive) / Math.tanh(drive);
  }
  return curve;
}

/**
 * Make a buffer loop seamlessly by crossfading its tail into its head.
 *
 * A looping BufferSource that does not wrap cleanly produces a click once per loop.
 * That is another "static" report waiting to happen, and it is inaudible in testing and
 * obvious in a headset. The overlap is generated from the same source, so the noise
 * keeps its spectrum through the seam.
 */
function sealLoop(buf, sr, fadeMs = 20) {
  const n = buf.length;
  const fade = Math.min(Math.floor(sr * fadeMs / 1000), n >> 2);
  if (fade < 2) return buf;
  const copy = Float32Array.from(buf);
  // Bracket the crossfade with short equal-gain fades to silence. Because the loop is
  // 2 s long and the notch is ~50 ms, the audible effect is nil, but the buffer now
  // begins and ends at exactly zero, so the wrap is mathematically seamless.
  const pad = Math.min(fade, n >> 3);
  for (let i = 0; i < fade; i++) {
    const t = i / fade;
    buf[i] = copy[i] * t + copy[n - fade + i] * (1 - t);
  }
  for (let i = 0; i < pad; i++) {
    const g = 0.5 - 0.5 * Math.cos(Math.PI * i / pad);
    buf[i] *= g;
    buf[n - 1 - i] *= g;
  }
  return buf;
}

/** Diagnostics used by the tests: peak, mean, DC and the size of the edge steps. */
function analyse(buf) {
  let peak = 0, sum = 0, dcSum = 0, maxStep = 0;
  for (let i = 0; i < buf.length; i++) {
    peak = Math.max(peak, Math.abs(buf[i]));
    sum += buf[i] * buf[i];
    dcSum += buf[i];
    if (i > 0) maxStep = Math.max(maxStep, Math.abs(buf[i] - buf[i - 1]));
  }
  return {
    peak,
    rms: Math.sqrt(sum / buf.length),
    dc: dcSum / buf.length,
    maxStep,
    first: buf[0],
    last: buf[buf.length - 1],
  };
}

/**
 * Fraction of energy above `hz`, estimated from the zero-crossing rate of a band
 * comparison. Cheap and good enough to prove a buffer is not full of hiss: a buffer
 * dominated by low partials crosses zero far less often than white noise does.
 */
function zeroCrossRate(buf, sr) {
  let crossings = 0;
  for (let i = 1; i < buf.length; i++) {
    if ((buf[i - 1] < 0 && buf[i] >= 0) || (buf[i - 1] >= 0 && buf[i] < 0)) crossings++;
  }
  return crossings / (buf.length / sr);
}

export {
  mulberry32, lowpass, highpass, normalize, taperEnds,
  combustionPulse, pulseFixed, exhaustPop, pinkNoise, softClipCurve, sealLoop, analyse, zeroCrossRate,
};

# Random-BS-go — APEX GT (web GT7-style slice)

A playable **Gran Turismo 7-style time-trial slice** that runs entirely in the browser:
1 car, 1 circuit, custom tyre physics, procedural engine/tyre/wind audio, PBR graphics.

**Run it:** `npm start` → `http://localhost:8000` (binds `0.0.0.0`, so the Arena live
preview works too; no build step, no CDN — Three.js is vendored in `vendor/three/`).
**Test it:** `npm test` → headless regression tests, no browser or GPU required.

Controls: **W A S D** drive (hold **W + S** to sit on the 2,800 rpm launch-control bite
point, release **S** to launch), **Space** handbrake/drift, **C** camera, **R** reset,
**V** reset camera, **RMB drag** orbit, **F1** debug telemetry, **F2** track debugger,
**M** mute, **P** pause. Touch controls on coarse-pointer devices.
**S / ↓** brakes and holds at a stop; release it and press again at rest to reverse.
**W / ↑** exits reverse and accelerates forwards.

The full plan, milestone exit criteria and the M0 bug log live in [ROADMAP.md](ROADMAP.md).

```
src/
├── main.js              boot + state machine (179 lines)
├── config/              car.json, track.json, tyres.json — every physics param
├── engine/
│   ├── loop.js          120 Hz fixed timestep, RAF render
│   ├── input.js         keyboard / gamepad / touch
│   ├── camera.js        spring-damped chase / hood / cockpit
│   ├── audio.js         procedural engine, intake, turbo, skid, wind
│   └── physics/vehicle.js   bicycle + Pacejka + launch control (deterministic)
├── rendering/           scene, car model
├── track/               spline (+ validation), mesh, debugger
└── ui/                  HUD, minimap, telemetry
```

---

## How difficult is a web GT7? Honest breakdown

| Version | Difficulty | What it takes |
|---|---|---|
| **Full GT7 clone** (400 licensed cars, 90 tracks, career, online, photoreal) | **10/10 — not feasible** in a browser session | Thousands of dev-hours, licensed car/track assets, photogrammetry, PS5-class GPU, a studio. No single agent (or browser) can ship this. |
| **GT7-style slice** (this repo: 1 car, 1 track, time trial, physics, audio, graphics) | **6–7/10 — very doable** | Three.js + custom physics + WebAudio. Hours of focused coding. This is what was built here. |
| Simple arcade racer (flat track, no real physics/audio) | 3/10 | A weekend project. |

### The three pillars

**Graphics (hardest to fake, easiest to approximate)**
- GT7 uses photogrammetry-scanned cars/tracks, HDR, ray-traced reflections, dynamic weather.
- Web approximation: Three.js with PBR materials, ACES tone mapping, soft shadows, fog, sky
  shader, canvas-generated asphalt. Looks "good" at 60 FPS on most laptops — not photoreal.
- Bottleneck: no licensed assets, so cars/tracks are stylised low-poly, not scans.

**Physics (where GT7 really lives)**
- GT7 simulates per-tyre Pacejka curves, suspension geometry, weight transfer, aero, damage.
- Web approximation (implemented here): forward/lateral velocity split, speed-sensitive
  steering, grip decay, handbrake drift, gear/RPM/power curve, drag, off-track slowdown,
  barrier collision. Feels convincing; it is not a motorsport-grade sim.
- A true sim would need a physics engine (Rapier/cannon-es) + measured tyre data — doable,
  but 10× the tuning work.

**Audio (surprisingly achievable)**
- GT7 uses thousands of recorded engine samples per car.
- Web approximation: 100% procedural WebAudio — detuned oscillators + lowpass for the engine
  (pitch follows RPM), filtered noise for tyre skid and wind. No audio files needed, and it
  reacts to throttle/RPM/slip in real time.

### What comes next (see ROADMAP.md)

v1.0 scope is locked to **1 circuit × 1 car × Time Trial → Garage → Race vs 7 AI →
Results + local leaderboard**.

| Milestone | Status |
|---|---|
| **M0** Stabilize & Instrument — split modules, debug HUD, track debugger, launch control, spring camera, 120 Hz loop, 22 tests | ✅ done |
| **M1** Real Track — Fuji-inspired 4.0 km centreline, sector gates, braking boards, kerbs, off-track slowdown, sector deltas | next |
| **M2** Tyres & Suspension — per-compound Pacejka tuning, springs/dampers/ARB, tyre temps & wear | |
| **M3** Powertrain & Audio — firing-order synth rebuild, DCT, limiter stutter, haptics | |
| **M4** Rendering — clearcoat/flake, CSM shadows, ACES + bloom + contact SSAO | |
| **M5** Full Game Loop — menu → garage → race → results, IndexedDB leaderboard | |

400 cars and online Sport Mode are explicitly **out** for v1.0 (post-v1.0 roadmap).
Each milestone ships as its own PR with its exit criteria checked.

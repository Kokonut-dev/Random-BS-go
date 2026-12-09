# Random-BS-go — APEX GT (web GT7-style slice)

A playable **Gran Turismo 7-style time-trial slice** that runs entirely in the browser:
1 car, 1 circuit, custom tyre physics, procedural engine/tyre/wind audio, PBR graphics.

**Run it:** `python3 -m http.server 8000 --bind 0.0.0.0` → open `http://localhost:8000`
(or use the Arena live preview). Controls: **WASD** drive, **Space** handbrake/drift,
**C** camera, **R** reset, **M** mute, **P** pause. Touch controls on mobile.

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

### What would come next (roadmap)
1. More cars (handling presets) + car select screen
2. Multiple tracks + track select, ghost laps
3. AI opponents / rolling starts
4. Weather + day/night cycle, headlights
5. Career mode, licences, tuning shop (the actual GT7 game loop)
6. Online leaderboards (needs a backend)

Each step is a similar-sized chunk of work to this slice. Steps 1–3 are realistic next
sessions; step 5–6 is where it stops being a "slice" and starts being a game.

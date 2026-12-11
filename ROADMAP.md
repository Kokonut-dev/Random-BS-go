# APEX GT — Project Roadmap to a Browser GT7

> **Status:** M0 (Stabilize & Instrument) — **complete**. M1 (Real Track) — **in progress: Laguna Seca is in, with elevation.**
> **Was (your report):** track reads as a circle, car won't move, camera awkward. That reset us to Phase 0.
> **Target (your picks):** “as close to PS5 GT7 as browser can do” + “full game loop now” on desktop/keyboard.
>
> **Run it:** `npm start` → `http://localhost:8000` · **Test it:** `npm test` (headless regression suite, no browser needed).

---

## Track and braking follow-up

Fixed and verified sequentially: track geometry first, then braking.

- **Track:** replaced the full-width red underlay with edge-only shoulders sharing
  the asphalt boundary. The centre paint now shares the asphalt tessellation, so
  differently triangulated layers cannot cross on graded bends. Start-line paint
  and apex kerbs follow the grade; braking boards, tyre stacks and F2 overlays
  follow local elevation. Corrected the gantry poles' double-rotated positions.
  Geometry/raycast regressions check the whole lap and both actual ground layers,
  not only the ground-height helper. The existing lowered flat ground is retained;
  this is not a new terrain system.
- **Brakes:** one force/load solve now uses the actual transient per-wheel loads,
  load sensitivity and current surface grip. Front bias is a fixed hydraulic
  fraction (default 74%, replacing the old 55% input to an adaptive split).
  Engine braking uses the rear tyre budget. Friction-ellipse limits apply after
  relaxation and slide recovery as well as to the steady-state forces.
  Release clears hydraulic usage; static friction stops and holds without reverse
  thrust or fictitious braking weight transfer. Reverse still uses S, but requires
  a fresh press at rest after stopping. Slope gravity is projected onto car heading.
- **Validation:** regression coverage includes first-frame grass braking, release,
  forward/reverse stops, deliberate reverse selection, hydraulic bias, hill holding,
  per-axle transient force budgets and timestep consistency. At 120 Hz, straight,
  level 100–0 km/h checks on the default medium tyre give approximately **2.23 s /
  30.8 m on asphalt** and **6.73 s / 92.0 m on grass**. These are model results,
  not claims of measured real-car fidelity. GPU visual validation remains manual.

---

## 0) Diagnosis — why we are here before we add anything

| Complaint | Root cause in `index.html` (single 62k file) | Verdict after instrumenting |
|---|---|---|
| Track is a circle | 14 ctrl pts, near-uniform radii (CV 9.7%), no debug overlay at low cam height | **Partly true, deferred to M1.** Geometry is a club-circuit oval, not a circle; validation now proves it (`minDist 20.0 m`, curvature has a hairpin). The real 4.0 km Fuji-inspired layout lands in M1. |
| Car won't move | Report blamed drivetrain stall (`wheelDerivedRpm` tied to `vf`, `engineForce` capped by `maxRearLong`) | **Wrong.** Longitudinal path launched fine in isolation (0–60 in 3.03 s). The car *did* move — then spun itself off the road at ~2 m/s because of an **inverted lateral-force sign**, and the wall/off-track scrub killed the rest. Fixed in M0. |
| Camera awkward | Lerp with no look-ahead, FOV tied to speed only, no orbit/reset | **True**, plus it was chasing a car that wouldn't track straight. Spring camera + look-ahead + orbit/reset now in. |
| “Everything trash” | Monolith file, no tests, no telemetry, can't bisect bugs | **True, and the root cause of the other three.** Split done; the inverted sign survived because nothing could test it. |

**Lesson:** We cannot keep overwriting one huge `index.html`. We need modules we can test in isolation — and the tests have to *drive* the car, not just call functions, or an unstable equilibrium looks stable.

---

## Product definition — what “VERY realistic” means for web

GT7's pillars (from Polyphony patch notes 1.31–1.71 + our earlier research):

- **Tyres:** Pacejka Magic Formula per tyre, heating/wear, slip-ratio sensitive, Grip Reduction “Real” off-track.
- **Suspension:** Spring/mass/damper geometry, anti-roll bars, ride height & weight transfer (braking stability).
- **Steering:** Car-specific geometry, Ackermann, damper attenuation.
- **Powertrain:** Per-car torque curves, partial-throttle, engine-brake, gear-dependent final drive, LSD.
- **Assists:** TCS/ABS/Countersteer as overlays, not cheats.
- **Presentation:** Scanned-car materials (clearcoat/metal flake), HDR + ACES, shadows, day/night, rain/aquaplaning.

Browser reality check (from Phase research):

- No PS5 GPU → no photogrammetry scans, no ray-traced reflections. We fake with PBR + IBL probes + SSAO.
- No native tyre data → we author Pacejka params per compound (Soft/Med/Hard) and tune to telemetry.
- WebAudio can be close (multi-osc firing order + waveguide) — it was just tuned badly last pass (thin “buzzy” mix, no load-dependent filtering). Rebuilding the mix is cheap.

**Scope lock for v1.0 (GT7-like, not GT7 clone):**

> **1 circuit (Fuji-inspired: long straight + hairpin + S-curves, 4.0 km) × 1 car (GT3-class RWD coupe, 550 hp) × Time Trial → Garage tuning → Race vs 7 AI → Results + local leaderboard.**
>
> 400 cars / online Sport Mode are explicitly *out* for v1.0. We earn realism depth over breadth.

---

## Architecture — break the monolith

```
/
├── index.html            # thin shell, imports `src/main.js`
├── src/
│   ├── main.js           # boot, asset preload, state machine
│   ├── config/           # car.json, track.json, tyres.json (no hardcoding)
│   ├── engine/
│   │   ├── loop.js       # fixed-timestep (120 Hz physics, RAF render)
│   │   ├── input.js      # keyboard/gamepad/wheel (Gamepad API + deadzones)
│   │   ├── camera.js     # spring-damped chase/hood/cockpit + orbit + shake
│   │   ├── physics/      # per-tyre MF, suspension, aero, drivetrain
│   │   ├── audio/        # firing-order synth, turbo, tyres, Doppler
│   │   └── ai/           # racing line + PID + overtaking
│   ├── rendering/        # scene, materials, post (Bloom/SSAO), shadows
│   ├── track/            # spline + mesh + collider + minimap + sectors
│   └── ui/               # menu, garage, HUD, results (HTML/CSS, not canvas)
├── assets/               # glTF cars, HDR probes, tyre textures (future, not now)
└── tests/
    ├── physics.test.js   # slip curves, launch, hairpin g-load (headless)
    └── replay.test.js    # deterministic input → position snapshots
```

Why: Each engine/* module gets a unit test we can run with `node`. No more “everything breaks and we can't tell what.”

Renderer stack stays Three.js 0.160 + RoomEnvironment (no external HDR download to keep offline parity with Arena).

---

## Milestones — sequential, each shippable and testable in isolation

### M0 — Stabilize & Instrument ✅ DONE
*Goal: prove the car moves on a track that is not a circle.*

- [x] Split `index.html` into `src/*` skeleton (1,224-line monolith → thin shell + 15 modules, largest 256 lines).
- [x] Add **Debug HUD**: `vf/km/h`, `rpm`, `gear`, `slip angles`, `FyF/FyR`, `onTrackDist`, `camMode`, FPS; toggle with `F1`.
- [x] Add **Track debugger**: overlay control points, Frenet normals, curvature heatmap, self-intersection test (fails build if `ROAD_W` overlap).
- [x] Replace broken launch: clutch bite point 2,800 rpm + launch control (throttle held → rpm holds, release → impulse). Unit test: 0→60 in <4.5 s → **measured 3.33 s**.
- [x] Fix camera: spring-damper (`stiffness/damping/mass`) + look-ahead on curvature; orbit with RMB-drag; reset with `V`.
- [x] Fixed-timestep loop: physics @ 120 Hz, render @ RAF, no `dt`-dependent steering.
- **Exit criteria:** ✅ car launches from standstill (0→69 km/h in the live loop), ✅ completes a lap on the non-circular debug track (41.7 s autopilot lap, 881 m), ✅ telemetry HUD matches expectations (verified headlessly against the real game loop).

#### M0 bug log — what the instrumentation actually found

Instrumenting first was the point: three of the four reported symptoms were **not** where the report said they were.

| Bug | Symptom | Root cause | Fix + regression test |
|---|---|---|---|
| **Inverted lateral force sign** | Car snapped sideways and spun with **zero steering input** at ~2 m/s; “car won't move” / “camera awful” were downstream of a car that wouldn't drive straight | `yawMoment = FyF·a − FyR·b` paired with `vl += (FyF+FyR)/m·dt` made every rear slip angle a *positive feedback loop* (unstable equilibrium — fine at a mathematically perfect straight, spirals from any perturbation) | Sign-consistent model (`latForce = −(FyF+FyR)`, `yaw = −FyF·a + FyR·b`) + 3 tests: straight-line no-yaw, yaw-disturbance self-damps, steering direction |
| **Compound `mu` never reached cornering** | Soft/Medium/Hard all cornered at ~1.0 g while `tyres.json` promised `mu 1.36–1.48`; car felt like a road car, not GT3 | Lateral path hard-coded `muFront = 1.0`; `tyreCfg.mu` only scaled *longitudinal* traction | Compound grip applied to the Pacejka lateral path → **1.39–1.61 g**, compounds now order correctly (soft > medium > hard) + test |
| **GainNode treated as an AudioParam** | Whole engine/tyre/wind mix throws `setTargetAtTime is not a function` on the first audio frame → silence | `h.g.setTargetAtTime(gain, …)` called on a `GainNode` instead of `h.g.gain`; `h.f.frequency` was fine, so it looked like a typo in one line | `h.g.gain.setTargetAtTime` + limiter LFO gain actually driven + audio test that runs `updateAudio` on a fake `AudioContext` |
| **`npm test` was broken** | `node --test tests/` → `Cannot find module '/repo/tests'` | Node 22 rejects a bare directory for `--test` | Explicit file list in `package.json` |
| **Telemetry gaps** | Debug HUD had no g-meter; `latAccel` returned `undefined` | Fields computed on `state` but never added to the `stepVehicle` return object | `latAccel`/`longAccel` exported + test |

**Test suite:** 22 tests across 4 files, all green, none needing a GPU or a browser:
`physics` (torque, Pacejka, Ackermann, launch, launch control, weight transfer, straight-line stability ×2, steering direction, cornering grip, telemetry, determinism) · `track` (validation, length, non-circularity, nearest-point) · `replay` (deterministic snapshots, no-stall travel) · `boot` (**import graph**, **DOM ids**, **audio graph**, **live loop**: boots real `main.js`, clicks START, drives with synthetic key events, asserts D → +yaw).

#### Offline / preview parity

Three.js was loaded from a jsDelivr CDN, so the game died whenever the CDN was blocked (including sandboxed previews). Three.js 0.160.0 and `RoomEnvironment` are now **vendored** in `vendor/three/` (MIT, see `vendor/README.md`); the import map points at local files and `src/**` imports are unchanged. `tests/support/` maps the same specifiers for Node and stubs only `THREE.WebGLRenderer`, so the headless tests exercise the real scene graph.

### M1 — Real Track (the “not a circle” milestone)
*Goal: a circuit you can read like GT7.*

- [x] **WeatherTech Raceway Laguna Seca, 3.602 km, counter-clockwise, 11 turns.** Planform traced from the circuit map and fitted to the published length; tight corners relaxed to a drivable radius. (Fuji was the original pick; Laguna Seca has more character and a signal-corner elevation change.)
- [x] **Elevation:** 55 m total, authored as eased reference points, applied to physics as gravity along the slope (a climb costs speed, the Corkscrew drop gives it back) and to the mesh, camera and car pitch.
- [ ] Sector gates (3 sectors) + braking boards (150/100/50) + kerbs only on inside apexes + Armco with correct offset. *(kerbs and Armco exist and now follow the hill; boards are still at the old hairpin fractions.)*
- [x] Collider that *slows* off-track (grass μ 0.42, gravel μ 0.33); wall ride scrubs speed + triggers `thud`. *Fixed in this pass — see below.*
- [ ] Minimap with sector split + delta bar (“+0.42 / -0.12”).
- **Exit criteria:** Lap distance accurate to within 2% of reference ✅ (exactly 3602 m), you can identify T1/hairpin/S-curves from cockpit.

**What the bigger track exposed.** Two bugs had been invisible on a sub-1 km loop and only appeared once the sample spacing grew:

1. `nearest()` measured distance to the nearest *sample*, not to the centreline. At the old 0.98 m spacing the error hid; at 2.57 m a car **inside** the 12.2 m road measured 8.0 m off centre and the barrier pinned it at 0.3 m/s permanently. It now projects onto the real segments.
2. The wall scrub multiplied speed by a flat `0.94` **per frame** — 0.94^120 ≈ 0.0006 per second, so anything that touched a wall stopped dead and could not drive out. It also made the response depend on the timestep. Now expressed per second.

**Honest limitation.** The twelve published corner radii plus realistic straight lengths only sum to about 2.3 km, so length, corner sizes and radii cannot all be real at once. This is the blend: exact 3.602 km, real corner *proportions*, radii opened up (tightest 39.5 m against a real 10.7 m at T8) because this road model cannot hold a 10 m radius at racing speed.

### M2 — Tyres & Suspension You Feel
*Goal: car rotates on weight, not on script.*

- [ ] Per-axle Pacejka MF with `B/C/D/E` per compound (Racing Soft/Med/Hard) tuned to Traxion/GTPlanet slip data.
- [ ] Double-wishbone stub: spring + damper + ARB + ride height; static weight 52% front, CG_H 0.52 m transfers under braking (`ΔW = m·a·h / wheelbase`).
- [ ] Steering geometry per car: lock 32°, Ackermann (inner > outer), speed-sensitive max lock, damper attenuation from GT7 1.71 notes.
- [ ] Tyre heating/wear display (surface temp → grip falloff) — simplified model first.
- [ ] Telemetry test: trail-braking shifts front grip +3%, lift-off oversteer recoverable.
- **Exit criteria:** Hairpin trail-brake rotates, S-curves reward early throttle, spinning feels progressive not binary.

### M3 — Powertrain & Audio Rebuild
*Goal: it *sounds* like a GT3 car, not a synth demo.*

- [ ] Torque curve authoring from dyno sheet (LFA V10 9k rpm character or GT3 flat-six — pick one and commit).
- [ ] DCT with clutch, rev-match blip, limiter stutter 18–24 Hz + exhaust crackle on lift, turbo flutter if turbo car.
- [ ] Audio re-mix: firing-order pulse (firing freq = rpm/60·cyl/2, cross-plane burble A-B-B-A…), 5 harmonics through exhaust comb + muffler, intake hiss tied to throttle, not RPM alone. Reference: VinZu Engine-Sound-Sim, rawcommit engine-sound-synth.
- [ ] Gamepad rumble + DS haptics (if available) for understeer vibration / lockup.
- **Exit criteria:** Blindfold test: idle lope distinct from 7k scream; rev limiter stutters; shift CLUNK has haptics.

### M4 — Rendering Pass (make it look expensive, not just “not bad”)
*Goal: GT7-adjacent at a glance on desktop Chrome.*

- [ ] Car: glTF with clearcoat + flake normal + brake glow + rain beads (shader future).
- [ ] Track: PBR asphalt, normal-mapped kerbs, contact shadows (capsule) + Cascaded Shadow Maps + SSR-probe for car reflections.
- [ ] Sky: time-of-day gradient + cloud puffs that actually cast AO, not flat blue.
- [ ] Post: ACES + slight bloom (lights only) + SSAO low (contact only, no full-screen cost).
- **Exit criteria:** 60 fps @1080p on mid desktop (M2 Mac/RTX 3060) with shadows + probes on; no jank on hairpin.

### M5 — Full Game Loop (your requested scope)
*Goal: Menu → Garage → Race → Results.*

- [ ] **State machine:** Boot → Main Menu → Garage → Track Select → Time Trial / Race (7 AI) → Results → Replay/Garage loop.
- [ ] **Garage (tuning):** Tyres, brake bias, traction control (0–5), ABS, final-drive — each actually changes physics (not cosmetic).
- [ ] **Race:** AI on racing line with PID + overtaking, rolling start, HUD deltas, sector times, best lap ghost.
- [ ] **Results:** lap chart, tyre wear, sector delta, local leaderboard (IndexedDB, later Supabase if we add auth).
- [ ] **Persistence:** last car/track/setup in localStorage.
- **Exit criteria:** Cold-start to results in <60 s, no hard reload between states, back button works.

---

## Risks & mitigations

- **Web physics can't match GT7's secrecy:** We don't have Polyphony's tyre data. Mitig: tune to real pace (sector times + slip angles) and expose `tyres.json` so community can contribute.
- **Audio “horrendous” returns:** Synth needs constant re-mixing. Mitig: audio has its *own* test (RPM sweep recording + spectral snapshot).
- **Feature creep (full game loop now):** Tempting to add multiplayer. Mitig: M5 is single-player race only; online is post-v1.0 roadmap item.
- **Perf on laptops:** Post + shadows will tank. Mitig: quality presets (High/Med/Low) toggled in menu, default Med.

---

## How we'll work — rules for next branches

1. One milestone per PR, with its exit criteria checked in CI (tests must pass).
2. No `index.html` monolith — if a file >400 lines, split it.
3. Every physics param lives in JSON, not in code.
4. Every bug gets a test that fails first, then the fix.

---

## Decision log

| Date | Decision | Why |
|---|---|---|
| 2026-12-09 | Split monolith before features | Current build untestable; “nothing works” was unauditable |
| 2026-12-09 | Scope v1.0 = 1 car × 1 track × full loop | Depth > breadth for GT7 feel; aligns with your “fix current first” |
| 2026-12-09 | Desktop-first, no mobile until M5 done | Touch + perf constraints would force arcade compromises |
| 2026-12-09 | **Instrument before fixing** (M0 first) | Three of four reported symptoms had the wrong root cause; the debug HUD + headless tests found the real one (inverted lateral force) |
| 2026-12-09 | **Vendor Three.js in `vendor/three/`** | CDN import made the build unplayable whenever the CDN was blocked, and the "offline parity" goal depended on a network round-trip |
| 2026-12-09 | **Headless browser-layer tests** (`tests/boot.test.js`) | A real game-loop test caught the audio `GainNode`/`AudioParam` bug and a stale DOM id that no unit test would see |
| 2026-12-09 | Scope stay locked at 1 car × 1 track × full loop | No AI cars / game loop before M1–M4 land; M0 was stabilisation only |

---

*Next action:* M0 is done and green (`npm test` → 22/22). M1 — Real Track — is next: Fuji-inspired 4.0 km centreline (long straight + hairpin + S-curves), sector gates, braking boards, kerbs on inside apexes only, off-track slowdown instead of teleport, minimap with sector deltas. Exit criteria: lap distance within 2% of reference, and you can call T1 / hairpin / S-curves from the cockpit.

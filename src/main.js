// APEX GT — M0 boot + state machine (Menu -> Time Trial). Thin shell logic; systems live in src/*.

import * as THREE from 'three';
import { buildTrack, validateTrack, groundHeightFor } from './track/spline.js';
import { buildTrackMesh } from './track/mesh.js';
import { createScene } from './rendering/scene.js';
import { buildCar } from './rendering/car.js';
import { createCarState, stepVehicle, ackermannAngles } from './engine/physics/vehicle.js';
import { ChaseCamera } from './engine/camera.js';
import { initInput, readInput } from './engine/input.js';
import { FixedLoop } from './engine/loop.js';
import { initAudio, setMuted, isMuted, resumeAudio, thud, shiftSound, updateAudio } from './engine/audio.js';
import { showMsg, showDrift, hideDrift, updateHUD, updateDebugHUD, drawMinimap } from './ui/hud.js';

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

let carCfg, trackCfg, tyresCfg, track, validation, tyreCfg;
let renderer, scene, camera, sun, carRig, debugGroup;
let state, chaseCam;
let started = false, paused = false;
let lapCount = 1, bestLap = null, lastIdx = 0, lapStartTime = 0, raceTime = 0;
let wheelSpin = 0, lastTel = null, lastInput = { steer: 0, throttle: 0, brake: 0, handbrake: false };
let driftTimer = null, lastFrameT = 0;

async function loadConfigs() {
  const base = new URL('./config/', import.meta.url);
  carCfg = await (await fetch(new URL('car.json', base))).json();
  trackCfg = await (await fetch(new URL('track.json', base))).json();
  tyresCfg = await (await fetch(new URL('tyres.json', base))).json();
  tyreCfg = tyresCfg.compounds[tyresCfg.defaultCompound];
}

function placeAtStart() {
  const p = track.pts[0], t = track.tangents[0];
  state.x = p.x; state.z = p.z; state.vx = 0; state.vz = 0;
  // Physics forward is (-sin h, -cos h), so heading points OPPOSITE the tangent.
  state.heading = Math.atan2(-t.x, -t.z); state.yawRate = 0; state.steer = 0;
  state.rpm = carCfg.idle; state.gear = 1; state.nearestIdx = 0;
  chaseCam.reset(state);
}

function resetToTrack() {
  const n = track.nearestFull(state.x, state.z);
  state.x = n.pt.x; state.z = n.pt.z; state.vx = 0; state.vz = 0;
  state.heading = Math.atan2(-n.t.x, -n.t.z); state.yawRate = 0;
  state.nearestIdx = n.idx;
}

function checkLap(idx) {
  if (lastIdx > track.samples * 0.84 && idx < track.samples * 0.16) {
    const t = raceTime - lapStartTime;
    if (t > 8) {
      if (bestLap == null || t < bestLap) { bestLap = t; showMsg('NEW BEST LAP!', fmtLap(t)); }
      else showMsg('LAP ' + fmtLap(t), bestLap ? 'BEST ' + fmtLap(bestLap) : '');
      lapCount++;
    }
    lapStartTime = raceTime;
  }
  lastIdx = idx;
}
function fmtLap(t) {
  const m = Math.floor(t / 60), s = Math.floor(t % 60), ms = Math.floor((t % 1) * 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function stepPhysics(dt) {
  if (!started || paused) return;
  const input = readInput();
  lastInput = input;
  const tel = stepVehicle(state, input, dt, track, carCfg, tyreCfg);
  lastTel = tel;
  raceTime += dt;
  wheelSpin += tel.vf * dt / carCfg.wheelRadius;
  if (tel.events.shifted) shiftSound();
  if (tel.events.thud) thud();
  checkLap(tel.idx);
  if (state.drift) { showDrift(state.driftScore | 0); clearTimeout(driftTimer); }
  else if (state.driftScore > 0) {
    clearTimeout(driftTimer);
    driftTimer = setTimeout(() => { hideDrift(); state.driftScore = 0; }, 900);
  }
}

function render(alpha) {
  const now = performance.now();
  const frameDt = Math.min(0.05, lastFrameT ? (now - lastFrameT) / 1000 : 1 / 60);
  lastFrameT = now;
  if (started && lastTel) {
    updateAudio(frameDt, lastTel.vf, lastTel.vl, lastInput.throttle, lastTel.alphaR, state.rpm, carCfg.redline, carCfg.idle);
    updateHUD(lastTel.vf, state.rpm, state.gear, carCfg, { raceTime, lapStartTime, bestLap, lapCount });
    if ($('debugHud').style.display !== 'none') updateDebugHUD(lastTel, loop.fps, chaseCam.mode, validation);
    drawMinimap(track, state);
    // Car visuals
    // Sit the car on the surface and pitch it with the grade. Pitch is applied to the outer
    // group so the body-roll node keeps its own rotation.
    carRig.car.position.set(state.x, state.y ?? 0, state.z);
    carRig.car.rotation.y = state.heading;
    // Pitch the whole car with the grade so it climbs the hill nose-up instead of driving
    // through it. The body-roll node below keeps its own rotation, so roll and pitch do not
    // fight over the same euler channel.
    carRig.car.rotation.x = -(state.pitch ?? 0);
    const speedFactor = Math.min(1, Math.abs(lastTel.vf) / 30);
    // Body roll: in a right-hand turn (+steer, negative yaw rate in this frame) the car
    // leans onto its OUTER, left side. Roll is about +Z, so a right turn needs a
    // NEGATIVE rotation.z (left side down). Both terms here used to have the opposite
    // sign, so the car leaned into corners like a motorcycle.
    carRig.bodyG.rotation.z = clamp(state.steer * speedFactor * 0.18 + state.yawRate * 0.04, -0.16, 0.16);
    carRig.bodyG.rotation.x = clamp(-(lastInput.throttle * 0.03 - lastInput.brake * 0.05) - state.longAccel * 0.004, -0.06, 0.06);
    carRig.bodyG.position.y = Math.sin(raceTime * 34) * 0.007 * Math.min(1, Math.abs(lastTel.vf) / 22);
    // steerPivots[0] is the car's LEFT wheel (built at x=-0.92), [1] the right one.
    // Model nose is at -Z, so rotation.y = +a swings a wheel toward -X (the car's left).
    // +steer = driver right = both wheels must point toward +X, i.e. rotation.y < 0.
    const steerAngles = ackermannAngles(state.steer, carCfg);
    if (carRig.steerPivots[0]) carRig.steerPivots[0].rotation.y = -steerAngles.left * 1.35;
    if (carRig.steerPivots[1]) carRig.steerPivots[1].rotation.y = -steerAngles.right * 1.35;
    for (const w of carRig.wheelGroups) w.spinGroup.rotation.x = wheelSpin;
    // Brake discs glow with heat. Heat builds with brake pressure and speed, and cools
    // once you are off the pedal, so the discs are only orange after real stopping work.
    const braking = lastInput.brake * Math.min(1, Math.abs(lastTel.vf) / 45);
    for (const w of carRig.wheelGroups) {
      w.heat = Math.max(0, Math.min(1, (w.heat || 0) + braking * frameDt * 2.4 - frameDt * 0.55));
      if (w.glow) {
        w.glow.material.opacity = w.heat * 0.62;
        w.glow.material.color.setRGB(1, 0.20 + w.heat * 0.35, 0.02);
      }
    }
    // Camera
    const speed = Math.hypot(state.vx, state.vz);
    const cam = chaseCam.update(frameDt, state, track, speed);
    camera.position.set(cam.pos.x, cam.pos.y, cam.pos.z);
    camera.lookAt(cam.look.x, cam.look.y, cam.look.z);
    camera.fov = cam.fov; camera.updateProjectionMatrix();
    sun.position.set(state.x + 90, 140, state.z + 50);
    sun.target.position.set(state.x, 0, state.z);
  }
  renderer.render(scene, camera);
}

let loop;
async function init() {
  try {
    $('loading').textContent = 'LOADING CONFIGS…';
    await loadConfigs();
    track = buildTrack(trackCfg);
    validation = validateTrack(track, track.roadWidth);
    if (!validation.ok) console.error('Track validation FAILED:', validation.errors);
    else console.log(`Track OK: ${validation.length.toFixed(0)}m, minDist ${validation.minNonAdjacentDist.toFixed(1)}m`);

    const canvas = $('c');
    // Sit the ground below the track's lowest point, not at y=0: the circuit drops 13 m
    // below the start line and the old plane cut through the infield.
    const groundY = groundHeightFor(track);
    ({ renderer, scene, camera, sun } = createScene(groundY, canvas));
    ({ debugGroup } = buildTrackMesh(scene, track));
    carRig = buildCar(scene);
    state = createCarState();
    chaseCam = new ChaseCamera();
    placeAtStart();

    initInput({
      onCameraCycle: () => { chaseCam.mode = (chaseCam.mode + 1) % 3; },
      onResetCar: resetToTrack,
      onMute: () => setMuted(!isMuted()),
      onPause: () => { paused = !paused; showMsg(paused ? 'PAUSED' : 'RESUMED', ''); },
      onCameraReset: () => chaseCam.reset(state),
      onDebugHud: () => { const el = $('debugHud'); el.style.display = el.style.display === 'none' ? 'block' : 'none'; },
      onTrackDebug: () => { debugGroup.visible = !debugGroup.visible; },
    });

    // RMB orbit
    let orbiting = false, lastMX = 0, lastMY = 0;
    canvas.addEventListener('mousedown', e => { if (e.button === 2) { orbiting = true; lastMX = e.clientX; lastMY = e.clientY; } });
    addEventListener('mousemove', e => {
      if (!orbiting) return;
      chaseCam.orbit((e.clientX - lastMX) * 0.005, (e.clientY - lastMY) * 0.005);
      lastMX = e.clientX; lastMY = e.clientY;
    });
    addEventListener('mouseup', () => { orbiting = false; });
    canvas.addEventListener('contextmenu', e => e.preventDefault());

    addEventListener('resize', () => {
      camera.aspect = innerWidth / innerHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(innerWidth, innerHeight);
    });

    $('startBtn').addEventListener('click', async () => {
      $('loading').textContent = 'WARMING TYRES…';
      initAudio(carCfg); await resumeAudio();
      started = true; lapStartTime = 0; raceTime = 0; lastIdx = 0;
      $('menu').classList.add('off'); $('hud').classList.add('on');
      showMsg('APEX GT', 'TIME TRIAL — BEAT YOUR BEST LAP');
      drawMinimap(track, state);
    });

    loop = new FixedLoop(stepPhysics, render, 120);
    loop.start();
    $('loading').textContent = '';
  } catch (err) {
    console.error(err);
    $('loading').textContent = 'LOAD ERROR: ' + err.message;
  }
}

init();

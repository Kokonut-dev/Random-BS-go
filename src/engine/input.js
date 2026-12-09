// Input — keyboard + touch + gamepad (Gamepad API with deadzones).
// Handlers object lets main.js wire C/R/M/P/F1/F2/V without coupling.

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const keys = {};
const touch = { steer: 0, throttle: 0, brake: 0 };

function initInput(handlers = {}) {
  addEventListener('keydown', e => {
    keys[e.code] = true;
    if (e.code === 'KeyC' && handlers.onCameraCycle) handlers.onCameraCycle();
    if (e.code === 'KeyR' && handlers.onResetCar) handlers.onResetCar();
    if (e.code === 'KeyM' && handlers.onMute) handlers.onMute();
    if (e.code === 'KeyP' && handlers.onPause) handlers.onPause();
    if (e.code === 'KeyV' && handlers.onCameraReset) handlers.onCameraReset();
    if (e.code === 'F1' && handlers.onDebugHud) { handlers.onDebugHud(); e.preventDefault(); }
    if (e.code === 'F2' && handlers.onTrackDebug) { handlers.onTrackDebug(); e.preventDefault(); }
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
  });
  addEventListener('keyup', e => { keys[e.code] = false; });

  const bind = (id, on, off) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('touchstart', e => { e.preventDefault(); on(); }, { passive: false });
    el.addEventListener('touchend', e => { e.preventDefault(); off(); }, { passive: false });
    el.addEventListener('mousedown', on);
    el.addEventListener('mouseup', off);
    el.addEventListener('mouseleave', off);
  };
  bind('tL', () => touch.steer = -1, () => touch.steer = 0);
  bind('tR', () => touch.steer = 1, () => touch.steer = 0);
  bind('tG', () => touch.throttle = 1, () => touch.throttle = 0);
  bind('tB', () => touch.brake = 1, () => touch.brake = 0);
}

function readGamepad() {
  const out = { steer: 0, throttle: 0, brake: 0, handbrake: false };
  if (!navigator.getGamepads) return out;
  const pads = navigator.getGamepads();
  let pad = null;
  for (const p of pads) { if (p && p.connected) { pad = p; break; } }
  if (!pad) return out;
  const dz = 0.12;
  const ax = pad.axes[0] || 0;
  if (Math.abs(ax) > dz) out.steer = clamp((ax - Math.sign(ax) * dz) / (1 - dz), -1, 1);
  if (pad.buttons[7]) out.throttle = pad.buttons[7].value || 0;
  if (pad.buttons[6]) out.brake = pad.buttons[6].value || 0;
  if (pad.buttons[0]) out.handbrake = true;
  return out;
}

function readInput() {
  let steer = 0, throttle = 0, brake = 0;
  if (keys['KeyA'] || keys['ArrowLeft']) steer -= 1;
  if (keys['KeyD'] || keys['ArrowRight']) steer += 1;
  if (keys['KeyW'] || keys['ArrowUp']) throttle = 1;
  if (keys['KeyS'] || keys['ArrowDown']) brake = 1;
  steer += touch.steer;
  throttle = Math.max(throttle, touch.throttle);
  brake = Math.max(brake, touch.brake);
  const gp = readGamepad();
  steer += gp.steer;
  throttle = Math.max(throttle, gp.throttle);
  brake = Math.max(brake, gp.brake);
  return {
    steer: clamp(steer, -1, 1), throttle, brake,
    handbrake: !!keys['Space'] || gp.handbrake,
  };
}

export { initInput, readInput };

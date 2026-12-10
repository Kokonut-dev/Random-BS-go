// HUD — speedo/lap/minimap + F1 debug telemetry + messages.

const $ = id => document.getElementById(id);

function fmt(t) {
  if (t == null) return '--:--.---';
  const m = Math.floor(t / 60), s = Math.floor(t % 60), ms = Math.floor((t % 1) * 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function showMsg(big, small) {
  const m = $('msg');
  m.innerHTML = `${big}<small>${small || ''}</small>`;
  m.style.opacity = 1;
  clearTimeout(m._t);
  m._t = setTimeout(() => m.style.opacity = 0, 2200);
}

function showDrift(v) { $('drift').style.opacity = 1; $('drift').textContent = 'DRIFT +' + v; }
function hideDrift() { $('drift').style.opacity = 0; }

function updateHUD(vf, rpm, gear, carCfg, lap) {
  $('speedVal').textContent = Math.round(Math.abs(vf) * 3.6);
  $('gear').textContent = (vf < -0.5 ? 'R' : (Math.abs(vf) < 0.6 ? 'N' : gear));
  const rpmN = (rpm - carCfg.idle) / (carCfg.redline - carCfg.idle);
  const bar = $('rpmBar');
  bar.style.width = (Math.max(0, Math.min(1, rpmN)) * 100) + '%';
  bar.classList.toggle('shift', rpm > carCfg.redline - 420);
  $('lapTime').textContent = fmt(lap.raceTime - lap.lapStartTime);
  $('lapBest').textContent = 'BEST ' + (lap.bestLap ? fmt(lap.bestLap) : '--:--.---');
  $('lapCount').textContent = 'LAP ' + lap.lapCount;
}

function updateDebugHUD(tel, fps, camMode, validation) {
  const el = $('debugText');
  if (!el) return;
  const kmh = Math.round(Math.abs(tel.vf) * 3.6);
  const aF = (tel.alphaF * 57.2958).toFixed(1), aR = (tel.alphaR * 57.2958).toFixed(1);
  const lines = [
    `vf ${tel.vf.toFixed(1)} m/s  ${kmh} km/h`,
    `rpm ${Math.round(tel.rpm)}  gear ${tel.gear}  clutch ${(tel.clutchEngagement * 100).toFixed(0)}%${tel.launchHold ? '  LAUNCH-HOLD' : ''}`,
    `alphaF ${aF}deg  alphaR ${aR}deg`,
    `FyF ${Math.round(tel.FyF)}N  FyR ${Math.round(tel.FyR)}N  latG ${(tel.latAccel / 9.81).toFixed(2)}`,
    // Per-wheel vertical load. This is the setup readout that actually explains the
    // car's balance: the axle carrying more of the lateral transfer loses more grip,
    // and tyre mu falls with load. Order is FL FR RL RR.
    tel.wheelLoads
      ? `Fz FL ${Math.round(tel.wheelLoads[0])} FR ${Math.round(tel.wheelLoads[1])} RL ${Math.round(tel.wheelLoads[2])} RR ${Math.round(tel.wheelLoads[3])}N`
      : '',
    `onTrackDist ${tel.onTrackDist.toFixed(1)}m  side ${tel.side.toFixed(1)}  idx ${tel.idx}`,
    `yawRate ${tel.yawRate.toFixed(2)}  steer ${(tel.steer * 57.2958).toFixed(1)}deg`,
    `camMode ${camMode}  FPS ${fps}`,
  ];
  if (validation) {
    lines.push(validation.ok
      ? `track OK len ${validation.length.toFixed(0)}m minDist ${validation.minNonAdjacentDist.toFixed(1)}m CV ${(validation.radiiCv * 100).toFixed(1)}%`
      : `track FAIL: ${validation.errors.join('; ')}`);
  }
  el.textContent = lines.filter(Boolean).join('\n');
}

let mapBounds = null;
function drawMinimap(track, state) {
  const cv = $('minimap');
  if (!cv) return;
  const x = cv.getContext('2d');
  x.clearRect(0, 0, 170, 170);
  if (!mapBounds) {
    let mnx = 1e9, mxx = -1e9, mnz = 1e9, mxz = -1e9;
    for (const p of track.pts) { mnx = Math.min(mnx, p.x); mxx = Math.max(mxx, p.x); mnz = Math.min(mnz, p.z); mxz = Math.max(mxz, p.z); }
    mapBounds = { mnx, mxx, mnz, mxz };
  }
  const { mnx, mxx, mnz, mxz } = mapBounds;
  const pad = 8, sc = Math.min((170 - pad * 2) / (mxx - mnx), (170 - pad * 2) / (mxz - mnz));
  const map = (px, pz) => [85 + (px - (mnx + mxx) / 2) * sc, 85 + (pz - (mnz + mxz) / 2) * sc];
  x.strokeStyle = 'rgba(255,255,255,.92)'; x.lineWidth = 5; x.lineJoin = 'round';
  x.beginPath();
  track.pts.forEach((p, i) => { const [a, b] = map(p.x, p.z); i ? x.lineTo(a, b) : x.moveTo(a, b); });
  x.closePath(); x.stroke();
  const [sx, sy] = map(track.pts[0].x, track.pts[0].z);
  x.fillStyle = '#00ff88'; x.fillRect(sx - 4, sy - 1, 8, 2);
  const [cx, cy] = map(state.x, state.z);
  x.fillStyle = '#ffb300'; x.beginPath(); x.arc(cx, cy, 5.5, 0, 7); x.fill();
  x.strokeStyle = '#000'; x.lineWidth = 2; x.stroke();
  x.fillStyle = '#ff2d2d';
  const bp = track.pts[Math.floor(track.samples * 0.52)];
  const [bx, by] = map(bp.x, bp.z);
  x.beginPath(); x.arc(bx, by, 2, 0, 7); x.fill();
}

export { fmt, showMsg, showDrift, hideDrift, updateHUD, updateDebugHUD, drawMinimap };

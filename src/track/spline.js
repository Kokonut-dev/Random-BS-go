// Track spline — pure JS (no THREE) so it runs identically in browser and node tests.
// Closed uniform CatmullRom + arc-length resample, tangents/normals/curvature,
// windowed nearest search, and build-time validation (self-intersection / ROAD_W overlap).

function catmullRomPoint(p0, p1, p2, p3, u) {
  const u2 = u * u, u3 = u2 * u;
  return {
    x: 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * u + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * u2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * u3),
    z: 0.5 * ((2 * p1.z) + (-p0.z + p2.z) * u + (2 * p0.z - 5 * p1.z + 4 * p2.z - p3.z) * u2 + (-p0.z + 3 * p1.z - 3 * p2.z + p3.z) * u3),
  };
}

function denseSample(ctrl, perSegment) {
  const n = ctrl.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const p0 = ctrl[(i - 1 + n) % n], p1 = ctrl[i], p2 = ctrl[(i + 1) % n], p3 = ctrl[(i + 2) % n];
    for (let j = 0; j < perSegment; j++) out.push(catmullRomPoint(p0, p1, p2, p3, j / perSegment));
  }
  return out;
}

function arcLengthResample(dense, samples) {
  const m = dense.length;
  const cum = new Array(m + 1).fill(0);
  for (let i = 0; i < m; i++) {
    const a = dense[i], b = dense[(i + 1) % m];
    cum[i + 1] = cum[i] + Math.hypot(b.x - a.x, b.z - a.z);
  }
  const total = cum[m];
  const out = [];
  let seg = 0;
  for (let k = 0; k < samples; k++) {
    const target = (k / samples) * total;
    while (seg < m - 1 && cum[seg + 1] < target) seg++;
    const a = dense[seg % m], b = dense[(seg + 1) % m];
    const segLen = cum[seg + 1] - cum[seg] || 1e-9;
    const f = (target - cum[seg]) / segLen;
    out.push({ x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f });
  }
  return { pts: out, length: total };
}

function buildTrack(trackCfg) {
  const ctrl = trackCfg.controlPoints.map(p => ({ x: p[0], z: p[1] }));
  const samples = trackCfg.samples || 900;
  const roadWidth = trackCfg.roadWidth || 12.2;
  const dense = denseSample(ctrl, 24);
  const { pts, length } = arcLengthResample(dense, samples);

  const tangents = new Array(samples), normals = new Array(samples);
  for (let i = 0; i < samples; i++) {
    const a = pts[(i - 1 + samples) % samples], b = pts[(i + 1) % samples];
    let tx = b.x - a.x, tz = b.z - a.z;
    const tl = Math.hypot(tx, tz) || 1e-9; tx /= tl; tz /= tl;
    tangents[i] = { x: tx, z: tz };
    normals[i] = { x: -tz, z: tx }; // left normal
  }
  const curv = new Array(samples), signedCurv = new Array(samples);
  for (let i = 0; i < samples; i++) {
    const t0 = tangents[(i - 1 + samples) % samples], t1 = tangents[i];
    const dot = Math.max(-1, Math.min(1, t0.x * t1.x + t0.z * t1.z));
    const ang = Math.acos(dot);
    const seg = Math.hypot(pts[i].x - pts[(i + 1) % samples].x, pts[i].z - pts[(i + 1) % samples].z) || 1e-9;
    curv[i] = ang / seg;
    signedCurv[i] = (t0.x * t1.z - t0.z * t1.x) / seg; // + = left turn
  }
  const segLen = length / samples;

  // --- Elevation -------------------------------------------------------------------
  // Author the height profile as (lap fraction, metres) reference points and interpolate
  // with a cosine ease so gradients arrive and leave smoothly -- a linear ramp would put a
  // step in the grade at every reference point, which a car feels as a jolt.
  //
  // Heights are relative to the start/finish line. The circuit climbs about 55 m in total,
  // low at the Andretti hairpin and high at the Turn 8 crest, then drops ~18 m blind
  // through the Corkscrew.
  const elevRef = (trackCfg.elevation || []).slice().sort((a, b) => a[0] - b[0]);
  function heightAtFraction(f) {
    if (elevRef.length < 2) return 0;
    f = ((f % 1) + 1) % 1;
    for (let i = 0; i < elevRef.length - 1; i++) {
      const [f0, h0] = elevRef[i], [f1, h1] = elevRef[i + 1];
      if (f >= f0 && f <= f1) {
        const u = (f1 - f0) > 1e-9 ? (f - f0) / (f1 - f0) : 0;
        return h0 + (h1 - h0) * (0.5 - 0.5 * Math.cos(Math.PI * u));
      }
    }
    // before the first or after the last reference: hold, wrapping the ends together
    const last = elevRef[elevRef.length - 1], first = elevRef[0];
    if (f > last[0]) {
      const span = (1 - last[0]) + first[0];
      const u = span > 1e-9 ? (f - last[0]) / span : 0;
      return last[1] + (first[1] - last[1]) * (0.5 - 0.5 * Math.cos(Math.PI * u));
    }
    return first[1];
  }
  const elev = new Array(samples);
  for (let i = 0; i < samples; i++) elev[i] = heightAtFraction(i / samples);
  // Grade along the direction of travel, as a fraction (0.05 = 5% uphill).
  const grade = new Array(samples);
  for (let i = 0; i < samples; i++) {
    grade[i] = (elev[(i + 1) % samples] - elev[i]) / (segLen || 1e-9);
  }
  let elevMin = Infinity, elevMax = -Infinity;
  for (const h of elev) { if (h < elevMin) elevMin = h; if (h > elevMax) elevMax = h; }

  // True distance to the centreline, not to the nearest SAMPLE.
  //
  // Measuring to sample points looks equivalent but is not: the samples are discrete, so a
  // car sitting between two of them is reported as further from the road than it is. The
  // error is worst at the midpoint between samples and scales with sample spacing -- on the
  // original 880 m debug loop the spacing was 0.98 m so it hid, but on a real 3.6 km circuit
  // (spacing 2.57 m at 1400 samples) a car INSIDE the 12.2 m road measured 8.0 m off
  // centre and the barrier code scrubbed it every frame, pinning it at 0.3 m/s. Projecting
  // onto the segment removes the error entirely, whatever the sampling.
  function nearest(x, z, lastIdx, window = 40) {
    let best = lastIdx, bd = Infinity;
    for (let k = -window; k <= window; k++) {
      const i = (lastIdx + k + samples) % samples;
      const dx = pts[i].x - x, dz = pts[i].z - z, d = dx * dx + dz * dz;
      if (d < bd) { bd = d; best = i; }
    }
    // Refine against the two segments touching the best sample, keeping whichever
    // projection lands closer.
    let out = null;
    for (const j of [(best - 1 + samples) % samples, best]) {
      const a = pts[j], b = pts[(j + 1) % samples];
      const ex = b.x - a.x, ez = b.z - a.z;
      const len2 = ex * ex + ez * ez;
      let f = len2 > 0 ? ((x - a.x) * ex + (z - a.z) * ez) / len2 : 0;
      f = Math.max(0, Math.min(1, f));
      const px = a.x + ex * f, pz = a.z + ez * f;
      const d = Math.hypot(x - px, z - pz);
      if (!out || d < out.dist) {
        // Interpolate direction/corner data along the segment so the barrier and the
        // off-track test use the frame at the car's actual position.
        const an = normals[j], bn = normals[(j + 1) % samples];
        const at = tangents[j], bt = tangents[(j + 1) % samples];
        let nx = an.x + (bn.x - an.x) * f, nz = an.z + (bn.z - an.z) * f;
        const nl = Math.hypot(nx, nz) || 1; nx /= nl; nz /= nl;
        let tx = at.x + (bt.x - at.x) * f, tz = at.z + (bt.z - at.z) * f;
        const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
        out = {
          idx: f < 0.5 ? j : (j + 1) % samples,
          dist: d,
          side: (x - px) * nx + (z - pz) * nz,
          pt: { x: px, z: pz },
          n: { x: nx, z: nz },
          t: { x: tx, z: tz },
          curvature: curv[j] + (curv[(j + 1) % samples] - curv[j]) * f,
          signedCurvature: signedCurv[j] + (signedCurv[(j + 1) % samples] - signedCurv[j]) * f,
          elevation: elev[j] + (elev[(j + 1) % samples] - elev[j]) * f,
          grade: grade[j] + (grade[(j + 1) % samples] - grade[j]) * f,
        };
      }
    }
    return out;
  }
  function nearestFull(x, z) {
    let best = 0, bd = Infinity;
    for (let i = 0; i < samples; i++) {
      const dx = pts[i].x - x, dz = pts[i].z - z, d = dx * dx + dz * dz;
      if (d < bd) { bd = d; best = i; }
    }
    const dx = x - pts[best].x, dz = z - pts[best].z;
    return {
      idx: best, dist: Math.sqrt(bd),
      side: dx * normals[best].x + dz * normals[best].z,
      pt: pts[best], n: normals[best], t: tangents[best],
      curvature: curv[best], signedCurvature: signedCurv[best],
      elevation: elev[best], grade: grade[best],
    };
  }
  return { ctrl, pts, tangents, normals, curv, signedCurv, samples, roadWidth, length, segLen,
           elev, grade, elevMin, elevMax, heightAtFraction, nearest, nearestFull };
}

function segIntersect(a, b, c, d) {
  const o = (p, q, r) => (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  const o1 = o(a, b, c), o2 = o(a, b, d), o3 = o(c, d, a), o4 = o(c, d, b);
  return (o1 > 0) !== (o2 > 0) && (o3 > 0) !== (o4 > 0);
}

function validateTrack(track, roadWidth) {
  const errors = [];
  const { ctrl, pts, samples } = track;
  // 1) Control-polygon self-intersection (closed, skip adjacent segments)
  const n = ctrl.length;
  for (let i = 0; i < n; i++) {
    const a = ctrl[i], b = ctrl[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      if (j === i) continue;
      if ((j + 1) % n === i || j === (i + 1) % n) continue; // adjacent share an endpoint
      const c = ctrl[j], d = ctrl[(j + 1) % n];
      if (segIntersect(a, b, c, d)) errors.push(`control segments ${i} and ${j} intersect`);
    }
  }
  // 2) ROAD_W overlap: min distance between non-adjacent samples must exceed road width
  let minDist = Infinity, minPair = null;
  const gap = 24; // samples apart considered "non-adjacent"
  for (let i = 0; i < samples; i += 2) {
    for (let j = i + gap; j < samples; j += 2) {
      const di = Math.min(Math.abs(i - j), samples - Math.abs(i - j));
      if (di < gap) continue;
      const d = Math.hypot(pts[i].x - pts[j].x, pts[i].z - pts[j].z);
      if (d < minDist) { minDist = d; minPair = [i, j]; }
    }
  }
  if (minDist < roadWidth) errors.push(`ROAD_W overlap: min non-adjacent distance ${minDist.toFixed(1)}m < ${roadWidth}m at ${minPair}`);
  // 3) Shape stats (prove "not a circle")
  let cx = 0, cz = 0; ctrl.forEach(p => { cx += p.x; cz += p.z; }); cx /= n; cz /= n;
  const radii = ctrl.map(p => Math.hypot(p.x - cx, p.z - cz));
  const mean = radii.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(radii.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const radiiCv = sd / mean;
  const sortedCurv = [...track.curv].sort((a, b) => a - b);
  const curvMedian = sortedCurv[Math.floor(samples / 2)];
  const curvMax = sortedCurv[samples - 1];
  if (radiiCv < 0.04) errors.push(`track reads as a circle: radii CV ${(radiiCv * 100).toFixed(1)}% < 4%`);
  if (curvMax < curvMedian * 3) errors.push(`curvature too uniform (max/median ${(curvMax / Math.max(curvMedian, 1e-9)).toFixed(1)} < 3)`);
  return { ok: errors.length === 0, errors, length: track.length, minNonAdjacentDist: minDist, radiiCv, curvMedian, curvMax };
}

// Ground plane height for a built track.
//
// Kept here, next to `elevMin`, because the two must never drift apart: the scene's ground
// plane has to sit below the LOWEST point of the circuit or the road disappears into the
// hillside. The Andretti hairpin runs 13 m below the start/finish line, and a plane fixed
// near y = 0 cut straight through it -- the car spent a third of the lap driving under the
// scenery. `margin` puts the plane just under the tarmac so there is no z-fighting where
// the road is at its lowest.
function groundHeightFor(track, margin = 1.2) {
  return (track?.elevMin ?? 0) - margin;
}

export { buildTrack, validateTrack, groundHeightFor };

/* Holed · levels.js (COURSES)
   24 hand-made real-style greens (gentle to tricky) and endless(seed), a seeded generator of fresh
   greens of the same kind. Each green carries three putt spots: spots[0] is the tee.
   Pure data + math, DOM-free: runs in the browser and headless in jsc.
   Surface primitives are evaluated exactly as physics.js does (plateau edge falls away OUTSIDE the
   polygon, ridge/bump are exp(-d²/w²)), so slope checks here match what the ball feels. */
(function () {
  'use strict';
  const H = (globalThis.Holed = globalThis.Holed || {});

  const FT = 0.3048;
  const G = 9.80665, K_SLOPE = (5 / 7) * G;
  const afFor = (stimp) => (1.8288 * 1.8288) / (2 * (stimp || 10) * FT);

  // ---- deterministic math: only + - * / and sqrt, so every JS engine gives identical bits ------
  const LN2 = 0.6931471805599453, LN2_HI = 0.6931471803691238, LN2_LO = 1.9082149292705877e-10;
  function xexp(x) {
    if (x < -700) return 0;
    if (x > 700) return Infinity;
    const k = Math.round(x / LN2);
    const r = x - k * LN2_HI - k * LN2_LO;
    let term = 1, sum = 1;
    for (let i = 1; i <= 13; i++) { term = (term * r) / i; sum += term; }
    let p = 1, b = k >= 0 ? 2 : 0.5, n = k >= 0 ? k : -k;
    while (n) { if (n & 1) p *= b; b *= b; n >>= 1; }
    return sum * p;
  }
  const HALF_PI = 1.5707963267948966, DEG = Math.PI / 180;
  function sincos(x) {
    const k = Math.round(x / HALF_PI);
    const r = x - k * HALF_PI, r2 = r * r;
    let s = r, c = 1, ts = r, tc = 1;
    for (let i = 1; i <= 8; i++) {
      ts = (-ts * r2) / ((2 * i) * (2 * i + 1)); s += ts;
      tc = (-tc * r2) / ((2 * i - 1) * (2 * i)); c += tc;
    }
    const q = ((k % 4) + 4) % 4;
    return q === 0 ? [s, c] : q === 1 ? [c, -s] : q === 2 ? [-s, -c] : [-c, s];
  }
  function hashStr(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h >>> 0;
  }
  function rng(seed) { // mulberry32
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const r2 = (v) => Math.round(v * 100) / 100;
  const r4 = (v) => Math.round(v * 10000) / 10000;
  const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
  const dsmooth = (t) => (t <= 0 || t >= 1 ? 0 : 6 * t * (1 - t));

  // ---- geometry ----------------------------------------------------------------------------------
  // organic closed outline: an ellipse rx × ry rotated rotDeg, its radius rippled by low harmonics
  // waves: [[k, amplitude, phaseDeg], ...]. Star-shaped about (cx, cy), so always a simple polygon.
  function blob(cx, cy, rx, ry, rotDeg, waves, n) {
    n = n || 48;
    const sr = sincos(rotDeg * DEG), sn = sr[0], cs = sr[1];
    const pts = [];
    for (let i = 0; i < n; i++) {
      const th = (2 * Math.PI * i) / n;
      let rad = 1;
      for (let w = 0; w < (waves || []).length; w++) rad += waves[w][1] * sincos(waves[w][0] * th + waves[w][2] * DEG)[1];
      const t = sincos(th);
      const lx = rx * rad * t[1], ly = ry * rad * t[0];
      pts.push([r2(cx + lx * cs - ly * sn), r2(cy + lx * sn + ly * cs)]);
    }
    return pts;
  }
  // signed distance to a closed polygon, negative inside (same convention as physics.js).
  // If out is given, out[0], out[1] receive the unit gradient of the distance.
  function sdPoly(pts, x, y, out) {
    let d2 = Infinity, inside = false, qx = 0, qy = 0;
    const n = pts.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = pts[j][0], ay = pts[j][1], bx = pts[i][0], by = pts[i][1];
      const ex = bx - ax, ey = by - ay, wx = x - ax, wy = y - ay;
      const l2 = ex * ex + ey * ey;
      let t = l2 > 0 ? (wx * ex + wy * ey) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = wx - ex * t, dy = wy - ey * t, dd = dx * dx + dy * dy;
      if (dd < d2) { d2 = dd; qx = dx; qy = dy; }
      if ((ay > y) !== (by > y) && x < ax + ((y - ay) * ex) / ey) inside = !inside;
    }
    const d = Math.sqrt(d2);
    if (out) {
      const s = inside ? -1 : 1;
      if (d > 1e-12) { out[0] = (s * qx) / d; out[1] = (s * qy) / d; } else { out[0] = 0; out[1] = 0; }
    }
    return inside ? -d : d;
  }
  function inPoly(pts, x, y) { return sdPoly(pts, x, y) < 0; }

  // ---- surface: h(x, y) and its gradient, mirroring physics.js surfaceAt ---------------------
  const RAMP_EDGE = 0.2;
  function surfaceFn(list) {
    const feats = [];
    for (const s of list || []) {
      const c = { type: s.type, h: +s.h || 0 };
      if (s.type === 'tilt') { c.gx = +s.gx || 0; c.gy = +s.gy || 0; }
      else if (s.type === 'bump') {
        const r = Math.max(1e-3, +s.r || 0.5);
        c.x = s.at[0]; c.y = s.at[1]; c.ir2 = 1 / (r * r); c.cut2 = 16 * r * r;
      } else if (s.type === 'ridge') {
        const w = Math.max(1e-3, +s.w || 0.5);
        c.ax = s.a[0]; c.ay = s.a[1]; c.ex = s.b[0] - s.a[0]; c.ey = s.b[1] - s.a[1];
        c.l2 = c.ex * c.ex + c.ey * c.ey; c.iw2 = 1 / (w * w); c.cut2 = 16 * w * w;
      } else if (s.type === 'ramp') {
        c.ax = s.a[0]; c.ay = s.a[1];
        const ex = s.b[0] - s.a[0], ey = s.b[1] - s.a[1];
        c.L = Math.sqrt(ex * ex + ey * ey) || 1e-3; c.ux = ex / c.L; c.uy = ey / c.L;
        c.hw = Math.max(0.01, (+s.w || 0.6) / 2);
      } else if (s.type === 'plateau') {
        c.pts = s.poly; c.edge = Math.max(0.01, s.edge == null ? 0.25 : +s.edge);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of s.poly) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
        c.x0 = x0 - c.edge; c.y0 = y0 - c.edge; c.x1 = x1 + c.edge; c.y1 = y1 + c.edge;
      } else continue;
      feats.push(c);
    }
    const sg = [0, 0];
    return function (x, y, g) {
      let h = 0, gx = 0, gy = 0;
      for (let i = 0; i < feats.length; i++) {
        const c = feats[i];
        if (c.type === 'tilt') { h += c.gx * x + c.gy * y; gx += c.gx; gy += c.gy; }
        else if (c.type === 'bump') {
          const dx = x - c.x, dy = y - c.y, d2 = dx * dx + dy * dy;
          if (d2 < c.cut2) { const e = c.h * xexp(-d2 * c.ir2); h += e; gx -= 2 * e * dx * c.ir2; gy -= 2 * e * dy * c.ir2; }
        } else if (c.type === 'ridge') {
          const wx = x - c.ax, wy = y - c.ay;
          let t = c.l2 > 0 ? (wx * c.ex + wy * c.ey) / c.l2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const dx = wx - c.ex * t, dy = wy - c.ey * t, d2 = dx * dx + dy * dy;
          if (d2 < c.cut2) { const e = c.h * xexp(-d2 * c.iw2); h += e; gx -= 2 * e * dx * c.iw2; gy -= 2 * e * dy * c.iw2; }
        } else if (c.type === 'ramp') {
          const wx = x - c.ax, wy = y - c.ay;
          const s = (wx * c.ux + wy * c.uy) / c.L;
          if (s <= 0) continue;
          const cr = wx * c.uy - wy * c.ux, across = cr < 0 ? -cr : cr;
          let lat = 1, dlat = 0;
          if (across > c.hw) { const q = (across - c.hw) / RAMP_EDGE; lat = 1 - smooth(q); dlat = -dsmooth(q) / RAMP_EDGE; }
          if (lat <= 0) continue;
          const sm = smooth(s), dsm = dsmooth(s) / c.L, sgn = cr < 0 ? -1 : 1;
          h += c.h * sm * lat;
          gx += c.h * (dsm * c.ux * lat + sm * dlat * sgn * c.uy);
          gy += c.h * (dsm * c.uy * lat - sm * dlat * sgn * c.ux);
        } else if (c.type === 'plateau') {
          if (x < c.x0 || x > c.x1 || y < c.y0 || y > c.y1) continue;
          const sd = sdPoly(c.pts, x, y, sg);
          if (sd <= 0) { h += c.h; continue; }
          const t = sd / c.edge;
          h += c.h * (1 - smooth(t));
          const k = (-c.h * dsmooth(t)) / c.edge;
          gx += k * sg[0]; gy += k * sg[1];
        }
      }
      if (g) { g[0] = gx; g[1] = gy; }
      return h;
    };
  }
  const fnCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function holeFn(hole) {
    if (!fnCache) return surfaceFn(hole.surface);
    let f = fnCache.get(hole);
    if (!f) { f = surfaceFn(hole.surface); fnCache.set(hole, f); }
    return f;
  }
  const height = (hole, x, y) => holeFn(hole)(x, y);
  const grad = (hole, x, y) => { const g = [0, 0]; holeFn(hole)(x, y, g); return g; };
  // the steepest slope (rise per metre) found on rings of radius up to `rad` around p
  function maxSlopeNear(f, p, rad) {
    const g = [0, 0];
    f(p[0], p[1], g);
    let m = Math.sqrt(g[0] * g[0] + g[1] * g[1]);
    const rings = Math.max(1, Math.ceil(rad / 0.15));
    for (let k = 1; k <= rings; k++) {
      const rr = (rad * k) / rings, n = 8 + 4 * k;
      for (let i = 0; i < n; i++) {
        const t = sincos((2 * Math.PI * i) / n);
        f(p[0] + rr * t[1], p[1] + rr * t[0], g);
        const s = Math.sqrt(g[0] * g[0] + g[1] * g[1]);
        if (s > m) m = s;
      }
    }
    return m;
  }
  // distance from p to the nearest plateau slope band, measured so that a point is "clear" when it
  // sits at least `margin` inside the full-height top or beyond the foot of the band.
  function bandClear(surface, p, margin) {
    let ok = true;
    for (const s of surface) {
      if (s.type !== 'plateau') continue;
      const sd = sdPoly(s.poly, p[0], p[1]);
      if (sd > -margin && sd < s.edge + margin) ok = false;
    }
    return ok;
  }

  // ---- hand-made greens ----------------------------------------------------------------------------
  // spot bearing: 0 = straight in front of the cup (toward -y), 90 = right, 180 = behind, -90 = left
  function spotAt(cup, ft, deg) {
    const L = ft * FT, t = sincos(deg * DEG);
    return [r2(cup[0] + L * t[0]), r2(cup[1] - L * t[1])];
  }
  const tilt = (gx, gy) => ({ type: 'tilt', gx, gy });
  const bump = (x, y, r, h) => ({ type: 'bump', at: [x, y], r, h });
  const ridge = (ax, ay, bx, by, w, h) => ({ type: 'ridge', a: [ax, ay], b: [bx, by], w, h });
  const plateau = (poly, h, edge) => ({ type: 'plateau', poly, h, edge });

  function green(d) {
    const spots = d.spots.map((s) => spotAt(d.cup, s[0], s[1]));
    return {
      id: d.id, name: d.name, tag: d.tag, kind: 'green', par: 2, stimp: d.stimp,
      tee: spots[0].slice(), cup: d.cup.slice(), spots, spotFt: d.spots.map((s) => s[0]),
      bounds: blob.apply(null, d.shape),
      walls: [], posts: [], surface: d.surface, hazards: [], movers: [], tunnels: [], decor: [],
    };
  }

  const GREENS = [
    { id: 'g1', name: 'Front Step', tag: 'Straight uphill', stimp: 9,
      shape: [0, 0, 8.4, 7.6, 0, [[2, 0.05, 30], [3, 0.04, 100], [5, 0.02, 0]]],
      surface: [tilt(0, 0.012)],
      cup: [0.4, 2.4], spots: [[6, 0], [14, 0], [24, 0]] },

    { id: 'g2', name: 'Lean', tag: 'Gentle tilt', stimp: 9.5,
      shape: [0, 0, 9.6, 8.0, 12, [[2, 0.06, 0], [3, 0.05, 120], [4, 0.03, 40]]],
      surface: [tilt(-0.006, 0.0035)],
      cup: [1.0, 2.8], spots: [[8, -35], [16, 40], [30, -15]] },

    { id: 'g3', name: 'Slipway', tag: 'Straight downhill', stimp: 10,
      shape: [0, 0, 8.0, 9.6, -5, [[2, 0.05, 60], [3, 0.05, 0], [5, 0.025, 30]]],
      surface: [tilt(0, 0.015)],
      cup: [0, -2.6], spots: [[5, 180], [12, 180], [20, 180]] },

    { id: 'g4', name: 'Saucer', tag: 'Gentle bowl', stimp: 10,
      shape: [0, 0, 10, 9.4, 0, [[3, 0.04, 10], [4, 0.04, 80], [2, 0.03, 0]]],
      surface: [tilt(0, 0.005), bump(0.4, 0.4, 6.5, -0.14)],
      cup: [2.0, 1.3], spots: [[7, 70], [18, -40], [32, 250]] },

    { id: 'g5', name: 'Whisper', tag: 'Hidden ridge', stimp: 10,
      shape: [0, 0, 9, 8.2, 20, [[2, 0.07, 50], [3, 0.03, 10], [4, 0.03, 200]]],
      surface: [tilt(0.003, 0.003), ridge(-6, 4.1, 6, 0.1, 1.2, 0.03)],
      cup: [-0.5, 1.8], spots: [[9, 15], [17, -110], [26, 100]] },

    { id: 'g6', name: 'Sidehill', tag: 'Big cross slope', stimp: 10,
      shape: [0, 0, 11, 8.4, -8, [[2, 0.07, 30], [3, 0.06, 200], [4, 0.03, 0]]],
      surface: [tilt(0.02, 0.007)],
      cup: [-1.5, 2.0], spots: [[6, 50], [15, -60], [28, 15]] },

    { id: 'g7', name: 'Thumbprint', tag: 'Dip by the cup', stimp: 10.5,
      shape: [0, 0, 10, 8.6, -20, [[2, 0.05, 100], [3, 0.05, 20], [5, 0.02, 60]]],
      surface: [tilt(-0.004, 0.009), bump(0.9, 2.3, 1.3, -0.026)],
      cup: [0, 2.0], spots: [[7, -40], [18, 25], [28, -75]] },

    { id: 'g8', name: 'Spine', tag: 'Ridge', stimp: 10.5,
      shape: [0, 0, 12, 9, 5, [[2, 0.05, 0], [3, 0.06, 60], [5, 0.02, 0]]],
      surface: [tilt(0, 0.01), ridge(-6, -10, -1.5, 10, 2.4, 0.1)],
      cup: [3.0, 2.5], spots: [[9, 60], [18, 200], [34, -75]] },

    { id: 'g9', name: 'Upstairs', tag: 'Two tiers', stimp: 10.5,
      shape: [0, 0, 13, 9.5, 0, [[2, 0.05, 90], [3, 0.05, 30], [4, 0.03, 0], [6, 0.015, 0]]],
      surface: [tilt(0, 0.008), plateau(blob(1, 13.5, 16, 11, 0, [[2, 0.04, 0], [3, 0.05, 40]], 32), 0.32, 3.2)],
      cup: [-2, 5.8], spots: [[8, 100], [26, 5], [40, -40]] },

    { id: 'g10', name: 'Shoulder', tag: 'Mound', stimp: 10.5,
      shape: [0, 0, 11, 9, -15, [[2, 0.06, 20], [3, 0.04, 250], [4, 0.03, 90]]],
      surface: [tilt(-0.005, 0.008), bump(-2.5, -0.5, 3.2, 0.15)],
      cup: [1.5, 3.2], spots: [[7, -30], [22, 10], [33, -100]] },

    { id: 'g11', name: 'False Dawn', tag: 'False front', stimp: 10.5,
      shape: [0, -0.8, 11, 9.8, 0, [[2, 0.05, 0], [3, 0.05, 90], [5, 0.02, 0]]],
      surface: [tilt(0, 0.012), plateau(blob(0, 8, 16, 12, 0, [[2, 0.03, 0], [3, 0.03, 30]], 32), 0.18, 2.4)],
      cup: [0.5, -1.9], spots: [[6, 165], [18, -5], [31, 190]] },

    { id: 'g12', name: 'Switchback', tag: 'Double breaker', stimp: 11,
      shape: [0, 0, 12, 9.5, 8, [[2, 0.05, 40], [3, 0.05, 0], [4, 0.025, 70]]],
      surface: [tilt(0, 0.006), bump(-2.6, -2.6, 3.4, 0.09), bump(2.4, 2.0, 3.4, 0.09)],
      cup: [-0.2, 4.4], spots: [[12, 8], [26, -3], [40, 12]] },

    { id: 'g13', name: 'Turtleback', tag: 'Crowned', stimp: 11,
      shape: [0, 0, 11, 10, 0, [[2, 0.04, 10], [3, 0.04, 80], [4, 0.03, 0]]],
      surface: [tilt(0, 0.004), bump(0, 0, 7, 0.2)],
      cup: [2.2, 1.6], spots: [[6, 60], [18, -120], [34, -80]] },

    { id: 'g14', name: 'Cellar', tag: 'Down a tier', stimp: 11,
      shape: [0, 0, 13, 10, 0, [[2, 0.05, 0], [3, 0.04, 60], [4, 0.03, 20]]],
      surface: [tilt(0, 0.006), plateau(blob(-1, 12, 17, 11, 0, [[2, 0.03, 0], [3, 0.05, 100]], 32), 0.38, 3.6)],
      cup: [1.5, -5.0], spots: [[8, -70], [30, 175], [42, 160]] },

    { id: 'g15', name: 'Knuckle', tag: 'Knob', stimp: 11,
      shape: [0, 0, 12, 8.5, -10, [[2, 0.08, 30], [3, 0.06, 0], [4, 0.02, 0]]],
      surface: [tilt(-0.012, 0.008), bump(0.3, -0.8, 2.6, 0.08)],
      cup: [3.2, 2.6], spots: [[10, 40], [24, -45], [36, -70]] },

    { id: 'g16', name: 'Drain', tag: 'Hidden kick', stimp: 11,
      shape: [0, 0, 10.5, 9, 30, [[2, 0.06, 0], [3, 0.05, 50], [5, 0.02, 0]]],
      surface: [tilt(0.012, 0.004), bump(-1.4, 2.6, 2.2, 0.05)],
      cup: [0, 2.4], spots: [[7, 30], [19, -20], [31, 105]] },

    { id: 'g17', name: 'Punchbowl', tag: 'Deep bowl', stimp: 11,
      shape: [0, 0, 13, 11, 0, [[3, 0.04, 20], [4, 0.03, 0], [2, 0.03, 60]]],
      surface: [tilt(0, 0.004), bump(0, 0, 9, -0.32)],
      cup: [-1.9, 2.0], spots: [[10, 80], [25, -30], [40, 95]] },

    { id: 'g18', name: 'Saddle', tag: 'Two humps', stimp: 11.5,
      shape: [0, 0, 12, 9, 0, [[2, 0.05, 90], [3, 0.05, 0], [4, 0.025, 0]]],
      surface: [tilt(0, 0.008), bump(-4.6, 2.2, 3.4, 0.12), bump(4.6, 2.2, 3.4, 0.12)],
      cup: [0.2, 2.2], spots: [[8, 70], [22, 0], [35, -65]] },

    { id: 'g19', name: 'Gully', tag: 'Swale', stimp: 11.5,
      shape: [0, 0, 12.5, 9.5, -5, [[2, 0.06, 10], [3, 0.05, 140], [4, 0.02, 0]]],
      surface: [tilt(0.006, 0.01), ridge(-13, -3.5, 13, 0.5, 1.8, -0.12)],
      cup: [1, 3.6], spots: [[7, 120], [26, 5], [39, -45]] },

    { id: 'g20', name: 'Tabletop', tag: 'Runoffs', stimp: 11.5,
      shape: [0, 0, 11, 9.5, 10, [[2, 0.05, 0], [3, 0.05, 30], [4, 0.03, 70]]],
      surface: [tilt(0.006, 0.004), plateau(blob(0.3, 0.3, 7.2, 6.0, 10, [[2, 0.04, 0], [3, 0.04, 30]], 32), 0.28, 3.0)],
      cup: [4.6, 1.5], spots: [[8, 200], [20, -110], [36, -85]] },

    { id: 'g21', name: 'Terraces', tag: 'Three tiers', stimp: 11.5,
      shape: [0, 0.5, 13.5, 11, 0, [[2, 0.04, 0], [3, 0.04, 70], [5, 0.02, 0]]],
      surface: [tilt(0.006, 0.004),
        plateau(blob(0, 14, 20, 15.5, 0, [[3, 0.03, 0]], 32), 0.25, 2.8),
        plateau(blob(0, 19, 18, 13, 0, [[2, 0.03, 0]], 32), 0.22, 2.4)],
      cup: [-1, 1.6], spots: [[9, 95], [21, -15], [28, -150]] },

    { id: 'g22', name: 'Pulpit', tag: 'Raised shelf', stimp: 12,
      shape: [0, 0, 12, 9.5, -12, [[2, 0.06, 50], [3, 0.05, 0], [4, 0.03, 100]]],
      surface: [tilt(-0.004, 0.012), plateau(blob(4.2, 3.6, 2.9, 2.3, 20, [[2, 0.05, 0], [3, 0.04, 40]], 24), 0.15, 2.0)],
      cup: [4.4, 3.8], spots: [[5, 60], [20, -30], [38, -70]] },

    { id: 'g23', name: 'Glass', tag: 'Fast downhill', stimp: 12,
      shape: [0, 0, 10, 9, 25, [[2, 0.05, 0], [3, 0.06, 80], [5, 0.02, 0]]],
      surface: [tilt(-0.016, 0.019)],
      cup: [0, -1], spots: [[6, 150], [14, -160], [28, 125]] },

    { id: 'g24', name: 'Last Word', tag: 'Everything', stimp: 12,
      shape: [0, 0, 13.6, 11, 0, [[2, 0.05, 0], [3, 0.05, 40], [4, 0.03, 10], [6, 0.015, 0]]],
      surface: [tilt(0.003, 0.009),
        plateau(blob(0, 10, 22, 16, 0, [[3, 0.03, 0]], 32), 0.16, 2.4),
        plateau(blob(-9, 9, 10, 8.5, 20, [[2, 0.04, 0]], 32), 0.26, 3.0),
        ridge(5, -3, 8, 9, 2, 0.07)],
      cup: [1.5, -2.5], spots: [[8, 70], [28, 115], [44, -135]] },
  ];
  const greens = GREENS.map(green);

  // ---- endless(seed): fresh greens of the same kind -------------------------------------------
  const ADJ = ['Amber', 'Quiet', 'Silver', 'Copper', 'Linen', 'Saffron', 'Marble', 'Juniper', 'Harbor', 'Cinder',
    'Clover', 'Velvet', 'Slate', 'Willow', 'Sable', 'Heather', 'Ember', 'Thistle', 'Morning', 'Lantern',
    'Pewter', 'Meadow', 'Hollow', 'Bramble', 'Kestrel', 'Fern', 'Granite', 'Larch', 'Tallow', 'Bronze'];
  const NOUN = {
    tilt: ['Lean', 'Drift', 'Pitch', 'Slant', 'Glide'],
    tier: ['Steps', 'Shelf', 'Landing', 'Ledge', 'Stair'],
    ridge: ['Spine', 'Ridge', 'Keel', 'Crest', 'Hogback'],
    swale: ['Gully', 'Trough', 'Swale', 'Runnel', 'Channel'],
    crown: ['Crown', 'Dome', 'Turtle', 'Knoll', 'Brow'],
    bowl: ['Bowl', 'Dish', 'Hollow', 'Basin', 'Cradle'],
    saddle: ['Saddle', 'Pass', 'Col', 'Notch', 'Gap'],
    front: ['Brink', 'Lip', 'Threshold', 'Rim', 'Edge'],
    double: ['Wiggle', 'Snake', 'Switchback', 'Swerve', 'Twist'],
    knob: ['Knuckle', 'Knob', 'Bump', 'Burl', 'Button'],
    shelf: ['Pulpit', 'Perch', 'Balcony', 'Mesa', 'Table'],
  };
  const TAG = {
    tilt: 'Tilt', tier: 'Two tiers', ridge: 'Ridge', swale: 'Swale', crown: 'Crowned', bowl: 'Bowl',
    saddle: 'Saddle', front: 'False front', double: 'Double breaker', knob: 'Knob', shelf: 'Raised shelf',
  };
  const ARCH = ['tilt', 'tier', 'ridge', 'swale', 'crown', 'bowl', 'saddle', 'front', 'double', 'knob', 'shelf', 'tier', 'double'];

  const SPOT_BANDS = [[4, 10], [13, 22], [26, 44]];
  const LIMITS = { cupSlope: 0.027, cupRing: 0.9, spotSlope: 0.04, spotMargin: 1.0, cupMargin: 2.2, band: 0.35 };

  function tryEndless(rand, forceTilt) {
    const U = (a, b) => a + (b - a) * rand();
    const pick = (arr) => arr[Math.floor(rand() * arr.length) % arr.length];
    const arch = forceTilt ? 'tilt' : pick(ARCH);
    const stimp = pick([10, 10.5, 11, 11, 11.5, 12]);
    const rx = r2(U(9.5, 13.5)), ry = r2(U(8, Math.min(10.5, rx))), rot = r2(U(-25, 25));
    const waves = [[2, r4(U(0.02, 0.07)), r2(U(0, 360))], [3, r4(U(0.02, 0.06)), r2(U(0, 360))],
      [4, r4(U(0.01, 0.035)), r2(U(0, 360))], [5, r4(U(0, 0.02)), r2(U(0, 360))]];
    const bounds = blob(0, 0, rx, ry, rot, waves, 48);
    const R = Math.min(rx, ry);
    const dir = (a) => sincos(a);
    let s = U(0.006, 0.02);
    const phi = U(0, 2 * Math.PI);
    const surface = [];
    const addTilt = (k) => { const t = dir(phi); surface.unshift(tilt(r4(s * k * t[0]), r4(s * k * t[1]))); };
    const inner = (f) => { const a = U(0, 2 * Math.PI), d = Math.sqrt(rand()) * f, t = dir(a); return [r2(rx * d * t[1]), r2(ry * d * t[0])]; };
    let cupPick = null;
    switch (arch) {
      case 'tilt': { addTilt(1); const p = inner(0.6); surface.push(bump(p[0], p[1], r2(U(3.5, 6)), r4((rand() < 0.5 ? -1 : 1) * U(0.04, 0.09)))); break; }
      case 'tier': case 'front': {
        const psi = U(0, 2 * Math.PI), t = dir(psi);
        const big = 1.6 * Math.max(rx, ry);
        const off = arch === 'tier' ? U(-0.25, 0.3) * R : -U(0.35, 0.55) * R; // front: the low strip is near one edge
        const c = [r2(t[1] * (big + off)), r2(t[0] * (big + off))];
        const h = arch === 'tier' ? r4(U(0.22, 0.4)) : r4(U(0.12, 0.18));
        const edge = r2(Math.max(arch === 'tier' ? U(2.6, 3.6) : U(2.2, 2.8), 11 * h)); // face ≤ ~14 %
        surface.push(plateau(blob(c[0], c[1], big, big, 0, [[3, r4(U(0.01, 0.03)), r2(U(0, 360))]], 40), h, edge));
        s *= 0.7; addTilt(1); break;
      }
      case 'ridge': case 'swale': {
        const a = U(0, Math.PI), t = dir(a), o = U(-0.35, 0.35) * R; // t = [sin a, cos a]
        const L = 2 * Math.max(rx, ry);
        const cx = -t[0] * o, cy = t[1] * o; // offset perpendicular to the ridge line
        const sign = arch === 'ridge' ? 1 : -1;
        surface.push(ridge(r2(cx - t[1] * L), r2(cy - t[0] * L), r2(cx + t[1] * L), r2(cy + t[0] * L), r2(U(1.8, 3)), r4(sign * U(0.06, 0.12))));
        addTilt(0.8); break;
      }
      case 'crown': { const p = inner(0.2); surface.push(bump(p[0], p[1], r2(U(6, 8)), r4(U(0.14, 0.22)))); addTilt(0.4); break; }
      case 'bowl': { const p = inner(0.2); surface.push(bump(p[0], p[1], r2(U(6, 9)), r4(-U(0.12, 0.3)))); addTilt(0.5); break; }
      case 'saddle': {
        const a = U(0, Math.PI), t = dir(a), d = U(4, 5), r = r2(U(3, 4)), h = r4(U(0.08, 0.13));
        surface.push(bump(r2(t[1] * d), r2(t[0] * d), r, h), bump(r2(-t[1] * d), r2(-t[0] * d), r, h));
        addTilt(0.7); break;
      }
      case 'double': {
        const a = U(0, Math.PI), t = dir(a), d = U(2.5, 3.5), sd = U(2.2, 3), r = r2(U(3, 3.8)), h = r4(U(0.07, 0.11));
        const nx = -t[0], ny = t[1]; // perpendicular to (cos a, sin a)
        surface.push(bump(r2(t[1] * d + nx * sd), r2(t[0] * d + ny * sd), r, h), bump(r2(-t[1] * d - nx * sd), r2(-t[0] * d - ny * sd), r, h));
        addTilt(0.6); break;
      }
      case 'knob': { const p = inner(0.35); surface.push(bump(p[0], p[1], r2(U(2.2, 3.2)), r4(U(0.06, 0.12)))); addTilt(1); break; }
      case 'shelf': {
        const p = inner(0.4), w = r2(U(2.4, 3.2)), hgt = r2(U(2, w)), sh = r4(U(0.12, 0.18));
        surface.push(plateau(blob(p[0], p[1], w, hgt, r2(U(0, 180)), [[2, r4(U(0.02, 0.06)), r2(U(0, 360))], [3, r4(U(0.02, 0.05)), r2(U(0, 360))]], 24), sh, r2(Math.max(U(1.6, 2.2), 11 * sh))));
        cupPick = [r2(p[0] + U(-0.4, 0.4)), r2(p[1] + U(-0.4, 0.4))];
        addTilt(0.8); break;
      }
    }
    const f = surfaceFn(surface);
    // cup
    const stopMax = (0.75 * afFor(stimp)) / K_SLOPE; // the ball must be able to stop within 1.5 m of the cup
    const cupOk = (c) => sdPoly(bounds, c[0], c[1]) <= -LIMITS.cupMargin && bandClear(surface, c, LIMITS.band) &&
      maxSlopeNear(f, c, LIMITS.cupRing) <= LIMITS.cupSlope && maxSlopeNear(f, c, 1.5) < stopMax;
    let cup = null;
    if (cupPick) { if (cupOk(cupPick)) cup = cupPick; }
    else {
      for (let k = 0; k < 40 && !cup; k++) {
        const c = inner(0.62);
        const g = [0, 0]; f(c[0], c[1], g);
        if (Math.sqrt(g[0] * g[0] + g[1] * g[1]) < 0.004) continue; // a dead-flat cup is dull
        if (cupOk(c)) cup = c;
      }
    }
    if (!cup) return null;
    // spots: short, mid, long, from different directions, each on a fair line
    const spots = [], ft = [], bearings = [];
    for (let b = 0; b < 3; b++) {
      const lenFt = Math.round(U(SPOT_BANDS[b][0], SPOT_BANDS[b][1]));
      const L = lenFt * FT;
      const start = U(0, 360);
      let got = null;
      for (let k = 0; k < 48 && !got; k++) {
        const deg = (start + k * 7.5) % 360;
        if (bearings.some((q) => { const d = Math.abs(((deg - q + 540) % 360) - 180); return d < 45; })) continue;
        const p = spotAt(cup, lenFt, deg);
        if (sdPoly(bounds, p[0], p[1]) > -LIMITS.spotMargin) continue;
        if (!bandClear(surface, p, LIMITS.band)) continue;
        const g = [0, 0]; f(p[0], p[1], g);
        if (Math.sqrt(g[0] * g[0] + g[1] * g[1]) > LIMITS.spotSlope) continue;
        let fair = true;
        const n = Math.max(6, Math.ceil(L / 0.5));
        for (let i = 1; i < n && fair; i++) {
          const x = p[0] + ((cup[0] - p[0]) * i) / n, y = p[1] + ((cup[1] - p[1]) * i) / n;
          if (sdPoly(bounds, x, y) > -0.6) fair = false;
          f(x, y, g);
          if (Math.sqrt(g[0] * g[0] + g[1] * g[1]) > 0.17) fair = false;
        }
        if (fair) { got = p; bearings.push(deg); }
      }
      if (!got) return null;
      spots.push(got); ft.push(lenFt);
    }
    // interesting: at least one putt must break
    let brk = 0;
    for (const p of spots) {
      const dx = cup[0] - p[0], dy = cup[1] - p[1], L = Math.sqrt(dx * dx + dy * dy);
      const g = [0, 0]; let acc = 0;
      for (let i = 1; i < 8; i++) { f(p[0] + (dx * i) / 8, p[1] + (dy * i) / 8, g); acc += Math.abs((g[0] * dy - g[1] * dx) / L); }
      brk = Math.max(brk, acc / 7);
    }
    if (brk < 0.005) return null;
    const name = pick(ADJ) + ' ' + pick(NOUN[arch]);
    return {
      id: '', name, tag: TAG[arch], kind: 'green', par: 2, stimp,
      tee: spots[0].slice(), cup, spots, spotFt: ft,
      bounds, walls: [], posts: [], surface, hazards: [], movers: [], tunnels: [], decor: [],
    };
  }
  function endless(seed) {
    const key = String(seed == null ? 0 : seed);
    const rand = rng(hashStr('holed-endless|' + key));
    let g = null;
    for (let attempt = 0; attempt < 24 && !g; attempt++) g = tryEndless(rand, attempt >= 18);
    if (!g) g = safeGreen(rand);
    g.id = 'e-' + key;
    g.seed = seed;
    return g;
  }
  // a plain tilted green that always passes every check (the generator's last resort)
  function safeGreen(rand) {
    const t = sincos(rand() * 2 * Math.PI);
    const surface = [tilt(r4(0.012 * t[0]), r4(0.012 * t[1]))];
    const cup = [0, 1.5];
    const spots = [spotAt(cup, 7, 20), spotAt(cup, 18, 140), spotAt(cup, 32, -100)];
    return {
      id: '', name: 'Plain Lean', tag: 'Tilt', kind: 'green', par: 2, stimp: 10.5,
      tee: spots[0].slice(), cup, spots, spotFt: [7, 18, 32],
      bounds: blob(0, 0, 12, 10, 0, [[2, 0.04, 0], [3, 0.03, 60]], 48),
      walls: [], posts: [], surface, hazards: [], movers: [], tunnels: [], decor: [],
    };
  }

  // ---- describe(): the label facts for one putt ---------------------------------------------------
  // { lengthFt, uphillPct, breakDir: 'left' | 'right' | 'straight', breakCups, label, source }
  // breakCups = the aim offset of physics.solve() at the cup's distance, in cup widths (0.108 m).
  // "breaks left" = the ball curves left, so you aim right of the cup.
  const CUP_W = 0.108;
  function describe(hole, from) {
    from = from || hole.from || hole.tee;
    const cup = hole.cup, dx = cup[0] - from[0], dy = cup[1] - from[1];
    const d = Math.sqrt(dx * dx + dy * dy) || 1e-6;
    const f = holeFn(hole);
    const dh = f(cup[0], cup[1]) - f(from[0], from[1]);
    const out = { lengthFt: Math.round((d / FT) * 10) / 10, uphillPct: Math.round((dh / d) * 1000) / 10, breakDir: 'straight', breakCups: 0, label: '', source: 'estimate' };
    let off = null; // lateral offset of the aim spot from the cup; + = aim left of the cup (the putt breaks right)
    const P = H.physics;
    if (P && typeof P.solve === 'function') {
      try {
        const sol = P.solve(hole, from);
        if (sol && isFinite(sol.angle)) {
          const ax = from[0] + Math.cos(sol.angle) * d, ay = from[1] + Math.sin(sol.angle) * d;
          off = (dx * (ay - cup[1]) - dy * (ax - cup[0])) / d;
          out.source = sol.ok ? 'solve' : 'solve-approx';
          out.speed = Math.round(sol.speed * 1000) / 1000;
        }
      } catch (e) { off = null; }
    }
    if (off == null) { // no physics: integrate the cross slope along the line (a die-speed estimate)
      const g = [0, 0], nx = -dy / d, ny = dx / d;
      let acc = 0;
      for (let i = 1; i < 10; i++) { f(from[0] + (dx * i) / 10, from[1] + (dy * i) / 10, g); acc += g[0] * nx + g[1] * ny; }
      const pushLeft = -K_SLOPE * (acc / 9);
      off = (-pushLeft * d * 0.75) / afFor(hole.stimp);
    }
    const cups = Math.abs(off) / CUP_W;
    out.breakCups = Math.round(cups * 10) / 10;
    out.breakDir = cups < 0.5 ? 'straight' : off > 0 ? 'right' : 'left';
    const up = out.uphillPct >= 0.75 ? ' · uphill' : out.uphillPct <= -0.75 ? ' · downhill' : '';
    out.label = Math.round(out.lengthFt) + ' ft' + up + (out.breakDir === 'straight' ? ' · straight' : ' · breaks ' + out.breakDir);
    return out;
  }
  // greens and endless greens describe their spots lazily (physics.solve costs a grid build)
  function lazyDescs(hole) {
    const cache = [];
    const at = (i) => cache[i] || (cache[i] = describe(hole, hole.spots[i]));
    Object.defineProperty(hole, 'desc', { enumerable: false, configurable: true, get: () => at(0) });
    Object.defineProperty(hole, 'descs', { enumerable: false, configurable: true, get: () => hole.spots.map((_, i) => at(i)) });
    return hole;
  }
  greens.forEach(lazyDescs);

  // ---- line greens: a real-style green built around one putt (pace, and putt's fallback) -------
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const STIMPS = [10, 10.5, 11, 11.5, 12];
  // o: { stimp, breakiness (0..1, or null for any direction), slope }
  function lineGreen(rand, L, o) {
    const U = (a, b) => a + (b - a) * rand();
    o = o || {};
    const stimp = o.stimp || STIMPS[Math.floor(rand() * STIMPS.length) % STIMPS.length];
    const af = afFor(stimp);
    // slope in the line frame: gy = rise per metre toward the cup, gx = rise per metre to the right
    const s = o.slope != null ? o.slope : U(0.004, 0.024);
    let gx, gy;
    if (o.breakiness == null) { const t = sincos(U(0, 2 * Math.PI)); gx = s * t[0]; gy = s * t[1]; }
    else {
      const b = Math.max(0, Math.min(1, o.breakiness));
      const cross = s * b, along = s * Math.sqrt(Math.max(0, 1 - b * b));
      gx = (rand() < 0.5 ? -1 : 1) * cross; gy = (rand() < 0.5 ? -1 : 1) * along;
    }
    // keep the break of long putts within a real range (about 1 m + 8 % of the length)
    const crossCap = ((1.0 + 0.08 * L) * af) / (K_SLOPE * Math.max(L, 0.5));
    if (Math.abs(gx) > crossCap) gx = Math.sign(gx) * crossCap;
    // outline: the line sits inside an organic green with room behind the ball and past the cup
    const back = 2.6, runout = Math.max(3.6, 2.6 + 0.16 * L);
    const rx = r2(Math.max(8, 0.32 * L + 5.5) * U(1, 1.12));
    const ry = r2(Math.max(7.5, (L + back + runout) / 2 / 0.9));
    const lo = L + runout - 0.9 * ry, hi = 0.9 * ry - back;
    const cy = r2(lo <= hi ? U(lo, hi) : (lo + hi) / 2);
    const cx = r2(U(-1, 1) * Math.max(0, Math.min(1.5, rx * 0.9 - (3 + 0.1 * L))));
    const waves = [[2, r4(U(0.02, 0.04)), r2(U(0, 360))], [3, r4(U(0.015, 0.03)), r2(U(0, 360))], [4, r4(U(0.005, 0.015)), r2(U(0, 360))]];
    const bounds = blob(cx, cy, rx, ry, r2(U(-6, 6)), waves, 48);
    const tee = [0, 0], cup = [0, r3(L)];
    const base = [tilt(r4(gx), r4(gy))];
    const bumps = [];
    const nb = Math.floor(rand() * 3);
    for (let i = 0; i < nb; i++) {
      const side = rand() < 0.5 ? -1 : 1;
      bumps.push(bump(r2(side * U(3.2, 6.5)), r2(U(-1, L + 2)), r2(U(2.6, 5)), r4((rand() < 0.5 ? -1 : 1) * U(0.02, 0.055))));
    }
    let surface = base.concat(bumps);
    for (let k = 0; k < 4; k++) {
      const f = surfaceFn(surface);
      const g = [0, 0];
      let ok = maxSlopeNear(f, cup, 1.0) <= 0.028;
      f(0, 0, g); ok = ok && Math.sqrt(g[0] * g[0] + g[1] * g[1]) <= 0.04;
      for (let i = 1; i < 12 && ok; i++) { f(0, (L * i) / 12, g); if (Math.sqrt(g[0] * g[0] + g[1] * g[1]) > 0.05) ok = false; }
      if (ok) break;
      if (k < 3 && bumps.length) surface = base.concat(bumps.map((b) => bump(b.at[0], b.at[1], b.r, r4(b.h * (k < 2 ? 0.5 : 0))))).filter((t) => t.type !== 'bump' || t.h !== 0);
      else { const sc = 0.028 / Math.max(1e-9, Math.sqrt(gx * gx + gy * gy)); surface = [tilt(r4(gx * Math.min(1, sc)), r4(gy * Math.min(1, sc)))]; }
    }
    const tagOf = () => {
      const up = gy * 100, cr = Math.abs(gx) * 100;
      if (cr < 0.35) return up > 0.4 ? 'Uphill' : up < -0.4 ? 'Downhill' : 'Flat';
      return cr > Math.abs(up) ? 'Sidehill' : up > 0 ? 'Uphill' : 'Downhill';
    };
    return {
      id: '', name: '', tag: tagOf(), kind: 'green', par: 2, stimp,
      tee, from: tee.slice(), cup, spots: [tee.slice()], spotFt: [Math.round((L / FT) * 10) / 10],
      bounds, walls: [], posts: [], surface, hazards: [], movers: [], tunnels: [], decor: [],
    };
  }

  // pace(seed, lengthFt, opts?): tee and cup exactly lengthFt apart, any length 3–60 ft.
  // Slope and its direction vary with the seed; ≤ 3 % within 1 m of the cup. opts.stimp overrides.
  function pace(seed, lengthFt, opts) {
    const ft = Math.max(1, Math.min(80, +lengthFt || 10));
    const key = String(seed == null ? 0 : seed);
    const rand = rng(hashStr('holed-pace|' + key));
    const h = lineGreen(rand, ft * FT, { stimp: opts && opts.stimp });
    h.spotFt = [ft];
    h.id = 'p-' + key + '-' + ft;
    h.name = ADJ[Math.floor(rand() * ADJ.length) % ADJ.length] + ' ' + ft + ' ft';
    h.desc = describe(h, h.tee);
    return h;
  }

  // putt(seed, { minFt, maxFt, breakiness }): one putt, served on a hand-made or endless green when a
  // fair spot exists at the drawn length, else on a line green. breakiness 0 = straightest line found,
  // 1 = the most break. → a hole with `from` (= tee = spots[0]) and `desc`.
  function breakProxy(f, from, cup, af) {
    const dx = cup[0] - from[0], dy = cup[1] - from[1], d = Math.sqrt(dx * dx + dy * dy);
    const g = [0, 0], nx = -dy / d, ny = dx / d;
    let acc = 0;
    for (let i = 1; i < 10; i++) { f(from[0] + (dx * i) / 10, from[1] + (dy * i) / 10, g); acc += g[0] * nx + g[1] * ny; }
    return Math.abs((K_SLOPE * (acc / 9) * d * 0.75) / af) / CUP_W;
  }
  function spotsAtLength(green, L) {
    const f = holeFn(green), cup = green.cup, out = [], g = [0, 0];
    const ft = L / FT;
    for (let k = 0; k < 48; k++) {
      const deg = k * 7.5;
      const t = sincos(deg * DEG);
      const p = [r3(cup[0] + L * t[0]), r3(cup[1] - L * t[1])];
      if (sdPoly(green.bounds, p[0], p[1]) > -LIMITS.spotMargin) continue;
      if (!bandClear(green.surface, p, LIMITS.band)) continue;
      f(p[0], p[1], g);
      if (Math.sqrt(g[0] * g[0] + g[1] * g[1]) > LIMITS.spotSlope) continue;
      let fair = true;
      const n = Math.max(4, Math.ceil(L / 0.5));
      for (let i = 1; i < n && fair; i++) {
        const x = p[0] + ((cup[0] - p[0]) * i) / n, y = p[1] + ((cup[1] - p[1]) * i) / n;
        if (sdPoly(green.bounds, x, y) > -0.6) fair = false;
        f(x, y, g);
        if (Math.sqrt(g[0] * g[0] + g[1] * g[1]) > 0.17) fair = false;
      }
      if (fair) out.push({ p, ft, proxy: breakProxy(f, p, cup, afFor(green.stimp)) });
    }
    return out;
  }
  function putt(seed, opts) {
    opts = opts || {};
    let minFt = opts.minFt == null ? 3 : +opts.minFt, maxFt = opts.maxFt == null ? 60 : +opts.maxFt;
    minFt = Math.max(1, Math.min(80, minFt)); maxFt = Math.max(minFt, Math.min(80, maxFt));
    const brk = opts.breakiness == null ? 0.5 : Math.max(0, Math.min(1, +opts.breakiness));
    const key = String(seed == null ? 0 : seed);
    const rand = rng(hashStr('holed-putt|' + key + '|' + minFt + '|' + maxFt + '|' + brk));
    let ft = minFt + (maxFt - minFt) * rand();
    ft = maxFt - minFt >= 2 ? Math.round(ft) : Math.round(ft * 10) / 10;
    const L = ft * FT;
    let base = null, choice = null;
    const roll = rand();
    // hand-made greens, picked near the breakiness (gentle greens for straight putts)
    const tries = [];
    if (roll < 0.85) {
      for (let k = 0; k < 4; k++) {
        const centre = brk * (greens.length - 1), spread = 5;
        const i = Math.max(0, Math.min(greens.length - 1, Math.round(centre + (rand() * 2 - 1) * spread)));
        tries.push(greens[i]);
      }
    }
    if (roll >= 0.6) tries.push(endless('putt-' + key + '-' + Math.floor(rand() * 1e6)));
    for (const g of tries) {
      const cands = spotsAtLength(g, L);
      if (!cands.length) continue;
      let lo = Infinity, hi = -Infinity;
      for (const c of cands) { lo = Math.min(lo, c.proxy); hi = Math.max(hi, c.proxy); }
      const target = lo + brk * (hi - lo);
      cands.sort((a, b) => Math.abs(a.proxy - target) - Math.abs(b.proxy - target));
      const pickN = Math.min(cands.length, 3);
      choice = cands[Math.floor(rand() * pickN) % pickN];
      base = g;
      break;
    }
    let hole;
    if (base) {
      hole = {};
      for (const k of Object.keys(base)) hole[k] = base[k];
      const from = choice.p;
      hole.tee = from.slice(); hole.from = from.slice(); hole.spots = [from.slice()]; hole.spotFt = [ft];
      hole.baseId = base.id;
    } else {
      hole = lineGreen(rand, L, { breakiness: brk });
      hole.spotFt = [ft];
      hole.name = ADJ[Math.floor(rand() * ADJ.length) % ADJ.length] + ' ' + NOUN.tilt[Math.floor(rand() * 5) % 5];
    }
    hole.id = 'pt-' + key + '-' + ft;
    hole.desc = describe(hole, hole.from);
    return hole;
  }

  // endless greens describe their spots lazily too
  const endlessRaw = endless;
  function endlessDesc(seed) { return lazyDescs(endlessRaw(seed)); }


  // ---- mini course: nine holes played with the same physics --------------------------------------------
  // kind 'mini': hole.bounds is the felt outline and physics rails it automatically. Extra rails are
  // hole.walls [{ a, b, e }] and posts hole.posts [{ c, r, e }], all in plan metres. Every hole is a
  // single-putt: physics.solve() holes it from the tee (checked in test/levels-test.js).
  const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const wall = (ax, ay, bx, by, e) => ({ a: [ax, ay], b: [bx, by], e: e == null ? 0.72 : e });
  const post = (x, y, r, e) => ({ c: [x, y], r: r || 0.06, e: e == null ? 0.8 : e });
  const S_Y0 = -0.1, S_Y1 = 5.9, S_AMP = 0.55;
  const sCentre = (y) => S_AMP * Math.sin(2 * Math.PI * (y - S_Y0) / (S_Y1 - S_Y0));
  function sCorridor(halfW, n) {
    const left = [], right = [];
    for (let i = 0; i <= n; i++) {
      const y = S_Y0 + (S_Y1 - S_Y0) * i / n, cx = sCentre(y);
      left.push([r2(cx - halfW), r2(y)]); right.push([r2(cx + halfW), r2(y)]);
    }
    return left.concat(right.reverse());
  }
  function miniHole(d) {
    const tee = d.tee.slice();
    return {
      id: d.id, name: d.name, tag: d.tag, kind: 'mini', par: d.par || 2, stimp: d.stimp || 9, theme: d.theme,
      tee, cup: d.cup.slice(), spots: [tee.slice()], spotFt: [Math.round(dist2(tee, d.cup) / FT * 10) / 10],
      bounds: d.bounds, walls: d.walls || [], posts: d.posts || [], surface: d.surface || [{ type: 'tilt', gx: 0, gy: 0 }],
      hazards: [], movers: [], tunnels: [], decor: [], desc: d.desc, mini: d.n,
    };
  }
  const dist2 = (a, b) => Math.sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]));

  const MINI = [
    { n: 1, id: 'm1', name: 'Cushion Call', tag: 'Bank shot', par: 2, theme: 'navy', tee: [-0.8, 0.5], cup: [0.8, 4.2],
      desc: 'A baffle blocks the straight line. Play it off a rail.',
      bounds: rect(-1.2, -0.2, 1.2, 5.0), walls: [wall(0, 1.0, 0, 2.6, 0.7)] },
    { n: 2, id: 'm2', name: 'Hillock', tag: 'Ramp and hump', par: 2, theme: 'teal', tee: [0, 0.3], cup: [0.1, 5.4],
      desc: 'A hump, then a ramp up to the cup. Pace is everything.',
      bounds: rect(-0.7, -0.2, 0.7, 6.1),
      surface: [{ type: 'bump', at: [-0.15, 1.7], r: 0.45, h: 0.05 }, { type: 'ramp', a: [0, 2.9], b: [0, 3.9], w: 30, h: 0.1 }] },
    { n: 3, id: 'm3', name: 'Mezzanine', tag: 'Two tiers', par: 2, theme: 'burgundy', tee: [-0.7, 0.4], cup: [0.5, 6.4],
      desc: 'Take the step with a firm putt and a touch of angle.',
      bounds: rect(-1.4, -0.2, 1.4, 7.2),
      surface: [{ type: 'plateau', poly: [[-1.6, 3.8], [1.6, 3.8], [1.6, 7.6], [-1.6, 7.6]], h: 0.1, edge: 0.35 }] },
    { n: 4, id: 'm4', name: 'Toll Gate', tag: 'Gap in the posts', par: 2, theme: 'emerald', tee: [-0.5, 0.3], cup: [0.4, 5.0],
      desc: 'Thread two gates of posts.',
      bounds: rect(-1.1, -0.2, 1.1, 5.7),
      posts: [post(-0.4, 1.8, 0.07), post(-0.02, 1.8, 0.07), post(-0.0, 3.4, 0.07), post(0.38, 3.4, 0.07)] },
    { n: 5, id: 'm5', name: 'Serpentine', tag: 'S-bend rails', par: 2, theme: 'navy', tee: [r2(sCentre(0.4)), 0.4], cup: [r2(sCentre(5.4)), 5.4],
      desc: 'Follow the bends or bank your way through.',
      bounds: sCorridor(0.45, 28) },
    { n: 6, id: 'm6', name: 'Wavelength', tag: 'Double break', par: 2, theme: 'emerald', tee: [0, 0.3], cup: [0, 6.0],
      desc: 'Left, then right. Read both breaks.',
      bounds: rect(-1.5, -0.2, 1.5, 6.7),
      surface: [{ type: 'bump', at: [-0.95, 2.0], r: 1.0, h: 0.06 }, { type: 'bump', at: [0.95, 4.2], r: 1.0, h: 0.06 }] },
    { n: 7, id: 'm7', name: 'Punchbowl', tag: 'Funnel', par: 2, theme: 'teal', tee: [0, -0.9], cup: [0, 1.8],
      desc: 'Anything near the bowl finds the cup.',
      bounds: (function () { const p = []; for (let i = 0; i < 40; i++) { const a = (i / 40) * 2 * Math.PI; p.push([r2(2.1 * Math.cos(a)), r2(0.5 + 2.1 * Math.sin(a))]); } return p; })(),
      surface: [{ type: 'bump', at: [0, 1.8], r: 1.0, h: -0.075 }] },
    { n: 8, id: 'm8', name: 'Plank Bridge', tag: 'Narrow bridge', par: 2, theme: 'burgundy', tee: [0, 0.3], cup: [0, 5.6],
      desc: 'A narrow bridge with rails. Keep it on the planks.',
      bounds: [[-0.7, -0.3], [0.7, -0.3], [0.7, 1.3], [0.16, 1.5], [0.16, 4.3], [0.7, 4.5], [0.7, 6.2], [-0.7, 6.2], [-0.7, 4.5], [-0.16, 4.3], [-0.16, 1.5], [-0.7, 1.3]],
      surface: [{ type: 'bump', at: [0, 2.9], r: 0.9, h: 0.045 }] },
    { n: 9, id: 'm9', name: 'The Gauntlet', tag: 'Gate, ramp and bowl', par: 3, theme: 'navy', stimp: 9.5, tee: [-0.3, 0.3], cup: [0.3, 6.9],
      desc: 'Through the gate, up the ramp, down into the bowl.',
      bounds: rect(-1.3, -0.2, 1.3, 7.7),
      posts: [post(-0.45, 1.7, 0.07), post(-0.05, 1.7, 0.07)],
      surface: [{ type: 'ramp', a: [0, 3.5], b: [0, 4.6], w: 30, h: 0.1 }, { type: 'bump', at: [0.3, 6.9], r: 0.9, h: -0.05 }] },
  ];
  const mini = MINI.map(miniHole);

  H.levels = {
    greens,
    mini,
    endless: endlessDesc,
    pace,
    putt,
    describe,
    count: greens.length,
    util: { surfaceFn, height, grad, sdPoly, inPoly, maxSlopeNear, bandClear, blob, spotAt, sincos, xexp, rng, hashStr, afFor, K_SLOPE, FT, CUP_W, LIMITS, lineGreen },
  };
})();

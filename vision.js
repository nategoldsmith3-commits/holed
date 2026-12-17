/* Holed · vision.js  (VISION)
   Putt launch speed and start direction from a static phone filming an indoor putting mat.
   API: CONTRACT.md § vision.js.  The maths runs headless in jsc; DOM code is guarded.
   Tests: jsc vision.js test/vision-test.js   (synthetic renderer, bias and 1σ per placement)

   METHOD
   1. Surface.  Green-chroma mask (greenness g = G-(R+B)/2, Otsu) at ~640 px, largest component.
      Both scan directions are tried; on every full-resolution scan line each boundary of the green
      is located to sub-pixel accuracy (half-contrast crossing of g at the steepest gradient), and
      RANSAC + least squares with MAD rejection fits the two long edges (dark border, wall junction;
      feet, putter, balls and the short ends drop out).  Mat edges are an optional cue.
   2. Vanishing point V = L1 x L2 (homogeneous).  With K (f from fovDeg across the frame's LONG side,
      69 deg for a phone's 1x camera, so portrait 1080x1920 has f = 1397 px) d = K^-1 V is the mat axis.
   3. Cups: non-green holes in the turf with a dark interior or a flat outline.  A resolvable rim (a
      108 mm circle) is fitted as a conic; its two plane-pose solutions are disambiguated by the ball
      lying on that plane, and it gives the plane when no mat edges are seen.  Thin far cups give a
      centre only (non-greenness centroid).  The TARGET LINE is start spot -> cup (cupUV hint, else
      the nearest cup ahead), re-chosen at every rest; with no cup it is the mat axis.
   4. Scale.  The resting ball's silhouette radius r (64 radial half-contrast edges, occluded rays
      rejected, robust circle fit; median over the resting frames, mean over all rests) gives its depth
      Z = f*R/(r*sqrt(cos th)) (the sqrt(cos th) undoes the oblique stretch of a sphere's image).
   5. Plane.  The ball centre moves in the plane through P0 (height R) that contains d.  Its roll
      about d comes from `gravity` ([x right, y down, z forward] in camera axes, pointing down) when
      given, else from "the phone's x axis is level" (behind the ball the roll enters at 2nd order).
      Every detection is an exact ray-plane intersection: the 1D projective map along the line
      (V -> infinity, start -> 0, scale from Z) plus the lateral coordinate.
   6. Detection.  Static-scene background of M = (R+B)/2 (foreground-gated running mean).  The ball
      is the positive excess (white on green; dark putters/shoes go negative) on a k-times downscaled
      copy in a predicted window; candidates must have the expected ball size for their spot (from
      the plane), lie ahead of the start and follow the track, which rejects putter heads, feet, legs
      and other balls.  The excess-weighted centroid at full resolution is the exposure midpoint of a
      blurred streak; the shading offset (centroid - silhouette centre, measured at rest) is removed.
      A newly placed ball is found as a still, ball-sized excess over the static scene.
   7. Fit.  Points with roll >= 8 cm (skid discarded) and full visibility.  Direction: weighted LS line
      through the start spot (startErr = atan(-dx/dy), + = left of the start->cup line).  Speed:
      weighted LS of l(t) + af/2 (t-tc)^2 = A + B (t-tc), v0 = sqrt(B^2 + 2 af A) (pure-roll speed at
      the start spot), t0 = tc - (v0-B)/af.  Sd from the fit covariance.
   8. Audio.  analyseVideo decodes the soundtrack and finds impact clicks (first-difference energy in
      2 ms hops vs the previous 50 ms); each putt gets the nearest click.  In a hidden page (browsers
      throttle playback there) it analyses every frame of [click-0.7 s, click+1.0 s] by seeking.

   SYNTHETIC ACCURACY (test/vision-test.js, 50 putts each, 720x1280 portrait, noise 2.5, blur,
   golfer, putter with practice swings, spare balls; v0 0.8-4.5 m/s, startErr +-3 deg)
     behind  0.9 m back, 0.5 m up, 60 fps:  v0 +1.4 % +- 0.45 %, startErr 0.00 +- 0.006 deg, 2 missed, 0 phantom
     behind  same at 24 fps, 1/48 s blur:   v0 +1.2 % +- 0.38 %, startErr 0.00 +- 0.006 deg, 2 missed, 0 phantom
     beside  0.6 m right, 0.9 m back, 0.6 m up, gravity: v0 +0.7 % +- 0.32 %, startErr 0.00 +- 0.043 deg, 0/0
     floor   phone 7 cm high: no putt measured (ball edges and plane both fail)
   RESIDUAL ERROR TERMS
   - scale: the radius estimator reads ~0.1-0.2 px small on shaded balls (=> v0 +0.5..1 % at r = 20 px;
     more for small balls); real cameras add blooming/sharpening of a bright ball.  Use >= 1080p.
   - ~0.5 % v0 from the streak/shading centroid at speed (perspective-weighted streaks).
   - fovDeg error: scale comes from the ball, so f enters only via perspective (small behind).
   - mat not flat / curled edges bend the edge lines -> V and d shift.
   - stimp: af only extrapolates over the 8 cm skid zone; skid longer than 8 cm biases v0 low.
   - rolling shutter: vertical image motion (behind) scales time by ~readout/frame; pass readoutS.
   - camera roll without gravity: second order behind the ball, first order beside it. */
(function () {
  'use strict';
  const G = globalThis;
  const H = (G.Holed = G.Holed || {});
  const BALL_D = 0.04267, BALL_R = BALL_D / 2, FT = 0.3048;
  const afFor = (stimp) => (1.8288 * 1.8288) / (2 * (stimp || 11) * FT);

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const sc = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const unit = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  function median(arr) {
    const n = arr.length; if (!n) return NaN;
    const s = Float64Array.from(arr).sort();
    return n & 1 ? s[n >> 1] : 0.5 * (s[n / 2 - 1] + s[n / 2]);
  }

  function asImage(frame) {
    if (frame && frame.data && frame.width) return frame;
    if (frame && typeof frame.getContext === 'function') {
      return frame.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, frame.width, frame.height);
    }
    throw new Error('vision: unsupported frame');
  }
  // Working channels.  ch 0: M = (R+B)/2 (ball >> mat).  ch 1: greenness G-(R+B)/2 (mat >> floor).
  // Coordinates: pixel (i, j) has its centre at (i, j).
  function sampleCh(img, x, y, ch) {
    const W = img.width, d = img.data;
    if (!(x >= 0 && y >= 0 && x < W - 1 && y < img.height - 1)) return NaN;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, p = (y0 * W + x0) * 4, r = W * 4;
    const v = ch ? (q) => d[q + 1] - 0.5 * (d[q] + d[q + 2]) : (q) => 0.5 * (d[q] + d[q + 2]);
    return (v(p) * (1 - fx) + v(p + 4) * fx) * (1 - fy) + (v(p + r) * (1 - fx) + v(p + r + 4) * fx) * fy;
  }

  // q = a + b*p, least squares with iterative MAD rejection
  function robustLine(P, Q) {
    const n = P.length; if (n < 8) return null;
    const keep = new Uint8Array(n).fill(1); let a = 0, b = 0, s = 0, m = n;
    for (let it = 0; it < 10; it++) {
      let sw = 0, sp = 0, sq = 0;
      for (let i = 0; i < n; i++) if (keep[i]) { sw++; sp += P[i]; sq += Q[i]; }
      if (sw < 8) return null;
      const mp = sp / sw, mq = sq / sw; let spp = 0, spq = 0;
      for (let i = 0; i < n; i++) if (keep[i]) { const p = P[i] - mp; spp += p * p; spq += p * (Q[i] - mq); }
      b = spq / spp; a = mq - b * mp;
      const res = []; for (let i = 0; i < n; i++) if (keep[i]) res.push(Math.abs(Q[i] - a - b * P[i]));
      s = 1.4826 * median(res); const thr = Math.max(3 * s, 0.2);
      let ch = 0; m = 0;
      for (let i = 0; i < n; i++) { const k = Math.abs(Q[i] - a - b * P[i]) < thr ? 1 : 0; if (k !== keep[i]) { keep[i] = k; ch++; } m += k; }
      if (!ch) break;
    }
    return { a, b, s, n: m };
  }

  // RANSAC seed (perpendicular tolerance tol px) then robustLine on the consensus set
  function ransacLine(P, Q, tol) {
    const n = P.length; if (n < 20) return null;
    let seed = 12345, best = null, bc = 0; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let it = 0; it < 400; it++) {
      const i = (rnd() * n) | 0, j = (rnd() * n) | 0; if (Math.abs(P[i] - P[j]) < 8) continue;
      const b = (Q[j] - Q[i]) / (P[j] - P[i]), a = Q[i] - b * P[i], k = Math.sqrt(1 + b * b); let c = 0;
      for (let m = 0; m < n; m++) if (Math.abs(Q[m] - a - b * P[m]) < tol * k) c++;
      if (c > bc) { bc = c; best = [a, b, k]; }
    }
    if (!best || bc < 20) return null;
    const Pi = [], Qi = []; for (let m = 0; m < n; m++) if (Math.abs(Q[m] - best[0] - best[1] * P[m]) < 2 * tol * best[2]) { Pi.push(P[m]); Qi.push(Q[m]); }
    const f = robustLine(Pi, Qi); if (!f) return null;
    let lo = Infinity, hi = -Infinity; for (const p of Pi) { lo = Math.min(lo, p); hi = Math.max(hi, p); }
    f.len = (hi - lo) * Math.sqrt(1 + f.b * f.b); return f;
  }

  function solve3(A, y) {
    const det = (M) => M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
    const D = det(A); if (!D) return null;
    return [0, 1, 2].map((c) => det(A.map((row, r) => row.map((v, k) => (k === c ? y[r] : v)))) / D);
  }
  // Kasa circle fit with MAD rejection
  function robustCircle(xs, ys) {
    const n = xs.length; const keep = new Uint8Array(n).fill(1); let C = null;
    for (let it = 0; it < 6; it++) {
      let mx = 0, my = 0, m = 0;
      for (let i = 0; i < n; i++) if (keep[i]) { mx += xs[i]; my += ys[i]; m++; }
      if (m < 8) return C; mx /= m; my /= m;
      const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], y = [0, 0, 0];
      for (let i = 0; i < n; i++) if (keep[i]) {
        const x = xs[i] - mx, yv = ys[i] - my, z = x * x + yv * yv, v = [x, yv, 1];
        for (let r = 0; r < 3; r++) { y[r] -= v[r] * z; for (let c = 0; c < 3; c++) S[r][c] += v[r] * v[c]; }
      }
      const s = solve3(S, y); if (!s) return C;
      C = { cx: mx - s[0] / 2, cy: my - s[1] / 2, r: Math.sqrt(Math.max(0, (s[0] * s[0] + s[1] * s[1]) / 4 - s[2])), n: m };
      const res = []; for (let i = 0; i < n; i++) if (keep[i]) res.push(Math.abs(Math.hypot(xs[i] - C.cx, ys[i] - C.cy) - C.r));
      const thr = Math.max(3 * 1.4826 * median(res), 0.25); let ch = 0;
      for (let i = 0; i < n; i++) { const k = Math.abs(Math.hypot(xs[i] - C.cx, ys[i] - C.cy) - C.r) < thr ? 1 : 0; if (k !== keep[i]) { keep[i] = k; ch++; } }
      if (!ch) break;
    }
    return C;
  }

  // 8-connected components of mask (w x h); optional val adds mass-weighted centroids
  function components(mask, w, h, val) {
    const lab = new Int32Array(w * h).fill(-1), comps = [], stack = new Int32Array(w * h);
    for (let s = 0; s < w * h; s++) {
      if (!mask[s] || lab[s] >= 0) continue;
      const c = { id: comps.length, n: 0, x0: w, x1: -1, y0: h, y1: -1, sx: 0, sy: 0, m: 0, mx: 0, my: 0 };
      let sp = 0; stack[sp++] = s; lab[s] = c.id;
      while (sp) {
        const q = stack[--sp], x = q % w, y = (q / w) | 0;
        c.n++; c.sx += x; c.sy += y;
        if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
        if (val) { const v = val[q]; c.m += v; c.mx += v * x; c.my += v * y; }
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
          const r = Y * w + X; if (mask[r] && lab[r] < 0) { lab[r] = c.id; stack[sp++] = r; }
        }
      }
      comps.push(c);
    }
    return { lab, comps };
  }

  function otsu(vals, lo, hi) {
    const NB = 128, hist = new Float64Array(NB), bw = (hi - lo) / NB; let tot = 0, sum = 0;
    for (const v of vals) { const b = clamp(((v - lo) / bw) | 0, 0, NB - 1); hist[b]++; }
    for (let i = 0; i < NB; i++) { tot += hist[i]; sum += i * hist[i]; }
    let wB = 0, sB = 0, best = -1, bt = 0;
    for (let i = 0; i < NB; i++) {
      wB += hist[i]; if (!wB) continue; const wF = tot - wB; if (!wF) break;
      sB += i * hist[i]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; bt = i; }
    }
    return lo + (bt + 1) * bw;
  }

  // weighted LS fit of the roll.  pts: {t, x, y, sx, sl}
  function fitRoll(pts, af, skid) {
    let use = pts.filter((p) => Math.hypot(p.x, p.y) >= skid);
    if (use.length < 4) return null;
    let b = 0, s2x = 1, sxy = 1;
    for (let it = 0; it < 3; it++) {            // direction through the start spot, x = b*y
      let num = 0, den = 0;
      for (const p of use) { const w = 1 / (p.sx * p.sx); num += w * p.x * p.y; den += w * p.y * p.y; }
      b = num / den; sxy = den;
      let chi = 0; for (const p of use) chi += ((p.x - b * p.y) / p.sx) ** 2;
      s2x = Math.max(1, chi / Math.max(1, use.length - 1));
      const lim = 4 * Math.sqrt(s2x);
      const nu = use.filter((p) => Math.abs(p.x - b * p.y) / p.sx < lim);
      if (nu.length === use.length || nu.length < 4) break; use = nu;
    }
    const cs = 1 / Math.sqrt(1 + b * b);
    let A = 0, B = 0, tc = 0, varA = 0, varB = 0, s2 = 1;
    for (let it = 0; it < 3; it++) {
      let sw = 0, st = 0; for (const p of use) { const w = 1 / (p.sl * p.sl); sw += w; st += w * p.t; } tc = st / sw;
      let sz = 0, stt = 0, stz = 0;
      for (const p of use) { const w = 1 / (p.sl * p.sl), dt = p.t - tc, z = (b * p.x + p.y) * cs + 0.5 * af * dt * dt; sz += w * z; stt += w * dt * dt; stz += w * dt * z; }
      A = sz / sw; B = stz / stt;
      let chi = 0; for (const p of use) { const dt = p.t - tc; chi += (((b * p.x + p.y) * cs + 0.5 * af * dt * dt - A - B * dt) / p.sl) ** 2; }
      s2 = Math.max(1, chi / Math.max(1, use.length - 2)); varA = s2 / sw; varB = s2 / stt;
      const lim = 4 * Math.sqrt(s2);
      const nu = use.filter((p) => { const dt = p.t - tc; return Math.abs((b * p.x + p.y) * cs + 0.5 * af * dt * dt - A - B * dt) / p.sl < lim; });
      if (nu.length === use.length || nu.length < 4) break; use = nu;
    }
    const v0 = Math.sqrt(Math.max(1e-9, B * B + 2 * af * A));
    const v0Sd = Math.sqrt((B / v0) ** 2 * varB + (af / v0) ** 2 * varA);
    const startErr = Math.atan(-b), startErrSd = Math.sqrt(s2x / sxy) / (1 + b * b);
    return { v0, v0Sd, startErr, startErrSd, t0: tc - (v0 - B) / af, n: use.length, A, B, tc };
  }

  const V = (H.vision = H.vision || {});
  Object.assign(V, { BALL_D, afFor, fitRoll, robustLine, ransacLine, robustCircle, _u: { dot, cross, sc, add, sub, unit, median, sampleCh, asImage, components, otsu } });

  // ---- conics: the cup rim (a 108 mm circle on the ground) --------------------------------------
  function solveN(A, b) {
    const n = b.length, M = A.map((r, i) => r.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (!(Math.abs(M[p][c]) > 1e-300)) return null;
      const t = M[c]; M[c] = M[p]; M[p] = t;
      for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    const x = new Array(n);
    for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
    return x;
  }
  const mm3 = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
  const tr3 = (A) => [0, 1, 2].map((i) => [A[0][i], A[1][i], A[2][i]]);
  const conicAt = (C, x, y) => C[0][0] * x * x + 2 * C[0][1] * x * y + C[1][1] * y * y + 2 * C[0][2] * x + 2 * C[1][2] * y + C[2][2];
  // general conic through edge points (a + c = 1), robust; returns the 3x3 pixel conic and inliers
  function fitConic(xs, ys) {
    const n = xs.length; if (n < 12) return null;
    let mx = 0, my = 0; for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; } mx /= n; my /= n;
    let s = 0; for (let i = 0; i < n; i++) s += Math.hypot(xs[i] - mx, ys[i] - my); s = s / n || 1;
    const keep = new Uint8Array(n).fill(1); let C = null;
    for (let it = 0; it < 8; it++) {
      const A = [0, 1, 2, 3, 4].map(() => [0, 0, 0, 0, 0]), b = [0, 0, 0, 0, 0]; let m = 0;
      for (let i = 0; i < n; i++) if (keep[i]) {
        const x = (xs[i] - mx) / s, y = (ys[i] - my) / s, row = [x * x - y * y, x * y, x, y, 1], rhs = -y * y; m++;
        for (let r = 0; r < 5; r++) { b[r] += row[r] * rhs; for (let c = 0; c < 5; c++) A[r][c] += row[r] * row[c]; }
      }
      if (m < 12) break;
      const p = solveN(A, b); if (!p) break;
      const Cn = [[p[0], p[1] / 2, p[2] / 2], [p[1] / 2, 1 - p[0], p[3] / 2], [p[2] / 2, p[3] / 2, p[4]]];
      const T = [[1 / s, 0, -mx / s], [0, 1 / s, -my / s], [0, 0, 1]];
      C = mm3(tr3(T), mm3(Cn, T));
      const res = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const x = xs[i], y = ys[i], gx = 2 * (C[0][0] * x + C[0][1] * y + C[0][2]), gy = 2 * (C[0][1] * x + C[1][1] * y + C[1][2]);
        res[i] = Math.abs(conicAt(C, x, y)) / (Math.hypot(gx, gy) || 1e-12);
      }
      const kr = []; for (let i = 0; i < n; i++) if (keep[i]) kr.push(res[i]);
      const thr = Math.max(3 * 1.4826 * median(kr), 0.25); let ch = 0;
      for (let i = 0; i < n; i++) { const k = res[i] < thr ? 1 : 0; if (k !== keep[i]) { keep[i] = k; ch++; } }
      if (!ch) break;
    }
    if (!C || C[0][1] * C[0][1] - C[0][0] * C[1][1] >= 0) return null;  // not an ellipse
    const ix = [], iy = []; for (let i = 0; i < n; i++) if (keep[i]) { ix.push(xs[i]); iy.push(ys[i]); }
    return { C, xs: ix, ys: iy };
  }
  function eigSym3(A0) {
    const a = A0.map((r) => r.slice()), Vv = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (let sw = 0; sw < 60; sw++) {
      if (a[0][1] * a[0][1] + a[0][2] * a[0][2] + a[1][2] * a[1][2] < 1e-30 * (a[0][0] * a[0][0] + a[1][1] * a[1][1] + a[2][2] * a[2][2])) break;
      for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
        if (!a[p][q]) continue;
        const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 3; k++) { const x = a[k][p], y = a[k][q]; a[k][p] = c * x - s * y; a[k][q] = s * x + c * y; }
        for (let k = 0; k < 3; k++) { const x = a[p][k], y = a[q][k]; a[p][k] = c * x - s * y; a[q][k] = s * x + c * y; }
        for (let k = 0; k < 3; k++) { const x = Vv[k][p], y = Vv[k][q]; Vv[k][p] = c * x - s * y; Vv[k][q] = s * x + c * y; }
      }
    }
    return [0, 1, 2].map((i) => ({ l: a[i][i], v: [Vv[0][i], Vv[1][i], Vv[2][i]] }));
  }
  // the two plane normals whose sections of the image cone are circles (camera on the +n side)
  function circleNormals(Cimg, f, cx, cy) {
    const K = [[f, 0, cx], [0, f, cy], [0, 0, 1]];
    let E = eigSym3(mm3(tr3(K), mm3(Cimg, K)));
    if (E.filter((e) => e.l > 0).length < 2) E = E.map((e) => ({ l: -e.l, v: e.v }));
    E.sort((p, q) => q.l - p.l);                       // l1 >= l2 > 0 > l3
    const [e1, e2, e3] = E; if (!(e2.l > 0 && e3.l < 0)) return [];
    const g = Math.sqrt((e1.l - e2.l) / (e1.l - e3.l)), h = Math.sqrt((e2.l - e3.l) / (e1.l - e3.l));
    return [1, -1].map((sg) => unit(add(sc(e1.v, sg * g), sc(e3.v, h))));
  }
  // back-project rim points onto the plane with normal n; the rim radius fixes the scale
  function circleOnPlane(xs, ys, n, f, cx, cy, rad) {
    const u1 = unit(cross(n, Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])), u2 = cross(n, u1);
    const px = [], py = [];
    for (let i = 0; i < xs.length; i++) {
      const r = [(xs[i] - cx) / f, (ys[i] - cy) / f, 1], dn = dot(n, r); if (dn >= 0) continue;
      const X = sc(r, -1 / dn); px.push(dot(X, u1)); py.push(dot(X, u2));
    }
    const c = robustCircle(px, py); if (!c || !(c.r > 0)) return null;
    const s = rad / c.r;
    return { C: sc(add(add(sc(u1, c.cx), sc(u2, c.cy)), sc(n, -1)), s), h: -s };
  }
  Object.assign(V, { fitConic, eigSym3, circleNormals, circleOnPlane });

  // ---- scene analysis --------------------------------------------------------------------------
  function lowres(img, k) {
    const W = img.width, d = img.data, gw = Math.floor(W / k), gh = Math.floor(img.height / k), N = gw * gh;
    const M = new Float32Array(N), Gr = new Float32Array(N), Y = new Float32Array(N), st = Math.max(1, k >> 1);
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      let m = 0, g = 0, y = 0, c = 0;
      for (let yy = j * k; yy < j * k + k; yy += st) for (let xx = i * k; xx < i * k + k; xx += st) {
        const p = (yy * W + xx) * 4, r = d[p], gg = d[p + 1], b = d[p + 2];
        m += 0.5 * (r + b); g += gg - 0.5 * (r + b); y += 0.3 * r + 0.59 * gg + 0.11 * b; c++;
      }
      const q = j * gw + i; M[q] = m / c; Gr[q] = g / c; Y[q] = y / c;
    }
    return { k, gw, gh, M, Gr, Y };
  }
  // sub-pixel greenness edge on one scan line.  b: first pixel index past the coarse boundary
  // on the outside, dir: +1 if the inside is at larger indices.
  function subEdge(img, vertical, line, b, dir, hw) {
    const W = img.width, Hh = img.height, d = img.data, g = [];
    for (let s = -hw; s <= hw; s++) {
      const p = b + dir * s, x = vertical ? p : line, y = vertical ? line : p;
      if (x < 0 || y < 0 || x >= W || y >= Hh) return null;
      const q = (y * W + x) * 4; g.push(d[q + 1] - 0.5 * (d[q] + d[q + 2]));
    }
    const n = g.length, out = (g[0] + g[1] + g[2] + g[3]) / 4, inn = (g[n - 1] + g[n - 2] + g[n - 3] + g[n - 4]) / 4;
    if (inn - out < 15) return null;
    const half = 0.5 * (inn + out); let best = -1, bg = 0;
    for (let i = 1; i < n - 2; i++) { const gr = g[i + 1] - g[i]; if (gr > bg && g[i] < half + 0.4 * (inn - out) && g[i + 1] > half - 0.4 * (inn - out)) { bg = gr; best = i; } }
    if (best < 0) return null;
    for (let w = 0; w < 4; w++) for (const i of [best - w, best + w]) {
      if (i >= 0 && i < n - 1 && g[i] < half && g[i + 1] >= half) return b + dir * (i - hw + (half - g[i]) / (g[i + 1] - g[i]));
    }
    return null;
  }

  class MatTracker {
    constructor(o = {}) {
      this.opts = o; this.fovDeg = o.fovDeg || 69; this.stimp = o.matStimp || 11; this.af = afFor(this.stimp);
      this.matWidth = o.matWidth || null; this.skid = o.skidM != null ? o.skidM : 0.08; this.readoutS = o.readoutS || 0;
      this.cupR = (o.cupD || 0.108) / 2; this.maxT = o.maxT || 0.8;
      this.gravity = o.gravity ? unit(o.gravity) : null;
      this.hints = {}; this.state = 'uncal'; this.cal = null; this.track = []; this.frameNo = 0; this.hcList = [];
      if (o.width) this._size(o.width, o.height);
    }
    _size(w, h) {
      if (this.W === w && this.H === h) return;
      this.W = w; this.H = h; this.f = Math.max(w, h) / 2 / Math.tan(this.fovDeg * Math.PI / 360);
      this.cx = (w - 1) / 2; this.cy = (h - 1) / 2; this.bg = null;
    }
    _ray(u, v) { return [(u - this.cx) / this.f, (v - this.cy) / this.f, 1]; }
    _proj(X) { return X[2] > 1e-6 ? [this.cx + this.f * X[0] / X[2], this.cy + this.f * X[1] / X[2]] : null; }
    _onPlane(u, v, h) { const r = this._ray(u, v), dn = dot(this.n, r); return dn < -1e-9 ? sc(r, h / dn) : null; }
    _sphere(u, v, rpx) { const r = this._ray(u, v), cs = 1 / Math.hypot(r[0], r[1], 1); return sc(r, this.f * BALL_R / (rpx * Math.sqrt(cs))); }
    toMat(u, v) { const X = this._onPlane(u, v, this.hc); if (!X) return null; const q = sub(X, this.P0); return [dot(q, this.e), dot(q, this.d)]; }
    fromMat(x, y, z) { return this._proj(add(add(this.P0, sc(this.n, z || 0)), add(sc(this.e, x), sc(this.d, y)))); }
    _rExp(u, v) {
      const X = this._onPlane(u, v, this.hc); if (!X) return 0;
      const r = this._ray(u, v), cs = 1 / Math.hypot(r[0], r[1], 1); return this.f * BALL_R / (X[2] * Math.sqrt(cs));
    }

    // ball silhouette: radial half-contrast edges + robust circle; centre: excess-weighted centroid
    _measureBall(img, u, v, r0) {
      let cu = u, cv = v, r = r0, out = null;
      for (let pass = 0; pass < 3; pass++) {
        const ring = [];
        for (let a = 0; a < 48; a++) { const th = a * Math.PI / 24; for (const q of [1.9, 2.3]) { const m = sampleCh(img, cu + q * r * Math.cos(th), cv + q * r * Math.sin(th), 0); if (m === m) ring.push(m); } }
        const Mbg = median(ring), xs = [], ys = [];
        for (let a = 0; a < 64; a++) {
          const th = a * Math.PI / 32, c = Math.cos(th), s = Math.sin(th), at = (q) => sampleCh(img, cu + c * q * r, cv + s * q * r, 0);
          const ein = this.edgeIn || 1.5, qi = Math.max(0.6, 1 - ein / r), qo = Math.min(1.6, 1 + 2.5 / r);
          const mi = (at(qi) + at(qi - 0.6 / r)) / 2, mo = (at(qo) + at(qo + 0.6 / r)) / 2;
          if (!(mi - mo > 15) || Math.abs(mo - Mbg) > 20) continue;      // low contrast, or an occluder outside
          const half = 0.5 * (mi + mo), st = 0.2 / r; let pq = qi, pm = at(qi), hit = null;
          for (let q = qi + st; q <= qo; q += st) { const m = at(q); if (pm >= half && m < half) { hit = pq + (q - pq) * (pm - half) / (pm - m); break; } pq = q; pm = m; }
          if (hit !== null) { xs.push(cu + c * hit * r); ys.push(cv + s * hit * r); }
        }
        if (xs.length < 16) return out;
        const C = robustCircle(xs, ys); if (!C || !(C.r > 1.5) || C.r > 3 * r0) return out;
        const cen = this._centroid(img, C.cx - 1.3 * C.r, C.cy - 1.3 * C.r, C.cx + 1.3 * C.r, C.cy + 1.3 * C.r, null, Mbg, [C.cx, C.cy, C.r + 1.5]);
        if (!cen) return out;
        out = { u: cen.u, v: cen.v, r: C.r, cu: C.cx, cv: C.cy, mass: cen.mass, Mbg, nEdge: C.n };
        cu = C.cx; cv = C.cy; r = C.r;
      }
      return out;
    }
    // excess-weighted centroid in a full-res window; ref = per-pixel background (Float32Array) or constant
    _centroid(img, x0, y0, x1, y1, bgArr, bgC, disc) {
      const W = img.width, d = img.data, FL = 6;
      x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(W - 1, Math.ceil(x1)); y1 = Math.min(img.height - 1, Math.ceil(y1));
      let sw = 0, su = 0, sv = 0;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        if (disc && (x - disc[0]) * (x - disc[0]) + (y - disc[1]) * (y - disc[1]) > disc[2] * disc[2]) continue;
        const q = y * W + x, p = q * 4, w = 0.5 * (d[p] + d[p + 2]) - (bgArr ? bgArr[q] : bgC) - FL;
        if (w > 0) { sw += w; su += w * x; sv += w * y; }
      }
      return sw > 0 ? { u: su / sw, v: sv / sw, mass: sw, edge: x0 === 0 || y0 === 0 || x1 === W - 1 || y1 === img.height - 1 } : null;
    }

    // both scan directions; keep the pair of long edges that converge beyond the ball (the mat recedes)
    _matEdges(img, L, lab, mat, ball) {
      let best = null;
      for (const vertical of [true, false]) {
        const E = this._matEdges1(img, L, lab, mat, vertical);
        let score = (E.L1 ? E.L1.fit.n : 0) + (E.L2 ? E.L2.fit.n : 0);
        if (E.V) {
          const vx = E.V[0] / E.V[2], vy = E.V[1] / E.V[2], far = Math.abs(E.V[2]) < 1e-9 || Math.hypot(vx - this.cx, vy - this.cy) > 6 * Math.max(this.W, this.H);
          if (far || Math.abs(vx - this.cx) > this.W || (ball && vy > ball.v)) { E.V = null; score *= 0.3; }   // supported placements look along the mat: V lies within ~1 frame width, beyond the ball
          else score *= 2;
        }
        if (!best || score > best.score) best = Object.assign(E, { score });
      }
      return best;
    }
    _matEdges1(img, L, lab, mat, vertical) {
      const { k, gw, gh } = L;
      const nL = vertical ? gh : gw, nA = vertical ? gw : gh, lo = new Int32Array(nL).fill(-1), hi = new Int32Array(nL).fill(-1);
      for (let q = 0; q < gw * gh; q++) if (lab[q] === mat.id) {
        const x = q % gw, y = (q / gw) | 0, l = vertical ? y : x, p = vertical ? x : y;
        if (lo[l] < 0 || p < lo[l]) lo[l] = p; if (p > hi[l]) hi[l] = p;
      }
      const used = []; for (let l = 0; l < nL; l++) if (lo[l] >= 0 && hi[l] - lo[l] >= 4) used.push(l);
      const trim = Math.ceil(used.length * 0.03), P = [[], []], Q = [[], []], hw = 2 * k + 4;
      for (let ii = trim; ii < used.length - trim; ii++) {
        const l = used[ii];
        for (let s = 0; s < k; s += Math.max(1, k >> 1)) {
          const line = l * k + s;
          for (let side = 0; side < 2; side++) {
            const c = side ? hi[l] : lo[l]; if (c <= 0 || c >= nA - 1) continue;
            const q = subEdge(img, vertical, line, side ? (c + 1) * k : c * k - 1, side ? -1 : 1, hw);
            if (q !== null) { P[side].push(line); Q[side].push(q); }
          }
        }
      }
      const ext = Math.max(this.W, this.H), lines = [];
      for (let side = 0; side < 2; side++) {
        const f = ransacLine(P[side], Q[side], 1.5), good = f && f.n >= 30 && f.len > 0.12 * ext && f.s < 1.5;
        lines.push(good ? (vertical ? [1, -f.b, -f.a] : [-f.b, 1, -f.a]) : null);
        if (good) lines[side].fit = f;
      }
      const out = { vertical, L1: lines[0], L2: lines[1], n: [P[0].length, P[1].length] };
      if (lines[0] && lines[1]) { let Vh = cross(lines[0], lines[1]); if (Vh[2] < 0) Vh = sc(Vh, -1); out.V = Vh; }
      return out;
    }

    // non-greenness-weighted centroid of the hole at full resolution (for cups too thin for a rim fit)
    _cupCentre(img, c, turfG) {
      const k = c.k, x0 = Math.max(0, Math.round(c.u - c.bw * k / 2 - k - 2)), x1 = Math.min(this.W - 1, Math.round(c.u + c.bw * k / 2 + k + 2));
      const y0 = Math.max(0, Math.round(c.v - c.bh * k / 2 - k - 2)), y1 = Math.min(this.H - 1, Math.round(c.v + c.bh * k / 2 + k + 2)), d = img.data, g0 = 0.6 * turfG;
      let sw = 0, su = 0, sv = 0;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const p = (y * this.W + x) * 4, w = clamp((g0 - (d[p + 1] - 0.5 * (d[p] + d[p + 2]))) / g0, 0, 1); sw += w; su += w * x; sv += w * y; }
      return sw > 0 ? [su / sw, sv / sw] : [c.u, c.v];
    }
    _fitCup(img, cup, turfG) {
      const u0 = cup.u, v0 = cup.v, ext = Math.max(cup.bw, cup.bh) * cup.k * 0.75 + 2 * cup.k + 3, half = 0.5 * (cup.g + turfG), xs = [], ys = [];
      for (let a = 0; a < 120; a++) {
        const th = a * Math.PI / 60, c = Math.cos(th), s = Math.sin(th); let pr = null, pg = null;
        for (let r = ext; r >= 0; r -= 0.5) {
          const g = sampleCh(img, u0 + c * r, v0 + s * r, 1); if (g !== g) { pg = null; continue; }
          if (pg !== null && pg >= half && g < half && sampleCh(img, u0 + c * (r - 1), v0 + s * (r - 1), 1) < half) {
            const rr = pr - 0.5 * (pg - half) / (pg - g); xs.push(u0 + c * rr); ys.push(v0 + s * rr); break;
          }
          pr = r; pg = g;
        }
      }
      const F = fitConic(xs, ys); if (!F || F.xs.length < 24) return null;
      const C = F.C, D = C[0][0] * C[1][1] - C[0][1] * C[0][1];
      const ucen = (C[0][1] * C[1][2] - C[1][1] * C[0][2]) / D, vcen = (C[0][1] * C[0][2] - C[0][0] * C[1][2]) / D;
      const ev = eigSym3([[C[0][0], C[0][1], 0], [C[0][1], C[1][1], 0], [0, 0, 1e30]]).filter((e) => e.l < 1e29).map((e) => e.l);
      const k0 = -conicAt(C, ucen, vcen), ax = ev.map((l) => Math.sqrt(Math.abs(k0 / l)));
      return { C, xs: F.xs, ys: F.ys, u: ucen, v: vcen, minor: Math.min(ax[0], ax[1]), major: Math.max(ax[0], ax[1]), normals: circleNormals(C, this.f, this.cx, this.cy) };
    }

    // auto-finds the green surface, its long edges, the cups and the ball; taps are optional hints
    calibrate(frame, o = {}) {
      const img = asImage(frame); this._size(img.width, img.height);
      if (o.gravity) this.gravity = unit(o.gravity);
      if (o.ballUV) this.hints.ballUV = o.ballUV;
      if (o.cupUV) this.hints.cupUV = o.cupUV;
      const fail = (why) => { this.calWhy = why; return { ok: false, quality: 0, why }; };
      const k = Math.max(1, Math.round(Math.max(this.W, this.H) / 640)), L = lowres(img, k), N = L.gw * L.gh;
      const thr = Math.max(12, otsu(L.Gr, -80, 160)), turf = new Uint8Array(N);
      for (let i = 0; i < N; i++) turf[i] = L.Gr[i] > thr ? 1 : 0;
      const tc = components(turf, L.gw, L.gh); let mat = null;
      for (const c of tc.comps) if (!mat || c.n > mat.n) mat = c;
      if (!mat || mat.n < 0.03 * N) return fail('no green surface in view');
      const sM = [], sG = [], sY = [];
      for (let q = 0; q < N; q += 3) if (tc.lab[q] === mat.id) { sM.push(L.M[q]); sG.push(L.Gr[q]); sY.push(L.Y[q]); }
      const turfM = median(sM), turfG = median(sG), turfY = median(sY);
      const non = new Uint8Array(N); for (let i = 0; i < N; i++) non[i] = 1 - turf[i];
      const nc = components(non, L.gw, L.gh), cups = [], balls = [];
      for (const c of nc.comps) {
        if (c.n > 0.02 * N || c.x0 === 0 || c.y0 === 0 || c.x1 === L.gw - 1 || c.y1 === L.gh - 1) continue;
        let ring = 0, rn = 0;
        for (let y = c.y0 - 2; y <= c.y1 + 2; y++) for (let x = c.x0 - 2; x <= c.x1 + 2; x++) {
          if (x > c.x0 - 2 && x < c.x1 + 2 && y > c.y0 - 2 && y < c.y1 + 2) continue;
          if (x < 0 || y < 0 || x >= L.gw || y >= L.gh) continue; rn++; if (tc.lab[y * L.gw + x] === mat.id) ring++;
        }
        if (ring < 0.6 * rn) continue;
        let m = 0, g = 0, dark = 0;
        for (let y = c.y0; y <= c.y1; y++) for (let x = c.x0; x <= c.x1; x++) {
          const q = y * L.gw + x; if (nc.lab[q] !== c.id) continue; m += L.M[q]; g += L.Gr[q]; if (L.Y[q] < 0.6 * turfY) dark++;
        }
        const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1;
        const o2 = { u: (c.sx / c.n) * k + (k - 1) / 2, v: (c.sy / c.n) * k + (k - 1) / 2, n: c.n, bw, bh, k, g: g / c.n };
        if ((dark >= Math.max(1, 0.12 * c.n) && bw >= 2) || (bw >= 2.2 * bh && bw >= 3)) cups.push(o2);
      }
      const bright = new Uint8Array(N), bthr = Math.max(40, 0.3 * (255 - turfM));
      for (let i = 0; i < N; i++) bright[i] = L.M[i] - turfM > bthr && L.Gr[i] < 0.5 * turfG ? 1 : 0;
      for (const c of components(bright, L.gw, L.gh).comps) {
        const bw = c.x1 - c.x0 + 1, bh = c.y1 - c.y0 + 1;
        if (c.n > 0.01 * N || Math.max(bw, bh) > 1.7 * Math.min(bw, bh) + 1 || c.n < 0.45 * bw * bh) continue;
        const cxl = Math.round(c.sx / c.n), cyl = Math.round(c.sy / c.n), rr = Math.max(bw, bh); let ring = 0, rn = 0;
        for (let a = 0; a < 16; a++) { const x = Math.round(cxl + 1.2 * rr * Math.cos(a * 0.3927)), y = Math.round(cyl + 1.2 * rr * Math.sin(a * 0.3927)); if (x < 0 || y < 0 || x >= L.gw || y >= L.gh) continue; rn++; if (tc.lab[y * L.gw + x] === mat.id) ring++; }
        if (ring < 0.4 * rn) continue;
        balls.push({ u: (c.sx / c.n) * k + (k - 1) / 2, v: (c.sy / c.n) * k + (k - 1) / 2, n: c.n, r: Math.sqrt(c.n / Math.PI) * k });
      }
      if (!balls.length) return fail('no ball found on the surface');
      const hb = this.hints.ballUV; let mb = null;
      balls.sort((a, b) => (hb ? Math.hypot(a.u - hb[0], a.v - hb[1]) - Math.hypot(b.u - hb[0], b.v - hb[1]) : b.r - a.r));
      for (const b of balls.slice(0, 8)) {          // biggest (nearest) first; white shoes etc. fail the outline test
        const m = this._measureBall(img, b.u, b.v, Math.max(2, b.r));
        if (m && m.nEdge >= 32 && Math.abs(m.r / Math.max(2, b.r) - 1) < 0.5) { mb = m; break; }
      }
      if (!mb) return fail('ball outline not measurable');
      const P0 = this._sphere(mb.u, mb.v, mb.r);
      for (let i = cups.length - 1; i >= 0; i--) if (Math.hypot(cups[i].u - mb.u, cups[i].v - mb.v) < 4 * mb.r) cups.splice(i, 1);
      const E = this._matEdges(img, L, tc.lab, mat, mb), mu = (mat.sx / mat.n) * k, mv = (mat.sy / mat.n) * k;
      let dAxis = null;
      if (E.V) {
        dAxis = unit([E.V[0] - this.cx * E.V[2], E.V[1] - this.cy * E.V[2], this.f * E.V[2]]);
        const rec = dot(dAxis, unit(P0)), p1 = this._proj(add(P0, sc(dAxis, 0.05 * Math.hypot(P0[0], P0[1], P0[2]))));
        if (Math.abs(rec) > 0.2 ? rec < 0 : !p1 || (p1[0] - mb.u) * (mu - mb.u) + (p1[1] - mb.v) * (mv - mb.v) < 0) dAxis = sc(dAxis, -1);   // toward the far end
      }
      const orth = (a, b) => unit(sub(a, sc(b, dot(a, b))));
      const up = (nn) => (dot(nn, P0) > 0 ? sc(nn, -1) : nn);
      const zr = dAxis ? [0, -dAxis[2], dAxis[1]] : null;
      const nRef = this.gravity ? sc(this.gravity, -1) : zr && Math.hypot(zr[0], zr[1], zr[2]) > 0.35 ? zr : null;
      let n = null, planeSource = '';
      if (dAxis && nRef) { n = up(orth(nRef, dAxis)); planeSource = this.gravity ? 'mat edges + gravity' : 'mat edges + level phone'; }
      const rp = (u, v, nn, h) => { const r = this._ray(u, v), dn = dot(nn, r); return dn < -1e-9 ? sc(r, h / dn) : null; };
      // cups: ground points; the rim conic gives the plane when the mat edges don't, and a scale check
      const hu = this.hints.cupUV; let cupSel = null, cupScale = null;
      const fitC = (c) => { if (!c.fit) c.fit = this._fitCup(img, c, turfG) || false; return c.fit; };
      if (!n) {
        let best = null;
        for (const c of cups) {
          const F = fitC(c); if (!F || F.minor < 6) continue;      // an edge-on rim gives no tilt
          for (const nk of F.normals) {
            const cp = circleOnPlane(F.xs, F.ys, up(nk), this.f, this.cx, this.cy, this.cupR); if (!cp) continue;
            const err = Math.abs(dot(up(nk), P0) - cp.h - BALL_R), dist = Math.hypot(...sub(cp.C, P0));
            const sc0 = hu ? Math.hypot(c.u - hu[0], c.v - hu[1]) : dist + 5 * err;
            if (dist > 0.4 && err < 0.1 * dist && (!best || sc0 < best.s)) best = { s: sc0, c, nk: up(nk), C: cp.C };
          }
        }
        if (best) {
          let nn = best.nk; const rr = nRef || best.nk;
          for (let it = 0; it < 4; it++) nn = up(orth(rr, unit(sub(best.C, sub(P0, sc(nn, BALL_R))))));
          n = nn; cupSel = best.c; planeSource = 'cup rim + ball' + (this.gravity ? ' + gravity' : '');
        } else if (this.gravity) { n = up(sc(this.gravity, -1)); planeSource = 'gravity'; }
        else if (balls.length >= 2) {                 // every ball's centre is R above the ground: fit the pitch, phone x axis level
          let syy = 0, syz = 0, szz = 0, m = 0;
          for (const b of balls.slice(0, 10)) {
            if (Math.hypot(b.u - mb.u, b.v - mb.v) < 3 * mb.r) continue;
            const q = this._measureBall(img, b.u, b.v, Math.max(2, b.r)); if (!q || q.nEdge < 24) continue;
            const Pi = this._sphere(q.cu, q.cv, q.r), D0 = sub(Pi, P0), w = (q.r / Pi[2]) ** 2; syy += w * D0[1] * D0[1]; syz += w * D0[1] * D0[2]; szz += w * D0[2] * D0[2]; m++;
          }
          if (m >= 1) { const th = 0.5 * Math.atan2(2 * syz, syy - szz) + Math.PI / 2; n = up([0, Math.cos(th), Math.sin(th)]); planeSource = 'ball sizes + level phone (' + m + ' far balls)'; }
        }
        if (!n && this.cal && this.n) { n = up(this.n); dAxis = this.dAxis; planeSource = this.cal.planeSource + ' (kept)'; }
        if (!n) return fail('need the mat edges, a cup seen from above, other balls or gravity to find the ground plane');
      }
      const hg = dot(n, P0) - BALL_R, fwd = dAxis || orth([0, 0, 1], n);
      if (!cupSel) {
        let bs2 = Infinity;
        for (const c of cups) {
          const X = rp(c.u, c.v, n, hg); if (!X) continue;
          const rel = sub(X, sub(P0, sc(n, BALL_R))), dist = Math.hypot(rel[0], rel[1], rel[2]);
          const s = hu ? Math.hypot(c.u - hu[0], c.v - hu[1]) : dot(rel, fwd) > 0.25 && dist > 0.4 ? dist : Infinity;
          if (s < bs2) { bs2 = s; cupSel = c; }
        }
      }
      let cup3 = null;
      if (cupSel) {
        const F = fitC(cupSel), cu = F ? [F.u, F.v] : [cupSel.u, cupSel.v];
        cup3 = rp(cu[0], cu[1], n, hg); cupSel.uv = cu;
        if (F && F.minor >= 4 && cup3) { const cp = circleOnPlane(F.xs, F.ys, n, this.f, this.cx, this.cy, this.cupR); if (cp) cupScale = Math.hypot(...cp.C) / Math.hypot(...cup3); }
      }
      this.n = n; this.hc = dot(n, P0); this.cup3 = cup3; this.dAxis = dAxis; this.hcList = this.cal ? this.hcList : [];
      this.cupsImg = cups.map((c) => (c.fit && c.fit.minor >= 4 ? [c.fit.u, c.fit.v] : this._cupCentre(img, c, turfG)));
      this._setOrigin(P0);
      this.rest = { u: mb.u, v: mb.v, r: mb.r, mass: mb.mass, Mbg: mb.Mbg };
      const q = clamp((dAxis ? 1 : cupSel ? 0.75 : 0.5) * Math.min(1, mb.nEdge / 40) * (cup3 ? 1 : 0.8), 0, 1);
      this.cal = {
        ok: true, quality: q, L1: E.L1, L2: E.L2, V: E.V ? [E.V[0] / E.V[2], E.V[1] / E.V[2]] : null, vertical: E.vertical,
        turfM, turfG, turfY, ballUV: [mb.u, mb.v], ballR: mb.r, cupUV: this.cupUV || (cupSel ? cupSel.uv : null), cups: cups.map((c) => [c.u, c.v]),
        balls: balls.map((b) => [b.u, b.v, b.r]), planeSource, targetSource: cup3 ? 'cup' : 'mat axis', scaleSource: 'ball',
        cupScaleRatio: cupScale, cupDist: this.cupDist, camHeight: -this.hc + BALL_R, f: this.f,
      };
      this.dbg = { E, cups, balls, mat: { n: mat.n, thr, turfG }, P0 }; this.state = 'idle'; this.cand = { u: mb.u, v: mb.v, r: mb.r, n: 1, seed: true };
      this.roi = [Math.max(0, mat.x0 * k - k), Math.max(0, mat.y0 * k - k), Math.min(this.W - 1, (mat.x1 + 2) * k), Math.min(this.H - 1, (mat.y1 + 2) * k)];
      this.bgN = 0; this._bgUpdate(img);
      return { ok: true, quality: q, why: null, ballUV: [mb.u, mb.v], cupUV: this.cal.cupUV, matAxis: this.cal.V, scaleSource: 'ball', planeSource, targetSource: this.cal.targetSource };
    }
    get calibration() { return this.cal; }
    _setOrigin(P0) {
      this.P0 = P0; const B = sub(P0, sc(this.n, BALL_R));
      if (this.cupsImg && this.cupsImg.length) {
        const fwd = this.dAxis || unit(sub([0, 0, 1], sc(this.n, this.n[2]))), hg = this.hc - BALL_R, hu = this.hints.cupUV; let bs = Infinity; this.cup3 = null;
        for (const c of this.cupsImg) {
          const X = this._onPlane(c[0], c[1], hg); if (!X) continue;
          const rel = sub(X, B), dist = Math.hypot(rel[0], rel[1], rel[2]);
          const sc0 = hu ? Math.hypot(c[0] - hu[0], c[1] - hu[1]) : dot(rel, fwd) > 0.25 && dist > 0.4 ? dist : Infinity;
          if (sc0 < bs) { bs = sc0; this.cup3 = X; this.cupUV = c; }
        }
      }
      let t = this.cup3 ? sub(this.cup3, B) : this.dAxis || [0, 0, 1];
      t = unit(sub(t, sc(this.n, dot(t, this.n)))); this.d = t; this.e = cross(t, this.n);
      this.cupDist = this.cup3 ? Math.hypot(...sub(this.cup3, B)) : null;
    }
    _bbox(pts, clipRoi) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of pts) { const p = this.fromMat(x, y, 0); if (!p) continue; x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
      const R = clipRoi || [0, 0, this.W - 1, this.H - 1];
      x0 = Math.max(R[0], Math.floor(x0)); y0 = Math.max(R[1], Math.floor(y0)); x1 = Math.min(R[2], Math.ceil(x1)); y1 = Math.min(R[3], Math.ceil(y1));
      return x1 > x0 + 2 && y1 > y0 + 2 ? [x0, y0, x1, y1] : null;
    }
    _grid(xa, xb, ya, yb) { const p = []; for (let i = 0; i <= 4; i++) for (let j = 0; j <= 8; j++) p.push([xa + (xb - xa) * i / 4, ya + (yb - ya) * j / 8]); return p; }

    // ---- per-frame state machine ----------------------------------------------------------------
    push(frame, t) {
      const img = asImage(frame); this._size(img.width, img.height); this.frameNo++; this.t = t; this.lastImg = img;
      const ev = [];
      if (this.state === 'uncal') {
        if ((this.frameNo - 1) % 15 === 0) this.lastCal = this.calibrate(img, {});
        if (this.state === 'uncal') return ev;
      }
      if (this.state === 'idle') this._idle(img, t, ev);
      else if (this.state === 'ready') this._ready(img, t, ev);
      else if (this.state === 'moving') this._moving(img, t, ev);
      return ev;
    }
    flush() { const ev = []; if (this.state === 'moving') this._finish(ev); return ev; }
    _contrast() { return this.rest.mass / (Math.PI * this.rest.r * this.rest.r); }

    // idle: confirm the calibration ball, or find a newly placed ball (difference from the static scene)
    _idle(img, t, ev) {
      const c = this.cand;
      if (c && c.seed) {
        const mb = this._measureBall(img, c.u, c.v, c.r);
        if (mb && Math.hypot(mb.u - c.u, mb.v - c.v) < 0.25 * mb.r && Math.abs(mb.r / c.r - 1) < 0.15) {
          c.n++; c.u = mb.u; c.v = mb.v; if (c.n >= 4) this._enterReady(img, mb, t, ev); return;
        }
        this.cand = null;
      }
      this._findNew(img, t, ev, null);
      this._bgUpdate(img);
    }
    // a newly placed ball: compact excess over the static scene, ball-sized for its spot, still for 4 checks
    _findNew(img, t, ev, avoid) {
      const kk = clamp(Math.round(this.rest.r / 5), 1, 6), con = this._contrast();
      let best = null, bs = Infinity; const o = this.P0 && this._proj(this.P0);
      for (const b of this._blobs(img, this.roi, kk, Math.max(12, 0.25 * con))) {
        const rE = this._rExp(b.u, b.v); if (!rE || rE < 2) continue;
        const cov = b.mass / (con * Math.PI * rE * rE), w = (b.box[2] - b.box[0] - 2 * kk - 5) / 2, h = (b.box[3] - b.box[1] - 2 * kk - 5) / 2;
        if (cov < 0.45 || cov > 1.8 || w > 2.2 * rE + kk || h > 2.2 * rE + kk) continue;
        if (avoid && Math.hypot(b.u - avoid.u, b.v - avoid.v) < 3 * avoid.r) continue;
        const s = o ? Math.hypot(b.u - o[0], b.v - o[1]) : -rE; if (s < bs) { bs = s; best = { u: b.u, v: b.v, rE }; }
      }
      if (!best) { this.cand = null; return; }
      if (this.cand && Math.hypot(best.u - this.cand.u, best.v - this.cand.v) < 0.25 * best.rE) { this.cand.n++; this.cand.u = best.u; this.cand.v = best.v; }
      else this.cand = { u: best.u, v: best.v, n: 1 };
      if (this.cand.n < 4) return;
      const mb = this._measureBall(img, this.cand.u, this.cand.v, best.rE);
      if (mb && Math.abs(mb.r / best.rE - 1) < 0.3) this._enterReady(img, mb, t, ev);
    }
    _enterReady(img, mb, t, ev) {
      this.rest = { u: mb.u, v: mb.v, r: mb.r, mass: mb.mass, Mbg: mb.Mbg };
      this.acc = { cu: [mb.cu], cv: [mb.cv], r: [mb.r], bu: [], bv: [] };
      this._setOrigin(this._onPlane(mb.cu, mb.cv, this.hc) || this._sphere(mb.cu, mb.cv, mb.r));
      this.state = 'ready'; this.occl = 0; this.trackUV = []; this.track = []; this.cand = null;
      ev.push({ type: 'ready', ballUV: [mb.u, mb.v] });
    }
    _bgUpdate(img) {
      if (!this.bg || this.bg.length !== this.W * this.H) { this.bg = new Float32Array(this.W * this.H); this.bgN = 0; }
      const [x0, y0, x1, y1] = this.roi, W = img.width, d = img.data, bg = this.bg, first = this.bgN === 0, a = 1 / Math.min(this.bgN + 1, 16);
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const q = y * W + x, m = 0.5 * (d[q * 4] + d[q * 4 + 2]);
        if (first) bg[q] = m; else { const df = m - bg[q]; bg[q] += Math.abs(df) < 12 ? df * a : df * 0.004; }
      }
      this.bgN++;
    }
    _ready(img, t, ev) {
      const R = this.rest, c = this._centroid(img, R.u - 1.3 * R.r, R.v - 1.3 * R.r, R.u + 1.3 * R.r, R.v + 1.3 * R.r, null, R.Mbg, [R.u, R.v, R.r + 1.5]);
      const pres = c ? c.mass / R.mass : 0;
      let g = 0, gn = 0;
      for (let a = 0; a < 12; a++) for (const q of [0.25, 0.55]) { const s = sampleCh(img, R.u + q * R.r * Math.cos(a * 0.5236), R.v + q * R.r * Math.sin(a * 0.5236), 1); if (s === s) { g += s; gn++; } }
      const vacated = gn && g / gn > 0.5 * this.cal.turfG;
      if (pres > 0.85 && c && Math.hypot(c.u - R.u, c.v - R.v) < 0.3 * R.r) {
        const A = this.acc;
        if (A.cu.length < 30 && this.frameNo % 2 === 0) {
          const mb = this._measureBall(img, R.u, R.v, R.r);
          if (mb && mb.nEdge >= 40 && Math.abs(mb.r / R.r - 1) < 0.1) {
            A.cu.push(mb.cu); A.cv.push(mb.cv); A.r.push(mb.r);
            if (mb.nEdge >= 54) { A.bu.push((mb.u - mb.cu) / mb.r); A.bv.push((mb.v - mb.cv) / mb.r); }
          }
        }
        this._bgUpdate(img);
      }
      if (this.frameNo % 3 === 0 && pres > 0.85) { this._findNew(img, t, ev, R); if (this.state !== 'ready' || this.rest !== R) return; }
      if (pres < 0.4 && vacated) {
        const A = this.acc, u = median(A.cu), v = median(A.cv), r = median(A.r);
        this.cbias = A.bu.length >= 3 ? [median(A.bu), median(A.bv)] : this.cbias || [0, 0];
        this.hcList.push(dot(this.n, this._sphere(u, v, r)));
        this.hc = this.opts.debugHc || this.hcList.reduce((s, x) => s + x, 0) / this.hcList.length;
        this._setOrigin(this._onPlane(u, v, this.hc) || this._sphere(u, v, r));
        this.restUV = [u, v]; this.restR = r;
        this.state = 'moving'; this.tMove = t; this.pts = []; this.all = []; this.miss = 0; this.track = []; this.trackUV = [];
        ev.push({ type: 'moving', t });
      } else if (pres < 0.4) { if (++this.occl > 180) { this.state = 'idle'; this.cand = null; ev.push({ type: 'lost', reason: 'ball hidden too long' }); } }
      else this.occl = 0;
    }
    _blobs(img, box, k, thr) {
      const [x0, y0, x1, y1] = box, gw = Math.floor((x1 - x0 + 1) / k), gh = Math.floor((y1 - y0 + 1) / k), N = gw * gh;
      if (gw < 2 || gh < 2) return [];
      const val = new Float32Array(N), mask = new Uint8Array(N), W = img.width, d = img.data, bg = this.bg;
      for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
        let s = 0;
        for (let yy = y0 + j * k; yy < y0 + j * k + k; yy++) for (let xx = x0 + i * k; xx < x0 + i * k + k; xx++) { const q = yy * W + xx; s += 0.5 * (d[q * 4] + d[q * 4 + 2]) - bg[q]; }
        const v = s / (k * k), q = j * gw + i; val[q] = v > 0 ? v : 0; mask[q] = v > thr ? 1 : 0;
      }
      return components(mask, gw, gh, val).comps.map((c) => ({
        u: x0 + (c.mx / c.m) * k + (k - 1) / 2, v: y0 + (c.my / c.m) * k + (k - 1) / 2, mass: c.m * k * k,
        box: [x0 + c.x0 * k - k - 3, y0 + c.y0 * k - k - 3, x0 + (c.x1 + 1) * k + k + 2, y0 + (c.y1 + 1) * k + k + 2],
      }));
    }
    _moving(img, t, ev) {
      const R = this.rest, dt = t - this.tMove, all = this.all, last = all[all.length - 1];
      let box, pred = null, mrg = 0;
      if (all.length >= 2) {
        const a = all[all.length - 2], b = last, ddt = b.t - a.t || 1e-3, vx = (b.x - a.x) / ddt, vy = (b.y - a.y) / ddt, tau = t - b.t;
        pred = [b.x + vx * tau, b.y + vy * tau]; mrg = 0.05 + 0.35 * Math.hypot(vx, vy) * tau;
        box = this._bbox(this._grid(pred[0] - mrg, pred[0] + mrg, pred[1] - mrg, pred[1] + mrg), this.roi);
      } else {
        const ym = Math.min(this.cupDist || 4, 0.3 + 5 * (dt + 0.03));
        box = this._bbox(this._grid(-0.3, 0.3, 0.0, ym), this.roi);
      }
      let hit = null;
      if (box) {
        const k = clamp(Math.round(R.r / 5), 1, 6), thr = Math.max(7, 0.1 * this._contrast());
        let bs = Infinity;
        for (const b of this._blobs(img, box, k, thr)) {
          const mp = this.toMat(b.u, b.v), rE = this._rExp(b.u, b.v); if (!mp || !rE) continue;
          const cov = b.mass / (R.mass * (rE / R.r) ** 2);
          if (cov < 0.3 || cov > 2.5 || Math.abs(mp[0]) > 0.5 || mp[1] < 0.015) continue;
          if (pred && (Math.abs(mp[0] - pred[0]) > mrg + 0.02 || Math.abs(mp[1] - pred[1]) > mrg + 0.03)) continue;
          if (last && mp[1] < last.y - 0.02) continue;
          const s = pred ? Math.hypot(mp[0] - pred[0], mp[1] - pred[1]) : Math.abs(Math.log(cov)) + mp[1];
          if (s < bs) { bs = s; hit = b; }
        }
      }
      if (hit) {
        const c = this._centroid(img, hit.box[0], hit.box[1], hit.box[2], hit.box[3], this.bg, 0);
        if (c) { const rb = this._rExp(c.u, c.v), cb = this.cbias || [0, 0]; c.u -= cb[0] * rb; c.v -= cb[1] * rb; }   // excess centroid -> silhouette centre
        const mp = c && this.toMat(c.u, c.v), rE = c && this._rExp(c.u, c.v);
        if (mp && rE) {
          const cov = c.mass / (R.mass * (rE / R.r) ** 2), p1 = this.toMat(c.u + 1, c.v), p2 = this.toMat(c.u, c.v + 1);
          const tt = t + this.readoutS * (c.v / this.H - 0.5), sp = 0.15;
          const p = { t: tt, x: mp[0], y: mp[1], u: c.u, v: c.v, cov,
            sx: sp * Math.hypot(p1[0] - mp[0], p2[0] - mp[0]) + 2e-4, sl: sp * Math.hypot(p1[1] - mp[1], p2[1] - mp[1]) + 3e-4 };
          all.push(p); this.track.push([tt, mp[0], mp[1]]); this.trackUV.push([c.u, c.v]);
          if (cov > 0.6 && cov < 1.6 && !c.edge) { if (all.length > 1) p.sl += 5e-4 * Math.abs((p.y - all[all.length - 2].y) / (p.t - all[all.length - 2].t || 1)); this.pts.push(p); }
          this.miss = 0;
        } else this.miss++;
      } else this.miss++;
      const lx = all.length ? all[all.length - 1] : null, l = lx ? Math.hypot(lx.x, lx.y) : 0;
      if ((dt > this.maxT && this.pts.length >= 6) || l > (this.cupDist ? this.cupDist - 0.08 : 3) || (this.miss >= 4 && all.length >= 4) || dt > 2.5) this._finish(ev);
      else if (this.miss >= 10 && !all.length) { this.state = 'idle'; this.cand = null; ev.push({ type: 'lost', reason: 'ball left its spot but was not found rolling' }); }
    }
    _finish(ev) {
      const fit = fitRoll(this.pts, this.af, this.skid), all = this.all;
      const lmax = all.reduce((m, p) => Math.max(m, Math.hypot(p.x, p.y)), 0), last = all[all.length - 1];
      this.state = 'idle'; this.cand = null;
      if (this.restUV && this.bg) {                      // the start spot is empty now: refresh the static scene there
        const [u0, v0] = this.restUV, rr = 2.5 * this.rest.r, W = this.W, d = this.lastImg.data;
        for (let y = Math.max(0, Math.floor(v0 - rr)); y <= Math.min(this.H - 1, Math.ceil(v0 + rr)); y++)
          for (let x = Math.max(0, Math.floor(u0 - rr)); x <= Math.min(W - 1, Math.ceil(u0 + rr)); x++) { const q = y * W + x; this.bg[q] = 0.5 * (d[q * 4] + d[q * 4 + 2]); }
      }
      if (this.cal) Object.assign(this.cal, { cupDist: this.cupDist, camHeight: -this.hc + BALL_R, cupUV: this.cupUV || this.cal.cupUV });
      if (!fit || lmax < 0.12) { ev.push({ type: 'lost', reason: lmax < 0.12 ? 'ball moved less than 12 cm (nudge, not a putt)' : 'too few clean points on the roll' }); return; }
      const rel = fit.v0Sd / fit.v0;
      const quality = clamp(Math.min(1, fit.n / 10) / (1 + (rel / 0.01) ** 2 + (fit.startErrSd / 0.0044) ** 2) * (this.cal ? this.cal.quality : 1), 0, 1);
      if (fit.v0 < 0.25 || fit.v0 > 9) { ev.push({ type: 'lost', reason: 'implausible speed ' + fit.v0.toFixed(2) + ' m/s' }); return; }
      const holedOnMat = !!(this.cupDist && last && this.miss >= 4 && Math.abs(Math.hypot(last.x, last.y) - this.cupDist) < 0.25 && Math.abs(last.x) < 0.1);
      ev.push({ type: 'putt', putt: { t0: fit.t0, v0: fit.v0, v0Sd: fit.v0Sd, startErr: fit.startErr, startErrSd: fit.startErrSd,
        track: this.track.slice(), quality, holedOnMat, n: fit.n, cupDist: this.cupDist, roll: lmax } });
    }

    overlay(ctx, s = 1) {
      const c = this.cal; if (!c) return;
      ctx.save(); ctx.lineWidth = 2;
      const W = this.W, Hh = this.H;
      for (const L of [c.L1, c.L2]) {
        if (!L) continue; const P = [];
        for (const x of [0, W - 1]) { const y = -(L[0] * x + L[2]) / L[1]; if (y >= 0 && y <= Hh - 1) P.push([x, y]); }
        for (const y of [0, Hh - 1]) { const x = -(L[1] * y + L[2]) / L[0]; if (x >= 0 && x <= W - 1) P.push([x, y]); }
        if (P.length >= 2) { ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.beginPath(); ctx.moveTo(P[0][0] * s, P[0][1] * s); ctx.lineTo(P[1][0] * s, P[1][1] * s); ctx.stroke(); }
      }
      const R = this.rest, o = this.P0 && this._proj(this.P0);
      const cuv = this.cupUV || c.cupUV;
      if (o && cuv) { ctx.setLineDash([6, 6]); ctx.strokeStyle = 'rgba(255,255,255,0.6)'; ctx.beginPath(); ctx.moveTo(o[0] * s, o[1] * s); ctx.lineTo(cuv[0] * s, cuv[1] * s); ctx.stroke(); ctx.setLineDash([]); }
      if (cuv) { ctx.strokeStyle = "#ffd34d"; ctx.beginPath(); ctx.arc(cuv[0] * s, cuv[1] * s, 10, 0, 7); ctx.stroke(); }
      if (R) { ctx.strokeStyle = this.state === 'ready' ? '#3dff7a' : '#ffffff'; ctx.beginPath(); ctx.arc(R.u * s, R.v * s, Math.max(4, R.r * 2.2 * s), 0, 7); ctx.stroke(); }
      if (this.trackUV && this.trackUV.length) {
        ctx.strokeStyle = '#ff8a3d'; ctx.beginPath();
        this.trackUV.forEach((p, i) => (i ? ctx.lineTo(p[0] * s, p[1] * s) : ctx.moveTo(p[0] * s, p[1] * s))); ctx.stroke();
      }
      ctx.restore();
    }
  }
  V.MatTracker = MatTracker;

  // ---- audio: putter-ball impacts are sharp broadband clicks ---------------------------------------
  // x: mono samples, sr: rate.  Energy of the first difference (a high-pass) in 2 ms hops; a click is a
  // local peak well above the preceding 50 ms and the file's noise floor.  Returns [{ t, s }].
  function audioClicks(x, sr, o = {}) {
    const hop = Math.max(1, Math.round(sr * 0.002)), n = Math.floor(x.length / hop), e = new Float64Array(n);
    for (let i = 0; i < n; i++) { let s = 0; for (let j = Math.max(1, i * hop); j < (i + 1) * hop; j++) { const d = x[j] - x[j - 1]; s += d * d; } e[i] = s / hop; }
    const sub = []; for (let i = 0; i < n; i += 7) sub.push(e[i]); const floor = Math.max(median(sub), 1e-12), out = [];
    for (let i = 26; i < n - 1; i++) {
      let b = 0; for (let j = i - 26; j < i - 2; j++) b += e[j]; b /= 24;
      const ref = Math.max(b, floor), r = e[i] / ref;
      if (r > (o.ratio || 12) && e[i] > (o.floorRatio || 25) * floor && e[i] >= e[i - 1] && e[i] >= e[i + 1]) {
        let k = i * hop, pk = 0; for (let j = Math.max(1, (i - 1) * hop); j < (i + 1) * hop; j++) { const d = Math.abs(x[j] - x[j - 1]); if (d > pk) { pk = d; k = j; } }
        let j0 = k; while (j0 > (i - 2) * hop && Math.abs(x[j0] - x[j0 - 1]) > 0.3 * pk) j0--;
        const t = j0 / sr;
        if (out.length && t - out[out.length - 1].t < 0.12) { if (r > out[out.length - 1].s) out[out.length - 1] = { t, s: r }; }
        else out.push({ t, s: r });
      }
    }
    return out;
  }
  async function decodeClicks(blob, o) {
    try {
      const AC = G.OfflineAudioContext || G.webkitOfflineAudioContext; if (!AC) return null;
      const buf = await new AC(1, 1, 44100).decodeAudioData(await blob.arrayBuffer());
      const ch = buf.getChannelData(0); return audioClicks(ch, buf.sampleRate, o);
    } catch (e) { return null; }
  }

  // ---- sources ---------------------------------------------------------------------------------
  function makeSource(kind, fps) {
    const cbs = [], ends = [];
    return {
      kind, fps, width: 0, height: 0, el: null, running: false,
      onFrame(cb) { cbs.push(cb); }, onEnd(cb) { ends.push(cb); },
      _emit(img, t) { for (const cb of cbs) cb(img, t); }, _end() { for (const cb of ends) cb(); },
    };
  }
  // ImageData[] or canvases; start() runs synchronously (also in jsc)
  function fromFrames(frames, fps = 60) {
    const s = makeSource('frames', fps), f0 = frames.length ? asImage(frames[0]) : null;
    s.width = f0 ? f0.width : 0; s.height = f0 ? f0.height : 0;
    s.start = () => { s.running = true; for (let i = 0; i < frames.length && s.running; i++) s._emit(asImage(frames[i]), i / fps); s.running = false; s._end(); };
    s.stop = () => { s.running = false; };
    return s;
  }
  // frames are scaled so the long side is <= maxSide (4K is analysed at 1920)
  function grabber(el, maxSide) {
    const k = Math.min(1, maxSide / Math.max(el.videoWidth, el.videoHeight)), w = Math.round(el.videoWidth * k), h = Math.round(el.videoHeight * k);
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    return { w, h, cv, grab() { ctx.drawImage(el, 0, 0, w, h); return ctx.getImageData(0, 0, w, h); } };
  }
  async function camera(o = {}) {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices) throw new Error('vision.camera: no camera here');
    const fps = o.fps || 60;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, frameRate: { ideal: fps }, width: { ideal: o.width || 1920 }, height: { ideal: o.height || 1080 } } });
    const el = document.createElement('video'); el.playsInline = true; el.muted = true; el.srcObject = stream; await el.play();
    const s = makeSource('camera', fps), g = grabber(el, o.maxSide || 1920);
    s.el = el; s.width = g.w; s.height = g.h; s.stream = stream; s.canvas = g.cv;
    s.start = () => {
      s.running = true;
      const step = (now, md) => { if (!s.running) return; s._emit(g.grab(), md ? (md.captureTime != null ? md.captureTime / 1000 : md.mediaTime) : now / 1000); next(); };
      const next = () => (el.requestVideoFrameCallback ? el.requestVideoFrameCallback(step) : requestAnimationFrame((n) => step(n, null)));
      next();
    };
    s.stop = () => { if (!s.running) return; s.running = false; stream.getTracks().forEach((t) => t.stop()); s._end(); };
    return s;
  }
  // uploaded video: requestVideoFrameCallback at a slow playbackRate (each frame with its exact
  // mediaTime); without it, seek-stepping at 1/fps
  async function file(f, o = {}) {
    const el = document.createElement('video'); el.muted = true; el.playsInline = true; el.preload = 'auto';
    if (typeof f === 'string') f = await (await fetch(f)).blob();     // a blob seeks even when the server has no Range support
    el.src = URL.createObjectURL(f);
    await new Promise((res, rej) => { el.onloadeddata = res; el.onerror = () => rej(new Error('vision.file: this browser cannot decode the video')); });
    const s = makeSource('file', o.fps || 60), g = grabber(el, o.maxSide || 1920);
    s.el = el; s.width = g.w; s.height = g.h; s.duration = el.duration; s.canvas = g.cv;
    s.start = async () => {
      s.running = true;
      if ('requestVideoFrameCallback' in el && !o.seek) {
        el.playbackRate = o.rate || 0.5; let lastT = -1; const dts = [];
        const step = (now, md) => {
          if (!s.running) return;
          if (md.mediaTime !== lastT) { if (lastT >= 0) dts.push(md.mediaTime - lastT); lastT = md.mediaTime; s._emit(g.grab(), md.mediaTime); }
          el.requestVideoFrameCallback(step);
        };
        el.onended = () => { if (dts.length) s.fps = 1 / median(dts); s.running = false; s._end(); };
        el.requestVideoFrameCallback(step); await el.play();
      } else {
        for (let i = 0; s.running && (i + 0.5) / s.fps < el.duration; i++) {
          el.currentTime = (i + 0.5) / s.fps; await new Promise((r) => (el.onseeked = r)); s._emit(g.grab(), i / s.fps);
        }
        s.running = false; s._end();
      }
    };
    s.stop = () => { s.running = false; el.pause(); };
    return s;
  }
  // Windows mode (used when the page is hidden, where browsers throttle video playback): every frame
  // of [click - 0.7 s, click + 1.0 s] around each audio click, by seeking a blob URL.
  async function analyseWindows(blob, clicks, o) {
    const el = document.createElement('video'); el.muted = true; el.preload = 'auto'; el.src = URL.createObjectURL(blob);
    await new Promise((res, rej) => { el.onloadeddata = res; el.onerror = () => rej(new Error('vision: cannot decode this video')); });
    const fps = o.fps || 60, g = grabber(el, o.maxSide || 1920), dur = el.duration, win = [];
    const ts = clicks.filter((c) => c.s >= (o.minClick || 20)).map((c) => c.t).concat(o.extraClicks || []).sort((a, b) => a - b);
    for (const t of ts) { const a = Math.max(0, t - 0.7), b = Math.min(dur, t + 1.0); if (win.length && a <= win[win.length - 1][1]) win[win.length - 1][1] = b; else win.push([a, b]); }
    const mt = new MatTracker({ width: g.w, height: g.h, fovDeg: o.fovDeg, matStimp: o.matStimp, matWidth: o.matWidth, readoutS: o.readoutS, gravity: o.gravity });
    if (o.ballUV || o.cupUV) mt.hints = { ballUV: o.ballUV, cupUV: o.cupUV };
    const putts = [], events = [], total = win.reduce((s, w) => s + w[1] - w[0], 0); let done = 0, frames = 0;
    for (const [a, b] of win) {
      let first = true;
      for (let i = Math.ceil(a * fps); i / fps < b; i++) {
        el.currentTime = (i + 0.5) / fps; await new Promise((r) => (el.onseeked = r));
        const img = g.grab(), t = i / fps; frames++;
        if (first) { const ok = mt.calibrate(img, {}).ok; events.push({ at: t, type: 'window', ok, why: ok ? null : mt.calWhy }); if (ok) first = false; else if (!mt.cal) { i += 4; continue; } else first = (i - Math.ceil(a * fps)) < 30; }
        const ev = mt.push(img, t);
        for (const e of ev) { events.push(Object.assign({ at: t }, e)); if (e.type === 'putt') putts.push(e.putt); }
        if (o.onProgress) o.onProgress(Math.min(1, (done + t - a) / total), ev, mt, { width: g.w, height: g.h, canvas: g.cv, duration: dur });
      }
      for (const e of mt.flush()) { events.push(e); if (e.type === 'putt') putts.push(e.putt); }
      done += b - a;
    }
    return { putts, calibration: mt.calibration, events, fps, width: g.w, height: g.h, frames, tracker: mt, windows: win };
  }
  // every putt in an uploaded video; putts carry the nearest audio click (impact) when the audio decodes
  async function analyseVideo(f, o = {}) {
    if (typeof f === 'string') f = await (await fetch(f)).blob();
    const clicksP = o.audio === false ? Promise.resolve(null) : decodeClicks(f, o);
    const mode = o.mode || (typeof document !== 'undefined' && document.hidden ? 'windows' : 'play');
    if (mode === 'windows') {
      const clicks = (await clicksP) || [], res = await analyseWindows(f, clicks, o);
      for (const p of res.putts) { let best = null; for (const c of clicks) if (Math.abs(c.t - p.t0) < 0.08 && (!best || Math.abs(c.t - p.t0) < Math.abs(best.t - p.t0))) best = c; p.click = best ? best.t : null; }
      return Object.assign(res, { clicks });
    }
    const src = await file(f, o);
    const mt = new MatTracker({ width: src.width, height: src.height, fovDeg: o.fovDeg, matStimp: o.matStimp, matWidth: o.matWidth, readoutS: o.readoutS, gravity: o.gravity });
    if (o.ballUV || o.cupUV) mt.hints = { ballUV: o.ballUV, cupUV: o.cupUV };
    const putts = [], events = [];
    await new Promise((resolve) => {
      src.onFrame((img, t) => {
        const ev = mt.push(img, t);
        for (const e of ev) { events.push(Object.assign({ at: t }, e)); if (e.type === 'putt') putts.push(e.putt); }
        if (o.onProgress) o.onProgress(src.duration ? Math.min(1, t / src.duration) : 0, ev, mt, src);
      });
      src.onEnd(() => { for (const e of mt.flush()) { events.push(e); if (e.type === 'putt') putts.push(e.putt); } resolve(); });
      src.start();
    });
    const clicks = await clicksP;
    if (clicks) for (const p of putts) {
      let best = null; for (const c of clicks) if (Math.abs(c.t - p.t0) < 0.08 && (!best || Math.abs(c.t - p.t0) < Math.abs(best.t - p.t0))) best = c;
      p.click = best ? best.t : null;
    }
    return { putts, calibration: mt.calibration, events, clicks, fps: src.fps, width: src.width, height: src.height, frames: mt.frameNo, tracker: mt };
  }
  Object.assign(V, { camera, file, fromFrames, analyseVideo, audioClicks });
})();

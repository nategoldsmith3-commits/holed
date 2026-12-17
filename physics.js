/* Holed · physics.js
   The house putting model. Pure, deterministic, DOM-free: runs in the browser and headless in jsc.
   Plan coordinates: x right, y away from the tee, metres. Surface height h(x, y) in metres.
   Angles are radians in the plan, standard convention: 0 = +x (right), PI/2 = +y (straight up the screen). */
(function () {
  'use strict';
  const H = (globalThis.Holed = globalThis.Holed || {});

  // ---- constants -------------------------------------------------------------------------
  const R = 0.021335;            // ball radius
  const RC = 0.053975;           // cup radius
  const G = 9.80665;
  const DT = 1 / 240;            // fixed step
  const FT = 0.3048, INCH = 0.0254;
  const PAST = 17 * INCH;        // the ideal putt finishes 17 in past the cup
  const K_SLOPE = (5 / 7) * G;   // slope acceleration factor for a rolling sphere
  const V_STOP = 0.02;
  const K_CAP = Math.sqrt(G / (2 * R));
  const MU_SKID = 0.25;
  const FRINGE_W = 0.6, M_FRINGE = 3.5, M_ROUGH = 14, M_SAND = 8;
  const ROLL_K = 0.08;           // s⁻¹: rolling resistance a(v) = a0 + k·v (hole.rollK overrides)
  const V_REF = 1.8288;          // 6 ft/s: the speed that defines Stimp
  const SKID_FRAC = 0.15;        // the first ~15 % of a putt's rolling distance is a skid
  const SKID_BREAK = 0.6;        // break response at the very start of the skid (ramps to 1 by the end of it)
  const LIP_PULL = 7.0;          // m/s² toward the cup centre for a ball with its centre on the rim; scales with the overhang
  const RIM_KEEP = 0.45;         // fraction of radial speed kept after a head-on hit on the far rim
  const RIM_TAN = 0.97;          // tangential speed kept after a rim hit
  const LIP_IN_TURN = 0.1;       // rad: a holed putt bent more than this by the lip counts as a lip-in (8 deg)
  const LIP_OUT_TURN = 0.05;     // rad: a missed putt bent more than this over the lip counts as a lip-out (about 3 deg)
  const HORSESHOE_TURN = 2.0;    // rad: bent this far around the cup (115 deg) = horseshoe
  const GRAIN_A = 0.12;          // m/s² per unit grain strength, at rest; fades with speed
  const TIP_IN = 0.0035;         // a ball coming to rest this close outside the rim tips in
  const BAR_R = 0.03;            // spinner bar half thickness
  const SLIDER_D = 0.12;         // slider block depth
  const TUNNEL_R = 0.06, TUNNEL_T = 0.4;
  const RAIL = { t: 0.08, h: 0.075, e: 0.72 };
  const T_WALL = 0.95;           // tangential keep on a wall/post hit (a slight scrub)
  const RAMP_EDGE = 0.2;         // lateral soft edge of a ramp band
  const MAX_NODES = 1.2e6;

  // legacy constant-deceleration equivalent (the mean deceleration over a Stimp roll); other modules use it for rough sizing
  const afFor = (stimp) => (V_REF * V_REF) / (2 * (stimp || 10) * FT);
  // distance a ball released at v stops in under a(v) = a0 + k·v
  function stopDist(v, a0, k) {
    if (!(k > 0)) return (v * v) / (2 * a0);
    const x = (k * v) / a0;
    if (x < 1e-3) return (v * v) / (2 * a0) * (1 - (2 * x) / 3 + x * x / 2);
    return v / k - (a0 / (k * k)) * Math.log(1 + x);
  }
  // a0 such that a ball released at 6 ft/s on flat ground rolls exactly `stimp` feet
  const a0Cache = {};
  function rollA0(stimp, k) {
    stimp = stimp || 10; k = k == null ? ROLL_K : k;
    const key = stimp + '|' + k;
    if (a0Cache[key]) return a0Cache[key];
    const S = stimp * FT;
    let lo = 1e-4, hi = 10;
    for (let i = 0; i < 80; i++) {
      const mid = 0.5 * (lo + hi);
      if (stopDist(V_REF, mid, k) > S) lo = mid; else hi = mid; // more a0 -> shorter roll
    }
    return (a0Cache[key] = 0.5 * (lo + hi));
  }
  const holeK = (hole) => (hole && hole.rollK != null ? +hole.rollK : ROLL_K);
  // speed that rolls `d` metres on flat ground (flat ground, mat friction 1)
  function rollSpeed(hole, d) {
    const k = holeK(hole), a0 = rollA0(hole && hole.stimp, k);
    let lo = 0, hi = 40;
    for (let i = 0; i < 50; i++) { const mid = 0.5 * (lo + hi); if (stopDist(mid, a0, k) < d) lo = mid; else hi = mid; }
    return 0.5 * (lo + hi);
  }
  const rollDist = (hole, v) => { const k = holeK(hole); return stopDist(v, rollA0(hole && hole.stimp, k), k); };
  // launch speed that still arrives with vEnd after d metres of flat roll
  const launchSpeed = (hole, vEnd, d) => rollSpeed(hole, rollDist(hole, vEnd) + d);
  const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

  // ---- polygon helpers (pts as [[x, y], ...]) ----------------------------------------------
  function sdPoly(pts, x, y) {
    let d2 = Infinity, inside = false;
    const n = pts.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = pts[j][0], ay = pts[j][1], bx = pts[i][0], by = pts[i][1];
      const ex = bx - ax, ey = by - ay, wx = x - ax, wy = y - ay;
      const l2 = ex * ex + ey * ey;
      let t = l2 > 0 ? (wx * ex + wy * ey) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = wx - ex * t, dy = wy - ey * t, dd = dx * dx + dy * dy;
      if (dd < d2) d2 = dd;
      if ((ay > y) !== (by > y) && x < ax + ((y - ay) * ex) / ey) inside = !inside;
    }
    return inside ? -Math.sqrt(d2) : Math.sqrt(d2);
  }
  function inPolyFlat(f, x, y) {
    let inside = false;
    const n = f.length;
    for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
      const ay = f[j + 1], by = f[i + 1];
      if ((ay > y) !== (by > y)) {
        const ax = f[j], bx = f[i];
        if (x < ax + ((y - ay) * (bx - ax)) / (by - ay)) inside = !inside;
      }
    }
    return inside;
  }
  function flatPoly(pts) {
    const f = new Float64Array(pts.length * 2);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const x = pts[i][0], y = pts[i][1];
      f[i * 2] = x; f[i * 2 + 1] = y;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return { f, x0, y0, x1, y1 };
  }

  // exact inside mask + distance to the outline (capped at maxD) on a regular grid: scanline fill plus
  // per-edge rasterisation, so cost scales with the outline, not with grid × edges
  function polyField(pts, x0, y0, step, nx, ny, maxD) {
    const N = nx * ny, inside = new Uint8Array(N), dist = new Float32Array(N).fill(maxD);
    const n = pts.length, xs = [];
    for (let j = 0; j < ny; j++) {
      const y = y0 + j * step;
      xs.length = 0;
      for (let i = 0, k = n - 1; i < n; k = i++) {
        const ay = pts[k][1], by = pts[i][1];
        if ((ay > y) !== (by > y)) { const ax = pts[k][0], bx = pts[i][0]; xs.push(ax + ((y - ay) * (bx - ax)) / (by - ay)); }
      }
      xs.sort((a, b) => a - b);
      for (let m = 0; m + 1 < xs.length; m += 2) {
        const i0 = Math.max(0, Math.ceil((xs[m] - x0) / step)), i1 = Math.min(nx - 1, Math.ceil((xs[m + 1] - x0) / step) - 1);
        for (let i = i0; i <= i1; i++) inside[j * nx + i] = 1;
      }
    }
    for (let e = 0, k = n - 1; e < n; k = e++) {
      const ax = pts[k][0], ay = pts[k][1], bx = pts[e][0], by = pts[e][1];
      const ex = bx - ax, ey = by - ay, l2 = ex * ex + ey * ey;
      const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - maxD - x0) / step)), i1 = Math.min(nx - 1, Math.ceil((Math.max(ax, bx) + maxD - x0) / step));
      const j0 = Math.max(0, Math.floor((Math.min(ay, by) - maxD - y0) / step)), j1 = Math.min(ny - 1, Math.ceil((Math.max(ay, by) + maxD - y0) / step));
      for (let j = j0; j <= j1; j++) {
        const y = y0 + j * step, wy = y - ay;
        for (let i = i0; i <= i1; i++) {
          const wx = x0 + i * step - ax;
          let t = l2 > 0 ? (wx * ex + wy * ey) / l2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const dx = wx - ex * t, dy = wy - ey * t, dd = dx * dx + dy * dy, q = j * nx + i;
          if (dd < dist[q] * dist[q]) dist[q] = Math.sqrt(dd);
        }
      }
    }
    return { inside, dist };
  }

  // ---- surface -------------------------------------------------------------------------------
  function compileSurface(list) {
    const out = [];
    for (const s of list || []) {
      const c = { type: s.type, h: +s.h || 0 };
      if (s.type === 'tilt') { c.gx = +s.gx || 0; c.gy = +s.gy || 0; }
      else if (s.type === 'bump') {
        c.x = s.at[0]; c.y = s.at[1]; const r = Math.max(1e-3, +s.r || 0.5);
        c.ir2 = 1 / (r * r); c.cut2 = 16 * r * r;
      } else if (s.type === 'ridge') {
        c.ax = s.a[0]; c.ay = s.a[1]; c.ex = s.b[0] - s.a[0]; c.ey = s.b[1] - s.a[1];
        c.l2 = c.ex * c.ex + c.ey * c.ey; const w = Math.max(1e-3, +s.w || 0.5);
        c.iw2 = 1 / (w * w); c.cut2 = 16 * w * w;
      } else if (s.type === 'ramp') {
        c.ax = s.a[0]; c.ay = s.a[1]; const ex = s.b[0] - s.a[0], ey = s.b[1] - s.a[1];
        c.L = Math.hypot(ex, ey) || 1e-3; c.ux = ex / c.L; c.uy = ey / c.L;
        c.hw = Math.max(0.01, (+s.w || 0.6) / 2);
      } else if (s.type === 'plateau') {
        c.pts = s.poly; c.edge = Math.max(0.01, s.edge == null ? 0.25 : +s.edge);
        const b = flatPoly(s.poly);
        c.x0 = b.x0 - c.edge; c.y0 = b.y0 - c.edge; c.x1 = b.x1 + c.edge; c.y1 = b.y1 + c.edge;
      } else continue;
      out.push(c);
    }
    return out;
  }
  function surfaceAt(feats, x, y) {
    let h = 0;
    for (let i = 0; i < feats.length; i++) {
      const c = feats[i];
      switch (c.type) {
        case 'tilt': h += c.gx * x + c.gy * y; break;
        case 'bump': {
          const dx = x - c.x, dy = y - c.y, d2 = dx * dx + dy * dy;
          if (d2 < c.cut2) h += c.h * Math.exp(-d2 * c.ir2);
          break;
        }
        case 'ridge': {
          const wx = x - c.ax, wy = y - c.ay;
          let t = c.l2 > 0 ? (wx * c.ex + wy * c.ey) / c.l2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const dx = wx - c.ex * t, dy = wy - c.ey * t, d2 = dx * dx + dy * dy;
          if (d2 < c.cut2) h += c.h * Math.exp(-d2 * c.iw2);
          break;
        }
        case 'ramp': {
          const wx = x - c.ax, wy = y - c.ay;
          const s = (wx * c.ux + wy * c.uy) / c.L;
          if (s <= 0) break;
          const across = Math.abs(wx * c.uy - wy * c.ux);
          const lat = across <= c.hw ? 1 : 1 - smooth((across - c.hw) / RAMP_EDGE);
          if (lat > 0) h += c.h * smooth(s) * lat;
          break;
        }
        case 'plateau': {
          if (x < c.x0 || x > c.x1 || y < c.y0 || y > c.y1) break;
          const sd = sdPoly(c.pts, x, y);
          h += sd <= 0 ? c.h : c.h * (1 - smooth(sd / c.edge));
          break;
        }
      }
    }
    return h;
  }

  // ---- static (per hole) data: grids, colliders, hazards ------------------------------------
  const staticCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

  // walls come as { a, b, e, t? } (one segment) or { pts, e, t? } (a polyline); posts as { c, r, e } or { at, r, e }
  function wallPts(w) { return w.pts && w.pts.length > 1 ? w.pts : w.a && w.b ? [w.a, w.b] : []; }
  function postC(p) { return p.c || p.at || null; }

  function holeExtents(hole) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = (p) => { if (!p) return; if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; };
    (hole.bounds || []).forEach(add);
    add(hole.tee); add(hole.cup);
    (hole.walls || []).forEach((w) => wallPts(w).forEach(add));
    (hole.posts || []).forEach((p) => { const c = postC(p); if (c) { add([c[0] - 0.1, c[1] - 0.1]); add([c[0] + 0.1, c[1] + 0.1]); } });
    (hole.hazards || []).forEach((z) => z.poly.forEach(add));
    if (!isFinite(x0)) { x0 = -2; y0 = -2; x1 = 2; y1 = 6; }
    return { x0, y0, x1, y1 };
  }

  function buildStatic(hole) {
    const kind = hole.kind === 'mini' ? 'mini' : 'green';
    const feats = compileSurface(hole.surface);
    const ext = holeExtents(hole);
    const margin = 1.0;
    const gx0 = ext.x0 - margin, gy0 = ext.y0 - margin, gx1 = ext.x1 + margin, gy1 = ext.y1 + margin;
    let step = 0.02;
    const area = (gx1 - gx0) * (gy1 - gy0);
    if (area / (step * step) > MAX_NODES) step = Math.sqrt(area / MAX_NODES);
    const nx = Math.ceil((gx1 - gx0) / step) + 1, ny = Math.ceil((gy1 - gy0) / step) + 1;
    const N = nx * ny;
    const hg = new Float32Array(N), gxg = new Float32Array(N), gyg = new Float32Array(N);
    if (feats.length) {
      const rest = feats.filter((c) => c.type !== 'plateau');
      for (let j = 0; j < ny; j++) {
        const y = gy0 + j * step;
        for (let i = 0; i < nx; i++) hg[j * nx + i] = surfaceAt(rest, gx0 + i * step, y);
      }
      for (const c of feats) {
        if (c.type !== 'plateau') continue;
        const pf = polyField(c.pts, gx0, gy0, step, nx, ny, c.edge);
        for (let k = 0; k < N; k++) {
          if (pf.inside[k]) hg[k] += c.h;
          else if (pf.dist[k] < c.edge) hg[k] += c.h * (1 - smooth(pf.dist[k] / c.edge));
        }
      }
      const i2 = 1 / (2 * step), i1 = 1 / step;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const k = j * nx + i;
          gxg[k] = i === 0 ? (hg[k + 1] - hg[k]) * i1 : i === nx - 1 ? (hg[k] - hg[k - 1]) * i1 : (hg[k + 1] - hg[k - 1]) * i2;
          gyg[k] = j === 0 ? (hg[k + nx] - hg[k]) * i1 : j === ny - 1 ? (hg[k] - hg[k - nx]) * i1 : (hg[k + nx] - hg[k - nx]) * i2;
        }
      }
    }
    const grid = { x0: gx0, y0: gy0, step, nx, ny, h: hg, gx: gxg, gy: gyg, inv: 1 / step };

    // hazards
    const water = [], sand = [];
    for (const z of hole.hazards || []) {
      if (!z.poly || z.poly.length < 3) continue;
      (z.type === 'water' ? water : z.type === 'sand' ? sand : []).push(flatPoly(z.poly));
    }

    // friction multiplier grid (coarser), bilinear sampled
    const fstep = Math.max(0.04, step * 2);
    const fnx = Math.ceil((gx1 - gx0) / fstep) + 1, fny = Math.ceil((gy1 - gy0) / fstep) + 1;
    const fric = new Float32Array(fnx * fny).fill(1);
    const bounds = hole.bounds && hole.bounds.length >= 3 ? hole.bounds : null;
    if (kind === 'green' && bounds) {
      const pf = polyField(bounds, gx0, gy0, fstep, fnx, fny, FRINGE_W + 0.2);
      for (let k = 0; k < fric.length; k++) {
        if (pf.inside[k]) continue;
        const sd = pf.dist[k];
        fric[k] = sd < FRINGE_W + 0.08 ? M_FRINGE + (M_ROUGH - M_FRINGE) * smooth((sd - FRINGE_W + 0.08) / 0.16) : M_ROUGH;
      }
    }
    for (const z of hole.hazards || []) {
      if (z.type !== 'sand' || !z.poly || z.poly.length < 3) continue;
      const pf = polyField(z.poly, gx0, gy0, fstep, fnx, fny, fstep);
      for (let k = 0; k < fric.length; k++) if (pf.inside[k] && fric[k] < M_SAND) fric[k] = M_SAND;
    }
    const fgrid = { x0: gx0, y0: gy0, step: fstep, nx: fnx, ny: fny, v: fric, inv: 1 / fstep, out: kind === 'green' ? M_ROUGH : 1 };

    // colliders: capsule segments [ax, ay, bx, by, rad, e] and posts [x, y, r, e]
    const segList = [];
    const addPolyline = (pts, rad, e, closed) => {
      const n = pts.length;
      for (let i = 0; i < n - 1; i++) segList.push([pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], rad, e]);
      if (closed && n > 2) {
        const a = pts[n - 1], b = pts[0];
        if (a[0] !== b[0] || a[1] !== b[1]) segList.push([a[0], a[1], b[0], b[1], rad, e]);
      }
    };
    if (kind === 'mini' && bounds) addPolyline(bounds, RAIL.t / 2, RAIL.e, true);
    for (const w of hole.walls || []) if (wallPts(w).length > 1) addPolyline(wallPts(w), (w.t == null ? 0.06 : w.t) / 2, w.e == null ? 0.72 : w.e, false);
    const nSeg = segList.length;
    const segs = new Float64Array(nSeg * 6);
    segList.forEach((s, i) => segs.set(s, i * 6));
    const postList = (hole.posts || []).filter((p) => postC(p));
    const posts = new Float64Array(postList.length * 4);
    postList.forEach((p, i) => { const c = postC(p); posts.set([c[0], c[1], p.r == null ? 0.07 : p.r, p.e == null ? 0.8 : p.e], i * 4); });
    const nPost = posts.length / 4;

    // broadphase cells (0.5 m) listing collider ids (segments first, then posts as nSeg + k)
    const cs = 0.5;
    const cnx = Math.ceil((gx1 - gx0) / cs) + 1, cny = Math.ceil((gy1 - gy0) / cs) + 1;
    const cellsTmp = new Array(cnx * cny);
    const addBox = (id, bx0, by0, bx1, by1) => {
      const i0 = Math.max(0, Math.floor((bx0 - gx0) / cs)), i1 = Math.min(cnx - 1, Math.floor((bx1 - gx0) / cs));
      const j0 = Math.max(0, Math.floor((by0 - gy0) / cs)), j1 = Math.min(cny - 1, Math.floor((by1 - gy0) / cs));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const k = j * cnx + i; (cellsTmp[k] || (cellsTmp[k] = [])).push(id); }
    };
    for (let i = 0; i < nSeg; i++) {
      const o = i * 6, pad = segs[o + 4] + R + 0.03;
      addBox(i, Math.min(segs[o], segs[o + 2]) - pad, Math.min(segs[o + 1], segs[o + 3]) - pad, Math.max(segs[o], segs[o + 2]) + pad, Math.max(segs[o + 1], segs[o + 3]) + pad);
    }
    for (let i = 0; i < nPost; i++) {
      const o = i * 4, pad = posts[o + 2] + R + 0.03;
      addBox(nSeg + i, posts[o] - pad, posts[o + 1] - pad, posts[o] + pad, posts[o + 1] + pad);
    }
    const empty = new Int32Array(0);
    const cells = new Array(cnx * cny);
    for (let k = 0; k < cells.length; k++) cells[k] = cellsTmp[k] ? Int32Array.from(cellsTmp[k]) : empty;

    // movers
    const movers = [];
    for (const m of hole.movers || []) {
      if (m.type === 'spinner') {
        movers.push({ type: 0, cx: m.at[0], cy: m.at[1], half: (m.len || 0.7) / 2, w: m.speed == null ? 1.4 : m.speed, ph: m.phase || 0 });
      } else if (m.type === 'slider') {
        const ex = m.b[0] - m.a[0], ey = m.b[1] - m.a[1], L = Math.hypot(ex, ey) || 1e-3;
        const width = m.w == null ? 0.35 : m.w;
        movers.push({ type: 1, ax: m.a[0], ay: m.a[1], ex, ey, ux: ex / L, uy: ey / L, half: Math.max(0, width / 2 - SLIDER_D / 2), period: m.period || 3, ph: m.phase || 0 });
      }
    }
    const tunnels = (hole.tunnels || []).map((t) => ({ ax: t.a[0], ay: t.a[1], bx: t.b[0], by: t.b[1], dx: Math.cos(t.dir || 0), dy: Math.sin(t.dir || 0) }));

    return {
      hole, kind, feats, grid, fgrid, water, sand,
      bounds: bounds ? flatPoly(bounds) : null,
      obstacles: nSeg - (kind === 'mini' && bounds ? bounds.length : 0) > 0 || nPost > 0,
      segs, nSeg, posts, nPost, cells, cnx, cny, cs, cx0: gx0, cy0: gy0,
      movers, tunnels,
      af: afFor(hole.stimp),
      k: holeK(hole), a0: rollA0(hole.stimp, holeK(hole)),
      skidBreak: hole.skidBreak == null ? SKID_BREAK : +hole.skidBreak,
      skidFrac: hole.skidFrac == null ? SKID_FRAC : +hole.skidFrac,
      grain: hole.grain && hole.grain.strength ? { gx: Math.cos(hole.grain.dir || 0) * hole.grain.strength, gy: Math.sin(hole.grain.dir || 0) * hole.grain.strength } : null,
      cupX: hole.cup ? hole.cup[0] : 0, cupY: hole.cup ? hole.cup[1] : 0,
    };
  }

  function getStatic(hole) {
    if (!staticCache) return buildStatic(hole);
    let st = staticCache.get(hole);
    if (!st) { st = buildStatic(hole); staticCache.set(hole, st); }
    return st;
  }

  // ---- sampling ----------------------------------------------------------------------------
  function bil(arr, g, x, y) {
    let fx = (x - g.x0) * g.inv, fy = (y - g.y0) * g.inv;
    const mx = g.nx - 1.000001, my = g.ny - 1.000001;
    fx = fx < 0 ? 0 : fx > mx ? mx : fx;
    fy = fy < 0 ? 0 : fy > my ? my : fy;
    const i = fx | 0, j = fy | 0, tx = fx - i, ty = fy - j, k = j * g.nx + i;
    return (arr[k] * (1 - tx) + arr[k + 1] * tx) * (1 - ty) + (arr[k + g.nx] * (1 - tx) + arr[k + g.nx + 1] * tx) * ty;
  }
  function inGrid(g, x, y) {
    return x >= g.x0 && y >= g.y0 && x <= g.x0 + (g.nx - 1) * g.step && y <= g.y0 + (g.ny - 1) * g.step;
  }
  function heightSt(st, x, y) {
    if (!st.feats.length) return 0;
    return inGrid(st.grid, x, y) ? bil(st.grid.h, st.grid, x, y) : surfaceAt(st.feats, x, y);
  }
  // writes gradient into o._gx, o._gy (no allocation)
  function gradSt(st, x, y, o) {
    if (!st.feats.length) { o._gx = 0; o._gy = 0; return; }
    const g = st.grid;
    if (inGrid(g, x, y)) { o._gx = bil(g.gx, g, x, y); o._gy = bil(g.gy, g, x, y); return; }
    const e = 0.01;
    o._gx = (surfaceAt(st.feats, x + e, y) - surfaceAt(st.feats, x - e, y)) / (2 * e);
    o._gy = (surfaceAt(st.feats, x, y + e) - surfaceAt(st.feats, x, y - e)) / (2 * e);
  }
  function fricSt(st, x, y) {
    const g = st.fgrid;
    if (!inGrid(g, x, y)) return g.out;
    return bil(g.v, g, x, y);
  }

  // ---- world -------------------------------------------------------------------------------
  function createWorld(hole, opts) {
    const st = getStatic(hole);
    const events = [];
    for (let i = 0; i < 48; i++) events.push({ type: '', speed: 0, x: 0, y: 0 });
    const w = {
      hole, st, kind: st.kind, stimp: hole.stimp || 10, af: st.af, a0: st.a0, k: st.k,
      skid: !!((opts && opts.skid) || hole.skid),
      cx: st.cupX, cy: st.cupY, noCup: false,
      ball: { x: 0, y: 0, vx: 0, vy: 0, px: 0, py: 0, hidden: false },
      state: 'rest', time: 0, acc: 0, rollT: 0,
      inCup: false, lipped: false, tipIn: false, speedAtCup: 0,
      z: 0, vz: 0, rimLive: true, rimHit: false, rimPass: false, lipSeen: false, turn: 0, entrySpeed: 0, pvx: 0, pvy: 0,
      skidLen: 0, skidS: 0,
      skidV: 0, tunnelT: -1, tunnelSpeed: 0, tunnelIdx: -1, tunnelCool: 0,
      inSand: false, contacts: 0,
      lastInX: 0, lastInY: 0,
      events, nev: 0,
      _gx: 0, _gy: 0,
    };
    const tee = hole.tee || [0, 0];
    placeBall(w, tee[0], tee[1]);
    return w;
  }
  function placeBall(w, x, y) {
    const b = w.ball;
    b.x = b.px = x; b.y = b.py = y; b.vx = b.vy = 0; b.hidden = false;
    w.lastInX = x; w.lastInY = y;
    w.state = 'rest'; w.tunnelT = -1; w.inCup = false; w.inSand = false; w.z = 0; w.vz = 0;
  }
  function ev(w, type, speed) {
    if (w.nev >= w.events.length) return;
    const e = w.events[w.nev++];
    e.type = type; e.speed = speed; e.x = w.ball.x; e.y = w.ball.y;
  }
  function shoot(w, speed, angle) {
    const b = w.ball;
    speed = Math.max(0, +speed || 0);
    b.vx = speed * Math.cos(angle); b.vy = speed * Math.sin(angle);
    b.px = b.x; b.py = b.y; b.hidden = false;
    w.state = speed > 0 ? 'rolling' : 'rest';
    w.rollT = 0; w.inCup = false; w.lipped = false; w.tipIn = false; w.speedAtCup = 0;
    w.z = 0; w.vz = 0; w.rimHit = false; w.rimPass = false; w.lipSeen = false; w.turn = 0; w.entrySpeed = 0;
    w.skidS = 0; w.skidLen = w.skid ? 0 : w.st.skidFrac * stopDist(speed, w.a0, w.k);
    w.tunnelT = -1; w.tunnelCool = 0; w.contacts = 0;
    w.skidV = w.skid ? speed * (5 / 7) : 0;
    w.inSand = false;
  }

  function step(w, dt) {
    w.acc += dt;
    let guard = 0;
    while (w.acc >= DT && guard++ < 240) { tick(w); w.acc -= DT; }
    if (guard >= 240) w.acc = 0;
    return w.state;
  }

  function tick(w) {
    w.time += DT;
    const b = w.ball;
    b.px = b.x; b.py = b.y;
    if (w.state === 'rest') { if (w.st.movers.length) restPush(w); return; }
    if (w.state !== 'rolling') return;
    w.rollT += DT;
    if (w.tunnelT >= 0) {
      w.tunnelT -= DT;
      if (w.tunnelT < 0) exitTunnel(w);
      return;
    }
    if (w.tunnelCool > 0) w.tunnelCool -= DT;
    const sp = Math.hypot(b.vx, b.vy);
    // fine steps near the cup, where the rim contact window is only a few millimetres wide
    let lim = 0.01;
    if (!w.noCup) { const cdx = b.x - w.cx, cdy = b.y - w.cy; if (cdx * cdx + cdy * cdy < 0.0064) lim = 0.0012; }
    const n = sp * DT > lim ? Math.ceil((sp * DT) / lim) : 1;
    const h = DT / n;
    for (let k = 0; k < n; k++) {
      sub(w, h);
      if (w.state !== 'rolling' || w.tunnelT >= 0) break;
    }
  }

  function stopBall(w) {
    const b = w.ball;
    b.vx = 0; b.vy = 0;
    if (!w.noCup) {
      const d = Math.hypot(b.x - w.cx, b.y - w.cy);
      if (d < RC + TIP_IN) { w.state = 'holed'; w.tipIn = true; w.speedAtCup = 0; ev(w, 'cup', 0); return; }
    }
    w.state = 'rest';
  }

  function sub(w, h) {
    const b = w.ball, st = w.st;
    gradSt(st, b.x, b.y, w);
    const m = fricSt(st, b.x, b.y);
    const a0m = w.a0 * m;
    let ax = -K_SLOPE * w._gx, ay = -K_SLOPE * w._gy;
    let vx = b.vx, vy = b.vy;
    let sp = Math.hypot(vx, vy);
    // skid-then-roll: while the ball still skids, the sideways part of the slope force bites less
    if (w.skidLen > 0 && w.skidS < w.skidLen && sp > 1e-6 && (ax !== 0 || ay !== 0)) {
      const f = st.skidBreak + (1 - st.skidBreak) * smooth(w.skidS / w.skidLen);
      const ux = vx / sp, uy = vy / sp, par = ax * ux + ay * uy;
      ax = par * ux + f * (ax - par * ux); ay = par * uy + f * (ay - par * uy);
    }
    // grain: a small push toward the direction the grass grows, strongest on a slow ball
    if (st.grain) { const f = GRAIN_A / (1 + sp / 0.8); ax += st.grain.gx * f; ay += st.grain.gy * f; }
    // the lip: a ball hanging over the rim is pulled toward the cup centre, in proportion to the overhang
    if (!w.noCup) {
      const dx = b.x - w.cx, dy = b.y - w.cy, d = Math.hypot(dx, dy);
      if (d < RC + R && d > 1e-6) {
        const ov = d >= RC ? (RC + R - d) / R : 0;
        const pa = (LIP_PULL * ov * ov) / d;
        ax -= dx * pa; ay -= dy * pa;
      }
    }
    const slopeA = Math.hypot(ax, ay);
    let skidding = false;
    if (w.skidV > 0) { if (sp > w.skidV) skidding = true; else w.skidV = 0; }
    if (sp < V_STOP && slopeA <= a0m) { stopBall(w); return; }
    w.pvx = vx; w.pvy = vy;
    vx += ax * h; vy += ay * h;
    sp = Math.hypot(vx, vy);
    // rolling resistance a(v) = m·(a0 + k·v): exact exponential decay over the step
    let nsp;
    if (skidding) nsp = sp - Math.max(a0m + w.k * m * sp, MU_SKID * G) * h;
    else if (w.k > 0) { const A = w.a0 / w.k; nsp = (sp + A) * Math.exp(-w.k * m * h) - A; }
    else nsp = sp - a0m * h;
    if (nsp <= 0 || sp <= 0) { vx = 0; vy = 0; } else { const q = nsp / sp; vx *= q; vy *= q; }
    const mx = (b.vx + vx) * 0.5 * h, my = (b.vy + vy) * 0.5 * h;
    b.x += mx; b.y += my; // trapezoid
    b.vx = vx; b.vy = vy;
    w.skidS += Math.hypot(mx, my);

    collide(w);
    if (!w.noCup) cupCheck(w, h);
    if (w.state !== 'rolling') return;
    hazards(w);
    if (w.state !== 'rolling') return;
    if (st.tunnels.length && w.tunnelCool <= 0) tunnels(w);
    if (w.tunnelT >= 0) return;
    if (Math.hypot(b.vx, b.vy) < V_STOP && slopeA <= a0m) stopBall(w);
  }

  // The cup. While the ball centre is over the hole it falls (z = g t²/2, z measured down from rim level; the ball
  // starts with its centre R above the rim). Centre dropped by R = the ball is in. Otherwise, on the far side the ball
  // meets the rim before it has dropped that far: the rim hit takes radial speed off and sends it hopping out
  // (lip-out, or back in again if it has lost enough speed). Head-on this gives v_cap = (2·RC − R)·sqrt(g/2R) = 1.31 m/s.
  function cupCheck(w, h) {
    const b = w.ball;
    const dx = b.x - w.cx, dy = b.y - w.cy, d2 = dx * dx + dy * dy, d = Math.sqrt(d2);
    const sp = Math.hypot(b.vx, b.vy);
    if (d < RC + R) {
      w.lipSeen = true;
      const s0 = Math.hypot(w.pvx, w.pvy);
      if (s0 > 0.05 && sp > 0.05) w.turn += Math.atan2(w.pvx * b.vy - w.pvy * b.vx, w.pvx * b.vx + w.pvy * b.vy);
    }
    if (d < RC) {
      if (!w.inCup) { w.inCup = true; w.z = 0; w.vz = 0; w.entrySpeed = sp; w.rimPass = false; w.rimLive = true; }
      w.z += (w.vz + 0.5 * G * h) * h; w.vz += G * h;
      if (w.z >= R) { w.state = 'holed'; w.speedAtCup = sp; ev(w, 'cup', sp); return; }
      if (w.z < 0) w.rimLive = true; // airborne above the rim: the next landing can hit it again
      if (w.z > 0 && w.rimLive && d > 1e-9) {
        const vr = (b.vx * dx + b.vy * dy) / d;
        const u = RC - d, rz = R - w.z;
        if (vr > 0 && u * u + rz * rz <= R * R) {
          // rim contact: the contact normal leans over the hole by a = u/R
          const a = Math.min(1, u / R);
          const nx = dx / d, ny = dy / d;
          const tx = b.vx - vr * nx, ty = b.vy - vr * ny;
          const vr2 = vr * (1 - (1 - RIM_KEEP) * a);
          b.vx = tx * RIM_TAN + vr2 * nx; b.vy = ty * RIM_TAN + vr2 * ny;
          w.vz = -(0.5 * w.vz + 0.2 * vr * a); // pops up
          w.rimHit = true; w.rimPass = true; w.rimLive = false; w.lipped = true;
          ev(w, 'lip', sp);
        }
      }
    } else if (w.inCup) {
      w.inCup = false; w.z = 0; w.vz = 0; w.lipped = true;
      if (!w.rimPass) ev(w, 'lip', sp);
    }
  }

  function hazards(w) {
    const b = w.ball, st = w.st;
    for (let i = 0; i < st.water.length; i++) {
      const p = st.water[i];
      if (b.x >= p.x0 && b.x <= p.x1 && b.y >= p.y0 && b.y <= p.y1 && inPolyFlat(p.f, b.x, b.y)) {
        w.state = 'water'; ev(w, 'water', Math.hypot(b.vx, b.vy)); b.vx = 0; b.vy = 0;
        return;
      }
    }
    if (st.sand.length) {
      let inS = false;
      for (let i = 0; i < st.sand.length; i++) {
        const p = st.sand[i];
        if (b.x >= p.x0 && b.x <= p.x1 && b.y >= p.y0 && b.y <= p.y1 && inPolyFlat(p.f, b.x, b.y)) { inS = true; break; }
      }
      if (inS && !w.inSand) ev(w, 'sand', Math.hypot(b.vx, b.vy));
      w.inSand = inS;
    }
  }

  function tunnels(w) {
    const b = w.ball, ts = w.st.tunnels;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i], dx = b.x - t.ax, dy = b.y - t.ay;
      if (dx * dx + dy * dy < TUNNEL_R * TUNNEL_R) {
        w.tunnelT = TUNNEL_T; w.tunnelIdx = i; w.tunnelSpeed = Math.max(0.12, Math.hypot(b.vx, b.vy));
        b.hidden = true; b.x = t.ax; b.y = t.ay; b.vx = 0; b.vy = 0;
        ev(w, 'tunnel', w.tunnelSpeed);
        return;
      }
    }
  }
  function exitTunnel(w) {
    const b = w.ball, t = w.st.tunnels[w.tunnelIdx];
    w.tunnelT = -1; w.tunnelCool = 0.5;
    b.x = b.px = t.bx; b.y = b.py = t.by; b.hidden = false;
    b.vx = t.dx * w.tunnelSpeed; b.vy = t.dy * w.tunnelSpeed;
    w.lastInX = b.x; w.lastInY = b.y;
    ev(w, 'tunnelOut', w.tunnelSpeed);
  }

  // circle vs capsule contact. q = closest point on the obstacle core, rad = core radius, (mvx, mvy) = obstacle velocity
  function contact(w, qx, qy, rad, e, mvx, mvy, kind) {
    const b = w.ball;
    let nx = b.x - qx, ny = b.y - qy;
    const rr = R + rad, d2 = nx * nx + ny * ny;
    if (d2 >= rr * rr) return false;
    let d = Math.sqrt(d2);
    if (d < 1e-9) { nx = -b.vx + mvx; ny = -b.vy + mvy; d = Math.hypot(nx, ny); if (d < 1e-9) { nx = 1; ny = 0; d = 1; } }
    nx /= d; ny /= d;
    b.x = qx + nx * rr; b.y = qy + ny * rr;
    const rvx = b.vx - mvx, rvy = b.vy - mvy, vn = rvx * nx + rvy * ny;
    if (vn < 0) {
      const tx = rvx - vn * nx, ty = rvy - vn * ny;
      b.vx = mvx + tx * T_WALL - e * vn * nx;
      b.vy = mvy + ty * T_WALL - e * vn * ny;
      w.contacts++;
      if (-vn > 0.03) ev(w, kind, -vn);
    }
    return true;
  }

  function segContact(w, ax, ay, bx, by, rad, e, mvx, mvy, kind) {
    const b = w.ball;
    const ex = bx - ax, ey = by - ay, l2 = ex * ex + ey * ey;
    let t = l2 > 0 ? ((b.x - ax) * ex + (b.y - ay) * ey) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return contact(w, ax + ex * t, ay + ey * t, rad, e, mvx, mvy, kind);
  }

  function moverContacts(w) {
    const ms = w.st.movers, b = w.ball, time = w.time;
    let hit = false;
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      if (m.type === 0) {
        const th = m.ph + m.w * time, c = Math.cos(th) * m.half, s = Math.sin(th) * m.half;
        const ax = m.cx - c, ay = m.cy - s, ex = 2 * c, ey = 2 * s, l2 = ex * ex + ey * ey;
        let t = l2 > 0 ? ((b.x - ax) * ex + (b.y - ay) * ey) / l2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const qx = ax + ex * t, qy = ay + ey * t;
        const mvx = -m.w * (qy - m.cy), mvy = m.w * (qx - m.cx);
        if (contact(w, qx, qy, BAR_R, 0.7, mvx, mvy, 'mover')) hit = true;
      } else {
        const ph = (2 * Math.PI * time) / m.period + m.ph;
        const u = 0.5 - 0.5 * Math.cos(ph), du = 0.5 * Math.sin(ph) * ((2 * Math.PI) / m.period);
        const px = m.ax + m.ex * u, py = m.ay + m.ey * u;
        if (segContact(w, px - m.ux * m.half, py - m.uy * m.half, px + m.ux * m.half, py + m.uy * m.half, SLIDER_D / 2, 0.7, m.ex * du, m.ey * du, 'mover')) hit = true;
      }
    }
    return hit;
  }

  function restPush(w) {
    if (moverContacts(w)) {
      const b = w.ball;
      if (Math.hypot(b.vx, b.vy) > V_STOP) { w.state = 'rolling'; w.rollT = 0; }
      else { b.vx = 0; b.vy = 0; }
    }
  }

  function collide(w) {
    const st = w.st, b = w.ball;
    const ci = Math.floor((b.x - st.cx0) / st.cs), cj = Math.floor((b.y - st.cy0) / st.cs);
    if (ci >= 0 && cj >= 0 && ci < st.cnx && cj < st.cny) {
      const cell = st.cells[cj * st.cnx + ci];
      if (cell.length) {
        const segs = st.segs, posts = st.posts, nSeg = st.nSeg;
        for (let pass = 0; pass < 2; pass++) {
          let any = false;
          for (let k = 0; k < cell.length; k++) {
            const id = cell[k];
            if (id < nSeg) {
              const o = id * 6;
              if (segContact(w, segs[o], segs[o + 1], segs[o + 2], segs[o + 3], segs[o + 4], segs[o + 5], 0, 0, 'wall')) any = true;
            } else {
              const o = (id - nSeg) * 4;
              if (contact(w, posts[o], posts[o + 1], posts[o + 2], posts[o + 3], 0, 0, 'wall')) any = true;
            }
          }
          if (!any) break;
        }
      }
    }
    if (st.movers.length) moverContacts(w);
    if (st.kind === 'mini' && st.bounds) {
      if (inPolyFlat(st.bounds.f, b.x, b.y)) { w.lastInX = b.x; w.lastInY = b.y; }
      else { b.x = w.lastInX; b.y = w.lastInY; b.vx *= -0.5; b.vy *= -0.5; }
    }
  }

  // ---- headless ------------------------------------------------------------------------------
  const scratchCache = staticCache ? new WeakMap() : null;
  function scratchWorld(hole) {
    if (!scratchCache) return createWorld(hole);
    let w = scratchCache.get(hole);
    if (!w) { w = createWorld(hole); scratchCache.set(hole, w); }
    return w;
  }
  function resetScratch(w, fx, fy, t0) {
    placeBall(w, fx, fy);
    w.time = t0 || 0; w.acc = 0; w.nev = 0;
  }

  function simulate(hole, from, speed, angle, maxT, opts) {
    maxT = maxT == null ? 30 : maxT;
    const w = scratchWorld(hole);
    from = from || hole.tee;
    resetScratch(w, from[0], from[1], opts && opts.t0);
    w.noCup = !!(opts && opts.noCup);
    w.skid = !!((opts && opts.skid) || hole.skid);
    shoot(w, speed, angle);
    const b = w.ball;
    const path = [[b.x, b.y, 0]];
    const nmax = Math.ceil(maxT / DT);
    let n = 0;
    while (w.state === 'rolling' && n < nmax) {
      tick(w); n++;
      w.nev = 0;
      if ((n & 3) === 0 && !b.hidden) path.push([b.x, b.y, n * DT]);
    }
    if (!b.hidden) path.push([b.x, b.y, n * DT]);
    const out = {
      path, rest: [b.x, b.y], holed: w.state === 'holed', water: w.state === 'water',
      t: n * DT, lipped: w.lipped, tipIn: w.tipIn, speedAtCup: w.speedAtCup, state: w.state,
      lip: lipClass(w), entrySpeed: w.entrySpeed, rimHit: w.rimHit, lipTurn: w.turn,
    };
    w.noCup = false;
    return out;
  }

  // clean | lip-in | lip-out | horseshoe | none, from what the lip did to the ball in this putt
  function lipClass(w) {
    const turn = Math.abs(w.turn);
    if (w.state === 'holed') return w.rimHit || w.tipIn || turn > LIP_IN_TURN ? 'lip-in' : 'clean';
    if (!w.lipSeen) return 'none';
    if (turn >= HORSESHOE_TURN) return 'horseshoe';
    if (w.rimHit || turn > LIP_OUT_TURN) return 'lip-out';
    return 'none';
  }

  function speedFor(hole, from, to) {
    const d = Math.hypot(to[0] - from[0], to[1] - from[1]);
    return rollSpeed(hole, d + 0.43);
  }

  // ---- solver ----------------------------------------------------------------------------------
  // probe: run with the cup removed, measure the closest approach to the cup centre (signed: + = the
  // cup is left of the ball's travel, i.e. the ball passed right of it) and how far past it the ball rolled.
  const P = { miss: 0, dist: 0, past: 0, S: 0, water: false, contacts: 0, rx: 0, ry: 0 };
  function probe(w, fx, fy, speed, angle, t0, maxT) {
    resetScratch(w, fx, fy, t0);
    w.noCup = true;
    shoot(w, speed, angle);
    const b = w.ball, cx = w.cx, cy = w.cy;
    let lx = fx, ly = fy, s = 0, best = Math.hypot(cx - fx, cy - fy), bestS = 0, sign = 0;
    {
      const ux = Math.cos(angle), uy = Math.sin(angle);
      sign = ux * (cy - fy) - uy * (cx - fx) >= 0 ? 1 : -1;
    }
    const nmax = Math.ceil((maxT || 15) / DT);
    let n = 0, hid = false;
    while (w.state === 'rolling' && n < nmax) {
      tick(w); n++; w.nev = 0;
      if (b.hidden) { hid = true; continue; }
      if (hid) { hid = false; lx = b.x; ly = b.y; continue; }
      const ex = b.x - lx, ey = b.y - ly, l2 = ex * ex + ey * ey;
      if (l2 <= 0) continue;
      const l = Math.sqrt(l2);
      let t = ((cx - lx) * ex + (cy - ly) * ey) / l2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = lx + ex * t, qy = ly + ey * t;
      const d = Math.hypot(cx - qx, cy - qy);
      if (d < best) {
        best = d; bestS = s + t * l;
        sign = ex * (cy - qy) - ey * (cx - qx) >= 0 ? 1 : -1;
      }
      s += l; lx = b.x; ly = b.y;
    }
    w.noCup = false;
    P.dist = best; P.miss = sign * best; P.S = s;
    P.past = bestS < s - 1e-4 ? s - bestS : -best;
    P.water = w.state === 'water'; P.contacts = w.contacts; P.rx = b.x; P.ry = b.y;
    return P;
  }

  // solve the aim angle at a fixed speed so the line tracks over the cup centre; bracket then regula falsi
  function solveAngle(w, fx, fy, speed, a0, t0, span, tol) {
    let fa = probe(w, fx, fy, speed, a0, t0).miss;
    if (Math.abs(fa) < tol) return { a: a0, ok: true };
    let d = 0.004 * (fa > 0 ? 1 : -1); // positive miss: the ball passed right of the cup, so turn left (+angle)
    let a1 = a0, f1 = fa, a2 = a0, f2 = fa, found = false;
    for (let k = 0; k < 14; k++) {
      a2 = a0 + d; f2 = probe(w, fx, fy, speed, a2, t0).miss;
      if ((f2 > 0) !== (f1 > 0)) { found = true; break; }
      a1 = a2; f1 = f2; d *= 1.8;
      if (Math.abs(d) > span) break;
    }
    if (!found) return { a: Math.abs(f2) < Math.abs(fa) ? a2 : a0, ok: false };
    let lo = a1, flo = f1, hi = a2, fhi = f2, side = 0, a = lo, f = flo;
    for (let k = 0; k < 40; k++) {
      a = (lo * fhi - hi * flo) / (fhi - flo);
      if (!isFinite(a) || a <= Math.min(lo, hi) || a >= Math.max(lo, hi)) a = 0.5 * (lo + hi);
      f = probe(w, fx, fy, speed, a, t0).miss;
      if (Math.abs(f) < tol || Math.abs(hi - lo) < 1e-7) return { a, ok: Math.abs(f) < tol * 4 };
      if ((f > 0) === (fhi > 0)) { hi = a; fhi = f; if (side === -1) flo /= 2; side = -1; }
      else { lo = a; flo = f; if (side === 1) fhi /= 2; side = 1; }
    }
    return { a, ok: Math.abs(f) < tol * 4 };
  }

  function solveFrom(w, fx, fy, a0, v0, t0, span) {
    const tolMiss = 0.0004, tolPast = 0.004;
    let v = v0, a = a0, sol = solveAngle(w, fx, fy, v, a, t0, span, tolMiss);
    a = sol.a;
    let g = probe(w, fx, fy, v, a, t0).past - PAST;
    let vPrev = v, gPrev = g;
    v = v * (g < 0 ? 1.06 : 0.95);
    for (let k = 0; k < 30; k++) {
      sol = solveAngle(w, fx, fy, v, a, t0, Math.min(span, 0.25), tolMiss);
      a = sol.a;
      const pr = probe(w, fx, fy, v, a, t0);
      g = pr.past - PAST;
      if (Math.abs(g) < tolPast && sol.ok) return { speed: v, angle: a, ok: true, contacts: pr.contacts, water: pr.water };
      let vn;
      const dg = g - gPrev;
      if (Math.abs(dg) > 1e-6 && Math.abs(v - vPrev) > 1e-7) vn = v - (g * (v - vPrev)) / dg;
      else vn = v * (g < 0 ? 1.05 : 0.96);
      if (!isFinite(vn) || vn <= 0.05) vn = v * 0.8;
      vn = Math.max(v * 0.6, Math.min(v * 1.6, vn));
      vPrev = v; gPrev = g; v = vn;
    }
    return { speed: v, angle: a, ok: false };
  }

  function verify(hole, fx, fy, s, t0) {
    const r = simulate(hole, [fx, fy], s.speed, s.angle, 30, { t0 });
    return r.holed && !r.water;
  }

  function solve(hole, from, opts) {
    const w = scratchWorld(hole);
    from = from || hole.tee;
    const fx = from[0], fy = from[1], t0 = (opts && opts.t0) || 0;
    w.skid = !!((opts && opts.skid) || hole.skid);
    const cx = w.cx, cy = w.cy;
    const dist = Math.hypot(cx - fx, cy - fy);
    const direct = Math.atan2(cy - fy, cx - fx);
    const dh = heightSt(w.st, cx, cy) - heightSt(w.st, fx, fy);
    const vFor = (d) => { const vf = rollSpeed(hole, d); return Math.sqrt(Math.max(0.02, vf * vf + (10 / 7) * G * dh)) * (w.skid ? 7 / 5 : 1); };
    const finish = (s) => {
      const aimSpot = [fx + Math.cos(s.angle) * dist, fy + Math.sin(s.angle) * dist];
      return { speed: s.speed, angle: s.angle, aimSpot, ok: s.ok, holed: s.ok };
    };

    // 1. direct line, Newton-style on (angle, speed)
    let s = solveFrom(w, fx, fy, direct, vFor(dist + PAST), t0, 0.9);
    if (s.ok && !s.water && verify(hole, fx, fy, s, t0)) return finish(s);

    // 2. scan for banks, ramps and blocked lines
    const cands = [];
    for (const mult of [1.5, 2.4, 3.6]) {
      const vs = vFor(dist * mult + PAST);
      const N = 240, miss = new Float64Array(N + 1), dd = new Float64Array(N + 1), past = new Float64Array(N + 1);
      for (let i = 0; i <= N; i++) {
        const a = direct - Math.PI + (2 * Math.PI * i) / N;
        const p = probe(w, fx, fy, vs, a, t0, 12);
        miss[i] = p.water ? NaN : p.miss; dd[i] = p.dist; past[i] = p.past;
      }
      for (let i = 0; i < N; i++) {
        const m0 = miss[i], m1 = miss[i + 1];
        if (!(isFinite(m0) && isFinite(m1))) continue;
        if ((m0 > 0) === (m1 > 0)) continue;
        if (dd[i] > 0.35 || dd[i + 1] > 0.35 || Math.abs(m0 - m1) > 0.5) continue;
        if (past[i] < -0.2 && past[i + 1] < -0.2) continue;
        const a = direct - Math.PI + (2 * Math.PI * (i + 0.5)) / N;
        cands.push({ a, v: vs, score: Math.abs(a - direct) });
      }
      if (cands.length >= 3) break;
    }
    cands.sort((p, q) => p.score - q.score);
    let best = null;
    for (const c of cands.slice(0, 8)) {
      const r = solveFrom(w, fx, fy, c.a, c.v, t0, 0.03);
      if (r.ok && !r.water && verify(hole, fx, fy, r, t0)) { best = r; break; }
    }
    if (best) return finish(best);
    // 3. walls or posts in play: coarse angle x speed grid (+-80 deg, 0.5-3.5 m/s), then refine the best brackets
    if (w.st.obstacles || w.kind === 'mini') {
      const grid = [];
      const NA = 80, speeds = [];
      for (let v = 0.5; v < 3.51; v += 0.25) speeds.push(v);
      for (const vs of speeds) {
        const miss = new Float64Array(NA + 1), dd = new Float64Array(NA + 1), past = new Float64Array(NA + 1), ct = new Int32Array(NA + 1);
        for (let i = 0; i <= NA; i++) {
          const a = direct - 1.3963 + (2 * 1.3963 * i) / NA;
          const p = probe(w, fx, fy, vs, a, t0, 10);
          miss[i] = p.water ? NaN : p.miss; dd[i] = p.dist; past[i] = p.past; ct[i] = p.contacts;
        }
        for (let i = 0; i < NA; i++) {
          const m0 = miss[i], m1 = miss[i + 1];
          if (!(isFinite(m0) && isFinite(m1)) || (m0 > 0) === (m1 > 0)) continue;
          if (dd[i] > 0.3 || dd[i + 1] > 0.3 || Math.abs(m0 - m1) > 0.35) continue;
          if (past[i] < -0.1 && past[i + 1] < -0.1) continue;
          const a = direct - 1.3963 + (2 * 1.3963 * (i + 0.5)) / NA;
          // prefer few bounces, then a putt that is not far too firm
          grid.push({ a, v: vs, score: Math.max(ct[i], ct[i + 1]) * 10 + vs + Math.abs(a - direct) });
        }
      }
      grid.sort((p, q) => p.score - q.score);
      for (const c of grid.slice(0, 24)) {
        const r = solveFrom(w, fx, fy, c.a, c.v, t0, 0.03);
        if (r.ok && !r.water && r.speed < 4 && verify(hole, fx, fy, r, t0)) return finish(r);
      }
    }
    // 4. fall back to the best effort (still a sensible hint)
    return finish(s.ok ? s : { speed: s.speed, angle: s.angle, ok: false });
  }

  // the start line that holes the putt at exactly this launch speed (a firmer putt breaks less), or null
  function solveAt(hole, from, speed, opts) {
    const w = scratchWorld(hole);
    from = from || hole.tee;
    const fx = from[0], fy = from[1], t0 = (opts && opts.t0) || 0;
    w.skid = !!((opts && opts.skid) || hole.skid);
    const dist = Math.hypot(w.cx - fx, w.cy - fy);
    const direct = Math.atan2(w.cy - fy, w.cx - fx);
    let a0 = direct;
    if (opts && opts.hint != null) a0 = opts.hint;
    let r = solveAngle(w, fx, fy, speed, a0, t0, 0.9, 0.0004);
    if (!r.ok && a0 !== direct) r = solveAngle(w, fx, fy, speed, direct, t0, 0.9, 0.0004);
    const test = (a) => simulate(hole, [fx, fy], speed, a, 30, { t0 });
    let a = r.a, sim = test(a);
    if (!sim.holed) {
      // the centre line lips out or stops short: try lines across the cup before giving up
      let found = false;
      const pr = probe(w, fx, fy, speed, a, t0);
      if (pr.past > -RC - 0.02) {
        const da = (RC * 0.8) / Math.max(0.3, dist);
        for (let k = 1; k <= 6 && !found; k++) {
          for (const sgn of [1, -1]) {
            const aa = a + (sgn * k * da) / 6;
            if (test(aa).holed) { a = aa; found = true; break; }
          }
        }
      }
      if (!found) return null;
    }
    return { angle: a, aimSpot: [fx + Math.cos(a) * dist, fy + Math.sin(a) * dist], speed };
  }

  // ---- public API ------------------------------------------------------------------------------
  H.physics = {
    R, RC, G, DT, PAST, FT, INCH, V_STOP, FRINGE_W, BAR_R, SLIDER_D, TUNNEL_R, RAIL,
    afFor, rollA0, stopDist, rollSpeed, rollDist, launchSpeed, lipClass, ROLL_K,
    createWorld,
    height: (w, x, y) => heightSt(w.st, x, y),
    grad: (w, x, y) => { const o = { _gx: 0, _gy: 0 }; gradSt(w.st, x, y, o); return [o._gx, o._gy]; },
    gradInto: (w, x, y, out) => { gradSt(w.st, x, y, out); return out; }, // out._gx / out._gy, no allocation
    friction: (w, x, y) => fricSt(w.st, x, y),
    surfaceHeight: (hole, x, y) => heightSt(getStatic(hole), x, y),
    shoot,
    step,
    tick,
    placeBall,
    simulate,
    speedFor,
    solve,
    solveAt,
    moverPose(w, i, t, out) { // for rendering: spinner -> angle; slider -> centre
      const m = w.st.movers[i];
      if (!m) return out;
      if (m.type === 0) { out.angle = m.ph + m.w * t; out.x = m.cx; out.y = m.cy; }
      else { const u = 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / m.period + m.ph); out.x = m.ax + m.ex * u; out.y = m.ay + m.ey * u; out.angle = Math.atan2(m.uy, m.ux); }
      return out;
    },
    geom: { sdPoly, smooth, polyField },
    _surfaceAt: surfaceAt,
    invalidate(hole) { if (staticCache) { staticCache.delete(hole); scratchCache.delete(hole); } },
  };
})();

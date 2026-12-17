/* Holed · live.js
   The putting monitor: measures each putt while the camera runs, the way a launch monitor does.
   Ball speed and start line come from the first ~0.4 s of roll, so they show about half a second after impact;
   pace, where it finished and tempo follow when the ball stops or leaves the picture.
   Same maths as the video analysis (track.js), fed frame by frame instead of by seeking.

   H.live.monitor(video, opts) -> { stop(), session(), state() }
     video: a playing <video> (camera stream or a file)
     opts:  { lensMM = 26, tilt: () => degrees (+up) | null, mat: { a0, k }, stimp, clock: (meta, now) => seconds, onEvent }
     events: { type: 'status', text } · { type: 'ready', balls } · { type: 'launch', t }
             { type: 'fast', putt }  speed and start line, ~0.5 s after impact
             { type: 'putt', putt, putts }  the finished putt, and every putt re-measured with what is now known */
(function (G) {
  'use strict';
  const H = (G.Holed = G.Holed || {});
  const median = (a) => { if (!a.length) return NaN; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;

  function monitor(video, opts = {}) {
    const X = H.track._, D = X.D, FT = X.FT;
    const W = video.videoWidth, VH = video.videoHeight, px1080 = Math.min(W, VH) / 1080;
    const f = ((opts.lensMM || 26) / 34.62) * Math.max(W, VH) * 1.055, cx = W / 2, cy = VH / 2;
    const emit = (type, o) => { if (opts.onEvent) opts.onEvent(Object.assign({ type }, o || {})); };
    // One GPU snapshot of each frame (about 0.1 ms); every crop and scaled view is cut from it (a few ms each).
    // Drawing the <video> itself into a readable canvas is far slower (hundreds of ms for HDR phone video).
    const cv = document.createElement('canvas'); cv.width = W; cv.height = VH;
    const g = cv.getContext('2d', { willReadFrequently: true });
    let bm = null;
    const snap = async () => { const b = await createImageBitmap(video); if (bm) bm.close(); bm = b; };
    function grab(sx, sy, sw, sh, k) {
      sx = Math.max(0, Math.floor(sx)); sy = Math.max(0, Math.floor(sy));
      sw = Math.min(W - sx, Math.ceil(sw)); sh = Math.min(VH - sy, Math.ceil(sh));
      if (sw < 2 || sh < 2 || !bm) return null;
      const w = Math.max(1, Math.round(sw / k)), h = Math.max(1, Math.round(sh / k));
      g.drawImage(bm, sx, sy, sw, sh, 0, 0, w, h);
      return { d: g.getImageData(0, 0, w, h).data, w, h, ox: sx, oy: sy, k };
    }

    let stopped = false, tm = null, score = null, lastScan = -1, lastGray = -1, lastHz = -1, lastTarget = -1, fps = 30;
    let cands = [];          // balls seen lying still, not yet armed
    let armed = [];          // balls being watched for a putt
    let cur = null;          // the putt being tracked
    const raw = [], grays = [];
    let hz = null, tBlobs = null, out = [], target = null, cal = null, tiltFrom = 'assumed level';
    const M0 = opts.mat || (H.physics && H.physics.rollA0 ? { a0: H.physics.rollA0(opts.stimp || 11, 0.08), k: 0.08 } : { a0: 0.45, k: 0 });
    let M = M0;
    const frameDts = []; let lastT = null; let nFrames = 0, busyMs = 0;

    /* ---- calibration: tilt from the room lines, else the phone's tilt sensor; height from the ball sizes */
    // sizes from the moment of impact are blurred or merged with the putter: leave out the first 0.2 s
    const cleanOf = (pts0) => { const pts = pts0.filter((q) => q.t > pts0[0].t + 0.2), o = []; for (let i = 1; i < pts.length; i++) { const med = median(pts.slice(Math.max(0, i - 5), i + 6).map((q) => q.d)); if (Math.abs(pts[i].d / med - 1) < 0.1) o.push(pts[i]); } return o; };
    function hcFrom(samples, th) {
      const c = Math.cos(th), s = Math.sin(th), terms = [];
      for (const p of samples) { const u = (p.x - cx) / f, v = (p.y - cy) / f, Yd = v * c + s; if (Yd <= 0.02) continue; terms.push(Math.log(f * D * Math.sqrt(Math.sqrt(1 + u * u + v * v)) * Yd) - Math.log(p.d)); }
      if (!terms.length) return null;
      const m = mean(terms); return { th, hc: Math.exp(m), rms: Math.sqrt(mean(terms.map((x) => (x - m) ** 2))) };
    }
    function calibrateNow(extra) {
      let samples = raw.map((p) => p.addr).concat(...raw.map((p) => cleanOf(p.path)));
      if (extra) samples = samples.concat([extra.addr], cleanOf(extra.path));
      if (!samples.length && armed.length) { const md = median(armed.map((b) => b.d)); samples = armed.filter((b) => b.d < 1.4 * md && b.d > 0.7 * md); }
      if (!samples.length) return null;
      const tilt = opts.tilt ? opts.tilt() : null;
      let th = null;
      if (hz && hz.n >= 6 && hz.support >= 0.2 && hz.sigma < 6) {
        const thz = Math.atan((cy - hz.y) / f);
        if (tilt == null || Math.abs(thz + (tilt * Math.PI) / 180) < (2.5 * Math.PI) / 180) { th = thz; tiltFrom = 'horizon'; }
      }
      if (th == null && tilt != null) { th = (-tilt * Math.PI) / 180; tiltFrom = 'phone sensor'; }
      if (th == null && samples.length >= 25) { const c = X.calibrate(samples, f, cx, cy); if (c) { th = c.th; tiltFrom = 'ball sizes'; } }
      if (th == null) { th = 0; tiltFrom = 'assumed level'; }
      const h = hcFrom(samples, th);
      return h ? { f, cx, cy, th, hc: h.hc, rms: h.rms } : null;
    }

    /* ---- measuring: every finished putt is re-measured as the calibration and the mat model improve */
    function remeasure() {
      cal = calibrateNow(); if (!cal) return;
      const ok = raw.filter((p) => p.path.length >= 3);
      let preps = []; for (const p of ok) { try { preps.push(X.prep(p, cal)); } catch (e) { preps.push(null); } }
      const good = preps.filter(Boolean);
      // the mat's own rolling model needs at least two full rolls; until then the default (or last session's)
      const Mf = good.filter((P) => P.W.length >= 10).length >= 2 ? X.fitMat(good) : null; M = Mf || M0;
      pickTarget(preps);
      const matStimp = X.stopDist(1.8288, M) / FT;
      out = []; ok.forEach((p, i) => { if (!preps[i]) return; const m = X.measure(preps[i], M, cal, target); out.push(X.puttOut(p, m, preps[i], matStimp, out.length)); });
    }
    function quick(p) {
      const c = calibrateNow(p); if (!c) return null;
      try {
        const P = X.prep(p, c);
        // the smoothing has no frames ahead of the newest ones yet, so they lag: measure without them
        const cut = P.sm[Math.max(0, P.sm.length - 3)].t; P.W = P.W.filter((q) => q.t <= cut);
        if (P.W.length < 4) return null;
        if (!target) pickTarget([P]);
        const m = X.measure(P, M, c, target);
        return X.puttOut(p, m, P, X.stopDist(1.8288, M) / FT, raw.length);
      } catch (e) { return null; }
    }
    function pickTarget(preps) {
      if (!tBlobs || !cal) return;
      const withGround = (preps || []).filter(Boolean).map((P) => ({ ground: P.sm.map((q) => [q.X, q.Z]) }));
      const aim = withGround.length ? withGround : armed.slice(0, 1).map((b) => { const A = X.projector(cal)(b.x, b.y); return { ground: [A, [A[0], A[1] + 1]] }; });
      if (aim.length) target = X.pickTarget(tBlobs, aim, cal) || target;
    }

    /* ---- scanning for balls at rest (every ~0.25 s while nothing is rolling) */
    function scan(t) {
      const fr = grab(0, 0, W, VH, 3); if (!fr) return;
      // the turf colour is learnt once, as the video analysis does; a golfer walking through the frame must not shift it
      if (!tm || !tm.ok) { tm = X.turfModel(fr.d, fr.w, fr.h); score = X.makeScore(tm); }
      const dMin = Math.max(10 * px1080, raw.length ? 0.6 * median(raw.map((p) => p.addr.d)) : 0);
      const bl = X.findBlobs(fr.d, fr.w, fr.h, score, 0, 0, 3, { minPix: 4, maxSide: 60, turfChroma: tm.chroma })
        .filter((b) => b.turf >= 0.5 && b.y > 0.42 * VH && b.x > 0.05 * W && b.x < 0.95 * W && b.d >= dMin && b.bw < 1.35 * b.bh && b.bh < 1.35 * b.bw);
      for (const c of cands) c.seen = false;
      for (const b of bl) {
        if (armed.some((a) => Math.hypot(a.x - b.x, a.y - b.y) < 0.6 * a.d)) continue;
        const c = cands.find((q) => Math.hypot(q.x - b.x, q.y - b.y) < 0.4 * q.d && Math.abs(b.d / q.d - 1) < 0.25);
        if (c) { c.x = 0.5 * (c.x + b.x); c.y = 0.5 * (c.y + b.y); c.d = 0.5 * (c.d + b.d); c.hits++; c.seen = true; }
        else cands.push({ x: b.x, y: b.y, d: b.d, hits: 1, seen: true, miss: 0 });
      }
      cands = cands.filter((c) => (c.seen ? (c.miss = 0, true) : ++c.miss < 2));
      // still for three scans in a row: refine at full resolution and start watching it
      for (const c of cands.filter((q) => q.hits >= 3)) {
        const a = refine(c); cands.splice(cands.indexOf(c), 1);
        if (a && armed.length < 4) { armed.push(Object.assign(a, { lastAt: t, E: [], prev: null })); armed.sort((p, q) => q.y - p.y); emit('ready', { balls: armed.length }); }
      }
      if (armed.length && (!tBlobs || t - lastTarget > 5)) findTargets(t);
    }
    function refine(c) {
      const r = 2.5 * c.d, fr = grab(c.x - r, c.y - r, 2 * r, 2 * r, 1); if (!fr) return null;
      const bl = X.findBlobs(fr.d, fr.w, fr.h, score, fr.ox, fr.oy, 1, { minPix: 6, maxSide: 3 * c.d + 8, turfChroma: tm.chroma }).filter((b) => b.turf >= 0.3);
      bl.sort((p, q) => Math.hypot(p.x - c.x, p.y - c.y) - Math.hypot(q.x - c.x, q.y - c.y));
      return bl.length && Math.hypot(bl[0].x - c.x, bl[0].y - c.y) < 0.5 * c.d ? { x: bl[0].x, y: bl[0].y, d: bl[0].d } : null;
    }
    function findTargets(t) {
      lastTarget = t;
      const yBot = Math.max(...armed.map((b) => b.y)) - 20 * px1080, yTop = Math.round(Math.max(0.08 * VH, hz ? hz.y + 15 : 0));
      if (yBot - yTop < 40) return;
      const fr = grab(0, yTop, W, yBot - yTop, 1); if (!fr) return;
      // keep every disc or cup seen so far: a ball resting on the target hides it in some looks
      const seen = X.targetBlobs(fr.d, fr.w, fr.h, yTop, score);
      tBlobs = (tBlobs || []).concat(seen.filter((b) => !(tBlobs || []).some((q) => Math.hypot(q.x - b.x, q.y - b.y) < 0.4 * b.bw)));
      if (!cal) cal = calibrateNow();
      pickTarget(null);
    }
    // gray frames for the horizon: median of several moments, so the golfer and rolling balls fade out
    function horizonStep(t) {
      if (t - lastGray < 0.7) return; lastGray = t;
      const fr = grab(0, 0, W, VH, 2); if (!fr) return;
      const gr = new Float32Array(fr.w * fr.h); for (let i = 0, j = 0; i < gr.length; i++, j += 4) gr[i] = 0.299 * fr.d[j] + 0.587 * fr.d[j + 1] + 0.114 * fr.d[j + 2];
      grays.push(gr); if (grays.length > 7) grays.shift();
      if (grays.length >= 5 && (lastHz < 0 || t - lastHz > 12)) {
        lastHz = t;
        const n = gr.length, med = new Float32Array(n), tmp = new Float32Array(grays.length);
        for (let i = 0; i < n; i++) { for (let j = 0; j < grays.length; j++) tmp[j] = grays[j][i]; tmp.sort(); med[i] = tmp[tmp.length >> 1]; }
        const v = X.vpFromGray(med, fr.w, fr.h, 2); if (v) hz = v;
      }
    }

    /* ---- watching armed balls: a putt is the ball leaving its spot, moving away from the camera */
    function watch(t) {
      for (const b of armed.slice()) {
        // putter movement around the ball, for tempo
        const er = grab(b.x - 5 * b.d, b.y - 4 * b.d, 10 * b.d, 9 * b.d, 2);
        if (er) { if (b.prev && b.prev.length === er.d.length) { let e = 0; for (let i = 0; i < er.d.length; i += 4) if (Math.abs(er.d[i] - b.prev[i]) + Math.abs(er.d[i + 1] - b.prev[i + 1]) + Math.abs(er.d[i + 2] - b.prev[i + 2]) > 40) e++; b.E.push({ t, e }); while (b.E.length && b.E[0].t < t - 2.6) b.E.shift(); } b.prev = new Uint8ClampedArray(er.d); }
        const fr = grab(b.x - 3 * b.d, b.y - 6.5 * b.d, 6 * b.d, 8.5 * b.d, 1); if (!fr) continue;
        const bl = X.findBlobs(fr.d, fr.w, fr.h, score, fr.ox, fr.oy, 1, { minPix: 5, maxSide: 2 * b.d + 8, turfChroma: tm.chroma })
          .filter((q) => q.turf >= 0.3 && q.d > 0.55 * b.d && q.d < 1.3 * b.d);
        const at = bl.find((q) => Math.hypot(q.x - b.x, q.y - b.y) < 0.35 * b.d);
        if (at) { b.lastAt = t; b.d = 0.9 * b.d + 0.1 * at.d; continue; }
        // leaving the spot: the same size as the ball, going away from the camera, not sideways
        const away = bl.filter((q) => q.y < b.y - 0.45 * b.d && Math.abs(q.x - b.x) < 0.5 * (b.y - q.y) + 0.8 * b.d && q.d > 0.6 * b.d && q.d < 1.35 * b.d).sort((p, q) => Math.hypot(p.x - b.x, p.y - b.y) - Math.hypot(q.x - b.x, q.y - b.y));
        // the putter hides the ball for much of the stroke, so a ball rolling away from the spot is enough
        if (away.length && Math.hypot(away[0].x - b.x, away[0].y - b.y) < 4 * b.d) {
          const tImpact = Math.max(b.lastAt, t - 1.5 / fps);
          cur = { ball: b, seenAt: b.lastAt, addr: { x: b.x, y: b.y, d: b.d }, tImpact, path: [{ t, x: away[0].x, y: away[0].y, d: away[0].d }], miss: 0, fast: false, E: b.E.slice() };
          armed.splice(armed.indexOf(b), 1);
          emit('launch', { t: tImpact }); emit('status', { text: 'Rolling' });
          return;
        }
        if (t - b.lastAt > 8) armed.splice(armed.indexOf(b), 1); // gone for a while: picked up or knocked away
      }
    }

    /* ---- following the rolling ball */
    function follow(t) {
      const P = cur.path, last = P[P.length - 1], prev = P.length > 1 ? P[P.length - 2] : { t: cur.tImpact, x: cur.addr.x, y: cur.addr.y };
      const dtp = Math.max(1e-3, last.t - prev.t), vx = (last.x - prev.x) / dtp, vy = (last.y - prev.y) / dtp, dt = t - last.t;
      const px = last.x + vx * dt, py = last.y + vy * dt, half = Math.max(2.5 * last.d, 1.6 * Math.hypot(vx, vy) * dt + 1.5 * last.d);
      const recent = P.slice(-5).map((q) => q.d).filter((d) => d < 1.25 * cur.addr.d), ref = recent.length ? median(recent) : cur.addr.d;
      const fr = grab(px - half, py - half, 2 * half, 2 * half, 1);
      const bl = fr ? X.findBlobs(fr.d, fr.w, fr.h, score, fr.ox, fr.oy, 1, { minPix: 3, maxSide: 2 * ref + 8, turfChroma: tm.chroma })
        .filter((q) => q.turf >= 0.3 && q.d <= 1.4 * ref + 2 && q.d >= 0.55 * ref - 1 && q.y <= last.y + 0.3 * ref + 1
          && Math.abs(q.x - cur.addr.x) <= 0.8 * (cur.addr.y - q.y) + 1.5 * cur.addr.d) : [];
      bl.sort((p, q) => Math.hypot(p.x - px, p.y - py) - Math.hypot(q.x - px, q.y - py));
      if (bl.length && Math.hypot(bl[0].x - px, bl[0].y - py) < half) { P.push({ t, x: bl[0].x, y: bl[0].y, d: bl[0].d }); cur.miss = 0; }
      else cur.miss++;
      const age = t - cur.tImpact, tail = P.filter((q) => q.t > t - 0.5);
      const resting = age > 0.6 && tail.length >= 3 && Math.hypot(tail[0].x - last.x, tail[0].y - last.y) < 0.12 * last.d;
      const lost = cur.miss >= Math.max(4, Math.round(0.15 * fps)) || ref < 3.5;
      // a false start: it never really went anywhere
      if (age > 0.2 && P.length < 3 && cur.miss > 2) { armed.push(cur.ball); cur = null; emit('status', { text: 'Ready' }); return; }
      if (!cur.backed && P.length >= 4) { cur.backed = true; backTrace(cur); }
      if (!cur.fast && age >= 0.5 && P.length >= 7) {
        const q = quick(cur); if (q) { cur.fast = true; emit('fast', { putt: q }); }
      }
      if (resting || lost || age > 9) finishPutt();
    }
    // when did it leave the spot: the first track points, run back in time to the address (image rows)
    function backTrace(c) {
      const q = c.path.slice(0, 4), n = q.length, mt = mean(q.map((r) => r.t)), my = mean(q.map((r) => r.y));
      let sty = 0, stt = 0; q.forEach((r) => { sty += (r.t - mt) * (r.y - my); stt += (r.t - mt) ** 2; });
      const vy = stt > 0 ? sty / stt : 0;
      if (vy < -1e-3 && n >= 3) { const t0 = mt + (c.addr.y - my) / vy; if (t0 > c.path[0].t - 0.25 && t0 < c.path[0].t) c.tImpact = Math.max(c.seenAt || 0, t0); }
    }
    function finishPutt() {
      const p = { addr: cur.addr, path: cur.path, tImpact: cur.tImpact, heard: false, tempo: X.tempoFrom(cur.E.map((q) => ({ t: q.t - cur.tImpact, e: q.e }))) };
      cur = null;
      if (p.path.length < 4 || p.path[p.path.length - 1].y > p.addr.y - 1.5 * p.addr.d) { emit('status', { text: 'Ready' }); return; }
      raw.push(p); remeasure();
      const last = out[out.length - 1];
      if (last) emit('putt', { putt: last, putts: out.slice() });
      emit('status', { text: armed.length ? 'Ready' : 'Set a ball' });
    }

    /* ---- the frame loop */
    async function onFrame(now, meta) {
      if (stopped) return;
      const t = opts.clock ? opts.clock(meta || {}, now) : meta && meta.mediaTime != null ? meta.mediaTime : video.currentTime;
      if (lastT != null && t > lastT) { frameDts.push(t - lastT); if (frameDts.length > 30) frameDts.shift(); fps = 1 / median(frameDts); }
      lastT = t;
      const w0 = performance.now(); nFrames++;
      try {
        await snap();
        if (cur) follow(t);
        else {
          if (t - lastScan > 0.25 || lastScan < 0) { lastScan = t; scan(t); if (!armed.length && !cands.length) emit('status', { text: 'Set a ball' }); }
          if (armed.length && score) watch(t);
          if (!cur) horizonStep(t);
        }
      } catch (e) { if (G.console) console.warn('live', e); }
      busyMs += performance.now() - w0;
      if (!opts.manual) next();
    }
    const next = () => { if (stopped) return; if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(onFrame); else requestAnimationFrame((n) => onFrame(n, null)); };
    emit('status', { text: 'Set a ball' });
    if (!opts.manual) next();

    return {
      // test hook (opts.manual): process the frame on screen now, at time t
      feed: (t) => onFrame(performance.now(), { mediaTime: t }),
      stop() { stopped = true; if (cur) finishPutt(); if (bm) { bm.close(); bm = null; } },
      _dbg: () => ({ frames: nFrames, msPerFrame: +(busyMs / Math.max(1, nFrames)).toFixed(1), fps: +fps.toFixed(1), armed: armed.map((b) => [Math.round(b.x), Math.round(b.y), +b.d.toFixed(1), +b.lastAt.toFixed(2)]), cands: cands.length, cur: cur && cur.path.length, hz, raw: raw.map((p) => ({ addr: [Math.round(p.addr.x), Math.round(p.addr.y), +p.addr.d.toFixed(1)], n: p.path.length, pts: p.path.filter((q, i) => i % 6 === 0).map((q) => [+q.t.toFixed(2), Math.round(q.x), Math.round(q.y), +q.d.toFixed(1)]) })) }),
      state: () => (cur ? 'rolling' : armed.length ? 'ready' : 'searching'),
      session() {
        if (raw.length) remeasure();
        const ms = X.stopDist(1.8288, M) / FT;
        return {
          live: true, putts: out.slice(), target: target ? { x: +target.x.toFixed(1), y: +target.y.toFixed(1), w: +target.w.toFixed(1), kind: target.kind } : null,
          targetGround: target && cal ? X.projector(cal)(target.x, target.y, cal.hc + D / 2) : null,
          matStimp: raw.length ? +ms.toFixed(1) : null, mat: { a0: +M.a0.toFixed(3), k: +M.k.toFixed(2) },
          camera: cal ? { fpx: Math.round(f), heightM: +(cal.hc + D / 2).toFixed(3), pitchDeg: +((-cal.th * 180) / Math.PI).toFixed(1), lensMM: opts.lensMM || 26, tiltFrom, fps: Math.round(fps) } : null,
          notes: [],
        };
      },
    };
  }

  H.live = { monitor };
})(typeof window !== 'undefined' ? window : globalThis);

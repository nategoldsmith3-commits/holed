/* Holed · track.js
   Finds every real putt in a clip filmed from behind the ball (phone propped low, looking at the cup)
   and measures it: launch speed, start line against the target, the mat's speed, where it finished,
   and the stroke's tempo.

   How it measures, in one breath:
     - a putt is a ball that sits still, then shrinks away from the camera; candidates come from a
       5 Hz scan of the whole clip, then each one is tracked frame by frame (30 Hz) on full-resolution pixels;
     - the ball is told apart from turf by colour (a ball is near-neutral, turf is strongly green) using a
       soft score, so blurred edges still count fractionally and the area-diameter is blur-invariant;
     - a golf ball is exactly 42.67 mm, so its size at each image row gives the camera's height and tilt
       (fit over every tracked frame of every putt); the lens focal length comes from the iPhone's own
       metadata when present (35 mm-equivalent), else a 26 mm default; a known putt length overrides both;
     - each frame is projected onto the mat, the roll is fitted with constant deceleration (which also
       gives the mat's Stimp), and the launch speed is the pure-roll equivalent from the address;
     - the putter click on the soundtrack pins impact, and the motion energy around the ball gives tempo
       (backswing start, the pause at the top, impact).

   API:
     Holed.track.analyse(src, { onProgress(frac, label), knownLengthFt, lensMM, signal }) -> Promise<Session>
       src: File | Blob | URL string (a URL is fetched whole so seeking works on any server)
     Session: { video, camera, target, matStimp, putts: [Putt], notes: [] }
     Putt: { i, tImpact, tBack, tTop, tRest, v0, startDeg, lengthFt, rollFt, roll10Ft, aheadFt, rightCm,
             atTarget: { offsetCm, speed, drops }, stoppedBy, tempo, quality, path: [{t,x,y,d}], addr, ground }
   startDeg: + = started left of the target line, - = right. rightCm: + = finished right.
*/
(function (G) {
  'use strict';
  const H = (G.Holed = G.Holed || {});
  const D = 0.04267, FT = 0.3048, CUP = 0.108;
  const A10 = (1.8288 * 1.8288) / (2 * 10 * FT);
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const median = (a) => { if (!a.length) return NaN; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  const stimpOf = (a) => (1.8288 * 1.8288) / (2 * a) / FT;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------------------------------------------------------------- loading */
  async function open(src) {
    const blob = typeof src === 'string' ? await (await fetch(src)).blob() : src;
    const buf = await blob.arrayBuffer();
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('The video took too long to open.')), 25000);
      v.onloadeddata = () => { clearTimeout(t); res(); };
      v.onerror = () => { clearTimeout(t); rej(new Error('This browser cannot decode that video. Try recording in "Most Compatible" format or open it in Safari or Chrome.')); };
    });
    return { v, url, buf, W: v.videoWidth, H: v.videoHeight, dur: v.duration };
  }
  // Draw the current frame through a GPU snapshot: drawing a <video> straight into a readable canvas costs
  // hundreds of ms per frame for HDR phone video; the snapshot costs a few ms. The live monitor draws the same way.
  async function draw(g, v, ...args) {
    let b = null; try { b = await createImageBitmap(v); } catch (e) { b = null; }
    if (b) { g.drawImage(b, ...args); b.close(); } else g.drawImage(v, ...args);
  }
  function seek(v, t) {
    return new Promise((res) => {
      let done = false;
      const fin = () => { if (done) return; done = true; v.removeEventListener('seeked', fin); res(); };
      v.addEventListener('seeked', fin);
      v.currentTime = clamp(t, 0, Math.max(0, v.duration - 0.02));
      setTimeout(fin, 3000);
    });
  }

  /* ---------------------------------------------------------------- metadata */
  // QuickTime 'keys' + 'ilst': com.apple.quicktime.camera.focal_length.35mm_equivalent
  function lensMM(buf) {
    const u8 = new Uint8Array(buf), dv = new DataView(buf), n = u8.length;
    const KEY = 'focal_length.35mm_equivalent';
    const kb = Array.from(KEY, (c) => c.charCodeAt(0));
    const scan = (from, to) => {
      outer: for (let i = from; i < to - kb.length; i++) {
        if (u8[i] !== kb[0]) continue;
        for (let j = 1; j < kb.length; j++) if (u8[i + j] !== kb[j]) continue outer;
        return i;
      }
      return -1;
    };
    const tail = Math.max(0, n - 6e6);
    let at = scan(tail, n); if (at < 0) at = scan(0, Math.min(n, 6e6)); if (at < 0) return null;
    // walk back to the 'keys' atom
    let k = at; while (k > at - 4000 && !(u8[k] === 0x6b && u8[k + 1] === 0x65 && u8[k + 2] === 0x79 && u8[k + 3] === 0x73)) k--;
    if (u8[k] !== 0x6b) return null;
    try {
      const count = dv.getUint32(k + 8); let p = k + 12; const keys = [];
      for (let i = 0; i < count && i < 64; i++) { const sz = dv.getUint32(p); if (sz < 8 || sz > 512) return null; keys.push(String.fromCharCode(...u8.subarray(p + 8, p + sz))); p += sz; }
      const idx = keys.findIndex((s) => s.endsWith(KEY)) + 1; if (!idx) return null;
      // 'ilst' follows within a few bytes
      let q = p; while (q < p + 64 && !(u8[q] === 0x69 && u8[q + 1] === 0x6c && u8[q + 2] === 0x73 && u8[q + 3] === 0x74)) q++;
      const end = q - 4 + dv.getUint32(q - 4); q += 4;
      while (q < end) {
        const sz = dv.getUint32(q), id = dv.getUint32(q + 4);
        if (id === idx) {
          const type = dv.getUint32(q + 16), vo = q + 24, len = sz - 24;
          if (type === 23) return dv.getFloat32(vo);
          if (type === 24) return dv.getFloat64(vo);
          if (type === 1) return parseFloat(String.fromCharCode(...u8.subarray(vo, vo + len)));
          let x = 0; for (let i = 0; i < len; i++) x = x * 256 + u8[vo + i]; return x;
        }
        if (sz < 8) break; q += sz;
      }
    } catch (e) { /* fall through */ }
    return null;
  }

  /* ---------------------------------------------------------------- audio */
  // Sharp broadband onsets: putter strikes. Returns [{t, rise}] sorted by time.
  async function audioClicks(buf) {
    try {
      const AC = G.OfflineAudioContext || G.webkitOfflineAudioContext; if (!AC) return [];
      const ab = await new AC(1, 48000, 48000).decodeAudioData(buf.slice(0));
      const sr = ab.sampleRate, x = ab.getChannelData(0), hop = Math.round(sr * 0.002), M = Math.floor(x.length / hop);
      const env = new Float32Array(M);
      for (let m = 0; m < M; m++) { let s = 0; for (let i = m * hop + 2; i < (m + 1) * hop; i++) { const d = x[i] - 2 * x[i - 1] + x[i - 2]; s += d * d; } env[m] = Math.sqrt(s / hop); }
      const med = median(Array.from(env.filter((_, i) => i % 7 === 0)));
      const out = [];
      for (let m = 75; m < M - 40; m++) {
        let base = 0; for (let k = m - 75; k < m - 5; k++) base += env[k]; base /= 70;
        const rise = 20 * Math.log10(env[m] / Math.max(base, med * 0.5, 1e-9));
        if (rise < 9) continue;
        let isMax = true; for (let k = m - 40; k <= m + 40; k++) if (env[k] > env[m]) { isMax = false; break; }
        if (isMax) out.push({ t: (m * hop) / sr, rise });
      }
      return out;
    } catch (e) { return []; }
  }

  /* ---------------------------------------------------------------- pixels */
  // Turf model from the lower half of a frame: its chroma and brightness.
  function turfModel(d, W, Hh) {
    const ch = [], mn = [];
    for (let y = Math.floor(Hh * 0.55); y < Hh; y += 3) for (let x = Math.floor(W * 0.2); x < W * 0.8; x += 3) {
      const i = (y * W + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
      if (g > r && g > b) { ch.push(Math.max(r, g, b) - Math.min(r, g, b)); mn.push(Math.min(r, g, b)); }
    }
    const c = ch.length > 50 ? median(ch) : 80, m = mn.length > 50 ? median(mn) : 130;
    return { chroma: c, minC: m, ok: ch.length > 50 && c > 30 };
  }
  // Soft "ball-ness": 1 for a white/grey ball pixel, 0 for turf, linear in between (blur-friendly).
  function makeScore(tm) {
    const c0 = Math.max(40, tm.chroma * 0.95), c1 = 24, gate = Math.min(150, tm.minC + 12);
    return (r, g, b) => {
      const mn = Math.min(r, g, b); if (r < gate || mn < gate - 25) return 0;
      const chroma = Math.max(r, g, b) - mn;
      return clamp((c0 - chroma) / (c0 - c1), 0, 1);
    };
  }
  // Blobs with soft area and weighted centroid. Coordinates returned in full-resolution pixels.
  function findBlobs(d, W, Hh, score, ox, oy, k, lim) {
    const n = W * Hh, sc = new Float32Array(n), mask = new Uint8Array(n), q = new Int32Array(n), out = [];
    for (let p = 0, i = 0; p < n; p++, i += 4) { const s = score(d[i], d[i + 1], d[i + 2]); sc[p] = s; mask[p] = s > 0.5 ? 1 : 0; }
    for (let p = 0; p < n; p++) {
      if (!mask[p]) continue;
      let h = 0, t = 0, cnt = 0, x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
      q[t++] = p; mask[p] = 0;
      while (h < t) {
        const u = q[h++], x = u % W, y = (u / W) | 0; cnt++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && mask[u - 1]) { mask[u - 1] = 0; q[t++] = u - 1; }
        if (x < W - 1 && mask[u + 1]) { mask[u + 1] = 0; q[t++] = u + 1; }
        if (y > 0 && mask[u - W]) { mask[u - W] = 0; q[t++] = u - W; }
        if (y < Hh - 1 && mask[u + W]) { mask[u + W] = 0; q[t++] = u + W; }
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (cnt < lim.minPix || bw > lim.maxSide || bh > lim.maxSide || cnt < 0.4 * bw * bh) continue;
      let A = 0, sx = 0, sy = 0;
      for (let y = Math.max(0, y0 - 2); y <= Math.min(Hh - 1, y1 + 2); y++) for (let x = Math.max(0, x0 - 2); x <= Math.min(W - 1, x1 + 2); x++) { const s = sc[y * W + x]; A += s; sx += s * x; sy += s * y; }
      const lx = sx / A, ly = sy / A, rr = Math.sqrt(A / Math.PI);
      // how much of the ring around it is turf: a ball on a mat is surrounded by green
      let ring = 0, rn = 0;
      if (lim.turfChroma) {
        const r0 = rr * 1.25 + 1, r1 = rr * 2.0 + 2;
        for (let a = 0; a < 24; a++) for (const rad of [r0, (r0 + r1) / 2, r1]) {
          const xx = Math.round(lx + Math.cos((a * Math.PI) / 12) * rad), yy = Math.round(ly + Math.sin((a * Math.PI) / 12) * rad);
          if (xx < 0 || yy < 0 || xx >= W || yy >= Hh) continue;
          const i = (yy * W + xx) * 4, r = d[i], g = d[i + 1], b = d[i + 2]; rn++;
          if (g > r && g > b && g - Math.min(r, b) > 0.45 * lim.turfChroma) ring++;
        }
      }
      out.push({ x: ox + (lx + 0.5) * k - 0.5, y: oy + (ly + 0.5) * k - 0.5, d: 2 * rr * k, bw: bw * k, bh: bh * k, turf: rn ? ring / rn : 1 });
    }
    return out;
  }
  // Remove blobs that sit in the same place for most of the frames (balls lying around, cups, shoes at rest).
  function staticFilter(frames, cell, frac) {
    const cnt = new Map(), key = (x, y) => Math.round(x / cell) + ',' + Math.round(y / cell);
    for (const f of frames) { const seen = new Set(); for (const b of f.b) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const k = (Math.round(b.x / cell) + dx) + ',' + (Math.round(b.y / cell) + dy); if (!seen.has(k)) { seen.add(k); cnt.set(k, (cnt.get(k) || 0) + 1); } } }
    const lim = frac * frames.length;
    return frames.map((f) => ({ t: f.t, b: f.b.filter((b) => (cnt.get(key(b.x, b.y)) || 0) <= lim) }));
  }
  // Constant-velocity nearest-neighbour linking. `away` = only accept steps that move up the image and
  // do not grow (a putt rolling away from a camera behind the ball).
  function link(frames, gate, maxGap, away) {
    const tracks = [];
    for (const f of frames) {
      const used = new Set();
      for (const tr of tracks) {
        if (tr.dead) continue;
        const L = tr.p[tr.p.length - 1];
        if (f.t - L.t > maxGap) { tr.dead = true; continue; }
        let vx = 0, vy = 0;
        if (tr.p.length >= 2) { const P = tr.p[tr.p.length - 2]; vx = (L.x - P.x) / (L.t - P.t); vy = (L.y - P.y) / (L.t - P.t); }
        const px = L.x + vx * (f.t - L.t), py = L.y + vy * (f.t - L.t);
        let bi = -1, bd = 1e9;
        f.b.forEach((b, i) => {
          if (used.has(i)) return;
          if (away && (b.y > L.y + 0.25 * L.d + 3 || b.d > L.d * 1.15 + 2)) return;
          const dd = Math.hypot(b.x - px, b.y - py); if (dd < bd && b.d < L.d * 1.6 + 6 && b.d > L.d * 0.55 - 4) { bd = dd; bi = i; }
        });
        if (bi >= 0 && bd < gate(L)) { used.add(bi); const b = f.b[bi]; tr.p.push({ t: f.t, x: b.x, y: b.y, d: b.d }); }
      }
      f.b.forEach((b, i) => { if (!used.has(i)) tracks.push({ p: [{ t: f.t, x: b.x, y: b.y, d: b.d }] }); });
    }
    return tracks;
  }

  /* ---------------------------------------------------------------- coarse scan */
  async function coarse(ctx, prog) {
    const { v, W, H: VH, dur } = ctx, k = 3, w = Math.round(W / k), h = Math.round(VH / k);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    const frames = [], dt = 0.2;
    for (let t = 0.15; t < dur - 0.1; t += dt) {
      if (ctx.signal && ctx.signal.aborted) throw new Error('Cancelled');
      await seek(v, t); await draw(g, v, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      if (!ctx.tm) { ctx.tm = turfModel(d, w, h); ctx.score = makeScore(ctx.tm); }
      frames.push({ t, b: findBlobs(d, w, h, ctx.score, 0, 0, k, { minPix: 3, maxSide: Math.round(90 / k), turfChroma: ctx.tm.chroma }).filter((b) => b.d >= 7 && b.d <= 85 && b.turf >= 0.5) });
      prog(t / dur);
    }
    const moving = staticFilter(frames, 8 * k, 0.3);
    const tracks = link(moving, (L) => Math.max(120, 5 * L.d), 0.45, true);
    let cands = [];
    for (const tr of tracks) {
      const p = tr.p; if (p.length < 3) continue;
      const a = p[0], z = p[p.length - 1];
      // a putt from a phone behind the ball: starts big in the lower half, rolls mostly away and shrinks
      if (a.d < 14 || z.d > a.d * 0.85 || a.y - z.y < 2.5 * a.d) continue;
      if (a.y < 0.5 * VH || a.x < 0.06 * W || a.x > 0.94 * W) continue;
      if (Math.abs(z.x - a.x) > 0.8 * (a.y - z.y)) continue;
      let shrink = 0; for (let i = 1; i < p.length; i++) if (p[i].d <= p[i - 1].d * 1.08 + 1) shrink++;
      if (shrink < 0.7 * (p.length - 1)) continue;
      cands.push({ t0: a.t, t1: z.t, p });
    }
    // join a chain that was broken by a short gap (the second piece starts where the first ended, smaller)
    cands.sort((a, b) => a.t0 - b.t0);
    const joined = [];
    for (const cnd of cands) {
      const m = joined.find((j) => { const L = j.p[j.p.length - 1], F = cnd.p[0]; return F.t > L.t && F.t - L.t < 0.65 && Math.hypot(F.x - L.x, F.y - L.y) < 3 * L.d + 40 && F.d <= L.d * 1.2 + 2 && F.y <= L.y + 0.3 * L.d; });
      if (m) { m.p = m.p.concat(cnd.p); m.t1 = cnd.t1; } else joined.push({ t0: cnd.t0, t1: cnd.t1, p: cnd.p.slice() });
    }
    // two chains of the same putt (overlapping in time and place): keep the longer
    cands = [];
    for (const c of joined.sort((a, b) => b.p.length - a.p.length)) {
      const dup = cands.some((o) => c.t0 < o.t1 && o.t0 < c.t1 && Math.hypot(c.p[0].x - o.p[0].x, c.p[0].y - o.p[0].y) < 4 * o.p[0].d);
      if (!dup) cands.push(c);
    }
    cands.sort((a, b) => a.t0 - b.t0);
    return { cands, frames: frames.length };
  }

  /* ---------------------------------------------------------------- fine pass */
  async function fine(ctx, cand, prog) {
    const { v, W, H: VH } = ctx;
    const xs = cand.p.map((q) => q.x), ys = cand.p.map((q) => q.y), d0 = Math.max(...cand.p.map((q) => q.d));
    const padX = Math.max(90, 3 * d0);
    const X0 = Math.max(0, Math.floor(Math.min(...xs) - padX)), X1 = Math.min(W, Math.ceil(Math.max(...xs) + padX));
    const Y0 = Math.max(0, Math.floor(Math.min(...ys) - 3 * d0 - 60)), Y1 = Math.min(VH, Math.ceil(Math.max(...ys) + 3 * d0));
    const w = X1 - X0, h = Y1 - Y0;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    const frames = [], dt = 1 / 30;
    let tEnd = cand.t1 + 2.0;
    const t0 = Math.max(0, cand.t0 - 1.6);
    for (let t = t0; t <= Math.min(tEnd, ctx.dur - 0.05); t += dt) {
      if (ctx.signal && ctx.signal.aborted) throw new Error('Cancelled');
      await seek(v, t); await draw(g, v, X0, Y0, w, h, 0, 0, w, h);
      frames.push({ t, b: findBlobs(g.getImageData(0, 0, w, h).data, w, h, ctx.score, X0, Y0, 1, { minPix: 12, maxSide: 90, turfChroma: ctx.tm.chroma }).filter((b) => b.turf >= 0.3) });
      prog((t - t0) / (tEnd - t0));
    }
    const moving = staticFilter(frames, 7, 0.55);
    const tracks = link(moving, (L) => 30 + 0.6 * L.d, 0.12);
    // the fine track that follows this candidate's coarse chain best
    const at = (p, t) => { for (let i = 1; i < p.length; i++) if (p[i].t >= t) { const a = p[i - 1], b = p[i], u = (t - a.t) / Math.max(1e-6, b.t - a.t); return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u }; } return null; };
    let best = null; const dbg = [];
    for (const tr of tracks) {
      const p = tr.p; if (p.length < 8) continue;
      const a = p[0], z = p[p.length - 1];
      let sum = 0, n = 0;
      for (const q of cand.p) { const r = at(p, q.t); if (r) { sum += Math.hypot(r.x - q.x, r.y - q.y) / Math.max(8, q.d); n++; } }
      dbg.push({ n: p.length, t0: +a.t.toFixed(2), t1: +z.t.toFixed(2), a: [Math.round(a.x), Math.round(a.y), Math.round(a.d)], z: [Math.round(z.x), Math.round(z.y), Math.round(z.d)], m: n ? +(sum / n).toFixed(2) : null });
      if (n < 2 || a.y - z.y < 2 * cand.p[0].d) continue;
      const score = sum / n - p.length / 400;
      if (sum / n < 2.5 && (!best || score < best.score)) best = { score, p };
    }
    ctx.lastFine = { dbg: dbg.sort((a, b) => b.n - a.n).slice(0, 8), frames: frames.length };
    if (!best) return { why: 'not followed' };
    const P = best.p, tMov = cand.t0 - 0.3;   // the coarse scan first saw it rolling at t0: impact is a little before
    // the address: the ball sitting still before it rolled, from the track itself or else from nearby blobs
    let near = P.filter((q) => q.t < tMov);
    if (near.length < 3) {
      const p0 = P.find((q) => q.t >= tMov) || P[0], p1 = P[Math.min(P.indexOf(p0) + 4, P.length - 1)];
      const ux = p0.x - p1.x, uy = p0.y - p1.y, ul = Math.hypot(ux, uy) || 1;
      const ex = p0.x + (ux / ul) * 1.5 * p0.d, ey = p0.y + (uy / ul) * 1.5 * p0.d;
      near = [];
      for (const f of frames) {
        if (f.t >= p0.t - 0.02 || f.t < p0.t - 1.6) continue;
        for (const b of f.b) if (Math.hypot(b.x - ex, b.y - ey) < 3 * p0.d && b.d > p0.d * 0.5 && b.d < p0.d * 2.2) near.push({ t: f.t, x: b.x, y: b.y, d: b.d });
      }
    }
    if (near.length < 3) return { why: 'no address', path: P };
    const mx = median(near.map((q) => q.x)), my = median(near.map((q) => q.y));
    const still = near.filter((q) => Math.hypot(q.x - mx, q.y - my) < 5);
    if (still.length < 2) return { why: 'no still address', path: P };
    // the putter or shaft often hides part of the ball at address: trust the most complete views
    const dMax = Math.max(...still.map((q) => q.d)), full = still.filter((q) => q.d >= 0.85 * dMax);
    const addr = { x: median(full.map((q) => q.x)), y: median(full.map((q) => q.y)), d: median(full.map((q) => q.d)) };
    // the roll starts at the first point clearly away from the address
    const k0 = P.findIndex((q) => q.t > Math.max(...still.map((s) => s.t)) && Math.hypot(q.x - addr.x, q.y - addr.y) > Math.max(5, 0.5 * addr.d));
    if (k0 < 0) return { why: 'never left', path: P };
    const path = P.slice(k0), tLeave = P[k0 - 1] ? P[k0 - 1].t : path[0].t - dt;
    const dA = median(path.slice(0, 3).map((q) => q.d)), dZ = median(path.slice(-3).map((q) => q.d));
    if (path.length < 8 || path[path.length - 1].t - path[0].t < 0.6) return { why: 'too short', path };
    if (dZ > 0.85 * dA || path[0].y - path[path.length - 1].y < 2.5 * dZ) return { why: 'not rolling away', path };
    return { path, addr, tLeave, roi: [X0, Y0, w, h] };
  }

  // Motion energy around the address at 60 Hz: the stroke's back, pause and through.
  async function energy(ctx, addr, tImp) {
    const { v, W, H: VH } = ctx, d = addr.d;
    const X0 = Math.max(0, Math.round(addr.x - 5 * d)), X1 = Math.min(W, Math.round(addr.x + 5 * d));
    const Y0 = Math.max(0, Math.round(addr.y - 4 * d)), Y1 = Math.min(VH, Math.round(addr.y + 5 * d));
    const k = 2, w = Math.max(8, Math.round((X1 - X0) / k)), h = Math.max(8, Math.round((Y1 - Y0) / k));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    let prev = null; const E = [];
    for (let t = tImp - 1.5; t <= tImp + 0.05; t += 1 / 60) {
      if (ctx.signal && ctx.signal.aborted) throw new Error('Cancelled');
      await seek(v, t); await draw(g, v, X0, Y0, X1 - X0, Y1 - Y0, 0, 0, w, h);
      const dd = g.getImageData(0, 0, w, h).data;
      if (prev) { let e = 0; for (let i = 0; i < dd.length; i += 4) if (Math.abs(dd[i] - prev[i]) + Math.abs(dd[i + 1] - prev[i + 1]) + Math.abs(dd[i + 2] - prev[i + 2]) > 40) e++; E.push({ t: t - tImp, e }); }
      prev = new Uint8ClampedArray(dd);
    }
    return E;
  }
  function tempoFrom(E) {
    if (!E || E.length < 40) return null;
    const sm = E.map((q, i) => ({ t: q.t, e: median(E.slice(Math.max(0, i - 1), i + 2).map((r) => r.e)) }));
    const win = (a, b) => sm.filter((q) => q.t >= a && q.t <= b);
    const downWin = win(-0.5, -0.07); if (!downWin.length) return null;
    const top = downWin.reduce((m, q) => (q.e < m.e ? q : m), downWin[0]);
    const backWin = win(top.t - 0.75, top.t - 0.05); if (!backWin.length) return null;
    const peak = backWin.reduce((m, q) => (q.e > m.e ? q : m), backWin[0]);
    const impE = Math.max(...win(-0.06, 0.05).map((q) => q.e), 0);
    if (peak.e < 30 || top.e > 0.55 * Math.min(peak.e, impE || peak.e)) return null;
    let start = null;
    for (let i = sm.indexOf(peak); i > 0; i--) if (sm[i].e < 0.12 * peak.e && sm[i - 1].e < 0.12 * peak.e) { start = sm[i + 1] || sm[i]; break; }
    if (!start) return null;
    const back = top.t - start.t, down = -top.t;
    if (back < 0.2 || back > 1.4 || down < 0.08 || down > 0.6) return null;
    return { backMs: Math.round(back * 1000), downMs: Math.round(down * 1000), ratio: +(back / down).toFixed(1), tBack: start.t, tTop: top.t };
  }

  /* ---------------------------------------------------------------- calibration */
  // Fit camera tilt (theta, + = pitched down) and height of the ball-centre plane from ball sizes.
  function calibrate(samples, f, cx, cy) {
    let best = null;
    for (let th = -0.5; th <= 0.5; th += 0.001) {
      const c = Math.cos(th), s = Math.sin(th); let sum = 0, n = 0, ok = true; const terms = [];
      for (const p of samples) {
        const u = (p.x - cx) / f, v = (p.y - cy) / f, Yd = v * c + s; if (Yd <= 0.02) { ok = false; break; }
        const nn = Math.sqrt(1 + u * u + v * v);
        const tt = Math.log(f * D * Math.sqrt(nn) * Yd) - Math.log(p.d); terms.push(tt); sum += tt; n++;
      }
      if (!ok || !n) continue;
      const lnh = sum / n; let rr = 0; for (const tt of terms) rr += (tt - lnh) ** 2;
      const rms = Math.sqrt(rr / n);
      if (!best || rms < best.rms) best = { th, hc: Math.exp(lnh), rms };
    }
    return best;
  }
  // Height only, for a tilt that is already known (from the horizon).
  function heightFor(samples, f, cx, cy, th) {
    const c = Math.cos(th), s = Math.sin(th), terms = [];
    for (const p of samples) { const u = (p.x - cx) / f, v = (p.y - cy) / f, Yd = v * c + s; if (Yd <= 0.02) continue; const nn = Math.sqrt(1 + u * u + v * v); terms.push(Math.log(f * D * Math.sqrt(nn) * Yd) - Math.log(p.d)); }
    if (terms.length < 5) return null;
    const m = terms.reduce((a, b) => a + b, 0) / terms.length;
    return { th, hc: Math.exp(m), rms: Math.sqrt(terms.reduce((a, b) => a + (b - m) ** 2, 0) / terms.length) };
  }

  /* ---------------------------------------------------------------- horizon */
  // Straight edges that run away from the camera (mat edges, skirting, wall boards, floor joints) meet at a
  // vanishing point on the horizon. Its row fixes the camera tilt far better than ball sizes can.
  function segments(gray, W, Hh) {
    const N = W * Hh, mag = new Float32Array(N), ang = new Float32Array(N);
    for (let y = 1; y < Hh - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const gx = gray[i - W + 1] + 2 * gray[i + 1] + gray[i + W + 1] - gray[i - W - 1] - 2 * gray[i - 1] - gray[i + W - 1];
      const gy = gray[i + W - 1] + 2 * gray[i + W] + gray[i + W + 1] - gray[i - W - 1] - 2 * gray[i - W] - gray[i - W + 1];
      mag[i] = Math.hypot(gx, gy) / 4; ang[i] = Math.atan2(gx, -gy); // line direction, perpendicular to the gradient
    }
    const order = []; for (let i = 0; i < N; i++) if (mag[i] > 6) order.push(i);
    order.sort((a, b) => mag[b] - mag[a]);
    const used = new Uint8Array(N), out = [], tol = Math.PI / 8;
    const dAng = (a, b) => { let d = Math.abs(a - b) % Math.PI; return Math.min(d, Math.PI - d); };
    for (const seed of order) {
      if (used[seed]) continue;
      let ra = ang[seed], sc = Math.cos(2 * ra), ss = Math.sin(2 * ra);
      const reg = [seed]; used[seed] = 1;
      for (let k = 0; k < reg.length && reg.length < 4000; k++) {
        const i = reg[k], x = i % W, y = (i / W) | 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy; if (xx < 1 || yy < 1 || xx >= W - 1 || yy >= Hh - 1) continue;
          const j = yy * W + xx; if (used[j] || mag[j] <= 6 || dAng(ang[j], ra) > tol) continue;
          used[j] = 1; reg.push(j); sc += Math.cos(2 * ang[j]); ss += Math.sin(2 * ang[j]); ra = Math.atan2(ss, sc) / 2;
        }
      }
      if (reg.length < 20) continue;
      let mx = 0, my = 0, wsum = 0; for (const i of reg) { const w = mag[i]; mx += w * (i % W); my += w * ((i / W) | 0); wsum += w; } mx /= wsum; my /= wsum;
      let sxx = 0, syy = 0, sxy = 0; for (const i of reg) { const w = mag[i], dx = (i % W) - mx, dy = ((i / W) | 0) - my; sxx += w * dx * dx; syy += w * dy * dy; sxy += w * dx * dy; }
      const th = 0.5 * Math.atan2(2 * sxy, sxx - syy), ux = Math.cos(th), uy = Math.sin(th);
      let lo = 1e9, hi = -1e9, wid = 0; for (const i of reg) { const dx = (i % W) - mx, dy = ((i / W) | 0) - my, t = dx * ux + dy * uy; lo = Math.min(lo, t); hi = Math.max(hi, t); wid = Math.max(wid, Math.abs(-dx * uy + dy * ux)); }
      const len = hi - lo; if (len < 24 || wid > 2.5 + len * 0.02) continue;
      out.push({ x: mx, y: my, ux, uy, len });
    }
    return out;
  }
  async function horizon(ctx, times) {
    const { v, W, H: VH } = ctx, k = 2, w = Math.round(W / k), h = Math.round(VH / k);
    const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d', { willReadFrequently: true });
    const stack = [];
    for (const t of times) { await seek(v, t); await draw(g, v, 0, 0, w, h); const d = g.getImageData(0, 0, w, h).data, gr = new Float32Array(w * h); for (let i = 0; i < w * h; i++) gr[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; stack.push(gr); }
    // median of the frames: the golfer and moving balls fade, the room stays
    const gray = new Float32Array(w * h), tmp = new Float32Array(stack.length);
    for (let i = 0; i < w * h; i++) { for (let j = 0; j < stack.length; j++) tmp[j] = stack[j][i]; tmp.sort(); gray[i] = tmp[tmp.length >> 1]; }
    return vpFromGray(gray, w, h, k);
  }
  // vanishing point of the receding straight edges in a (median) gray image at 1/k scale; result in full-res pixels
  function vpFromGray(gray, w, h, k) {
    const segs = segments(gray, w, h).filter((s) => { const a = Math.abs(Math.atan2(s.uy, s.ux)) % Math.PI, fromH = Math.min(a, Math.PI - a); return fromH > (3 * Math.PI) / 180 && fromH < (65 * Math.PI) / 180; });
    if (segs.length < 6) return null;
    const inl = (s, px, py) => { const dx = px - s.x, dy = py - s.y, dl = Math.hypot(dx, dy); if (dl < 1) return false; return Math.abs(dx * s.uy - dy * s.ux) / dl < Math.sin((1.5 * Math.PI) / 180); };
    let best = null; const total = segs.reduce((a, s) => a + s.len, 0);
    const byLen = segs.slice().sort((a, b) => b.len - a.len).slice(0, 80);
    for (let a = 0; a < byLen.length; a++) for (let b = a + 1; b < byLen.length; b++) {
      const s1 = byLen[a], s2 = byLen[b], den = s1.ux * s2.uy - s1.uy * s2.ux; if (Math.abs(den) < 0.05) continue;
      const t = ((s2.x - s1.x) * s2.uy - (s2.y - s1.y) * s2.ux) / den, px = s1.x + t * s1.ux, py = s1.y + t * s1.uy;
      if (px < -0.5 * w || px > 1.5 * w || py < 0.15 * h || py > 0.85 * h) continue;
      let sc = 0, n = 0; for (const s of segs) if (inl(s, px, py)) { sc += s.len; n++; }
      if (!best || sc > best.sc) best = { px, py, sc, n };
    }
    if (!best || best.n < 5) return null;
    // least-squares refinement over the inliers (length-weighted point-to-line)
    let A11 = 0, A12 = 0, A22 = 0, B1 = 0, B2 = 0, px = best.px, py = best.py, n = 0;
    for (let it = 0; it < 3; it++) {
      A11 = A12 = A22 = B1 = B2 = 0; n = 0;
      for (const s of segs) { if (!inl(s, px, py)) continue; const nx = -s.uy, ny = s.ux, cc = nx * s.x + ny * s.y, wt = s.len; A11 += wt * nx * nx; A12 += wt * nx * ny; A22 += wt * ny * ny; B1 += wt * nx * cc; B2 += wt * ny * cc; n++; }
      const det = A11 * A22 - A12 * A12; if (Math.abs(det) < 1e-9) break; px = (B1 * A22 - B2 * A12) / det; py = (A11 * B2 - A12 * B1) / det;
    }
    // spread of the inliers' crossing heights is the uncertainty
    const ys = []; for (const s of segs) { if (!inl(s, px, py) || Math.abs(s.ux) < 1e-3) continue; ys.push(s.y + ((px - s.x) / s.ux) * s.uy); }
    ys.sort((a, b) => a - b); const iq = ys.length >= 4 ? (ys[Math.floor(ys.length * 0.75)] - ys[Math.floor(ys.length * 0.25)]) / 1.35 : 99;
    return { x: px * k, y: py * k, n, support: best.sc / total, sigma: (iq * k) / Math.sqrt(Math.max(1, ys.length)) };
  }

  function projector(cal) {
    const { f, cx, cy, th, hc } = cal, c = Math.cos(th), s = Math.sin(th);
    return (x, y, h) => { const u = (x - cx) / f, v = (y - cy) / f, Yd = v * c + s, Zf = -v * s + c, lam = (h == null ? hc : h) / Yd; return [lam * u, lam * Zf]; };
  }
  function quadFit(W, t1) {
    let S0 = 0, S1 = 0, S2 = 0, S3 = 0, S4 = 0, Y0 = 0, Y1 = 0, Y2 = 0;
    for (const q of W) { const tau = q.t - t1, t2 = tau * tau; S0++; S1 += tau; S2 += t2; S3 += t2 * tau; S4 += t2 * t2; Y0 += q.s; Y1 += q.s * tau; Y2 += q.s * t2; }
    const M = [[S0, S1, S2], [S1, S2, S3], [S2, S3, S4]], Y = [Y0, Y1, Y2];
    const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const dM = det(M); if (Math.abs(dM) < 1e-12) return null;
    const sol = [0, 1, 2].map((j) => det(M.map((r, i) => r.map((x, jj) => (jj === j ? Y[i] : x)))) / dM);
    let rr = 0; for (const q of W) { const tau = q.t - t1; rr += (q.s - (sol[0] + sol[1] * tau + sol[2] * tau * tau)) ** 2; }
    return { s1: sol[0], v1: sol[1], a: -2 * sol[2], rms: Math.sqrt(rr / W.length) };
  }

  /* ---------------------------------------------------------------- target */
  // A cup or target disc seen from low down is a flat white ellipse about 2.5 ball-widths wide.
  async function findTarget(ctx, putts, cal) {
    const { v, W, H: VH } = ctx, G2 = projector(cal);
    const t = Math.max(0.1, putts[0].tImpact - 1.0);
    await seek(v, t);
    const c = document.createElement('canvas'); c.width = W; c.height = VH; const g = c.getContext('2d', { willReadFrequently: true });
    const yTop = Math.max(0, Math.round(Math.min(...putts.map((p) => Math.min(...p.path.map((q) => q.y)))) - 120));
    const yBot = Math.min(VH, Math.round(Math.max(...putts.map((p) => p.addr.y)) - 20));
    if (yBot - yTop < 20) return null;
    await draw(g, v, 0, yTop, W, yBot - yTop, 0, 0, W, yBot - yTop);
    return pickTarget(targetBlobs(g.getImageData(0, 0, W, yBot - yTop).data, W, yBot - yTop, yTop, ctx.score), putts, cal);
  }
  function targetBlobs(img, W, hh, yTop, score) {
    const yBot = yTop + hh;
    // a white target disc on a mat, or a real cup on a green: a hole reads as a dark, flat ellipse in the turf
    const blobs = findBlobs(img, W, yBot - yTop, score, 0, yTop, 1, { minPix: 25, maxSide: 260 }).map((b) => Object.assign(b, { kind: 'disc' }));
    const lums = []; for (let i = 0; i < img.length; i += 4 * 7) { const r = img[i], gg = img[i + 1], b = img[i + 2]; if (gg > r && gg > b) lums.push(0.299 * r + 0.587 * gg + 0.114 * b); }
    if (lums.length > 50) {
      const tl = median(lums);
      const dark = (r, gg, b) => clamp((0.62 * tl - (0.299 * r + 0.587 * gg + 0.114 * b)) / (0.22 * tl), 0, 1);
      for (const b of findBlobs(img, W, yBot - yTop, dark, 0, yTop, 1, { minPix: 25, maxSide: 260 })) blobs.push(Object.assign(b, { kind: 'cup' }));
    }
    return blobs;
  }
  function pickTarget(blobs, putts, cal) {
    const G2 = projector(cal);
    const expD = (x, y) => { const p = G2(x, y), R = Math.hypot(p[0], p[1], cal.hc); return (cal.f * D) / R; };
    const cands = [];
    for (const b of blobs) {
      if (((b.y - cal.cy) / cal.f) * Math.cos(cal.th) + Math.sin(cal.th) <= 0.02) continue; // above the horizon: not on the ground
      const e = expD(b.x, b.y), ratio = b.bw / e;
      if (ratio < 1.6 || ratio > 4.5 || b.bh > 0.75 * b.bw) continue;
      // putts aimed at it: mean lateral miss of each putt's start line extended to this point
      const P = G2(b.x, b.y, cal.hc + D / 2); let miss = 0;
      for (const p of putts) { const a = p.ground[0], z = p.ground[Math.min(p.ground.length - 1, 12)]; const ang = Math.atan2(z[0] - a[0], z[1] - a[1]); const dx = P[0] - a[0], dz = P[1] - a[1]; miss += Math.abs(dx * Math.cos(ang) - dz * Math.sin(ang)); }
      cands.push({ x: b.x, y: b.y, w: b.bw, ratio, kind: b.kind, miss: miss / putts.length });
    }
    cands.sort((a, b) => a.miss - b.miss);
    return cands.length && cands[0].miss < 0.6 ? cands[0] : null;
  }

  // one putt as the app sees it (offline analysis and the live monitor)
  function puttOut(p, m, P, matStimp, i) {
    const aEq = (1.8288 * 1.8288) / (2 * matStimp * FT);
    return {
      i: i + 1, tImpact: p.tImpact, heard: p.heard, tBack: p.tempo ? p.tImpact + p.tempo.tBack : null, tTop: p.tempo ? p.tImpact + p.tempo.tTop : null, tRest: p.tImpact + m.tRest,
      v0: m.v0, v0Sim: H.physics && H.physics.rollSpeed ? H.physics.rollSpeed({ stimp: matStimp }, m.roll) : Math.sqrt(2 * aEq * m.roll), startDeg: m.startDeg != null ? m.startDeg : null, lengthFt: m.length != null ? m.length / FT : null,
      rollFt: m.roll / FT, roll10Ft: (m.roll / FT) * (10 / matStimp),
      aheadFt: m.ahead != null ? m.ahead / FT : null, restAheadFt: m.restAhead != null ? m.restAhead / FT : null, rightCm: m.right != null ? m.right * 100 : null,
      atTarget: m.atTarget || null, stoppedBy: m.stoppedBy,
      tempo: p.tempo ? { backMs: p.tempo.backMs, downMs: p.tempo.downMs, ratio: p.tempo.ratio } : null,
      quality: { tracked: p.path.length, fitMm: isFinite(m.fitRms) ? +(m.fitRms * 1000).toFixed(1) : null, heard: p.heard },
      addr: p.addr, addrGround: P.A0, path: p.path.slice(0, P.sm.length).map((q) => ({ t: +q.t.toFixed(4), x: +q.x.toFixed(1), y: +q.y.toFixed(1), d: +q.d.toFixed(1) })), ground: m.ground,
    };
  }

  /* ---------------------------------------------------------------- per putt */
  // Rolling model: deceleration a(v) = a0 + k·v. Synthetic turf slows a quick ball harder than a slow one,
  // so a single constant deceleration under-reads how far a slow putt creeps on.
  const stopDist = (v, M) => (M.k < 1e-4 ? (v * v) / (2 * M.a0) : v / M.k - (M.a0 / (M.k * M.k)) * Math.log(1 + (M.k * v) / M.a0));
  const speedFor = (S, M) => { let lo = 0, hi = 20; for (let i = 0; i < 50; i++) { const m = (lo + hi) / 2; if (stopDist(m, M) < S) lo = m; else hi = m; } return (lo + hi) / 2; };
  const speedAfter = (v, x, M) => { const S = stopDist(v, M) - x; return S <= 0 ? 0 : speedFor(S, M); };
  const basis = (tau, k) => (k < 1e-4 ? [tau, -0.5 * tau * tau] : [(1 - Math.exp(-k * tau)) / k, -tau]);
  function solveLin(A, b) {
    const n = b.length, M = A.map((r, i) => r.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null; [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j]; }
    }
    return M.map((r, i) => r[n] / r[i]);
  }
  // One model for the mat, fitted to every putt at once: each putt has its own start (s1, B); the mat's C (and k) is shared.
  function fitMat(preps) {
    const use = preps.filter((p) => p.W.length >= 10);
    if (!use.length) return null;
    let best = null;
    for (let k = 0; k <= 1.6001; k += 0.02) {
      const n = 2 * use.length + 1, A = Array.from({ length: n }, () => new Array(n).fill(0)), b = new Array(n).fill(0); let N = 0;
      use.forEach((p, i) => { for (const q of p.W) { const tau = q.t - p.t1, [f1, f2] = basis(tau, k), row = new Array(n).fill(0); row[2 * i] = 1; row[2 * i + 1] = f1; row[n - 1] = f2; for (let r = 0; r < n; r++) { if (!row[r]) continue; b[r] += row[r] * q.s; for (let c = 0; c < n; c++) A[r][c] += row[r] * row[c]; } N++; } });
      const x = solveLin(A, b); if (!x) continue;
      const C = x[n - 1], a0 = k < 1e-4 ? C : C * k; if (!(a0 > 0.05 && a0 < 1.5)) continue;
      let rr = 0; use.forEach((p, i) => { for (const q of p.W) { const [f1, f2] = basis(q.t - p.t1, k); rr += (q.s - (x[2 * i] + x[2 * i + 1] * f1 + C * f2)) ** 2; } });
      const rms = Math.sqrt(rr / N);
      if (!best || rms < best.rms) best = { a0, k, rms };
    }
    return best;
  }
  // Ground track of one putt, cleaned: smoothed, cut where it jumps to another ball, with its free-rolling window.
  function prep(p, cal) {
    const G2 = projector(cal);
    const A0 = G2(p.addr.x, p.addr.y);
    let raw = p.path.map((q) => ({ t: q.t - p.tImpact, d: q.d, g: G2(q.x, q.y) }));
    // cut at a jump back toward the camera or to a bigger (nearer) ball: that is another ball, not this one
    const mid = raw[Math.min(raw.length - 1, Math.floor(raw.length / 2))].g, ul = Math.hypot(mid[0] - A0[0], mid[1] - A0[1]) || 1, ux = (mid[0] - A0[0]) / ul, uz = (mid[1] - A0[1]) / ul;
    let far = -1e9;
    for (let i = 0; i < raw.length; i++) {
      const a = (raw[i].g[0] - A0[0]) * ux + (raw[i].g[1] - A0[1]) * uz;
      const dPrev = i >= 3 ? median(raw.slice(Math.max(0, i - 6), i).map((q) => q.d)) : null;
      if (a < far - 0.08 || (dPrev && raw[i].d > dPrev * 1.4 + 2)) { raw = raw.slice(0, i); break; }
      far = Math.max(far, a);
    }
    const sm = raw.map((q, i) => { const w = raw.slice(Math.max(0, i - 2), i + 3); return { t: q.t, X: w.reduce((s, r) => s + r.g[0], 0) / w.length, Z: w.reduce((s, r) => s + r.g[1], 0) / w.length }; });
    const off = Math.hypot(sm[0].X - A0[0], sm[0].Z - A0[1]);
    let acc = 0; sm[0].s = 0;
    for (let i = 1; i < sm.length; i++) { acc += Math.hypot(sm[i].X - sm[i - 1].X, sm[i].Z - sm[i - 1].Z); sm[i].s = acc; }
    // how did it finish: came to rest, was stopped by something (sharp turn or sudden stop), or left the view
    let iRest = sm.length - 1, stoppedBy = 'lost';
    const spd = (i) => (i < 3 ? null : (sm[i].s - sm[i - 3].s) / (sm[i].t - sm[i - 3].t));
    for (let i = 3; i < sm.length; i++) { const v = spd(i); if (v != null && v < 0.04 && sm[i].t > 0.4) { iRest = i; stoppedBy = 'rest'; break; } }
    let iEdge = -1;
    for (let i = 8; i < iRest; i++) {
      const a = sm[i - 8], b = sm[i - 4], c2 = sm[i];
      const h1 = Math.atan2(b.X - a.X, b.Z - a.Z), h2 = Math.atan2(c2.X - b.X, c2.Z - b.Z);
      const turn = Math.abs(((h2 - h1 + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      const v1 = spd(i - 4), v2 = spd(i);
      if ((turn > 0.45 && v1 > 0.15) || (v1 > 0.35 && v2 < 0.4 * v1)) { iEdge = i - 4; break; }
    }
    if (iEdge > 0) { stoppedBy = 'edge'; iRest = iEdge; }
    const tEnd = sm[iRest].t - (stoppedBy === 'edge' ? 0.1 : stoppedBy === 'lost' ? 0.03 : 0);
    const W = sm.filter((q) => q.t >= 0.25 && q.t <= tEnd);
    // start line: the first ~45 cm of roll
    const E = sm.filter((q) => q.s <= 0.45); let mz = 0, mx = 0; E.forEach((q) => { mz += q.Z; mx += q.X; }); mz /= E.length; mx /= E.length;
    let sxz = 0, szz = 0; E.forEach((q) => { sxz += (q.X - mx) * (q.Z - mz); szz += (q.Z - mz) ** 2; });
    return { A0, sm, off, iRest, stoppedBy, W, t1: W.length ? W[0].t : 0, heading: Math.atan(szz > 1e-9 ? sxz / szz : 0) };
  }
  function measure(P, M, cal, target) {
    const G2 = projector(cal), { A0, sm, off, iRest, W, t1, heading } = P;
    // this putt's speed with the mat's model: fit start offset and speed only
    let v1, s1;
    const C = M.k < 1e-4 ? M.a0 : M.a0 / M.k;
    if (W.length >= 4) {
      let S11 = 0, S12 = 0, S22 = 0, B1 = 0, B2 = 0;
      for (const q of W) { const [f1, f2] = basis(q.t - t1, M.k), y = q.s - C * f2; S11++; S12 += f1; S22 += f1 * f1; B1 += y; B2 += f1 * y; }
      const det = S11 * S22 - S12 * S12; s1 = (B1 * S22 - B2 * S12) / det; const B = (S11 * B2 - S12 * B1) / det; v1 = M.k < 1e-4 ? B : B - C;
    } else { const a = sm[1], b = sm[Math.min(sm.length - 1, 4)]; v1 = (b.s - a.s) / Math.max(1e-3, b.t - a.t); s1 = a.s; }
    const v0 = speedFor(stopDist(Math.max(0, v1), M) + s1 + off, M);
    const roll = stopDist(v0, M); // free roll from address on this mat
    let fr = 0; for (const q of W) { const [f1, f2] = basis(q.t - t1, M.k); fr += (q.s - (s1 + (M.k < 1e-4 ? v1 : v1 + C) * f1 + C * f2)) ** 2; }
    const res = { v0, roll, fitRms: W.length ? Math.sqrt(fr / W.length) : NaN, stoppedBy: P.stoppedBy, tRest: sm[iRest].t, ground: sm.map((q) => [q.X, q.Z]), heading, travelled: sm[iRest].s + off };
    if (target) {
      const T = G2(target.x, target.y, cal.hc + D / 2), o = sm[0];
      const toT = Math.atan2(T[0] - o.X, T[1] - o.Z);
      res.startDeg = ((toT - heading) * 180) / Math.PI;
      const L = Math.hypot(T[0] - A0[0], T[1] - A0[1]); res.length = L;
      const ux = (T[0] - A0[0]) / L, uz = (T[1] - A0[1]) / L;
      const R = sm[iRest], rx = R.X - A0[0], rz = R.Z - A0[1];
      res.restAhead = rx * ux + rz * uz - L; res.right = rx * uz - rz * ux;
      // where it would have finished with nothing in the way: actual rest if it stopped on its own, else the model
      res.ahead = P.stoppedBy === 'rest' ? res.restAhead : roll - L;
      let ci = 0, cd = 1e9; sm.forEach((q, i) => { if (i > iRest) return; const dd = Math.hypot(q.X - T[0], q.Z - T[1]); if (dd < cd) { cd = dd; ci = i; } });
      const q = sm[ci], lat = (q.X - T[0]) * uz - (q.Z - T[1]) * ux;
      const vT = speedAfter(v0, L, M);
      const reach = res.ahead > -0.02;
      const capture = 1.31 * Math.sqrt(Math.max(0, 1 - (Math.abs(lat) / (CUP / 2)) ** 2));
      res.atTarget = { offsetCm: lat * 100, speed: vT, drops: reach && Math.abs(lat) < CUP / 2 - 0.004 && vT <= capture };
    }
    return res;
  }

  /* ---------------------------------------------------------------- main */
  async function analyse(src, opts = {}) {
    const prog = (f, label) => { if (opts.onProgress) opts.onProgress(clamp(f, 0, 1), label); };
    prog(0, 'Opening the video');
    const ctx = await open(src); ctx.signal = opts.signal;
    const notes = [];
    try {
      const lens = opts.lensMM || lensMM(ctx.buf);
      const longSide = Math.max(ctx.W, ctx.H);
      const fBase = ((lens || 26) / 34.62) * longSide * 1.055; // 4:3 sensor width, ~5 % stabilisation crop
      if (!lens) notes.push('No lens data in this video: assumed a standard 26 mm phone camera.');
      const clicksP = audioClicks(ctx.buf);
      prog(0.02, 'Looking for putts');
      const { cands } = await coarse(ctx, (f) => prog(0.02 + 0.36 * f, 'Looking for putts'));
      if (!ctx.tm.ok) notes.push('The mat colour is unusual; ball detection may be less reliable.');
      if (!cands.length) return finish({ putts: [] }, 'No putts found. Prop the phone low behind the ball, looking at the cup, with the whole roll in view.');
      const clicks = await clicksP;
      const raw = [];
      for (let i = 0; i < cands.length; i++) {
        const base = 0.38 + (0.5 * i) / cands.length, span = 0.5 / cands.length;
        const fr = await fine(ctx, cands[i], (f) => prog(base + span * 0.7 * f, 'Measuring putt ' + (i + 1) + ' of ' + cands.length));
        if (!fr || !fr.addr) { ctx.rejected = (ctx.rejected || []).concat([{ t: cands[i].t0, why: fr && fr.why }]); continue; }
        // impact: the putter click closest to when the ball left address
        const near = clicks.filter((c) => c.t > fr.tLeave - 0.12 && c.t < fr.path[0].t + 0.03);
        const tImpact = near.length ? near.reduce((m, c) => (Math.abs(c.t - fr.tLeave) < Math.abs(m.t - fr.tLeave) ? c : m)).t : fr.tLeave + 1 / 60;
        const E = await energy(ctx, fr.addr, tImpact);
        prog(base + span, 'Measuring putt ' + (i + 1) + ' of ' + cands.length);
        raw.push({ tImpact, heard: near.length > 0, addr: fr.addr, path: fr.path.filter((q) => q.t >= tImpact - 0.01), tempo: tempoFrom(E) });
      }
      if (!raw.length) return finish({ putts: [] }, 'Putts were seen but none could be measured from address.');
      // calibration from every clean ball sample
      prog(0.9, 'Calibrating from the ball');
      const cleanOf = (p) => { const pts = p.path, out = []; for (let i = 1; i < pts.length; i++) { const med = median(pts.slice(Math.max(0, i - 5), i + 6).map((q) => q.d)); if (Math.abs(pts[i].d / med - 1) < 0.1) out.push(pts[i]); } return out; };
      const cx = ctx.W / 2, cy = ctx.H / 2;
      let f = fBase, samples = [].concat(...raw.map(cleanOf)), fit0 = calibrate(samples, f, cx, cy);
      if (!fit0) return finish({ putts: [] }, 'Could not work out where the camera is from these putts.');
      // a "putt" whose ball sizes disagree with the rest is not a putt (a raked ball, a reflection): drop it
      if (raw.length >= 3) {
        const rmsOf = (p) => { const c = Math.cos(fit0.th), s = Math.sin(fit0.th); const r = cleanOf(p).map((q) => { const u = (q.x - cx) / f, v = (q.y - cy) / f, Yd = v * c + s, nn = Math.sqrt(1 + u * u + v * v); return Yd > 0.02 ? Math.log(f * D * Math.sqrt(nn) * Yd / fit0.hc) - Math.log(q.d) : 1; }); return Math.sqrt(r.reduce((a, b) => a + b * b, 0) / Math.max(1, r.length)); };
        const rs = raw.map(rmsOf), lim = Math.max(0.14, 2 * median(rs));
        const keep = raw.filter((_, i) => rs[i] <= lim);
        if (keep.length < raw.length && keep.length >= 2) { raw.length = 0; raw.push(...keep); samples = [].concat(...raw.map(cleanOf)); fit0 = calibrate(samples, f, cx, cy); }
      }
      // tilt from the room's vanishing lines when they agree with the ball sizes; else from the ball sizes alone
      prog(0.92, 'Finding the horizon');
      const hz = await horizon(ctx, [0.08, 0.25, 0.42, 0.58, 0.75, 0.92].map((q) => q * ctx.dur)).catch(() => null);
      const thOf = (ff) => Math.atan((cy - hz.y) / ff);
      let useHz = false;
      if (hz && hz.n >= 6 && hz.support >= 0.2 && hz.sigma < 6) {
        const fh = heightFor(samples, f, cx, cy, thOf(f));
        if (fh && Math.abs(fh.th - fit0.th) < (3 * Math.PI) / 180 && fh.rms < fit0.rms * 1.5 + 0.02) { fit0 = fh; useHz = true; }
      }
      // no room lines to go on: the phone's own tilt sensor (in-app camera) beats ball sizes
      let useTilt = false;
      if (!useHz && opts.tiltDeg != null && isFinite(opts.tiltDeg)) {
        const ft = heightFor(samples, f, cx, cy, (-opts.tiltDeg * Math.PI) / 180);
        if (ft) { fit0 = ft; useTilt = true; }
      }
      const calFor = (ff) => (useHz ? heightFor(samples, ff, cx, cy, thOf(ff)) : useTilt ? heightFor(samples, ff, cx, cy, (-opts.tiltDeg * Math.PI) / 180) : calibrate(samples, ff, cx, cy));
      let cal = { f, cx, cy, th: fit0.th, hc: fit0.hc, rms: fit0.rms };
      const DEFAULT_MAT = { a0: 0.45, k: 0 };
      let preps = raw.map((p) => prep(p, cal)), M = fitMat(preps) || DEFAULT_MAT;
      let ms = preps.map((P) => measure(P, M, cal, null));
      let target = await findTarget(ctx, raw.map((p, i) => ({ ...p, ground: ms[i].ground })), cal);
      if (!target) notes.push('No cup or target disc found ahead of the ball: start line and pace are shown without a target.');
      // a known putt length (start to target) fixes the scale exactly
      if (opts.knownLengthFt && target) {
        const L = median(preps.map((P) => { const T = projector(cal)(target.x, target.y, cal.hc + D / 2); return Math.hypot(T[0] - P.A0[0], T[1] - P.A0[1]); }));
        f = fBase * ((opts.knownLengthFt * FT) / L); const fit1 = calFor(f); cal = { f, cx, cy, th: fit1.th, hc: fit1.hc, rms: fit1.rms };
        preps = raw.map((p) => prep(p, cal)); M = fitMat(preps) || DEFAULT_MAT;
        notes.push('Scale set from your putt length.');
      }
      ms = preps.map((P) => measure(P, M, cal, target));
      const matStimp = stopDist(1.8288, M) / FT;
      const putts = raw.map((p, i) => puttOut(p, ms[i], preps[i], matStimp, i));
      const lensMMv = lens || 26;
      return finish({
        camera: { fpx: Math.round(cal.f), heightM: +(cal.hc + D / 2).toFixed(3), pitchDeg: +((-cal.th * 180) / Math.PI).toFixed(1), lensMM: lensMMv, sizeRmsPct: +(cal.rms * 100).toFixed(1), scaleKnown: !!(opts.knownLengthFt && target), tiltFrom: useHz ? 'horizon' : useTilt ? 'phone sensor' : 'ball sizes', horizonY: hz ? +hz.y.toFixed(1) : null },
        target: target ? { x: +target.x.toFixed(1), y: +target.y.toFixed(1), w: +target.w.toFixed(1), kind: target.kind } : null,
        matStimp: +matStimp.toFixed(1), mat: { a0: +M.a0.toFixed(3), k: +M.k.toFixed(2), fitMm: +(M.rms * 1000 || 0).toFixed(1) },
        targetGround: target ? projector(cal)(target.x, target.y, cal.hc + D / 2) : null, putts,
      });
    } finally { /* keep the object URL for playback; caller may revoke via session.video.url */ }

    function finish(s, why) {
      prog(1, 'Done');
      if (why) notes.push(why);
      return Object.assign({ video: { url: ctx.url, width: ctx.W, height: ctx.H, duration: ctx.dur, el: ctx.v }, camera: null, target: null, matStimp: null, putts: [] }, s, { notes, debug: { rejected: ctx.rejected || [] } });
    }
  }

  H.track = { analyse, _: { open, coarse, fine, energy, lensMM, audioClicks, calibrate, heightFor, horizon, segments, projector, tempoFrom, makeScore, turfModel, prep, fitMat, measure, stopDist, speedFor, findTarget, findBlobs, vpFromGray, targetBlobs, pickTarget, puttOut, D, FT, CUP } };
})(typeof window !== 'undefined' ? window : globalThis);

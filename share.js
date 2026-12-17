/* Holed · share.js
   The share layer: a 9:16 clip of the real putt with a glowing tracer and stat graphics, plus a 4:5 still card.
   Everything draws on a canvas in a fixed 1080x1920 logical space, so the live preview, the recorded clip
   and the cards are the same picture.

     H.share.outcome(session, i)                      -> { headline, sub, tone }
     H.share.preview(canvas, session, i, { video })   -> { stop() }
     await H.share.renderClip(session, i, { video, onProgress }) -> { blob, mime, audio, note }
     await H.share.renderCard(session, i | 'all', { video })     -> PNG Blob (1080x1350)
     await H.share.share(blob, filename, text)
*/
(function () {
  'use strict';
  var H = (window.Holed = window.Holed || {});

  var W = 1080, HT = 1920, CW = 1080, CH = 1350;
  var MPH = 2.237;
  var HOLD = 3.8;            // seconds the end panel sits on the freeze frame
  var SLOW = 0.4, SLOW_HALF = 0.35, SLOW_RAMP = 0.14;
  var DISP = 'Fraunces, "Iowan Old Style", Palatino, Georgia, serif';
  var TEXT = 'Figtree, ui-sans-serif, -apple-system, "Segoe UI", system-ui, sans-serif';
  var SAFE_TOP = 170, SAFE_BOT = 1570;      // 8% / 18% of 1920, rounded to a hair more

  var TONES = {
    holed: { tail: '#ffa526', head: '#fff1c2', glow: '#ffb73a' },
    other: { tail: '#4fd06a', head: '#ffffff', glow: '#6ff08e' }
  };
  var PALETTE = ['#ffcf5a', '#5ee6cf', '#ff7f5c', '#a9b8ff', '#f2f2ea'];

  /* ---------- small helpers ---------- */
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function ease(t) { t = clamp(t, 0, 1); return 1 - Math.pow(1 - t, 3); }
  function smooth(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
  function hex(c) { return [parseInt(c.substr(1, 2), 16), parseInt(c.substr(3, 2), 16), parseInt(c.substr(5, 2), 16)]; }
  function mix(a, b, t) {
    var x = hex(a), y = hex(b);
    return 'rgb(' + Math.round(lerp(x[0], y[0], t)) + ',' + Math.round(lerp(x[1], y[1], t)) + ',' + Math.round(lerp(x[2], y[2], t)) + ')';
  }
  function rgba(c, a) { var x = hex(c); return 'rgba(' + x[0] + ',' + x[1] + ',' + x[2] + ',' + a + ')'; }
  function rr(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r); ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h); ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r); ctx.arcTo(x, y, x + r, y, r); ctx.closePath();
  }
  function fnt(weight, px, disp, italic) { return (italic ? 'italic ' : '') + weight + ' ' + px + 'px ' + (disp ? DISP : TEXT); }

  // i is the putt's index in session.putts (0-based), as everywhere else in the app
  function getPutt(s, i) { return s.putts[i] || s.putts[0]; }
  function puttCount(s) { return s.putts.length; }

  function loadFonts() {
    if (!document.fonts || !document.fonts.load) return Promise.resolve();
    return Promise.all([
      document.fonts.load('italic 600 80px Fraunces'),
      document.fonts.load('italic 500 80px Fraunces'),
      document.fonts.load('500 30px Figtree'),
      document.fonts.load('700 30px Figtree'),
      document.fonts.load('800 30px Figtree')
    ]).catch(function () { });
  }

  /* ---------- text drawing ---------- */
  // measure a list of runs {t, f, c, tab, sp}; tabular runs put every digit in a fixed cell.
  function runW(ctx, r) {
    ctx.font = r.f;
    if (r.sp) { var w = 0; for (var i = 0; i < r.t.length; i++) w += ctx.measureText(r.t[i]).width + r.sp; return w - r.sp; }
    if (!r.tab) return ctx.measureText(r.t).width;
    var cell = ctx.measureText('0').width, w2 = 0;
    for (var j = 0; j < r.t.length; j++) { var ch = r.t[j]; w2 += /[0-9]/.test(ch) ? cell : ctx.measureText(ch).width; }
    return w2;
  }
  function drawRuns(ctx, runs, x, y, align, alpha) {
    var total = 0, i;
    for (i = 0; i < runs.length; i++) total += runW(ctx, runs[i]) + (runs[i].gap || 0);
    if (align === 'center') x -= total / 2; else if (align === 'right') x -= total;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    for (i = 0; i < runs.length; i++) {
      var r = runs[i];
      ctx.font = r.f; ctx.fillStyle = r.c;
      if (alpha != null) ctx.globalAlpha *= alpha;
      if (r.sp || r.tab) {
        var cell = ctx.measureText('0').width, cx = x;
        for (var k = 0; k < r.t.length; k++) {
          var ch = r.t[k], w = r.sp ? ctx.measureText(ch).width : (/[0-9]/.test(ch) ? cell : ctx.measureText(ch).width);
          if (!r.sp && /[0-9]/.test(ch)) ctx.fillText(ch, cx + (cell - ctx.measureText(ch).width) / 2, y);
          else ctx.fillText(ch, cx, y);
          cx += w + (r.sp || 0);
        }
        x += runW(ctx, r);
      } else { ctx.fillText(r.t, x, y); x += ctx.measureText(r.t).width; }
      if (alpha != null) ctx.globalAlpha /= alpha;
      x += r.gap || 0;
    }
  }
  function label(ctx, text, x, y, size, color, align) {
    drawRuns(ctx, [{ t: text.toUpperCase(), f: fnt(700, size), c: color, sp: size * 0.16 }], x, y, align || 'left');
  }
  function shadowOn(ctx, blur, a) { ctx.shadowColor = 'rgba(0,0,0,' + (a == null ? 0.38 : a) + ')'; ctx.shadowBlur = blur; ctx.shadowOffsetY = blur * 0.2; }
  function shadowOff(ctx) { ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0; }
  function wrap(ctx, text, font, maxW) {
    ctx.font = font; var words = text.split(' '), lines = [], cur = '';
    for (var i = 0; i < words.length; i++) {
      var t = cur ? cur + ' ' + words[i] : words[i];
      if (ctx.measureText(t).width > maxW && cur) { lines.push(cur); cur = words[i]; } else cur = t;
    }
    if (cur) lines.push(cur);
    return lines;
  }
  function fitPx(ctx, text, weight, disp, italic, maxW, start, min) {
    var px = start;
    while (px > min) { ctx.font = fnt(weight, px, disp, italic); if (ctx.measureText(text).width <= maxW) break; px -= 4; }
    return px;
  }

  /* ---------- outcome copy ---------- */
  function f1(n) { return (Math.round(n * 10) / 10).toFixed(1); }
  function paceInfo(ahead) {
    if (ahead < -0.5) return { word: 'light', sub: 'pace ' + f1(-ahead) + ' ft light' };
    if (ahead < 0.8) return { word: 'just dying at the cup', sub: 'pace dies at the cup' };
    if (ahead <= 2.5) return { word: 'ideal', sub: 'pace perfect for a ' + f1(ahead) + ' ft lag-past' };
    if (ahead <= 4.2) return { word: 'a touch firm', sub: 'pace a touch firm' };
    return { word: 'too firm', sub: 'pace too firm' };
  }
  function startText(deg) {
    var a = Math.abs(deg);
    if (a < 0.05) return 'on the line';
    return f1(a) + '° ' + (deg > 0 ? 'left' : 'right');
  }
  function outcome(s, i) {
    var p = getPutt(s, i), at = p.atTarget || {}, off = at.offsetCm || 0, ah = p.aheadFt || 0;
    var side = off > 0 ? 'right' : 'left', head, tone;
    var goodPace = ah >= -0.3 && ah <= 4.5 && (at.speed == null || at.speed < 1.4);
    if (at.drops) { head = 'Holed it'; tone = 'holed'; }
    else if (Math.abs(off) <= 6 && goodPace) { head = 'Lipped ' + side; tone = 'near'; }
    else if (ah < -0.3 && !(at.speed > 0)) { head = f1(-ah) + ' ft short'; tone = Math.abs(ah) < 1.5 ? 'near' : 'miss'; }
    else if (Math.abs(off) > 6) { head = 'Missed ' + side + ' · ' + Math.round(Math.abs(off)) + ' cm'; tone = Math.abs(off) < 15 ? 'near' : 'miss'; }
    else if (ah >= 0) { head = f1(ah) + ' ft past'; tone = ah < 3 ? 'near' : 'miss'; }
    else { head = f1(-ah) + ' ft short'; tone = Math.abs(ah) < 1.5 ? 'near' : 'miss'; }
    var st = Math.abs(p.startDeg) < 0.05 ? 'Start line on target' : 'Start line ' + startText(p.startDeg);
    return { headline: head, sub: st + ' · ' + paceInfo(ah).sub, tone: tone };
  }
  function metrics(s, p) {
    var o = null;
    return {
      mph: p.v0 * MPH, ms: p.v0,
      deg: p.startDeg, dir: p.startDeg > 0 ? 'L' : 'R',
      ratio: p.tempo ? p.tempo.ratio : 0, back: p.tempo ? p.tempo.backMs : 0, down: p.tempo ? p.tempo.downMs : 0,
      ahead: p.aheadFt || 0, roll10: p.roll10Ft, stimp: s.matStimp, o: o
    };
  }
  function startVal(m) { var a = Math.abs(m.deg); return f1(a) + '°' + (a < 0.05 ? '' : ' ' + m.dir); }
  function tempoVal(m) { return m.ratio ? m.ratio.toFixed(1) + ' : 1' : '–'; }
  function paceVal(m) { return (m.ahead >= 0 ? '+' : '−') + f1(Math.abs(m.ahead)) + ' ft'; }

  /* ---------- tracer ---------- */
  function prepTracer(s, p) {
    var pts = [{ t: p.tImpact, x: p.addr.x, y: p.addr.y, d: p.addr.d }];
    var pa = p.path.filter(function (q) { return q.t > p.tImpact; });
    if (pa.length >= 2) {
      var a = pa[0], b = pa[1];
      var sp = Math.hypot(b.x - a.x, b.y - a.y) / Math.max(1e-3, b.t - a.t);
      var dist = Math.hypot(a.x - p.addr.x, a.y - p.addr.y);
      // the ball sits until it leaves; estimate when from the first speeds so the head never leads the ball
      pts[0].t = clamp(a.t - dist / (sp * 1.25), p.tImpact, a.t - 0.004);
    }
    pa.forEach(function (q) { pts.push({ t: q.t, x: q.x, y: q.y, d: q.d }); });
    // a gentle [1 2 1] smoothing, twice, keeping the start fixed
    for (var pass = 0; pass < 2; pass++) {
      var c = pts.map(function (q) { return { t: q.t, x: q.x, y: q.y, d: q.d }; });
      for (var i = 1; i < pts.length - 1; i++) {
        c[i].x = (pts[i - 1].x + 2 * pts[i].x + pts[i + 1].x) / 4;
        c[i].y = (pts[i - 1].y + 2 * pts[i].y + pts[i + 1].y) / 4;
        c[i].d = (pts[i - 1].d + 2 * pts[i].d + pts[i + 1].d) / 4;
      }
      pts = c;
    }
    var k = W / s.video.width;
    var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    pts.forEach(function (q) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x); y1 = Math.max(y1, q.y); });
    var pad = 120;
    return { pts: pts, k: k, bbox: { x: Math.floor(x0 - pad), y: Math.floor(y0 - pad), w: Math.ceil(x1 - x0 + 2 * pad), h: Math.ceil(y1 - y0 + 2 * pad) } };
  }
  function visiblePts(tr, tv) {
    var pts = tr.pts, out = [], head = null, i;
    if (tv <= pts[0].t) return { v: out, head: null };
    for (i = 0; i < pts.length; i++) {
      if (pts[i].t <= tv) out.push(pts[i]);
      else {
        var a = pts[i - 1], b = pts[i], f = (tv - a.t) / (b.t - a.t);
        head = { t: tv, x: lerp(a.x, b.x, f), y: lerp(a.y, b.y, f), d: lerp(a.d, b.d, f) };
        out.push(head); break;
      }
    }
    if (!head) head = out[out.length - 1];
    return { v: out, head: head };
  }
  var layer = null;
  function coreW(d) { return clamp(d * 0.24, 3.2, 12); }
  // opacity: 0..1 overall; cols {tail, head, glow}; px coordinates are source-image px (k scales to logical)
  function drawTracer(ctx, tr, tv, cols, opacity, dot) {
    var vp = visiblePts(tr, tv), v = vp.v;
    if (v.length < 2) return;
    var k = tr.k, bb = tr.bbox, n = v.length, i;
    if (!layer) layer = document.createElement('canvas');
    var lw = Math.max(2, Math.ceil(bb.w * k)), lh = Math.max(2, Math.ceil(bb.h * k));
    if (layer.width !== lw || layer.height !== lh) { layer.width = lw; layer.height = lh; }
    var lc = layer.getContext('2d');
    var passes = [[9, 0.1], [5.6, 0.16], [3.2, 0.26]];
    ctx.save();
    ctx.globalAlpha = (opacity == null ? 1 : opacity);
    for (var pi = 0; pi < passes.length; pi++) {
      lc.setTransform(1, 0, 0, 1, 0, 0); lc.clearRect(0, 0, lw, lh);
      lc.setTransform(k, 0, 0, k, -bb.x * k, -bb.y * k);
      lc.lineCap = 'round'; lc.lineJoin = 'round'; lc.strokeStyle = cols.glow;
      for (i = 1; i < n; i++) {
        var fr = i / (n - 1);
        lc.lineWidth = coreW((v[i].d + v[i - 1].d) / 2) * passes[pi][0] * (0.35 + 0.65 * fr);
        lc.beginPath(); lc.moveTo(v[i - 1].x, v[i - 1].y); lc.lineTo(v[i].x, v[i].y); lc.stroke();
      }
      ctx.save(); ctx.globalAlpha *= passes[pi][1] * 1.0;
      ctx.drawImage(layer, bb.x * k, bb.y * k);
      ctx.restore();
    }
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (i = 1; i < n; i++) {
      var f = i / (n - 1);
      ctx.strokeStyle = mix(cols.tail, cols.head, Math.pow(f, 1.4));
      ctx.lineWidth = coreW((v[i].d + v[i - 1].d) / 2) * (0.4 + 0.6 * Math.pow(f, 0.8)) * k;
      ctx.beginPath(); ctx.moveTo(v[i - 1].x * k, v[i - 1].y * k); ctx.lineTo(v[i].x * k, v[i].y * k); ctx.stroke();
    }
    if (dot !== false && vp.head) {
      var h = vp.head, r = Math.max(4.5, h.d * 0.26) * k, hx = h.x * k, hy = h.y * k;
      var g = ctx.createRadialGradient(hx, hy, 0, hx, hy, r * 5);
      g.addColorStop(0, rgba(cols.glow, 0.55)); g.addColorStop(1, rgba(cols.glow, 0));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(hx, hy, r * 5, 0, 7); ctx.fill();
      ctx.fillStyle = cols.head; ctx.beginPath(); ctx.arc(hx, hy, r, 0, 7); ctx.fill();
    }
    ctx.restore();
  }

  /* ---------- target + aim line ---------- */
  function targetRatio(s) {
    var g = s.targetGround, h = (s.camera && s.camera.heightM) || 0.7;
    if (!g) return 0.16;
    return clamp(h / Math.hypot(h, g[1]), 0.12, 0.3) * 1.15;
  }
  function drawAim(ctx, st, tv) {
    var p = st.p, k = st.tr.k, t = tv - p.tImpact;
    if (t < 0) return;
    var T = st.s.target, a = p.addr;
    var op = ease(t / 0.25) * (1 - smooth((t - 1.0) / 0.7)) * 0.6;
    if (op > 0.01) {
      ctx.save();
      ctx.globalAlpha = op; ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 3.2; ctx.lineCap = 'round';
      ctx.setLineDash([2, 17]); ctx.lineDashOffset = -tv * 40;
      var ex = lerp(a.x, T.x, ease(t / 0.35));
      var ey = lerp(a.y, T.y, ease(t / 0.35));
      ctx.beginPath(); ctx.moveTo(a.x * k, a.y * k); ctx.lineTo(ex * k, ey * k); ctx.stroke();
      ctx.restore();
    }
    // ring pulses on the target
    var ratio = targetRatio(st.s), col = st.tone === 'holed' ? '#ffc247' : '#ffffff';
    var pulses = [p.tImpact + 0.1, st.tHit];
    for (var i = 0; i < pulses.length; i++) {
      var u = (tv - pulses[i]) / 1.1;
      if (u < 0 || u > 1) continue;
      var rx = (T.w * 0.5 + T.w * 1.5 * ease(u)) * k;
      ctx.save();
      ctx.globalAlpha = (1 - u) * (i ? 0.85 : 0.7) * Math.min(1, u * 8);
      ctx.strokeStyle = col; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.ellipse(T.x * k, T.y * k, rx, rx * ratio, 0, 0, 7); ctx.stroke();
      ctx.restore();
    }
  }

  /* ---------- clip overlay ---------- */
  function chip(ctx, x, y, w, h, a, lab, runs, sub, accent) {
    if (a <= 0.001) return;
    ctx.save();
    ctx.globalAlpha = a; ctx.translate(-(1 - a) * 46, 0);
    shadowOn(ctx, 28, 0.3);
    var g = ctx.createLinearGradient(x, y, x + w, y + h);
    g.addColorStop(0, 'rgba(10,20,15,0.66)'); g.addColorStop(1, 'rgba(10,20,15,0.46)');
    ctx.fillStyle = g; rr(ctx, x, y, w, h, 28); ctx.fill();
    shadowOff(ctx);
    ctx.strokeStyle = 'rgba(255,255,255,0.13)'; ctx.lineWidth = 2; rr(ctx, x, y, w, h, 28); ctx.stroke();
    ctx.fillStyle = accent; rr(ctx, x + 22, y + 30, 6, h - 60, 3); ctx.fill();
    label(ctx, lab, x + 52, y + 52, 24, 'rgba(255,255,255,0.72)');
    drawRuns(ctx, runs, x + 52, y + 136, 'left');
    drawRuns(ctx, [{ t: sub, f: fnt(600, 30), c: 'rgba(255,255,255,0.66)', tab: true }], x + 52, y + 176, 'left');
    ctx.restore();
  }
  // A signature, not a headline: on a missed putt a big "Holed" reads like the result.
  function wordmark(ctx, x, y, size, color, align) {
    const sz = Math.min(size, 64) * 0.8;
    drawRuns(ctx, [{ t: 'Measured with  ', f: fnt(600, Math.round(sz * 0.42)), c: 'rgba(255,255,255,0.7)' }, { t: 'Holed', f: fnt(600, Math.round(sz), true, true), c: color }], x, y, align || 'left');
  }

  function drawClip(ctx, st, tv, endT) {
    var p = st.p, m = st.m, accent = st.tone === 'holed' ? '#ffc247' : '#6ff08e';
    var cols = st.cols;
    var inHold = endT != null;
    var fadeOut = inHold ? 1 - ease(endT / 0.35) : 1;
    // gentle grade + vignette so type holds on any floor
    var vg = ctx.createRadialGradient(W / 2, HT * 0.55, HT * 0.3, W / 2, HT * 0.55, HT * 0.78);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.32)');
    ctx.fillStyle = vg; ctx.fillRect(0, 0, W, HT);
    drawAim(ctx, st, tv);
    drawTracer(ctx, st.tr, tv, cols, 1, true);
    // live chips
    var tc1 = p.tImpact + 0.04, tc2 = p.tImpact + 0.24;
    var a1 = ease((tv - tc1) / 0.55) * fadeOut, a2 = ease((tv - tc2) / 0.55) * fadeOut;
    var c1 = ease((tv - tc1 - 0.1) / 0.7);
    var mph = (m.mph * c1).toFixed(1), ms = (m.ms * c1).toFixed(2);
    chip(ctx, 64, 250, 450, 204, a1, 'Ball speed',
      [{ t: mph, f: fnt(800, 92), c: '#fff', tab: true }, { t: ' mph', f: fnt(700, 40), c: 'rgba(255,255,255,0.82)' }],
      ms + ' m/s', accent);
    var c2 = ease((tv - tc2 - 0.1) / 0.7);
    var sdeg = Math.abs(m.deg) * c2;
    chip(ctx, 64, 480, 450, 204, a2, 'Start line',
      [{ t: f1(sdeg) + '°', f: fnt(800, 92), c: '#fff', tab: true }, { t: Math.abs(m.deg) < 0.05 ? '' : ' ' + m.dir, f: fnt(800, 92), c: accent }],
      Math.abs(m.deg) < 0.05 ? 'on the target line' : (m.deg > 0 ? 'left' : 'right') + ' of the target', accent);
    // corner mark
    if (!inHold || fadeOut > 0) {
      ctx.save(); ctx.globalAlpha = 0.9 * fadeOut; shadowOn(ctx, 10, 0.5);
      wordmark(ctx, 64, SAFE_BOT - 6, 56, '#ffffff'); ctx.restore();
    }
    if (inHold) drawEndPanel(ctx, st, endT, accent);
  }

  function stage(endT, t0, dur) { return ease((endT - t0) / (dur || 0.7)); }
  function drawEndPanel(ctx, st, e, accent) {
    var m = st.m, o = st.out, p = st.p;
    var sc = ease(e / 0.5);
    ctx.fillStyle = 'rgba(7,14,10,' + (0.58 * sc) + ')'; ctx.fillRect(0, 0, W, HT);
    // keep the tracer and target ring bright above the scrim
    var tr = ease(e / 0.6) * 0.95;
    drawTracer(ctx, st.tr, 1e9, st.cols, tr, true);
    var T = st.s.target, k = st.tr.k, rt = targetRatio(st.s);
    ctx.save(); ctx.globalAlpha = tr * 0.8; ctx.strokeStyle = st.tone === 'holed' ? '#ffc247' : '#ffffff'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.ellipse(T.x * k, T.y * k, T.w * 0.9 * k, T.w * 0.9 * rt * k, 0, 0, 7); ctx.stroke(); ctx.restore();
    var X = 90, a, dy;
    function S(t0) { a = stage(e, t0); dy = (1 - a) * 28; ctx.save(); ctx.globalAlpha = a; ctx.translate(0, dy); }
    // eyebrow
    S(0.1);
    ctx.fillStyle = accent; ctx.fillRect(X, 312, 44, 4);
    label(ctx, 'Putt ' + p.i + ' of ' + puttCount(st.s), X + 64, 322, 26, 'rgba(255,255,255,0.78)');
    ctx.restore();
    // headline
    var parts = o.headline.split(' · '), main = parts[0], det = parts[1];
    S(0.2); shadowOn(ctx, 24, 0.35);
    var px = fitPx(ctx, main, 600, true, true, 900, 168, 80);
    drawRuns(ctx, [{ t: main, f: fnt(600, px, true, true), c: st.tone === 'holed' ? '#ffd579' : '#fff' }], X, 520, 'left');
    if (det) drawRuns(ctx, [{ t: det, f: fnt(500, 100, true, true), c: '#f0d49a' }], X, 636, 'left');
    shadowOff(ctx); ctx.restore();
    // coaching line
    var subY = det ? 724 : 640;
    S(0.45);
    var lines = wrap(ctx, o.sub, fnt(600, 40), 900);
    for (var li = 0; li < lines.length; li++) drawRuns(ctx, [{ t: lines[li], f: fnt(600, 40), c: 'rgba(255,255,255,0.9)' }], X, subY + li * 54, 'left');
    ctx.restore();
    var dividerY = 868;
    S(0.6); ctx.fillStyle = 'rgba(255,255,255,0.28)'; ctx.fillRect(X, dividerY, 900, 2); ctx.restore();
    // stats
    S(0.7);
    label(ctx, 'Tempo', X, 940, 26, 'rgba(255,255,255,0.66)');
    drawRuns(ctx, [{ t: tempoVal(m), f: fnt(800, 100), c: '#fff', tab: true }], X, 1046, 'left');
    drawRuns(ctx, [{ t: m.back + ' / ' + m.down + ' ms', f: fnt(600, 34), c: 'rgba(255,255,255,0.68)', tab: true }], X, 1098, 'left');
    ctx.restore();
    S(0.85);
    label(ctx, 'Pace', 590, 940, 26, 'rgba(255,255,255,0.66)');
    drawRuns(ctx, [{ t: paceVal(m), f: fnt(800, 100), c: '#fff', tab: true }], 590, 1046, 'left');
    drawRuns(ctx, [{ t: (m.ahead >= 0 ? 'past the cup' : 'short of the cup') + ' · ' + paceInfo(m.ahead).word, f: fnt(600, 34), c: 'rgba(255,255,255,0.68)' }], 590, 1098, 'left');
    ctx.restore();
    // inset + roll line + wordmark
    S(1.0);
    insetTop(ctx, st, 740, 1190, 250, 330, accent, ease((e - 1.0) / 1.2));
    var rx = 90;
    label(ctx, 'Roll-out', rx, 1228, 24, 'rgba(255,255,255,0.66)');
    drawRuns(ctx, [{ t: 'Rolls ', f: fnt(500, 54, true, true), c: 'rgba(255,255,255,0.9)' }, { t: f1(m.roll10), f: fnt(800, 64), c: '#fff', tab: true }, { t: ' ft', f: fnt(700, 40), c: 'rgba(255,255,255,0.82)' }], rx, 1300, 'left');
    drawRuns(ctx, [{ t: 'on a Stimp-10 green', f: fnt(500, 40, true, true), c: 'rgba(255,255,255,0.75)' }], rx, 1356, 'left');
    ctx.restore();
    S(1.25); shadowOn(ctx, 14, 0.4); wordmark(ctx, rx, 1500, 110, '#ffffff'); shadowOff(ctx); ctx.restore();
  }

  // small top-down view of the last stretch of the ground path against the cup
  function insetTop(ctx, st, x, y, w, h, accent, prog) {
    var s = st.s, p = st.p;
    if (!p.ground || !s.targetGround) return;
    var tg = s.targetGround, zA = tg[1] - 1.5, zB = tg[1] + 0.5, sc = h / (zB - zA);
    function X(gx) { return x + w / 2 + (gx - tg[0]) * sc; }
    function Z(gz) { return y + h - (gz - zA) * sc; }
    ctx.save();
    rr(ctx, x, y, w, h, 26); ctx.fillStyle = 'rgba(10,20,15,0.5)'; ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.15)'; ctx.lineWidth = 2; ctx.stroke();
    rr(ctx, x, y, w, h, 26); ctx.clip();
    ctx.strokeStyle = 'rgba(255,255,255,0.13)'; ctx.lineWidth = 1.5;
    [0.25, 0.5, 0.75].forEach(function (r) { ctx.beginPath(); ctx.arc(X(tg[0]), Z(tg[1]), r * sc, 0, 7); ctx.stroke(); });
    ctx.setLineDash([3, 9]); ctx.strokeStyle = 'rgba(255,255,255,0.4)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(X(tg[0]), Z(tg[1]) + 0); ctx.lineTo(X(tg[0]), y + h); ctx.stroke(); ctx.setLineDash([]);
    // path
    var g = p.ground, n = Math.max(2, Math.floor(g.length * prog)), i, cols = st.cols;
    var all = [{ x: p.addrGround ? p.addrGround[0] : g[0][0], z: p.addrGround ? p.addrGround[1] : g[0][1] }].concat(g.map(function (q) { return { x: q[0], z: q[1] }; }));
    n = Math.max(2, Math.floor(all.length * prog));
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = rgba(cols.glow, 0.25); ctx.lineWidth = 16;
    ctx.beginPath(); for (i = 0; i < n; i++) ctx[i ? 'lineTo' : 'moveTo'](X(all[i].x), Z(all[i].z)); ctx.stroke();
    ctx.strokeStyle = cols.head; ctx.lineWidth = 5;
    ctx.beginPath(); for (i = 0; i < n; i++) ctx[i ? 'lineTo' : 'moveTo'](X(all[i].x), Z(all[i].z)); ctx.stroke();
    // cup
    var cr = Math.max(9, 0.054 * sc);
    ctx.fillStyle = '#0b130e'; ctx.strokeStyle = st.tone === 'holed' ? '#ffc247' : '#ffffff'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(X(tg[0]), Z(tg[1]), cr, 0, 7); ctx.fill(); ctx.stroke();
    var e = all[n - 1];
    ctx.fillStyle = cols.head; ctx.beginPath(); ctx.arc(X(e.x), Z(e.z), 7, 0, 7); ctx.fill();
    ctx.restore();
    label(ctx, 'At the cup', x + 22, y + 40, 18, 'rgba(255,255,255,0.6)');
  }

  function prepState(s, i) {
    var p = getPutt(s, i), out = outcome(s, i);
    var tr = prepTracer(s, p);
    var tone = out.tone === 'holed' ? 'holed' : 'other';
    var t0 = Math.max(0, p.tBack - 1.0);
    var tEnd = Math.min(p.tRest + 1.2, t0 + 12);
    var dur = (s.video && s.video.duration) || 1e9;
    tEnd = Math.min(tEnd, dur - 0.05);
    var last = tr.pts[tr.pts.length - 1];
    return {
      s: s, p: p, out: out, tone: out.tone === 'holed' ? 'holed' : 'other', cols: TONES[tone], tr: tr, m: metrics(s, p),
      t0: t0, tEnd: tEnd, tHit: last.t
    };
  }

  /* ---------- video helpers ---------- */
  function seek(video, t) {
    return new Promise(function (res) {
      var done = false;
      function fin() { if (done) return; done = true; video.removeEventListener('seeked', fin); setTimeout(res, 30); }
      video.addEventListener('seeked', fin);
      video.currentTime = t;
      setTimeout(fin, 4000);
    });
  }
  function rateFor(st, tv) {
    var d = Math.abs(tv - st.p.tImpact);
    if (d <= SLOW_HALF) return SLOW;
    if (d >= SLOW_HALF + SLOW_RAMP) return 1;
    return lerp(SLOW, 1, smooth((d - SLOW_HALF) / SLOW_RAMP));
  }

  // the player drives video + canvas for both the preview and the recording
  function createPlayer(o) {
    var canvas = o.canvas, video = o.video, st = o.st, loop = !!o.loop;
    var ctx = canvas.getContext('2d');
    var state = 'init', holdStart = 0, stopped = false, lastFrame = 0, iv = 0, cbId = 0, cbUsed = false, notes = [];
    var resolveDone, done = new Promise(function (r) { resolveDone = r; });
    function setScale() { var sc = canvas.width / W; ctx.setTransform(sc, 0, 0, sc, 0, 0); }
    function render(tv) {
      setScale();
      ctx.clearRect(0, 0, W, HT);
      ctx.drawImage(video, 0, 0, W, HT);
      var e = state === 'hold' ? (performance.now() - holdStart) / 1000 : null;
      drawClip(ctx, st, state === 'hold' ? st.tEnd : tv, e);
      if (o.onTick) o.onTick(state, tv, e);
    }
    function onFrame(tv) {
      if (stopped || state !== 'play') return;
      lastFrame = performance.now();
      if (tv >= st.tEnd - 0.001) { video.pause(); video.playbackRate = 1; state = 'hold'; holdStart = performance.now(); render(tv); return; }
      var r = rateFor(st, tv);
      if (Math.abs(video.playbackRate - r) > 0.01) video.playbackRate = r;
      render(tv);
    }
    function sched() {
      if (stopped || state !== 'play') return;
      if (video.requestVideoFrameCallback) {
        cbUsed = true;
        cbId = video.requestVideoFrameCallback(function (now, meta) { onFrame(meta.mediaTime); sched(); });
      }
    }
    function tick() {
      if (stopped) return;
      if (state === 'play') {
        if (!cbUsed || performance.now() - lastFrame > 70) onFrame(video.currentTime);
      } else if (state === 'hold') {
        render(st.tEnd);
        if ((performance.now() - holdStart) / 1000 >= HOLD) {
          if (loop) begin(); else { state = 'done'; finish(); }
        }
      }
    }
    function finish() { clearInterval(iv); resolveDone(); }
    function begin() {
      state = 'init';
      video.pause();
      seek(video, st.t0).then(function () {
        if (stopped) return;
        state = 'play'; video.playbackRate = 1; lastFrame = performance.now();
        render(st.t0);
        var pr = video.play();
        if (pr && pr.catch) pr.catch(function () { notes.push('autoplay blocked'); video.muted = true; video.play().catch(function () { }); });
        sched();
        // some browsers never start unmuted playback without a user gesture; fall back to muted instead of freezing
        setTimeout(function () {
          if (!stopped && state === 'play' && !video.muted && video.currentTime - st.t0 < 0.05) {
            notes.push('unmuted playback stalled, played muted'); video.muted = true; video.play().catch(function () { });
          }
        }, 900);
      });
    }
    iv = setInterval(tick, 16);
    begin();
    return {
      done: done, notes: notes,
      stop: function () {
        stopped = true; clearInterval(iv);
        if (cbId && video.cancelVideoFrameCallback) try { video.cancelVideoFrameCallback(cbId); } catch (e) { }
        video.pause(); video.playbackRate = 1; resolveDone();
      }
    };
  }

  function preview(canvas, s, i, opts) {
    var video = opts && opts.video;
    if (!video) throw new Error('share.preview needs { video }');
    if (canvas.width < 400) { canvas.width = 540; canvas.height = 960; }
    var wasMuted = video.muted; video.muted = true;
    var st = prepState(s, i), pl = null, stopped = false;
    loadFonts().then(function () {
      if (stopped) return;
      pl = createPlayer({ canvas: canvas, video: video, st: st, loop: true });
    });
    return { stop: function () { stopped = true; if (pl) pl.stop(); video.muted = wasMuted; } };
  }

  /* ---------- clip recording ---------- */
  var audioGraphs = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;
  // resolves a graph only if the AudioContext can actually run; a suspended context would stall the video
  function audioFor(video) {
    var g = audioGraphs && audioGraphs.get(video);
    if (g) return g.ac.state === 'running' ? Promise.resolve(g) : g.ac.resume().then(function () { return g; });
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return Promise.reject(new Error('no Web Audio'));
    var ac = new AC();
    var run = ac.state === 'running' ? Promise.resolve() : Promise.race([ac.resume(), new Promise(function (r) { setTimeout(r, 300); })]);
    return run.then(function () {
      if (ac.state !== 'running') { try { ac.close(); } catch (e) { } throw new Error('audio needs a tap to start'); }
      g = { ac: ac, src: ac.createMediaElementSource(video), dest: ac.createMediaStreamDestination() };
      if (audioGraphs) audioGraphs.set(video, g);
      return g;
    });
  }
  function pickMime() {
    var list = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    if (!window.MediaRecorder) return '';
    for (var i = 0; i < list.length; i++) if (MediaRecorder.isTypeSupported(list[i])) return list[i];
    return '';
  }

  function renderClip(s, i, opts) {
    opts = opts || {};
    var video = opts.video, onProgress = opts.onProgress || function () { };
    if (!video) return Promise.reject(new Error('renderClip needs { video }'));
    var note = '', hasAudio = false, g = null, prevMuted = video.muted;
    return loadFonts().then(function () {
      var canvas = document.createElement('canvas'); canvas.width = W; canvas.height = HT;
      var st = prepState(s, i);
      var stream = canvas.captureStream(60);
      return audioFor(video).then(function (gr) {
        g = gr;
        try { g.src.disconnect(); } catch (e) { }
        g.src.connect(g.dest);
        video.muted = false; video.volume = 1;
        g.dest.stream.getAudioTracks().forEach(function (t) { stream.addTrack(t); });
        hasAudio = true;
      }).catch(function (err) {
        hasAudio = false; note = 'Recorded without audio (' + (err && err.message || err) + ').';
      }).then(function () { return go(canvas, st, stream); });
    });
    function go(canvas, st, stream) {
      var mime = pickMime();
      var ro = { videoBitsPerSecond: 12e6 };
      if (mime) ro.mimeType = mime;
      var rec = new MediaRecorder(stream, ro), chunks = [];
      rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      var stopped = new Promise(function (r) { rec.onstop = r; });
      var span = st.tEnd - st.t0;
      var pl = createPlayer({
        canvas: canvas, video: video, st: st, loop: false,
        onTick: function (state, tv, e) {
          var f = state === 'hold' ? 0.88 + 0.12 * clamp(e / HOLD, 0, 1) : 0.88 * clamp((tv - st.t0) / span, 0, 1);
          onProgress(f);
        }
      });
      // start recording once the first frame has been drawn
      return new Promise(function (r) { setTimeout(r, 120); }).then(function () {
        rec.start(250);
        return pl.done;
      }).then(function () {
        return new Promise(function (r) { setTimeout(r, 180); });
      }).then(function () {
        if (rec.state !== 'inactive') rec.stop();
        return stopped;
      }).then(function () {
        video.muted = prevMuted;
        if (g) { try { g.src.disconnect(); } catch (e) { } }
        if (hasAudio && typeof video.webkitAudioDecodedByteCount === 'number' && video.webkitAudioDecodedByteCount === 0) {
          hasAudio = false; note = note || 'The video has no audio track.';
        }
        if (pl.notes.some(function (n) { return /muted/.test(n); })) hasAudio = false;
        if (pl.notes.length) note = (note ? note + ' ' : '') + 'Playback note: ' + pl.notes.join(', ') + '.';
        var type = rec.mimeType || mime || 'video/webm';
        onProgress(1);
        return { blob: new Blob(chunks, { type: type.split(';')[0] }), mime: type, audio: hasAudio, note: note, duration: span + HOLD };
      });
    }
  }

  /* ---------- cards ---------- */
  function grade(ctx, w, h) {
    // warm, slightly deeper, without ctx.filter (not in every browser)
    ctx.save();
    ctx.globalCompositeOperation = 'soft-light'; ctx.fillStyle = 'rgba(255,196,120,0.22)'; ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = 'multiply'; ctx.fillStyle = 'rgba(230,236,228,1)'; ctx.fillRect(0, 0, w, h);
    ctx.restore();
    var vg = ctx.createRadialGradient(w / 2, h * 0.58, h * 0.25, w / 2, h * 0.58, h * 0.8);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.38)');
    ctx.fillStyle = vg; ctx.fillRect(0, 0, w, h);
  }
  function toBlob(canvas) { return new Promise(function (res) { canvas.toBlob(res, 'image/png'); }); }

  function cardBase(video, s, tFrame, focusY) {
    var c = document.createElement('canvas'); c.width = CW; c.height = CH;
    var ctx = c.getContext('2d');
    var k = CW / s.video.width, y0 = clamp(focusY * k - CH * 0.6, 0, HT - CH);
    return seek(video, Math.min(tFrame, (s.video.duration || 1e9) - 0.05)).then(function () {
      ctx.drawImage(video, 0, -y0, CW, HT);
      grade(ctx, CW, CH);
      var gt = ctx.createLinearGradient(0, 0, 0, 560); gt.addColorStop(0, 'rgba(6,12,9,0.86)'); gt.addColorStop(1, 'rgba(6,12,9,0)');
      ctx.fillStyle = gt; ctx.fillRect(0, 0, CW, 560);
      var gb = ctx.createLinearGradient(0, 860, 0, CH); gb.addColorStop(0, 'rgba(6,12,9,0)'); gb.addColorStop(1, 'rgba(6,12,9,0.9)');
      ctx.fillStyle = gb; ctx.fillRect(0, 860, CW, CH - 860);
      return { c: c, ctx: ctx, y0: y0, k: k };
    });
  }

  function renderCard(s, which, opts) {
    var video = opts && opts.video;
    if (!video) return Promise.reject(new Error('renderCard needs { video }'));
    return loadFonts().then(function () {
      return which === 'all' ? cardAll(s, video) : cardOne(s, which, video);
    });
  }

  function cardOne(s, i, video) {
    var st = prepState(s, i), p = st.p, m = st.m, o = st.out;
    var accent = st.tone === 'holed' ? '#ffc247' : '#6ff08e';
    return cardBase(video, s, p.tRest, p.addr.y - 120).then(function (b) {
      var ctx = b.ctx;
      ctx.save(); ctx.translate(0, -b.y0);
      // target ring (static)
      var T = s.target, k = b.k, ratio = targetRatio(s);
      ctx.strokeStyle = st.tone === 'holed' ? '#ffc247' : 'rgba(255,255,255,0.85)'; ctx.lineWidth = 3;
      ctx.globalAlpha = 0.8; ctx.beginPath(); ctx.ellipse(T.x * k, T.y * k, T.w * 0.9 * k, T.w * 0.9 * ratio * k, 0, 0, 7); ctx.stroke(); ctx.globalAlpha = 1;
      drawTracer(ctx, st.tr, 1e9, st.cols, 1, true);
      ctx.restore();
      var X = 72, parts = o.headline.split(' · '), main = parts[0], det = parts[1];
      ctx.fillStyle = accent; ctx.fillRect(X, 96, 44, 4);
      label(ctx, 'Putt ' + p.i + ' of ' + puttCount(s), X + 64, 106, 24, 'rgba(255,255,255,0.8)');
      shadowOn(ctx, 22, 0.4);
      var px = fitPx(ctx, main, 600, true, true, 930, 156, 80);
      drawRuns(ctx, [{ t: main, f: fnt(600, px, true, true), c: st.tone === 'holed' ? '#ffd579' : '#fff' }], X, 250, 'left');
      var y = 250;
      if (det) { y = 350; drawRuns(ctx, [{ t: det, f: fnt(500, 92, true, true), c: '#f0d49a' }], X, y, 'left'); }
      shadowOff(ctx);
      var lines = wrap(ctx, o.sub, fnt(600, 36), 900);
      for (var li = 0; li < lines.length; li++) drawRuns(ctx, [{ t: lines[li], f: fnt(600, 36), c: 'rgba(255,255,255,0.9)' }], X, y + 64 + li * 48, 'left');
      // stats bar
      var by = 1020, bh = 176, bx = 48, bw = CW - 96;
      var g = ctx.createLinearGradient(bx, by, bx, by + bh); g.addColorStop(0, 'rgba(10,20,15,0.7)'); g.addColorStop(1, 'rgba(10,20,15,0.5)');
      ctx.fillStyle = g; rr(ctx, bx, by, bw, bh, 30); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.14)'; ctx.lineWidth = 2; rr(ctx, bx, by, bw, bh, 30); ctx.stroke();
      var cells = [
        ['Ball speed', [{ t: f1(m.mph), f: fnt(800, 70), c: '#fff', tab: true }, { t: ' mph', f: fnt(700, 30), c: 'rgba(255,255,255,0.8)' }]],
        ['Start line', [{ t: startVal(m), f: fnt(800, 70), c: '#fff', tab: true }]],
        ['Tempo', [{ t: tempoVal(m), f: fnt(800, 70), c: '#fff', tab: true }]],
        ['Pace', [{ t: paceVal(m), f: fnt(800, 70), c: '#fff', tab: true }]]
      ];
      var cw = bw / 4;
      cells.forEach(function (cc, n) {
        var cx = bx + cw * n + 36;
        if (n) { ctx.fillStyle = 'rgba(255,255,255,0.14)'; ctx.fillRect(bx + cw * n, by + 34, 2, bh - 68); }
        label(ctx, cc[0], cx, by + 56, 20, 'rgba(255,255,255,0.68)');
        var sc2 = Math.min(1, (cw - 52) / (cc[1].reduce(function (a, r) { return a + runW(ctx, r); }, 0)));
        if (sc2 < 1) cc[1][0].f = cc[1][0].f.replace(/(\d+)px/, function (m0, v) { return Math.floor(v * sc2) + 'px'; });
        drawRuns(ctx, cc[1], cx, by + 132, 'left');
      });
      shadowOn(ctx, 12, 0.45);
      wordmark(ctx, X, 1300, 76, '#fff');
      shadowOff(ctx);
      drawRuns(ctx, [{ t: 'Rolls ' + f1(m.roll10) + ' ft on a Stimp-10 green', f: fnt(600, 30), c: 'rgba(255,255,255,0.78)' }], CW - 72, 1296, 'right');
      return toBlob(b.c);
    });
  }

  function cardAll(s, video) {
    var sts = s.putts.map(function (p) { return prepState(s, p.i); });
    var lastP = s.putts[s.putts.length - 1];
    var ys = s.putts.map(function (p) { return p.addr.y; });
    return cardBase(video, s, lastP.tRest, Math.max.apply(null, ys) - 120).then(function (b) {
      var ctx = b.ctx, k = b.k, T = s.target;
      ctx.save(); ctx.translate(0, -b.y0);
      var ratio = targetRatio(s);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = 3; ctx.globalAlpha = 0.8;
      ctx.beginPath(); ctx.ellipse(T.x * k, T.y * k, T.w * 0.9 * k, T.w * 0.9 * ratio * k, 0, 0, 7); ctx.stroke(); ctx.globalAlpha = 1;
      sts.forEach(function (st, n) {
        var c = PALETTE[n % PALETTE.length];
        drawTracer(ctx, st.tr, 1e9, { tail: mix(c, '#000000', 0.15), head: mix(c, '#ffffff', 0.55), glow: c }, 1, true);
      });
      ctx.restore();
      var offs = s.putts.map(function (p) { return p.atTarget && p.atTarget.drops ? 0 : Math.abs(p.atTarget ? p.atTarget.offsetCm : 99); });
      var close = Math.min.apply(null, offs), holed = s.putts.filter(function (p) { return p.atTarget && p.atTarget.drops; }).length;
      var ratios = s.putts.filter(function (p) { return p.tempo && p.tempo.ratio; }).map(function (p) { return p.tempo.ratio; });
      var tempo = ratios.length ? ratios.reduce(function (a, c) { return a + c; }, 0) / ratios.length : 0;
      var summary = (holed ? holed + ' holed · ' : '') + 'closest ' + (close === 0 ? 'holed' : Math.round(close) + ' cm') + (tempo ? ' · tempo ' + tempo.toFixed(1) + ' : 1' : '');
      var X = 72;
      ctx.fillStyle = '#6ff08e'; ctx.fillRect(X, 96, 44, 4);
      label(ctx, 'Putting session', X + 64, 106, 24, 'rgba(255,255,255,0.8)');
      shadowOn(ctx, 22, 0.4);
      drawRuns(ctx, [{ t: s.putts.length + ' putts', f: fnt(600, 150, true, true), c: '#fff' }], X, 258, 'left');
      shadowOff(ctx);
      var sl = wrap(ctx, summary, fnt(600, 34), 930);
      for (var li = 0; li < sl.length; li++) drawRuns(ctx, [{ t: sl[li], f: fnt(600, 34), c: 'rgba(255,255,255,0.9)', tab: true }], X, 330 + li * 46, 'left');
      // legend: 2 columns so the panel stays below the tracers
      var rowH = 64, n = s.putts.length, rows = Math.ceil(n / 2), bx = 48, bw = CW - 96, bh = rows * rowH + 36, by = 1236 - bh;
      ctx.fillStyle = 'rgba(10,20,15,0.66)'; rr(ctx, bx, by, bw, bh, 30); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.14)'; ctx.lineWidth = 2; rr(ctx, bx, by, bw, bh, 30); ctx.stroke();
      sts.forEach(function (st, q) {
        var col = q % 2, row = Math.floor(q / 2), cx = bx + 36 + col * (bw / 2), cy = by + 18 + row * rowH + 42, c = PALETTE[q % PALETTE.length];
        ctx.fillStyle = c; ctx.beginPath(); ctx.arc(cx + 8, cy - 11, 9, 0, 7); ctx.fill();
        var hd = st.out.headline.replace(' · ', ' ');
        var px2 = fitPx(ctx, hd, 700, false, false, bw / 2 - 110, 30, 20);
        drawRuns(ctx, [{ t: String(st.p.i), f: fnt(800, px2, false), c: 'rgba(255,255,255,0.6)', tab: true, gap: 14 }, { t: hd, f: fnt(700, px2, false), c: '#fff', tab: true }], cx + 30, cy, 'left');
      });
      shadowOn(ctx, 12, 0.45); wordmark(ctx, X, 1300, 76, '#fff'); shadowOff(ctx);
      drawRuns(ctx, [{ t: 'Stimp ' + f1(s.matStimp) + ' mat', f: fnt(600, 30), c: 'rgba(255,255,255,0.78)' }], CW - 72, 1296, 'right');
      return toBlob(b.c);
    });
  }

  /* ---------- sharing ---------- */
  function share(blob, filename, text) {
    var file;
    try { file = new File([blob], filename, { type: blob.type }); } catch (e) { file = null; }
    var go = Promise.resolve(null);
    if (file && navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
      go = navigator.share({ files: [file], text: text || '' }).then(function () { return { shared: true }; }, function (e) {
        if (e && e.name === 'AbortError') return { shared: false, cancelled: true };
        return null;
      });
    }
    return go.then(function (r) {
      if (r) return r;
      var url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = filename; document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 4000);
      return { shared: false, downloaded: true };
    });
  }

  H.share = { outcome: outcome, preview: preview, renderClip: renderClip, renderCard: renderCard, share: share, _: { prepState: prepState, drawClip: drawClip, HOLD: HOLD } };
})();

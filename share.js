/* Holed · share.js
   The share layer: a 9:16 clip of the real putt with a chalk-white tracer and stat graphics, plus a 4:5 still card.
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
  var DISP = '"Barlow Condensed", "Arial Narrow", sans-serif';
  var TEXT = 'Barlow, ui-sans-serif, -apple-system, "Segoe UI", system-ui, sans-serif';
  var INK = '#0e1210', PAPER = '#fafaf7', TURF = '#2e7d3a', TURF2 = '#276d32', CHALK = '#ffffff', FLAG = '#e8402a';
  var PANEL = 'rgba(14,18,16,0.9)', RULE = 'rgba(255,255,255,0.18)', MUTED = 'rgba(255,255,255,0.66)';
  var SAFE_TOP = 170, SAFE_BOT = 1570;      // 8% / 18% of 1920, rounded to a hair more

  var TONES = {
    holed: { tail: CHALK, head: CHALK, glow: CHALK, ring: FLAG },
    other: { tail: CHALK, head: CHALK, glow: CHALK, ring: CHALK }
  };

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
  function fnt(weight, px, disp) { return weight + ' ' + px + 'px ' + (disp ? DISP : TEXT); }

  // i is the putt's index in session.putts (0-based), as everywhere else in the app
  function getPutt(s, i) { return s.putts[i] || s.putts[0]; }
  function puttCount(s) { return s.putts.length; }

  function loadFonts() {
    if (!document.fonts || !document.fonts.load) return Promise.resolve();
    return Promise.all([
      document.fonts.load('600 80px "Barlow Condensed"'),
      document.fonts.load('700 80px "Barlow Condensed"'),
      document.fonts.load('800 80px "Barlow Condensed"'),
      document.fonts.load('500 30px Barlow'),
      document.fonts.load('600 30px Barlow'),
      document.fonts.load('700 30px Barlow')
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
  // sentence-case label: Barlow 600, muted
  function label(ctx, text, x, y, size, color, align) {
    drawRuns(ctx, [{ t: text, f: fnt(600, size), c: color || MUTED }], x, y, align || 'left');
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
  function fitPx(ctx, text, weight, disp, maxW, start, min) {
    var px = start;
    while (px > min) { ctx.font = fnt(weight, px, disp); if (ctx.measureText(text).width <= maxW) break; px -= 4; }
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
  // chalk-white painted line: a crisp core that tapers toward the tail, with a soft white glow.
  // px coordinates are source-image px (k scales to logical)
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
      lc.lineCap = 'round'; lc.lineJoin = 'round'; lc.strokeStyle = CHALK;
      for (i = 1; i < n; i++) {
        var fr = i / (n - 1);
        lc.lineWidth = coreW((v[i].d + v[i - 1].d) / 2) * passes[pi][0] * (0.35 + 0.65 * fr);
        lc.beginPath(); lc.moveTo(v[i - 1].x, v[i - 1].y); lc.lineTo(v[i].x, v[i].y); lc.stroke();
      }
      ctx.save(); ctx.globalAlpha *= passes[pi][1];
      ctx.drawImage(layer, bb.x * k, bb.y * k);
      ctx.restore();
    }
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = CHALK;
    for (i = 1; i < n; i++) {
      var f = i / (n - 1);
      ctx.lineWidth = coreW((v[i].d + v[i - 1].d) / 2) * (0.4 + 0.6 * Math.pow(f, 0.8)) * k;
      ctx.beginPath(); ctx.moveTo(v[i - 1].x * k, v[i - 1].y * k); ctx.lineTo(v[i].x * k, v[i].y * k); ctx.stroke();
    }
    if (dot !== false && vp.head) {
      var h = vp.head, r = Math.max(4.5, h.d * 0.26) * k;
      ctx.shadowColor = 'rgba(255,255,255,0.9)'; ctx.shadowBlur = r * 3;
      ctx.fillStyle = CHALK; ctx.beginPath(); ctx.arc(h.x * k, h.y * k, r, 0, 7); ctx.fill();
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
    var ratio = targetRatio(st.s), col = st.cols.ring;
    var pulses = [p.tImpact + 0.1, st.tHit];
    for (var i = 0; i < pulses.length; i++) {
      var u = (tv - pulses[i]) / 1.1;
      if (u < 0 || u > 1) continue;
      var rx = (T.w * 0.5 + T.w * 1.5 * ease(u)) * k;
      ctx.save();
      ctx.globalAlpha = (1 - u) * (i ? 0.85 : 0.7) * Math.min(1, u * 8);
      ctx.strokeStyle = col; ctx.lineWidth = st.tone === 'holed' ? 5 : 3;
      ctx.beginPath(); ctx.ellipse(T.x * k, T.y * k, rx, rx * ratio, 0, 0, 7); ctx.stroke();
      ctx.restore();
    }
  }

  /* ---------- scorecard pieces ---------- */
  function panel(ctx, x, y, w, h, fill, r) { ctx.fillStyle = fill || PANEL; rr(ctx, x, y, w, h, r == null ? 8 : r); ctx.fill(); }
  function headText(o) { return o.headline === 'Holed it' ? 'Holed' : o.headline.replace(' · ', ', '); }
  function scaleRuns(ctx, runs, maxW) {
    var tw = runs.reduce(function (a, r) { return a + runW(ctx, r); }, 0);
    if (tw <= maxW) return runs;
    var sc = maxW / tw;
    return runs.map(function (r) { var q = {}; for (var k in r) q[k] = r[k]; q.f = r.f.replace(/(\d+)px/, function (m0, v) { return Math.floor(v * sc) + 'px'; }); if (q.sp) q.sp *= sc; return q; });
  }
  // the four scorecard cells: label above, big number below, small unit
  function cellsFor(m, big) {
    var u = fnt(600, Math.round(big * 0.43), true), n = fnt(700, big, true), a = Math.abs(m.deg);
    return [
      { lab: 'Ball speed', runs: [{ t: f1(m.mph), f: n, c: CHALK, tab: true }, { t: ' mph', f: u, c: MUTED }] },
      { lab: 'Start line', runs: [{ t: f1(a) + '°', f: n, c: CHALK, tab: true }].concat(a < 0.05 ? [] : [{ t: ' ' + m.dir, f: u, c: MUTED }]) },
      { lab: 'Pace', runs: [{ t: (m.ahead >= 0 ? '+' : '−') + f1(Math.abs(m.ahead)), f: n, c: CHALK, tab: true }, { t: ' ft', f: u, c: MUTED }] },
      { lab: 'Tempo', runs: [{ t: tempoVal(m), f: n, c: CHALK, tab: true }] }
    ];
  }
  function strip(ctx, x, y, w, h, cells, big) {
    panel(ctx, x, y, w, h);
    var cw = w / cells.length, pad = 30;
    cells.forEach(function (c, n) {
      var cx = x + cw * n + pad;
      if (n) { ctx.fillStyle = RULE; ctx.fillRect(Math.round(x + cw * n), y + 26, 2, h - 52); }
      label(ctx, c.lab, cx, y + 26 + 30, 28, MUTED);
      drawRuns(ctx, scaleRuns(ctx, c.runs, cw - pad - 18), cx, y + h - 34, 'left');
    });
  }
  // "Measured with HOLED": the only caps, small, like a signature
  function wordmark(ctx, x, y, px, align, ink, muted) {
    var big = Math.round(px * 1.12);
    drawRuns(ctx, [{ t: 'Measured with ', f: fnt(600, px), c: muted || 'rgba(255,255,255,0.75)' }, { t: 'HOLED', f: fnt(800, big, true), c: ink || CHALK, sp: big * 0.02 }], x, y, align || 'left');
  }
  // a pen-drawn flag-red circle, like a birdie on a scorecard
  function penCircle(ctx, cx, cy, rx, ry, lw) {
    ctx.save(); ctx.strokeStyle = FLAG; ctx.lineWidth = lw; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.translate(cx, cy); ctx.rotate(-0.04); ctx.beginPath();
    for (var a = -2.2; a <= 2 * Math.PI - 2.2 + 0.55; a += 0.06) {
      var g = 1 + 0.035 * (a + 2.2) / (2 * Math.PI);
      var px = Math.cos(a) * rx * g, py = Math.sin(a) * ry * g;
      ctx[a <= -2.2 + 1e-6 ? 'moveTo' : 'lineTo'](px, py);
    }
    ctx.stroke(); ctx.restore();
  }
  // headline in Barlow Condensed 700, circled in red if holed. returns the baseline of its bottom
  function headline(ctx, o, tone, x, y, maxW, start) {
    var text = headText(o), holed = tone === 'holed', pad = holed ? 44 : 0;
    var px = fitPx(ctx, text, 700, true, maxW - pad * 2, start, 80);
    var tx = x + pad;
    drawRuns(ctx, [{ t: text, f: fnt(700, px, true), c: CHALK }], tx, y, 'left');
    if (holed) { var tw = runW(ctx, { t: text, f: fnt(700, px, true) }); penCircle(ctx, tx + tw / 2, y - px * 0.35, tw / 2 + pad * 0.85, px * 0.56, Math.max(6, px * 0.05)); }
    return px;
  }

  /* ---------- clip overlay ---------- */
  function chip(ctx, x, y, w, h, a, lab, side, runs) {
    if (a <= 0.001) return;
    ctx.save();
    ctx.globalAlpha = a; ctx.translate(-(1 - a) * 46, 0);
    panel(ctx, x, y, w, h);
    label(ctx, lab, x + 30, y + 54, 28, MUTED);
    if (side) label(ctx, side, x + w - 30, y + 54, 28, MUTED, 'right');
    ctx.fillStyle = RULE; ctx.fillRect(x + 30, y + 74, w - 60, 2);
    drawRuns(ctx, runs, x + 30, y + h - 28, 'left');
    ctx.restore();
  }

  function drawClip(ctx, st, tv, endT) {
    var p = st.p, m = st.m;
    var cols = st.cols;
    var inHold = endT != null;
    var fadeOut = inHold ? 1 - ease(endT / 0.35) : 1;
    drawAim(ctx, st, tv);
    drawTracer(ctx, st.tr, tv, cols, 1, true);
    // live chips
    var tc1 = p.tImpact + 0.04, tc2 = p.tImpact + 0.24;
    var a1 = ease((tv - tc1) / 0.55) * fadeOut, a2 = ease((tv - tc2) / 0.55) * fadeOut;
    var c1 = ease((tv - tc1 - 0.1) / 0.7);
    var mph = (m.mph * c1).toFixed(1), ms = (m.ms * c1).toFixed(2);
    var big = fnt(700, 96, true), unit = fnt(600, 42, true);
    chip(ctx, 64, 250, 430, 188, a1, 'Ball speed', ms + ' m/s',
      [{ t: mph, f: big, c: CHALK, tab: true }, { t: ' mph', f: unit, c: MUTED }]);
    var c2 = ease((tv - tc2 - 0.1) / 0.7);
    var sdeg = Math.abs(m.deg) * c2;
    chip(ctx, 64, 462, 430, 188, a2, 'Start line', Math.abs(m.deg) < 0.05 ? 'on the line' : (m.deg > 0 ? 'left' : 'right') + ' of target',
      [{ t: f1(sdeg) + '°', f: big, c: CHALK, tab: true }, { t: Math.abs(m.deg) < 0.05 ? '' : ' ' + m.dir, f: unit, c: MUTED }]);
    // corner mark
    if (!inHold || fadeOut > 0) {
      ctx.save(); ctx.globalAlpha = 0.95 * fadeOut; shadowOn(ctx, 10, 0.55);
      wordmark(ctx, 64, SAFE_BOT - 6, 30, 'left'); ctx.restore();
    }
    if (inHold) drawEndPanel(ctx, st, endT);
  }

  function stage(endT, t0, dur) { return ease((endT - t0) / (dur || 0.7)); }
  function drawEndPanel(ctx, st, e) {
    var m = st.m, o = st.out, p = st.p, holed = st.tone === 'holed';
    var sc = ease(e / 0.5);
    ctx.fillStyle = 'rgba(14,18,16,' + (0.5 * sc) + ')'; ctx.fillRect(0, 0, W, HT);
    // keep the tracer and target ring bright above the scrim
    var tr = ease(e / 0.6) * 0.95;
    drawTracer(ctx, st.tr, 1e9, st.cols, tr, true);
    var T = st.s.target, k = st.tr.k, rt = targetRatio(st.s);
    ctx.save(); ctx.globalAlpha = tr * 0.9; ctx.strokeStyle = st.cols.ring; ctx.lineWidth = holed ? 5 : 3;
    ctx.beginPath(); ctx.ellipse(T.x * k, T.y * k, T.w * 0.9 * k, T.w * 0.9 * rt * k, 0, 0, 7); ctx.stroke(); ctx.restore();
    var X = 64, WD = 952, a, dy;
    function S(t0) { a = stage(e, t0); dy = (1 - a) * 28; ctx.save(); ctx.globalAlpha = a; ctx.translate(0, dy); }
    S(0.1); shadowOn(ctx, 12, 0.5);
    label(ctx, 'Putt ' + p.i + ' of ' + puttCount(st.s), X, 236, 34, 'rgba(255,255,255,0.8)');
    ctx.restore();
    S(0.2); shadowOn(ctx, 18, 0.45);
    headline(ctx, o, st.tone, X, 418, WD, 150);
    ctx.restore();
    S(0.45); shadowOn(ctx, 12, 0.5);
    var lines = wrap(ctx, o.sub, fnt(600, 34), WD);
    for (var li = 0; li < lines.length; li++) drawRuns(ctx, [{ t: lines[li], f: fnt(600, 34), c: 'rgba(255,255,255,0.8)' }], X, 488 + li * 46, 'left');
    ctx.restore();
    S(0.6); strip(ctx, X, 540, WD, 200, cellsFor(m, 84), 84); ctx.restore();
    // inset + detail rows
    S(0.85);
    insetTop(ctx, st, X, 776, 340, 380, ease((e - 0.85) / 1.2));
    var rx = X + 372, rw = WD - 372;
    panel(ctx, rx, 776, rw, 380);
    ctx.fillStyle = RULE; ctx.fillRect(rx + 30, 966, rw - 60, 2);
    label(ctx, 'Backswing / downswing', rx + 30, 776 + 56, 28, MUTED);
    drawRuns(ctx, scaleRuns(ctx, [{ t: m.back + ' / ' + m.down, f: fnt(700, 84, true), c: CHALK, tab: true }, { t: ' ms', f: fnt(600, 36, true), c: MUTED }], rw - 60), rx + 30, 776 + 150, 'left');
    label(ctx, m.ahead >= 0 ? 'Past the cup' : 'Short of the cup', rx + 30, 966 + 56, 28, MUTED);
    var w0 = paceInfo(m.ahead).word; w0 = w0.charAt(0).toUpperCase() + w0.slice(1);
    drawRuns(ctx, scaleRuns(ctx, [{ t: w0, f: fnt(700, 84, true), c: CHALK }], rw - 60), rx + 30, 966 + 150, 'left');
    ctx.restore();
    // footer: roll line left, signature right
    S(1.1);
    ctx.fillStyle = RULE; ctx.fillRect(X, 1190, WD, 2);
    drawRuns(ctx, [{ t: 'Rolls ' + f1(m.roll10) + ' ft on a Stimp-10 green', f: fnt(600, 32), c: 'rgba(255,255,255,0.85)' }], X, 1248, 'left');
    wordmark(ctx, X + WD, 1248, 28, 'right');
    ctx.restore();
  }

  // small top-down view of the last stretch of the ground path against the cup, on a mown-stripe green
  function insetTop(ctx, st, x, y, w, h, prog) {
    var s = st.s, p = st.p;
    if (!p.ground || !s.targetGround) return;
    var tg = s.targetGround, zA = tg[1] - 1.5, zB = tg[1] + 0.5, sc = h / (zB - zA);
    function X(gx) { return x + w / 2 + (gx - tg[0]) * sc; }
    function Z(gz) { return y + h - (gz - zA) * sc; }
    ctx.save();
    rr(ctx, x, y, w, h, 8); ctx.clip();
    for (var by = 0, n0 = 0; by < h; by += 40, n0++) { ctx.fillStyle = n0 % 2 ? TURF2 : TURF; ctx.fillRect(x, y + by, w, 40); }
    // path
    var g = p.ground, i;
    var all = [{ x: p.addrGround ? p.addrGround[0] : g[0][0], z: p.addrGround ? p.addrGround[1] : g[0][1] }].concat(g.map(function (q) { return { x: q[0], z: q[1] }; }));
    var n = Math.max(2, Math.floor(all.length * prog));
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(255,255,255,0.7)'; ctx.shadowBlur = 14;
    ctx.strokeStyle = CHALK; ctx.lineWidth = 5;
    ctx.beginPath(); for (i = 0; i < n; i++) ctx[i ? 'lineTo' : 'moveTo'](X(all[i].x), Z(all[i].z)); ctx.stroke();
    ctx.shadowBlur = 0;
    // cup: black circle, thin ring (red when holed)
    var cr = Math.max(11, 0.054 * sc);
    ctx.fillStyle = '#000'; ctx.strokeStyle = st.cols.ring; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(X(tg[0]), Z(tg[1]), cr, 0, 7); ctx.fill(); ctx.stroke();
    var e = all[n - 1];
    ctx.fillStyle = CHALK; ctx.beginPath(); ctx.arc(X(e.x), Z(e.z), 7, 0, 7); ctx.fill();
    ctx.restore();
    ctx.font = fnt(600, 26); var lw = ctx.measureText('At the cup').width;
    panel(ctx, x + 12, y + 12, lw + 28, 44, PANEL, 6);
    label(ctx, 'At the cup', x + 26, y + 43, 26, CHALK);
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
  function toBlob(canvas) { return new Promise(function (res) { canvas.toBlob(res, 'image/png'); }); }

  function cardBase(video, s, tFrame, focusY) {
    var c = document.createElement('canvas'); c.width = CW; c.height = CH;
    var ctx = c.getContext('2d');
    var k = CW / s.video.width, y0 = clamp(focusY * k - CH * 0.6, 0, HT - CH);
    return seek(video, Math.min(tFrame, (s.video.duration || 1e9) - 0.05)).then(function () {
      ctx.drawImage(video, 0, -y0, CW, HT);
      ctx.fillStyle = 'rgba(14,18,16,0.14)'; ctx.fillRect(0, 0, CW, CH);   // flat, so chalk reads on any floor
      return { c: c, ctx: ctx, y0: y0, k: k };
    });
  }
  // footer band on paper: roll line left, signature right
  function cardFooter(ctx, left) {
    ctx.fillStyle = PAPER; ctx.fillRect(0, CH - 92, CW, 92);
    ctx.fillStyle = 'rgba(14,18,16,0.14)'; ctx.fillRect(0, CH - 92, CW, 2);
    drawRuns(ctx, [{ t: left, f: fnt(600, 30), c: INK }], 56, CH - 36, 'left');
    wordmark(ctx, CW - 56, CH - 36, 28, 'right', INK, 'rgba(14,18,16,0.6)');
  }

  function renderCard(s, which, opts) {
    var video = opts && opts.video;
    if (!video) return Promise.reject(new Error('renderCard needs { video }'));
    return loadFonts().then(function () {
      return which === 'all' ? cardAll(s, video) : cardOne(s, which, video);
    });
  }

  function cardOne(s, i, video) {
    var st = prepState(s, i), p = st.p, m = st.m, o = st.out, holed = st.tone === 'holed';
    return cardBase(video, s, p.tRest, p.addr.y - 120).then(function (b) {
      var ctx = b.ctx;
      ctx.save(); ctx.translate(0, -b.y0);
      var T = s.target, k = b.k, ratio = targetRatio(s);
      ctx.strokeStyle = st.cols.ring; ctx.lineWidth = holed ? 5 : 3;
      ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.ellipse(T.x * k, T.y * k, T.w * 0.9 * k, T.w * 0.9 * ratio * k, 0, 0, 7); ctx.stroke(); ctx.globalAlpha = 1;
      drawTracer(ctx, st.tr, 1e9, st.cols, 1, true);
      ctx.restore();
      // headline block
      var X = 48, PW = CW - 96, lines = wrap(ctx, o.sub, fnt(600, 34), PW - 64);
      var ph = 298 + (lines.length - 1) * 46;
      panel(ctx, X, 40, PW, ph);
      label(ctx, 'Putt ' + p.i + ' of ' + puttCount(s), X + 32, 98, 30, MUTED);
      headline(ctx, o, st.tone, X + 32, 238, PW - 64, 140);
      for (var li = 0; li < lines.length; li++) drawRuns(ctx, [{ t: lines[li], f: fnt(600, 34), c: 'rgba(255,255,255,0.8)' }], X + 32, 304 + li * 46, 'left');
      // scorecard strip
      strip(ctx, X, 1000, PW, 190, cellsFor(m, 80), 80);
      cardFooter(ctx, 'Rolls ' + f1(m.roll10) + ' ft on a Stimp-10 green');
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
      ctx.strokeStyle = CHALK; ctx.lineWidth = 3; ctx.globalAlpha = 0.9;
      ctx.beginPath(); ctx.ellipse(T.x * k, T.y * k, T.w * 0.9 * k, T.w * 0.9 * ratio * k, 0, 0, 7); ctx.stroke(); ctx.globalAlpha = 1;
      sts.forEach(function (st) { drawTracer(ctx, st.tr, 1e9, st.cols, 1, false); });
      // numbered marker where each putt ended, red if holed
      sts.forEach(function (st) {
        var q = st.tr.pts[st.tr.pts.length - 1], cx = q.x * k, cy = q.y * k;
        ctx.fillStyle = st.tone === 'holed' ? FLAG : PANEL; ctx.strokeStyle = CHALK; ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.arc(cx, cy, 20, 0, 7); ctx.fill(); ctx.stroke();
        ctx.font = fnt(700, 28, true); ctx.fillStyle = CHALK; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
        ctx.fillText(String(st.p.i), cx, cy + 9); ctx.textAlign = 'left';
      });
      ctx.restore();
      var offs = s.putts.map(function (p) { return p.atTarget && p.atTarget.drops ? 0 : Math.abs(p.atTarget ? p.atTarget.offsetCm : 99); });
      var close = Math.min.apply(null, offs), holed = s.putts.filter(function (p) { return p.atTarget && p.atTarget.drops; }).length;
      var ratios = s.putts.filter(function (p) { return p.tempo && p.tempo.ratio; }).map(function (p) { return p.tempo.ratio; });
      var tempo = ratios.length ? ratios.reduce(function (a, c) { return a + c; }, 0) / ratios.length : 0;
      var summary = (holed ? holed + ' holed · ' : '') + (holed ? 'closest ' : 'Closest ') + (close === 0 ? 'holed' : Math.round(close) + ' cm') + (tempo ? ' · tempo ' + tempo.toFixed(1) + ' : 1' : '');
      var X = 48, PW = CW - 96, sl = wrap(ctx, summary, fnt(600, 34), PW - 64);
      panel(ctx, X, 40, PW, 270 + sl.length * 46 - 30);
      label(ctx, 'Putting session', X + 32, 98, 30, MUTED);
      drawRuns(ctx, [{ t: s.putts.length + ' putts', f: fnt(700, 140, true), c: CHALK }], X + 32, 238, 'left');
      for (var li = 0; li < sl.length; li++) drawRuns(ctx, [{ t: sl[li], f: fnt(600, 34), c: 'rgba(255,255,255,0.8)', tab: true }], X + 32, 296 + li * 46, 'left');
      // scorecard grid: one cell per putt, two columns
      var rowH = 70, n = s.putts.length, rows = Math.ceil(n / 2), bh = rows * rowH + 8, by = 1186 - bh;
      panel(ctx, X, by, PW, bh);
      ctx.fillStyle = RULE; ctx.fillRect(X + PW / 2 - 1, by + 14, 2, bh - 28);
      for (var r = 1; r < rows; r++) ctx.fillRect(X + 24, by + 4 + r * rowH - 1, PW - 48, 2);
      sts.forEach(function (st, q) {
        var col = q % 2, row = Math.floor(q / 2), cx = X + 32 + col * (PW / 2), cy = by + 4 + row * rowH + rowH / 2;
        ctx.fillStyle = st.tone === 'holed' ? FLAG : 'rgba(255,255,255,0.14)'; ctx.beginPath(); ctx.arc(cx + 17, cy, 17, 0, 7); ctx.fill();
        ctx.font = fnt(700, 26, true); ctx.fillStyle = CHALK; ctx.textAlign = 'center'; ctx.fillText(String(st.p.i), cx + 17, cy + 9); ctx.textAlign = 'left';
        var hd = headText(st.out);
        var px2 = fitPx(ctx, hd, 700, true, PW / 2 - 130, 42, 22);
        drawRuns(ctx, [{ t: hd, f: fnt(700, px2, true), c: CHALK, tab: true }], cx + 50, cy + px2 * 0.34, 'left');
      });
      cardFooter(ctx, 'Stimp ' + f1(s.matStimp) + ' mat');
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

/* Holed · studio.js
   The session report: analyse a clip (upload or in-app recording), then show every putt on the real video with
   its numbers, the session's patterns, and the share / replay actions.
   H.studio.analyse(src, opts) -> session        (progress screen while track.js works)
   H.studio.open(session, { onReplay })           (report screen)
   H.studio.record({ onReplay })                   (in-app camera -> analyse -> report; needs H.capture) */
(function (G) {
  'use strict';
  const H = (G.Holed = G.Holed || {});
  const MPH = 2.23694;
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const sd = (a) => { if (a.length < 2) return null; const m = a.reduce((s, x) => s + x, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
  const fmtDeg = (d) => (d == null ? '—' : Math.abs(d) < 0.05 ? '0.0°' : Math.abs(d).toFixed(1) + '° ' + (d > 0 ? 'L' : 'R'));
  const fmtFt = (f) => (f == null ? '—' : Math.abs(f) < 0.25 ? 'Dead weight' : Math.abs(f).toFixed(1) + ' ft ' + (f > 0 ? 'past' : 'short'));

  // Words for one putt, used when share.js is not loaded.
  function outcome(s, i) {
    if (H.share && H.share.outcome) return H.share.outcome(s, i);
    const p = s.putts[i], at = p.atTarget;
    if (at && at.drops) return { headline: 'Holed it', sub: 'Start ' + fmtDeg(p.startDeg) + ' · ' + fmtFt(p.aheadFt), tone: 'made' };
    if (p.aheadFt != null && p.aheadFt < -0.3) return { headline: Math.abs(p.aheadFt).toFixed(1) + ' ft short', sub: 'Start ' + fmtDeg(p.startDeg), tone: 'miss' };
    if (at) { const side = at.offsetCm > 0 ? 'right' : 'left'; return { headline: 'Missed ' + side + ' · ' + Math.abs(at.offsetCm).toFixed(0) + ' cm', sub: fmtFt(p.aheadFt) + ' · start ' + fmtDeg(p.startDeg), tone: 'miss' }; }
    return { headline: (p.v0 * MPH).toFixed(1) + ' mph', sub: 'Start ' + fmtDeg(p.startDeg), tone: 'miss' };
  }

  // What the session says, in a sentence or three: the pattern, not just the numbers.
  function patterns(s) {
    const P = s.putts, out = [];
    const st = P.map((p) => p.startDeg).filter((x) => x != null), ah = P.map((p) => p.aheadFt).filter((x) => x != null);
    const meanSt = st.length ? st.reduce((a, b) => a + b, 0) / st.length : 0, sdSt = sd(st);
    const meanAh = ah.length ? ah.reduce((a, b) => a + b, 0) / ah.length : 0, sdV = sd(P.map((p) => p.v0 * MPH));
    if (ah.length >= 2) {
      if (meanAh > 1.5) out.push('Pace is your leak: these would finish ' + meanAh.toFixed(1) + ' ft past on average. Aim to die it 12–18 inches past.');
      else if (meanAh < -0.5) out.push('Mostly short (' + Math.abs(meanAh).toFixed(1) + ' ft on average): give the hole a chance.');
      else out.push('Good pace: averaging ' + fmtFt(meanAh) + '.');
    }
    if (sdSt != null) {
      if (sdSt > 1.5) out.push('Start line varies by ±' + sdSt.toFixed(1) + '°. At this length ±1° is the window: work on face control before the read.');
      else if (Math.abs(meanSt) > 0.8) out.push('Start line is consistent but biased ' + fmtDeg(meanSt) + ': check your aim at address.');
      else out.push('Start line is tight: ±' + sdSt.toFixed(1) + '°.');
    }
    const tr = P.map((p) => p.tempo && p.tempo.ratio).filter(Boolean);
    if (tr.length >= 2) { const m = tr.reduce((a, b) => a + b, 0) / tr.length; out.push('Tempo ' + m.toFixed(1) + ' : 1' + (sd(tr) < 0.25 ? ', very repeatable.' : ', varying stroke to stroke.') + (m > 2.4 ? ' Tour putters sit near 2 : 1; your backswing is long.' : '')); }
    if (sdV != null && sdV > 0.35) out.push('Speed spread ' + sdV.toFixed(2) + ' mph between putts.');
    return out;
  }

  /* ---------------------------------------------------------------- progress */
  const STEPS = [['Looking for putts', 'Finding every putt'], ['Measuring putt', 'Following the ball'], ['Calibrating', 'Calibrating the camera'], ['Finding the horizon', 'Finding the horizon'], ['Done', 'Building your report']];
  async function analyse(src, opts = {}) {
    const root = el('section', 'studio studio-busy');
    root.innerHTML = '<div class="st-busy"><p class="st-kicker">Holed · Analysis</p><h2 class="st-busy-h">Reading your putts</h2><ol class="st-steps"></ol><div class="st-bar"><i></i></div><p class="st-pct">0%</p></div>';
    document.body.appendChild(root); requestAnimationFrame(() => root.classList.add('open'));
    const ol = root.querySelector('.st-steps'); STEPS.forEach(([, t]) => ol.appendChild(el('li', '', '<span></span>' + t)));
    const bar = root.querySelector('.st-bar i'), pct = root.querySelector('.st-pct');
    let stage = 0;
    const onProgress = (f, label) => {
      bar.style.transform = 'scaleX(' + f.toFixed(3) + ')'; pct.textContent = Math.round(f * 100) + '%' + (label ? ' · ' + label : '');
      const k = STEPS.findIndex(([key]) => label && label.indexOf(key) === 0); if (k > stage) stage = k;
      [...ol.children].forEach((li, i) => { li.className = i < stage ? 'done' : i === stage ? 'now' : ''; });
    };
    try {
      const session = await H.track.analyse(src, Object.assign({}, opts, { onProgress }));
      return session;
    } finally { root.classList.remove('open'); setTimeout(() => root.remove(), 400); }
  }

  /* ---------------------------------------------------------------- report */
  function open(s, opts = {}) {
    const root = el('section', 'studio');
    root.setAttribute('aria-label', 'Putt report');
    const n = s.putts.length;
    root.innerHTML = `
      <header class="st-top"><div><p class="st-kicker">Session · ${n} putt${n === 1 ? '' : 's'}${s.matStimp ? ' · mat Stimp ' + s.matStimp.toFixed(1) : ''}</p></div><button class="st-x" type="button" aria-label="Close">&times;</button></header>
      <div class="st-stage"><canvas class="st-canvas"></canvas><button class="st-replay" type="button" aria-label="Replay">Replay</button></div>
      <nav class="st-pills" role="tablist"></nav>
      <div class="st-body">
        <h2 class="st-head"></h2><p class="st-sub"></p>
        <div class="st-grid"></div>
        <div class="st-actions"><button class="st-btn st-primary" data-act="clip" type="button">Share clip</button><button class="st-btn" data-act="card" type="button">Card</button><button class="st-btn" data-act="green" type="button">Play it on a green</button></div>
        <section class="st-session"><h3>The pattern</h3><ul class="st-pat"></ul><div class="st-row"></div><button class="st-btn st-wide" data-act="all" type="button">Session card</button></section>
        <p class="st-fine"></p>
      </div>`;
    document.body.appendChild(root); requestAnimationFrame(() => root.classList.add('open'));
    const $ = (q) => root.querySelector(q), canvas = $('.st-canvas');
    const video = s.video.el || Object.assign(document.createElement('video'), { src: s.video.url || s.video.src, muted: true, playsInline: true });
    let cur = 0, pv = null;

    // pills
    s.putts.forEach((p, i) => {
      const o = outcome(s, i), b = el('button', 'st-pill ' + (o.tone || ''), String(i + 1));
      b.type = 'button'; b.setAttribute('role', 'tab'); b.onclick = () => show(i); $('.st-pills').appendChild(b);
    });
    // session numbers
    const v = s.putts.map((p) => p.v0 * MPH), st = s.putts.map((p) => p.startDeg).filter((x) => x != null);
    const closest = s.putts.filter((p) => p.atTarget).map((p) => Math.abs(p.atTarget.offsetCm)); const made = s.putts.filter((p) => p.atTarget && p.atTarget.drops).length;
    $('.st-row').innerHTML = [
      ['Holed', made + '/' + n], ['Closest', closest.length ? Math.min(...closest).toFixed(0) + ' cm' : '—'],
      ['Speed spread', sd(v) != null ? '±' + sd(v).toFixed(2) + ' mph' : '—'], ['Start spread', sd(st) != null ? '±' + sd(st).toFixed(1) + '°' : '—'],
    ].map(([k, x]) => `<div><small>${k}</small><b>${x}</b></div>`).join('');
    $('.st-pat').innerHTML = patterns(s).map((t) => '<li>' + t + '</li>').join('');
    const cam = s.camera || {};
    $('.st-fine').textContent = 'Measured from your video: camera ' + (cam.heightM ? Math.round(cam.heightM * 100) + ' cm high, tilt ' + (cam.pitchDeg || 0).toFixed(1) + '° from ' + (cam.tiltFrom || 'ball sizes') : 'calibrated from the ball') + '. ' + (cam.scaleKnown ? 'Scale set from your putt length.' : 'Distances ±5% unless you enter the putt length.');

    function fitCanvas() {
      const r = $('.st-stage').getBoundingClientRect(), dpr = Math.min(2, G.devicePixelRatio || 1);
      canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr);
    }
    function show(i) {
      cur = i; [...$('.st-pills').children].forEach((b, k) => b.setAttribute('aria-selected', String(k === i)));
      const p = s.putts[i], o = outcome(s, i);
      $('.st-head').textContent = o.headline; $('.st-sub').textContent = o.sub || '';
      $('.st-head').dataset.tone = o.tone || '';
      const t = p.tempo;
      $('.st-grid').innerHTML = [
        ['Ball speed', (p.v0 * MPH).toFixed(1) + '<em>mph</em>', p.v0.toFixed(2) + ' m/s'],
        ['Start line', fmtDeg(p.startDeg), p.atTarget ? Math.abs(p.atTarget.offsetCm).toFixed(0) + ' cm ' + (p.atTarget.offsetCm > 0 ? 'right' : 'left') + ' at the cup' : ''],
        ['Pace', fmtFt(p.aheadFt), p.roll10Ft ? 'Rolls ' + p.roll10Ft.toFixed(1) + ' ft at Stimp 10' : ''],
        ['Tempo', t ? t.ratio.toFixed(1) + '<em>: 1</em>' : '—', t ? t.backMs + ' / ' + t.downMs + ' ms, back / down' : ''],
      ].map(([k, big, small]) => `<div class="st-stat"><small>${k}</small><b>${big}</b><span>${small}</span></div>`).join('');
      play();
    }
    function play() {
      if (pv && pv.stop) pv.stop(); fitCanvas();
      if (H.share && H.share.preview) { pv = H.share.preview(canvas, s, cur, { video }); return; }
      pv = fallbackPreview(canvas, s, cur, video);
    }
    $('.st-replay').onclick = play;
    $('.st-x').onclick = () => close();
    root.querySelectorAll('[data-act]').forEach((b) => b.onclick = async () => {
      const act = b.dataset.act;
      if (act === 'green') { close('green'); if (opts.onReplay) opts.onReplay(s.putts.slice(cur).concat(s.putts.slice(0, cur)), s); return; }
      if (!H.share) { toastIn(root, 'Sharing is still loading'); return; }
      const label = b.textContent; b.disabled = true;
      try {
        if (act === 'clip') {
          if (pv && pv.stop) pv.stop();
          const r = await H.share.renderClip(s, cur, { video, onProgress: (f) => { b.textContent = 'Rendering ' + Math.round(f * 100) + '%'; } });
          if (FRAMED) viewer(root, r.blob, 'video'); else await H.share.share(r.blob, 'holed-putt-' + (cur + 1) + (/mp4/.test(r.mime) ? '.mp4' : '.webm'), outcome(s, cur).headline + ' · measured with Holed');
        } else {
          const blob = await H.share.renderCard(s, act === 'all' ? 'all' : cur, { video });
          if (FRAMED) viewer(root, blob, 'image'); else await H.share.share(blob, act === 'all' ? 'holed-session.png' : 'holed-putt-' + (cur + 1) + '.png', 'Measured with Holed');
        }
      } catch (e) { toastIn(root, 'Could not make that: ' + (e && e.message ? e.message : 'try again')); }
      b.textContent = label; b.disabled = false;
    });
    function close(why) { if (pv && pv.stop) pv.stop(); root.classList.remove('open'); G.removeEventListener('resize', onResize); setTimeout(() => root.remove(), 380); if (why !== 'green' && opts.onClose) opts.onClose(); }
    const onResize = () => play(); G.addEventListener('resize', onResize);
    show(0);
    return { close, show };
  }
  // Inside an embedding frame (a claude.ai link) downloads and the share sheet are blocked: show the result instead.
  const FRAMED = (() => { try { return G.self !== G.top; } catch (e) { return true; } })();
  function viewer(root, blob, kind) {
    const url = URL.createObjectURL(blob), v = el('div', 'st-viewer');
    v.innerHTML = (kind === 'image' ? '<img alt="Your putt card">' : '<video playsinline controls loop></video>') +
      '<p>' + (kind === 'image' ? 'Press and hold the card to save it to Photos.' : 'Your clip. Saving clips works in the full app on your phone.') + '</p><button class="st-btn" type="button">Done</button>';
    v.firstChild.src = url; root.appendChild(v);
    v.querySelector('button').onclick = () => { v.remove(); URL.revokeObjectURL(url); };
  }
  function toastIn(root, msg) { const t = el('div', 'st-toast', msg); root.appendChild(t); setTimeout(() => t.remove(), 2600); }

  // Minimal tracer on the real frames, for when share.js is absent.
  function fallbackPreview(canvas, s, i, video) {
    const p = s.putts[i], g = canvas.getContext('2d'); let stopped = false, raf = 0;
    const t0 = Math.max(0, (p.tBack || p.tImpact) - 0.8), t1 = Math.min(s.video.duration, p.tRest + 0.8);
    const draw = () => {
      if (stopped) return;
      const W = canvas.width, Hh = canvas.height, vw = s.video.width, vh = s.video.height, k = Math.max(W / vw, Hh / vh), ox = (W - vw * k) / 2, oy = (Hh - vh * k) / 2;
      g.drawImage(video, ox, oy, vw * k, vh * k);
      const now = video.currentTime, pts = p.path.filter((q) => q.t <= now);
      if (pts.length > 1) { g.lineCap = 'round'; g.lineJoin = 'round'; for (const [w, c] of [[14, 'rgba(255,255,255,.18)'], [4, '#fff']]) { g.strokeStyle = c; g.lineWidth = w * (W / 1080) * 1.6; g.beginPath(); pts.forEach((q, j) => (j ? g.lineTo(ox + q.x * k, oy + q.y * k) : g.moveTo(ox + q.x * k, oy + q.y * k))); g.stroke(); } }
      if (now >= t1) { video.pause(); return; }
      raf = requestAnimationFrame(draw);
    };
    video.currentTime = t0; video.muted = true; video.play().then(() => { raf = requestAnimationFrame(draw); }).catch(() => {});
    return { stop() { stopped = true; cancelAnimationFrame(raf); video.pause(); } };
  }

  /* ---------------------------------------------------------------- record (in-app camera) */
  async function record(opts = {}) {
    if (!(H.capture && H.capture.supported && H.capture.supported())) throw new Error('camera unavailable');
    const root = el('section', 'studio studio-cam');
    root.innerHTML = `<div class="st-cam"><video playsinline muted></video><div class="st-guide"></div></div>
      <header class="st-top"><p class="st-kicker st-cam-info">Starting camera…</p><button class="st-x" type="button" aria-label="Close">&times;</button></header>
      <footer class="st-cam-bar"><p class="st-cam-tip">Phone low behind the ball, cup in the upper half. Hit as many putts as you like.</p><button class="st-rec" type="button" aria-label="Record"><i></i></button><p class="st-cam-time">0:00</p></footer>`;
    document.body.appendChild(root); requestAnimationFrame(() => root.classList.add('open'));
    const $ = (q) => root.querySelector(q);
    if (H.capture.askMotion) { try { await H.capture.askMotion(); } catch (e) { /* tilt optional */ } }
    let cam;
    try { cam = await H.capture.start($('video'), { onStatus: (m) => { $('.st-cam-info').textContent = m; } }); }
    catch (e) { root.remove(); throw e; }
    const inf = cam.info || {};
    $('.st-cam-info').textContent = (inf.frameRate ? Math.round(inf.frameRate) + ' fps · ' : '') + (inf.height ? Math.min(inf.width, inf.height) + 'p' : '');
    if (H.capture.guide) H.capture.guide($('.st-guide'), cam);
    let rec = false, tStart = 0, timer = 0;
    const done = (fn) => { clearInterval(timer); try { cam.close(); } catch (e) { /* closed */ } root.classList.remove('open'); setTimeout(() => root.remove(), 380); fn && fn(); };
    $('.st-x').onclick = () => done(opts.onClose);
    $('.st-rec').onclick = async () => {
      if (!rec) {
        rec = true; root.classList.add('recording'); cam.record(); tStart = Date.now();
        timer = setInterval(() => { const sec = Math.floor((Date.now() - tStart) / 1000); $('.st-cam-time').textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }, 250);
        return;
      }
      rec = false; root.classList.remove('recording');
      const r = await cam.stop();
      done();
      const url = URL.createObjectURL(r.blob);
      const s = await analyse(url, { tiltDeg: r.tiltDeg, fps: r.fps });
      if (!s.putts.length) { if (opts.onEmpty) opts.onEmpty(s); return; }
      remember(s); open(s, opts);
    };
  }

  /* ---------------------------------------------------------------- home + history */
  const HIST = 'holed.sessions.v1';
  function history() { try { return JSON.parse(localStorage.getItem(HIST) || '[]'); } catch (e) { return []; } }
  // keep a small summary of each session (never the video) so progress shows over weeks
  function remember(s) {
    if (!s || !s.putts || !s.putts.length) return;
    const P = s.putts, st = P.map((p) => p.startDeg).filter((x) => x != null), ah = P.map((p) => p.aheadFt).filter((x) => x != null);
    const row = { at: Date.now(), n: P.length, made: P.filter((p) => p.atTarget && p.atTarget.drops).length, mph: +(P.reduce((a, p) => a + p.v0, 0) / P.length * MPH).toFixed(2),
      startSd: sd(st) != null ? +sd(st).toFixed(2) : null, startMean: st.length ? +(st.reduce((a, b) => a + b, 0) / st.length).toFixed(2) : null,
      paceFt: ah.length ? +(ah.reduce((a, b) => a + b, 0) / ah.length).toFixed(2) : null, lengthFt: P[0].lengthFt ? +P[0].lengthFt.toFixed(1) : null,
      tempo: (() => { const t = P.map((p) => p.tempo && p.tempo.ratio).filter(Boolean); return t.length ? +(t.reduce((a, b) => a + b, 0) / t.length).toFixed(2) : null; })(), stimp: s.matStimp || null };
    try { const h = history(); h.unshift(row); localStorage.setItem(HIST, JSON.stringify(h.slice(0, 60))); } catch (e) { /* private mode: no history */ }
  }
  function home(opts = {}) {
    const root = el('section', 'studio st-home');
    const h = history();
    const when = (t) => { const d = new Date(t), days = Math.floor((Date.now() - t) / 864e5); return days < 1 ? 'Today' : days < 2 ? 'Yesterday' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
    const rows = h.slice(0, 6).map((r) => `<li><span>${when(r.at)}</span><b>${r.n} putt${r.n === 1 ? '' : 's'}${r.lengthFt ? ' · ' + Math.round(r.lengthFt) + ' ft' : ''}</b><em>${r.startSd != null ? '±' + r.startSd.toFixed(1) + '° line' : ''}${r.paceFt != null ? ' · ' + fmtFt(r.paceFt) : ''}</em></li>`).join('');
    root.innerHTML = `
      <div class="st-home-in">
        <p class="st-mark">Holed</p>
        <h1 class="st-home-h">Every putt, measured.</h1>
        <p class="st-home-p">Film your putting on a mat or a practice green. Holed tracks the ball and tells you speed, start line, pace and tempo, with a replay you can send.</p>
        <figure class="st-how" aria-label="How to film">
          <svg viewBox="0 44 320 92" role="img" aria-hidden="true"><path d="M10 128 L310 128" stroke="currentColor" stroke-opacity=".25"/><path d="M10 128 Q160 112 300 128" fill="none" stroke="var(--turf)" stroke-width="2" stroke-dasharray="2 5"/>
          <rect x="22" y="96" width="14" height="30" rx="3" fill="none" stroke="currentColor" stroke-width="2"/><path d="M36 106 L60 100 M36 116 L60 122" stroke="currentColor" stroke-opacity=".4"/>
          <circle cx="84" cy="122" r="5.5" fill="#fff"/><ellipse cx="282" cy="128" rx="13" ry="3.5" fill="currentColor"/><path d="M282 126 V64" stroke="currentColor" stroke-width="1.6"/><path d="M282 64 L304 70 L282 76 Z" fill="var(--flag)"/>
          <text x="29" y="88" text-anchor="middle">phone</text><text x="84" y="108" text-anchor="middle">ball</text><text x="282" y="54" text-anchor="middle">cup</text></svg>
          <figcaption>Phone on the ground about a metre behind the ball, looking at the cup. Keep the whole roll in view.</figcaption>
        </figure>
        <div class="st-home-go">
          <button class="st-btn st-primary" data-go="film" type="button">Film a session</button>
          <button class="st-btn" data-go="upload" type="button">Upload a video</button>
        </div>
        <p class="st-home-note" data-note></p>
        ${rows ? `<section class="st-hist"><h3>Your sessions</h3><ul>${rows}</ul></section>` : ''}
        <button class="st-link" data-go="drills" type="button">Green-reading drills on 3D greens</button>
      </div>`;
    document.body.appendChild(root); requestAnimationFrame(() => root.classList.add('open'));
    const close = () => { root.classList.remove('open'); setTimeout(() => root.remove(), 380); };
    if (opts.filmNote) root.querySelector('[data-note]').textContent = opts.filmNote;
    root.querySelectorAll('[data-go]').forEach((b) => b.onclick = () => { const go = b.dataset.go; const fn = { film: opts.onFilm, upload: opts.onUpload, drills: opts.onDrills }[go]; if (go === 'drills') close(); if (fn) fn(close); });
    return { close };
  }

  H.studio = { analyse, open, record, outcome, patterns, home, remember, history };
})(typeof window !== 'undefined' ? window : globalThis);

/* Holed · studio.js
   Everything around a practice session: the home screen (drills, film / upload, your sessions), the analysis
   progress screen, and the report (each putt on the real video, its numbers, where every putt finished, what to
   work on, share). Look: golf scorecard and green book. Paper, turf, ink, one flag red. No game.
   H.studio.home(opts) · analyse(src, opts) · open(session, opts) · record(opts) · remember(session)          */
(function (G) {
  'use strict';
  const H = (G.Holed = G.Holed || {});
  const MPH = 2.23694, CUP_R = 5.4, BALL_R = 2.13; // cm

  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const sd = (a) => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
  const fmtDeg = (d) => (d == null ? '–' : Math.abs(d) < 0.05 ? '0.0°' : Math.abs(d).toFixed(1) + '° ' + (d > 0 ? 'L' : 'R'));
  const fmtPace = (f) => (f == null ? '–' : (f >= 0 ? '+' : '−') + Math.abs(f).toFixed(1) + ' ft');
  const fmtFt = (f) => (f == null ? '–' : Math.abs(f) < 0.25 ? 'dead weight' : Math.abs(f).toFixed(1) + ' ft ' + (f > 0 ? 'past' : 'short'));
  const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode */ } } };

  /* ---------------------------------------------------------------- drills */
  // Real coaching drills, scored from measured putts. They work on a mat or on a practice green.
  const LADDER = [3, 6, 9, 12];
  const DRILLS = [
    { id: 'free', name: 'Free practice', how: 'Any putts, any length. Every one measured.' },
    { id: 'gate', name: 'Start-line gate', how: '5 putts from 4 to 8 ft. Start each inside 1° of your line.', n: 5, unit: 'inside 1°', ok: (p) => p.startDeg != null && Math.abs(p.startDeg) <= 1 },
    { id: 'ladder', name: 'Pace ladder', how: 'No cup needed. Roll 4 putts to finish at 3, 6, 9 and 12 ft.', n: 4, unit: 'on distance', ok: (p, k) => { const t = LADDER[k % 4]; return p.rollFt != null && Math.abs(p.rollFt - t) <= 0.1 * t + 0.25; }, note: (p, k) => LADDER[k % 4] + ' ft: ' + (p.rollFt != null ? p.rollFt.toFixed(1) + ' ft' : '–') },
    { id: 'lag', name: 'Lag zone', how: 'From 15 ft or more. Finish past the cup by no more than 18 inches.', n: 5, unit: 'in the zone', ok: (p) => (p.atTarget && p.atTarget.drops) || (p.aheadFt != null && p.aheadFt >= 0 && p.aheadFt <= 1.5 && Math.abs(p.rightCm || 0) <= 30) },
    { id: 'tempo', name: 'Tempo 2 : 1', how: 'Back twice as long as through. Scores strokes from 1.8 to 2.3 : 1.', n: 5, unit: 'in rhythm', ok: (p) => !!p.tempo && p.tempo.ratio >= 1.8 && p.tempo.ratio <= 2.3 },
    { id: 'streak', name: 'Pressure streak', how: 'From 4 ft. Hole 5 in a row. A miss starts the count again.', n: 5, unit: 'in a row', streak: true, ok: (p) => !!(p.atTarget && p.atTarget.drops) },
  ];
  const drillById = (id) => DRILLS.find((d) => d.id === id) || DRILLS[0];
  function scoreDrill(d, s) {
    if (!d || !d.ok) return null;
    const hits = s.putts.map((p, k) => !!d.ok(p, k));
    let run = 0, best = 0; hits.forEach((h) => { run = h ? run + 1 : 0; best = Math.max(best, run); });
    const got = d.streak ? best : hits.filter(Boolean).length, need = d.n;
    const pass = got >= need;
    const line = got + ' of ' + (d.streak ? need : Math.max(need, s.putts.length)) + ' ' + d.unit;
    const verdict = pass ? 'Passed. Move back a foot next time.' : d.streak ? 'Best run ' + best + '. Keep going.' : (need - got) + ' more to pass.';
    return { hits, got, need, pass, line, verdict };
  }

  /* ---------------------------------------------------------------- words */
  function outcome(s, i) {
    if (H.share && H.share.outcome) return H.share.outcome(s, i);
    const p = s.putts[i], at = p.atTarget;
    if (at && at.drops) return { headline: 'Holed', sub: 'Start ' + fmtDeg(p.startDeg) + ', ' + fmtFt(p.aheadFt), tone: 'holed' };
    if (p.aheadFt != null && p.aheadFt < -0.3) return { headline: Math.abs(p.aheadFt).toFixed(1) + ' ft short', sub: 'Start ' + fmtDeg(p.startDeg), tone: 'miss' };
    if (at) return { headline: 'Missed ' + (at.offsetCm > 0 ? 'right' : 'left') + ', ' + Math.abs(at.offsetCm).toFixed(0) + ' cm', sub: fmtFt(p.aheadFt) + ', start ' + fmtDeg(p.startDeg), tone: 'miss' };
    return { headline: (p.v0 * MPH).toFixed(1) + ' mph', sub: 'Start ' + fmtDeg(p.startDeg), tone: 'miss' };
  }
  // What the session says: the pattern and the one thing to work on, with the key figure.
  function patterns(s) {
    const P = s.putts, out = [];
    const st = P.map((p) => p.startDeg).filter((x) => x != null), ah = P.map((p) => p.aheadFt).filter((x) => x != null);
    const mSt = mean(st), sSt = sd(st), mAh = mean(ah), sAh = sd(ah);
    if (ah.length >= 2) {
      if (sAh != null && sAh > 2) out.push(['Distance control', 'Finishes range from ' + fmtFt(Math.min(...ah)) + ' to ' + fmtFt(Math.max(...ah)) + '. Same stroke length, same speed: try the pace ladder.']);
      else if (mAh > 1.5) out.push(['Pace', 'Averaging ' + mAh.toFixed(1) + ' ft past. Good putts die 12 to 18 inches past the hole.']);
      else if (mAh < -0.4) out.push(['Pace', 'Averaging ' + Math.abs(mAh).toFixed(1) + ' ft short. A putt that stops short never drops.']);
      else out.push(['Pace', 'Averaging ' + fmtFt(mAh) + '. That is the speed that holes the most putts.']);
    }
    if (sSt != null) {
      if (sSt > 1.5) out.push(['Start line', 'Varies by ' + sSt.toFixed(1) + '° putt to putt. From 10 ft, 1° is about 5 cm at the hole: work on the face at impact before the read.']);
      else if (Math.abs(mSt) > 0.8) out.push(['Start line', 'Consistent, but ' + fmtDeg(mSt) + ' on average. Check your aim at address.']);
      else out.push(['Start line', 'Tight: within ' + sSt.toFixed(1) + '° of each other.']);
    }
    const tr = P.map((p) => p.tempo && p.tempo.ratio).filter(Boolean);
    if (tr.length >= 2) out.push(['Tempo', mean(tr).toFixed(1) + ' : 1' + (sd(tr) < 0.25 ? ', very repeatable.' : ', changing stroke to stroke.') + (mean(tr) > 2.4 ? ' A long, slow backswing: shorten it.' : '')]);
    return out;
  }

  /* ---------------------------------------------------------------- the top-down plot */
  // Every putt in green-book coordinates: right of the start-to-cup line and along it, in cm from the address.
  function plotData(s) {
    const P = s.putts.filter((p) => p.addrGround && p.ground && p.ground.length > 1);
    if (!P.length) return null;
    const A = [mean(P.map((p) => p.addrGround[0])), mean(P.map((p) => p.addrGround[1]))];
    let T = s.targetGround;
    if (!T) { const dx = mean(P.map((p) => p.ground[Math.min(10, p.ground.length - 1)][0] - p.addrGround[0])), dz = mean(P.map((p) => p.ground[Math.min(10, p.ground.length - 1)][1] - p.addrGround[1])), l = Math.hypot(dx, dz) || 1; T = [A[0] + (dx / l) * 3, A[1] + (dz / l) * 3]; }
    const L = Math.hypot(T[0] - A[0], T[1] - A[1]), ux = (T[0] - A[0]) / L, uz = (T[1] - A[1]) / L;
    const tf = (g) => [((g[0] - A[0]) * uz - (g[1] - A[1]) * ux) * 100, ((g[0] - A[0]) * ux + (g[1] - A[1]) * uz) * 100];
    const r1 = (v) => Math.round(v * 10) / 10;
    return {
      L: r1(L * 100), cup: !!s.targetGround,
      putts: P.map((p) => {
        let pts = p.ground.map(tf); while (pts.length > 2 && pts[pts.length - 1][1] < pts[pts.length - 2][1]) pts.pop(); const step = Math.max(1, Math.ceil(pts.length / 24)); pts = pts.filter((q, k) => k % step === 0 || k === pts.length - 1);
        const last = pts[pts.length - 1]; let fin = last, est = false;
        const made = !!(p.atTarget && p.atTarget.drops);
        if (made) fin = [0, L * 100];
        else if (p.stoppedBy !== 'rest' && p.aheadFt != null && s.targetGround) {
          const aF = L * 100 + p.aheadFt * 30.48;
          // carry on along the line it was rolling: from where it crossed the cup to where it was last seen
          const k = p.atTarget && last[1] > L * 100 + 10 ? (last[0] - p.atTarget.offsetCm) / (last[1] - L * 100) : last[0] / Math.max(1, last[1]);
          if (aF > last[1] + 3) { fin = [last[0] + Math.max(-0.5, Math.min(0.5, k)) * (aF - last[1]), aF]; est = true; }
        }
        return { n: s.putts.indexOf(p) + 1, made, est, pts: pts.map((q) => [r1(q[0]), r1(q[1])]), fin: [r1(fin[0]), r1(fin[1])] };
      }),
    };
  }
  function plotSvg(pd, aspect, sel) {
    if (!pd) return '';
    const Lc = pd.L; let a0 = Lc - 150, a1 = Lc + 50, half = 45;
    pd.putts.forEach((p) => { a1 = Math.max(a1, p.fin[1] + 28); half = Math.max(half, Math.abs(p.fin[0]) + 22); });
    let w = 2 * half, h = a1 - a0;
    if (w / h < aspect) w = h * aspect; else { const nh = w / aspect; a0 -= nh - h; h = nh; }
    const x0 = -w / 2, o = [];
    for (let a = Math.floor(a0 / 50) * 50, k = 0; a < a1; a += 50, k++) o.push(`<rect x="${x0}" y="${-(a + 50)}" width="${w}" height="50" fill="${Math.abs(Math.round(a / 50)) % 2 ? '#2b7636' : '#2e7d3a'}"/>`);
    if (pd.cup) o.push(`<circle cx="0" cy="${-Lc}" r="${CUP_R + 0.9}" fill="#fff"/><circle cx="0" cy="${-Lc}" r="${CUP_R}" fill="#0e1210"/>`);
    if (pd.cup && pd.putts.some((p) => p.made)) o.push(`<circle cx="0" cy="${-Lc}" r="${CUP_R + 4.5}" fill="none" stroke="#e8402a" stroke-width="1.6"/>`);
    const order = pd.putts.map((p, k) => k).sort((a, b) => (a === sel) - (b === sel));
    for (const k of order) {
      const p = pd.putts[k], on = k === sel || sel == null, pts = p.pts.map((q) => q[0] + ',' + -q[1]).join(' '), last = p.pts[p.pts.length - 1];
      const sw = k === sel ? 1.9 : 1.15, op = on ? 1 : 0.42;
      o.push(`<g opacity="${op}"><polyline points="${pts}" fill="none" stroke="#fff" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`);
      if (p.est) o.push(`<line x1="${last[0]}" y1="${-last[1]}" x2="${p.fin[0]}" y2="${-p.fin[1]}" stroke="#fff" stroke-width="${sw * 0.8}" stroke-dasharray="2.6 2.6" stroke-linecap="round"/>`);
      if (!p.made) o.push(`<circle cx="${p.fin[0]}" cy="${-p.fin[1]}" r="${BALL_R * 1.25}" fill="${p.est ? 'none' : '#fff'}" stroke="${k === sel ? '#e8402a' : '#fff'}" stroke-width="${k === sel ? 1.3 : 0.9}"/>`);
      o.push(`<text x="${p.fin[0] + (p.fin[0] >= 0 ? 4.5 : -4.5)}" y="${-p.fin[1] + 2.4}" text-anchor="${p.fin[0] >= 0 ? 'start' : 'end'}" font-size="7.2" font-weight="700" fill="#fff" font-family="Barlow Condensed, Arial Narrow, sans-serif">${p.n}</text></g>`);
    }
    const sx = x0 + w - 8 - 30.48, sy = -(a0 + 9);
    o.push(`<path d="M${sx} ${sy - 2}v2h30.48v-2" fill="none" stroke="#fff" stroke-width=".7"/><text x="${sx + 15.24}" y="${sy - 4}" text-anchor="middle" font-size="5.6" font-weight="600" fill="#fff" font-family="Barlow, sans-serif">1 ft</text>`);
    return `<svg viewBox="${x0} ${-a1} ${w} ${h}" preserveAspectRatio="xMidYMid slice" role="img" aria-label="Where each putt finished, seen from above">${o.join('')}</svg>`;
  }
  function mountPlot(box, pd, sel) {
    const draw = () => { const r = box.getBoundingClientRect(); if (r.width && r.height) box.querySelector('.st-plot').innerHTML = plotSvg(pd, r.width / r.height, sel()); };
    const ro = new ResizeObserver(draw); ro.observe(box); draw();
    return { draw, stop: () => ro.disconnect() };
  }
  // A real session from the user's mat, used until they have their own.
  const SAMPLE = { L: 325.3, cup: true, putts: [
    { n: 1, made: false, est: true, pts: [[0, 36], [2, 82], [3, 128], [5, 170], [6, 207], [10, 248], [13, 277], [16, 308], [20, 335], [25, 360], [29, 382], [32, 385]], fin: [48, 450] },
    { n: 2, made: false, est: true, pts: [[-1, 14], [-1, 56], [-1, 101], [0, 144], [1, 181], [2, 214], [3, 244], [6, 274], [9, 300], [13, 325], [18, 345], [23, 362], [24, 363]], fin: [36, 406] },
    { n: 3, made: false, est: true, pts: [[-2, 11], [-4, 56], [-6, 103], [-8, 149], [-10, 189], [-13, 226], [-15, 257], [-16, 288], [-18, 317], [-20, 346], [-20, 349]], fin: [-28, 447] },
    { n: 4, made: false, est: false, pts: [[1, 4], [-2, 42], [-4, 83], [-5, 119], [-7, 150], [-8, 176], [-9, 197], [-9, 213], [-9, 227], [-10, 236], [-9, 241], [-8, 243]], fin: [-8, 243] },
  ] };

  /* ---------------------------------------------------------------- history */
  const HIST = 'holed.sessions.v1';
  const history = () => store.get(HIST, []);
  function remember(s, drillId) {
    if (!s || !s.putts || !s.putts.length) return;
    const P = s.putts, st = P.map((p) => p.startDeg).filter((x) => x != null), ah = P.map((p) => p.aheadFt).filter((x) => x != null), tr = P.map((p) => p.tempo && p.tempo.ratio).filter(Boolean);
    const d = drillById(drillId), sc = scoreDrill(d, s);
    const row = { at: Date.now(), n: P.length, made: P.filter((p) => p.atTarget && p.atTarget.drops).length, mph: +(mean(P.map((p) => p.v0)) * MPH).toFixed(2),
      startSd: sd(st) != null ? +sd(st).toFixed(2) : null, paceFt: ah.length ? +mean(ah).toFixed(2) : null, tempo: tr.length ? +mean(tr).toFixed(2) : null,
      lengthFt: P[0].lengthFt ? +P[0].lengthFt.toFixed(1) : null, stimp: s.matStimp || null, mat: s.mat && s.mat.a0 ? { a0: s.mat.a0, k: s.mat.k } : null, drill: d.id, drillLine: sc ? sc.line : null, plot: plotData(s) };
    const h = history(); h.unshift(row); h.slice(3).forEach((r) => { delete r.plot; }); store.set(HIST, h.slice(0, 60));
  }

  /* ---------------------------------------------------------------- home */
  function home(opts = {}) {
    const root = el('section', 'studio st-home');
    const h = history(), last = h.find((r) => r.plot);
    const pd = last ? last.plot : SAMPLE, cap = last ? 'Last session · ' + last.n + ' putt' + (last.n === 1 ? '' : 's') + (last.lengthFt ? ' from ' + Math.round(last.lengthFt) + ' ft' : '') : 'Sample session · 4 putts from 11 ft on a mat';
    let drill = store.get('holed.drill', 'free');
    const when = (t) => { const days = Math.floor((Date.now() - t) / 864e5); return days < 1 ? 'Today' : days < 2 ? 'Yesterday' : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
    const rows = h.slice(0, 8).map((r) => `<tr><td>${when(r.at)}</td><td>${r.n}</td><td>${r.made ? '<i class="st-circ">' + r.made + '</i>' : '0'}</td><td>${r.startSd != null ? '±' + r.startSd.toFixed(1) + '°' : '–'}</td><td>${fmtPace(r.paceFt)}</td><td>${r.tempo != null ? r.tempo.toFixed(1) : '–'}</td></tr>`).join('');
    root.innerHTML = `
      <div class="st-field st-hero"><div class="st-plot"></div><p class="st-wm">HOLED</p><p class="st-cap">${cap}</p></div>
      <div class="st-paper">
        <p class="st-lede">Prop your phone low behind the ball with the cup in view. Holed measures the speed, start line, pace and tempo of every putt, on your mat or on the practice green.</p>
        <div class="st-go"><button class="st-b st-ink" data-go="film" type="button"><i class="st-rec"></i>Film putts</button><button class="st-b st-line" data-go="upload" type="button">Upload a video</button></div>
        <p class="st-note" data-note></p>
        <h2 class="st-h2">Practice</h2>
        <div class="st-drills" role="radiogroup" aria-label="Drill">${DRILLS.map((d) => `<button class="st-drill" role="radio" type="button" data-d="${d.id}" aria-checked="${d.id === drill}"><b>${d.name}</b><span>${d.how}</span></button>`).join('')}</div>
        ${rows ? `<h2 class="st-h2">Your sessions</h2><div class="st-scroll"><table class="st-card"><thead><tr><th>Date</th><th>Putts</th><th>Holed</th><th>Line</th><th>Pace</th><th>Tempo</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
        <details class="st-setup"><summary>How to set up the phone</summary>
          <svg viewBox="0 0 320 84" aria-hidden="true"><path d="M8 70H312" stroke="#0e1210" stroke-opacity=".3"/><rect x="20" y="40" width="12" height="28" rx="2.5" fill="none" stroke="#0e1210" stroke-width="2"/><path d="M33 50L58 44M33 60L58 66" stroke="#0e1210" stroke-opacity=".35"/><circle cx="82" cy="65" r="5" fill="#fff" stroke="#0e1210" stroke-width="1.5"/><path d="M90 66Q190 60 286 69" fill="none" stroke="#2e7d3a" stroke-width="2" stroke-dasharray="2 5"/><ellipse cx="292" cy="70" rx="12" ry="3" fill="#0e1210"/><path d="M292 68V18" stroke="#0e1210" stroke-width="1.5"/><path d="M292 18L312 23L292 28Z" fill="#e8402a"/></svg>
          <ol><li>Phone on the ground, about a metre behind the ball, lens at ball height or a little above.</li><li>Point it down your line so the cup sits in the top half of the picture and the whole roll stays in view.</li><li>Film as many putts as you like in one go. Holed finds each one.</li></ol>
        </details>
      </div>`;
    document.body.appendChild(root); void root.offsetWidth; root.classList.add('open');
    const plot = mountPlot(root.querySelector('.st-hero'), pd, () => null);
    const close = () => { plot.stop(); root.classList.remove('open'); setTimeout(() => root.remove(), 320); };
    if (opts.filmNote) root.querySelector('[data-note]').textContent = opts.filmNote;
    root.querySelectorAll('.st-drill').forEach((b) => b.onclick = () => { drill = b.dataset.d; store.set('holed.drill', drill); root.querySelectorAll('.st-drill').forEach((x) => x.setAttribute('aria-checked', String(x === b))); });
    root.querySelectorAll('[data-go]').forEach((b) => b.onclick = () => { const fn = { film: opts.onFilm, upload: opts.onUpload }[b.dataset.go]; if (fn) fn(close, drill); });
    return { close };
  }

  /* ---------------------------------------------------------------- progress */
  const STEPS = [['Looking for putts', 'Finding every putt'], ['Measuring putt', 'Following the ball'], ['Calibrating', 'Measuring the camera'], ['Finding the horizon', 'Finding the horizon'], ['Done', 'Writing your report']];
  async function analyse(src, opts = {}) {
    const root = el('section', 'studio st-busy');
    root.innerHTML = `<div class="st-field st-run"><p class="st-wm">HOLED</p><i class="st-hole"></i><i class="st-ball"></i></div>
      <div class="st-paper"><p class="st-pct">0<small>%</small></p><p class="st-now">Opening the video</p><ol class="st-steps">${STEPS.map(([, t]) => '<li>' + t + '</li>').join('')}</ol></div>`;
    document.body.appendChild(root); void root.offsetWidth; root.classList.add('open');
    const pct = root.querySelector('.st-pct'), now = root.querySelector('.st-now'), lis = [...root.querySelectorAll('.st-steps li')];
    let stage = 0;
    const onProgress = (f, label) => {
      root.style.setProperty('--p', f.toFixed(3)); pct.innerHTML = Math.round(f * 100) + '<small>%</small>'; if (label) now.textContent = label;
      const k = STEPS.findIndex(([key]) => label && label.indexOf(key) === 0); if (k > stage) stage = k;
      lis.forEach((li, i) => { li.className = i < stage ? 'done' : i === stage ? 'now' : ''; });
    };
    try { return await H.track.analyse(src, Object.assign({}, opts, { onProgress })); }
    finally { root.classList.add('sunk'); setTimeout(() => { root.classList.remove('open'); setTimeout(() => root.remove(), 320); }, 450); }
  }

  /* ---------------------------------------------------------------- report */
  function open(s, opts = {}) {
    const root = el('section', 'studio st-report'), n = s.putts.length;
    const d = drillById(opts.drill), sc = scoreDrill(d, s), pd = plotData(s), cam = s.camera || {};
    const made = s.putts.filter((p) => p.atTarget && p.atTarget.drops).length;
    const closest = s.putts.filter((p) => p.atTarget).map((p) => Math.abs(p.atTarget.offsetCm));
    const v = s.putts.map((p) => p.v0 * MPH), st = s.putts.map((p) => p.startDeg).filter((x) => x != null);
    root.innerHTML = `
      <div class="st-stage"><canvas class="st-canvas"></canvas><button class="st-pill st-back" type="button">Close</button><button class="st-pill st-again" type="button">Replay</button></div>
      <div class="st-holes" role="tablist"><span>Putt</span>${s.putts.map((p, i) => `<button type="button" role="tab" data-i="${i}" class="${(sc ? sc.hits[i] : p.atTarget && p.atTarget.drops) ? 'hit' : ''}"><b>${i + 1}</b></button>`).join('')}</div>
      <div class="st-paper">
        ${sc ? `<div class="st-drillres ${sc.pass ? 'pass' : ''}"><div><small>${d.name}</small><b>${sc.line}</b></div><span>${sc.verdict}</span></div>` : ''}
        <h1 class="st-result"></h1><p class="st-sub"></p>
        <div class="st-stats"></div>
        <div class="st-go"><button class="st-b st-ink" data-act="clip" type="button">Share clip</button><button class="st-b st-line" data-act="card" type="button">Save card</button></div>
        <button class="st-text" data-act="green" type="button">See this stroke on a sloped green</button>
      </div>
      ${pd ? `<div class="st-field st-where"><div class="st-plot"></div><p class="st-cap">Where they finished${pd.cup ? '' : ' (no cup found: lines run along your aim)'}. Hollow balls hit the end of the mat; shown where they would have stopped.</p></div>` : ''}
      <div class="st-paper">
        <h2 class="st-h2">What to work on</h2>
        <ol class="st-notes">${patterns(s).map(([k, t]) => `<li><b>${k}</b>${t}</li>`).join('')}</ol>
        <div class="st-scroll"><table class="st-card st-sum"><thead><tr><th>Putts</th><th>Holed</th><th>Closest</th><th>Speed ±</th><th>Line ±</th><th>Stimp</th></tr></thead>
          <tbody><tr><td>${n}</td><td>${made ? '<i class="st-circ">' + made + '</i>' : '0'}</td><td>${closest.length ? Math.min(...closest).toFixed(0) + ' cm' : '–'}</td><td>${sd(v) != null ? sd(v).toFixed(2) : '–'}</td><td>${sd(st) != null ? sd(st).toFixed(1) + '°' : '–'}</td><td>${s.matStimp ? s.matStimp.toFixed(1) : '–'}</td></tr></tbody></table></div>
        <button class="st-b st-line st-wide" data-act="all" type="button">Save session card</button>
        <p class="st-fine">Camera ${cam.heightM ? Math.round(cam.heightM * 100) + ' cm up, tilted ' + (cam.pitchDeg || 0).toFixed(1) + '° (from the ' + (cam.tiltFrom || 'ball sizes') + ')' : 'calibrated from the ball'}. ${cam.scaleKnown ? 'Scale set from your putt length.' : 'Distances within about 5%.'} Speed is the ball's rolling speed leaving the putter.</p>
      </div>`;
    document.body.appendChild(root); void root.offsetWidth; root.classList.add('open');
    const $ = (q) => root.querySelector(q), canvas = $('.st-canvas');
    const video = s.video.el || Object.assign(document.createElement('video'), { src: s.video.url || s.video.src, muted: true, playsInline: true });
    let cur = 0, pv = null;
    const plot = pd ? mountPlot($('.st-where'), pd, () => cur) : null;

    function fitCanvas() { const r = $('.st-stage').getBoundingClientRect(), dpr = Math.min(2, G.devicePixelRatio || 1); canvas.width = Math.round(r.width * dpr); canvas.height = Math.round(r.height * dpr); }
    function show(i) {
      cur = i; root.querySelectorAll('.st-holes button').forEach((b) => b.setAttribute('aria-selected', String(+b.dataset.i === i)));
      const p = s.putts[i], o = outcome(s, i), t = p.tempo;
      $('.st-result').textContent = o.headline.replace(' · ', ', '); $('.st-result').classList.toggle('holed', o.tone === 'holed');
      $('.st-sub').textContent = (sc && d.note ? d.note(p, i) + ' · ' : '') + (o.sub || '');
      $('.st-stats').innerHTML = [
        ['Speed', (p.v0 * MPH).toFixed(1), 'mph', p.v0.toFixed(2) + ' m/s'],
        ['Start line', fmtDeg(p.startDeg), '', p.atTarget ? Math.abs(p.atTarget.offsetCm).toFixed(0) + ' cm ' + (p.atTarget.offsetCm > 0 ? 'right' : 'left') + ' at the cup' : ''],
        ['Pace', fmtPace(p.aheadFt), '', p.roll10Ft ? p.roll10Ft.toFixed(1) + ' ft on a Stimp 10' : ''],
        ['Tempo', t ? t.ratio.toFixed(1) : '–', t ? ': 1' : '', t ? t.backMs + ' / ' + t.downMs + ' ms' : ''],
      ].map(([k, big, unit, small]) => `<div><small>${k}</small><b>${big}<em>${unit}</em></b><span>${small}</span></div>`).join('');
      if (plot) plot.draw();
      play();
    }
    function play() {
      if (pv && pv.stop) pv.stop(); fitCanvas();
      pv = H.share && H.share.preview ? H.share.preview(canvas, s, cur, { video }) : fallbackPreview(canvas, s, cur, video);
    }
    root.querySelectorAll('.st-holes button').forEach((b) => b.onclick = () => show(+b.dataset.i));
    $('.st-again').onclick = play;
    $('.st-back').onclick = () => close();
    root.querySelectorAll('[data-act]').forEach((b) => b.onclick = async () => {
      const act = b.dataset.act;
      if (act === 'green') { close('green'); if (opts.onReplay) opts.onReplay(s.putts.slice(cur).concat(s.putts.slice(0, cur)), s); return; }
      if (!H.share) { toastIn(root, 'Sharing is still loading. Try again in a moment.'); return; }
      const label = b.textContent; b.disabled = true;
      try {
        if (act === 'clip') {
          if (pv && pv.stop) pv.stop();
          const r = await H.share.renderClip(s, cur, { video, onProgress: (f) => { b.textContent = 'Making clip ' + Math.round(f * 100) + '%'; } });
          if (FRAMED) viewer(root, r.blob, 'video'); else await H.share.share(r.blob, 'holed-putt-' + (cur + 1) + (/mp4/.test(r.mime) ? '.mp4' : '.webm'), outcome(s, cur).headline + ' · measured with Holed');
        } else {
          const blob = await H.share.renderCard(s, act === 'all' ? 'all' : cur, { video });
          if (FRAMED) viewer(root, blob, 'image'); else await H.share.share(blob, act === 'all' ? 'holed-session.png' : 'holed-putt-' + (cur + 1) + '.png', 'Measured with Holed');
        }
      } catch (e) { toastIn(root, 'That did not work: ' + (e && e.message ? e.message : 'try again')); }
      b.textContent = label; b.disabled = false;
    });
    function close(why) { if (pv && pv.stop) pv.stop(); if (plot) plot.stop(); root.classList.remove('open'); G.removeEventListener('resize', onResize); setTimeout(() => root.remove(), 320); if (why !== 'green' && opts.onClose) opts.onClose(); }
    const onResize = () => play(); G.addEventListener('resize', onResize);
    show(0);
    return { close, show };
  }

  // Inside an embedding frame (a claude.ai link) downloads and the share sheet are blocked: show the result instead.
  const FRAMED = (() => { try { return G.self !== G.top; } catch (e) { return true; } })();
  function viewer(root, blob, kind) {
    const url = URL.createObjectURL(blob), v = el('div', 'st-viewer');
    v.innerHTML = (kind === 'image' ? '<img alt="Your putt card">' : '<video playsinline controls loop></video>') + '<p>' + (kind === 'image' ? 'Press and hold the card to save it.' : 'Saving clips works when Holed is opened on its own page.') + '</p><button class="st-b st-line" type="button">Done</button>';
    v.firstChild.src = url; root.appendChild(v);
    v.querySelector('button').onclick = () => { v.remove(); URL.revokeObjectURL(url); };
  }
  function toastIn(root, msg) { const t = el('div', 'st-toast', ''); t.textContent = msg; root.appendChild(t); setTimeout(() => t.remove(), 2800); }

  // Minimal tracer on the real frames, for when share.js is absent.
  function fallbackPreview(canvas, s, i, video) {
    const p = s.putts[i], g = canvas.getContext('2d'); let stopped = false, raf = 0;
    const t0 = Math.max(0, (p.tBack || p.tImpact) - 0.8), t1 = Math.min(s.video.duration, p.tRest + 0.8);
    const draw = () => {
      if (stopped) return;
      const W = canvas.width, Hh = canvas.height, vw = s.video.width, vh = s.video.height, k = Math.max(W / vw, Hh / vh), ox = (W - vw * k) / 2, oy = (Hh - vh * k) / 2;
      g.drawImage(video, ox, oy, vw * k, vh * k);
      const pts = p.path.filter((q) => q.t <= video.currentTime);
      if (pts.length > 1) { g.lineCap = 'round'; g.lineJoin = 'round'; for (const [w, c] of [[12, 'rgba(255,255,255,.2)'], [3.5, '#fff']]) { g.strokeStyle = c; g.lineWidth = w * (W / 540); g.beginPath(); pts.forEach((q, j) => (j ? g.lineTo(ox + q.x * k, oy + q.y * k) : g.moveTo(ox + q.x * k, oy + q.y * k))); g.stroke(); } }
      if (video.currentTime >= t1) { video.pause(); return; }
      raf = requestAnimationFrame(draw);
    };
    video.currentTime = t0; video.muted = true; video.play().then(() => { raf = requestAnimationFrame(draw); }).catch(() => {});
    return { stop() { stopped = true; cancelAnimationFrame(raf); video.pause(); } };
  }

  /* ---------------------------------------------------------------- record: the live putting monitor */
  // The camera runs, every putt is measured as it rolls (H.live), and the numbers land about half a second
  // after impact. Done opens the full report at once from those measurements; no waiting on a video analysis.
  async function record(opts = {}) {
    if (!(H.capture && H.capture.supported && H.capture.supported())) throw new Error('camera unavailable');
    const d = drillById(opts.drill);
    const root = el('section', 'studio st-camera');
    root.innerHTML = `<div class="st-cam"><video playsinline muted></video><div class="st-guide"></div></div>
      <div class="st-cam-top"><button class="st-pill st-back" type="button">Close</button><p class="st-cam-state">Starting camera</p><p class="st-cam-info"></p></div>
      <div class="st-mon" hidden><p class="st-mon-n"></p><div class="st-mon-grid"><div><small>Ball speed</small><b data-k="v">–</b></div><div><small>Start line</small><b data-k="s">–</b></div><div><small>Pace</small><b data-k="p">–</b></div></div><p class="st-mon-sub"></p></div>
      <div class="st-cam-bar"><p class="st-cam-tip">${d.id === 'free' ? 'Tap to start. Putt as many as you like; each one is measured as it rolls.' : d.name + ': ' + d.how}</p><button class="st-recbtn" type="button" aria-label="Start"><i></i></button><p class="st-cam-time">0:00</p></div>`;
    document.body.appendChild(root); void root.offsetWidth; root.classList.add('open');
    const $ = (q) => root.querySelector(q), video = $('video');
    if (H.capture.askMotion) { try { await H.capture.askMotion(); } catch (e) { /* tilt is optional */ } }
    let cam;
    try { cam = await H.capture.start(video, { onStatus: (m) => { $('.st-cam-state').textContent = m; } }); }
    catch (e) { root.remove(); throw e; }
    const inf = cam.info || {};
    $('.st-cam-info').textContent = [inf.frameRate ? Math.round(inf.frameRate) + ' fps' : '', inf.height ? Math.min(inf.width, inf.height) + 'p' : ''].filter(Boolean).join(' · ');
    $('.st-cam-state').textContent = 'Set up, then tap start';
    if (H.capture.guide) H.capture.guide($('.st-guide'), cam);
    let rec = false, tStart = 0, timer = 0, mon = null, t0 = 0, count = 0, pend = false;
    const done = (fn) => { clearInterval(timer); if (mon) mon.stop(); try { cam.close(); } catch (e) { /* closed */ } root.classList.remove('open'); setTimeout(() => root.remove(), 320); if (fn) fn(); };
    const show = (p, final) => {
      const box = $('.st-mon'); box.hidden = false; box.classList.toggle('holed', !!(p.atTarget && p.atTarget.drops));
      $('.st-mon-n').textContent = 'Putt ' + count + (final ? '' : ' · rolling');
      $('[data-k="v"]').innerHTML = (p.v0 * MPH).toFixed(1) + '<em>mph</em>';
      $('[data-k="s"]').textContent = fmtDeg(p.startDeg);
      $('[data-k="p"]').textContent = final ? fmtPace(p.aheadFt) : '…';
      $('.st-mon-sub').textContent = final ? (p.atTarget && p.atTarget.drops ? 'Holed' : p.atTarget ? 'Missed ' + (p.atTarget.offsetCm > 0 ? 'right' : 'left') + ', ' + Math.abs(p.atTarget.offsetCm).toFixed(0) + ' cm · ' + fmtFt(p.aheadFt) : fmtFt(p.aheadFt)) : '';
    };
    $('.st-back').onclick = () => done(opts.onClose);
    $('.st-recbtn').onclick = async () => {
      if (!rec) {
        rec = true; root.classList.add('recording'); cam.record(); tStart = Date.now(); t0 = performance.now();
        timer = setInterval(() => { const sec = Math.floor((Date.now() - tStart) / 1000); $('.st-cam-time').textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }, 250);
        if (H.live) {
          const last = history().find((r) => r.mat);
          mon = H.live.monitor(video, {
            lensMM: 26, tilt: () => cam.tilt(), mat: last ? last.mat : null,
            clock: (meta, now) => ((meta.captureTime || meta.expectedDisplayTime || now) - t0) / 1000,
            onEvent: (e) => {
              if (e.type === 'status') $('.st-cam-state').textContent = e.text === 'Set a ball' ? 'Looking for a ball' : e.text;
              if (e.type === 'launch') pend = true; // counted once it proves to be a real putt
              if ((e.type === 'fast' || e.type === 'putt') && pend) { count++; pend = false; }
              if (e.type === 'fast') show(e.putt, false);
              if (e.type === 'putt') show(e.putt, true);
            },
          });
        }
        return;
      }
      rec = false; root.classList.remove('recording');
      const live = mon ? mon.session() : null;
      const r = await cam.stop();
      done();
      const url = URL.createObjectURL(r.blob);
      let s;
      if (live && live.putts.length) s = Object.assign(live, { video: { url, width: r.width, height: r.height, duration: r.durationS, el: null } });
      else s = await analyse(url, { tiltDeg: r.tiltDeg, fps: r.fps }); // nothing caught live: fall back to the full video analysis
      if (!s.putts.length) { if (opts.onEmpty) opts.onEmpty(s); return; }
      remember(s, d.id); open(s, opts);
    };
  }

  H.studio = { analyse, open, record, outcome, patterns, home, remember, history, plotData, DRILLS, scoreDrill };
})(typeof window !== 'undefined' ? window : globalThis);

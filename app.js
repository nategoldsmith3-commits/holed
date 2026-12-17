/* Holed app: the one loop. Plan -> green -> putt (live mat, uploaded video or touch) -> verdict -> next. */
(function () {
  const H = (window.Holed = window.Holed || {});
  const $ = (id) => document.getElementById(id);
  const app = $('app');
  const FT = 0.3048;

  // ---------- saved state ----------
  const KEY = 'holed.v1';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { saved = {}; }
  const S = {
    kind: ['mixed', 'lag', 'makeable', 'length'].indexOf(saved.kind) >= 0 ? saved.kind : 'mixed', lengthFt: saved.lengthFt || 30,
    voice: saved.voice !== false, sound: saved.sound !== false,
    seed: saved.seed || ((Date.now() / 1000) | 0), n: 0,
    source: 'touch', history: [], cur: null, diag: null, shot: null, pending: null, queue: [], tracker: null, cam: null,
  };
  function persist() {
    try { localStorage.setItem(KEY, JSON.stringify({ kind: S.kind, lengthFt: S.lengthFt, voice: S.voice, sound: S.sound, seed: S.seed })); } catch (e) { /* private mode */ }
  }

  function bootError(msg) { const b = $('bootError'); b.textContent = msg; b.classList.add('on'); }
  if (!H.Engine || !H.physics || !H.levels || !H.coach || !H.plan) {
    bootError('Holed could not start: ' + ((H.loadErrors || []).join(', ') || 'a script failed to load') + '.');
    return;
  }

  // ---------- engine ----------
  const eng = new H.Engine($('view'), { onRest, onState });
  window.addEventListener('resize', () => eng.resize && eng.resize());
  if (H.sound && H.sound.setMuted) H.sound.setMuted(!S.sound);

  let unlocked = false;
  document.addEventListener('pointerdown', () => {
    if (unlocked) return; unlocked = true;
    if (H.sound && H.sound.unlock) H.sound.unlock();
    if (window.speechSynthesis) { try { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } catch (e) { /* no voice */ } }
  }, { capture: true });

  // ---------- voice ----------
  let voice = null;
  // The most human voice the device has. iOS and macOS ship "Premium" and "Enhanced" neural voices (Settings >
  // Accessibility > Spoken Content > Voices); Edge and Windows have "Natural" online voices; Chrome has Google voices.
  // Never the novelty or "Compact" voices, which are what make speech sound robotic.
  function voiceScore(v) {
    const n = v.name;
    if (/compact|eloquence|albert|bad news|bahh|bells|boing|bubbles|cellos|fred|good news|jester|junior|organ|ralph|superstar|trinoids|whisper|wobble|zarvox|grandma|grandpa|rocko|shelley|flo|reed|sandy/i.test(n)) return -1;
    let sc = 0;
    if (/premium/i.test(n)) sc += 60; else if (/enhanced/i.test(n)) sc += 45;
    if (/natural|neural|online/i.test(n)) sc += 50;
    if (/siri/i.test(n)) sc += 40;
    if (/^Google/i.test(n)) sc += 25;
    if (/Ava|Zoe|Evan|Nathan|Tom|Allison|Susan|Samantha|Daniel|Serena|Aria|Jenny|Guy|Libby|Ryan|Sonia/i.test(n)) sc += 8;
    if (/^en[-_](US|GB|AU|IE|CA)/i.test(v.lang)) sc += 5;
    if (!v.localService) sc += 2;
    return sc;
  }
  function pickVoice() {
    if (!window.speechSynthesis) return null;
    const vs = speechSynthesis.getVoices().filter((v) => /^en(-|_|$)/i.test(v.lang) && voiceScore(v) >= 0);
    vs.sort((a, b) => voiceScore(b) - voiceScore(a));
    return vs[0] || null;
  }
  if (window.speechSynthesis) speechSynthesis.onvoiceschanged = () => { voice = pickVoice(); };
  function speak(text) {
    if (!S.voice || !window.speechSynthesis || !text) return;
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      voice = voice || pickVoice(); if (voice) { u.voice = voice; u.lang = voice.lang; }
      u.rate = voice && voiceScore(voice) >= 40 ? 1.0 : 0.96; u.pitch = 1;
      speechSynthesis.speak(u);
    } catch (e) { /* speech blocked */ }
  }

  // ---------- small UI helpers ----------
  let toastT = 0;
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.classList.add('on');
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), ms || 2200);
  }
  function prompt(text) { $('coachText').textContent = text; $('coach').classList.toggle('on', !!text); }
  function promptFor() {
    if (S.queue.length) return 'Putt ' + S.queue.doneN + ' of ' + S.queue.total + ' · from your video';
    if (S.source === 'live') return S.tracker && S.tracker.ready ? 'Putt on your mat' : 'Place a ball on your mat';
    return 'Tap to aim · pull back to putt';
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  // ---------- the loop ----------
  let plan = H.plan.create({ kind: S.kind, lengthFt: S.lengthFt, seed: S.seed });
  function newPlan() { S.seed = (S.seed * 7 + 11) >>> 0; plan = H.plan.create({ kind: S.kind, lengthFt: S.lengthFt, seed: S.seed }); persist(); }

  function nextPutt() {
    closeCard();
    S.cur = plan.next(S.history); S.n++;
    eng.load(S.cur.hole, { from: S.cur.from });
    eng.input(S.source === 'touch' ? 'touch' : 'off');
    const hh = S.cur.hole, d = typeof hh.desc === 'object' && hh.desc ? hh.desc : {};
    // mini holes carry a sentence for desc and no length: measure tee to cup
    const lenFt = d.lengthFt || (hh.cup && S.cur.from ? Math.hypot(hh.cup[0] - S.cur.from[0], hh.cup[1] - S.cur.from[1]) / 0.3048 : 0);
    const parts = hh.kind === 'mini' ? ['', hh.tag || ''] : (S.cur.label || '').split(' · ');
    $('hudMeta').textContent = 'Putt ' + S.n + ' · ' + planName();
    $('hudName').textContent = S.cur.hole.name || 'Green';
    $('hudDist').textContent = Math.round(lenFt);
    $('hudRise').textContent = parts.slice(1).join(' · ');
    $('tcMeta').textContent = Math.round(lenFt) + ' ft';
    $('tcName').textContent = parts.slice(1).join(' · ') || S.cur.hole.name || '';
    const tc = $('titleCard'); tc.classList.remove('on'); void tc.offsetWidth; tc.classList.add('on');
    prompt(promptFor());
    playQueued();
  }

  function retry() {
    closeCard();
    if (eng.reset) eng.reset(); else eng.load(S.cur.hole, { from: S.cur.from });
    eng.input(S.source === 'touch' ? 'touch' : 'off');
    prompt(promptFor());
  }

  // a measured putt (live or from video): aim is where the green's aim spot points, plus the start error
  function playMeasured(p) {
    const from = S.cur.from, aim = (eng.getAim && eng.getAim()) || S.cur.hole.cup;
    const a = Math.atan2(aim[1] - from[1], aim[0] - from[0]);
    S.pending = { startErr: p.startErr || 0, startKnown: true, quality: p.quality };
    prompt('');
    eng.playPutt({ speed: p.v0, angle: a + (p.startErr || 0) });
  }

  function onState(st) {
    app.classList.toggle('rolling', st === 'rolling');
    if (st === 'rolling') prompt('');
    if (st === 'aim' && S.source !== 'touch') prompt(promptFor());
  }

  function onRest(r) {
    const pend = S.pending || { startErr: 0, startKnown: false };
    S.pending = null;
    const shot = { speed: r.shotSpeed, angle: r.shotAngle };
    const diag = H.coach.diagnose({
      hole: S.cur.hole, from: S.cur.from, aimSpot: r.aimSpot || S.cur.hole.cup, shot,
      result: { rest: r.rest, holed: r.holed }, startErr: pend.startErr, startKnown: pend.startKnown,
    });
    S.diag = diag; S.shot = shot;
    S.history.push(diag);
    if (diag.holed) celebrate(diag);
    setTimeout(() => openCard(diag), diag.holed ? 900 : 250);
    speak(diag.say);
  }

  // ---------- verdict card ----------
  function celebrate(diag) {
    const c = $('celebrate');
    $('celSub').textContent = diag.say.replace(/^Holed!\s*/, '');
    c.classList.remove('on'); void c.offsetWidth; c.classList.add('on');
    setTimeout(() => c.classList.remove('on'), 1500);
  }

  function verdictHtml(v) {
    const m = /^([\d½.]+)(°|\s?ft|\s?in|\s?cups?)?\s*(.*)$/.exec(v);
    if (!m) return esc(v);
    return '<b>' + esc(m[1]) + '</b>' + (m[2] ? '<span class="u">' + esc(m[2].trim()) + '</span>' : '') + (m[3] ? '<span class="w">' + esc(m[3]) + '</span>' : '');
  }

  function openCard(diag) {
    const head = $('cardHead');
    const lead = diag.holed ? 'holed' : diag.lead;
    head.className = 'headline t-' + ({ read: 'read', start: 'read', pace: 'pace', holed: 'holed' }[lead] || 'close');
    head.textContent = { read: 'Read', start: 'Start line', pace: 'Pace', holed: 'Holed' }[lead] || 'Unlucky';

    const ses = H.coach.session(S.history);
    const sg = ses.sg;
    $('acc').innerHTML = '<span class="acc-item"><em>Made</em><b>' + ses.made + '<small>/' + ses.putts + '</small></b></span>' +
      '<span class="acc-item"><em>SG</em><b>' + (sg >= 0 ? '+' : '−') + Math.abs(sg).toFixed(1) + '</b></span>';

    const rows = diag.rows.filter((r) => r.k !== 'start' || diag.ctx.startKnown);
    $('rows').innerHTML = diag.holed
      ? '<div class="row" data-tone="perfect"><div class="verdict big-holed">Holed</div></div>' +
        rows.filter((r) => r.k === 'pace').map(rowHtml).join('')
      : rows.map(rowHtml).join('');
    function rowHtml(r) {
      const tone = r.good ? 'perfect' : r.lead ? 'bad' : 'off';
      return '<div class="row' + (r.lead ? ' lead' : '') + '" data-tone="' + tone + '"><div class="row-label"><i></i>' + esc(r.label) + '</div><div class="verdict">' + verdictHtml(r.value) + '</div></div>';
    }

    $('sketch').innerHTML = sketchSvg(diag);
    const ins = H.coach.insights(S.history);
    $('insightText').textContent = ins.length ? ins[0].text : '';
    $('insight').classList.toggle('on', !!ins.length);

    const hole = S.cur.hole, from = S.cur.from;
    let slope = 0;
    try { const g = H.physics.grad(H.physics.createWorld(hole), hole.cup[0], hole.cup[1]); slope = Math.hypot(g[0], g[1]) * 100; } catch (e) { slope = Math.abs((hole.desc && hole.desc.uphillPct) || 0); }
    $('slopeNum').textContent = slope.toFixed(1);
    $('btnGhost').classList.remove('playing');
    $('nextLabel').textContent = S.queue.length ? 'Next putt' : 'Next';
    $('card').classList.add('open');
    app.classList.add('carded');
    void from;
  }
  function closeCard() { $('card').classList.remove('open'); app.classList.remove('carded'); if (eng.rain) eng.rain(false); }

  function sketchSvg(diag) {
    const P = H.physics, hole = S.cur.hole, from = S.cur.from, cup = hole.cup;
    let you = [], ref = [];
    try { you = P.simulate(hole, from, S.shot.speed, S.shot.angle, 40).path || []; } catch (e) { you = []; }
    try { if (diag.ideal) ref = P.simulate(hole, from, diag.ideal.speed, diag.ideal.angle, 40).path || []; } catch (e) { ref = []; }
    const th = Math.atan2(cup[1] - from[1], cup[0] - from[0]), c = Math.cos(Math.PI / 2 - th), s = Math.sin(Math.PI / 2 - th);
    const tf = (p) => { const x = p[0] - from[0], y = p[1] - from[1]; return [x * c - y * s, x * s + y * c]; };
    const ys = you.filter((_, i) => i % 6 === 0).map(tf), rs = ref.filter((_, i) => i % 6 === 0).map(tf);
    if (you.length) ys.push(tf(you[you.length - 1]));
    const cp = tf(cup), pts = ys.concat(rs, [[0, 0], cp]);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of pts) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
    const W = 108, Hh = 148, pad = 16;
    const k = Math.min((W - 2 * pad) / Math.max(0.3, x1 - x0), (Hh - 2 * pad) / Math.max(0.3, y1 - y0));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const m = (p) => [(W / 2 + (p[0] - cx) * k).toFixed(1), (Hh / 2 - (p[1] - cy) * k).toFixed(1)];
    const d = (arr) => arr.length ? 'M' + arr.map((p) => m(p).join(' ')).join('L') : '';
    const restP = ys.length ? m(ys[ys.length - 1]) : m([0, 0]);
    const cupP = m(cp), fromP = m([0, 0]);
    return '<svg viewBox="0 0 ' + W + ' ' + Hh + '" aria-hidden="true">' +
      '<path class="sk-ref" d="' + d(rs) + '"/>' +
      '<path class="sk-you" pathLength="1" d="' + d(ys) + '"/>' +
      '<circle cx="' + cupP[0] + '" cy="' + cupP[1] + '" r="5.2" fill="#13201a"/>' +
      '<circle cx="' + fromP[0] + '" cy="' + fromP[1] + '" r="3" fill="rgba(19,32,26,.35)"/>' +
      (diag.holed ? '' : '<circle class="sk-pulse" cx="' + restP[0] + '" cy="' + restP[1] + '" r="6" fill="none" stroke="#13201a" stroke-width="1.5"/>' +
        '<circle class="sk-rest" cx="' + restP[0] + '" cy="' + restP[1] + '" r="4.2" fill="#fff" stroke="#13201a" stroke-width="1.6"/>') +
      '</svg>';
  }

  $('btnNext').onclick = () => nextPutt();
  $('btnRetry').onclick = () => retry();
  $('btnGhost').onclick = () => {
    if (!S.diag || !S.diag.ideal) return;
    $('btnGhost').classList.add('playing');
    if (eng.ghost) eng.ghost(S.diag.ideal);
    if (eng.rain) eng.rain(true);
    closeCardSoft();
  };
  function closeCardSoft() { $('card').classList.remove('open'); setTimeout(() => { if (S.diag) $('card').classList.add('open'); }, 4200); }

  // ---------- rain (free after a putt; a hint before) ----------
  let raining = false;
  $('btnRain').onclick = () => {
    raining = !raining;
    $('btnRain').setAttribute('aria-pressed', String(raining));
    if (eng.rain) eng.rain(raining);
  };

  // ---------- settings ----------
  function setSeg(key, v) { document.querySelectorAll('.seg[data-key="' + key + '"] button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === v))); }
  setSeg('voice', S.voice ? 'on' : 'off'); setSeg('sound', S.sound ? 'on' : 'off');
  document.querySelectorAll('.seg button').forEach((b) => b.onclick = () => {
    const key = b.parentElement.dataset.key, on = b.dataset.v === 'on';
    if (key === 'voice') { S.voice = on; if (!on && window.speechSynthesis) speechSynthesis.cancel(); }
    if (key === 'sound') { S.sound = on; if (H.sound && H.sound.setMuted) H.sound.setMuted(!on); }
    setSeg(key, b.dataset.v); persist();
  });
  $('btnSettings').onclick = () => {
    const o = !$('settings').classList.contains('open');
    $('settings').classList.toggle('open', o); $('btnSettings').setAttribute('aria-expanded', String(o));
  };
  $('btnReset').onclick = () => {
    const b = $('btnReset');
    if (!b.classList.contains('armed')) { b.classList.add('armed'); b.textContent = 'Tap again to reset'; setTimeout(() => { b.classList.remove('armed'); b.textContent = 'Reset stats'; }, 2500); return; }
    S.history = []; S.n = 0; b.classList.remove('armed'); b.textContent = 'Reset stats'; toast('Stats reset');
  };

  // ---------- plan sheet ----------
  const NAMES = { mixed: 'Mixed', lag: 'Lag', makeable: 'Makeable', length: 'Length' };
  function planName() { return S.kind === 'length' ? S.lengthFt + ' ft' : NAMES[S.kind]; }
  function syncPlanUI() {
    $('planName').textContent = planName();
    document.querySelectorAll('#planSheet .opt').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.kind === S.kind)));
    $('lenBox').classList.toggle('on', S.kind === 'length');
    $('lenVal').textContent = S.lengthFt; $('lenRange').value = S.lengthFt;
  }
  function openSheet(id) { closeSheets(); $(id).classList.add('open'); app.classList.add('sheeted'); }
  function closeSheets() { document.querySelectorAll('.sheet').forEach((s) => s.classList.remove('open')); app.classList.remove('sheeted'); }
  $('btnPlan').onclick = () => { syncPlanUI(); openSheet('planSheet'); };
  document.querySelectorAll('#planSheet .opt').forEach((b) => b.onclick = () => { S.kind = b.dataset.kind; syncPlanUI(); });
  $('lenRange').oninput = (e) => { S.lengthFt = +e.target.value; $('lenVal').textContent = S.lengthFt; };
  $('planGo').onclick = () => { closeSheets(); newPlan(); syncPlanUI(); nextPutt(); };
  document.querySelectorAll('.sheet .sheet-x').forEach((b) => b.onclick = closeSheets);

  // ---------- sources: touch, upload, live ----------
  const pp = document.permissionsPolicy || document.featurePolicy;
  const camPolicy = !pp || !pp.allowsFeature || pp.allowsFeature('camera');
  const recOK = () => !!(H.studio && H.capture && H.capture.supported && H.capture.supported()) && camPolicy;
  const camOK = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && camPolicy && (recOK() || !!(H.vision && H.vision.camera));
  if (!camOK) { $('srcLive').disabled = true; $('srcLiveSub').textContent = 'Open on your phone’s browser'; }
  if (!(H.studio && H.track)) { $('srcFile').disabled = true; $('srcFileSub').textContent = 'Coming soon'; }
  // the report's "Play it on a green": the measured strokes, replayed on the current virtual hole
  function replayOnGreen(putts) {
    const q = putts.map((p) => ({ v0: p.v0Sim || p.v0, startErr: ((p.startDeg || 0) * Math.PI) / 180, quality: p.quality }));
    S.source = 'file'; S.queue = q; S.queue.total = q.length; S.queue.doneN = 0; syncSrcUI();
    toast(q.length === 1 ? 'Your putt, on this green' : 'Your ' + q.length + ' putts, on this green'); nextPutt();
  }
  function noPutts(s) { toast((s && s.notes && s.notes[s.notes.length - 1]) || 'No putts found. Film from low behind the ball with the cup in view.', 5000); }
  function syncSrcUI() { document.querySelectorAll('#srcSheet .opt').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.src === S.source))); $('matName').textContent = { touch: 'Touch', live: 'Live', file: 'Video' }[S.source] || 'Touch'; }
  $('btnMat').onclick = () => { syncSrcUI(); openSheet('srcSheet'); };
  $('srcTouch').onclick = () => { stopLive(); S.source = 'touch'; S.queue = []; closeSheets(); syncSrcUI(); eng.input('touch'); prompt(promptFor()); };
  $('srcFile').onclick = () => $('fileIn').click();
  $('fileIn').onchange = async (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (!f) return;
    closeSheets(); stopLive(); closeHome();
    try {
      const ses = await H.studio.analyse(URL.createObjectURL(f));
      if (!ses.putts.length) { noPutts(ses); showHome(); return; }
      H.studio.remember(ses, S.drill); H.studio.open(ses, { drill: S.drill, onReplay: replayOnGreen, onClose: showHome });
    } catch (err) { toast('Could not read that video', 4000); showHome(); }
  };
  function playQueued() {
    if (S.source !== 'file' || !S.queue.length) return;
    const p = S.queue.shift(); S.queue.doneN = (S.queue.doneN || 0) + 1;
    setTimeout(() => playMeasured(p), 1400);
    if (!S.queue.length) { S.source = 'touch'; syncSrcUI(); }
  }

  $('srcLive').onclick = async () => {
    closeSheets();
    if (recOK()) {
      stopLive();
      try { await H.studio.record({ drill: S.drill, onReplay: replayOnGreen, onEmpty: (s) => { noPutts(s); showHome(); }, onClose: showHome }); }
      catch (err) { toast('Camera blocked here. Open Holed in your phone’s browser over https.', 4500); showHome(); }
      return;
    }
    try {
      const src = await H.vision.camera({ fps: 60 });
      S.cam = src; S.source = 'live'; S.queue = [];
      const mt = new H.vision.MatTracker({ width: src.width, height: src.height });
      S.tracker = mt; mt.ready = false;
      const th = $('thumb'); th.innerHTML = ''; src.el.muted = true; src.el.playsInline = true; th.appendChild(src.el);
      const oc = document.createElement('canvas'); oc.width = 256; oc.height = 192; th.appendChild(oc);
      const octx = oc.getContext('2d');
      th.classList.add('on'); eng.input('off'); syncSrcUI(); prompt('Finding your mat');
      let calibrated = false, k = 0;
      src.onFrame((frame, t) => {
        if (!calibrated && (k++ % 10 === 0)) {
          const c = mt.calibrate(frame, {});
          calibrated = !!(c && c.ok);
          if (!calibrated) prompt((c && c.why) || 'Finding your mat');
          else prompt('Place a ball on your mat');
        }
        if (!calibrated) return;
        const evs = mt.push(frame, t) || [];
        for (const ev of evs) {
          if (ev.type === 'ready') { mt.ready = true; th.classList.add('ready'); if (!$('card').classList.contains('open')) prompt('Putt on your mat'); }
          if (ev.type === 'moving') { mt.ready = false; th.classList.remove('ready'); }
          if (ev.type === 'putt') {
            if ($('card').classList.contains('open')) nextPutt();   // putting again = next putt
            playMeasured(ev.putt);
          }
          if (ev.type === 'lost') toast('Lost the ball', 1500);
        }
        if (mt.overlay) { octx.clearRect(0, 0, oc.width, oc.height); mt.overlay(octx, oc.width / src.width); }
      });
      src.start();
    } catch (err) {
      toast('Camera blocked here. Open Holed in your phone’s browser.', 4000);
      S.source = 'touch'; syncSrcUI(); eng.input('touch');
    }
  };
  function stopLive() { if (S.cam) { try { S.cam.stop(); } catch (e) { /* gone */ } } S.cam = null; S.tracker = null; $('thumb').classList.remove('on', 'ready'); $('thumb').innerHTML = ''; }
  $('thumb').onclick = () => { syncSrcUI(); openSheet('srcSheet'); };

  // ---------- go ----------
  syncPlanUI(); syncSrcUI();
  nextPutt();
  // practice first: open on the home screen (film / upload / past sessions); the 3D greens sit behind it
  // the drill picked on the home screen scores the next session
  S.drill = 'free';
  function closeHome() { if (S.home) { S.home.close(); S.home = null; } }
  function showHome() {
    if (!H.studio || /(^|[?&])nohome(=|&|$)/.test(location.search.slice(1))) return;
    closeHome();
    S.home = H.studio.home({
      filmNote: recOK() ? '' : 'Filming in the app needs your phone’s browser over https. Upload works everywhere.',
      onFilm: (close, drill) => { S.drill = drill; if (!recOK()) { toast('Open Holed on your phone to film. Or upload a video.', 3500); return; } closeHome(); $('srcLive').onclick(); },
      onUpload: (close, drill) => { S.drill = drill; $('fileIn').click(); },
    });
  }
  showHome();
  H.app = { S, eng, nextPutt, playMeasured, replayOnGreen, showHome };
})();

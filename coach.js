/* Holed coach: splits every putt into READ, START and PACE, in golfer language.
   Headless-safe (runs in jsc). Needs Holed.physics (simulate, solve, solveAt). */
(function () {
  const H = (globalThis.Holed = globalThis.Holed || {});
  const CUP_W = 0.108, HALF_CUP = 0.054, FT = 0.3048, IN = 0.0254, PAST = 0.4318;
  const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

  // ---- words ---------------------------------------------------------------------------------
  const W = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const num = (n) => (n <= 10 && Number.isInteger(n) ? W[n] : String(n));
  function halves(x, one, many, aOne) {           // 1.5 -> "a cup and a half"
    const h = Math.round(x * 2) / 2;
    if (h <= 0) return 'a touch';
    if (h === 0.5) return 'half ' + (aOne || 'a') + ' ' + one;
    const whole = Math.floor(h), half = h - whole > 0;
    if (whole === 1) return (aOne || 'a') + ' ' + one + (half ? ' and a half' : '');
    if (whole > 6) return Math.round(x) + ' ' + many;
    return num(whole) + (half ? ' and a half' : '') + ' ' + many;
  }
  const cupsWords = (c) => halves(Math.abs(c), 'cup', 'cups');
  const degWords = (d) => halves(Math.abs(d), 'degree', 'degrees');
  function feetWords(ft) {
    ft = Math.abs(ft);
    if (ft < 0.95) { const i = Math.max(1, Math.round(ft * 12)); return i === 1 ? 'an inch' : num(i) + ' inches'; }
    if (ft > 10) return Math.round(ft) + ' feet';
    return halves(ft, 'foot', 'feet');
  }
  // short display strings for the card
  function halfStr(x) { const h = Math.round(Math.abs(x) * 2) / 2, w = Math.floor(h); return (w ? w : '') + (h - w ? '½' : '') || '0'; }
  function ftStr(ft) { ft = Math.abs(ft); return ft < 1 ? Math.max(1, Math.round(ft * 12)) + ' in' : (ft >= 10 ? Math.round(ft) : halfStr(ft)) + ' ft'; }

  // ---- pace tolerance (feet past the hole) --------------------------------------------------
  // 17 in past is ideal. Good: from just reaching the hole on short putts, to a few feet by on lags.
  function paceBand(lengthFt) {
    const ideal = PAST / FT;
    return { lo: ideal - (1.0 + 0.04 * lengthFt), hi: ideal + (1.5 + 0.04 * lengthFt) };
  }

  // signed distance past the cup of a roll with no cup in the way (+ long, - short)
  function pastOf(path, rest, cup) {
    let best = 1e9, bi = 0;
    for (let i = 0; i < path.length; i++) {
      const d = Math.hypot(path[i][0] - cup[0], path[i][1] - cup[1]);
      if (d < best) { best = d; bi = i; }
    }
    const dist = Math.hypot(rest[0] - cup[0], rest[1] - cup[1]);
    if (bi >= path.length - 2) return -dist;               // never got there
    const j = Math.min(path.length - 1, bi + 1);
    const vx = path[j][0] - path[bi][0], vy = path[j][1] - path[bi][1];
    return (rest[0] - cup[0]) * vx + (rest[1] - cup[1]) * vy >= 0 ? dist : -dist;
  }

  // ---- strokes gained baseline -------------------------------------------------------------
  // Expected putts to hole out from a distance (ft), PGA Tour baseline, approximated from
  // M. Broadie, "Every Shot Counts" (2014), putting tables. Used only for a session score.
  const SG_T = [[0, 1], [1, 1.0], [2, 1.01], [3, 1.04], [4, 1.13], [5, 1.23], [6, 1.34], [7, 1.42], [8, 1.5], [10, 1.61],
    [15, 1.78], [20, 1.87], [30, 1.98], [40, 2.06], [50, 2.14], [60, 2.21], [90, 2.4]];
  function expPutts(ft) {
    if (ft <= 0) return 0;
    for (let i = 1; i < SG_T.length; i++) {
      if (ft <= SG_T[i][0]) { const a = SG_T[i - 1], b = SG_T[i]; return a[1] + ((b[1] - a[1]) * (ft - a[0])) / (b[0] - a[0]); }
    }
    return SG_T[SG_T.length - 1][1];
  }

  // ---- diagnose one putt ----------------------------------------------------------------------
  function diagnose(o) {
    const ph = H.physics;
    const hole = o.hole, from = o.from || hole.from || hole.tee, cup = hole.cup;
    const speed = o.shot.speed, startErr = o.startErr || 0;
    const dx = cup[0] - from[0], dy = cup[1] - from[1], d = Math.hypot(dx, dy), th = Math.atan2(dy, dx);
    const lengthFt = d / FT;
    const aimSpot = o.aimSpot || cup;
    const aim = Math.atan2(aimSpot[1] - from[1], aimSpot[0] - from[0]);
    const shotAngle = o.shot.angle != null ? o.shot.angle : aim + startErr;
    const holed = !!(o.result && o.result.holed);
    const rest = (o.result && o.result.rest) || null;

    const ideal = ph.solve(hole, from);
    const atS = ph.solveAt(hole, from, speed);
    const need = (atS || ideal).angle;

    // READ: your aim vs the line that holes it at your speed
    const readErr = wrap(aim - need);                       // + = aimed left of the needed line
    const readCups = (d * Math.tan(readErr)) / CUP_W;
    const breakCups = (d * Math.tan(wrap(need - th))) / CUP_W; // + = aim left of the hole (breaks right)
    const straight = Math.abs(breakCups) < 0.5;
    let readV = 'good';
    if (Math.abs(readCups) > 0.5) readV = straight ? (readCups > 0 ? 'left' : 'right') : (readCups * breakCups > 0 ? 'high' : 'low');

    // START: where it started vs where you aimed
    const startDeg = (startErr * 180) / Math.PI;
    const startIn = (d * Math.tan(startErr)) / IN;
    const startV = Math.abs(startDeg) <= 0.5 ? 'good' : startDeg > 0 ? 'left' : 'right';

    // PACE: your speed on the right line, no cup in the way
    const pr = ph.simulate(hole, from, speed, need, 40, { noCup: true });
    const past = pastOf(pr.path || [[from[0], from[1], 0], [pr.rest[0], pr.rest[1], 1]], pr.rest, cup);
    const pastFt = past / FT;
    const band = paceBand(lengthFt);
    const paceV = pastFt < band.lo ? 'short' : pastFt > band.hi ? 'long' : 'good';
    const paceErrFt = pastFt < band.lo ? pastFt - band.lo : pastFt > band.hi ? pastFt - band.hi : 0;
    const paceDecided = !atS;

    // LEAD: the error that cost the most, each scaled by what it takes to miss
    let lead = null;
    if (!holed) {
      const sc = {
        read: readV === 'good' ? 0 : (Math.abs(readCups) * CUP_W) / HALF_CUP,
        start: startV === 'good' ? 0 : Math.abs(d * Math.tan(startErr)) / HALF_CUP,
        pace: paceV === 'good' ? 0 : (Math.abs(paceErrFt) / Math.max(1, band.hi - band.lo)) * 4 + (paceDecided ? 3 : 0),
      };
      let m = 0;
      for (const k in sc) if (sc[k] > m) { m = sc[k]; lead = k; }
    }

    // words
    const readSay = readV === 'good' ? 'Good read.'
      : readV === 'high' ? 'You played ' + cupsWords(readCups) + ' too much break.'
      : readV === 'low' ? 'You under-read it by ' + cupsWords(readCups) + '.'
      : 'You aimed ' + cupsWords(readCups) + ' ' + readV + '.';
    const startSay = startV === 'good' ? 'Started on line.' : 'It started ' + degWords(startDeg) + ' ' + startV + '.';
    let paceSay;
    const Ft = feetWords(pastFt).replace(/^./, (c) => c.toUpperCase());
    if (paceV === 'good') paceSay = 'Pace perfect.';
    else if (pastFt < 0) paceSay = Ft + ' short.';
    else paceSay = (paceDecided ? 'Too firm to drop. ' : '') + Ft + ' long.';

    let say;
    if (holed) {
      const by = pastFt;
      say = 'Holed! ' + (by < 0.5 ? 'Dead weight.' : by > band.hi ? 'A bit firm. It would have gone ' + feetWords(by) + ' by.' : 'Perfect pace.');
    } else {
      const parts = { read: readSay, start: startSay, pace: paceSay };
      const order = lead ? [lead].concat(['read', 'start', 'pace'].filter((k) => k !== lead)) : ['read', 'start', 'pace'];
      const showStart = o.startKnown !== false;          // touch putts have no start error to report
      say = order.filter((k) => k !== 'start' || showStart).map((k) => parts[k]).join(' ');
    }

    const rows = [
      { k: 'read', label: 'Read', good: readV === 'good',
        value: readV === 'good' ? 'Perfect' : readV === 'high' ? halfStr(readCups) + ' cups high' : readV === 'low' ? halfStr(readCups) + ' cups low' : halfStr(readCups) + ' cups ' + readV },
      { k: 'start', label: 'Start', good: startV === 'good',
        value: startV === 'good' ? 'On line' : (Math.round(Math.abs(startDeg) * 10) / 10) + '° ' + startV },
      { k: 'pace', label: 'Pace', good: paceV === 'good',
        value: holed ? (pastFt < 0.5 ? 'Dead weight' : ftStr(pastFt) + ' by') : (paceV === 'good' ? 'Perfect · ' : '') + ftStr(pastFt) + (pastFt < 0 ? ' short' : ' past') },
    ].map((r) => Object.assign(r, { lead: r.k === lead }));
    for (const r of rows) r.value = r.value.replace(/^1 cups/, '1 cup').replace(/^½ cups/, '½ cup');

    const leaveFt = holed ? 0 : rest ? Math.hypot(rest[0] - cup[0], rest[1] - cup[1]) / FT : Math.abs(pastFt);
    const sg = expPutts(lengthFt) - 1 - (holed ? 0 : expPutts(leaveFt));

    return {
      holed, lead, say, rows,
      read: { cups: readCups, verdict: readV, neededCups: breakCups, playedCups: breakCups + readCups },
      start: { deg: startDeg, inAtHole: startIn, verdict: startV },
      pace: { ft: pastFt, verdict: paceV, errFt: paceErrFt, band, decided: paceDecided },
      ideal, atSpeed: atS, lengthFt, leaveFt, sg,
      ctx: { lengthFt, uphillPct: (hole.desc && hole.desc.uphillPct) || 0, breakDir: (hole.desc && hole.desc.breakDir) || (straight ? 'straight' : breakCups > 0 ? 'right' : 'left'), startKnown: o.startKnown !== false },
      line1: rows[0].label + ': ' + rows[0].value, line2: rows[1].label + ': ' + rows[1].value, line3: rows[2].label + ': ' + rows[2].value,
    };
  }

  // ---- insights over a session -------------------------------------------------------------
  const mean = (a) => a.reduce((s, x) => s + x, 0) / Math.max(1, a.length);
  const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / Math.max(1, a.length - 1)); };

  function insights(history) {
    const out = [];
    const n = history.length;
    if (n < 5) return out;
    const misses = history.filter((h) => !h.holed && h.lead);
    if (misses.length >= 4) {
      const c = { read: 0, start: 0, pace: 0 };
      for (const m of misses) c[m.lead]++;
      const top = Object.keys(c).sort((a, b) => c[b] - c[a])[0];
      if (c[top] / misses.length >= 0.6) {
        const other = top === 'pace' ? 'line' : 'pace';
        out.push({ text: 'Your misses are ' + (top === 'start' ? 'start line' : top) + ', not ' + other + '. ' + c[top] + ' of ' + misses.length + '.', weight: c[top] / misses.length });
      }
    }
    const st = history.filter((h) => h.ctx.startKnown).map((h) => h.start.deg);
    if (st.length >= 5) {
      const m = mean(st), se = sd(st) / Math.sqrt(st.length);
      if (Math.abs(m) >= 0.4 && Math.abs(m) > 2 * se) out.push({ text: 'You start it ' + (m > 0 ? 'left' : 'right') + ': ' + (Math.round(Math.abs(m) * 10) / 10) + '° on average.', weight: Math.min(1, Math.abs(m) / 1.5) });
    }
    for (const dir of ['left', 'right']) {
      const hs = history.filter((h) => h.ctx.breakDir === dir && Math.abs(h.read.neededCups) >= 1);
      if (hs.length < 3) continue;
      // signed toward "under-read": low = negative
      const s = hs.map((h) => (h.read.cups * Math.sign(h.read.neededCups)));
      const m = mean(s);
      if (Math.abs(m) >= 0.75) {
        const name = dir === 'right' ? 'left-to-right' : 'right-to-left';
        out.push({ text: (m < 0 ? 'You under-read ' : 'You over-read ') + name + ' putts by about ' + cupsWords(m) + '.', weight: Math.min(1, Math.abs(m) / 2) });
      }
    }
    for (const [name, test] of [['Downhill', (h) => h.ctx.uphillPct <= -0.6], ['Uphill', (h) => h.ctx.uphillPct >= 0.6]]) {
      const hs = history.filter(test);
      if (hs.length < 3) continue;
      const e = hs.map((h) => h.pace.ft - PAST / FT), m = mean(e);
      if (Math.abs(m) >= 1.5) out.push({ text: name + ' putts: ' + ftStr(m) + (m > 0 ? ' long' : ' short') + ' on average.', weight: Math.min(1, Math.abs(m) / 4) });
    }
    const lags = history.filter((h) => h.lengthFt >= 20);
    if (lags.length >= 4) {
      const inside = lags.filter((h) => h.holed || h.leaveFt <= 3).length;
      out.push({ text: 'Lag putts inside 3 ft: ' + inside + ' of ' + lags.length + '.', weight: 0.4 });
    }
    return out.sort((a, b) => b.weight - a.weight).slice(0, 3);
  }

  function session(history) {
    const sg = history.reduce((s, h) => s + h.sg, 0);
    const made = history.filter((h) => h.holed).length;
    return { putts: history.length, made, sg, sgPer18: history.length ? (sg / history.length) * 18 : 0 };
  }

  H.coach = { diagnose, insights, session, expPutts, words: { cupsWords, degWords, feetWords, ftStr, halfStr }, PAST, CUP_W };
})();

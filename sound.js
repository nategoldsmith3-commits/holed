/* Holed: synthesized sound (WebAudio only, no files).
   Holed.sound.play(name, { speed }) for 'strike', 'wall', 'cup', 'lip', 'water',
   'roll' (start / update / stop), 'ui', 'holed'. Unlocks on the first gesture. */
(function () {
  'use strict';
  const H = (globalThis.Holed = globalThis.Holed || {});
  if (typeof window === 'undefined') return;

  let ac = null, out = null, bus = null, verb = null, noise = null;
  let muted = false;
  let roll = null; // { src, filt, gain, last }

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const rand = (a, b) => a + Math.random() * (b - a);

  function ensure() {
    if (ac) return ac;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { ac = new AC({ latencyHint: 'interactive' }); } catch (e) { return null; }
    out = ac.createGain();
    out.gain.value = muted ? 0 : 0.9;
    const comp = ac.createDynamicsCompressor();
    comp.threshold.value = -14; comp.knee.value = 10; comp.ratio.value = 4;
    comp.attack.value = 0.002; comp.release.value = 0.12;
    out.connect(comp); comp.connect(ac.destination);
    bus = ac.createGain(); bus.gain.value = 1; bus.connect(out);
    // short, soft space for the chime and the rattle
    verb = ac.createGain(); verb.gain.value = 0.22;
    const d = ac.createDelay(0.5); d.delayTime.value = 0.083;
    const fb = ac.createGain(); fb.gain.value = 0.32;
    const lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2600;
    verb.connect(d); d.connect(lp); lp.connect(fb); fb.connect(d); lp.connect(out);
    // 2 s of white noise, reused everywhere
    noise = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
    const ch = noise.getChannelData(0);
    for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1;
    return ac;
  }

  function unlock() {
    const c = ensure();
    if (!c) return;
    if (c.state === 'suspended') c.resume().catch(() => {});
    // iOS: a silent buffer inside the gesture opens the output
    try {
      const b = c.createBuffer(1, 1, c.sampleRate), s = c.createBufferSource();
      s.buffer = b; s.connect(c.destination); s.start(0);
    } catch (e) { /* ignore */ }
    if (c.state === 'running') detach();
  }
  const evs = ['pointerdown', 'touchend', 'mousedown', 'keydown'];
  function detach() { evs.forEach((e) => window.removeEventListener(e, unlock, true)); }
  evs.forEach((e) => window.addEventListener(e, unlock, { capture: true, passive: true }));

  const ready = () => ac && ac.state === 'running' && !muted;

  // ---- building blocks -------------------------------------------------
  function env(g, t, peak, attack, decay) {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }
  function tone(type, f0, f1, t, peak, attack, decay, dest, sweep) {
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + (sweep || attack + decay));
    env(g, t, peak, attack, decay);
    o.connect(g); g.connect(dest || bus);
    o.start(t); o.stop(t + attack + decay + 0.05);
    return g;
  }
  function burst(t, peak, attack, decay, ftype, freq, q, dest) {
    const s = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
    s.buffer = noise;
    f.type = ftype; f.frequency.value = freq; f.Q.value = q || 0.8;
    env(g, t, peak, attack, decay);
    s.connect(f); f.connect(g); g.connect(dest || bus);
    const off = Math.random() * 1.5;
    s.start(t, off, attack + decay + 0.05);
    return g;
  }

  // ---- the sounds ------------------------------------------------------
  const S = {};

  // crisp putter click: pitch and level follow ball speed
  S.strike = (o) => {
    const t = ac.currentTime + 0.002, s = clamp((o.speed || 2) / 6, 0.04, 1);
    const lvl = 0.28 + 0.72 * Math.pow(s, 0.7);
    burst(t, 0.7 * lvl, 0.001, 0.028 + 0.02 * s, 'bandpass', 3400 + 2600 * s, 1.1);
    tone('sine', 1350 + 900 * s, 1250 + 820 * s, t, 0.32 * lvl, 0.001, 0.07 + 0.04 * s);
    tone('sine', (1350 + 900 * s) * 2.76, null, t, 0.08 * lvl, 0.001, 0.03);
    tone('triangle', 240, 150, t, 0.34 * lvl, 0.002, 0.05);
  };

  // wooden tock
  S.wall = (o) => {
    const t = ac.currentTime + 0.002, s = clamp((o.speed || 1.5) / 4, 0.05, 1);
    const lvl = 0.2 + 0.8 * s, f = rand(560, 640) * (o.mat === 'stone' ? 1.35 : 1);
    tone('sine', f, f * 0.94, t, 0.42 * lvl, 0.001, 0.09);
    tone('sine', f * 1.93, null, t, 0.16 * lvl, 0.001, 0.045);
    tone('triangle', f * 0.5, null, t, 0.18 * lvl, 0.001, 0.06);
    burst(t, 0.3 * lvl, 0.001, 0.018, 'bandpass', 1400, 1.4);
  };

  // plastic clunk, then a short rattle settling in the liner
  S.cup = (o) => {
    const t = ac.currentTime + 0.004, s = clamp((o.speed || 1) / 2, 0.15, 1);
    tone('sine', 230, 92, t, 0.62, 0.002, 0.16, bus, 0.12);
    burst(t, 0.42, 0.002, 0.07, 'lowpass', 700, 0.7);
    tone('triangle', 410, 380, t + 0.004, 0.14, 0.001, 0.05);
    let tt = t + 0.07, gap = 0.055, lv = 0.26 * (0.6 + 0.4 * s);
    const n = 4 + Math.round(3 * s);
    for (let i = 0; i < n; i++) {
      burst(tt, lv, 0.001, 0.012, 'bandpass', rand(2100, 3600), 3, bus);
      burst(tt, lv * 0.4, 0.001, 0.01, 'bandpass', rand(2100, 3600), 3, verb);
      tone('sine', rand(700, 900), null, tt, lv * 0.35, 0.001, 0.025);
      tt += gap; gap *= 0.72; lv *= 0.7;
    }
    tone('sine', 150, 120, tt + 0.01, 0.2, 0.002, 0.08);
  };

  // metal ring off the lip
  S.lip = (o) => {
    const t = ac.currentTime + 0.002, s = clamp((o.speed || 1) / 2.5, 0.15, 1);
    const lvl = 0.35 + 0.65 * s, base = rand(2250, 2450);
    [[1, 0.13, 0.55], [1.58, 0.08, 0.38], [2.24, 0.05, 0.26], [3.02, 0.03, 0.16]].forEach(([m, a, d]) => {
      const g = tone('sine', base * m, null, t, a * lvl, 0.001, d);
      g.connect(verb);
    });
    burst(t, 0.22 * lvl, 0.001, 0.015, 'highpass', 3000, 0.7);
  };

  // plop
  S.water = () => {
    const t = ac.currentTime + 0.002;
    tone('sine', 260, 1150, t, 0.5, 0.004, 0.085, bus, 0.07);
    burst(t + 0.01, 0.3, 0.004, 0.38, 'lowpass', 1700, 0.6);
    burst(t + 0.01, 0.12, 0.004, 0.3, 'lowpass', 1200, 0.6, verb);
    for (let i = 0; i < 3; i++) {
      const tt = t + rand(0.12, 0.32), f = rand(1300, 2600);
      tone('sine', f, f * 1.6, tt, rand(0.05, 0.1), 0.002, 0.04, bus, 0.035);
    }
  };

  // soft tap for UI
  S.ui = () => {
    const t = ac.currentTime + 0.001;
    tone('sine', 1180, 880, t, 0.11, 0.001, 0.035);
    burst(t, 0.05, 0.001, 0.008, 'highpass', 4000, 0.7);
  };

  // warm short chime: two soft mallet notes, a fifth apart
  S.holed = () => {
    const t = ac.currentTime + 0.01;
    const note = (f, at, lv) => {
      const g1 = tone('sine', f, null, at, 0.2 * lv, 0.006, 1.1);
      g1.connect(verb);
      tone('sine', f * 2, null, at, 0.045 * lv, 0.004, 0.35);
      tone('sine', f * 3.98, null, at, 0.02 * lv, 0.002, 0.09);
    };
    note(587.33, t, 1);          // D5
    note(880.0, t + 0.11, 0.9);  // A5
    note(293.66, t, 0.45);       // D4 underneath, warmth
  };

  // rolling: looped soft filtered noise whose level follows speed
  function rollUpdate(speed) {
    const s = clamp(speed / 3, 0, 1), t = ac.currentTime;
    if (!roll) {
      const src = ac.createBufferSource(), filt = ac.createBiquadFilter(), filt2 = ac.createBiquadFilter(), gain = ac.createGain();
      src.buffer = noise; src.loop = true;
      filt.type = 'lowpass'; filt.Q.value = 0.5;
      filt2.type = 'highpass'; filt2.frequency.value = 90;
      gain.gain.value = 0.0001;
      src.connect(filt); filt.connect(filt2); filt2.connect(gain); gain.connect(bus);
      src.start();
      roll = { src, filt, gain, last: 0, timer: 0 };
    }
    roll.filt.frequency.setTargetAtTime(260 + 900 * s, t, 0.05);
    roll.gain.gain.setTargetAtTime(0.012 + 0.2 * Math.pow(s, 0.8), t, 0.06);
    roll.last = performance.now();
    clearTimeout(roll.timer);
    roll.timer = setTimeout(rollStop, 30000); // safety
  }
  function rollStop() {
    if (!roll || !ac) return;
    const r = roll; roll = null;
    clearTimeout(r.timer);
    const t = ac.currentTime;
    r.gain.gain.cancelScheduledValues(t);
    r.gain.gain.setTargetAtTime(0.0001, t, 0.07);
    try { r.src.stop(t + 0.4); } catch (e) { /* ignore */ }
  }

  const alias = { tock: 'wall', rail: 'wall', post: 'wall', hole: 'holed', drop: 'cup', splash: 'water', tap: 'ui', click: 'ui' };

  function play(name, opts) {
    opts = opts || {};
    name = alias[name] || name;
    if (name === 'roll' || name === 'rollStart' || name === 'roll-start') {
      if (!ac) return;
      if (opts.stop || opts.on === false || (opts.speed != null && opts.speed <= 0.02)) return rollStop();
      if (!ready()) return;
      return rollUpdate(opts.speed != null ? opts.speed : 1.5);
    }
    if (name === 'rollStop' || name === 'roll-stop') return rollStop();
    if (!ready() || !S[name]) return;
    try { S[name](opts); } catch (e) { /* never let audio break the game */ }
  }

  function setMuted(m) {
    muted = !!m;
    if (muted) rollStop();
    if (out && ac) out.gain.setTargetAtTime(muted ? 0 : 0.9, ac.currentTime, 0.02);
  }

  H.sound = {
    play,
    stop: (name) => { if (!name || name === 'roll') rollStop(); },
    roll: (speed) => play('roll', { speed }),
    setMuted,
    get muted() { return muted; },
    set muted(v) { setMuted(v); },
    unlock,
    get ready() { return !!(ac && ac.state === 'running'); },
  };
})();

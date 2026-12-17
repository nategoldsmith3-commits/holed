/* Holed · capture.js
   The in-app camera: the highest frame rate and resolution the phone allows, the shortest sensible exposure,
   a recorder that hands back a seekable clip for H.track.analyse, and a calm setup guide.

   API (window.Holed.capture):
     supported()                         -> boolean
     askMotion()                         -> Promise<'granted'|'denied'|'unavailable'>   (call from a tap; iOS needs it)
     start(videoEl, { onStatus, audio=true, stream, tilt, fov }) -> Promise<cam>
     guide(container, cam, { onChange }) -> { destroy(), state() }

   cam:
     info        { width, height, frameRate, label, controls: ['focus:continuous','exposure:1/500s','torch:off',...] }
     tilt()      camera pitch in degrees, +up / -down from horizontal, or null          (see TILT below)
     roll()      image-horizon roll in degrees (+ = horizon rotated clockwise on screen), or null
     jitter()    recent hand/stand shake in deg/s (devicemotion rotationRate), or null
     fps()       measured delivered frame rate (requestVideoFrameCallback), or null
     record()    start recording (throws if already recording)
     stop()      -> Promise<{ blob, mime, fps, width, height, tiltDeg, tiltSamples, startedAt, durationS }>
     close()     stop the tracks
     setTiltSource(fn)   override tilt() (the sandbox uses this on a laptop)

   TILT. DeviceOrientation gives alpha, beta, gamma as intrinsic Z-X'-Y'' rotations (W3C). The device's +z axis
   (out of the screen) in world coordinates has vertical component  z_w = cos(beta) * cos(gamma).
   The rear camera looks along -z, so the optical axis points above horizontal by
       pitch = asin( -cos(beta) * cos(gamma) )         degrees, +above / -below horizontal.
   Portrait upright (beta 90): 0. Camera tipped to look at the floor (beta 0, screen up): -90. This is a property of the
   device axes, so it is the same however the screen is rotated; screen.orientation.angle only matters for roll(), where
   the screen's "right" vector is device +x (0), -y (90), -x (180) or +y (270).
   tiltDeg in a recording is the median of tilt() sampled at 10 Hz while recording.

   SEEKABLE BLOBS. Chrome's MediaRecorder writes WebM with no Duration and no Cues, so <video>.duration is Infinity and
   H.track (which re-wraps the blob in a fresh <video>) could not seek. stop() therefore (1) forces the true duration by
   seeking an offscreen <video> to 1e101, and (2) for WebM writes that Duration into the Segment Info element in the bytes
   of the returned blob (EBML patch). MP4 (what Safari writes) is returned untouched; its duration is checked the same way.
*/
(function (G) {
  'use strict';
  const H = (G.Holed = G.Holed || {});
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const median = (a) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const RAD = Math.PI / 180;

  const supported = () => !!(G.navigator && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && G.MediaRecorder);

  /* ------------------------------------------------------------ motion sensors (shared, one set of listeners) */
  const M = { ori: null, roll: null, rates: [], oriAt: 0, on: false, perm: null, lastOri: null, oriJit: [] };
  function onOri(e) {
    if (e.beta == null || e.gamma == null) return;
    const b = e.beta * RAD, g = e.gamma * RAD, a = (e.alpha || 0) * RAD;
    // low-pass the unit vectors (not the angles) so wrap-around never glitches
    const zw = Math.cos(b) * Math.cos(g);                       // device +z, vertical component
    const xwz = -Math.cos(b) * Math.sin(g), ywz = Math.sin(b);  // device +x and +y vertical components
    void a;
    const ang = (G.screen && screen.orientation && screen.orientation.angle) || G.orientation || 0;
    const rz = ang === 0 ? xwz : ang === 90 || ang === -270 ? -ywz : ang === 180 || ang === -180 ? -xwz : ywz;
    const upz = ang === 0 ? ywz : ang === 90 || ang === -270 ? xwz : ang === 180 || ang === -180 ? -ywz : -xwz;
    const k = M.ori ? 0.35 : 1;
    const cur = { z: zw, rz, uz: upz };
    M.ori = M.ori ? { z: M.ori.z + k * (cur.z - M.ori.z), rz: M.ori.rz + k * (cur.rz - M.ori.rz), uz: M.ori.uz + k * (cur.uz - M.ori.uz) } : cur;
    const now = performance.now();
    if (M.lastOri && now - M.lastOri.t > 5) {
      const dz = Math.asin(clamp(-cur.z, -1, 1)) - Math.asin(clamp(-M.lastOri.z, -1, 1));
      const rate = Math.abs(dz / RAD) / ((now - M.lastOri.t) / 1000);
      M.oriJit.push({ t: now, r: rate }); if (M.oriJit.length > 60) M.oriJit.shift();
    }
    M.lastOri = { z: cur.z, t: now };
    M.oriAt = now;
  }
  function onMotion(e) {
    const r = e.rotationRate; if (!r || r.alpha == null) return;
    // iOS reports deg/s, Chrome too; magnitude is all we need
    M.rates.push({ t: performance.now(), r: Math.hypot(r.alpha, r.beta, r.gamma) });
    if (M.rates.length > 80) M.rates.shift();
  }
  function listen() {
    if (M.on || !G.addEventListener) return;
    M.on = true;
    G.addEventListener('deviceorientation', onOri);
    G.addEventListener('devicemotion', onMotion);
  }
  async function askMotion() {
    const out = [];
    for (const C of [G.DeviceOrientationEvent, G.DeviceMotionEvent]) {
      if (C && typeof C.requestPermission === 'function') {
        try { out.push(await C.requestPermission()); } catch (e) { out.push('denied'); }
      }
    }
    listen();
    if (!out.length) { M.perm = G.DeviceOrientationEvent ? 'granted' : 'unavailable'; }
    else M.perm = out.every((x) => x === 'granted') ? 'granted' : 'denied';
    return M.perm;
  }
  function sensorTilt() {
    if (!M.ori || performance.now() - M.oriAt > 1500) return null;
    return Math.asin(clamp(-M.ori.z, -1, 1)) / RAD;
  }
  function sensorRoll() {
    if (!M.ori || performance.now() - M.oriAt > 1500) return null;
    return Math.atan2(M.ori.rz, Math.max(1e-6, Math.sqrt(Math.max(0, 1 - M.ori.rz * M.ori.rz - M.ori.uz * M.ori.uz)) + Math.abs(M.ori.uz))) / RAD;
  }
  function sensorJitter() {
    const now = performance.now(), src = M.rates.length ? M.rates : M.oriJit;
    const recent = src.filter((s) => now - s.t < 700);
    if (!recent.length) return null;
    return recent.reduce((a, s) => a + s.r, 0) / recent.length;
  }

  /* ------------------------------------------------------------ camera selection */
  const BAD = /ultra|wide|0\.5|tele|front|selfie|user|desk|truedepth|infrared|depth/i;
  const GOOD = /back|rear|environment/i;
  async function pickMainDeviceId(currentLabel) {
    try {
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      if (devs.length < 2) return null;
      const ok = devs.filter((d) => GOOD.test(d.label) && !BAD.test(d.label));
      // iOS: "Back Camera" is the 1x main; "Back Dual/Triple Camera" are virtual and may zoom-switch, so rank last
      const rank = (d) => (/^back camera$/i.test(d.label.trim()) ? 0 : /dual|triple/i.test(d.label) ? 2 : 1);
      ok.sort((a, b) => rank(a) - rank(b));
      if (ok[0] && ok[0].label !== currentLabel) return ok[0].deviceId;
    } catch (e) { /* labels not exposed */ }
    return null;
  }
  const portrait = () => (G.innerHeight || 1) > (G.innerWidth || 1);
  const sizeC = (long, short) => (portrait() ? { width: { ideal: short }, height: { ideal: long } } : { width: { ideal: long }, height: { ideal: short } });
  const okRes = (s, wMin) => s.width && s.height && Math.max(s.width, s.height) >= wMin * 16 / 9 - 2 && Math.min(s.width, s.height) >= wMin - 2;

  async function openStream(opts, status) {
    if (opts.stream) return opts.stream;
    const md = navigator.mediaDevices;
    const audio = opts.audio === false ? false : { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    const base = { facingMode: { ideal: 'environment' }, ...sizeC(1920, 1080), frameRate: { ideal: 60 } };
    status('Opening camera');
    let s;
    try { s = await md.getUserMedia({ video: base, audio }); }
    catch (e) {
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError') && audio) {
        // maybe only the microphone was refused: try video alone
        try { s = await md.getUserMedia({ video: base, audio: false }); status('Microphone off: putter click will not be heard'); } catch (e2) { throw e2; }
      } else if (audio) { try { s = await md.getUserMedia({ video: base, audio: false }); } catch (e2) { s = await md.getUserMedia({ video: true }); } }
      else s = await md.getUserMedia({ video: true });
    }
    // Labels are only readable now. If the browser chose a wide/tele lens, reopen the main one by id.
    const t0 = s.getVideoTracks()[0];
    const id = BAD.test(t0.label) ? await pickMainDeviceId(t0.label) : (await pickMainDeviceId(t0.label));
    if (id && (BAD.test(t0.label) || !GOOD.test(t0.label))) {
      try {
        const s2 = await md.getUserMedia({ video: { deviceId: { exact: id }, ...sizeC(1920, 1080), frameRate: { ideal: 60 } }, audio: false });
        const at = s.getAudioTracks()[0]; if (at) s2.addTrack(at);
        t0.stop(); s = s2; status('Switched to the main camera');
      } catch (e) { /* keep what we have */ }
    }
    return s;
  }

  /* ------------------------------------------------------------ constraints ladder */
  async function pushFps(track, caps, status) {
    const max = caps.frameRate && caps.frameRate.max ? caps.frameRate.max : 0;
    const ladder = [240, 120, 60].filter((f) => !max || f <= max + 0.5);
    if (max && !ladder.includes(Math.floor(max)) && max > 30) ladder.unshift(Math.floor(max));
    const wantMin = 1080, size = sizeC(1920, 1080);
    const tries = [];
    for (const f of ladder) tries.push({ f, res: { ...size, width: { ...size.width, min: portrait() ? wantMin : 1900 }, height: { ...size.height, min: portrait() ? 1900 : wantMin } } });
    for (const f of ladder) if (f >= 120) tries.push({ f, res: sizeC(1280, 720) });   // tie-break: fps beats resolution
    for (const t of tries) {
      try {
        await track.applyConstraints({ ...t.res, frameRate: { exact: t.f } });
        const s = track.getSettings();
        if (s.frameRate && s.frameRate >= t.f - 2) { status(Math.round(s.frameRate) + ' fps'); return; }
      } catch (e) { /* next rung */ }
    }
    try { await track.applyConstraints({ ...size, frameRate: { ideal: max || 60 } }); } catch (e) { /* keep */ }
  }

  // 1/500 s = 20 in W3C exposureTime units of 100 microseconds
  const LADDER = [20, 31, 40, 63, 83];   // 1/500, 1/320, 1/250, 1/160, 1/120
  async function setControls(track, caps, controls) {
    const adv = [];
    const has = (k) => caps && caps[k] !== undefined;
    const modes = (k) => (Array.isArray(caps[k]) ? caps[k] : []);
    if (has('focusMode') && modes('focusMode').includes('continuous')) { adv.push({ focusMode: 'continuous' }); controls.push('focus:continuous'); }
    if (has('torch')) { try { await track.applyConstraints({ advanced: [{ torch: false }] }); controls.push('torch:off'); } catch (e) { /* none */ } }
    if (has('whiteBalanceMode') && modes('whiteBalanceMode').includes('continuous')) adv.push({ whiteBalanceMode: 'continuous' });
    for (const c of adv) { try { await track.applyConstraints({ advanced: [c] }); } catch (e) { const i = controls.indexOf('focus:continuous'); if (i >= 0 && c.focusMode) controls.splice(i, 1); } }
  }
  async function lumaOf(videoEl) {
    const c = lumaOf.c || (lumaOf.c = document.createElement('canvas')); c.width = 48; c.height = 48;
    const g = c.getContext('2d', { willReadFrequently: true });
    try { g.drawImage(videoEl, 0, 0, 48, 48); const d = g.getImageData(0, 0, 48, 48).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; return s / (d.length / 4); } catch (e) { return null; }
  }
  // Shortest exposure that is still bright enough. Only runs if the browser exposes exposureTime.
  async function shortExposure(track, caps, videoEl, controls, status) {
    const et = caps && caps.exposureTime; if (!et || et.max == null) return null;
    const modes = Array.isArray(caps.exposureMode) ? caps.exposureMode : [];
    if (!modes.includes('manual')) return null;
    let used = null;
    for (const want of LADDER) {
      const v = clamp(want, et.min, et.max);
      try {
        const adv = { exposureMode: 'manual', exposureTime: v };
        if (caps.iso && caps.iso.max) adv.iso = Math.round(clamp(caps.iso.max * 0.5, caps.iso.min || 0, caps.iso.max));
        await track.applyConstraints({ advanced: [adv] });
      } catch (e) { break; }
      await sleep(350);
      const l = await lumaOf(videoEl); used = v;
      if (l == null || l >= 70) break;
    }
    const l = await lumaOf(videoEl);
    if (used == null || (l != null && l < 45)) {
      // too dark even at 1/120: hand back to auto rather than record black
      try { await track.applyConstraints({ advanced: [{ exposureMode: 'continuous' }] }); } catch (e) { /* ignore */ }
      status('Low light: exposure left on auto, expect motion blur');
      controls.push('exposure:auto');
      return null;
    }
    controls.push('exposure:1/' + Math.round(10000 / used) + 's');
    return used;
  }

  /* ------------------------------------------------------------ MediaRecorder helpers */
  const MIMES = ['video/mp4;codecs=avc1', 'video/mp4;codecs=avc1.640028', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8,opus', 'video/webm'];
  function pickMime(hasAudio) {
    if (!G.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    for (const m of MIMES) {
      if (!MediaRecorder.isTypeSupported(m)) continue;
      return m;
    }
    return '';
  }
  const bitrateFor = (fps, w, h) => (fps >= 120 || w * h * fps > 1920 * 1080 * 90 ? 25e6 : fps >= 50 ? 18e6 : 12e6);

  // EBML helpers for the WebM duration patch
  function readVint(u8, p, keepMarker) {
    const b = u8[p]; if (!b) return null;
    let len = 1, mask = 0x80; while (!(b & mask)) { len++; mask >>= 1; if (len > 8) return null; }
    let v = keepMarker ? b : b & (mask - 1), unknown = (b & (mask - 1)) === mask - 1;
    for (let i = 1; i < len; i++) { v = v * 256 + u8[p + i]; if (u8[p + i] !== 0xff) unknown = false; }
    return { v, len, unknown };
  }
  function patchWebmDuration(u8, durMs) {
    let p = 0;
    const hdr = readVint(u8, p, true); if (!hdr || hdr.v !== 0x1a45dfa3) return null;
    p += hdr.len; const hs = readVint(u8, p); p += hs.len + hs.v;
    const seg = readVint(u8, p, true); if (!seg || seg.v !== 0x18538067) return null;
    const segSz = readVint(u8, p + seg.len); const segDataStart = p + seg.len + segSz.len;
    let q = segDataStart;
    while (q < u8.length) {
      const id = readVint(u8, q, true), sz = readVint(u8, q + id.len); if (!id || !sz) return null;
      const dataStart = q + id.len + sz.len;
      if (id.v === 0x114d9b74) return null;                       // SeekHead present: offsets would shift, bail out
      if (id.v === 0x1f43b675) return null;                       // reached Clusters without finding Info
      if (id.v === 0x1549a966) {                                  // Info
        // look for an existing Duration (0x4489) and overwrite in place if it is a float
        let r = dataStart; const end = dataStart + sz.v;
        while (r < end) {
          const cid = readVint(u8, r, true), csz = readVint(u8, r + cid.len); const cds = r + cid.len + csz.len;
          if (cid.v === 0x4489 && (csz.v === 8 || csz.v === 4)) {
            const out = u8.slice(); const dv = new DataView(out.buffer);
            if (csz.v === 8) dv.setFloat64(cds, durMs); else dv.setFloat32(cds, durMs);
            return out;
          }
          r = cds + csz.v;
        }
        const add = new Uint8Array(11); add[0] = 0x44; add[1] = 0x89; add[2] = 0x88; new DataView(add.buffer).setFloat64(3, durMs);
        const newSz = sz.v + add.length;
        const idBytes = u8.subarray(q, q + id.len);
        const szBytes = new Uint8Array(8); szBytes[0] = 0x01; let t = newSz; for (let i = 7; i >= 1; i--) { szBytes[i] = t % 256; t = Math.floor(t / 256); }
        const out = new Uint8Array(u8.length + (idBytes.length + 8 + sz.v + add.length) - (id.len + sz.len + sz.v));
        let o = 0;
        out.set(u8.subarray(0, q), o); o += q;
        out.set(idBytes, o); o += idBytes.length; out.set(szBytes, o); o += 8;
        out.set(u8.subarray(dataStart, dataStart + sz.v), o); o += sz.v; out.set(add, o); o += add.length;
        out.set(u8.subarray(dataStart + sz.v), o);
        // known Segment size has to grow with it
        if (!segSz.unknown) {
          const delta = out.length - u8.length, nv = segSz.v + delta, base = p + seg.len;
          const L = segSz.len; let t2 = nv; for (let i = L - 1; i >= 0; i--) { out[base + i] = t2 % 256; t2 = Math.floor(t2 / 256); } out[base] = (out[base] & ((1 << (8 - L)) - 1)) | (1 << (8 - L));
        }
        return out;
      }
      if (sz.unknown) return null;
      q = dataStart + sz.v;
    }
    return null;
  }
  async function probeDuration(blob) {
    const url = URL.createObjectURL(blob), v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.playsInline = true; v.src = url;
    try {
      await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), 8000); v.onloadedmetadata = () => { clearTimeout(t); res(); }; v.onerror = () => { clearTimeout(t); rej(new Error('undecodable')); }; });
      if (!isFinite(v.duration)) {
        await new Promise((res) => { const t = setTimeout(res, 8000); v.ontimeupdate = () => { if (isFinite(v.duration)) { clearTimeout(t); res(); } }; v.currentTime = 1e101; });
      }
      return isFinite(v.duration) ? v.duration : null;
    } catch (e) { return null; } finally { URL.revokeObjectURL(url); }
  }

  /* ------------------------------------------------------------ start() */
  async function start(videoEl, opts) {
    opts = opts || {};
    const status = (m) => { try { opts.onStatus && opts.onStatus(m); } catch (e) { /* caller error */ } };
    if (!opts.stream && !supported()) throw new Error('This browser cannot use the camera.');
    listen();
    const stream = await openStream(opts, status);
    const track = stream.getVideoTracks()[0];
    const caps = (track.getCapabilities && track.getCapabilities()) || {};
    const controls = [];
    if (!opts.stream) {
      await pushFps(track, caps, status);
      await setControls(track, caps, controls);
    }
    videoEl.muted = true; videoEl.playsInline = true; videoEl.setAttribute('playsinline', ''); videoEl.srcObject = stream;
    try { await videoEl.play(); } catch (e) { /* autoplay policy: caller will play on a tap */ }
    if (!opts.stream) { await sleep(150); await shortExposure(track, caps, videoEl, controls, status); }

    const cam = { stream, track, videoEl, info: null, _tiltFn: opts.tilt || null };
    const readInfo = () => {
      const s = track.getSettings();
      return { width: s.width || videoEl.videoWidth || 0, height: s.height || videoEl.videoHeight || 0, frameRate: s.frameRate ? +(+s.frameRate).toFixed(1) : null, label: track.label || '', controls };
    };
    cam.info = readInfo();
    cam.caps = caps;
    if (!cam.info.width) { await new Promise((r) => { videoEl.onloadedmetadata = r; setTimeout(r, 1500); }); cam.info = readInfo(); }

    // measured fps
    const fr = []; let rvfc = true;
    const tick = (now) => { fr.push(now); while (fr.length && now - fr[0] > 1500) fr.shift(); if (rvfc) videoEl.requestVideoFrameCallback(tick); };
    if (videoEl.requestVideoFrameCallback) videoEl.requestVideoFrameCallback(tick);
    cam.fps = () => (fr.length > 5 && performance.now() - fr[fr.length - 1] < 1000 ? (fr.length - 1) / ((fr[fr.length - 1] - fr[0]) / 1000) : null);

    cam.setTiltSource = (fn) => { cam._tiltFn = fn; };
    cam.tilt = () => { const v = cam._tiltFn ? cam._tiltFn() : sensorTilt(); return v == null || isNaN(v) ? null : v; };
    cam.roll = () => (cam._tiltFn ? 0 : sensorRoll());
    cam.jitter = () => (cam._tiltFn ? 0 : sensorJitter());

    let rec = null;
    cam.recording = () => !!rec;
    cam.record = (ro) => {
      if (rec) throw new Error('Already recording');
      const hasAudio = stream.getAudioTracks().length > 0, mime = (ro && ro.mime && MediaRecorder.isTypeSupported(ro.mime)) ? ro.mime : pickMime(hasAudio);
      const s = track.getSettings(), fps = s.frameRate || cam.info.frameRate || 30;
      const w = s.width || videoEl.videoWidth, h = s.height || videoEl.videoHeight;
      const o = { videoBitsPerSecond: bitrateFor(fps, w, h) }; if (mime) o.mimeType = mime;
      if (hasAudio) o.audioBitsPerSecond = 128000;
      let mr; try { mr = new MediaRecorder(stream, o); } catch (e) { mr = new MediaRecorder(stream); }
      const r = { mr, chunks: [], tilts: [], t0: performance.now(), startedAt: Date.now(), fps, w, h };
      mr.ondataavailable = (e) => { if (e.data && e.data.size) r.chunks.push(e.data); };
      r.timer = setInterval(() => { const t = cam.tilt(); if (t != null) r.tilts.push(t); }, 100);
      mr.start(1000);
      rec = r;
    };
    cam.stop = async () => {
      if (!rec) throw new Error('Not recording');
      const r = rec; rec = null; clearInterval(r.timer);
      await new Promise((res) => { r.mr.onstop = res; r.mr.state !== 'inactive' ? r.mr.stop() : res(); });
      const wall = (performance.now() - r.t0) / 1000;
      let mime = (r.mr.mimeType || '').split(';')[0] || 'video/webm';
      let blob = new Blob(r.chunks, { type: r.mr.mimeType || mime });
      let dur = await probeDuration(blob), patched = false;
      if (/webm/.test(mime) && dur != null) {
        try {
          const out = patchWebmDuration(new Uint8Array(await blob.arrayBuffer()), dur * 1000);
          if (out) { const b2 = new Blob([out], { type: blob.type }); const d2 = await probeDuration(b2); if (d2 && Math.abs(d2 - dur) < 0.2) { blob = b2; patched = true; } }
        } catch (e) { /* keep unpatched */ }
      }
      const tilt = median(r.tilts);
      return { blob, mime, fps: r.fps, width: r.w, height: r.h, tiltDeg: tilt == null ? null : +tilt.toFixed(1), tiltSamples: r.tilts.length, startedAt: r.startedAt, durationS: +(dur != null ? dur : wall).toFixed(3), seekablePatched: patched };
    };
    cam.close = () => {
      rvfc = false;
      if (rec) { clearInterval(rec.timer); try { rec.mr.stop(); } catch (e) { /* ignore */ } rec = null; }
      stream.getTracks().forEach((t) => t.stop());
      if (videoEl.srcObject === stream) videoEl.srcObject = null;
    };
    status('Ready');
    return cam;
  }

  /* ------------------------------------------------------------ setup guide */
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const sv = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

  function guide(container, cam, gopts) {
    gopts = gopts || {};
    container.classList.add('hc-host');
    const root = el('div', 'hc-guide');
    const svg = sv('svg', { class: 'hc-svg', preserveAspectRatio: 'none' });
    const horizon = sv('g', { class: 'hc-horizon' });
    const hLine = sv('line', {}), hTick = sv('line', { class: 'hc-hticks' }), hLab = sv('text', { class: 'hc-hlab' });
    horizon.append(hLine, hLab);
    const lane = sv('line', { class: 'hc-lane' });
    const ball = sv('g', { class: 'hc-ball' }), ballRing = sv('circle', {}), ballTick = sv('path', { class: 'hc-tick' }), ballLab = sv('text', { class: 'hc-lab' });
    ball.append(ballRing, ballTick, ballLab);
    const cup = sv('g', { class: 'hc-cup' }), cupEll = sv('ellipse', {}), cupLab = sv('text', { class: 'hc-lab' });
    cup.append(cupEll, cupLab);
    const thirds = sv('path', { class: 'hc-thirds' });
    svg.append(thirds, lane, horizon, cup, ball);

    const gauge = el('div', 'hc-gauge');
    gauge.innerHTML = '<div class="hc-g-band"></div><div class="hc-g-ptr"></div><span class="hc-g-t hc-g-top">+20°</span><span class="hc-g-t hc-g-mid">0°</span><span class="hc-g-t hc-g-bot">−20°</span>';
    const ptr = gauge.querySelector('.hc-g-ptr'), band = gauge.querySelector('.hc-g-band');
    const read = el('div', 'hc-read'), readNum = el('span', 'hc-read-n', '–'), readLab = el('span', 'hc-read-l', 'Tilt');
    read.append(readLab, readNum);
    const hints = el('div', 'hc-hints');
    const meta = el('div', 'hc-meta');
    const title = el('div', 'hc-title', 'Set up the shot');
    const sub = el('div', 'hc-sub', 'Phone on the floor, 10–30 cm behind the ball, cup in the top half.');
    const head = el('div', 'hc-head'); head.append(title, sub);
    root.append(svg, head, gauge, read, hints, meta);
    container.appendChild(root);

    // gauge geometry: -20..+20 over the rail
    const pos = (deg) => 50 - (clamp(deg, -20, 20) / 40) * 100;     // % from top
    band.style.top = pos(8) + '%'; band.style.height = pos(0) - pos(8) + '%';

    const v = cam.videoEl;
    let st = { tilt: null, tiltOk: null, dark: false, bright: false, steady: true, fpsLow: false, ball: null, ready: false };
    let W = 1, Hh = 1, last = '';
    // where the (object-fit: cover) video lands inside the container
    const layout = () => { const r = container.getBoundingClientRect(); W = r.width || 1; Hh = r.height || 1; svg.setAttribute('viewBox', '0 0 ' + W + ' ' + Hh); };
    const ro = G.ResizeObserver ? new ResizeObserver(layout) : null; if (ro) ro.observe(container); layout();

    const vFov = gopts.fov || 65 * RAD;                  // long-axis field of view of the 1x camera
    const lowLight = () => st.dark;

    function draw() {
      const portraitV = Hh >= W;
      const lane0 = { x: W / 2, y: Hh * 0.8 }, lane1 = { x: W / 2, y: Hh * 0.36 };
      const bx = W / 2, by = Hh * 0.8, br = Math.max(9, Math.min(W, Hh) * 0.034);
      ballRing.setAttribute('cx', bx); ballRing.setAttribute('cy', by); ballRing.setAttribute('r', br);
      ballTick.setAttribute('d', 'M' + (bx - br * 0.45) + ' ' + by + 'l' + br * 0.32 + ' ' + br * 0.34 + 'l' + br * 0.62 + ' ' + -br * 0.68);
      ballLab.setAttribute('x', bx + br + 10); ballLab.setAttribute('y', by + 4); ballLab.textContent = 'Ball';
      const cw = Math.min(W, Hh) * 0.085, ch = cw * 0.34, cy = Hh * 0.36;
      cupEll.setAttribute('cx', bx); cupEll.setAttribute('cy', cy); cupEll.setAttribute('rx', cw); cupEll.setAttribute('ry', ch);
      cupLab.setAttribute('x', bx + cw + 10); cupLab.setAttribute('y', cy + 4); cupLab.textContent = 'Cup';
      lane.setAttribute('x1', lane0.x); lane.setAttribute('y1', lane0.y - br - 6); lane.setAttribute('x2', lane1.x); lane1.y += ch + 4; lane.setAttribute('y2', lane1.y);
      thirds.setAttribute('d', 'M0 ' + Hh / 3 + 'H' + W + 'M0 ' + (Hh * 2) / 3 + 'H' + W);
      // horizon: where level sits in the image, given the tilt (camera up -> horizon moves down)
      const t = st.tilt;
      if (t == null) { horizon.style.opacity = 0; }
      else {
        horizon.style.opacity = 1;
        const f = (portraitV ? Hh : W) / 2 / Math.tan(vFov / 2);
        const hy = Hh / 2 + f * Math.tan(t * RAD) * (portraitV ? 1 : 1);
        const roll = cam.roll() || 0;
        const dy = Math.tan(roll * RAD) * W / 2;
        hLine.setAttribute('x1', 0); hLine.setAttribute('x2', W);
        hLine.setAttribute('y1', hy - dy); hLine.setAttribute('y2', hy + dy);
        hLab.setAttribute('x', W - 14); hLab.setAttribute('y', clamp(hy, 18, Hh - 18) - 8 + dy); hLab.textContent = 'Horizon';
        horizon.classList.toggle('is-off', hy < -20 || hy > Hh + 20);
      }
      ball.classList.toggle('is-found', st.ball === true);
      ball.classList.toggle('is-miss', st.ball === false);
    }

    function setHints(list) {
      const key = list.map((h) => h.t + h.k).join('|');
      if (key === last) return; last = key;
      hints.textContent = '';
      for (const h of list) { const c = el('div', 'hc-chip hc-' + h.k, h.t); hints.appendChild(c); }
    }

    function update() {
      const t = cam.tilt(); st.tilt = t;
      const j = cam.jitter();
      st.steady = j == null || j < 8;
      const live = cam.fps(), nominal = cam.info.frameRate;
      const fps = live || nominal;
      st.fpsLow = !!fps && fps < 45;
      const list = [];
      if (t == null) { readNum.textContent = 'n/a'; ptr.style.opacity = 0; read.className = 'hc-read'; st.tiltOk = null; list.push({ k: 'info', t: 'Tilt sensor off. Tap to allow motion' }); }
      else {
        ptr.style.opacity = 1; ptr.style.top = pos(t) + '%';
        readNum.textContent = (t >= 0 ? '+' : '−') + Math.abs(t).toFixed(1) + '°';
        const warn = t < -10 || t > 15, ideal = t >= -2 && t <= 8;
        st.tiltOk = !warn;
        read.className = 'hc-read ' + (warn ? 'is-warn' : ideal ? 'is-good' : '');
        if (t > 15) list.push({ k: 'warn', t: 'Tipped up ' + Math.round(t) + '°: lower the front edge' });
        else if (t < -10) list.push({ k: 'warn', t: 'Pointing down ' + Math.round(-t) + '°: raise the front edge' });
      }
      if (st.dark) list.push({ k: 'warn', t: 'Too dark' });
      if (st.bright) list.push({ k: 'warn', t: 'Too bright: shade the lens' });
      if (!st.steady) list.push({ k: 'warn', t: 'Hold steady' });
      if (st.fpsLow) list.push({ k: 'warn', t: 'Low frame rate: ' + Math.round(fps) + ' fps' });
      if (st.ball === false && !st.dark) list.push({ k: 'info', t: 'Place the ball in the lower third' });
      st.ready = st.tiltOk !== false && !st.dark && !st.bright && st.steady && !st.fpsLow && st.ball !== false;
      if (st.ready && !list.length) list.push({ k: 'ok', t: st.ball ? 'Ball found. Ready to record' : 'Ready to record' });
      setHints(list);
      title.textContent = st.ready ? 'Ready' : 'Set up the shot';
      root.classList.toggle('is-ready', st.ready);
      meta.textContent = (cam.info.width && cam.info.height ? Math.max(cam.info.width, cam.info.height) + '×' + Math.min(cam.info.width, cam.info.height) : '') +
        (fps ? ' · ' + Math.round(fps) + ' fps' : '') + (cam.info.label && /\s/.test(cam.info.label) && cam.info.label.length < 40 ? ' · ' + cam.info.label.replace(/\s*\(.*\)/, '') : '');
      draw();
      if (gopts.onChange) gopts.onChange(st);
    }

    // ball finder at address: a near-neutral blob, ringed by turf, in the lower third
    const cv = document.createElement('canvas'), cg = cv.getContext('2d', { willReadFrequently: true });
    function scan() {
      const T = H.track && H.track._; if (!v.videoWidth) return;
      const w = 288, h = Math.round(w * v.videoHeight / v.videoWidth); cv.width = w; cv.height = h;
      try { cg.drawImage(v, 0, 0, w, h); } catch (e) { return; }
      const d = cg.getImageData(0, 0, w, h).data;
      let s = 0, n = 0; for (let i = 0; i < d.length; i += 16) { s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++; }
      const luma = s / n; st.dark = luma < 50; st.bright = luma > 225;
      if (!T || !T.turfModel || !T.makeScore) { st.ball = null; return; }
      const tm = T.turfModel(d, w, h); if (!tm.ok) { st.ball = null; return; }
      const score = T.makeScore(tm);
      // region: lower third, middle band; the video fills the container with object-fit: cover
      const x0 = Math.floor(w * 0.2), x1 = Math.ceil(w * 0.8), y0 = Math.floor(h * 0.6), y1 = Math.min(h - 1, Math.ceil(h * 0.95));
      const rw = x1 - x0, rh = y1 - y0, mask = new Uint8Array(rw * rh);
      for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) { const i = ((y + y0) * w + x + x0) * 4; mask[y * rw + x] = score(d[i], d[i + 1], d[i + 2]) > 0.5 ? 1 : 0; }
      let found = false; const q = new Int32Array(rw * rh);
      for (let p = 0; p < mask.length && !found; p++) {
        if (!mask[p]) continue;
        let hd = 0, tl = 0, x0b = 1e9, x1b = -1, y0b = 1e9, y1b = -1, cnt = 0; q[tl++] = p; mask[p] = 0;
        while (hd < tl) {
          const u = q[hd++], x = u % rw, y = (u / rw) | 0; cnt++;
          if (x < x0b) x0b = x; if (x > x1b) x1b = x; if (y < y0b) y0b = y; if (y > y1b) y1b = y;
          if (x > 0 && mask[u - 1]) { mask[u - 1] = 0; q[tl++] = u - 1; }
          if (x < rw - 1 && mask[u + 1]) { mask[u + 1] = 0; q[tl++] = u + 1; }
          if (y > 0 && mask[u - rw]) { mask[u - rw] = 0; q[tl++] = u - rw; }
          if (y < rh - 1 && mask[u + rw]) { mask[u + rw] = 0; q[tl++] = u + rw; }
        }
        const bw = x1b - x0b + 1, bh = y1b - y0b + 1, dia = Math.sqrt((4 * cnt) / Math.PI);
        if (cnt < 18 || bw > w * 0.22 || bh > w * 0.22 || cnt < 0.55 * bw * bh || bw / bh > 1.6 || bh / bw > 1.6) continue;
        // ring of turf around it
        const cx = x0 + x0b + bw / 2, cy = y0 + y0b + bh / 2, rr = dia / 2; let ring = 0, rn = 0;
        for (let a = 0; a < 20; a++) { const rad = rr * 1.7 + 2, xx = Math.round(cx + Math.cos(a * Math.PI / 10) * rad), yy = Math.round(cy + Math.sin(a * Math.PI / 10) * rad); if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue; const i = (yy * w + xx) * 4; rn++; if (d[i + 1] > d[i] && d[i + 1] > d[i + 2] && d[i + 1] - Math.min(d[i], d[i + 2]) > 0.45 * tm.chroma) ring++; }
        if (rn && ring / rn >= 0.6) found = true;
      }
      st.ball = found;
    }
    const iv = setInterval(update, 150);
    const iv2 = setInterval(() => { try { scan(); } catch (e) { /* frame not ready */ } }, 450);
    root.addEventListener('click', () => { if (cam.tilt() == null) askMotion(); });
    update();
    return {
      state: () => Object.assign({}, st),
      destroy() { clearInterval(iv); clearInterval(iv2); if (ro) ro.disconnect(); root.remove(); container.classList.remove('hc-host'); },
    };
  }

  H.capture = { supported, askMotion, start, guide, _: { patchWebmDuration, probeDuration, pickMime } };
})(typeof window !== 'undefined' ? window : globalThis);

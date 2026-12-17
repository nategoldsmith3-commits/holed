/* Holed — engine.js
 * The 3D virtual putting green: a golden-hour diorama that plays a measured putt out.
 * Needs three.js r128 (global THREE), Holed.physics and Holed.levels.
 * Plan frame: x right, y away from the tee. Three.js world = (x, h * EXAG, -y).
 */
(function (root) {
  'use strict';
  const Holed = root.Holed = root.Holed || {};
  const EXAG = 1.5;                       // vertical exaggeration of the rendered green
  const MAX_IN = 24, MAX_SPEED = 4.5, INCH = 0.0254;
  const CUP_DEPTH = 0.1016;
  const N_AIM = 24, N_TRAIL = 1024, RAIN_N = 700, RAIN_K = 10;
  const C_ROUGH = '#4f7f32', C_CUT = '#447f35', C_COLLAR = '#2b7a37', C_FRINGE = '#4a9a3e', C_S1 = '#3a9d4a', C_S2 = '#2f8a3f';

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const smooth = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
  const damp = (k, dt) => 1 - Math.exp(-k * dt);
  const phys = () => Holed.physics;
  const xy = (p) => (Array.isArray(p) ? [+p[0], +p[1]] : [+p.x, +p.y]);
  const angDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

  // ---------- looks: the real green and the themed mini course ----------
  const LOOK_GREEN = { top: '#7cc2ff', hor: '#fff0d6', glow: '#ffcf8f', far: C_ROUGH, hemi: [0xcfe4ff, 0x4f6a35, 0.68], sun: [0xffd3a0, 1.6], fogNear: 34, exposure: 1.0 };
  const LOOK_MINI = { top: '#0a1424', hor: '#34415c', glow: '#ff9d6a', far: '#0c1719', hemi: [0xa9c0ff, 0x1c2c30, 0.6], sun: [0xffc99d, 1.5], fogNear: 18, exposure: 1.05 };
  const MINI_THEMES = {
    teal: { a: '#1c6e69', b: '#186059', rail: '#ffb454', cap: '#e9e4d8' },
    emerald: { a: '#1f7048', b: '#1a633f', rail: '#ff6a4d', cap: '#e9e4d8' },
    navy: { a: '#27508a', b: '#224779', rail: '#ffd166', cap: '#e9e4d8' },
    burgundy: { a: '#7a2a3d', b: '#6c2434', rail: '#f1e6cf', cap: '#cfd5dd' },
  };
  const RAIL_H = 0.075;

  // ---------- tiny geometry builder (merges many pieces into one draw call) ----------
  class Mesher {
    constructor() { this.p = []; this.n = []; this.c = []; this.i = []; }
    vert(x, y, z, nx, ny, nz, c) { this.p.push(x, y, z); this.n.push(nx, ny, nz); this.c.push(c.r, c.g, c.b); return this.p.length / 3 - 1; }
    tri(a, b, c) { this.i.push(a, b, c); }
    addGeo(geo, m, color) {
      const g = geo.index ? geo.toNonIndexed() : geo, P = g.attributes.position, N = g.attributes.normal, nm = new THREE.Matrix3().getNormalMatrix(m), v = new THREE.Vector3(), n = new THREE.Vector3();
      const base = this.p.length / 3;
      for (let k = 0; k < P.count; k++) {
        v.fromBufferAttribute(P, k).applyMatrix4(m); n.fromBufferAttribute(N, k).applyMatrix3(nm).normalize();
        const cc = typeof color === 'function' ? color(k, v) : color;
        this.vert(v.x, v.y, v.z, n.x, n.y, n.z, cc);
      }
      for (let k = 0; k < P.count; k++) this.i.push(base + k);
    }
    build() {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
      g.setIndex(this.p.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(this.i, 1) : new THREE.Uint16BufferAttribute(this.i, 1));
      g.computeBoundingSphere(); return g;
    }
  }

  // a rounded rail swept along a plan polyline (mitred joints, domed caps at open ends); y(x, y) gives the ground height
  function sweepRail(M, pts, closed, t, h, ground, body, cap) {
    const dense = [], maxSeg = 0.28, n = pts.length, segN = closed ? n : n - 1;
    for (let i = 0; i < segN; i++) {
      const a = pts[i], b = pts[(i + 1) % n], L = Math.hypot(b[0] - a[0], b[1] - a[1]), k = Math.max(1, Math.ceil(L / maxSeg));
      for (let s = 0; s < k; s++) dense.push([lerp(a[0], b[0], s / k), lerp(a[1], b[1], s / k)]);
    }
    if (!closed) dense.push([pts[n - 1][0], pts[n - 1][1]]);
    const m = dense.length; if (m < 2) return;
    const r = t / 2, ys = Math.max(0.004, h - r), STEPS = 6;
    const prof = [{ u: -r, v: 0, nu: -1, nv: 0, k: 0 }, { u: -r, v: ys, nu: -1, nv: 0, k: 0.55 }];
    for (let k = 1; k < STEPS; k++) { const a = Math.PI - (Math.PI * k) / STEPS; prof.push({ u: r * Math.cos(a), v: ys + r * Math.sin(a), nu: Math.cos(a), nv: Math.sin(a), k: 0.65 + 0.35 * Math.sin(a) }); }
    prof.push({ u: r, v: ys, nu: 1, nv: 0, k: 0.55 }, { u: r, v: 0, nu: 1, nv: 0, k: 0 });
    const shade = (k) => new THREE.Color().copy(body).multiplyScalar(0.55 + 0.65 * k);
    const cols = prof.map((q) => shade(q.k));
    const P = prof.length, tmp = [];
    const dirAt = (i) => { const a = dense[(i + m) % m], b = dense[(i + 1) % m]; const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1; return [dx / l, dy / l]; };
    const base0 = M.p.length / 3;
    for (let i = 0; i < m; i++) {
      let d0, d1;
      if (closed) { d0 = dirAt(i - 1); d1 = dirAt(i); } else { d0 = i > 0 ? dirAt(i - 1) : dirAt(0); d1 = i < m - 1 ? dirAt(i) : dirAt(m - 2); }
      let tx = d0[0] + d1[0], ty = d0[1] + d1[1]; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
      const lx = -ty, ly = tx, ms = 1 / Math.max(0.45, lx * -d0[1] + ly * d0[0]);
      const px = dense[i][0], py = dense[i][1], gy = ground(px, py) * EXAG - 0.004;
      for (let j = 0; j < P; j++) {
        const q = prof[j], u = q.u * ms;
        M.vert(px + lx * u, gy + q.v, -(py + ly * u), lx * q.nu, q.nv, -ly * q.nu, cols[j]);
      }
    }
    const rings = m, last = closed ? m : m - 1;
    for (let i = 0; i < last; i++) {
      const i2 = (i + 1) % rings;
      for (let j = 0; j < P - 1; j++) {
        const A = base0 + i * P + j, B = base0 + i2 * P + j, C = A + 1, D = B + 1;
        M.tri(A, B, C); M.tri(C, B, D);
      }
    }
    void tmp;
    if (closed) return;
    // domed caps (metal)
    const capCol = new THREE.Color().copy(cap);
    for (const end of [0, 1]) {
      const P0 = end ? dense[m - 1] : dense[0], d = end ? dirAt(m - 2) : dirAt(0), ox = end ? d[0] : -d[0], oy = end ? d[1] : -d[1];
      const lx = -d[1], ly = d[0], gy = ground(P0[0], P0[1]) * EXAG - 0.004, J = 6, F = 8;
      const half = [{ u: 0, v: h, nu: 0, nv: 1 }];
      for (let k = 1; k <= J; k++) { const a = Math.PI / 2 - (Math.PI / 2) * (k / J); half.push({ u: r * Math.cos(a), v: ys + r * Math.sin(a), nu: Math.cos(a), nv: Math.sin(a) }); }
      half.push({ u: r, v: 0, nu: 1, nv: 0 });
      const b0 = M.p.length / 3, HP = half.length;
      for (let f = 0; f <= F; f++) {
        const ph = (Math.PI * f) / F, cx = lx * Math.cos(ph) + ox * Math.sin(ph), cy = ly * Math.cos(ph) + oy * Math.sin(ph);
        for (let j = 0; j < HP; j++) {
          const q = half[j], c = capCol.clone().multiplyScalar(0.7 + 0.45 * Math.max(0, q.nv));
          M.vert(P0[0] + cx * q.u, gy + q.v, -(P0[1] + cy * q.u), cx * q.nu, q.nv, -cy * q.nu, c);
        }
      }
      for (let f = 0; f < F; f++) for (let j = 0; j < HP - 1; j++) {
        const A = b0 + f * HP + j, B = b0 + (f + 1) * HP + j;
        if (end) { M.tri(A, B, A + 1); M.tri(A + 1, B, B + 1); } else { M.tri(A, A + 1, B); M.tri(A + 1, B + 1, B); }
      }
    }
  }

  // ---------- screen-space ribbons: 2-3 px wide lines that stay readable at any distance ----------
  const RIBBON_VS = [
    'attribute vec3 iA; attribute vec3 iB; attribute vec3 cA; attribute vec3 cB; attribute float alive;',
    'uniform vec2 uRes; uniform float uWidth; varying vec3 vCol; varying float vSide;',
    'void main() {',
    '  vec4 a = projectionMatrix * viewMatrix * vec4(iA, 1.0);',
    '  vec4 b = projectionMatrix * viewMatrix * vec4(iB, 1.0);',
    '  float t = position.x; vSide = position.y;',
    '  vCol = mix(cA, cB, t) * alive;',
    '  if (a.w < 0.02 || b.w < 0.02 || alive < 0.5) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }',
    '  vec2 sa = a.xy / a.w * uRes * 0.5, sb = b.xy / b.w * uRes * 0.5, d = sb - sa;',
    '  float l = length(d); d = l > 1e-4 ? d / l : vec2(1.0, 0.0);',
    '  vec4 p = mix(a, b, t);',
    '  vec2 off = vec2(-d.y, d.x) * position.y * uWidth * 0.5 + d * (t * 2.0 - 1.0) * uWidth * 0.5;',
    '  p.xy += off / uRes * 2.0 * p.w;',
    '  gl_Position = p;',
    '}'].join('\n');
  const RIBBON_FS = [
    'varying vec3 vCol; varying float vSide; uniform float uAlpha;',
    'void main() {',
    '  float e = 1.0 - smoothstep(0.45, 1.0, abs(vSide));',
    '  gl_FragColor = vec4(vCol, uAlpha * e);',
    '  gl_FragColor = linearToOutputTexel(gl_FragColor);',
    '}'].join('\n');
  // posBuf/colBuf: Float32Arrays of consecutive polyline points (3 floats each); segment i joins point i and i+1
  function makeRibbon(posBuf, colBuf, alive, widthPx, additive) {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -1, 0, 0, 1, 0, 1, -1, 0, 1, 1, 0]), 3));
    geo.setIndex([0, 2, 1, 1, 2, 3]);
    const pb = new THREE.InstancedInterleavedBuffer(posBuf, 3, 1).setUsage(THREE.DynamicDrawUsage);
    const cb = new THREE.InstancedInterleavedBuffer(colBuf, 3, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iA', new THREE.InterleavedBufferAttribute(pb, 3, 0));
    geo.setAttribute('iB', new THREE.InterleavedBufferAttribute(pb, 3, 3));
    geo.setAttribute('cA', new THREE.InterleavedBufferAttribute(cb, 3, 0));
    geo.setAttribute('cB', new THREE.InterleavedBufferAttribute(cb, 3, 3));
    geo.setAttribute('alive', new THREE.InstancedBufferAttribute(alive, 1));
    geo.instanceCount = 0;
    const mat = new THREE.ShaderMaterial({
      vertexShader: RIBBON_VS, fragmentShader: RIBBON_FS, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      uniforms: { uRes: { value: new THREE.Vector2(1, 1) }, uWidth: { value: widthPx }, uAlpha: { value: 1 } },
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    return { mesh, geo, mat, pb, cb };
  }

  // a tileable fine-grain map: R = broad mottling + blade noise, G = very fine grain
  function detailTexture(n, aniso) {
    const c = canvas2d(n, n), x = c.getContext('2d'), img = x.createImageData(n, n), d = img.data, rnd = rng(90210);
    const lat = (p) => {
      const g = new Float32Array(p * p); for (let i = 0; i < g.length; i++) g[i] = rnd();
      return (u, v) => {
        const fx = u * p, fy = v * p, i = Math.floor(fx), j = Math.floor(fy), tx = fx - i, ty = fy - j, sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
        const i0 = i % p, i1 = (i + 1) % p, j0 = j % p, j1 = (j + 1) % p;
        return (g[j0 * p + i0] * (1 - sx) + g[j0 * p + i1] * sx) * (1 - sy) + (g[j1 * p + i0] * (1 - sx) + g[j1 * p + i1] * sx) * sy;
      };
    };
    const o = [[8, 0.22], [24, 0.22], [64, 0.2], [128, 0.2], [256, 0.16]].map((q) => [lat(q[0]), q[1]]);
    const gr = [[256, 0.5], [512, 0.5]].map((q) => [lat(q[0]), q[1]]);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const u = i / n, v = j / n; let a = 0, b = 0;
      for (const q of o) a += q[0](u, v) * q[1];
      for (const q of gr) b += q[0](u, v * 0.62 + 0.0) * q[1];
      const k = (j * n + i) * 4; d[k] = clamp((0.5 + (a - 0.5) * 3.0) * 255, 0, 255); d[k + 1] = clamp((0.5 + (b - 0.5) * 2.4) * 255, 0, 255); d[k + 2] = 128; d[k + 3] = 255;
    }
    x.putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = aniso || 1; t.encoding = THREE.LinearEncoding;
    return t;
  }

  function srgb(hex) { return new THREE.Color(hex).convertSRGBToLinear(); }
  function canvas2d(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
  function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function rng(seed) { let s = (seed >>> 0) || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

  function inPoly(x, y, p) {
    let ins = false;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      const xi = p[i][0], yi = p[i][1], xj = p[j][0], yj = p[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) ins = !ins;
    }
    return ins;
  }
  function nearPoly(x, y, p, out) {
    let best = Infinity;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      const ax = p[j][0], ay = p[j][1], ex = p[i][0] - ax, ey = p[i][1] - ay, l2 = ex * ex + ey * ey || 1e-9;
      const t = clamp(((x - ax) * ex + (y - ay) * ey) / l2, 0, 1);
      const qx = ax + ex * t, qy = ay + ey * t, d2 = (x - qx) * (x - qx) + (y - qy) * (y - qy);
      if (d2 < best) { best = d2; out[0] = qx; out[1] = qy; }
    }
    return Math.sqrt(best);
  }

  // ---------- generated textures ----------
  function texOf(c, srgbEnc) { const t = new THREE.CanvasTexture(c); if (srgbEnc) t.encoding = THREE.sRGBEncoding; return t; }
  function noiseCanvas(n) {
    const c = canvas2d(n, n), x = c.getContext('2d'), img = x.createImageData(n, n), d = img.data;
    for (let i = 0; i < n * n; i++) { const on = Math.random() > 0.5 ? 255 : 0; d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = on; d[i * 4 + 3] = 3 + Math.random() * 9; }
    x.putImageData(img, 0, 0); return c;
  }
  function ballTexture() {
    const c = canvas2d(512, 256), x = c.getContext('2d');
    x.fillStyle = '#fbfbf7'; x.fillRect(0, 0, 512, 256);
    x.fillStyle = 'rgba(0,0,0,0.045)';
    for (let i = 0; i < 1100; i++) { x.beginPath(); x.arc(Math.random() * 512, Math.random() * 256, 2.4, 0, 6.2832); x.fill(); }
    x.fillStyle = '#1c1c1c'; x.fillRect(0, 123, 512, 10);
    x.fillStyle = '#ff5a3c'; x.font = 'bold 38px Helvetica, Arial, sans-serif'; x.textAlign = 'center';
    x.fillText('HOLED', 128, 112); x.fillText('HOLED', 384, 112);
    x.beginPath(); x.moveTo(250, 150); x.lineTo(262, 150); x.lineTo(256, 168); x.fill();
    return texOf(c, true);
  }
  function radialTexture(stops) {
    const c = canvas2d(64, 64), x = c.getContext('2d'), g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    for (const s of stops) g.addColorStop(s[0], s[1]);
    x.fillStyle = g; x.fillRect(0, 0, 64, 64); return texOf(c, false);
  }
  function dashTexture() {
    const c = canvas2d(256, 4), x = c.getContext('2d');
    for (let i = 0; i < 256; i++) {
      const u = i / 256, on = (u * 9) % 1 < 0.62, v = on ? Math.round(255 * Math.pow(1 - u, 0.7)) : 0;
      x.fillStyle = 'rgb(' + v + ',' + v + ',' + v + ')'; x.fillRect(i, 0, 1, 4);
    }
    return texOf(c, false);
  }

  class Engine {
    constructor(canvas, opts) {
      opts = opts || {};
      this.canvas = canvas;
      this._onRest = opts.onRest || null;
      this._onState = opts.onState || null;
      this.hole = null; this.state = 'idle'; this.mode = 'off'; this.backswing = 0;
      this.from = [0, 0]; this.aim = [0, 1]; this.cup = [0, 1]; this.ballP = [0, 0];
      this.R = (phys() && phys().R) || 0.021335;
      this.RC = (phys() && phys().RC) || 0.053975;
      this._t = 0; this._last = 0;
      this._v1 = new THREE.Vector3(); this._v2 = new THREE.Vector3(); this._q = new THREE.Quaternion();
      this._up = new THREE.Vector3(0, 1, 0);
      this._fitPts = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
      this._camPos = new THREE.Vector3(0, 8, 12); this._camLook = new THREE.Vector3();
      this._camFromPos = new THREE.Vector3(); this._camFromLook = new THREE.Vector3();
      this._camToPos = new THREE.Vector3(); this._camToLook = new THREE.Vector3();
      this._camMode = 'tween'; this._camT = 1; this._camDur = 1;
      this._vdir = [0, 1]; this._ballSpeed = 0; this._lift = 0; this._ripT = -1;
      this._gs = [0, 0]; this._near = [0, 0];
      this._ndc = new THREE.Vector2(); this._ray = new THREE.Raycaster();
      this._initRenderer(); this._initScene(); this._initObjects(); this._initRain(); this._bind();
      this.resize();
      this._frame = this._frame.bind(this);
      this._raf = requestAnimationFrame(this._frame);
    }

    // ---------- setup ----------
    _initRenderer() {
      const r = this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, powerPreference: 'high-performance' });
      r.setPixelRatio(Math.min(root.devicePixelRatio || 1, 2));
      r.outputEncoding = THREE.sRGBEncoding;
      r.toneMapping = THREE.ACESFilmicToneMapping;
      r.toneMappingExposure = 1.0;
      r.shadowMap.enabled = true;
      r.shadowMap.type = THREE.PCFSoftShadowMap;
      this._aniso = r.capabilities.getMaxAnisotropy();
    }

    _initScene() {
      const s = this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(42, 1, 0.01, 1200);
      this._probe = new THREE.PerspectiveCamera(42, 1, 0.01, 1200);
      const SUN = this._sunDir = new THREE.Vector3(-0.55, 0.5, -0.7).normalize();
      s.fog = new THREE.Fog(srgb(LOOK_GREEN.hor), LOOK_GREEN.fogNear, 300);
      // sky dome with a vertical gradient and a warm glow around the sun (tone-mapped like the fog, so the horizon is seamless)
      const sg = new THREE.SphereGeometry(500, 48, 24), p = sg.attributes.position;
      this._skyDirs = new Float32Array(p.count * 3);
      for (let i = 0; i < p.count; i++) { this._skyDirs[i * 3] = p.getX(i) / 500; this._skyDirs[i * 3 + 1] = p.getY(i) / 500; this._skyDirs[i * 3 + 2] = p.getZ(i) / 500; }
      sg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(p.count * 3), 3));
      this.sky = new THREE.Mesh(sg, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false }));
      this.sky.frustumCulled = false; this.sky.renderOrder = -10;
      this.hemi = new THREE.HemisphereLight(0xcfe4ff, 0x4f6a35, 0.68);
      const sun = this.sun = new THREE.DirectionalLight(0xffd3a0, 1.6);
      sun.castShadow = true; sun.shadow.mapSize.set(1024, 1024); sun.shadow.radius = 3;
      sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.01;
      s.add(this.sky, this.hemi, sun, sun.target);
      // far ground under the fog
      this.far = new THREE.Mesh(new THREE.CircleGeometry(800, 64).rotateX(-Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: srgb(C_ROUGH), roughness: 1, depthWrite: false }));
      this.far.renderOrder = -5; // drawn first without depth: the displaced terrain always paints over it
      s.add(this.far);
      this._look = null; this._setLook(LOOK_GREEN);
      this._makeEnv();
    }

    // sky, fog, far ground and lights for the real green or the mini course
    _setLook(L) {
      if (this._look === L) return;
      this._look = L;
      const SUN = this._sunDir, top = srgb(L.top), hor = srgb(L.hor), glow = srgb(L.glow), c = new THREE.Color();
      const col = this.sky.geometry.attributes.color, D = this._skyDirs;
      for (let i = 0; i < col.count; i++) {
        const x = D[i * 3], y = D[i * 3 + 1], z = D[i * 3 + 2];
        c.copy(hor).lerp(top, Math.pow(clamp(y / 0.6, 0, 1), 0.65));
        const d = Math.max(0, x * SUN.x + y * SUN.y + z * SUN.z);
        c.lerp(glow, Math.pow(d, 6) * 0.75 * (1 - clamp(y, 0, 1) * 0.5));
        col.setXYZ(i, c.r, c.g, c.b);
      }
      col.needsUpdate = true;
      this.scene.fog.color.copy(hor); this.scene.fog.near = L.fogNear;
      this.far.material.color.copy(srgb(L.far));
      this.hemi.color.setHex(L.hemi[0]); this.hemi.groundColor.setHex(L.hemi[1]); this.hemi.intensity = L.hemi[2];
      this.sun.color.setHex(L.sun[0]); this.sun.intensity = L.sun[1];
      this.renderer.toneMappingExposure = L.exposure;
    }

    // a tiny studio environment (sky, warm horizon, soft box) so chrome posts and painted rails get real reflections
    _makeEnv() {
      this._env = null;
      try {
        const pm = new THREE.PMREMGenerator(this.renderer), sc = new THREE.Scene();
        const g = new THREE.SphereGeometry(10, 32, 16), p = g.attributes.position, col = new Float32Array(p.count * 3), c = new THREE.Color();
        const top = new THREE.Color(0xbfdcff), hor = new THREE.Color(0x6f7f95), low = new THREE.Color(0x10161c);
        for (let i = 0; i < p.count; i++) {
          const y = p.getY(i) / 10;
          if (y > 0) c.copy(hor).lerp(top, Math.pow(y, 0.7)); else c.copy(hor).lerp(low, Math.pow(-y, 0.5));
          col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
        }
        g.setAttribute('color', new THREE.BufferAttribute(col, 3));
        sc.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
        const box = new THREE.Mesh(new THREE.PlaneGeometry(7, 3), new THREE.MeshBasicMaterial({ color: new THREE.Color(2.4, 2.1, 1.8), side: THREE.DoubleSide }));
        box.position.set(-4.5, 5, -6); box.lookAt(0, 0, 0); sc.add(box);
        this._env = pm.fromScene(sc, 0.03); pm.dispose(); g.dispose();
      } catch (e) { this._env = null; }
    }

    _initObjects() {
      const s = this.scene, R = this.R, RC = this.RC;
      this._detail = detailTexture(512, this._aniso);
      // turf material: a real hole is cut at the cup in the fragment shader; a tiled fine-grain map adds close-up blade detail
      this._cupU = { value: new THREE.Vector3(0, 0, RC) };
      this._detU = { value: 1 };
      const tm = this.turfMat = new THREE.MeshStandardMaterial({ roughness: 0.93, metalness: 0 });
      tm.onBeforeCompile = (sh) => {
        sh.uniforms.uCup = this._cupU; sh.uniforms.uDetail = { value: this._detail }; sh.uniforms.uDetAmt = this._detU;
        sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWPos;')
          .replace('#include <project_vertex>', '#include <project_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
        sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vWPos;\nuniform vec3 uCup;\nuniform sampler2D uDetail;\nuniform float uDetAmt;')
          .replace('void main() {', 'void main() {\n  if (length(vWPos.xz - uCup.xy) < uCup.z) discard;')
          .replace('#include <map_fragment>', `#include <map_fragment>
  {
    vec2 q = vWPos.xz;
    vec2 d1 = texture2D(uDetail, q * 2.3).rg;
    float d2 = texture2D(uDetail, q * 0.41 + vec2(0.37, 0.11)).r;
    float d3 = texture2D(uDetail, q * 9.7 + vec2(0.52, 0.83)).g;
    float k = (0.78 + 0.44 * d1.r) * (0.9 + 0.2 * d2) * (0.86 + 0.28 * d1.g) * (0.92 + 0.16 * d3);
    diffuseColor.rgb *= mix(1.0, k, uDetAmt);
  }`);
      };
      this.terrain = null;

      // ball
      this._ballGeo = new THREE.SphereGeometry(R, 32, 20);
      this.ball = new THREE.Mesh(this._ballGeo, new THREE.MeshStandardMaterial({ map: ballTexture(), roughness: 0.3, metalness: 0 }));
      this.ball.castShadow = true;
      const blobTex = radialTexture([[0, 'rgba(0,0,0,0.6)'], [0.45, 'rgba(0,0,0,0.3)'], [1, 'rgba(0,0,0,0)']]);
      const blobGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
      this.blob = new THREE.Mesh(blobGeo, new THREE.MeshBasicMaterial({ map: blobTex, transparent: true, depthWrite: false, opacity: 0.75 }));
      this.blob.scale.setScalar(R * 3.4); this.blob.renderOrder = 2;
      // tight contact shadow directly under the ball
      const contactTex = radialTexture([[0, 'rgba(0,0,0,0.95)'], [0.35, 'rgba(0,0,0,0.65)'], [0.7, 'rgba(0,0,0,0.18)'], [1, 'rgba(0,0,0,0)']]);
      this.contact = new THREE.Mesh(blobGeo, new THREE.MeshBasicMaterial({ map: contactTex, transparent: true, depthWrite: false, opacity: 0.9, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
      this.contact.scale.setScalar(R * 2.5); this.contact.renderOrder = 3;
      // ghost ball + trail
      this.ghostBall = new THREE.Mesh(this._ballGeo, new THREE.MeshStandardMaterial({ color: srgb(0xffc94a), emissive: srgb(0x8a5a00), roughness: 0.3, transparent: true, opacity: 0.6, depthWrite: false }));
      this.ghostBall.visible = false;
      this._trailPos = new Float32Array(N_TRAIL * 3); this._trailT = new Float32Array(N_TRAIL);
      const trc = new Float32Array(N_TRAIL * 3), tra = new Float32Array(N_TRAIL);
      for (let k = 0; k < N_TRAIL; k++) { trc[k * 3] = 1.0; trc[k * 3 + 1] = 0.86; trc[k * 3 + 2] = 0.34; tra[k] = 1; }
      this._trailR = makeRibbon(this._trailPos, trc, tra, 3.0, false);
      this.trail = this._trailR.mesh; this.trail.renderOrder = 4; this.trail.visible = false;
      this._trailR.cssW = 3.0; this._ribbons = [this._trailR];

      // cup: one merged mesh. Cream ferrule rim, a crisp liner that falls into black, a dark floor; plus a soft ring of shade on the turf
      const cup = this.cupGroup = new THREE.Group();
      {
        const M = new Mesher(), SEG = 40, rows = [
          [0.004, 0x2c2118], [-0.012, 0x3a2a1c], [-0.012, 0xf4f1e6], [-0.034, 0xdcd9cd], [-0.034, 0x4a4c48], [-0.06, 0x232523],
          [-0.09, 0x0c0d0c], [-CUP_DEPTH, 0x020202]];
        const rc = rows.map((r) => srgb(r[1]));
        for (let k = 0; k < rows.length; k++) for (let i = 0; i <= SEG; i++) {
          const a = (i / SEG) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
          M.vert(RC * ca, rows[k][0], RC * sa, -ca, 0, -sa, rc[k]);
        }
        for (let k = 0; k < rows.length - 1; k++) {
          if (Math.abs(rows[k][0] - rows[k + 1][0]) < 1e-6) continue;
          for (let i = 0; i < SEG; i++) { const A = k * (SEG + 1) + i, B = A + 1, C = A + SEG + 1, D = C + 1; M.tri(A, C, B); M.tri(B, C, D); }
        }
        const bc = M.vert(0, -CUP_DEPTH, 0, 0, 1, 0, srgb(0x030303)), b0 = (rows.length - 1) * (SEG + 1);
        for (let i = 0; i < SEG; i++) M.tri(bc, b0 + i + 1, b0 + i);
        // flat white rim
        const rimC = srgb(0xf6f3ea), r0 = M.p.length / 3;
        for (let i = 0; i <= SEG; i++) {
          const a = (i / SEG) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
          M.vert((RC - 0.0006) * ca, 0.0042, (RC - 0.0006) * sa, 0, 1, 0, rimC); M.vert((RC + 0.0085) * ca, 0.0034, (RC + 0.0085) * sa, 0, 1, 0, rimC);
        }
        for (let i = 0; i < SEG; i++) { const A = r0 + i * 2; M.tri(A, A + 1, A + 2); M.tri(A + 2, A + 1, A + 3); }
        this.cupMesh = new THREE.Mesh(M.build(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide }));
        cup.add(this.cupMesh);
        const aoTex = radialTexture([[0, 'rgba(0,0,0,0)'], [0.5, 'rgba(0,0,0,0.0)'], [0.62, 'rgba(0,0,0,0.38)'], [1, 'rgba(0,0,0,0)']]);
        this.cupAO = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ map: aoTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
        this.cupAO.scale.setScalar(RC * 4.2); this.cupAO.position.y = 0.0025; this.cupAO.renderOrder = 1; cup.add(this.cupAO);
      }

      // flagstick + waving tomato flag
      const flag = this.flagGroup = new THREE.Group();
      this._stickMat = new THREE.MeshStandardMaterial({ color: srgb(0xf3efe4), roughness: 0.45, transparent: true });
      const stick = new THREE.Mesh(new THREE.CylinderGeometry(0.0065, 0.0065, 2.2, 8), this._stickMat);
      stick.position.y = 1.1 - 0.09; stick.castShadow = true; flag.add(stick);
      const fg = new THREE.PlaneGeometry(0.52, 0.36, 18, 6).translate(0.26, 0, 0);
      this._flagBase = Float32Array.from(fg.attributes.position.array);
      fg.attributes.position.setUsage(THREE.DynamicDrawUsage);
      this._flagMat = new THREE.MeshStandardMaterial({ color: srgb(0xff5a3c), roughness: 0.75, side: THREE.DoubleSide, transparent: true });
      this.flag = new THREE.Mesh(fg, this._flagMat);
      this.flag.position.set(0.006, 1.92, 0); this.flag.castShadow = true; flag.add(this.flag);
      flag.rotation.y = 0.9;

      // aim marker: a small pennant on a pin, with a pulsing ground ring
      const am = this.aimMarker = new THREE.Group();
      const pin = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.3, 6), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 }));
      pin.position.y = 0.15; pin.castShadow = true; am.add(pin);
      const pg = new THREE.BufferGeometry();
      pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0.3, 0, 0, 0.215, 0, 0.11, 0.258, 0]), 3));
      pg.computeVertexNormals();
      const pennant = new THREE.Mesh(pg, new THREE.MeshStandardMaterial({ color: srgb(0xffc531), emissive: srgb(0x553300), roughness: 0.6, side: THREE.DoubleSide }));
      pennant.castShadow = true; am.add(pennant);
      this.aimRing = new THREE.Mesh(new THREE.RingGeometry(0.05, 0.066, 32).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85, depthWrite: false }));
      this.aimRing.position.y = 0.005; am.add(this.aimRing);

      // aim line: a dashed ribbon draped on the green
      const ag = new THREE.BufferGeometry();
      this._aimPos = new Float32Array((N_AIM + 1) * 6);
      const auv = new Float32Array((N_AIM + 1) * 4), aidx = [];
      for (let k = 0; k <= N_AIM; k++) { auv[k * 4] = k / N_AIM; auv[k * 4 + 1] = 0; auv[k * 4 + 2] = k / N_AIM; auv[k * 4 + 3] = 1; }
      for (let k = 0; k < N_AIM; k++) { const a = k * 2; aidx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
      ag.setAttribute('position', new THREE.BufferAttribute(this._aimPos, 3).setUsage(THREE.DynamicDrawUsage));
      ag.setAttribute('uv', new THREE.BufferAttribute(auv, 2)); ag.setIndex(aidx);
      this.aimLine = new THREE.Mesh(ag, new THREE.MeshBasicMaterial({ color: 0xffffff, alphaMap: dashTexture(), transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }));
      this.aimLine.frustumCulled = false; this.aimLine.renderOrder = 3;

      // putter (shown while pulling back in touch mode)
      const pt = this.putter = new THREE.Group();
      this._putMats = [new THREE.MeshStandardMaterial({ color: 0x8d949c, metalness: 0.6, roughness: 0.35, transparent: true }),
        new THREE.MeshStandardMaterial({ color: 0x222428, metalness: 0.4, roughness: 0.4, transparent: true })];
      const head = new THREE.Mesh(new THREE.BoxGeometry(0.105, 0.022, 0.03), this._putMats[0]); head.castShadow = true; pt.add(head);
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.9, 6), this._putMats[1]);
      shaft.rotation.x = 0.28; shaft.position.set(-0.04, 0.44, 0.125); shaft.castShadow = true; pt.add(shaft);
      pt.visible = false;
      this._putO = [0, 0]; this._putU = [0, 1]; this._pa = null;

      // holed ripples
      this.ripples = [];
      const rg = new THREE.RingGeometry(0.9, 1, 48).rotateX(-Math.PI / 2);
      for (let k = 0; k < 3; k++) {
        const m = new THREE.Mesh(rg, new THREE.MeshBasicMaterial({ color: 0xfff6d8, transparent: true, opacity: 0, depthWrite: false }));
        m.visible = false; m.renderOrder = 4; this.ripples.push(m); s.add(m);
      }

      // trees around the diorama (merged into one draw call per hole in _buildGreen)
      this.trees = [];
      this.treeMesh = null;
      this._treeGeo = {
        trunk: new THREE.CylinderGeometry(0.12, 0.2, 1, 6).translate(0, 0.5, 0), crown: new THREE.IcosahedronGeometry(1, 1),
        cols: [0x3f7f3a, 0x4d8a3c, 0x5c8f37].map(srgb), trunkCol: srgb(0x6b4a2f),
      };
      this._treeMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, flatShading: true });
      s.add(this.ball, this.blob, this.contact, this.ghostBall, this.trail, cup, flag, am, this.aimLine, pt);
    }

    _initRain() {
      const N = RAIN_N, K = RAIN_K;
      this._rx = new Float32Array(N); this._ry = new Float32Array(N); this._rl = new Float32Array(N);
      this._ra = new Float32Array(N); this._rb = new Float32Array(N); this._rs = new Float32Array(N);
      this._rt = new Float32Array(N * K * 3); this._rc = new Float32Array(N * K * 3);
      const alive = new Float32Array(N * K - 1);
      for (let i = 0; i < alive.length; i++) alive[i] = (i % K) === K - 1 ? 0 : 1;
      this._rainR = makeRibbon(this._rt, this._rc, alive, 2.2, true);
      this._rainR.geo.instanceCount = N * K - 1;
      this.rainLines = this._rainR.mesh;
      this._rainR.cssW = 2.2; this._ribbons.push(this._rainR);
      const pg = new THREE.BufferGeometry();
      this._rpPos = new Float32Array(N * 3); this._rpCol = new Float32Array(N * 3);
      pg.setAttribute('position', new THREE.BufferAttribute(this._rpPos, 3).setUsage(THREE.DynamicDrawUsage));
      pg.setAttribute('color', new THREE.BufferAttribute(this._rpCol, 3).setUsage(THREE.DynamicDrawUsage));
      this.rainDots = new THREE.Points(pg, new THREE.PointsMaterial({ size: 0.05, map: radialTexture([[0, 'rgba(255,255,255,1)'], [0.4, 'rgba(255,255,255,0.6)'], [1, 'rgba(255,255,255,0)']]),
        vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
      for (const o of [this.rainLines, this.rainDots]) { o.frustumCulled = false; o.visible = false; o.renderOrder = 5; this.scene.add(o); }
      this._rainOn = false; this._rainA = 0; this._rainClock = 0; this._rainSpawned = false;
    }

    _bind() {
      const c = this.canvas;
      c.style.touchAction = 'none';
      this._h_down = (e) => this._onDown(e);
      this._h_move = (e) => this._onMove(e);
      this._h_up = (e) => this._onUp(e, false);
      this._h_cancel = (e) => this._onUp(e, true);
      this._h_resize = () => this.resize();
      c.addEventListener('pointerdown', this._h_down);
      c.addEventListener('pointermove', this._h_move);
      c.addEventListener('pointerup', this._h_up);
      c.addEventListener('pointercancel', this._h_cancel);
      root.addEventListener('resize', this._h_resize);
    }

    // ---------- public API ----------
    load(hole, opts) {
      opts = opts || {};
      this._clearGreen();
      this.hole = hole;
      this.cup = xy(hole.cup);
      const f = opts.from || hole.from || (hole.spots && hole.spots[0]) || [this.cup[0], this.cup[1] - 3];
      this.from = xy(f);
      this.aim = opts.aimSpot ? xy(opts.aimSpot) : [this.cup[0], this.cup[1]];
      this._buildGreen(hole);
      this._placeBall(this.from[0], this.from[1], true);
      this.state = 'ready';
      this._lift = Math.hypot(this.from[0] - this.cup[0], this.from[1] - this.cup[1]) < 2 ? 1 : 0;
      this._showAim(true);
      // fly in from a high three-quarter view
      const g = this.grid, ux = this.cup[0] - this.from[0], uy = this.cup[1] - this.from[1], L = Math.hypot(ux, uy) || 1;
      this._camPos.set(g.cx - (ux / L) * g.rad * 1.1 - (uy / L) * 6, g.base * EXAG + g.rad * 0.9 + 6, -(g.cy - (uy / L) * g.rad * 1.1 + (ux / L) * 6));
      this._camLook.set(g.cx, g.base * EXAG, -g.cy);
      this._tweenToFrame(this.from[0], this.from[1], 2.2);
      this._emit('ready');
    }

    setAim(p) {
      if (!p) return;
      this.aim = xy(p);
      this._placeAimMarker(); this._updateAimLine();
      if (this.state === 'ready' && this.hole && !this._onScreen(this.aimMarker.position)) this._tweenToFrame(this.ballP[0], this.ballP[1], 0.9);
    }
    getAim() { return [this.aim[0], this.aim[1]]; }

    input(mode) {
      this.mode = mode === 'touch' ? 'touch' : 'off';
      if (this.mode === 'off') { this._drag = null; if (!this._pa) this.putter.visible = false; this.backswing = 0; }
    }

    playPutt(p) {
      if (!this.hole || !p) return null;
      const speed = +p.speed || 0, angle = +p.angle || 0;
      const from = [this.ballP[0], this.ballP[1]];
      const res = phys().simulate(this.hole, from, speed, angle, 40, { skid: false });
      this._shot = { res, path: res.path || [], i: 0, t: 0, speed, angle, phase: 'roll', k: 0, sx: 0, sy: 0, sh: 0, aimSpot: [this.aim[0], this.aim[1]] };
      this._vdir[0] = Math.cos(angle); this._vdir[1] = Math.sin(angle); this._ballSpeed = speed;
      this._prevX = from[0]; this._prevY = from[1];
      this.state = 'rolling';
      this._showAim(false);
      this._camMode = 'follow';
      this._emit('rolling');
      return res;
    }

    solve() { return this.hole ? phys().solve(this.hole, this.from) : null; }
    solveAt(speed) { return this.hole ? phys().solveAt(this.hole, this.from, speed) : null; }

    ghost(sol) {
      if (!this.hole || !sol) return null;
      const res = phys().simulate(this.hole, [this.ballP[0], this.ballP[1]], +sol.speed, +sol.angle, 40, { skid: false });
      const path = res.path || [];
      const n = Math.min(N_TRAIL, path.length), step = path.length > 1 ? (path.length - 1) / Math.max(1, n - 1) : 1;
      for (let k = 0; k < n; k++) {
        const q = path[Math.min(path.length - 1, Math.round(k * step))];
        this._trailPos[k * 3] = q[0]; this._trailPos[k * 3 + 1] = this._hgt(q[0], q[1]) * EXAG + 0.004; this._trailPos[k * 3 + 2] = -q[1];
        this._trailT[k] = q[2];
      }
      this._trailR.pb.needsUpdate = true;
      this._trailR.geo.instanceCount = 0;
      this._gh = { res, path, n, k: 0, i: 0, t: 0, phase: 'roll', hold: 0, dk: 0, sx: 0, sy: 0, sh: 0 };
      this.ghostBall.material.opacity = 0.6; this._trailR.mat.uniforms.uAlpha.value = 0.95;
      this.ghostBall.visible = this.trail.visible = path.length > 0;
      return res;
    }

    rain(on) {
      this._rainOn = !!on;
      if (this._rainOn && !this._rainSpawned && this.grid) { for (let i = 0; i < RAIN_N; i++) this._spawnDrop(i, true); this._rainSpawned = true; }
    }

    reset() {
      if (!this.hole) return;
      this._shot = null; this._pa = null; this._drag = null; this.putter.visible = false; this.backswing = 0;
      this._placeBall(this.from[0], this.from[1], true);
      this.state = 'ready';
      this._showAim(true);
      this._tweenToFrame(this.from[0], this.from[1], 1.3);
      this._emit('ready');
    }

    resize() {
      const c = this.canvas, w = c.clientWidth || root.innerWidth || 1, h = c.clientHeight || root.innerHeight || 1;
      this.renderer.setPixelRatio(Math.min(root.devicePixelRatio || 1, 2));
      this.renderer.setSize(w, h, false);
      const bw = this.renderer.domElement.width, bh = this.renderer.domElement.height, pr = this.renderer.getPixelRatio();
      for (const r of this._ribbons || []) { r.mat.uniforms.uRes.value.set(bw, bh); r.mat.uniforms.uWidth.value = r.cssW * pr; }
      for (const cam of [this.camera, this._probe]) { cam.aspect = w / h; cam.fov = w < h ? 54 : 40; cam.updateProjectionMatrix(); }
      if (this.hole && (this.state === 'ready' || this.state === 'rest') && this._camMode === 'tween') {
        this._frameView(this.ballP[0], this.ballP[1], this._camToPos, this._camToLook);
        if (this._camT >= 1) { this._camPos.copy(this._camToPos); this._camLook.copy(this._camToLook); }
      }
    }

    dispose() {
      cancelAnimationFrame(this._raf);
      const c = this.canvas;
      c.removeEventListener('pointerdown', this._h_down); c.removeEventListener('pointermove', this._h_move);
      c.removeEventListener('pointerup', this._h_up); c.removeEventListener('pointercancel', this._h_cancel);
      root.removeEventListener('resize', this._h_resize);
      const seen = new Set();
      this.scene.traverse((o) => {
        if (o.geometry && !seen.has(o.geometry)) { seen.add(o.geometry); o.geometry.dispose(); }
        const ms = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
        for (const m of ms) {
          if (seen.has(m)) continue; seen.add(m);
          for (const k of ['map', 'alphaMap']) if (m[k] && !seen.has(m[k])) { seen.add(m[k]); m[k].dispose(); }
          m.dispose();
        }
      });
      this.renderer.dispose();
      this.hole = null;
    }

    // ---------- green construction ----------
    _clearGreen() {
      if (this.terrain) {
        this.scene.remove(this.terrain);
        this.terrain.geometry.dispose();
        this.terrain = null;
      }
      if (this.turfMat.map) { this.turfMat.map.dispose(); this.turfMat.map = null; }
      for (const k of ['railMesh', 'postMesh', 'treeMesh']) {
        if (this[k]) { this.scene.remove(this[k]); this[k].geometry.dispose(); this[k] = null; }
      }
      this._shot = null; this._pa = null; this._drag = null; this._gh = null; this._ripT = -1;
      this.putter.visible = false; this.ghostBall.visible = false; this.trail.visible = false;
      for (const r of this.ripples) r.visible = false;
      this._rainSpawned = false;
      this.grid = null;
    }

    _buildGreen(hole) {
      const P = phys(), b = hole.bounds.map(xy), near = this._near;
      const mini = hole.kind === 'mini', th = mini ? (MINI_THEMES[hole.theme] || MINI_THEMES.teal) : null;
      this._mini = mini; this._theme = th;
      this._setLook(mini ? LOOK_MINI : LOOK_GREEN);
      this._detU.value = mini ? 0.55 : 1;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of b) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
      const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
      let rad = 0; for (const p of b) rad = Math.max(rad, Math.hypot(p[0] - cx, p[1] - cy));
      const M = 8, half = Math.max(maxX - minX, maxY - minY) / 2 + M, S = half * 2, x0 = cx - half, y0 = cy - half;
      const n1 = clamp(Math.ceil(S / 0.22), 80, 240), d = S / n1, w = n1 + 1, n = w * w;
      const h = new Float32Array(n), mask = new Uint8Array(n);
      let sum = 0, cnt = 0;
      for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
        const X = x0 + i * d, Y = y0 + j * d, k = j * w + i;
        if (inPoly(X, Y, b)) { const v = P.surfaceHeight(hole, X, Y); h[k] = v; mask[k] = 1; sum += v; cnt++; }
      }
      const base = cnt ? sum / cnt : 0;
      for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
        const k = j * w + i; if (mask[k]) continue;
        const X = x0 + i * d, Y = y0 + j * d, dd = nearPoly(X, Y, b, near);
        const hb = P.surfaceHeight(hole, near[0], near[1]);
        const bump = mini ? 0 : (Math.sin(X * 0.42 + 1.3) * Math.cos(Y * 0.37 - 0.7) * 0.16 + Math.sin(X * 0.83 + Y * 0.61) * 0.05) * smooth(0.8, 3.5, dd) * (1 - smooth(M * 0.55, M * 0.95, dd));
        h[k] = lerp(hb, base, smooth(0, mini ? 1.2 : M * 0.9, dd)) + bump;
      }
      const gx = new Float32Array(n), gy = new Float32Array(n);
      for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
        const il = Math.max(i - 1, 0), ir = Math.min(i + 1, n1), jl = Math.max(j - 1, 0), jr = Math.min(j + 1, n1), k = j * w + i;
        gx[k] = (h[j * w + ir] - h[j * w + il]) / ((ir - il) * d);
        gy[k] = (h[jr * w + i] - h[jl * w + i]) / ((jr - jl) * d);
      }
      this.grid = { x0, y0, d, w, n1, S, h, gx, gy, mask, base, cx, cy, rad };

      // the colour map covers only the play area (plus a margin), so every texel is small; clamped beyond
      const TS = Math.max(maxX - minX, maxY - minY) + (mini ? 7 : 5), tx0 = cx - TS / 2, ty0 = cy - TS / 2;
      // geometry displaced by the true height (exaggerated)
      const pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), idx = new Uint32Array(n1 * n1 * 6);
      for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
        const k = j * w + i;
        pos[k * 3] = x0 + i * d; pos[k * 3 + 1] = h[k] * EXAG; pos[k * 3 + 2] = -(y0 + j * d);
        uv[k * 2] = (x0 + i * d - tx0) / TS; uv[k * 2 + 1] = (y0 + j * d - ty0) / TS;
      }
      let q = 0;
      for (let j = 0; j < n1; j++) for (let i = 0; i < n1; i++) {
        const a = j * w + i, bb = a + 1, c = a + w, e = c + 1;
        idx[q++] = a; idx[q++] = bb; idx[q++] = c; idx[q++] = bb; idx[q++] = e; idx[q++] = c;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
      geo.computeVertexNormals(); geo.computeBoundingSphere();

      // colour map: rough, first cut, collar, fringe, striped green (or a themed felt on a dark floor for mini holes)
      const C = 2048, cv = canvas2d(C, C), ctx = cv.getContext('2d'), sc = C / TS;
      const tx = (x) => (x - tx0) * sc, ty = (y) => (ty0 + TS - y) * sc;
      const r = rng(hash(String(hole.id || hole.name || 'green')));
      const path = () => { ctx.beginPath(); b.forEach((p, i) => (i ? ctx.lineTo(tx(p[0]), ty(p[1])) : ctx.moveTo(tx(p[0]), ty(p[1])))); ctx.closePath(); };
      ctx.lineJoin = 'round';
      if (mini) {
        ctx.fillStyle = '#0f191b'; ctx.fillRect(0, 0, C, C);
        const lp = ctx.createRadialGradient(tx(cx), ty(cy), 0, tx(cx), ty(cy), (rad + 3.2) * sc);
        lp.addColorStop(0, 'rgba(255,214,160,0.20)'); lp.addColorStop(0.55, 'rgba(255,214,160,0.07)'); lp.addColorStop(1, 'rgba(255,214,160,0)');
        ctx.fillStyle = lp; ctx.fillRect(0, 0, C, C);
        ctx.fillStyle = th.a; path(); ctx.fill();
        ctx.save(); path(); ctx.clip();
        ctx.translate(tx(cx), ty(cy)); ctx.rotate(-0.5);
        const sw = 0.55 * sc, L = C * 1.5;
        for (let k = -90; k < 90; k++) if (k & 1) { ctx.fillStyle = th.b; ctx.globalAlpha = 0.55; ctx.fillRect(k * sw, -L, sw, 2 * L); }
        ctx.globalAlpha = 1; ctx.setTransform(1, 0, 0, 1, 0, 0);
        path(); ctx.strokeStyle = 'rgba(0,0,0,0.42)'; ctx.lineWidth = 2 * 0.17 * sc; ctx.stroke(); // shade under the rails
        path(); ctx.strokeStyle = 'rgba(0,0,0,0.22)'; ctx.lineWidth = 2 * 0.34 * sc; ctx.stroke();
        const tee = this.from, tr = ctx.createRadialGradient(tx(tee[0]), ty(tee[1]), 0.05 * sc, tx(tee[0]), ty(tee[1]), 0.17 * sc);
        tr.addColorStop(0, 'rgba(255,255,255,0)'); tr.addColorStop(0.55, 'rgba(255,255,255,0.0)'); tr.addColorStop(0.62, 'rgba(255,255,255,0.5)'); tr.addColorStop(0.72, 'rgba(255,255,255,0)');
        ctx.fillStyle = tr; ctx.fillRect(tx(tee[0]) - 0.2 * sc, ty(tee[1]) - 0.2 * sc, 0.4 * sc, 0.4 * sc);
        ctx.restore();
      } else {
        ctx.fillStyle = C_ROUGH; ctx.fillRect(0, 0, C, C);
        for (let i = 0; i < 900; i++) {
          ctx.fillStyle = r() < 0.5 ? 'rgba(20,45,10,0.07)' : 'rgba(160,170,60,0.06)';
          ctx.beginPath(); ctx.arc(r() * C, r() * C, (0.3 + r() * 1.6) * sc, 0, 6.2832); ctx.fill();
        }
        path(); ctx.strokeStyle = C_CUT; ctx.lineWidth = 2 * 2.1 * sc; ctx.stroke();
        path(); ctx.fillStyle = C_COLLAR; ctx.fill(); ctx.strokeStyle = C_COLLAR; ctx.lineWidth = 2 * 0.95 * sc; ctx.stroke();
        // fringe: a distinct, slightly longer and yellower band that matches the physics fringe width
        path(); ctx.strokeStyle = C_FRINGE; ctx.lineWidth = 2 * 0.6 * sc; ctx.stroke();
        ctx.save(); path(); ctx.lineWidth = 2 * 0.6 * sc; ctx.clip();
        ctx.translate(tx(cx), ty(cy)); ctx.rotate(-0.42 + Math.PI / 2);
        for (let k = -110; k < 110; k++) { ctx.fillStyle = (k & 1) ? 'rgba(255,255,170,0.06)' : 'rgba(10,50,10,0.07)'; ctx.fillRect(k * sc * 0.09, -C * 1.5, sc * 0.09, C * 3); }
        ctx.restore();
        path(); ctx.fillStyle = C_S2; ctx.fill();
        ctx.save(); path(); ctx.clip();
        ctx.translate(tx(cx), ty(cy)); ctx.rotate(-0.42);
        const sw = 1.45 * sc, L = C * 1.5;
        for (let k = -60; k < 60; k++) {
          const g = ctx.createLinearGradient(k * sw, 0, (k + 1) * sw, 0), A = (k & 1) ? C_S1 : C_S2;
          g.addColorStop(0, A); g.addColorStop(0.5, A); g.addColorStop(1, A);
          ctx.fillStyle = g; ctx.fillRect(k * sw, -L, sw + 0.6, 2 * L);
          ctx.fillStyle = (k & 1) ? 'rgba(255,255,230,0.05)' : 'rgba(0,25,0,0.06)'; ctx.fillRect(k * sw, -L, sw * 0.5, 2 * L);
        }
        for (let k = -60; k < 60; k++) { ctx.fillStyle = (k & 1) ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)'; ctx.fillRect(-L, k * sw * 1.3, 2 * L, sw * 1.3); }
        ctx.restore();
        path(); ctx.strokeStyle = 'rgba(15,45,15,0.45)'; ctx.lineWidth = 2.5; ctx.stroke();
      }
      const tex = texOf(cv, true); tex.anisotropy = this._aniso; tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      this.turfMat.map = tex; this.turfMat.needsUpdate = true;
      this.terrain = new THREE.Mesh(geo, this.turfMat);
      this.terrain.receiveShadow = true;
      this.scene.add(this.terrain);
      this.far.position.y = base * EXAG - 0.03;

      // cup, tilted to the local slope
      const hc = this._hgt(this.cup[0], this.cup[1]);
      this._grad(this.cup[0], this.cup[1], this._gs);
      this.cupGroup.position.set(this.cup[0], hc * EXAG + 0.0015, -this.cup[1]);
      this._v1.set(-this._gs[0] * EXAG, 1, this._gs[1] * EXAG).normalize();
      this.cupGroup.quaternion.setFromUnitVectors(this._up, this._v1);
      this._cupU.value.set(this.cup[0], -this.cup[1], this.RC);
      this._cupH = hc * EXAG;
      this.flagGroup.position.set(this.cup[0], hc * EXAG, -this.cup[1]);

      // sun with a shadow frustum fitted to the green
      const sun = this.sun, sr = rad + 2;
      sun.target.position.set(cx, base * EXAG, -cy);
      sun.position.copy(sun.target.position).addScaledVector(this._sunDir, 60);
      const sc2 = sun.shadow.camera;
      sc2.left = -sr; sc2.right = sr; sc2.top = sr; sc2.bottom = -sr; sc2.near = 1; sc2.far = 140; sc2.updateProjectionMatrix();

      this._buildObstacles(hole, th);

      // trees, kept clear of the camera's side (real greens only), merged into one mesh
      if (!mini) {
        const rt = rng(hash('trees|' + (hole.id || hole.name || '')));
        const ux = this.cup[0] - this.from[0], uy = this.cup[1] - this.from[1], ul = Math.hypot(ux, uy) || 1;
        const camA = Math.atan2(this.from[1] - (uy / ul) * 5 - cy, this.from[0] - (ux / ul) * 5 - cx);
        const M = new Mesher(), T = this._treeGeo, mx = new THREE.Matrix4(), q = new THREE.Quaternion(), sv = new THREE.Vector3(), pv = new THREE.Vector3(), yAxis = new THREE.Vector3(0, 1, 0);
        for (let kk = 0; kk < 18; kk++) {
          let a = 0, tries = 0;
          do { a = rt() * Math.PI * 2; tries++; } while (tries < 30 && Math.abs(angDiff(a, camA)) < 0.75);
          const dist = rad + 8 + 3 + rt() * 18, X = cx + Math.cos(a) * dist, Y = cy + Math.sin(a) * dist, ts = 0.75 + rt() * 0.9;
          q.setFromAxisAngle(yAxis, rt() * 6.283); const gy = this._hgt(X, Y) * EXAG - 0.05;
          const put = (geo, lx, ly, lz, sx, sy, sz, col) => {
            pv.set(lx * ts, ly * ts, lz * ts); const c = new THREE.Vector3(pv.x, pv.y, pv.z).applyQuaternion(q);
            mx.compose(new THREE.Vector3(X + c.x, gy + c.y, -Y + c.z), q, sv.set(sx * ts, sy * ts, sz * ts)); M.addGeo(geo, mx, col);
          };
          put(T.trunk, 0, 0, 0, 1, 1.8, 1, T.trunkCol);
          put(T.crown, 0, 2.9, 0, 1.5, 1.9, 1.5, T.cols[kk % 3]);
          put(T.crown, 0.3, 4.3, -0.2, 1.0, 1.3, 1.0, T.cols[(kk + 1) % 3]);
        }
        this.treeMesh = new THREE.Mesh(M.build(), this._treeMat); this.treeMesh.frustumCulled = false; this.scene.add(this.treeMesh);
      }
      if (this._rainOn) this.rain(true);
    }

    // rails (the mini outline, hole.walls) and posts, each merged into a single mesh
    _buildObstacles(hole, th) {
      const ground = (x, y) => this._hgt(x, y), accent = th ? th.rail : '#c8a46a';
      const wallPts = (w) => (w.pts && w.pts.length > 1 ? w.pts.map(xy) : w.a && w.b ? [xy(w.a), xy(w.b)] : null);
      const railM = new Mesher(), bodyDefault = srgb(accent).multiplyScalar(0.78), cap = srgb(th ? th.cap : '#d8dce2');
      let n = 0;
      if (hole.kind === 'mini') { sweepRail(railM, hole.bounds.map(xy), true, 0.08, RAIL_H, ground, bodyDefault, cap); n++; }
      for (const w of hole.walls || []) {
        const pts = wallPts(w); if (!pts) continue;
        const body = w.color ? srgb(w.color) : bodyDefault;
        sweepRail(railM, pts, false, w.t || 0.06, w.h || RAIL_H, ground, body, cap); n++;
      }
      if (n) {
        const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.38, metalness: 0.12, side: THREE.DoubleSide });
        if (this._env) { m.envMap = this._env.texture; m.envMapIntensity = 0.55; }
        this.railMesh = new THREE.Mesh(railM.build(), m);
        this.railMesh.castShadow = this.railMesh.receiveShadow = true;
        this.scene.add(this.railMesh);
      }
      const posts = (hole.posts || []).filter((p) => p.c || p.at);
      if (posts.length) {
        const pm = new Mesher(), mx = new THREE.Matrix4(), collar = srgb(accent), chrome = srgb(0xaeb8c4);
        for (const p of posts) {
          const c = xy(p.c || p.at), r = p.r == null ? 0.07 : p.r, hh = p.h || 0.095, pts = [];
          pts.push(new THREE.Vector2(0.0001, 0), new THREE.Vector2(r * 1.12, 0), new THREE.Vector2(r * 1.12, 0.012), new THREE.Vector2(r, 0.016), new THREE.Vector2(r, hh - r * 0.5));
          for (let k = 1; k <= 6; k++) { const a = (k / 6) * Math.PI / 2; pts.push(new THREE.Vector2(r * Math.cos(a), hh - r * 0.5 + r * 0.5 * Math.sin(a))); }
          const geo = new THREE.LatheGeometry(pts, 24);
          mx.makeTranslation(c[0], this._hgt(c[0], c[1]) * EXAG - 0.004, -c[1]);
          pm.addGeo(geo, mx, (k, v) => (v.y - (this._hgt(c[0], c[1]) * EXAG - 0.004) < 0.015 ? collar : chrome));
          geo.dispose();
        }
        const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.14, metalness: 0.95 });
        if (this._env) { m.envMap = this._env.texture; m.envMapIntensity = 0.9; }
        this.postMesh = new THREE.Mesh(pm.build(), m);
        this.postMesh.castShadow = this.postMesh.receiveShadow = true;
        this.scene.add(this.postMesh);
      }
    }

    // ---------- sampling ----------
    _hgt(x, y) {
      const g = this.grid; if (!g) return 0;
      const fx = clamp((x - g.x0) / g.d, 0, g.n1 - 1e-4), fy = clamp((y - g.y0) / g.d, 0, g.n1 - 1e-4);
      const i = fx | 0, j = fy | 0, tx = fx - i, ty = fy - j, w = g.w, k = j * w + i, a = g.h;
      return (a[k] * (1 - tx) + a[k + 1] * tx) * (1 - ty) + (a[k + w] * (1 - tx) + a[k + w + 1] * tx) * ty;
    }
    _grad(x, y, out) {
      const g = this.grid;
      const fx = clamp((x - g.x0) / g.d, 0, g.n1 - 1e-4), fy = clamp((y - g.y0) / g.d, 0, g.n1 - 1e-4);
      const i = fx | 0, j = fy | 0, tx = fx - i, ty = fy - j, w = g.w, k = j * w + i;
      const ax = g.gx, ay = g.gy;
      out[0] = (ax[k] * (1 - tx) + ax[k + 1] * tx) * (1 - ty) + (ax[k + w] * (1 - tx) + ax[k + w + 1] * tx) * ty;
      out[1] = (ay[k] * (1 - tx) + ay[k + 1] * tx) * (1 - ty) + (ay[k + w] * (1 - tx) + ay[k + w + 1] * tx) * ty;
    }
    _inside(x, y) {
      const g = this.grid; if (!g) return false;
      const i = Math.round((x - g.x0) / g.d), j = Math.round((y - g.y0) / g.d);
      return i >= 0 && j >= 0 && i <= g.n1 && j <= g.n1 && g.mask[j * g.w + i] === 1;
    }
    _ballY(x, y) {
      let v = this._hgt(x, y) * EXAG + this.R;
      const dc = Math.hypot(x - this.cup[0], y - this.cup[1]);
      if (dc < this.RC) v -= (1 - dc / this.RC) * this.R * 0.9;
      return v;
    }

    // ---------- ball, aim ----------
    _placeBall(x, y, align) {
      this.ballP[0] = x; this.ballP[1] = y;
      this.ball.position.set(x, this._ballY(x, y), -y);
      this.ball.visible = true;
      if (align) { // logo stripe along the line to the aim spot
        const a = Math.atan2(this.aim[1] - y, this.aim[0] - x);
        this._v1.set(Math.cos(a), 0, -Math.sin(a));
        this.ball.quaternion.setFromAxisAngle(this._v1, Math.PI / 2);
      }
      this._placeBlob();
    }
    _moveBall(x, y) {
      const dx = x - this.ballP[0], dz = -(y - this.ballP[1]), dist = Math.hypot(dx, dz);
      if (dist > 1e-7) {
        this._v1.set(dz / dist, 0, -dx / dist);
        this._q.setFromAxisAngle(this._v1, dist / this.R);
        this.ball.quaternion.premultiply(this._q);
      }
      this.ballP[0] = x; this.ballP[1] = y;
      this.ball.position.set(x, this._ballY(x, y), -y);
      this._placeBlob();
    }
    _placeContact() {
      const x = this.ballP[0], y = this.ballP[1], gh = this._hgt(x, y) * EXAG, up = Math.max(0, this.ball.position.y - gh - this.R);
      this.contact.position.set(x, gh + 0.0018, -y);
      this.contact.scale.setScalar(this.R * (2.5 + up * 6));
      this.contact.material.opacity = 0.9 * clamp(1 - up * 14, 0, 1);
      this.contact.visible = this.ball.visible && this.ball.position.y > gh + this.R * 0.3;
    }
    _placeBlob() {
      this._placeContact();
      const x = this.ballP[0] - this._sunDir.x * this.R * 0.5, y = this.ballP[1] + this._sunDir.z * this.R * 0.5;
      this.blob.position.set(x, this._hgt(x, y) * EXAG + 0.0015, -y);
      this.blob.visible = this.ball.visible && this.ball.position.y > this._hgt(this.ballP[0], this.ballP[1]) * EXAG + this.R * 0.3;
    }
    _placeAimMarker() {
      const a = this.aim;
      this.aimMarker.position.set(a[0], this._hgt(a[0], a[1]) * EXAG, -a[1]);
    }
    _showAim(on) {
      this.aimMarker.visible = on; this.aimLine.visible = on;
      if (on) { this._placeAimMarker(); this._updateAimLine(); }
    }
    _updateAimLine() {
      if (!this.grid) return;
      const bx = this.ballP[0], by = this.ballP[1];
      let ux = this.aim[0] - bx, uy = this.aim[1] - by; const L = Math.hypot(ux, uy);
      if (L < 0.15) { this.aimLine.visible = false; return; }
      this.aimLine.visible = this.aimMarker.visible;
      ux /= L; uy /= L;
      const s0 = this.R * 1.8, s1 = Math.min(1.8, L - 0.08), hw = 0.007, P = this._aimPos;
      for (let k = 0; k <= N_AIM; k++) {
        const s = s0 + (s1 - s0) * (k / N_AIM), px = bx + ux * s, py = by + uy * s, hh = this._hgt(px, py) * EXAG + 0.004;
        P[k * 6] = px - uy * hw; P[k * 6 + 1] = hh; P[k * 6 + 2] = -(py + ux * hw);
        P[k * 6 + 3] = px + uy * hw; P[k * 6 + 4] = hh; P[k * 6 + 5] = -(py - ux * hw);
      }
      this.aimLine.geometry.attributes.position.needsUpdate = true;
    }

    // ---------- camera ----------
    _frameView(bx, by, outPos, outLook) {
      const cup = this.cup, aim = this.aim, pts = this._fitPts, v = this._v1, dir = this._v2, cam = this._probe;
      let ux = cup[0] - bx, uy = cup[1] - by, L = Math.hypot(ux, uy);
      if (L < 0.05) { ux = aim[0] - bx; uy = aim[1] - by; L = Math.hypot(ux, uy); }
      if (L < 0.05) { ux = 0; uy = 1; L = 1; } else { ux /= L; uy /= L; }
      const gb = this._hgt(bx, by) * EXAG;
      pts[0].set(bx, gb + this.R, -by);
      pts[1].set(cup[0], this._cupH + 0.12, -cup[1]);
      pts[2].set(aim[0], this._hgt(aim[0], aim[1]) * EXAG + 0.25, -aim[1]);
      let back = 0.9 + 0.085 * L, up = 0.38 + 0.065 * L;
      for (let it = 0; it < 16; it++) {
        const px = bx - ux * back, py = by - uy * back;
        outPos.set(px, Math.max(gb, this._hgt(px, py) * EXAG) + up, -py);
        dir.set(0, 0, 0);
        for (let k = 0; k < 3; k++) dir.addScaledVector(v.subVectors(pts[k], outPos).normalize(), k === 2 ? 0.6 : 1);
        dir.normalize();
        outLook.copy(outPos).addScaledVector(dir, Math.max(1.5, L * 0.6));
        cam.position.copy(outPos); cam.lookAt(outLook); cam.updateMatrixWorld();
        let ok = true;
        for (let k = 0; k < 3 && ok; k++) { v.copy(pts[k]).project(cam); if (Math.abs(v.x) > 0.84 || v.y < -0.76 || v.y > 0.8 || v.z > 1) ok = false; }
        if (ok) break;
        back *= 1.13; up *= 1.1;
      }
    }
    _tweenToFrame(bx, by, dur) {
      this._camFromPos.copy(this._camPos); this._camFromLook.copy(this._camLook);
      this._frameView(bx, by, this._camToPos, this._camToLook);
      this._camT = 0; this._camDur = dur; this._camMode = 'tween';
    }
    _onScreen(p) {
      const v = this._v1.copy(p).project(this.camera);
      return Math.abs(v.x) < 0.92 && Math.abs(v.y) < 0.92 && v.z < 1;
    }
    _updateCamera(dt) {
      const m = this._camMode, cp = this._camPos, cl = this._camLook, tp = this._camToPos, tl = this._camToLook;
      if (m === 'tween') {
        this._camT = Math.min(1, this._camT + dt / this._camDur);
        const k = easeInOut(this._camT);
        cp.lerpVectors(this._camFromPos, tp, k); cl.lerpVectors(this._camFromLook, tl, k);
      } else if (m === 'follow') {
        const bx = this.ballP[0], by = this.ballP[1], vx = this._vdir[0], vy = this._vdir[1], sp = Math.min(3, this._ballSpeed);
        const back = 1.5 + sp * 0.35, up = 0.7 + sp * 0.2, px = bx - vx * back, py = by - vy * back;
        tp.set(px, Math.max(this._hgt(bx, by), this._hgt(px, py)) * EXAG + up, -py);
        tl.set(bx + vx * 0.9, this._hgt(bx, by) * EXAG, -(by + vy * 0.9));
        cp.lerp(tp, damp(2.2, dt)); cl.lerp(tl, damp(3.5, dt));
      } else if (m === 'holed') {
        const t = (this._holedT += dt), a = this._holedAng + t * 0.13, k = easeInOut(clamp((t - 2.2) / 1.8, 0, 1));
        const dist = lerp(0.3, 2.8, k), hh = lerp(0.36, 1.35, k);
        tp.set(this.cup[0] + Math.cos(a) * dist, this._cupH + hh, -(this.cup[1] + Math.sin(a) * dist));
        tl.set(this.cup[0], this._cupH - 0.07 + k * 0.14, -this.cup[1]);
        cp.lerp(tp, damp(2.6, dt)); cl.lerp(tl, damp(3.5, dt));
      }
      const gy = this._hgt(cp.x, -cp.z) * EXAG + 0.12;
      if (cp.y < gy) cp.y = gy;
      this.camera.position.copy(cp); this.camera.lookAt(cl);
      this.sky.position.copy(cp);
    }

    // ---------- input ----------
    _onDown(e) {
      if (this._drag || !this.hole) return;
      this._drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0, back: 0 };
      try { this.canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (this.mode === 'touch' && this.state === 'ready' && !this._pa) {
        let ux = this.aim[0] - this.ballP[0], uy = this.aim[1] - this.ballP[1]; const L = Math.hypot(ux, uy) || 1;
        this._putO[0] = this.ballP[0]; this._putO[1] = this.ballP[1]; this._putU[0] = ux / L; this._putU[1] = uy / L;
      }
    }
    _onMove(e) {
      const d = this._drag; if (!d || e.pointerId !== d.id) return;
      const mx = e.clientX - d.x, my = e.clientY - d.y;
      d.moved = Math.max(d.moved, Math.hypot(mx, my));
      if (this.mode === 'touch' && this.state === 'ready' && !this._pa) {
        const hpx = this.canvas.clientHeight || root.innerHeight;
        d.back = clamp((my / (hpx * 0.42)) * MAX_IN, 0, MAX_IN);
        this.backswing = d.back;
        if (d.back > 0.2) { this._posePutter(d.back); this._putterAlpha(1); } else this.putter.visible = false;
      }
    }
    _onUp(e, cancel) {
      const d = this._drag; if (!d || e.pointerId !== d.id) return;
      this._drag = null; this.backswing = 0;
      if (!cancel && this.mode === 'touch' && this.state === 'ready' && !this._pa && d.back >= 0.5) {
        const speed = (d.back / MAX_IN) * MAX_SPEED, angle = Math.atan2(this._putU[1], this._putU[0]);
        this._pa = { t: 0, back: d.back, speed, angle, hit: false };
        return;
      }
      if (!this._pa) this.putter.visible = false;
      if (!cancel && d.moved < 12 && this.state === 'ready') this._tapAim(e.clientX, e.clientY);
    }
    _tapAim(cx, cy) {
      if (!this.terrain) return;
      const rect = this.canvas.getBoundingClientRect();
      this._ndc.set(((cx - rect.left) / rect.width) * 2 - 1, -((cy - rect.top) / rect.height) * 2 + 1);
      this._ray.setFromCamera(this._ndc, this.camera);
      const hit = this._ray.intersectObject(this.terrain, false)[0];
      if (!hit) return;
      const px = hit.point.x, py = -hit.point.z;
      if (!this._inside(px, py)) return;
      this.setAim([px, py]);
      this._emit('aim');
    }
    _posePutter(backIn) {
      const o = this._putO, u = this._putU, s = this.R + 0.016 + backIn * INCH;
      const x = o[0] - u[0] * s, y = o[1] - u[1] * s, lift = Math.max(0, backIn * INCH) * Math.max(0, backIn * INCH) * 0.25;
      this.putter.position.set(x, this._hgt(x, y) * EXAG + 0.0115 + lift, -y);
      this.putter.rotation.y = Math.atan2(u[1], u[0]) - Math.PI / 2;
      this.putter.visible = true;
    }
    _putterAlpha(a) { this._putMats[0].opacity = a; this._putMats[1].opacity = a; }
    _updatePutter(dt) {
      const pa = this._pa; if (!pa) return;
      pa.t += dt;
      if (!pa.hit) {
        const k = clamp(pa.t / 0.12, 0, 1);
        this._posePutter(pa.back * (1 - k * k));
        if (k >= 1) { pa.hit = true; pa.t = 0; this.playPutt({ speed: pa.speed, angle: pa.angle }); }
      } else {
        const k = clamp(pa.t / 0.4, 0, 1);
        this._posePutter(-(3 + pa.back * 0.5) * easeOut(k));
        this._putterAlpha(1 - k);
        if (k >= 1) { this.putter.visible = false; this._putterAlpha(1); this._pa = null; }
      }
    }

    // ---------- per-frame ----------
    _frame(now) {
      this._raf = requestAnimationFrame(this._frame);
      const dt = this._last ? Math.min(0.05, Math.max(0, (now - this._last) / 1000)) : 0.016;
      this._last = now;
      this._step(dt);
      this.renderer.render(this.scene, this.camera);
    }
    _step(dt) {
      this._t += dt;
      if (this.hole && this.grid) {
        this._updateShot(dt); this._updateGhost(dt); this._updatePutter(dt);
        this._updateFlag(dt); this._updateRipples(dt); this._updateRain(dt);
        if (this.aimMarker.visible) { const s = 1 + 0.12 * Math.sin(this._t * 3.2); this.aimRing.scale.set(s, 1, s); }
        this._updateCamera(dt);
      }
    }

    _updateShot(dt) {
      const s = this._shot; if (!s) return;
      if (s.phase === 'roll') {
        s.t += dt;
        const p = s.path, last = p.length - 1;
        let x, y, done = false;
        if (last < 1) { x = this.ballP[0]; y = this.ballP[1]; done = true; } else {
          while (s.i < last && p[s.i + 1][2] <= s.t) s.i++;
          if (s.i >= last) { x = p[last][0]; y = p[last][1]; done = true; } else {
            const a = p[s.i], b = p[s.i + 1], u = clamp((s.t - a[2]) / ((b[2] - a[2]) || 1e-6), 0, 1);
            x = a[0] + (b[0] - a[0]) * u; y = a[1] + (b[1] - a[1]) * u;
          }
        }
        const vx = (x - this.ballP[0]) / Math.max(dt, 1e-4), vy = (y - this.ballP[1]) / Math.max(dt, 1e-4), sp = Math.hypot(vx, vy);
        this._ballSpeed += (sp - this._ballSpeed) * damp(6, dt);
        if (sp > 0.03) {
          const k = damp(3, dt);
          this._vdir[0] += (vx / sp - this._vdir[0]) * k; this._vdir[1] += (vy / sp - this._vdir[1]) * k;
          const l = Math.hypot(this._vdir[0], this._vdir[1]) || 1; this._vdir[0] /= l; this._vdir[1] /= l;
        }
        this._moveBall(x, y);
        if (done) {
          if (s.res.holed) {
            s.phase = 'drop'; s.k = 0; s.sx = x; s.sy = y; s.sh = this.ball.position.y;
            this._ripT = 0; this._camMode = 'holed'; this._holedT = 0;
            this._holedAng = Math.atan2(-this._vdir[1], -this._vdir[0]) + 0.55;
          } else { s.phase = 'done'; this._finishShot(); }
        }
      } else if (s.phase === 'drop') {
        s.k = Math.min(1, s.k + dt / 0.34);
        const e = easeOut(Math.min(1, s.k * 1.4)), x = lerp(s.sx, this.cup[0], e), y = lerp(s.sy, this.cup[1], e);
        const dx = x - this.ballP[0], dz = -(y - this.ballP[1]), dist = Math.hypot(dx, dz);
        if (dist > 1e-7) { this._v1.set(dz / dist, 0, -dx / dist); this._q.setFromAxisAngle(this._v1, dist / this.R); this.ball.quaternion.premultiply(this._q); }
        this.ballP[0] = x; this.ballP[1] = y;
        this.ball.position.set(x, lerp(s.sh, this._cupH - CUP_DEPTH + this.R, s.k * s.k), -y);
        this.blob.visible = false; this.contact.visible = false;
        if (s.k >= 1) { s.phase = 'sunk'; s.k = 0; }
      } else if (s.phase === 'sunk') {
        s.k += dt;
        if (s.k > 0.25) { s.phase = 'done'; this._finishShot(); }
      }
    }
    _finishShot() {
      const s = this._shot, res = s.res;
      this.state = 'rest';
      const rest = res.rest ? [res.rest[0], res.rest[1]] : [this.ballP[0], this.ballP[1]];
      if (!res.holed) this._tweenToFrame(this.ballP[0], this.ballP[1], 1.6);
      this._emit('rest');
      if (this._onRest) {
        try { this._onRest({ rest, holed: !!res.holed, shotSpeed: s.speed, shotAngle: s.angle, aimSpot: s.aimSpot }); } catch (e) { console.error(e); }
      }
    }

    _updateGhost(dt) {
      const g = this._gh; if (!g) return;
      const gb = this.ghostBall;
      if (g.phase === 'roll') {
        g.t += dt;
        const p = g.path, last = p.length - 1;
        let x, y, done = false;
        if (last < 1) { done = true; x = p.length ? p[0][0] : this.ballP[0]; y = p.length ? p[0][1] : this.ballP[1]; } else {
          while (g.i < last && p[g.i + 1][2] <= g.t) g.i++;
          if (g.i >= last) { x = p[last][0]; y = p[last][1]; done = true; } else {
            const a = p[g.i], b = p[g.i + 1], u = clamp((g.t - a[2]) / ((b[2] - a[2]) || 1e-6), 0, 1);
            x = a[0] + (b[0] - a[0]) * u; y = a[1] + (b[1] - a[1]) * u;
          }
        }
        gb.position.set(x, this._ballY(x, y), -y);
        while (g.k < g.n && this._trailT[g.k] <= g.t) g.k++;
        this._trailR.geo.instanceCount = Math.max(0, g.k - 1);
        if (done) {
          this._trailR.geo.instanceCount = Math.max(0, g.n - 1);
          if (g.res.holed) { g.phase = 'drop'; g.sx = x; g.sy = y; g.sh = gb.position.y; g.dk = 0; } else g.phase = 'hold';
        }
      } else if (g.phase === 'drop') {
        g.dk = Math.min(1, g.dk + dt / 0.34);
        const e = easeOut(Math.min(1, g.dk * 1.4));
        gb.position.set(lerp(g.sx, this.cup[0], e), lerp(g.sh, this._cupH - CUP_DEPTH + this.R, g.dk * g.dk), -lerp(g.sy, this.cup[1], e));
        if (g.dk >= 1) g.phase = 'hold';
      } else {
        g.hold += dt;
        const f = 1 - clamp((g.hold - 1.4) / 0.7, 0, 1);
        gb.material.opacity = 0.6 * f; this._trailR.mat.uniforms.uAlpha.value = 0.95 * f;
        if (f <= 0) { gb.visible = false; this.trail.visible = false; this._gh = null; }
      }
    }

    _updateFlag(dt) {
      const near = Math.hypot(this.ballP[0] - this.cup[0], this.ballP[1] - this.cup[1]) < 2;
      const target = near || (this._shot && this._shot.res.holed && this._shot.phase !== 'roll') ? 1 : 0;
      this._lift += (target - this._lift) * damp(2.4, dt);
      const L = easeInOut(clamp(this._lift, 0, 1)), op = 1 - smooth(0.35, 0.95, this._lift);
      const fgp = this.flagGroup;
      fgp.position.y = this._cupH + L * 1.7;
      fgp.visible = op > 0.01;
      this._stickMat.opacity = op; this._flagMat.opacity = op;
      if (!fgp.visible) return;
      const pos = this.flag.geometry.attributes.position, a = pos.array, b = this._flagBase, t = this._t;
      for (let i = 0; i < a.length; i += 3) {
        const x = b[i], y = b[i + 1], u = x / 0.52;
        a[i + 2] = (Math.sin(t * 3.6 - x * 9 + y * 2.2) * 0.036 + Math.sin(t * 2.1 - x * 5.5 + y) * 0.022) * u;
        a[i + 1] = y - 0.03 * u * u + Math.sin(t * 2.4 - x * 7) * 0.006 * u;
        a[i] = x * (1 - 0.05 * u * (0.5 + 0.5 * Math.sin(t * 2.6)));
      }
      pos.needsUpdate = true; this.flag.geometry.computeVertexNormals();
    }

    _updateRipples(dt) {
      if (this._ripT < 0) return;
      this._ripT += dt;
      let any = false;
      for (let k = 0; k < this.ripples.length; k++) {
        const m = this.ripples[k], tk = this._ripT - k * 0.2, D = 1.3;
        if (tk < 0 || tk > D) { m.visible = false; any = any || tk < 0; continue; }
        any = true; m.visible = true;
        const s = lerp(this.RC * 1.1, 0.6, easeOut(tk / D));
        m.scale.set(s, 1, s);
        m.position.set(this.cup[0], this._cupH + 0.004, -this.cup[1]);
        m.material.opacity = 0.75 * (1 - tk / D);
      }
      if (!any) this._ripT = -1;
    }

    // ---------- rain ----------
    _spawnDrop(i, scatter) {
      const g = this.grid; if (!g) return;
      let x = 0, y = 0;
      for (let t = 0; t < 16; t++) {
        if (Math.random() < 0.2) { const a = Math.random() * 6.2832, r = Math.sqrt(Math.random()) * 3; x = this.cup[0] + Math.cos(a) * r; y = this.cup[1] + Math.sin(a) * r; }
        else { x = g.x0 + Math.random() * g.S; y = g.y0 + Math.random() * g.S; }
        if (this._inside(x, y)) break;
      }
      this._rx[i] = x; this._ry[i] = y; this._rb[i] = 0;
      this._rl[i] = 2.5 + Math.random() * 4; this._ra[i] = scatter ? Math.random() * 0.5 : 0;
      const hh = this._hgt(x, y) * EXAG + 0.006, T = this._rt, o = i * RAIN_K * 3;
      for (let k = 0; k < RAIN_K; k++) { T[o + k * 3] = x; T[o + k * 3 + 1] = hh; T[o + k * 3 + 2] = -y; }
    }
    _updateRain(dt) {
      this._rainA += ((this._rainOn ? 1 : 0) - this._rainA) * damp(2.5, dt);
      const vis = this._rainOn || this._rainA > 0.01;
      this.rainLines.visible = this.rainDots.visible = vis;
      if (!vis) return;
      if (!this._rainSpawned) { for (let i = 0; i < RAIN_N; i++) this._spawnDrop(i, true); this._rainSpawned = true; }
      this._rainClock += dt;
      const push = this._rainClock >= 0.08; if (push) this._rainClock = 0;
      const K = RAIN_K, T = this._rt, RC_ = this._rc, PP = this._rpPos, PC = this._rpCol, gs = this._gs;
      const cx = this.cup[0], cy = this.cup[1], RC = this.RC, A = this._rainA;
      for (let i = 0; i < RAIN_N; i++) {
        let x = this._rx[i], y = this._ry[i];
        this._grad(x, y, gs);
        const sl = Math.hypot(gs[0], gs[1]), sp = Math.min(1.8, sl * 40);
        if (sl > 1e-6) { x -= (gs[0] / sl) * sp * dt; y -= (gs[1] / sl) * sp * dt; }
        this._rs[i] = sl;
        this._ra[i] += dt;
        this._rl[i] -= dt * (sl < 0.004 ? 0.3 : 1);
        const dc = Math.hypot(x - cx, y - cy);
        if (dc < RC * 3.2) this._rb[i] = 1;
        if (this._rl[i] <= 0 || dc < RC * 0.7 || !this._inside(x, y)) { this._spawnDrop(i, false); x = this._rx[i]; y = this._ry[i]; }
        else { this._rx[i] = x; this._ry[i] = y; }
        const o = i * K * 3, hh = this._hgt(x, y) * EXAG + 0.006;
        if (push) for (let k = K - 1; k > 0; k--) { T[o + k * 3] = T[o + k * 3 - 3]; T[o + k * 3 + 1] = T[o + k * 3 - 2]; T[o + k * 3 + 2] = T[o + k * 3 - 1]; }
        T[o] = x; T[o + 1] = hh; T[o + 2] = -y;
        const al = A * Math.min(1, this._ra[i] / 0.5) * Math.min(1, this._rl[i] / 0.8), br = this._rb[i];
        const cr = br ? 1.2 : 0.55, cg = br ? 1.05 : 0.88, cb = br ? 0.7 : 1.25, boost = br ? 1.3 : 1;
        for (let k = 0; k < K; k++) {
          const q = o + k * 3, f0 = al * boost * (1 - k / (K - 1)) * 0.9;
          RC_[q] = cr * f0; RC_[q + 1] = cg * f0; RC_[q + 2] = cb * f0;
        }
        const pooled = this._rs[i] < 0.006 ? 0.9 : 0.12, pf = al * pooled * boost;
        PP[i * 3] = x; PP[i * 3 + 1] = hh; PP[i * 3 + 2] = -y;
        PC[i * 3] = cr * pf; PC[i * 3 + 1] = cg * pf; PC[i * 3 + 2] = cb * pf;
      }
      const pa = this.rainDots.geometry.attributes;
      this._rainR.pb.needsUpdate = this._rainR.cb.needsUpdate = true;
      pa.position.needsUpdate = pa.color.needsUpdate = true;
    }

    _emit(s) { if (this._onState) { try { this._onState(s); } catch (e) { console.error(e); } } }
  }

  Holed.Engine = Engine;
})(typeof window !== 'undefined' ? window : this);

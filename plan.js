/* Holed practice plan: serves the next putt. Mixed adapts toward what you miss. Headless-safe. */
(function () {
  const H = (globalThis.Holed = globalThis.Holed || {});
  const BANDS = {
    makeable: { minFt: 3, maxFt: 10, breakiness: 0.5 },
    mid: { minFt: 10, maxFt: 20, breakiness: 0.7 },
    lag: { minFt: 20, maxFt: 60, breakiness: 0.6 },
  };

  function rng(seed) {
    let s = (seed >>> 0) || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  }

  // how badly each band is going: mean strokes lost per putt (higher = more practice needed)
  function need(history, band) {
    const b = BANDS[band];
    const hs = history.filter((h) => h.lengthFt >= b.minFt - 0.5 && h.lengthFt < b.maxFt + 0.5).slice(-8);
    if (hs.length < 2) return 0.25;
    return Math.max(0.05, -hs.reduce((s, h) => s + h.sg, 0) / hs.length + 0.15);
  }

  function create(opts) {
    opts = opts || {};
    const kind = opts.kind || 'mixed';
    const seed = opts.seed != null ? opts.seed : 1;
    const rand = rng(seed * 2654435761);
    let i = 0, lastBand = null;
    const L = () => H.levels;

    function serve(band, s) {
      if (band === 'length') return L().pace(s, opts.lengthFt || 30);
      return L().putt(s, BANDS[band]);
    }

    return {
      kind, lengthFt: opts.lengthFt,
      next(history) {
        history = history || [];
        let band;
        if (kind === 'mixed') {
          const w = { makeable: need(history, 'makeable') * 1.2, mid: need(history, 'mid') * 0.8, lag: need(history, 'lag') };
          if (lastBand) w[lastBand] *= 0.6;                  // keep it varied
          const tot = w.makeable + w.mid + w.lag;
          let r = rand() * tot;
          band = r < w.makeable ? 'makeable' : (r -= w.makeable) < w.mid ? 'mid' : 'lag';
        } else band = kind;
        lastBand = band;
        const s = (seed * 1000 + i++) >>> 0;
        const hole = serve(band, s);
        const from = hole.from || hole.tee;
        const label = (hole.desc && hole.desc.label) || '';
        return { hole, from, label, band };
      },
    };
  }

  H.plan = { create, BANDS };
})();

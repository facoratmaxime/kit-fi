// VFR outlook for a given day from several Open-Meteo weather models.
// Shared by the app (browser) and the daily notification script (Node): it only defines globalThis.FIT_FORECAST.
(function (g) {
  const MODELS = ['meteofrance_seamless', 'icon_seamless', 'ecmwf_ifs025', 'gfs_seamless'];
  const VARS = 'temperature_2m,dew_point_2m,cloud_cover_low,visibility,wind_speed_10m,wind_gusts_10m,weather_code';

  // WMO weather codes that rule out a VFR training flight
  const BAD_CODES = {
    45: 'brouillard', 48: 'brouillard givrant', 56: 'bruine verglaçante', 57: 'bruine verglaçante',
    65: 'pluie forte', 66: 'pluie verglaçante', 67: 'pluie verglaçante', 75: 'neige forte',
    82: 'averses violentes', 86: 'averses de neige fortes', 95: 'orage', 96: 'orage avec grêle', 99: 'orage avec grêle'
  };

  async function fetchModel(lat, lon, model, fetchFn) {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${VARS}` +
      `&models=${model}&wind_speed_unit=kn&timezone=Europe%2FParis&forecast_days=3`;
    const r = await fetchFn(url);
    if (!r.ok) throw new Error(`${model} ${r.status}`);
    const j = await r.json();
    if (!j.hourly || !Array.isArray(j.hourly.time)) throw new Error(`${model}: réponse vide`);
    return {model, h: j.hourly};
  }

  const at = (h, k, i) => (h[k] && h[k][i] != null ? h[k][i] : null);

  // Reasons why one model hour is below minima (empty = flyable).
  // Models give no cloud base: with low cloud cover >= 60 %, the base is estimated from the
  // temperature / dew point spread (about 400 ft per °C).
  function hourIssues(h, i, min) {
    const r = [];
    const vis = at(h, 'visibility', i), low = at(h, 'cloud_cover_low', i);
    const t = at(h, 'temperature_2m', i), td = at(h, 'dew_point_2m', i);
    const gust = at(h, 'wind_gusts_10m', i), wind = at(h, 'wind_speed_10m', i), wc = at(h, 'weather_code', i);
    if (vis != null && vis < min.vis) r.push({k: 'visi', t: `visi ${Math.round(vis / 100) * 100} m`});
    if (low != null && low >= 60 && t != null && td != null) {
      const base = Math.max(0, Math.round((t - td) * 4) * 100);
      if (base < min.ceil) r.push({k: 'plafond', t: `plafond ~${base} ft`});
    }
    if (wc != null && BAD_CODES[wc]) r.push({k: BAD_CODES[wc], t: BAD_CODES[wc]});
    const w = Math.max(gust || 0, wind || 0);
    if (w > min.gust) r.push({k: 'vent', t: `rafales ${Math.round(w)} kt`});
    return r;
  }

  // date: 'YYYY-MM-DD' (Paris time); hours [from, to) in Paris local time
  async function outlook({lat, lon, date, from, to, min, fetchFn}) {
    const res = await Promise.allSettled(MODELS.map(m => fetchModel(lat, lon, m, fetchFn)));
    const ok = res.filter(x => x.status === 'fulfilled').map(x => x.value);
    if (!ok.length) throw new Error('Aucun modèle météo disponible');
    const hours = [];
    for (let hr = from; hr < to; hr++) {
      const key = `${date}T${String(hr).padStart(2, '0')}:00`;
      let good = 0, n = 0;
      const issues = {};
      for (const m of ok) {
        const i = m.h.time.indexOf(key);
        // Beyond a model's range the values are null: that model does not vote for this hour
        if (i < 0 || (at(m.h, 'temperature_2m', i) == null && at(m.h, 'cloud_cover_low', i) == null)) continue;
        n++;
        const iss = hourIssues(m.h, i, min);
        if (!iss.length) good++;
        for (const x of iss) issues[x.k] = x.t;
      }
      hours.push({h: hr, p: n ? good / n : null, n, issues});
    }
    const known = hours.filter(x => x.p != null);
    const p = known.length ? Math.round(known.reduce((s, x) => s + x.p, 0) / known.length * 20) * 5 : null;
    // Longest run of consecutive hours where at least 75 % of the models agree on VFR
    let best = null, cur = null;
    for (const x of hours) {
      if (x.p != null && x.p >= 0.75) {
        cur = cur ? {a: cur.a, b: x.h + 1} : {a: x.h, b: x.h + 1};
        if (!best || cur.b - cur.a > best.b - best.a) best = {...cur};
      } else cur = null;
    }
    return {p, hours, best, models: ok.map(m => m.model), failed: res.filter(x => x.status === 'rejected').length};
  }

  const verdict = p => (p == null ? 'Pas de données' : p >= 70 ? 'Favorable' : p >= 40 ? 'Incertain' : 'Défavorable');

  g.FIT_FORECAST = {outlook, verdict, MODELS};
})(globalThis);

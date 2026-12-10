// VFR outlook by period (morning, afternoon, night) from several Open-Meteo weather models.
// Shared by the app (browser) and the daily notification script (Node): it only defines globalThis.FIT_FORECAST.
(function (g) {
  const MODELS = ['meteofrance_seamless', 'icon_seamless', 'ecmwf_ifs025', 'gfs_seamless'];
  const VARS = 'temperature_2m,dew_point_2m,cloud_cover_low,visibility,wind_speed_10m,wind_gusts_10m,wind_direction_10m,weather_code';
  const HOUR = 3600e3;

  // WMO weather codes that rule out a VFR training flight
  const BAD_CODES = {
    45: 'brouillard', 48: 'brouillard givrant', 56: 'bruine verglaçante', 57: 'bruine verglaçante',
    65: 'pluie forte', 66: 'pluie verglaçante', 67: 'pluie verglaçante', 75: 'neige forte',
    82: 'averses violentes', 86: 'averses de neige fortes', 95: 'orage', 96: 'orage avec grêle', 99: 'orage avec grêle'
  };

  // SERA.5005(c) night VFR: ceiling not below 1 500 ft, 5 km visibility (no reduced visibility provisions)
  const SERA_NIGHT = {vis: 5000, ceil: 1500};

  // ---------- Time helpers ----------
  // Offset of a time zone from UTC at a given instant, in minutes
  function tzOffset(tz, ms) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit'}).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / 60000) * 60000) / 60000;
  }
  // UTC instant of a local wall-clock time ('YYYY-MM-DD', hour) in a time zone
  function zoned(date, hour, tz) {
    const [y, m, d] = date.split('-').map(Number), guess = Date.UTC(y, m - 1, d, hour);
    return guess - tzOffset(tz, guess - tzOffset(tz, guess) * 60000) * 60000;
  }
  const addDays = (date, n) => { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  const localDate = (ms, tz) => new Intl.DateTimeFormat('en-CA', {timeZone: tz}).format(new Date(ms));
  const localHm = (ms, tz) => new Date(ms).toLocaleTimeString('fr-FR', {timeZone: tz, hour: '2-digit', minute: '2-digit'});

  // Morning / evening civil twilight (sun 6° below the horizon) for a calendar date, as UTC instants.
  // Standard almanac algorithm, accurate to a couple of minutes.
  function civilTwilight(lat, lon, date) { return sunTimes(lat, lon, date, 96); }
  function sunriseSunset(lat, lon, date) { const t = sunTimes(lat, lon, date, 90.833); return {sunrise: t.dawn, sunset: t.dusk}; }
  function sunTimes(lat, lon, date, zenith) {
    const [y, m, d] = date.split('-').map(Number), r = Math.PI / 180;
    const n = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 864e5), lngHour = lon / 15;
    const calc = rising => {
      const t = n + ((rising ? 6 : 18) - lngHour) / 24, M = 0.9856 * t - 3.289;
      const L = (M + 1.916 * Math.sin(M * r) + 0.020 * Math.sin(2 * M * r) + 282.634 + 360) % 360;
      let ra = (Math.atan(0.91764 * Math.tan(L * r)) / r + 360) % 360;
      ra = (ra + Math.floor(L / 90) * 90 - Math.floor(ra / 90) * 90) / 15;
      const sinDec = 0.39782 * Math.sin(L * r), cosDec = Math.cos(Math.asin(sinDec));
      const cosH = (Math.cos(zenith * r) - sinDec * Math.sin(lat * r)) / (cosDec * Math.cos(lat * r));
      if (cosH > 1 || cosH < -1) return null;
      const h = (rising ? 360 - Math.acos(cosH) / r : Math.acos(cosH) / r) / 15;
      const ut = ((h + ra - 0.06571 * t - 6.622 - lngHour) % 24 + 24) % 24;
      return Date.UTC(y, m - 1, d) + ut * HOUR;
    };
    return {dawn: calc(true), dusk: calc(false)};
  }

  // Periods of a local date: morning = civil dawn → 13:00, afternoon = 13:00 → civil dusk,
  // night (SERA) = end of evening civil twilight → beginning of next morning civil twilight
  function periodsFor({lat, lon, tz, date, kinds, min}) {
    const tw = civilTwilight(lat, lon, date), next = civilTwilight(lat, lon, addDays(date, 1)), noon = zoned(date, 13, tz);
    const night = {vis: Math.max(min.vis, SERA_NIGHT.vis), ceil: Math.max(min.ceil, SERA_NIGHT.ceil), gust: min.gust};
    const all = {
      morning: {id: 'morning', label: 'Matin', start: tw.dawn, end: noon, min},
      afternoon: {id: 'afternoon', label: 'Après-midi', start: noon, end: tw.dusk, min},
      night: {id: 'night', label: 'Vol de nuit', start: tw.dusk, end: next.dawn, min: night, night: true}
    };
    return kinds.map(k => all[k]).filter(p => p.start != null && p.end != null && p.end > p.start);
  }

  // ---------- Forecast ----------
  async function fetchModel(lat, lon, model, fetchFn) {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${VARS}` +
      `&models=${model}&wind_speed_unit=kn&timezone=GMT&forecast_days=4`;
    const r = await fetchFn(url);
    if (!r.ok) throw new Error(`${model} ${r.status}`);
    const j = await r.json();
    if (!j.hourly || !Array.isArray(j.hourly.time)) throw new Error(`${model}: réponse vide`);
    // Times are UTC ("YYYY-MM-DDTHH:00"): index them by instant
    const idx = new Map(j.hourly.time.map((t, i) => [Date.parse(t + ':00Z'), i]));
    return {model, h: j.hourly, idx};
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
    if (vis != null && vis < min.vis) r.push({k: 'visibilité', t: `visi ${Math.round(vis / 100) * 100} m`});
    if (low != null && low >= 60 && t != null && td != null) {
      const base = Math.max(0, Math.round((t - td) * 4) * 100);
      if (base < min.ceil) r.push({k: 'plafond', t: `plafond ~${base} ft`});
    }
    if (wc != null && BAD_CODES[wc]) r.push({k: BAD_CODES[wc], t: BAD_CODES[wc]});
    const w = Math.max(gust || 0, wind || 0);
    if (w > min.gust) r.push({k: 'vent', t: `rafales ${Math.round(w)} kt`});
    return r;
  }

  // Student solo rules (Astonfly OM C.1.5 and D.02.2.6.9): visibility > 5 km, ceiling > 1 000 ft above the circuit,
  // crosswind on the mean wind (gusts disregarded) within the student's limit (15 kt max), no dangerous phenomena.
  // rule = {circuit: circuit height in ft above the aerodrome, xwind: kt, rwys: runway headings in degrees}
  function crosswind(dir, speed, rwys) {
    // Runway with the most headwind; returns its crosswind component
    let best = null;
    for (const q of rwys) {
      const a = (dir - q) * Math.PI / 180, head = speed * Math.cos(a), cross = Math.abs(speed * Math.sin(a));
      if (!best || head > best.head) best = {rwy: q, head, cross};
    }
    return best;
  }
  function soloIssues(h, i, rule) {
    const r = [];
    const vis = at(h, 'visibility', i), low = at(h, 'cloud_cover_low', i);
    const t = at(h, 'temperature_2m', i), td = at(h, 'dew_point_2m', i);
    const wind = at(h, 'wind_speed_10m', i), dir = at(h, 'wind_direction_10m', i), wc = at(h, 'weather_code', i);
    if (vis != null && vis <= 5000) r.push({k: 'visibilité', t: `visi ${Math.round(vis / 100) * 100} m`});
    if (low != null && low >= 60 && t != null && td != null) {
      const base = Math.max(0, Math.round((t - td) * 4) * 100);
      if (base <= rule.circuit + 1000) r.push({k: 'plafond', t: `plafond ~${base} ft`});
    }
    if (wc != null && BAD_CODES[wc]) r.push({k: BAD_CODES[wc], t: BAD_CODES[wc]});
    if (wind != null && dir != null) {
      const x = crosswind(dir, wind, rule.rwys);
      if (x.cross > rule.xwind) r.push({k: 'vent traversier', t: `traversier ${Math.round(x.cross)} kt`});
    }
    return r;
  }
  // Solo window: from morning civil twilight to one hour before sunset (landing back at base)
  function soloPeriod({lat, lon, date, rule}) {
    const tw = civilTwilight(lat, lon, date), ss = sunriseSunset(lat, lon, date);
    return {id: 'solo', label: 'Solo élève', start: tw.dawn, end: ss.sunset - HOUR, sunset: ss.sunset, min: rule};
  }

  // Hourly chance of VFR within a period; an hour belongs to the period when its middle falls inside
  function evaluate(models, period, issuesFn) {
    issuesFn = issuesFn || hourIssues;
    const hours = [];
    for (let t = Math.floor(period.start / HOUR) * HOUR; t < period.end; t += HOUR) {
      const mid = t + HOUR / 2;
      if (mid < period.start || mid >= period.end) continue;
      let good = 0, n = 0;
      const issues = {};
      for (const m of models) {
        const i = m.idx.get(t);
        // Beyond a model's range the values are null: that model does not vote for this hour
        if (i == null || (at(m.h, 'temperature_2m', i) == null && at(m.h, 'cloud_cover_low', i) == null)) continue;
        n++;
        const iss = issuesFn(m.h, i, period.min);
        if (!iss.length) good++;
        for (const x of iss) issues[x.k] = x.t;
      }
      hours.push({t, p: n ? good / n : null, n, issues});
    }
    const known = hours.filter(x => x.p != null);
    const p = known.length ? Math.round(known.reduce((s, x) => s + x.p, 0) / known.length * 20) * 5 : null;
    // Longest run of consecutive hours where at least 75 % of the models agree on VFR
    let best = null, cur = null;
    for (const x of hours) {
      if (x.p != null && x.p >= 0.75) {
        cur = cur ? {a: cur.a, b: x.t + HOUR} : {a: x.t, b: x.t + HOUR};
        if (!best || cur.b - cur.a > best.b - best.a) best = {...cur};
      } else cur = null;
    }
    // Keep the best window inside the period limits (hours are whole, the period is not)
    if (best) best = {a: Math.max(best.a, period.start), b: Math.min(best.b, period.end)};
    return {...period, p, hours, best};
  }

  // Outlook of one local date, period by period
  async function dayOutlook({lat, lon, tz, date, kinds, min, solo, fetchFn}) {
    const res = await Promise.allSettled(MODELS.map(m => fetchModel(lat, lon, m, fetchFn)));
    const ok = res.filter(x => x.status === 'fulfilled').map(x => x.value);
    if (!ok.length) throw new Error('Aucun modèle météo disponible');
    const periods = periodsFor({lat, lon, tz, date, kinds, min}).map(p => evaluate(ok, p));
    const soloRes = solo ? evaluate(ok, soloPeriod({lat, lon, date, rule: solo}), soloIssues) : null;
    return {date, periods, solo: soloRes, models: ok.map(m => m.model)};
  }

  const verdict = p => (p == null ? 'Pas de données' : p >= 70 ? 'Favorable' : p >= 40 ? 'Incertain' : 'Défavorable');

  g.FIT_FORECAST = {dayOutlook, periodsFor, civilTwilight, sunriseSunset, crosswind, verdict, localDate, localHm, addDays, MODELS, SERA_NIGHT};
})(globalThis);

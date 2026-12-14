// VFR outlook by period (morning, afternoon, night) from several Open-Meteo weather models.
// Shared by the app (browser) and the daily notification script (Node): it only defines globalThis.FIT_FORECAST.
(function (g) {
  const MODELS = ['meteofrance_seamless', 'icon_seamless', 'ecmwf_ifs025', 'gfs_seamless'];
  const VARS = 'temperature_2m,dew_point_2m,cloud_cover_low,visibility,wind_speed_10m,wind_gusts_10m,wind_direction_10m,weather_code';
  const HOUR = 3600e3;
  // Days fetched per model: the same request serves the day detail and the 7-day view (Météo-France stops after ~4 days)
  const DAYS = 8;

  // WMO weather codes that rule out a VFR training flight
  const BAD_CODES = {
    45: 'fog', 48: 'freezing fog', 56: 'freezing drizzle', 57: 'freezing drizzle',
    65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain', 75: 'heavy snow',
    82: 'violent showers', 86: 'heavy snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with hail'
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
  const localHm = (ms, tz) => new Date(ms).toLocaleTimeString('en-GB', {timeZone: tz, hour: '2-digit', minute: '2-digit'});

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
      morning: {id: 'morning', label: 'Morning', start: tw.dawn, end: noon, min},
      afternoon: {id: 'afternoon', label: 'Afternoon', start: noon, end: tw.dusk, min},
      night: {id: 'night', label: 'Night flight', start: tw.dusk, end: next.dawn, min: night, night: true}
    };
    return kinds.map(k => all[k]).filter(p => p.start != null && p.end != null && p.end > p.start);
  }

  // ---------- Forecast ----------
  async function fetchModel(lat, lon, model, fetchFn) {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=${VARS}` +
      `&models=${model}&wind_speed_unit=kn&timezone=GMT&forecast_days=${DAYS}`;
    const r = await fetchFn(url);
    if (!r.ok) throw new Error(`${model} ${r.status}`);
    const j = await r.json();
    if (!j.hourly || !Array.isArray(j.hourly.time)) throw new Error(`${model}: empty response`);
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
    if (vis != null && vis < min.vis) r.push({k: 'visibility', t: `vis ${Math.round(vis / 100) * 100} m`});
    if (low != null && low >= 60 && t != null && td != null) {
      const base = Math.max(0, Math.round((t - td) * 4) * 100);
      if (base < min.ceil) r.push({k: 'ceiling', t: `ceiling ~${base} ft`});
    }
    if (wc != null && BAD_CODES[wc]) r.push({k: BAD_CODES[wc], t: BAD_CODES[wc]});
    const w = Math.max(gust || 0, wind || 0);
    if (w > min.gust) r.push({k: 'wind', t: `gusts ${Math.round(w)} kt`});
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
    if (vis != null && vis <= 5000) r.push({k: 'visibility', t: `vis ${Math.round(vis / 100) * 100} m`});
    if (low != null && low >= 60 && t != null && td != null) {
      const base = Math.max(0, Math.round((t - td) * 4) * 100);
      if (base <= rule.circuit + 1000) r.push({k: 'ceiling', t: `ceiling ~${base} ft`});
    }
    if (wc != null && BAD_CODES[wc]) r.push({k: BAD_CODES[wc], t: BAD_CODES[wc]});
    if (wind != null && dir != null) {
      const x = crosswind(dir, wind, rule.rwys);
      if (x.cross > rule.xwind) r.push({k: 'crosswind', t: `crosswind ${Math.round(x.cross)} kt`});
    }
    return r;
  }
  // Traffic circuit in class G airspace at and below 3 000 ft AMSL (SERA.5001): clear of cloud and with the surface in sight,
  // flight visibility rule.vis (France: 1 500 m at 140 kt IAS or less; elsewhere 5 km unless the authority allows less).
  // Night (SERA.5005(c)): ceiling at least 1 500 ft and visibility 5 km.
  // rule = {circuit: circuit height in ft above the aerodrome, vis: m, ceil: minimum ceiling in ft (0 by day)}
  function circuitIssues(h, i, rule) {
    const r = [];
    const vis = at(h, 'visibility', i), low = at(h, 'cloud_cover_low', i);
    const t = at(h, 'temperature_2m', i), td = at(h, 'dew_point_2m', i), wc = at(h, 'weather_code', i);
    if (vis != null && vis < rule.vis) r.push({k: 'visibility', t: `vis ${Math.round(vis / 100) * 100} m`});
    if (low != null && low >= 60 && t != null && td != null) {
      const base = Math.max(0, Math.round((t - td) * 4) * 100);
      if (base <= rule.circuit) r.push({k: 'cloud at circuit height', t: `base ~${base} ft`});
      else if (base < rule.ceil) r.push({k: 'night ceiling', t: `ceiling ~${base} ft`});
    }
    if (wc != null && BAD_CODES[wc]) r.push({k: BAD_CODES[wc], t: BAD_CODES[wc]});
    return r;
  }
  // Club mission limits (Canavia WeSee): day VFR minima plus mean wind, gust, gust spread and crosswind limits
  // rule = {vis, ceil, maxWind, maxGust, maxGustSpread, maxCrosswind, rwys}
  function missionIssues(h, i, rule) {
    const r = hourIssues(h, i, {vis: rule.vis, ceil: rule.ceil, gust: 999});
    const wind = at(h, 'wind_speed_10m', i), gust = at(h, 'wind_gusts_10m', i), dir = at(h, 'wind_direction_10m', i);
    if (wind != null && wind > rule.maxWind) r.push({k: 'wind', t: `wind ${Math.round(wind)} kt`});
    if (gust != null && gust > rule.maxGust) r.push({k: 'gusts', t: `gusts ${Math.round(gust)} kt`});
    if (gust != null && wind != null && gust - wind > rule.maxGustSpread) r.push({k: 'gust spread', t: `gust spread ${Math.round(gust - wind)} kt`});
    if (wind != null && dir != null) {
      const x = crosswind(dir, wind, rule.rwys);
      if (x.cross > rule.maxCrosswind) r.push({k: 'crosswind', t: `crosswind ${Math.round(x.cross)} kt`});
    }
    return r;
  }
  function missionPeriod({lat, lon, date, rule}) {
    const tw = civilTwilight(lat, lon, date);
    return {id: rule.id, label: rule.label, start: tw.dawn, end: tw.dusk, min: rule};
  }
  function circuitPeriods({lat, lon, tz, date, kinds, rule}) {
    return periodsFor({lat, lon, tz, date, kinds, min: {vis: 0, ceil: 0, gust: 999}}).map(p => ({...p,
      min: p.night ? {circuit: rule.circuit, vis: Math.max(rule.vis, SERA_NIGHT.vis), ceil: SERA_NIGHT.ceil} : {circuit: rule.circuit, vis: rule.vis, ceil: 0}}));
  }

  // Solo window: from morning civil twilight to one hour before sunset (landing back at base)
  function soloPeriod({lat, lon, date, rule}) {
    const tw = civilTwilight(lat, lon, date), ss = sunriseSunset(lat, lon, date);
    return {id: 'solo', label: 'Student solo', start: tw.dawn, end: ss.sunset - HOUR, sunset: ss.sunset, min: rule};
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
  async function dayOutlook({lat, lon, tz, date, kinds, min, solo, circuit, missions, fetchFn}) {
    const res = await Promise.allSettled(MODELS.map(m => fetchModel(lat, lon, m, fetchFn)));
    const ok = res.filter(x => x.status === 'fulfilled').map(x => x.value);
    if (!ok.length) throw new Error('No weather model available');
    const periods = periodsFor({lat, lon, tz, date, kinds, min}).map(p => evaluate(ok, p));
    const soloRes = solo ? evaluate(ok, soloPeriod({lat, lon, date, rule: solo}), soloIssues) : null;
    const circ = circuit ? circuitPeriods({lat, lon, tz, date, kinds, rule: circuit}).map(p => evaluate(ok, p, circuitIssues)) : null;
    const miss = missions ? missions.map(rule => evaluate(ok, missionPeriod({lat, lon, date, rule}), missionIssues)) : null;
    return {date, periods, solo: soloRes, circuit: circ, missions: miss, models: ok.map(m => m.model)};
  }

  // 7-day view: VFR chance per period for each day (models vote while in range: Météo-France ~4 days,
  // ICON ~7, ECMWF and GFS beyond), plus a daily weather summary from Open-Meteo's best model for the place.
  async function weekOutlook({lat, lon, tz, kinds, min, days = 7, fetchFn}) {
    const sumUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant,precipitation_sum` +
      `&wind_speed_unit=kn&timezone=${encodeURIComponent(tz)}&forecast_days=${DAYS}`;
    const [res, sum] = await Promise.all([
      Promise.allSettled(MODELS.map(m => fetchModel(lat, lon, m, fetchFn))),
      fetchFn(sumUrl).then(r => (r.ok ? r.json() : null)).catch(() => null)
    ]);
    const ok = res.filter(x => x.status === 'fulfilled').map(x => x.value);
    if (!ok.length) throw new Error('No weather model available');
    const d = sum && sum.daily, today = localDate(Date.now(), tz), out = [];
    for (let k = 0; k < days; k++) {
      const date = addDays(today, k), i = d && Array.isArray(d.time) ? d.time.indexOf(date) : -1;
      const periods = periodsFor({lat, lon, tz, date, kinds, min}).map(p => evaluate(ok, p))
        .map(p => ({id: p.id, label: p.label, p: p.p, n: Math.max(0, ...p.hours.map(h => h.n))}));
      const v = key => (i >= 0 && d[key] ? d[key][i] : null);
      out.push({date, periods, wx: i < 0 ? null : {code: v('weather_code'), tmax: v('temperature_2m_max'), tmin: v('temperature_2m_min'),
        wind: v('wind_speed_10m_max'), gust: v('wind_gusts_10m_max'), dir: v('wind_direction_10m_dominant'), rain: v('precipitation_sum')}});
    }
    return {days: out, models: ok.map(m => m.model)};
  }

  // ---------- IFR planning (Part-NCO) ----------
  // Several points in one request per model (Open-Meteo accepts comma-separated coordinates)
  async function fetchPoints(points, model, fetchFn) {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${points.map(p => p.lat).join(',')}&longitude=${points.map(p => p.lon).join(',')}` +
      `&hourly=${VARS}&models=${model}&wind_speed_unit=kn&timezone=GMT&forecast_days=4`;
    const r = await fetchFn(url);
    if (!r.ok) throw new Error(`${model} ${r.status}`);
    let j = await r.json();
    if (!Array.isArray(j)) j = [j];
    const out = {};
    points.forEach((p, k) => {
      const h = j[k] && j[k].hourly;
      if (h && Array.isArray(h.time)) out[p.id] = {h, idx: new Map(h.time.map((t, i) => [Date.parse(t + ':00Z'), i]))};
    });
    return {model, pts: out};
  }

  // Ceiling (ft) and visibility (m) estimated from one model hour; null when the model has no data
  function wxAt(m, id, t) {
    const d = m.pts[id];
    if (!d) return null;
    const i = d.idx.get(t);
    if (i == null) return null;
    const h = d.h, low = at(h, 'cloud_cover_low', i), tt = at(h, 'temperature_2m', i), td = at(h, 'dew_point_2m', i);
    if (low == null && tt == null) return null;
    const ceil = low != null && low >= 60 && tt != null && td != null ? Math.max(0, Math.round((tt - td) * 4) * 100) : Infinity;
    const vis = at(h, 'visibility', i), wc = at(h, 'weather_code', i);
    return {ceil, vis: vis == null ? Infinity : vis, ts: wc >= 95, wdir: at(h, 'wind_direction_10m', i), wspd: at(h, 'wind_speed_10m', i)};
  }

  // Approach expected with the wind: runway with at most 5 kt of tailwind and the lowest minima;
  // calm wind or unknown wind: lowest minima; only tailwind runways: the one with the most headwind
  const appsOf = ad => (ad.apps && ad.apps.length ? ad.apps : [{name: '', rwy: null, dh: ad.dh, vis: ad.vis}]);
  function appFor(ad, w) {
    const apps = appsOf(ad), lowest = list => list.reduce((a, b) => (b.dh < a.dh ? b : a));
    if (apps.length === 1) return apps[0];
    if (!w || w.wdir == null || w.wspd == null || w.wspd < 5) return lowest(apps);
    const head = a => (a.rwy == null ? 0 : w.wspd * Math.cos((w.wdir - a.rwy) * Math.PI / 180));
    const ok = apps.filter(a => head(a) >= -5);
    return ok.length ? lowest(ok) : apps.reduce((a, b) => (head(b) > head(a) ? b : a));
  }
  // Destination usable at ETA (aerodrome operating minima): visibility at or above the approach minimum,
  // and for a type A approach (MDH 250 ft or more) a ceiling at or above the MDH
  function destOk(w, ad) {
    if (!w) return null;
    const a = appFor(ad, w);
    return w.vis >= a.vis && (a.dh < 250 || w.ceil >= a.dh) && !w.ts;
  }
  // NCO.OP.140: no destination alternate needed if, from 1 h before to 1 h after ETA, ceiling >= DH/MDH + 1 000 ft and visibility >= 5 km
  function noAltNeeded(ws, ad) { return ws.every(w => w && w.ceil >= appFor(ad, w).dh + 1000 && w.vis >= 5000); }
  // NCO.OP.143 planning minima for a destination alternate over the same window
  const altNeed = (ad, a) => !ad.iap ? {ceil: Math.max(2000, ad.msa || 0), vis: 5000}
    : a.dh < 250 ? {ceil: a.dh + 200, vis: 1500} : {ceil: a.dh + 400, vis: 3000};
  function altPlanOk(ws, ad) {
    return ws.every(w => { if (!w || w.ts) return false; const n = altNeed(ad, ad.iap ? appFor(ad, w) : null); return w.ceil >= n.ceil && w.vis >= n.vis; });
  }
  const altNeedText = (ad, a) => { const n = altNeed(ad, a); return `${a && a.name ? a.name + ': ' : ''}ceiling ≥ ${n.ceil} ft, vis ≥ ${n.vis >= 3000 ? n.vis / 1000 + ' km' : n.vis + ' m'}`; };
  const distNm = (a, b) => {
    const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 3440.065 * 2 * Math.asin(Math.sqrt(h));
  };

  // IFR outlook for arrivals at `dest` during each period. ads: aerodromes {id, lat, lon, iap, dh, vis, msa}
  async function ifrOutlook({tz, date, kinds, dest, ads, fetchFn}) {
    const D = ads.find(a => a.id === dest);
    if (!D) throw new Error('Unknown destination');
    if (!D.iap) throw new Error(`${D.id} has no instrument approach: pick another IFR destination`);
    const complete = a => appsOf(a).every(x => x.dh != null && x.vis != null);
    if (!complete(D)) throw new Error(`Enter the approach minima for ${D.id} (DH/MDH and visibility)`);
    // Usable alternates: with complete approach minima, or without any instrument approach (NCO.OP.143 case 3)
    const alts = ads.filter(a => a.id !== dest && (a.iap === false || complete(a))).map(a => ({...a, nm: distNm(D, a)})).sort((a, b) => a.nm - b.nm);
    const pts = [D, ...alts];
    const res = await Promise.allSettled(MODELS.map(m => fetchPoints(pts, m, fetchFn)));
    const ok = res.filter(x => x.status === 'fulfilled').map(x => x.value);
    if (!ok.length) throw new Error('No weather model available');
    const periods = periodsFor({lat: D.lat, lon: D.lon, tz, date, kinds, min: {vis: 0, ceil: 0, gust: 99}}).map(pr => {
      const hours = [];
      for (let t = Math.floor(pr.start / HOUR) * HOUR; t < pr.end; t += HOUR) {
        const mid = t + HOUR / 2;
        if (mid < pr.start || mid >= pr.end) continue;
        let n = 0, good = 0, needAlt = 0, destBad = 0;
        const altCount = {}, appCount = {}, altApp = {};
        for (const m of ok) {
          const win = [t - HOUR, t, t + HOUR].map(x => wxAt(m, D.id, x));
          if (!win[1]) continue;
          n++;
          const da = appFor(D, win[1]).name; appCount[da] = (appCount[da] || 0) + 1;
          if (!destOk(win[1], D)) { destBad++; continue; }
          if (noAltNeeded(win, D)) { good++; continue; }
          needAlt++;
          const a = alts.find(x => altPlanOk([t - HOUR, t, t + HOUR].map(y => wxAt(m, x.id, y)), x));
          if (a) { good++; altCount[a.id] = (altCount[a.id] || 0) + 1; altApp[a.id] = a.iap ? appFor(a, wxAt(m, a.id, t)) : null; }
        }
        // Proposed alternate: the nearest one that meets the planning minima in most models
        const alt = Object.keys(altCount).sort((a, b) => altCount[b] - altCount[a] || alts.find(x => x.id === a).nm - alts.find(x => x.id === b).nm)[0] || null;
        const app = Object.keys(appCount).sort((a, b) => appCount[b] - appCount[a])[0] || '';
        hours.push({t, n, p: n ? good / n : null, needAlt: n ? needAlt / n : 0, destBad: n ? destBad / n : 0, alt, altApp: alt ? altApp[alt] : null, app});
      }
      const known = hours.filter(h => h.p != null);
      const p = known.length ? Math.round(known.reduce((s, h) => s + h.p, 0) / known.length * 20) * 5 : null;
      // Alternate for the period: proposed most often, nearest first
      const tally = {};
      for (const h of hours) if (h.alt && h.needAlt > 0) tally[h.alt] = (tally[h.alt] || 0) + 1;
      const altId = Object.keys(tally).sort((a, b) => tally[b] - tally[a] || alts.find(x => x.id === a).nm - alts.find(x => x.id === b).nm)[0];
      const alt = altId ? alts.find(x => x.id === altId) : null;
      const appTally = {};
      for (const h of hours) if (h.app) appTally[h.app] = (appTally[h.app] || 0) + 1;
      const destApp = Object.keys(appTally).sort((a, b) => appTally[b] - appTally[a])[0] || '';
      const aApp = alt ? (hours.find(h => h.alt === alt.id && h.altApp) || {}).altApp || appsOf(alt)[0] : null;
      return {...pr, p, hours, destApp, alt: alt ? {id: alt.id, name: alt.name, nm: alt.nm, need: altNeedText(alt, alt.iap ? aApp : null)} : null,
        altNeeded: hours.some(h => h.needAlt > 0), destBadHours: hours.filter(h => h.destBad >= 0.5).map(h => h.t)};
    });
    return {dest: D.id, periods, models: ok.map(m => m.model)};
  }

  const verdict = p => (p == null ? 'No data' : p >= 70 ? 'Favourable' : p >= 40 ? 'Uncertain' : 'Unfavourable');

  g.FIT_FORECAST = {dayOutlook, weekOutlook, ifrOutlook, periodsFor, civilTwilight, sunriseSunset, crosswind, verdict, localDate, localHm, addDays, MODELS, SERA_NIGHT};
})(globalThis);

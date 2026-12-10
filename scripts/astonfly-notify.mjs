// Daily check run by GitHub Actions: tomorrow's VFR outlook from LFPN (morning, afternoon, night),
// pushed to the phone through ntfy when at least one period is favourable.
// Environment: NTFY_TOPIC (required, repository secret), THRESHOLD (optional, default 70),
// ALWAYS=1 to notify even when no period is favourable.
import '../forecast.js';

const F = globalThis.FIT_FORECAST;
const topic = process.env.NTFY_TOPIC;
if (!topic) { console.error('NTFY_TOPIC is missing'); process.exit(1); }
const threshold = Number(process.env.THRESHOLD || 70);
const tz = 'Europe/Paris';

const date = F.localDate(Date.now() + 86400000, tz);
const label = new Date(date + 'T12:00:00Z').toLocaleDateString('fr-FR', {weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC'});
const r = await F.dayOutlook({lat: 48.7519, lon: 2.1061, tz, date, kinds: ['morning', 'afternoon', 'night'],
  min: {vis: 5000, ceil: 1500, gust: 25},
  // Student solo (OM C.1.5): circuit 1 200 ft QNH at LFPN (elevation 538 ft), crosswind 15 kt max, runways 07/25
  solo: {circuit: 1200 - 538, xwind: 15, rwys: [70, 250]}, fetchFn: fetch});

const hm = t => F.localHm(t, tz);
const lines = [`LFPN ${label}`];
for (const p of r.periods) {
  const limits = [...new Set(p.hours.flatMap(h => Object.keys(h.issues)))];
  lines.push(`${p.label} (${hm(p.start)}–${hm(p.end)}) : ${p.p == null ? '—' : p.p + ' %'} · ${F.verdict(p.p)}` +
    (p.best ? ` · créneau ${hm(p.best.a)}–${hm(p.best.b)}` : '') + (limits.length ? ` · ${limits.join(', ')}` : ''));
}
if (r.solo) {
  const s = r.solo, limits = [...new Set(s.hours.flatMap(h => Object.keys(h.issues)))];
  lines.push(`Solo élève (${hm(s.start)}–${hm(s.end)}) : ${s.p == null ? '—' : s.p + ' %'}` +
    (s.best ? ` · créneau ${hm(s.best.a)}–${hm(s.best.b)}` : '') + (limits.length ? ` · ${limits.join(', ')}` : ''));
}
lines.push(`Modèles : ${r.models.length}/4. Indicatif, à confirmer avec TAF et briefing officiel.`);
console.log(lines.join('\n'));

const good = r.periods.filter(p => p.p != null && p.p >= threshold);
if (!good.length && process.env.ALWAYS !== '1') { console.log('No favourable period: no notification sent'); process.exit(0); }

const res = await fetch('https://ntfy.sh/', {
  method: 'POST',
  headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({
    topic,
    title: good.length ? `Vols Astonfly demain : ${good.map(p => p.label.toLowerCase()).join(', ')} favorable${good.length > 1 ? 's' : ''}` : 'Vols Astonfly demain : pas de période favorable',
    message: lines.join('\n'),
    tags: good.length ? ['airplane', 'white_check_mark'] : ['airplane'],
    click: 'https://facoratmaxime.github.io/kit-fi/#astonfly'
  })
});
if (!res.ok) { console.error('ntfy error', res.status, await res.text()); process.exit(1); }
console.log('Notification sent');

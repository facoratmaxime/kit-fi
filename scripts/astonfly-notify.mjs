// Daily check run by GitHub Actions: tomorrow's VFR outlook from LFPN, pushed to the phone through ntfy.
// Environment: NTFY_TOPIC (required, repository secret), THRESHOLD (optional, default 70),
// ALWAYS=1 to notify even when the outlook is not favourable.
import '../forecast.js';

const {outlook, verdict} = globalThis.FIT_FORECAST;
const topic = process.env.NTFY_TOPIC;
if (!topic) { console.error('NTFY_TOPIC is missing'); process.exit(1); }
const threshold = Number(process.env.THRESHOLD || 70);

// Tomorrow's date in Paris time
const parisDate = ms => new Intl.DateTimeFormat('en-CA', {timeZone: 'Europe/Paris'}).format(new Date(ms));
const date = parisDate(Date.now() + 86400000);
const label = new Intl.DateTimeFormat('fr-FR', {timeZone: 'Europe/Paris', weekday: 'long', day: 'numeric', month: 'long'}).format(new Date(Date.now() + 86400000));

const r = await outlook({lat: 48.7519, lon: 2.1061, date, from: 8, to: 18, min: {vis: 5000, ceil: 1500, gust: 25}, fetchFn: fetch});
const v = verdict(r.p);
const reasons = [...new Set(r.hours.flatMap(h => Object.keys(h.issues)))];
const lines = [
  `LFPN ${label} (8h–18h) : ${r.p} % · ${v}`,
  r.best ? `Meilleur créneau : ${r.best.a}h–${r.best.b}h` : 'Aucun créneau où les modèles s’accordent sur du VFR',
  reasons.length ? `Limitant : ${reasons.join(', ')}` : '',
  `Modèles : ${r.models.length}/4. Estimation indicative, à confirmer avec TAF et briefing officiel.`
].filter(Boolean);
console.log(lines.join('\n'));

if (r.p == null || (r.p < threshold && process.env.ALWAYS !== '1')) { console.log('Not favourable: no notification sent'); process.exit(0); }

const res = await fetch('https://ntfy.sh/', {
  method: 'POST',
  headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({
    topic,
    title: `Vols Astonfly demain : ${r.p} % VFR`,
    message: lines.join('\n'),
    tags: r.p >= threshold ? ['airplane', 'white_check_mark'] : ['airplane'],
    click: 'https://facoratmaxime.github.io/kit-fi/#astonfly'
  })
});
if (!res.ok) { console.error('ntfy error', res.status, await res.text()); process.exit(1); }
console.log('Notification sent');

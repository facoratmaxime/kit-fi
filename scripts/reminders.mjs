// Daily reminders run by GitHub Actions, pushed to the phone through ntfy:
// - expiries (medical, revalidations, FCL.055…) at 60, 30, 14, 7, 1 and 0 days, then every Monday once expired;
// - on the 1st of the month: time to close and bill last month.
// Environment: NTFY_TOPIC (required), DEADLINES (optional repository secret: JSON [{"n": name, "d": "YYYY-MM-DD"}],
// copied from the app's Expiries tool — kept as a secret so it never lands in the public repository).
const topic = process.env.NTFY_TOPIC;
if (!topic) { console.error('NTFY_TOPIC is missing'); process.exit(1); }
const APP = 'https://facoratmaxime.github.io/kit-fi/';
const tz = 'Europe/Paris';
const today = new Intl.DateTimeFormat('en-CA', {timeZone: tz}).format(new Date());
const days = iso => Math.round((Date.parse(iso + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 864e5);
const fmt = iso => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', {day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC'});

async function send(title, message, tags, click) {
  const r = await fetch('https://ntfy.sh/', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({topic, title, message, tags, click})});
  if (!r.ok) { console.error('ntfy error', r.status, await r.text()); process.exitCode = 1; } else console.log('Sent:', title);
}

// Expiries
let list = [];
try { list = JSON.parse(process.env.DEADLINES || '[]'); } catch (e) { console.error('DEADLINES is not valid JSON'); }
const STEPS = [60, 30, 14, 7, 1, 0];
const monday = new Date(today + 'T12:00:00Z').getUTCDay() === 1;
const due = list.filter(x => x && x.d).map(x => ({...x, n: String(x.n || 'Expiry'), left: days(x.d)}))
  .filter(x => STEPS.includes(x.left) || (x.left < 0 && monday)).sort((a, b) => a.left - b.left);
if (due.length) {
  const line = x => `${x.n}: ${x.left < 0 ? `expired since ${fmt(x.d)}` : x.left === 0 ? 'expires today' : `${x.left} day${x.left !== 1 ? 's' : ''} left (${fmt(x.d)})`}`;
  const worst = due[0];
  await send(due.length === 1 ? `Expiry: ${worst.n}` : `${due.length} expiries to check`, due.map(line).join('\n'),
    [worst.left <= 7 ? 'warning' : 'calendar'], APP + '#tools');
} else console.log(`No expiry reminder today (${list.length} tracked)`);

// Month close on the 1st
if (today.endsWith('-01') || process.env.FORCE_MONTH === '1') {
  const [y, m] = today.split('-').map(Number), prev = new Date(Date.UTC(y, m - 2, 1));
  const label = prev.toLocaleDateString('en-GB', {month: 'long', year: 'numeric', timeZone: 'UTC'});
  await send(`Close ${label}`, `Import the Flightlogger exports (logbook and activities report) and MyFlightBook, check the flights without an invoice, then copy each client’s total for Indy.`,
    ['moneybag'], APP + '#factu');
}

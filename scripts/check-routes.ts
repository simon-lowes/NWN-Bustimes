/**
 * Compares server/routes.ts with the stops of every trip on bustimes.org, for one weekday,
 * Saturday and Sunday. Run it with `npm run check-routes`. It takes a few minutes, because it
 * asks for one trip at a time. Dates can be given instead: `npm run check-routes -- 2027-01-05`.
 */
import { getAttributeValue, textContent } from 'domutils';
import { nextDateStr, nextPageTime, parseHtml, select, STOP_NAMES, todayStr } from '../server/departures.js';
import { ROUTES } from '../server/routes.js';

async function get(path: string): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 300 * attempt ** 3));
    const res = await fetch(`https://bustimes.org${path}`, {
      headers: { 'User-Agent': 'NWN-Bustimes/1.0' },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return res;
    if (attempt === 4) throw new Error(`${path} returned ${res.status}`);
  }
}

/** The next weekday, Saturday and Sunday from a week ahead, to stay clear of today's changes. */
function sampleDates(): string[] {
  let date = todayStr();
  const found = new Map<string, string>();
  for (let day = 1; day <= 14; day++) {
    date = nextDateStr(date);
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    const kind = weekday === 0 ? 'Sunday' : weekday === 6 ? 'Saturday' : 'weekday';
    if (day >= 7 && !found.has(kind)) found.set(kind, date);
  }
  return [...found.values()];
}

const stopsByTrip = new Map<string, Array<{ code: string | null; name: string }>>();
async function tripStops(id: string) {
  let stops = stopsByTrip.get(id);
  if (!stops) {
    const trip = (await (await get(`/api/trips/${id}/`)).json()) as {
      times: Array<{ stop: { atco_code: string | null; name: string } }>;
    };
    stops = trip.times.map(({ stop }) => ({ code: stop.atco_code, name: stop.name.replaceAll('’', "'") }));
    stopsByTrip.set(id, stops);
  }
  return stops;
}

const dates = process.argv.length > 2 ? process.argv.slice(2) : sampleDates();
const problems = new Set<string>();
const seen = new Set<string>();
let checked = 0;

for (const date of dates) {
  for (const [stand, routes] of Object.entries(ROUTES)) {
    for (let time: string | null = '00:00'; time; ) {
      const html = await (await get(`/stops/${stand}/departures?date=${date}&time=${encodeURIComponent(time)}`)).text();
      for (const row of select('table tbody tr', parseHtml(html))) {
        const [lineCell] = select('td', row);
        const [tripLink] = select('a[href^="/trips/"]', row);
        const id = /\d+/.exec((tripLink && getAttributeValue(tripLink, 'href')) ?? '')?.[0];
        const line = lineCell && textContent(lineCell).trim();
        if (!line) continue;
        const route = routes[line];
        const bus = `${STOP_NAMES[stand]}: Route ${line}`;
        if (!route) {
          problems.add(`${bus} is not in the table`);
          continue;
        }
        if (!id) {
          problems.add(`${bus} has a bus without a list of stops on ${date}`);
          continue;
        }
        const stops = await tripStops(id);
        const later = stops.slice(stops.findIndex((stop) => stop.code === stand) + 1);
        checked++;
        seen.add(`${stand} ${line}`);
        for (const place of route.goesTo) {
          const stopName = place === 'Hospital' ? 'Queen Elizabeth Hospital' : place;
          if (!later.some((stop) => stop.name.startsWith(stopName))) problems.add(`${bus} does not always go to ${place} (${date})`);
        }
      }
      const next = nextPageTime(html, date);
      time = next && next > time ? next : null;
    }
  }
}
for (const [stand, routes] of Object.entries(ROUTES)) {
  for (const line of Object.keys(routes)) {
    if (!seen.has(`${stand} ${line}`)) console.log(`Not checked, no buses on these dates: ${STOP_NAMES[stand]}: Route ${line}`);
  }
}
console.log(`Checked ${checked} buses on ${dates.join(', ')}.`);
for (const problem of problems) console.log(`WRONG: ${problem}`);
if (problems.size === 0 && checked > 0) console.log('The table is right.');
else process.exitCode = 1;

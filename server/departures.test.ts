import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTime } from './departures.js';

test('pads single-digit hours so string sort matches time order', () => {
  assert.equal(normalizeTime('9:05'), '09:05');
  assert.equal(normalizeTime(' 14:35 '), '14:35');
  assert.ok(normalizeTime('9:05')! < normalizeTime('14:00')!);
});
test('rejects non-times', () => {
  for (const bad of ['', 'Due', '25:00', '12:60', '12:5', '1435']) assert.equal(normalizeTime(bad), null, bad);
});

import { parseDeparturesPage, nextPageTime } from './departures.js';

const page = (rows: string, next: string) => `<table><thead><tr><th>To</th><th>Scheduled</th></tr></thead><tbody>${rows}</tbody></table>${next}`;
const row = (line: string, time: string) => `<tr><td>${line}</td><td>King’s Lynn <span class="vehicle">YX12</span></td><td>${time}</td></tr>`;

test('parses rows, strips vehicle tags, pads times', () => {
  const deps = parseDeparturesPage(page(row('36', '8:35') + row('34', '09:05'), ''), '2026-12-06');
  assert.deepEqual(deps.map((d) => [d.line, d.direction, d.aimed_departure_time, d.date]), [
    ['36', 'King’s Lynn', '08:35', '2026-12-06'],
    ['34', 'King’s Lynn', '09:05', '2026-12-06'],
  ]);
});
test('parses messy markup: no tbody, unclosed cells, entities, several vehicle tags', () => {
  const html =
    '<table><tr><td>34<td>A &amp; B <span class="vehicle">x</span><span class="vehicle">y</span><td>9:05</table>';
  const rows = parseDeparturesPage(html, '2026-12-24');
  assert.deepEqual(
    rows.map((r) => [r.line, r.direction, r.aimed_departure_time]),
    [['34', 'A & B', '09:05']]
  );
  assert.deepEqual(parseDeparturesPage('', '2026-12-24'), []);
});

test('follows the Later link while it stays on the same day', () => {
  assert.equal(nextPageTime(page('', '<p class="next"><a href="?date=2026-12-06&amp;time=12%3A35">Later</a></p>'), '2026-12-06'), '12:35');
});
test('stops at the end of the day (link to next date, no time) or with no link', () => {
  assert.equal(nextPageTime(page('', '<p class="next"><a href="?date=2026-12-07">Later</a></p>'), '2026-12-06'), null);
  assert.equal(nextPageTime(page('', ''), '2026-12-06'), null);
});

import { formatStopSummary } from './departures.js';

test('summary: no data loaded is distinct from all departed', () => {
  const d = (line: string, t: string) => ({ line, direction: 'x', aimed_departure_time: t, expected_departure_time: t, best_departure_estimate: t, date: '2026-12-06' });
  assert.match(formatStopSummary('A', 'to KL', [], []), /No departure data loaded/);
  assert.match(formatStopSummary('A', 'to KL', [d('36', '19:35'), d('34', '20:35')], []), /already departed.*Route 34 at 20:35/);
  assert.match(formatStopSummary('A', 'to KL', [d('34', '20:35')], [d('34', '20:35')]), /Route 34: 20:35 \(LAST TODAY: 20:35\)/);
});

import { nextDateStr } from './departures.js';

test('nextDateStr crosses month, year and BST change days', () => {
  assert.equal(nextDateStr('2026-12-31'), '2027-01-01');
  assert.equal(nextDateStr('2026-03-28'), '2026-03-29');
  assert.equal(nextDateStr('2026-10-25'), '2026-10-26');
});
test('summary gives first bus tomorrow when today is over or has no service', () => {
  const d = (line: string, t: string, date = '2026-12-06') => ({ line, direction: 'x', aimed_departure_time: t, expected_departure_time: t, best_departure_estimate: t, date });
  const tmr = [d('36', '08:35', '2026-12-07')];
  assert.match(formatStopSummary('A', 'x', [d('34', '20:35')], [], tmr), /Route 34 at 20:35\. The first bus tomorrow is Route 36 at 08:35\./);
  assert.match(formatStopSummary('A', 'x', [], [], tmr), /No buses are scheduled from this stop today\. The first bus tomorrow/);
});

import {
  _testUtils,
  FAILURE_BACKOFF_MS,
  fetchBustimesXhr,
  getBackoffDelayMs,
  getDepartures,
  getDepartureSummary,
  getStopsDueForRefresh,
  refreshTimetableCache,
  STOP_NAMES,
  type BusDeparture,
  type StopDepartures,
} from './departures.js';

const mkDep = (line: string, t: string, date: string): BusDeparture => ({
  line,
  direction: "King's Lynn",
  aimed_departure_time: t,
  expected_departure_time: t,
  best_departure_estimate: t,
  date,
});

const mkStop = (atcocode: string, date: string, times: string[], tomorrowTimes: string[] = []): StopDepartures => ({
  atcocode,
  name: STOP_NAMES[atcocode] ?? 'Bus Stop',
  departures: times.length > 0 ? { '36': times.map((t) => mkDep('36', t, date)) } : {},
  tomorrow: tomorrowTimes.map((t) => mkDep('36', t, nextDateStr(date))),
});

test('H-2: getDepartures(full: true) never serves yesterday stale cache after UK midnight rollover (GMT and BST)', async () => {
  _testUtils.reset();
  const code = '2900H5315';

  // Seed cache with 2026-12-06 timetable (expires at 02:00 on 2026-12-07)
  _testUtils.setCacheEntry(code, {
    data: mkStop(code, '2026-12-06', ['07:35', '20:35'], ['08:00']),
    expires: new Date('2026-12-07T02:00:00Z').getTime(),
    date: '2026-12-06',
  });

  // At 23:55 on 2026-12-06: full=true still returns today's schedule, upcoming is empty
  const beforeMidnightFull = await getDepartures(code, { full: true, now: new Date('2026-12-06T23:55:00Z') });
  assert.equal(beforeMidnightFull.departures['36']?.length, 2);
  assert.equal(beforeMidnightFull.tomorrow?.length, 1);

  const beforeMidnightUpcoming = await getDepartures(code, { now: new Date('2026-12-06T23:55:00Z') });
  assert.deepEqual(beforeMidnightUpcoming.departures, {});

  // At 00:05 on 2026-12-07: yesterday's cache MUST NOT be served even with full=true
  const afterMidnightFull = await getDepartures(code, { full: true, now: new Date('2026-12-07T00:05:00Z') });
  assert.deepEqual(afterMidnightFull.departures, {});
  assert.equal(afterMidnightFull.tomorrow, undefined);

  // BST rollover: 2026-07-15T23:05:00Z is 00:05 UK BST on 2026-07-16 (even though UTC date is still 2026-07-15!)
  _testUtils.setCacheEntry(code, {
    data: mkStop(code, '2026-07-15', ['07:35', '20:35'], ['08:00']),
    expires: new Date('2026-07-16T02:00:00Z').getTime(),
    date: '2026-07-15',
  });
  const afterBstMidnight = await getDepartures(code, { full: true, now: new Date('2026-07-15T23:05:00Z') });
  assert.deepEqual(afterBstMidnight.departures, {});

  // Same-day expired TTL entry IS still served while refresh catches up
  _testUtils.setCacheEntry(code, {
    data: mkStop(code, '2026-12-07', ['07:35', '20:35'], ['08:00']),
    expires: new Date('2026-12-07T08:00:00Z').getTime(), // expired relative to 10:00
    date: '2026-12-07',
  });
  const sameDayExpired = await getDepartures(code, { full: true, now: new Date('2026-12-07T10:00:00Z') });
  assert.equal(sameDayExpired.departures['36']?.length, 2);

  _testUtils.reset();
});

test('H-2: 00:01 AM formatStopSummary and getDepartureSummary do not falsely report all buses departed', async () => {
  // Direct formatStopSummary call with stale yesterday rows at 00:01 AM on 2026-12-07
  const yesterdayFull = [mkDep('36', '07:35', '2026-12-06'), mkDep('34', '20:35', '2026-12-06')];
  const staleTomorrow = [mkDep('36', '08:35', '2026-12-07')]; // Actually today, NOT tomorrow!
  const directSummary = formatStopSummary('Stand A', 'to KL', yesterdayFull, [], staleTomorrow, '2026-12-07');
  assert.match(directSummary, /No departure data loaded/);
  assert.doesNotMatch(directSummary, /already departed/);
  assert.doesNotMatch(directSummary, /first bus tomorrow/);

  // Fresh 2026-12-07 data at 00:01 AM reports today's buses normally
  const todayFull = [mkDep('36', '08:35', '2026-12-07'), mkDep('36', '20:35', '2026-12-07')];
  const freshSummary = formatStopSummary('Stand A', 'to KL', todayFull, todayFull, [mkDep('36', '08:35', '2026-12-08')], '2026-12-07');
  assert.match(freshSummary, /Route 36: 08:35, 20:35 \(LAST TODAY: 20:35\)/);

  // End-to-end getDepartureSummary at 00:01 AM when cache still holds yesterday's data
  _testUtils.reset();
  for (const code of Object.keys(STOP_NAMES)) {
    _testUtils.setCacheEntry(code, {
      data: mkStop(code, '2026-12-06', ['07:35', '20:35'], ['08:35']),
      expires: new Date('2026-12-07T02:00:00Z').getTime(),
      date: '2026-12-06',
    });
  }
  const summaryAt0001 = await getDepartureSummary(new Date('2026-12-07T00:01:00Z'));
  assert.doesNotMatch(summaryAt0001, /already departed/);
  assert.doesNotMatch(summaryAt0001, /first bus tomorrow/);
  assert.match(summaryAt0001, /No departure data loaded/);

  _testUtils.reset();
});

test('H-2: midnight-crossing scrape (23:59 -> 00:01) stamps start UK date, never hiding stale rows for 4 hours', async () => {
  _testUtils.reset();
  const code = '2900H5315';

  // Clock starts at 23:59:50 on 2026-12-06, then crosses midnight to 00:01:00 on 2026-12-07 during fetch
  let currentNow = new Date('2026-12-06T23:59:50Z');
  const requestedDates: string[] = [];

  const mockFetchPage = async (_atco: string, date: string, _time: string): Promise<Response> => {
    requestedDates.push(date);
    // Advance clock past midnight before the scrape finishes
    currentNow = new Date('2026-12-07T00:01:00Z');
    return new Response(page(row('36', '08:35') + row('36', '20:35'), ''), { status: 200 });
  };

  const populated = await refreshTimetableCache({
    codes: [code],
    now: () => currentNow,
    interStopDelayMs: 0,
    fetchStop: (c) => fetchBustimesXhr(c, { fetchPage: mockFetchPage, now: () => currentNow, pageDelayMs: 0 }),
  });

  assert.equal(populated, 1);
  assert.deepEqual(requestedDates, ['2026-12-06', '2026-12-07']);

  // Cache entry MUST be stamped with the scrape's start/table UK date (2026-12-06), NOT 2026-12-07
  const entry = _testUtils.getCacheEntry(code);
  assert.ok(entry);
  assert.equal(entry.date, '2026-12-06');
  assert.equal(entry.data.departures['36']?.[0]?.date, '2026-12-06');

  // At 00:01:05 on 2026-12-07, yesterday's rows are NOT served and the stop IS immediately due for refresh
  const afterMidnight = new Date('2026-12-07T00:01:05Z');
  const served = await getDepartures(code, { full: true, now: afterMidnight });
  assert.deepEqual(served.departures, {});
  assert.ok(getStopsDueForRefresh(afterMidnight).includes(code));

  _testUtils.reset();
});

test('M-5: single-stop failure backs off per stop and only retries the failed stop, not the full fleet', async () => {
  _testUtils.reset();
  const allCodes = Object.keys(STOP_NAMES);
  const failingCode = allCodes[0]!;
  const healthyCodes = allCodes.slice(1);

  let nowMs = new Date('2026-12-07T09:00:00Z').getTime();
  let failTarget = true;
  const scrapedHistory: string[] = [];

  const mockFetchStop = async (code: string) => {
    scrapedHistory.push(code);
    if (code === failingCode && failTarget) {
      throw new Error('Upstream 503');
    }
    return {
      data: mkStop(code, '2026-12-07', ['09:30', '10:30'], ['08:00']),
      scrapedDate: '2026-12-07',
    };
  };

  // Initial startup scrape: 5 succeed, 1 fails
  const initialPopulated = await refreshTimetableCache({
    now: () => new Date(nowMs),
    interStopDelayMs: 0,
    fetchStop: mockFetchStop,
  });
  assert.equal(initialPopulated, healthyCodes.length);
  assert.equal(scrapedHistory.length, allCodes.length);

  // Failure #1 -> 2 minute backoff
  assert.equal(_testUtils.getFailureState(failingCode)?.consecutiveFailures, 1);
  assert.equal(_testUtils.getFailureState(failingCode)?.nextRetryAt, nowMs + FAILURE_BACKOFF_MS[0]);

  // 60 seconds later: NO stop is due (healthy stops are cached; failing stop is in 2m backoff)
  assert.deepEqual(getStopsDueForRefresh(new Date(nowMs + 60_000)), []);

  // At +2m: ONLY the failing stop is due (NOT the 5 healthy stops)
  nowMs += FAILURE_BACKOFF_MS[0];
  const due1 = getStopsDueForRefresh(new Date(nowMs));
  assert.deepEqual(due1, [failingCode]);

  scrapedHistory.length = 0;
  await refreshTimetableCache({
    codes: due1,
    now: () => new Date(nowMs),
    interStopDelayMs: 0,
    fetchStop: mockFetchStop,
  });
  assert.deepEqual(scrapedHistory, [failingCode]);
  assert.equal(_testUtils.getFailureState(failingCode)?.consecutiveFailures, 2);

  // Backoff escalates to 5m on 2nd failure -> not due at +2m, due at +5m
  assert.deepEqual(getStopsDueForRefresh(new Date(nowMs + 2 * 60_000)), []);
  nowMs += FAILURE_BACKOFF_MS[1];
  assert.deepEqual(getStopsDueForRefresh(new Date(nowMs)), [failingCode]);

  // Verify backoff schedule values (2m -> 5m -> 15m -> 30m cap)
  assert.equal(getBackoffDelayMs(1), 2 * 60_000);
  assert.equal(getBackoffDelayMs(2), 5 * 60_000);
  assert.equal(getBackoffDelayMs(3), 15 * 60_000);
  assert.equal(getBackoffDelayMs(4), 30 * 60_000);
  assert.equal(getBackoffDelayMs(10), 30 * 60_000);

  // When the failing stop recovers, backoff state clears and no stops are due
  failTarget = false;
  scrapedHistory.length = 0;
  await refreshTimetableCache({
    codes: getStopsDueForRefresh(new Date(nowMs)),
    now: () => new Date(nowMs),
    interStopDelayMs: 0,
    fetchStop: mockFetchStop,
  });
  assert.deepEqual(scrapedHistory, [failingCode]);
  assert.equal(_testUtils.getFailureState(failingCode), undefined);
  assert.deepEqual(getStopsDueForRefresh(new Date(nowMs + 60_000)), []);

  _testUtils.reset();
});

test('M-5: valid HTTP 200 with 0 departures (no-service day) is cached instead of triggering retry loops', async () => {
  _testUtils.reset();
  const code = '2900H5315';
  const now = new Date('2026-12-25T09:00:00Z');

  const emptyHtmlPage = async () => new Response('<table><tbody></tbody></table>', { status: 200 });

  const populated = await refreshTimetableCache({
    codes: [code],
    now: () => now,
    interStopDelayMs: 0,
    fetchStop: (c) => fetchBustimesXhr(c, { fetchPage: emptyHtmlPage, now: () => now, pageDelayMs: 0 }),
  });

  assert.equal(populated, 1);
  assert.equal(_testUtils.getFailureState(code), undefined);
  assert.equal(_testUtils.getCacheEntry(code)?.date, '2026-12-25');
  assert.equal(getStopsDueForRefresh(new Date(now.getTime() + 60_000)).includes(code), false);

  _testUtils.reset();
});

/** Cache a day that loaded and has no buses. `tomorrow` is empty too, as when that page fails. */
function cacheDayWithoutBuses(atcocode: string, date: string): void {
  _testUtils.setCacheEntry(atcocode, {
    data: mkStop(atcocode, date, []),
    expires: new Date(`${date}T23:59:59Z`).getTime(),
    date,
  });
}

/** What the AI is told about one stand at `now`. */
async function summaryFor(atcocode: string, now: string): Promise<string | undefined> {
  const stands = (await getDepartureSummary(new Date(now))).split('\n\n');
  return stands.find((stand) => stand.startsWith(STOP_NAMES[atcocode]!));
}

test('summary: a stand that loaded and has no buses today says so, and claims nothing about tomorrow', async (t) => {
  t.after(() => _testUtils.reset());
  _testUtils.reset();
  cacheDayWithoutBuses('2900H5315', '2026-12-25');

  assert.equal(
    await summaryFor('2900H5315', '2026-12-25T10:00:00Z'),
    "Hunstanton Bus Station (Stand A) (buses to King's Lynn): No buses are scheduled from this stop today.",
  );
});

test('summary: a stand that did not load still says so when another stand has no buses', async (t) => {
  t.after(() => _testUtils.reset());
  _testUtils.reset();
  cacheDayWithoutBuses('2900H5315', '2026-12-25');

  assert.equal(
    await summaryFor('2900H5314', '2026-12-25T10:00:00Z'),
    'Hunstanton Bus Station (Stand B) (buses to Fakenham): No departure data loaded for this stop.',
  );
});

test("summary: just after midnight, yesterday's day without buses does not count as today's", async (t) => {
  t.after(() => _testUtils.reset());
  _testUtils.reset();
  cacheDayWithoutBuses('2900H5315', '2026-12-25');

  assert.equal(
    await summaryFor('2900H5315', '2026-12-26T00:01:00Z'),
    "Hunstanton Bus Station (Stand A) (buses to King's Lynn): No departure data loaded for this stop.",
  );
});

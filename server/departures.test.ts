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

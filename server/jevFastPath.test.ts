import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickDeparture } from './jevFastPath.js';
import type { BusDeparture } from './departures.js';

const dep = (line: string, time: string, date = '2026-12-06'): BusDeparture => ({
  line, direction: 'x', aimed_departure_time: time, expected_departure_time: time, best_departure_estimate: time, date,
});
const deps = [dep('35', '18:40'), dep('34', '9:05'), dep('36', '22:10'), dep('35', '14:35')];

test('next bus is the earliest one not yet departed', () => {
  assert.equal(pickDeparture(deps, 'next', '2026-12-06', 14 * 60 + 35)?.aimed_departure_time, '14:35');
});
test('last bus is the latest today', () => {
  assert.equal(pickDeparture(deps, 'last', '2026-12-06', 8 * 60)?.aimed_departure_time, '22:10');
});
test('single-digit hours sort numerically, not as text', () => {
  assert.equal(pickDeparture(deps, 'next', '2026-12-06', 8 * 60)?.aimed_departure_time, '9:05');
});
test('returns null after the last bus', () => {
  assert.equal(pickDeparture(deps, 'next', '2026-12-06', 23 * 60), null);
});
test('ignores departures dated another day', () => {
  assert.equal(pickDeparture([dep('35', '07:00', '2026-12-07')], 'next', '2026-12-06', 0), null);
});

import { departuresTo, formatFastPathAnswer, to12h } from './jevFastPath.js';

test('12-hour times', () => {
  assert.deepEqual(['00:05', '09:05', '12:00', '14:35', '23:59'].map(to12h), ['12:05 AM', '9:05 AM', '12:00 PM', '2:35 PM', '11:59 PM']);
});
test('answer names the destination, not the misleading scraped direction', () => {
  const text = formatFastPathAnswer('2900K13143', 'next', 'Fairstead', { ...dep('42', '07:00'), direction: 'King’s Lynn' });
  assert.equal(text, "The next scheduled bus to Fairstead from King's Lynn Transport Interchange (Stand G) is Bus 42 at 7:00 AM.");
  assert.doesNotMatch(text, /King’s Lynn at|to King’s Lynn/);
});
test('answers only with a bus that goes to the place, and not if other stands have buses there too', () => {
  const standE = [dep('34', '14:00'), dep('36', '14:30')];
  assert.deepEqual(departuresTo('2900K13141', 'Fakenham', standE).map((d) => d.line), ['36']);
  assert.deepEqual(departuresTo('2900K13141', 'Hospital', standE), []); // the 41 goes there from Stand G
});

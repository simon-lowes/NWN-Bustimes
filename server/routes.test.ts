import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STOP_NAMES } from './departures.js';
import { describeRoutes, goesTo, lynnStandsFor, ROUTES } from './routes.js';

test('every stand has routes, and every destination on the page has a bus', () => {
  assert.deepEqual(Object.keys(ROUTES).sort(), Object.keys(STOP_NAMES).sort());
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const places = [...app.matchAll(/<option value="([^"]+)">/g)].map((match) => match[1]!);
  assert.ok(places.length > 0);
  for (const place of places) assert.notDeepEqual(lynnStandsFor(place), [], `no stand for ${place}`);
});

test('a route is offered only for places that all of its buses go to', () => {
  assert.equal(goesTo('2900K13141', '34', 'Hospital'), true);
  assert.equal(goesTo('2900K13141', '34', 'South Wootton'), false);
  assert.equal(goesTo('2900K13141', '33', 'Hospital'), false); // only some do
  assert.equal(goesTo('2900K13141', 'constructor', 'Hospital'), false);
});

test('the AI is told where each route goes, and which places only some of its buses go to', () => {
  assert.equal(describeRoutes('2900K13139'), 'Route 2 goes to North Lynn; Route 3 goes to Gaywood, South Wootton, North Wootton');
  assert.match(describeRoutes('2900K13141'), /Route 33 goes to [^;]*\(only some go to Gaywood, Hospital, South Wootton, Hunstanton\)/);
});

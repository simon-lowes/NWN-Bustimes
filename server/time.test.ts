import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findNextIndex } from '../src/utils/time.js';

const deps = ['09:05', '14:35', '22:10'].map((t) => ({ best_departure_estimate: t }));

test('next bus is the first not yet departed', () => {
  assert.equal(findNextIndex(deps, '10:00'), 1);
  assert.equal(findNextIndex(deps, '14:35'), 1);
});
test('after the last bus, no departed bus is reported as next', () => {
  assert.equal(findNextIndex(deps, '23:00'), deps.length);
});

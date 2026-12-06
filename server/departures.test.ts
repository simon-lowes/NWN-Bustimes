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

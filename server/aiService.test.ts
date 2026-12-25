import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { askBusQuestion } from './aiService.js';
import { _testUtils } from './departures.js';
import type { BusDeparture } from './departures.js';

const STAND_A = '2900H5315';
const NO_BUSES = 'No buses are scheduled from this stop today';
const NOT_LOADED = 'No departure data loaded';

interface GeminiRequest {
  systemInstruction: { parts: Array<{ text: string }> };
  contents: Array<{ parts: Array<{ text: string }> }>;
}

/**
 * Load Stand A's timetable but no other stand's, ask a question, and return the
 * rules and data that Gemini would be sent. Nothing goes over the network.
 */
async function sentToGemini(
  t: TestContext,
  now: string,
  departures: Record<string, BusDeparture[]>,
): Promise<{ rules: string; data: string }> {
  const previousKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  t.after(() => {
    _testUtils.reset();
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });

  const date = now.slice(0, 10);
  _testUtils.reset();
  _testUtils.setCacheEntry(STAND_A, {
    // `tomorrow` is empty when there are no buses, and also when that page failed to load.
    data: { atcocode: STAND_A, name: 'Hunstanton Bus Station (Stand A)', departures, tomorrow: [] },
    expires: new Date(`${date}T23:59:59Z`).getTime(),
    date,
  });

  let request: GeminiRequest | undefined;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    if (!String(url).includes('generativelanguage')) return new Response(null, { status: 503 }); // the UK time lookup
    request = JSON.parse(String(init?.body)) as GeminiRequest;
    return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
  });

  await askBusQuestion('When is the next bus?');
  return {
    rules: request?.systemInstruction.parts[0]?.text ?? '',
    data: request?.contents[0]?.parts[0]?.text ?? '',
  };
}

test('the AI rules quote the timetable data for a stand with no buses and for one that did not load', async (t) => {
  const { rules, data } = await sentToGemini(t, '2026-12-25T10:00:00Z', {});

  // A rule stops working if either wording changes alone.
  for (const wording of [NO_BUSES, NOT_LOADED]) {
    assert.ok(data.includes(wording), `the timetable data does not say "${wording}"`);
    assert.ok(rules.includes(`"${wording}"`), `no rule says what "${wording}" means`);
  }
});

test('every AI rule that mentions refreshing says whether it is for a stand with no buses', async (t) => {
  const { rules } = await sentToGemini(t, '2026-12-25T10:00:00Z', {});
  const refreshRules = rules.split('\n').filter((rule) => /refresh/i.test(rule));

  // Refreshing helps when the times did not load. It never helps when there are no buses.
  assert.ok(refreshRules.length > 0);
  for (const rule of refreshRules) {
    assert.ok(rule.includes(`"${NOT_LOADED}"`) || rule.includes(`"${NO_BUSES}"`), rule);
  }
});

test('the AI has a rule for when the first bus tomorrow is not known', async (t) => {
  const lastBus: BusDeparture = {
    line: '34',
    direction: "King's Lynn",
    aimed_departure_time: '18:05',
    expected_departure_time: '18:05',
    best_departure_estimate: '18:05',
    date: '2026-12-24',
  };
  // Christmas Eve, after the last bus.
  const { rules, data } = await sentToGemini(t, '2026-12-24T22:00:00Z', { '34': [lastBus] });

  assert.match(data, /Stand A.*The last one was Route 34 at 18:05\.$/m);
  assert.doesNotMatch(data, /tomorrow/i);
  assert.match(rules, /If the first bus tomorrow is not given/);
});

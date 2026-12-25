import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { askBusQuestion } from './aiService.js';
import { _testUtils, type BusDeparture } from './departures.js';

interface GeminiRequest {
  systemInstruction: { parts: Array<{ text: string }> };
  contents: Array<{ parts: Array<{ text: string }> }>;
}

/** Ask a question at `now` and return the rules and timetable data Gemini is sent, without calling it. */
async function sentToGemini(t: TestContext, now: string, loaded: Record<string, BusDeparture[]>) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const date = now.slice(0, 10);
  _testUtils.reset();
  for (const [atcocode, buses] of Object.entries(loaded)) {
    _testUtils.setCacheEntry(atcocode, {
      data: { atcocode, name: atcocode, departures: buses.length ? { '34': buses } : {}, tomorrow: [] },
      expires: new Date(`${date}T23:59:59Z`).getTime(),
      date,
    });
  }
  const previousKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  t.after(() => {
    _testUtils.reset();
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  });

  let request: GeminiRequest | undefined;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    if (!String(url).includes('generativelanguage')) return new Response(null, { status: 503 }); // UK time lookup
    request = JSON.parse(String(init?.body)) as GeminiRequest;
    return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
  });
  await askBusQuestion('When is the next bus?');
  return {
    rules: (request?.systemInstruction.parts[0]?.text ?? '').split('\n'),
    data: request?.contents[0]?.parts[0]?.text ?? '',
  };
}

// The rules quote the timetable data, so a rule stops working if only one of the two is reworded.
// These check what Gemini is sent, not how it answers.
test('the AI has a rule for each way the timetable data says that something is missing', async (t) => {
  // Christmas Day: one stand has loaded and has no buses. The others have not loaded.
  const { rules, data } = await sentToGemini(t, '2026-12-25T10:00:00Z', { '2900H5315': [] });
  for (const wording of ['No departure data loaded', 'No buses are scheduled from this stop today', "Tomorrow's buses are not known"]) {
    assert.ok(data.includes(wording), `the timetable data does not say "${wording}"`);
    assert.ok(rules.some((rule) => rule.includes(`says "${wording}"`) || rule.includes(`shows "${wording}"`)), `no rule for "${wording}"`);
  }
});

test('someone who doubts an answer is told to refresh only if the times did not load', async (t) => {
  const { rules } = await sentToGemini(t, '2026-12-25T10:00:00Z', { '2900H5315': [] });
  const doubt = rules.filter((rule) => /Refresh bus times/.test(rule));
  assert.equal(doubt.length, 1, 'only one rule may suggest refreshing to someone who doubts an answer');
  assert.match(doubt[0]!, /Only if it shows "No departure data loaded".*"Refresh bus times".*In every other case.*do not mention refreshing/);
});

const bus1805: BusDeparture = { line: '34', direction: 'x', aimed_departure_time: '18:05', expected_departure_time: '18:05', best_departure_estimate: '18:05', date: '2026-12-24' };

test("after the last bus, the AI is told when tomorrow's buses are not known", async (t) => {
  const { data } = await sentToGemini(t, '2026-12-24T22:00:00Z', { '2900H5315': [bus1805] });
  assert.match(data, /The last one was Route 34 at 18:05\. Tomorrow's buses are not known\./);
});

test("with buses still to come, the AI is told that it does not have tomorrow's times", async (t) => {
  const { rules, data } = await sentToGemini(t, '2026-12-24T10:00:00Z', { '2900H5315': [bus1805] });
  assert.match(data, /Route 34: 18:05/);
  assert.doesNotMatch(data, /tomorrow/i);
  assert.ok(rules.some((rule) => rule.includes('does not mention tomorrow')));
});

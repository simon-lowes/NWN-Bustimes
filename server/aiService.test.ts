import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { askBusQuestion } from './aiService.js';
import { _testUtils } from './departures.js';

interface GeminiRequest {
  systemInstruction: { parts: Array<{ text: string }> };
  contents: Array<{ parts: Array<{ text: string }> }>;
}

/** Ask a question and return the rules and data that Gemini is sent, without calling it. */
async function sentToGemini(t: TestContext): Promise<{ rules: string; data: string }> {
  const previousKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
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

test('the AI has a rule for a stand with no buses and one for a stand that did not load', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-25T10:00:00Z') });
  t.after(() => _testUtils.reset());
  _testUtils.reset();
  // Stand A loaded and has no buses today. The other stands did not load.
  _testUtils.setCacheEntry('2900H5315', {
    data: { atcocode: '2900H5315', name: 'Hunstanton Bus Station (Stand A)', departures: {}, tomorrow: [] },
    expires: new Date('2026-12-25T14:00:00Z').getTime(),
    date: '2026-12-25',
  });

  const { rules, data } = await sentToGemini(t);

  // The rules quote the timetable data, so a rule stops working if either wording changes alone.
  for (const wording of ['No buses are scheduled from this stop today', 'No departure data loaded']) {
    assert.ok(data.includes(wording), `the timetable data does not say "${wording}"`);
    assert.ok(rules.includes(`"${wording}"`), `no rule says what "${wording}" means`);
  }
});

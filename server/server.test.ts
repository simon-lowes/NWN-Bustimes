import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createApp, parsePositiveInt, parseTrustProxyHops } from '../server.js';
import type { CreateAppOptions } from '../server.js';
import { askBusQuestion } from '../src/services/aiService.js';
import type { ChatMessage } from '../src/services/aiService.js';
import { _testUtils } from './departures.js';
import type { BusDeparture, StopDepartures } from './departures.js';

async function withServer(
  options: CreateAppOptions,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = createApp(options);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('parseTrustProxyHops defaults to 2 and rejects invalid or out-of-range values', () => {
  assert.equal(parseTrustProxyHops(undefined), 2);
  assert.equal(parseTrustProxyHops(''), 2);
  assert.equal(parseTrustProxyHops('   '), 2);
  assert.equal(parseTrustProxyHops('0'), 0);
  assert.equal(parseTrustProxyHops('1'), 1);
  assert.equal(parseTrustProxyHops('2'), 2);
  assert.equal(parseTrustProxyHops(' 3 '), 3);
  assert.equal(parseTrustProxyHops('-1'), 2);
  assert.equal(parseTrustProxyHops('abc'), 2);
  assert.equal(parseTrustProxyHops('2hops'), 2);
  assert.equal(parseTrustProxyHops('99'), 2);
});

test('parsePositiveInt validates positive integers and falls back safely', () => {
  assert.equal(parsePositiveInt(undefined, 500, 'AI_GLOBAL_DAILY_LIMIT'), 500);
  assert.equal(parsePositiveInt('', 500, 'AI_GLOBAL_DAILY_LIMIT'), 500);
  assert.equal(parsePositiveInt('250', 500, 'AI_GLOBAL_DAILY_LIMIT'), 250);
  assert.equal(parsePositiveInt('0', 500, 'AI_GLOBAL_DAILY_LIMIT'), 500);
  assert.equal(parsePositiveInt('-10', 500, 'AI_GLOBAL_DAILY_LIMIT'), 500);
  assert.equal(parsePositiveInt('12.5', 500, 'AI_GLOBAL_DAILY_LIMIT'), 500);
  assert.equal(parsePositiveInt('abc', 500, 'AI_GLOBAL_DAILY_LIMIT'), 500);
});

test('removed /api/bustimes/* proxy returns 404 JSON instead of proxying upstream HTML', async () => {
  await withServer({}, async (baseUrl) => {
    for (const target of ['/api/bustimes/stops/2900H5315', '/api/bustimes/services/36']) {
      const res = await fetch(`${baseUrl}${target}`);
      assert.equal(res.status, 404, `expected 404 for ${target}`);
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as { error?: string };
      assert.deepEqual(body, { error: 'Not found' });
    }
  });
});

test('malformed JSON body returns clean 400 JSON with no stack trace', async () => {
  await withServer({}, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/ai/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"question": "next bus"',
    });
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const rawText = await res.text();
    assert.doesNotMatch(rawText, /SyntaxError|node_modules|server\.ts|\n\s+at\s/);
    assert.deepEqual(JSON.parse(rawText), { error: 'Invalid JSON body' });
  });
});

test('oversized JSON body returns clean 413 JSON with no stack trace', async () => {
  await withServer({}, async (baseUrl) => {
    const huge = JSON.stringify({ question: 'a'.repeat(20_000) });
    const res = await fetch(`${baseUrl}/api/ai/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: huge,
    });
    assert.equal(res.status, 413);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const rawText = await res.text();
    assert.doesNotMatch(rawText, /PayloadTooLargeError|node_modules|server\.ts|\n\s+at\s/);
    assert.deepEqual(JSON.parse(rawText), { error: 'Request payload too large' });
  });
});

test('unexpected server errors return clean 500 JSON with no stack trace or path leak', async () => {
  await withServer({ distPath: '/nonexistent-nwn-dist-path' }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/missing-spa-route`);
    assert.equal(res.status, 500);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const rawText = await res.text();
    assert.doesNotMatch(rawText, /ENOENT|nonexistent-nwn-dist-path|node_modules|\n\s+at\s/);
    assert.deepEqual(JSON.parse(rawText), { error: 'Internal server error' });
  });
});

test('trust proxy 2-hop topology isolates per-IP AI rate limit per real client behind Cloudflare', async () => {
  let calls = 0;
  await withServer(
    {
      trustProxyHops: 2,
      aiPerIpLimit: 2,
      aiGlobalDailyLimit: 50,
      askAi: async () => {
        calls++;
        return { text: 'ok' };
      },
    },
    async (baseUrl) => {
      const sendFrom = (clientIp: string, cfEdgeIp = '172.70.0.1') =>
        fetch(`${baseUrl}/api/ai/ask`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `${clientIp}, ${cfEdgeIp}`,
          },
          body: JSON.stringify({ question: 'Next bus?' }),
        });

      // Client A uses its 2 allowed requests per minute
      assert.equal((await sendFrom('198.51.100.10')).status, 200);
      assert.equal((await sendFrom('198.51.100.10')).status, 200);
      // 3rd request from Client A is rate-limited
      assert.equal((await sendFrom('198.51.100.10')).status, 429);

      // Client B sharing the exact same Cloudflare edge IP still succeeds
      assert.equal((await sendFrom('198.51.100.20')).status, 200);
      assert.equal(calls, 3);
    }
  );
});

test('global AI daily limit caps distributed requests across distinct IPs', async () => {
  let calls = 0;
  await withServer(
    {
      trustProxyHops: 2,
      aiPerIpLimit: 10,
      aiGlobalDailyLimit: 3,
      askAi: async () => {
        calls++;
        return { text: 'ok' };
      },
    },
    async (baseUrl) => {
      const sendFrom = (clientIp: string) =>
        fetch(`${baseUrl}/api/ai/ask`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `${clientIp}, 172.70.0.1`,
          },
          body: JSON.stringify({ question: 'Next bus?' }),
        });

      assert.equal((await sendFrom('198.51.100.1')).status, 200);
      assert.equal((await sendFrom('198.51.100.2')).status, 200);
      assert.equal((await sendFrom('198.51.100.3')).status, 200);

      // 4th request from a new IP hits the global daily cap
      const blocked = await sendFrom('198.51.100.4');
      assert.equal(blocked.status, 429);
      const body = (await blocked.json()) as { error?: string };
      assert.match(body.error ?? '', /Daily AI assistant limit reached/);
      assert.equal(calls, 3);
    }
  );
});

test('per-IP limiter blocks an abusive client before it can exhaust the global AI cap', async () => {
  let calls = 0;
  await withServer(
    {
      trustProxyHops: 2,
      aiPerIpLimit: 1,
      aiGlobalDailyLimit: 2,
      askAi: async () => {
        calls++;
        return { text: 'ok' };
      },
    },
    async (baseUrl) => {
      const sendFrom = (clientIp: string) =>
        fetch(`${baseUrl}/api/ai/ask`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': `${clientIp}, 172.70.0.1`,
          },
          body: JSON.stringify({ question: 'Next bus?' }),
        });

      // Abusive client A gets 1 through, then blocked repeatedly by per-IP limiter
      assert.equal((await sendFrom('198.51.100.50')).status, 200);
      assert.equal((await sendFrom('198.51.100.50')).status, 429);
      assert.equal((await sendFrom('198.51.100.50')).status, 429);

      // Client B still has remaining global quota (1 of 2 used)
      assert.equal((await sendFrom('198.51.100.51')).status, 200);
      // Now global cap (2) is reached, so Client C is blocked
      assert.equal((await sendFrom('198.51.100.52')).status, 429);
      assert.equal(calls, 2);
    }
  );
});

test('invalid AI requests do not use up the global daily quota, failed AI calls do', async () => {
  await withServer(
    {
      aiPerIpLimit: 50,
      aiGlobalDailyLimit: 2,
      askAi: async () => {
        throw new Error('upstream failed');
      },
    },
    async (baseUrl) => {
      const send = async (body: unknown) => {
        const res = await fetch(`${baseUrl}/api/ai/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        await res.text();
        return res.status;
      };
      for (let i = 0; i < 5; i++) assert.equal(await send({}), 400);
      assert.equal(await send({ question: 'Next bus?' }), 500);
      assert.equal(await send({ question: 'Next bus?' }), 500);
      assert.equal(await send({ question: 'Next bus?' }), 429);
    }
  );
});

test('malformed URLs are a 400, not a 500', async () => {
  await withServer({}, async (baseUrl) => {
    for (const target of ['/%E0%A4%A', '/api/departures/%E0%A4%A']) {
      const res = await fetch(`${baseUrl}${target}`);
      assert.equal(res.status, 400, target);
      assert.deepEqual(await res.json(), { error: 'Bad request' });
    }
  });
});

/**
 * Ask without Cloudflare's CF-Connecting-IP, so visitors are told apart by X-Forwarded-For.
 * For what production sends, use askInProduction().
 */
function askFrom(baseUrl: string, clientIp: string, body: unknown = { question: 'Next bus?' }, signal?: AbortSignal) {
  return fetch(`${baseUrl}/api/ai/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `${clientIp}, 172.70.0.1` },
    body: JSON.stringify(body),
    signal,
  });
}

test('one visitor hits their own daily limit without using up the shared quota', async () => {
  let calls = 0;
  await withServer(
    {
      trustProxyHops: 2,
      aiPerIpLimit: 50,
      aiVisitorDailyLimit: 2,
      aiGlobalDailyLimit: 3,
      askAi: async () => {
        calls++;
        return { text: 'ok' };
      },
    },
    async (baseUrl) => {
      assert.equal((await askFrom(baseUrl, '198.51.100.60')).status, 200);
      assert.equal((await askFrom(baseUrl, '198.51.100.60')).status, 200);
      for (let i = 0; i < 3; i++) {
        const blocked = await askFrom(baseUrl, '198.51.100.60');
        assert.equal(blocked.status, 429);
        const body = (await blocked.json()) as { error?: string };
        assert.match(body.error ?? '', /tomorrow/);
        assert.match(body.error ?? '', /bus times/i);
      }
      // The blocked attempts left the third shared slot for someone else
      assert.equal((await askFrom(baseUrl, '198.51.100.61')).status, 200);
      assert.equal(calls, 3);
    }
  );
});

test('invalid AI requests do not count towards the visitor daily limit', async () => {
  await withServer(
    { trustProxyHops: 2, aiPerIpLimit: 50, aiVisitorDailyLimit: 1, askAi: async () => ({ text: 'ok' }) },
    async (baseUrl) => {
      const invalid = [
        {},
        { question: '   ' },
        { question: 'a'.repeat(501) },
        { question: 'Next bus?', location: { lat: 'x', lng: 0 } },
      ];
      for (const body of invalid) {
        assert.equal((await askFrom(baseUrl, '198.51.100.70', body)).status, 400);
      }
      assert.equal((await askFrom(baseUrl, '198.51.100.70')).status, 200);
      assert.equal((await askFrom(baseUrl, '198.51.100.70')).status, 429);
    }
  );
});

for (const [name, limits] of [
  ['visitor', { aiVisitorDailyLimit: 1, aiGlobalDailyLimit: 50 }],
  ['global', { aiVisitorDailyLimit: 50, aiGlobalDailyLimit: 1 }],
] as const) {
  test(`hanging up before the answer still counts towards the ${name} daily limit`, async () => {
    let started = () => {};
    const aiStarted = new Promise<void>((resolve) => { started = resolve; });
    let finish = () => {};
    const aiFinished = new Promise<void>((resolve) => { finish = resolve; });
    await withServer(
      {
        trustProxyHops: 2,
        aiPerIpLimit: 50,
        ...limits,
        askAi: async () => {
          started();
          await aiFinished;
          return { text: 'ok' };
        },
      },
      async (baseUrl) => {
        const controller = new AbortController();
        const abandoned = askFrom(baseUrl, '198.51.100.80', undefined, controller.signal);
        await aiStarted;
        controller.abort();
        await assert.rejects(abandoned);
        // Let the server notice the closed connection
        await new Promise((resolve) => setTimeout(resolve, 100));
        finish();
        assert.equal((await askFrom(baseUrl, '198.51.100.80')).status, 429);
      }
    );
  });
}

test('AI_VISITOR_DAILY_LIMIT sets the visitor daily limit', async () => {
  const previous = process.env.AI_VISITOR_DAILY_LIMIT;
  process.env.AI_VISITOR_DAILY_LIMIT = '1';
  try {
    await withServer({ trustProxyHops: 2, askAi: async () => ({ text: 'ok' }) }, async (baseUrl) => {
      assert.equal((await askFrom(baseUrl, '198.51.100.90')).status, 200);
      assert.equal((await askFrom(baseUrl, '198.51.100.90')).status, 429);
    });
  } finally {
    if (previous === undefined) delete process.env.AI_VISITOR_DAILY_LIMIT;
    else process.env.AI_VISITOR_DAILY_LIMIT = previous;
  }
});

/**
 * Headers as they most likely reach Express in production: X-Forwarded-For holds the same
 * internal address for everyone, so only CF-Connecting-IP differs between visitors.
 */
function productionHeaders(visitorIp: string): Record<string, string> {
  return { 'X-Forwarded-For': '10.0.0.2', 'CF-Connecting-IP': visitorIp };
}

function askInProduction(baseUrl: string, visitorIp: string) {
  return fetch(`${baseUrl}/api/ai/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...productionHeaders(visitorIp) },
    body: JSON.stringify({ question: 'Next bus?' }),
  });
}

for (const [name, limits] of [
  ['daily', { aiPerIpLimit: 50, aiVisitorDailyLimit: 1 }],
  ['per-minute', { aiPerIpLimit: 1, aiVisitorDailyLimit: 50 }],
] as const) {
  test(`one visitor reaching their ${name} AI limit does not block another visitor`, async () => {
    await withServer({ trustProxyHops: 2, ...limits, askAi: async () => ({ text: 'ok' }) }, async (baseUrl) => {
      assert.equal((await askInProduction(baseUrl, '198.51.100.1')).status, 200);
      assert.equal((await askInProduction(baseUrl, '198.51.100.1')).status, 429);
      assert.equal((await askInProduction(baseUrl, '198.51.100.2')).status, 200);
    });
  });
}

for (const [name, target] of [
  ['timetable API', '/api/alerts'],
  ['page', '/some-page'],
] as const) {
  test(`one visitor does not use up another visitor's ${name} requests`, async () => {
    // The repo root has an index.html, so this works without a build
    const distPath = path.resolve(import.meta.dirname, '..');
    await withServer({ trustProxyHops: 2, distPath }, async (baseUrl) => {
      const remainingFor = async (visitorIp: string) => {
        const res = await fetch(`${baseUrl}${target}`, { headers: productionHeaders(visitorIp) });
        assert.equal(res.status, 200);
        await res.text();
        return Number(res.headers.get('ratelimit-remaining'));
      };
      const fresh = await remainingFor('198.51.100.1');
      assert.equal(await remainingFor('198.51.100.1'), fresh - 1);
      assert.equal(await remainingFor('198.51.100.2'), fresh);
    });
  });
}

test('an IPv6 visitor cannot get a new daily limit by changing address within their own network', async () => {
  await withServer(
    { trustProxyHops: 2, aiPerIpLimit: 50, aiVisitorDailyLimit: 1, askAi: async () => ({ text: 'ok' }) },
    async (baseUrl) => {
      assert.equal((await askInProduction(baseUrl, '2001:db8:1:100::1')).status, 200);
      assert.equal((await askInProduction(baseUrl, '2001:db8:1:1ff::2')).status, 429); // same /56
      assert.equal((await askInProduction(baseUrl, '2001:db8:1:200::1')).status, 200); // another home
    }
  );
});

test('a malformed visitor address does not get its own daily limit', async () => {
  await withServer(
    { trustProxyHops: 2, aiPerIpLimit: 50, aiVisitorDailyLimit: 1, askAi: async () => ({ text: 'ok' }) },
    async (baseUrl) => {
      assert.equal((await askInProduction(baseUrl, 'not-an-address')).status, 200);
      assert.equal((await askInProduction(baseUrl, '198.51.100.1, 198.51.100.2')).status, 429);
    }
  );
});

for (const [name, limits] of [
  ['visitor', { aiVisitorDailyLimit: 1, aiGlobalDailyLimit: 50 }],
  ['shared', { aiVisitorDailyLimit: 50, aiGlobalDailyLimit: 1 }],
] as const) {
  test(`the ${name} daily AI limit starts again at midnight in the UK`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-07-01T23:58:00+01:00') });
    const options = { trustProxyHops: 2, aiPerIpLimit: 50, ...limits, askAi: async () => ({ text: 'ok' }) };
    await withServer(options, async (baseUrl) => {
      assert.equal((await askInProduction(baseUrl, '198.51.100.1')).status, 200);
      assert.equal((await askInProduction(baseUrl, '198.51.100.1')).status, 429);
      // In UTC it is still 1 July, so this also checks that the day is the UK's
      t.mock.timers.setTime(Date.parse('2026-07-02T00:01:00+01:00'));
      assert.equal((await askInProduction(baseUrl, '198.51.100.1')).status, 200);
      assert.equal((await askInProduction(baseUrl, '198.51.100.1')).status, 429);
    });
  });
}

const HUNSTANTON_STAND_A = '2900H5315';

/** Put a timetable for one day in the server's cache. */
function cacheTimetable(date: string, departures: Record<string, BusDeparture[]>): void {
  _testUtils.setCacheEntry(HUNSTANTON_STAND_A, {
    data: { atcocode: HUNSTANTON_STAND_A, name: 'Hunstanton Bus Station (Stand A)', departures, tomorrow: [] },
    expires: new Date(`${date}T23:59:59Z`).getTime(),
    date,
  });
}

function bus36At(time: string, date: string): BusDeparture {
  return {
    line: '36',
    direction: "King's Lynn",
    aimed_departure_time: time,
    expected_departure_time: time,
    best_departure_estimate: time,
    date,
  };
}

/** Check the departures API at one moment, with and without ?full=true. */
async function eachDeparturesResponse(
  check: (res: Response, body: Partial<StopDepartures> & { error?: string }) => void
): Promise<void> {
  await withServer({}, async (baseUrl) => {
    for (const query of ['?full=true', '']) {
      const res = await fetch(`${baseUrl}/api/departures/${HUNSTANTON_STAND_A}${query}`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      check(res, (await res.json()) as Partial<StopDepartures> & { error?: string });
    }
  });
}

test('departures: a timetable that never loaded is a 503, not an empty list', async (t) => {
  t.after(() => _testUtils.reset());
  _testUtils.reset();

  await eachDeparturesResponse((res, body) => {
    assert.equal(res.status, 503);
    assert.deepEqual(body, { error: 'Timetable not loaded yet' });
  });
});

test("departures: yesterday's timetable just after midnight is a 503, not an empty list", async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-07T00:00:20Z') });
  t.after(() => _testUtils.reset());
  cacheTimetable('2026-12-06', { '36': [bus36At('07:35', '2026-12-06')] });

  await eachDeparturesResponse((res, body) => {
    assert.equal(res.status, 503);
    assert.deepEqual(body, { error: 'Timetable not loaded yet' });
  });
});

test("departures: today's timetable is a 200 that says which day it is for", async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-07T00:00:20Z') });
  t.after(() => _testUtils.reset());
  cacheTimetable('2026-12-07', { '36': [bus36At('07:35', '2026-12-07')] });

  await eachDeparturesResponse((res, body) => {
    assert.equal(res.status, 200);
    assert.equal(body.date, '2026-12-07');
    assert.equal(body.departures?.['36']?.[0]?.aimed_departure_time, '07:35');
  });
});

test('departures: a day that loaded and has no buses is a 200 with an empty list', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-25T10:00:00Z') });
  t.after(() => _testUtils.reset());
  cacheTimetable('2026-12-25', {});

  await eachDeparturesResponse((res, body) => {
    assert.equal(res.status, 200);
    assert.equal(body.date, '2026-12-25');
    assert.deepEqual(body.departures, {});
  });
});

test('a long chat keeps working, and the AI still sees the same recent turns', async () => {
  const chat: ChatMessage[] = [];
  const mostRecent = (turns: ChatMessage[]) => turns.slice(-19); // plus the question: what server/aiService.ts keeps
  let seenByAi: ChatMessage[] = [];
  const options: CreateAppOptions = {
    aiPerIpLimit: 1000,
    aiVisitorDailyLimit: 1000,
    aiGlobalDailyLimit: 1000,
    askAi: async (_question, history = []) => {
      seenByAi = mostRecent(history);
      // The longest answer the server keeps as history, and now and then one that is just too long.
      return { text: `Answer to question ${chat.length / 2 + 1} `.padEnd(chat.length % 10 === 0 ? 501 : 500, '.'), links: [] };
    },
  };

  await withServer(options, async (baseUrl) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => realFetch(`${baseUrl}${url}`, init);
    try {
      for (let n = 1; n <= 50; n++) {
        const question = `Question ${n} `.padEnd(500, '?');
        const earlierTurns = chat.filter((turn) => turn.text.length <= 500);
        // The page's own client, given the whole chat the way the page does.
        const { text } = await askBusQuestion(question, chat).catch((err: Error) => {
          throw new Error(`question ${n} was not answered: ${err.message}`);
        });
        assert.deepEqual(seenByAi, mostRecent(earlierTurns));
        chat.push({ role: 'user', text: question }, { role: 'model', text });
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findNextIndex, ukDate, ukTimeHHMM } from '../src/utils/time.js';
import { isAbortError, LatestRequestGuard, shouldRefreshForClockTick } from '../src/utils/requestGuard.js';

const deps = ['09:05', '14:35', '22:10'].map((t) => ({ best_departure_estimate: t }));

test('next bus is the first not yet departed', () => {
  assert.equal(findNextIndex(deps, '10:00'), 1);
  assert.equal(findNextIndex(deps, '14:35'), 1);
});
test('after the last bus, no departed bus is reported as next', () => {
  assert.equal(findNextIndex(deps, '23:00'), deps.length);
});

test('findNextIndex across UK midnight rollover (23:55 -> 00:05) never highlights yesterday buses as next', () => {
  const yesterdayDeps = [
    { best_departure_estimate: '07:35', date: '2026-12-06' },
    { best_departure_estimate: '14:35', date: '2026-12-06' },
    { best_departure_estimate: '22:10', date: '2026-12-06' },
  ];

  // At 23:55 on 2026-12-06, all buses for 2026-12-06 have departed
  assert.equal(findNextIndex(yesterdayDeps, '23:55', '2026-12-06'), yesterdayDeps.length);

  // At 00:05 on 2026-12-07 (after midnight rollover), stale 2026-12-06 rows must STILL be treated as departed
  assert.equal(findNextIndex(yesterdayDeps, '00:05', '2026-12-07'), yesterdayDeps.length);

  // Once fresh 2026-12-07 buses arrive, 07:35 today is the next bus
  const todayDeps = yesterdayDeps.map((d) => ({ ...d, date: '2026-12-07' }));
  assert.equal(findNextIndex(todayDeps, '00:05', '2026-12-07'), 0);
});

test('findNextIndex handles mixed-date schedules spanning midnight', () => {
  const mixed = [
    { best_departure_estimate: '23:30', date: '2026-12-06' },
    { best_departure_estimate: '00:15', date: '2026-12-07' },
    { best_departure_estimate: '07:35', date: '2026-12-07' },
  ];
  assert.equal(findNextIndex(mixed, '23:55', '2026-12-06'), 1);
  assert.equal(findNextIndex(mixed, '00:05', '2026-12-07'), 1);
  assert.equal(findNextIndex(mixed, '00:20', '2026-12-07'), 2);
});

test('ukDate and ukTimeHHMM format midnight and BST rollover consistently regardless of host TZ', () => {
  // Winter (GMT): 2026-12-07 00:00 UTC === 2026-12-07 00:00 Europe/London
  const winterMidnight = new Date('2026-12-07T00:00:00Z');
  assert.equal(ukDate(winterMidnight), '2026-12-07');
  assert.equal(ukTimeHHMM(winterMidnight), '00:00');

  // Summer (BST, UTC+1): 2026-07-15 22:55 UTC === 2026-07-15 23:55 UK; 23:05 UTC === 2026-07-16 00:05 UK
  const bstBefore = new Date('2026-07-15T22:55:00Z');
  const bstAfter = new Date('2026-07-15T23:05:00Z');
  assert.equal(ukDate(bstBefore), '2026-07-15');
  assert.equal(ukTimeHHMM(bstBefore), '23:55');
  assert.equal(ukDate(bstAfter), '2026-07-16');
  assert.equal(ukTimeHHMM(bstAfter), '00:05');

  const bstYesterday = [{ best_departure_estimate: '08:00', date: '2026-07-15' }];
  assert.equal(findNextIndex(bstYesterday, ukTimeHHMM(bstAfter), ukDate(bstAfter)), bstYesterday.length);
});

test('shouldRefreshForClockTick triggers refresh on 30s tick when UK date rolls over', () => {
  const STALE = 30 * 60 * 1000;
  const fetchedAt = new Date('2026-12-06T23:59:40Z').getTime();
  const lastFetch = { at: fetchedAt, date: '2026-12-06' };

  // 10s later, still 2026-12-06: no refresh on 30s tick
  assert.equal(shouldRefreshForClockTick(lastFetch, fetchedAt + 10_000, '2026-12-06', false, STALE), false);

  // 30s later, now 2026-12-07 00:00:10: UK calendar date rolled over -> MUST refresh even on tick
  assert.equal(shouldRefreshForClockTick(lastFetch, fetchedAt + 30_000, '2026-12-07', false, STALE), true);

  // Same day, >30m old: tick alone does not refresh, visibilitychange (checkStaleAge=true) does
  assert.equal(shouldRefreshForClockTick(lastFetch, fetchedAt + STALE + 1_000, '2026-12-06', false, STALE), false);
  assert.equal(shouldRefreshForClockTick(lastFetch, fetchedAt + STALE + 1_000, '2026-12-06', true, STALE), true);

  // Before any fetch completes (empty date/zero timestamp): no spurious refresh
  assert.equal(shouldRefreshForClockTick({ at: 0, date: '' }, fetchedAt, '2026-12-06', true, STALE), false);
});

test('isAbortError distinguishes AbortError from TimeoutError and generic errors', () => {
  assert.equal(isAbortError(new DOMException('Aborted', 'AbortError')), true);
  const customAbort = new Error('Aborted');
  customAbort.name = 'AbortError';
  assert.equal(isAbortError(customAbort), true);
  assert.equal(isAbortError(new DOMException('Timed out', 'TimeoutError')), false);
  assert.equal(isAbortError(new Error('Network down')), false);
});

test('LatestRequestGuard prevents aborted older fetch from flashing error or clearing newer request loading state', async () => {
  const guard = new LatestRequestGuard();
  let isLoading = false;
  let error: string | null = null;
  let result: string | null = null;

  let resolveReq2!: (value: string) => void;
  const req2Deferred = new Promise<string>((resolve) => {
    resolveReq2 = resolve;
  });

  // Req 1 simulates useBusDepartures swallowing per-request errors into { ok: false, err }
  const req1 = guard.run(
    async (handle) => {
      const outcome = await new Promise<{ ok: true; data: string } | { ok: false; err: unknown }>((resolve) => {
        handle.signal.addEventListener('abort', () => {
          resolve({ ok: false, err: new DOMException('The operation was aborted', 'AbortError') });
        });
      });
      if (!handle.isCurrent() || (!outcome.ok && isAbortError(outcome.err))) return;
      if (!outcome.ok) {
        error = 'Could not load bus times';
      } else {
        result = outcome.data;
      }
    },
    {
      onStart: () => {
        isLoading = true;
        error = null;
      },
      onError: () => {
        error = 'Unexpected error';
      },
      onFinish: () => {
        isLoading = false;
      },
    },
  );

  // Req 2 starts immediately, aborting Req 1
  const req2 = guard.run(
    async (handle) => {
      const data = await req2Deferred;
      if (!handle.isCurrent()) return;
      result = data;
    },
    {
      onStart: () => {
        isLoading = true;
        error = null;
      },
      onError: () => {
        error = 'Unexpected error';
      },
      onFinish: () => {
        isLoading = false;
      },
    },
  );

  // Wait for Req 1 to finish after being aborted
  await req1;
  assert.equal(isLoading, true, 'aborted Req 1 must not clear loading state while Req 2 is in flight');
  assert.equal(error, null, 'aborted Req 1 must not flash error state');
  assert.equal(result, null);

  // Now Req 2 finishes
  resolveReq2('fresh-data');
  await req2;
  assert.equal(isLoading, false);
  assert.equal(error, null);
  assert.equal(result, 'fresh-data');
});

test('LatestRequestGuard ignores superseded request that fails after geolocation or throws non-abort error', async () => {
  const guard = new LatestRequestGuard();
  let isAiLoading = false;
  let aiError: string | null = null;
  let aiCalls = 0;

  let resolveGeo1!: () => void;
  const geo1 = new Promise<void>((resolve) => {
    resolveGeo1 = resolve;
  });

  let resolveAi2!: () => void;
  const ai2 = new Promise<void>((resolve) => {
    resolveAi2 = resolve;
  });

  // Q1 waits on geolocation (no abort signal support in navigator.geolocation)
  const q1 = guard.run(
    async (handle) => {
      await geo1;
      if (!handle.isCurrent()) return;
      aiCalls++;
    },
    {
      onStart: () => {
        isAiLoading = true;
        aiError = null;
      },
      onError: () => {
        aiError = 'Q1 failed';
      },
      onFinish: () => {
        isAiLoading = false;
      },
    },
  );

  // Q2 supersedes Q1 while Q1 is still waiting on geolocation
  const q2 = guard.run(
    async (handle) => {
      await ai2;
      if (!handle.isCurrent()) return;
      aiCalls++;
    },
    {
      onStart: () => {
        isAiLoading = true;
        aiError = null;
      },
      onError: () => {
        aiError = 'Q2 failed';
      },
      onFinish: () => {
        isAiLoading = false;
      },
    },
  );

  // Q1's geolocation now resolves after Q2 has taken over
  resolveGeo1();
  await q1;
  assert.equal(aiCalls, 0, 'superseded Q1 must not call AI endpoint after geolocation resolves');
  assert.equal(isAiLoading, true, 'superseded Q1 must not clear Q2 loading spinner');
  assert.equal(aiError, null);

  // Q2 completes
  resolveAi2();
  await q2;
  assert.equal(aiCalls, 1);
  assert.equal(isAiLoading, false);
  assert.equal(aiError, null);
});

test('LatestRequestGuard surfaces real errors/timeouts for current request and respects cancel()', async () => {
  const guard = new LatestRequestGuard();
  let isLoading = false;
  let error: string | null = null;

  // Genuine timeout error on active request SHOULD set error and stop loading
  await guard.run(
    async () => {
      throw new DOMException('Request timed out', 'TimeoutError');
    },
    {
      onStart: () => {
        isLoading = true;
        error = null;
      },
      onError: () => {
        error = 'Timed out';
      },
      onFinish: () => {
        isLoading = false;
      },
    },
  );
  assert.equal(error, 'Timed out');
  assert.equal(isLoading, false);

  // cancel() (e.g. clearResponse or unmount) suppresses late failure from in-flight task
  let rejectLate!: (err: Error) => void;
  const latePromise = new Promise<void>((_resolve, reject) => {
    rejectLate = reject;
  });
  let finishCalled = false;
  let errorCalled = false;
  const runPromise = guard.run(
    async () => {
      await latePromise;
    },
    {
      onError: () => {
        errorCalled = true;
      },
      onFinish: () => {
        finishCalled = true;
      },
    },
  );
  guard.cancel();
  rejectLate(new Error('Late network failure'));
  await runPromise;
  assert.equal(errorCalled, false);
  assert.equal(finishCalled, false);
});

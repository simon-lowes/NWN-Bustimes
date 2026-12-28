import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { BusCard } from '../components/BusCard';
import { useBusDepartures } from './useBusDepartures';

// Runs the real hook in the real React, without a browser. The component that uses it
// draws nothing, so React needs only these few parts of a page.
const document = { nodeType: 9, visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
Object.assign(globalThis, { document, window: { HTMLIFrameElement: class {} }, IS_REACT_ACT_ENVIRONMENT: true });

const HUNSTANTON_A = '2900H5315';
const HUNSTANTON_B = '2900H5314';
const STAND_E = '2900K13141'; // Hospital
const STAND_G = '2900K13143'; // Fairstead, Hospital

/** A route from each stand that goes to the places in the comments above. */
const LINES: Record<string, string> = { [HUNSTANTON_A]: '36', [HUNSTANTON_B]: '36', [STAND_E]: '34', [STAND_G]: '41' };

/** Every bus is on the stand's route in LINES, unless `lines` gives one for each time. */
type Timetables = Record<string, { date: string; times: string[]; lines?: string[] }>;

/** The same timetable on all these stands. A stand that is left out has not loaded. */
function timetables(date: string, times: string[], stands = [HUNSTANTON_A, HUNSTANTON_B, STAND_E, STAND_G]): Timetables {
  return Object.fromEntries(stands.map((stand) => [stand, { date, times }]));
}

/** Open the page at a UK time and read what its two bus cards say. */
async function openPage(t: TestContext, at: string, loaded: Timetables, destination = 'Fairstead') {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date(at) });
  const server = { loaded, asked: [] as string[], answer: Promise.resolve() };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/alerts') return Response.json([]);
    const stand = /^\/api\/departures\/(\w+)/.exec(url)?.[1] ?? '';
    server.asked.push(stand);
    await server.answer;
    const timetable = server.loaded[stand];
    if (!timetable) return Response.json({ error: 'Timetable not loaded yet' }, { status: 503 });
    const { date, times, lines } = timetable;
    const buses = times.map((time, i) => ({
      line: lines?.[i] ?? LINES[stand] ?? '',
      direction: stand === HUNSTANTON_B ? 'Fakenham' : "King's Lynn",
      aimed_departure_time: time,
      expected_departure_time: time,
      best_departure_estimate: time,
      date,
    }));
    return Response.json({ atcocode: stand, name: stand === STAND_E ? 'Interchange (Stand E)' : 'Bus Stop', date, departures: buses.length ? { any: buses } : {}, tomorrow: [] });
  });

  let bus!: ReturnType<typeof useBusDepartures>;
  function Page() {
    bus = useBusDepartures(destination);
    return null;
  }
  /** Do something, then let every request that has an answer finish. */
  const step = (action: () => void) =>
    act(async () => {
      action();
      await new Promise((resolve) => setImmediate(resolve));
    });
  const root = createRoot({
    nodeType: 1, tagName: 'DIV', ownerDocument: document, addEventListener() {}, removeEventListener() {},
  } as unknown as HTMLElement);
  t.after(() => step(() => root.unmount()));
  await step(() => root.render(<Page />));

  const read = (card: typeof bus.hunstanton) =>
    renderToStaticMarkup(<BusCard title="here" subtitle="there" {...card} isLoading={bus.isLoading} />)
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ');
  return {
    server,
    hunstanton: () => read(bus.hunstanton),
    kingsLynn: () => read(bus.kingsLynn),
    kingsLynnLines: () => bus.kingsLynn.departures.map((dep) => dep.line),
    hunstantonList: () => bus.hunstanton.departures,
    wait: (seconds: number) => step(() => t.mock.timers.tick(seconds * 1000)),
    pressRefresh: () => step(() => bus.refresh()),
    /** Keep requests waiting until the function this returns is called. */
    holdAnswers: () => {
      let release!: () => void;
      server.answer = new Promise((resolve) => { release = resolve; });
      return () => step(release);
    },
  };
}

test('page open at midnight: says the times did not load, then shows the new day', async (t) => {
  const page = await openPage(t, '2026-12-06T23:59:40Z', timetables('2026-12-06', ['07:35', '20:35']));
  assert.match(page.kingsLynn(), /There are no more buses today/);

  // 00:00:10. The server has loaded the new day for Hunstanton, but not for King's Lynn yet.
  page.server.loaded = timetables('2026-12-07', ['07:35', '20:35'], [HUNSTANTON_A, HUNSTANTON_B]);
  await page.wait(30);
  assert.match(page.hunstanton(), /Your next bus leaves at 7:35 AM/);
  assert.match(page.kingsLynn(), /Could not load bus times/);

  // 00:00:40. Now it has loaded everything.
  page.server.loaded = timetables('2026-12-07', ['07:35', '20:35']);
  await page.wait(30);
  assert.match(page.kingsLynn(), /Your next bus leaves at 7:35 AM/);
});

test("a server clock just behind the page's does not leave yesterday's buses on the page", async (t) => {
  const page = await openPage(t, '2026-12-06T23:59:40Z', timetables('2026-12-06', ['07:35', '20:35']));

  // 00:00:10 on the page, but the server is not at midnight yet and still sends the 6th.
  await page.wait(30);
  assert.match(page.hunstanton(), /Could not load bus times/);

  page.server.loaded = timetables('2026-12-07', ['07:35', '20:35']);
  await page.wait(30);
  assert.match(page.hunstanton(), /Your next bus leaves at 7:35 AM/);
});

test("one stand's request fails: only that card says so, and it recovers by itself", async (t) => {
  const everything = timetables('2026-12-07', ['14:35']);
  const { [STAND_G]: _, ...withoutFairstead } = everything;
  const page = await openPage(t, '2026-12-07T10:00:00Z', withoutFairstead);
  assert.match(page.hunstanton(), /Your next bus leaves at 2:35 PM/);
  assert.match(page.kingsLynn(), /Could not load bus times/);

  page.server.loaded = everything;
  await page.wait(30);
  assert.match(page.kingsLynn(), /Your next bus leaves at 2:35 PM/);
});

test('page opened before the server has any timetable recovers by itself', async (t) => {
  const page = await openPage(t, '2026-12-07T10:00:00Z', {});
  assert.match(page.hunstanton(), /Could not load bus times/);
  assert.match(page.kingsLynn(), /Could not load bus times/);

  page.server.loaded = timetables('2026-12-07', ['14:35']);
  await page.wait(30);
  assert.match(page.hunstanton(), /Your next bus leaves at 2:35 PM/);
  assert.match(page.kingsLynn(), /Your next bus leaves at 2:35 PM/);
});

test('one of two stands fails: the card says some buses may be missing until it has them all', async (t) => {
  const standE = timetables('2026-12-07', ['11:20'], [HUNSTANTON_A, HUNSTANTON_B, STAND_E]);
  const page = await openPage(t, '2026-12-07T10:00:00Z', standE, 'Hospital');
  assert.match(page.kingsLynn(), /Some bus times did not load, so some buses may not be shown/);
  assert.match(page.kingsLynn(), /11:20 AM/);

  page.server.loaded = { ...standE, ...timetables('2026-12-07', ['10:15'], [STAND_G]) };
  await page.wait(30);
  assert.doesNotMatch(page.kingsLynn(), /did not load/);
  assert.match(page.kingsLynn(), /Your next bus leaves at 10:15 AM .* 1 of 2 buses today/);
});

test('a day that really has no buses says so, and is not asked for again', async (t) => {
  const page = await openPage(t, '2026-12-25T10:00:00Z', timetables('2026-12-25', []));
  assert.match(page.hunstanton(), /There are no buses from here today/);
  assert.match(page.kingsLynn(), /There are no buses from here today/);

  page.server.asked = [];
  await page.wait(30);
  assert.deepEqual(page.server.asked, []);
});

test('trying again is quiet: asks only for the missing stand and leaves the cards alone', async (t) => {
  const page = await openPage(t, '2026-12-07T10:00:00Z', timetables('2026-12-07', ['14:35'], [HUNSTANTON_A, HUNSTANTON_B]));
  const shown = page.hunstantonList();
  const answerNow = page.holdAnswers();
  page.server.asked = [];

  await page.wait(30);
  assert.deepEqual(page.server.asked, [STAND_G]);
  assert.match(page.hunstanton(), /Your next bus leaves at 2:35 PM/);
  assert.match(page.kingsLynn(), /Could not load bus times/);

  await answerNow();
  // A new list would send the card back to the next bus while someone is looking at a later one.
  assert.equal(page.hunstantonList(), shown);
});

test('trying again never interrupts a refresh that is still running', async (t) => {
  const page = await openPage(t, '2026-12-07T10:00:00Z', {});
  const answerNow = page.holdAnswers();
  page.server.loaded = timetables('2026-12-07', ['14:35']);
  await page.pressRefresh();
  assert.match(page.hunstanton(), /Checking bus times/);
  page.server.asked = [];

  await page.wait(30);
  assert.deepEqual(page.server.asked, []);

  await answerNow();
  assert.match(page.hunstanton(), /Your next bus leaves at 2:35 PM/);
});

test('a stand with buses to several places: shows only the ones that go to the chosen place', async (t) => {
  const standE = {
    ...timetables('2026-12-29', ['14:35']),
    [STAND_E]: {
      date: '2026-12-29',
      times: ['10:05', '10:15', '10:25', '10:30', '10:40', '10:50'],
      // Only some 33s go to South Wootton, and the 99 is a new route that we know nothing about.
      lines: ['33', '34', '99', '35', '36', '44'],
    },
    '2900K13139': { date: '2026-12-29', times: ['10:10', '10:20'], lines: ['2', '3'] }, // Stand C
  };
  const page = await openPage(t, '2026-12-29T10:00:00Z', standE, 'South Wootton');
  assert.deepEqual(page.kingsLynnLines(), ['3', '35', '36', '44']);
});

test('the card says which stand to wait at', async (t) => {
  const page = await openPage(t, '2026-12-07T10:00:00Z', { ...timetables('2026-12-07', ['14:35']), [STAND_G]: { date: '2026-12-07', times: [] } }, 'Hospital');
  assert.match(page.kingsLynn(), /Bus number 34 Wait at Stand E/);
});

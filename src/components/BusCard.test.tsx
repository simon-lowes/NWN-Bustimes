import { beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { BusCard } from './BusCard';

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-07T10:00:00Z') });
});

function bus(time: string, date = '2026-12-07') {
  return { line: '36', direction: "King's Lynn", aimed_departure_time: time, expected_departure_time: time, best_departure_estimate: time, date };
}

/** What the card says, as plain text. */
function cardText(props: { times: string[]; next: number; allLoaded: boolean }): string {
  return renderToStaticMarkup(
    <BusCard
      title="Hunstanton"
      subtitle="Hospital"
      departures={props.times.map((time) => bus(time))}
      currentIndex={props.next}
      firstTomorrow={bus('07:35', '2026-12-08')}
      allLoaded={props.allLoaded}
      isLoading={false}
    />,
  )
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');
}

test('everything loaded: says which bus is next, which is last and how many there are', () => {
  const text = cardText({ times: ['09:05', '14:35', '20:35'], next: 1, allLoaded: true });
  assert.match(text, /Your next bus leaves at 2:35 PM/);
  assert.match(text, /2 of 3 buses today /);
  assert.match(text, /The last bus today leaves at 8:35 PM/);
  assert.doesNotMatch(text, /did not load|know about/);
});

test('everything loaded and no buses: says there are none today, and when the first is tomorrow', () => {
  const text = cardText({ times: [], next: 0, allLoaded: true });
  assert.match(text, /There are no buses from here today\. The first bus tomorrow leaves at 7:35 AM/);
});

test('everything loaded and the last bus gone: says there are no more today', () => {
  const text = cardText({ times: ['07:35', '09:05'], next: 2, allLoaded: true });
  assert.match(text, /There are no more buses today\. The last one has already left\. The first bus tomorrow leaves at 7:35 AM/);
});

test('not everything loaded and nothing to show: says the times did not load, not that there are no buses', () => {
  const text = cardText({ times: [], next: 0, allLoaded: false });
  assert.match(text, /Could not load bus times\. We will try again in a moment\./);
  assert.doesNotMatch(text, /no buses|tomorrow/);
});

test('not everything loaded: shows the buses it has without claiming they are all of them', () => {
  const text = cardText({ times: ['09:05', '14:35', '20:35'], next: 1, allLoaded: false });
  assert.match(text, /Some bus times did not load, so some buses may not be shown\. We will try again in a moment\./);
  assert.match(text, /The next bus that we know about leaves at 2:35 PM/);
  assert.match(text, /2 of 3 buses today that we know about/);
  assert.match(text, /The last bus today that we know about leaves at 8:35 PM/);
  assert.doesNotMatch(text, /Your next bus|last bus today leaves/);
});

test('not everything loaded and the buses it has are gone: does not say there are no more today', () => {
  const text = cardText({ times: ['07:35', '09:05'], next: 2, allLoaded: false });
  assert.match(text, /Some bus times did not load/);
  assert.match(text, /The buses that we know about today have all left\. The first bus tomorrow that we know about leaves at 7:35 AM/);
  assert.doesNotMatch(text, /no more buses|last one has already left/);
});

import { useState, useEffect } from 'react';
import { BusDeparture } from '../services/transportApi';
import { formatTime12h } from '../utils/time';
import { motion } from 'motion/react';

/** "Bus 34 from Stand E" */
function busName(bus: BusDeparture): string {
  return `Bus ${bus.line}${bus.standName ? ` from ${bus.standName}` : ''}`;
}

interface BusCardProps {
  title: string;
  subtitle: string;
  departures: BusDeparture[];
  currentIndex: number;
  firstTomorrow?: BusDeparture | null;
  /** False when some of the timetable did not load, so there may be buses missing from `departures`. */
  allLoaded: boolean;
  isLoading: boolean;
  delay?: number;
}

export function BusCard({ title, subtitle, departures, currentIndex, firstTomorrow, allLoaded, isLoading, delay = 0 }: BusCardProps) {
  // currentIndex === departures.length means every bus today has already left.
  const allGone = departures.length > 0 && currentIndex >= departures.length;
  const startIndex = allGone ? departures.length - 1 : currentIndex;
  const [selectedIndex, setSelectedIndex] = useState(startIndex);

  // Reset to current when data refreshes
  useEffect(() => {
    setSelectedIndex(startIndex);
  }, [startIndex, departures]);

  const selectedBus = departures[selectedIndex];
  const lastBus = departures.length > 1 ? departures[departures.length - 1] : undefined;
  // Use the UK (Europe/London) calendar date to match the server's date stamps.
  // Using UTC here is off-by-one during the BST 00:00–01:00 window.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());

  // Never let a list that may be missing buses sound like all of them.
  const known = allLoaded ? '' : ' that we know about';

  const tomorrowLine = firstTomorrow && (
    <p className="text-xl text-brown mt-3 mb-0">
      The first bus tomorrow{known} leaves at <strong>{formatTime12h(firstTomorrow.best_departure_estimate)}</strong> — {busName(firstTomorrow)}.
    </p>
  );

  const canGoBack = selectedIndex > 0;
  const canGoForward = selectedIndex < departures.length - 1;

  // Label changes based on position
  let timeLabel: string;
  if (selectedIndex === currentIndex) {
    timeLabel = allLoaded ? 'Your next bus leaves at' : 'The next bus that we know about leaves at';
  } else if (selectedIndex < currentIndex) {
    timeLabel = 'Earlier bus was at';
  } else {
    timeLabel = 'A later bus leaves at';
  }

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.6, delay, ease: [0.22, 1, 0.36, 1] }}
      className="card"
    >
      <h2 className="text-3xl font-display text-brown mb-1">Your bus from {title}</h2>
      <p className="text-xl text-brown/80 mb-6">This bus takes you to {subtitle}.</p>

      <div>
        {isLoading ? (
          <div className="text-amber font-medium text-xl animate-pulse py-8" role="status" aria-live="polite">
            <span className="inline-block animate-spin mr-3">☀️</span> Checking bus times...
          </div>
        ) : departures.length === 0 && !allLoaded ? (
          <div className="text-coral font-medium text-xl py-8" role="alert">
            Could not load bus times. We will try again in a moment. If this keeps happening, check your internet connection.
          </div>
        ) : departures.length === 0 ? (
          <div className="py-8">
            <p className="text-brown/80 text-xl m-0">There are no buses from here today.</p>
            {tomorrowLine}
          </div>
        ) : (
          <div>
            {!allLoaded && (
              <div className="last-bus-callout mb-6" role="status">
                <p className="text-xl font-semibold text-brown m-0">
                  Some bus times did not load, so some buses may not be shown. We will try again in a moment.
                </p>
              </div>
            )}

            {allGone && (
              <div className="last-bus-callout mb-6" role="status">
                <p className="text-xl font-semibold text-brown m-0">
                  {allLoaded
                    ? 'There are no more buses today. The last one has already left.'
                    : 'The buses that we know about today have all left.'}
                </p>
                {tomorrowLine}
              </div>
            )}

            {selectedBus && (
              <div>
                <p className="text-xl text-brown/80 mb-2 flex items-center gap-2">
                  {timeLabel}
                  {selectedBus.date > today && (
                    <span className="bg-amber text-brown text-sm font-semibold px-3 py-1 rounded-full">Tomorrow</span>
                  )}
                </p>

                {/* Time display with arrow navigation */}
                <div className="flex items-center gap-4 my-2">
                  <button
                    onClick={() => setSelectedIndex((i) => i - 1)}
                    disabled={!canGoBack}
                    aria-label="Earlier departure"
                    className="w-14 h-14 flex items-center justify-center rounded-full bg-cream border-2 border-peach text-brown text-2xl font-bold active:bg-peach transition-colors disabled:opacity-30 disabled:cursor-default shrink-0"
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6"></polyline></svg>
                  </button>

                  <div className="flex-1 text-center">
                    <div className="text-6xl font-bold text-amber leading-tight font-body">
                      {formatTime12h(selectedBus.best_departure_estimate)}
                    </div>
                    <div className="inline-block mt-3 bg-cream text-brown text-2xl font-semibold px-5 py-3 rounded-2xl border-2 border-peach">
                      Bus number {selectedBus.line}
                    </div>
                    {selectedBus.standName && (
                      <p className="text-2xl font-semibold text-brown mt-3 mb-0">Wait at {selectedBus.standName}</p>
                    )}
                  </div>

                  <button
                    onClick={() => setSelectedIndex((i) => i + 1)}
                    disabled={!canGoForward}
                    aria-label="Later departure"
                    className="w-14 h-14 flex items-center justify-center rounded-full bg-cream border-2 border-peach text-brown text-2xl font-bold active:bg-peach transition-colors disabled:opacity-30 disabled:cursor-default shrink-0"
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                  </button>
                </div>

                {/* Position indicator */}
                <p className="text-center text-sm text-brown/50 mt-2">
                  {selectedIndex + 1} of {departures.length} buses today{known}
                </p>
              </div>
            )}

            {lastBus && lastBus !== selectedBus && !allGone && (
              <div className="last-bus-callout">
                <p className="text-xl font-medium text-brown m-0 flex items-center gap-2">
                  The last bus today{known} leaves at {formatTime12h(lastBus.best_departure_estimate)} — {busName(lastBus)}
                  {lastBus.date > today && (
                    <span className="bg-coral text-white text-sm font-semibold px-3 py-1 rounded-full">Tomorrow</span>
                  )}
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </motion.div>
  );
}

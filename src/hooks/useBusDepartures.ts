import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { getLiveDepartures, getAlerts, BusDeparture, StopDepartures, Alert } from '../services/transportApi';
import { findNextIndex, ukDate, ukTimeHHMM } from '../utils/time';
import { LatestRequestGuard, shouldRefreshForClockTick } from '../utils/requestGuard';

// Hunstanton departures go from Stand A and Stand B (Bay 1 is arrivals-only)
const HUNSTANTON_STANDS = ['2900H5315', '2900H5314'];

// Each dropdown destination maps to the King's Lynn stands that serve it.
// Stand selection IS the filter — nextbuses directions show terminus names
// (e.g. "Kings Lynn, Transport Interchange") not neighborhoods.
const DESTINATION_STOPS: Record<string, string[]> = {
  Fairstead:       ['2900K13143'],           // Stand G: 41, 42
  Hospital:        ['2900K13141', '2900K13144'], // Stand E: 33-36, Stand H: 4, 5, 32
  Gaywood:         ['2900K13144'],           // Stand H: 3H, 4, 5, 32, 47
  'South Wootton': ['2900K13141'],           // Stand E: 33, 34, 35, 36
  'North Wootton': ['2900K13141'],           // Stand E: 33, 34, 35, 36
  'West Lynn':     ['2900K13139'],           // Stand C: 2, 3
};

const STALE_AFTER_MS = 30 * 60 * 1000;

/** What one card shows. */
interface CardTimes {
  departures: BusDeparture[];
  firstTomorrow: BusDeparture | null;
  /** False when a stand's timetable is missing, so there may be buses we don't know about. */
  allLoaded: boolean;
}

const NOTHING_LOADED: CardTimes = { departures: [], firstTomorrow: null, allLoaded: false };

/** Timetables by stand. A stand that did not load is left out, never an empty timetable. */
type Timetables = Record<string, StopDepartures>;

/** Load several stands at once. One that fails is left out, so its card can say it did not load. */
async function loadTimetables(stands: string[], today: string, signal: AbortSignal): Promise<Timetables> {
  const timetables: Timetables = {};
  await Promise.all(
    stands.map(async (code) => {
      const timetable = await getLiveDepartures(code, signal, { full: true }).catch(() => null);
      // Just after midnight, a server clock a little behind ours still sends yesterday's.
      if (timetable && timetable.date >= today) timetables[code] = timetable;
    }),
  );
  return timetables;
}

function cardTimes(
  stands: string[],
  timetables: Timetables,
  wanted: (dep: BusDeparture) => boolean = () => true,
): CardTimes {
  const loaded = stands.flatMap((code) => timetables[code] ?? []);
  const byTime = (a: BusDeparture, b: BusDeparture) => a.aimed_departure_time.localeCompare(b.aimed_departure_time);
  return {
    departures: loaded.flatMap((stop) => Object.values(stop.departures).flat()).filter(wanted).sort(byTime),
    firstTomorrow: loaded.flatMap((stop) => stop.tomorrow ?? []).filter(wanted).sort(byTime)[0] ?? null,
    allLoaded: loaded.length === stands.length,
  };
}

function goesToLynn(dep: BusDeparture): boolean {
  const direction = dep.direction.toLowerCase();
  return direction.includes('lynn') || direction.includes('king');
}

export function useBusDepartures(targetDestination: string) {
  const [hunstanton, setHunstanton] = useState(NOTHING_LOADED);
  const [kingsLynn, setKingsLynn] = useState(NOTHING_LOADED);
  const [isLoading, setIsLoading] = useState(true);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<Alert[]>([]);

  const [requestGuard] = useState(() => new LatestRequestGuard());

  // "Next bus" depends on the UK date and clock, not just the data: recompute as time
  // passes and across midnight so an open tab never highlights yesterday's buses as next.
  const [ukClock, setUkClock] = useState(() => {
    const now = new Date();
    return { date: ukDate(now), time: ukTimeHHMM(now) };
  });
  // The last time every stand was asked for, what has loaded since, and whether any is
  // still missing. Only a fetch with nothing missing counts as done.
  const lastFetchRef = useRef<{ at: number; date: string; timetables: Timetables; incomplete: boolean }>({
    at: 0,
    date: '',
    timetables: {},
    incomplete: false,
  });
  const hunstantonCurrentIndex = useMemo(
    () => findNextIndex(hunstanton.departures, ukClock.time, ukClock.date),
    [hunstanton.departures, ukClock.time, ukClock.date],
  );
  const kingsLynnCurrentIndex = useMemo(
    () => findNextIndex(kingsLynn.departures, ukClock.time, ukClock.date),
    [kingsLynn.departures, ukClock.time, ukClock.date],
  );

  // Fetch every stand or, with onlyMissing, quietly try again for the ones that did not load.
  const fetchBuses = useCallback(async (onlyMissing = false) => {
    // No direction filter needed for King's Lynn — stand selection determines the destination.
    const kingsLynnStands = DESTINATION_STOPS[targetDestination] ?? [];
    const stands = [...HUNSTANTON_STANDS, ...kingsLynnStands];

    await requestGuard.run(
      async (handle) => {
        if (!onlyMissing) {
          const startedAt = new Date();
          lastFetchRef.current = { at: startedAt.getTime(), date: ukDate(startedAt), timetables: {}, incomplete: false };
        }
        const fetched = lastFetchRef.current;
        fetched.incomplete = false; // until the answers are in, so a tick never interrupts this fetch

        const missing = stands.filter((code) => !fetched.timetables[code]);
        const loaded = await loadTimetables(missing, fetched.date, handle.signal);
        if (!handle.isCurrent()) return;

        Object.assign(fetched.timetables, loaded);
        fetched.incomplete = stands.some((code) => !fetched.timetables[code]);

        // When trying again, leave a card alone unless it gained something. A new list would
        // move someone who is looking at a later bus back to the next one.
        const gained = (codes: string[]) => !onlyMissing || codes.some((code) => loaded[code]);
        if (gained(HUNSTANTON_STANDS)) setHunstanton(cardTimes(HUNSTANTON_STANDS, fetched.timetables, goesToLynn));
        if (gained(kingsLynnStands)) setKingsLynn(cardTimes(kingsLynnStands, fetched.timetables));

        const now = new Date();
        setUkClock({ date: ukDate(now), time: ukTimeHHMM(now) });
        if (!fetched.incomplete) {
          setLastSync(now.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Europe/London' }));
        }
      },
      {
        onStart: () => {
          if (!onlyMissing) setIsLoading(true);
        },
        onError: (err) => {
          // A failed request never gets here, so this is a fault of ours: start again on the next tick.
          console.error(err);
          lastFetchRef.current = { ...lastFetchRef.current, timetables: {}, incomplete: true };
          setHunstanton(NOTHING_LOADED);
          setKingsLynn(NOTHING_LOADED);
        },
        onFinish: () => {
          setIsLoading(false);
        },
      },
    );
  }, [requestGuard, targetDestination]);

  // Fetch alerts
  const fetchAlerts = useCallback(async () => {
    try {
      const data = await getAlerts();
      setAlerts(data);
    } catch {
      // Non-critical — silently ignore
    }
  }, []);

  // On mount + destination change: fetch timetable baseline, then live overlay
  useEffect(() => {
    void fetchBuses();
    void fetchAlerts();

    return () => {
      requestGuard.cancel();
    };
  }, [fetchBuses, fetchAlerts, requestGuard]);

  // Tick the clock every 30s and refresh immediately when the UK calendar day rolls over.
  // When the tab comes back into view, also re-fetch if the data is old (phones keep tabs alive).
  // While a timetable is missing, every tick tries again for it.
  useEffect(() => {
    const syncClock = (checkStaleAge: boolean) => {
      const now = new Date();
      const currentDate = ukDate(now);
      setUkClock({ date: currentDate, time: ukTimeHHMM(now) });
      if (shouldRefreshForClockTick(lastFetchRef.current, now.getTime(), currentDate, checkStaleAge, STALE_AFTER_MS)) {
        void fetchBuses();
        void fetchAlerts();
      } else if (lastFetchRef.current.incomplete) {
        void fetchBuses(true);
      }
    };
    const interval = setInterval(() => syncClock(false), 30_000);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      syncClock(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [fetchBuses, fetchAlerts]);

  const refresh = useCallback(() => {
    void fetchBuses();
    void fetchAlerts();
  }, [fetchBuses, fetchAlerts]);

  return {
    hunstanton: { ...hunstanton, currentIndex: hunstantonCurrentIndex },
    kingsLynn: { ...kingsLynn, currentIndex: kingsLynnCurrentIndex },
    isLoading,
    lastSync,
    alerts,
    refresh,
  };
}

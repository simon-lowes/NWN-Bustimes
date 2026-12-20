import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { getLiveDepartures, getAlerts, BusDeparture, Alert } from '../services/transportApi';
import { findNextIndex, ukDate, ukTimeHHMM } from '../utils/time';
import { isAbortError, LatestRequestGuard, shouldRefreshForClockTick } from '../utils/requestGuard';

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

export function useBusDepartures(targetDestination: string) {
  const [hunstantonDepartures, setHunstantonDepartures] = useState<BusDeparture[]>([]);
  const [kingsLynnDepartures, setKingsLynnDepartures] = useState<BusDeparture[]>([]);
  const [hunstantonFirstTomorrow, setHunstantonFirstTomorrow] = useState<BusDeparture | null>(null);
  const [kingsLynnFirstTomorrow, setKingsLynnFirstTomorrow] = useState<BusDeparture | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<Alert[]>([]);

  const [requestGuard] = useState(() => new LatestRequestGuard());

  // "Next bus" depends on the UK date and clock, not just the data: recompute as time
  // passes and across midnight so an open tab never highlights yesterday's buses as next.
  const [ukClock, setUkClock] = useState(() => {
    const now = new Date();
    return { date: ukDate(now), time: ukTimeHHMM(now) };
  });
  const lastFetchRef = useRef<{ at: number; date: string }>({ at: 0, date: '' });
  const hunstantonCurrentIndex = useMemo(
    () => findNextIndex(hunstantonDepartures, ukClock.time, ukClock.date),
    [hunstantonDepartures, ukClock.time, ukClock.date],
  );
  const kingsLynnCurrentIndex = useMemo(
    () => findNextIndex(kingsLynnDepartures, ukClock.time, ukClock.date),
    [kingsLynnDepartures, ukClock.time, ukClock.date],
  );

  function earliest(deps: BusDeparture[]): BusDeparture | null {
    return [...deps].sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time))[0] ?? null;
  }

  const fetchBuses = useCallback(async () => {
    await requestGuard.run(
      async (handle) => {
        // Hunstanton: fetch both departure stands in parallel, filter for King's Lynn bound
        const hunstantonResults = await Promise.all(
          HUNSTANTON_STANDS.map((code) =>
            getLiveDepartures(code, handle.signal, { full: true })
              .then((data) => ({ ok: true as const, data }))
              .catch((err) => ({ ok: false as const, err }))
          )
        );
        if (!handle.isCurrent() || hunstantonResults.some((r) => !r.ok && isAbortError(r.err))) {
          return;
        }

        const hunstantonSuccesses = hunstantonResults.filter((r) => r.ok);
        const hunstantonBuses: BusDeparture[] = [];
        const hunstantonTomorrow: BusDeparture[] = [];
        const toLynn = (dep: BusDeparture) => dep.direction.toLowerCase().includes('lynn') || dep.direction.toLowerCase().includes('king');
        for (const result of hunstantonResults) {
          if (result.ok) {
            for (const lineBuses of Object.values(result.data.departures)) {
              hunstantonBuses.push(...lineBuses.filter(toLynn));
            }
            hunstantonTomorrow.push(...(result.data.tomorrow ?? []).filter(toLynn));
          }
        }

        // King's Lynn: fetch relevant stands in parallel, merge results.
        // No direction filter needed — stand selection determines the destination.
        const stands = DESTINATION_STOPS[targetDestination] ?? [];
        const standResults = await Promise.all(
          stands.map((code) =>
            getLiveDepartures(code, handle.signal, { full: true })
              .then((data) => ({ ok: true as const, data }))
              .catch((err) => ({ ok: false as const, err }))
          )
        );
        if (!handle.isCurrent() || standResults.some((r) => !r.ok && isAbortError(r.err))) {
          return;
        }

        const klSuccesses = standResults.filter((r) => r.ok);
        const allKLBuses: BusDeparture[] = [];
        const klTomorrow: BusDeparture[] = [];
        for (const result of standResults) {
          if (result.ok) {
            for (const lineBuses of Object.values(result.data.departures)) {
              allKLBuses.push(...lineBuses);
            }
            klTomorrow.push(...(result.data.tomorrow ?? []));
          }
        }

        setHunstantonFirstTomorrow(earliest(hunstantonTomorrow));
        hunstantonBuses.sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time));
        setHunstantonDepartures(hunstantonBuses);

        setKingsLynnFirstTomorrow(earliest(klTomorrow));
        allKLBuses.sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time));
        setKingsLynnDepartures(allKLBuses);

        // If ALL fetches failed, show error instead of misleading "no buses"
        if (hunstantonSuccesses.length === 0 && klSuccesses.length === 0) {
          setError('Could not load bus times. Check your connection and try again.');
        } else {
          const now = new Date();
          const currentDate = ukDate(now);
          setLastSync(now.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Europe/London' }));
          lastFetchRef.current = { at: now.getTime(), date: currentDate };
          setUkClock({ date: currentDate, time: ukTimeHHMM(now) });
        }
      },
      {
        onStart: () => {
          setIsLoading(true);
          setError(null);
        },
        onError: (err) => {
          setError('Could not load bus times. Please try again.');
          console.error(err);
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
  useEffect(() => {
    const syncClock = (checkStaleAge: boolean) => {
      const now = new Date();
      const currentDate = ukDate(now);
      setUkClock({ date: currentDate, time: ukTimeHHMM(now) });
      if (shouldRefreshForClockTick(lastFetchRef.current, now.getTime(), currentDate, checkStaleAge, STALE_AFTER_MS)) {
        void fetchBuses();
        void fetchAlerts();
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

  return { hunstantonDepartures, kingsLynnDepartures, hunstantonCurrentIndex, kingsLynnCurrentIndex, hunstantonFirstTomorrow, kingsLynnFirstTomorrow, isLoading, error, lastSync, alerts, refresh };
}

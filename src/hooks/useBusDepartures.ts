import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { getLiveDepartures, getAlerts, BusDeparture, Alert } from '../services/transportApi';
import { findNextIndex } from '../utils/time';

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

function ukTimeHHMM(): string {
  return new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
}

function ukDate(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
}

export function useBusDepartures(targetDestination: string) {
  const [hunstantonDepartures, setHunstantonDepartures] = useState<BusDeparture[]>([]);
  const [kingsLynnDepartures, setKingsLynnDepartures] = useState<BusDeparture[]>([]);
  const [hunstantonFirstTomorrow, setHunstantonFirstTomorrow] = useState<BusDeparture | null>(null);
  const [kingsLynnFirstTomorrow, setKingsLynnFirstTomorrow] = useState<BusDeparture | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<Alert[]>([]);

  const controllerRef = useRef<AbortController | null>(null);

  // "Next bus" depends on the clock, not just the data: recompute it as time passes
  // so a page left open never keeps pointing at a bus that has already gone.
  const [nowHHMM, setNowHHMM] = useState(ukTimeHHMM);
  const lastFetchRef = useRef<{ at: number; date: string }>({ at: 0, date: '' });
  const hunstantonCurrentIndex = useMemo(() => findNextIndex(hunstantonDepartures, nowHHMM), [hunstantonDepartures, nowHHMM]);
  const kingsLynnCurrentIndex = useMemo(() => findNextIndex(kingsLynnDepartures, nowHHMM), [kingsLynnDepartures, nowHHMM]);

  function earliest(deps: BusDeparture[]): BusDeparture | null {
    return [...deps].sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time))[0] ?? null;
  }

  const fetchBuses = useCallback(async () => {
    // Abort any in-flight request
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    setIsLoading(true);
    setError(null);
    try {
      // Hunstanton: fetch both departure stands in parallel, filter for King's Lynn bound
      const hunstantonResults = await Promise.all(
        HUNSTANTON_STANDS.map((code) =>
          getLiveDepartures(code, controller.signal, { full: true })
            .then((data) => ({ ok: true as const, data }))
            .catch((err) => ({ ok: false as const, err }))
        )
      );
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
      setHunstantonFirstTomorrow(earliest(hunstantonTomorrow));
      hunstantonBuses.sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time));
      setHunstantonDepartures(hunstantonBuses);

      // King's Lynn: fetch relevant stands in parallel, merge results.
      // No direction filter needed — stand selection determines the destination.
      const stands = DESTINATION_STOPS[targetDestination] ?? [];
      const standResults = await Promise.all(
        stands.map((code) =>
          getLiveDepartures(code, controller.signal, { full: true })
            .then((data) => ({ ok: true as const, data }))
            .catch((err) => ({ ok: false as const, err }))
        )
      );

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
      setKingsLynnFirstTomorrow(earliest(klTomorrow));
      allKLBuses.sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time));
      setKingsLynnDepartures(allKLBuses);

      // If ALL fetches failed, show error instead of misleading "no buses"
      if (hunstantonSuccesses.length === 0 && klSuccesses.length === 0) {
        setError('Could not load bus times. Check your connection and try again.');
      } else {
        setLastSync(new Date().toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Europe/London' }));
        lastFetchRef.current = { at: Date.now(), date: ukDate() };
        setNowHHMM(ukTimeHHMM());
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError('Could not load bus times. Please try again.');
      console.error(err);
    } finally {
      setIsLoading(false);
    }
  }, [targetDestination]);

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
      controllerRef.current?.abort();
    };
  }, [fetchBuses, fetchAlerts]);

  // Tick the clock every 30s. When the tab comes back into view, update at once,
  // and re-fetch if the data is old or from a previous day (phones keep tabs alive).
  useEffect(() => {
    const tick = () => setNowHHMM(ukTimeHHMM());
    const interval = setInterval(tick, 30_000);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      tick();
      const { at, date } = lastFetchRef.current;
      if (at && (Date.now() - at > STALE_AFTER_MS || date !== ukDate())) {
        void fetchBuses();
        void fetchAlerts();
      }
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

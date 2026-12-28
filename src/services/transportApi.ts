export interface BusDeparture {
  line: string;
  direction: string;
  aimed_departure_time: string;
  expected_departure_time: string;
  best_departure_estimate: string;
  date: string;
  /** Where to wait, such as "Stand E". Added by the page, not sent by the server. */
  standName?: string;
}

export interface StopDepartures {
  atcocode: string;
  name: string;
  /** UK date the timetable is for. */
  date: string;
  departures: {
    [line: string]: BusDeparture[];
  };
  /** Earliest of tomorrow's departures (first page), for "first bus tomorrow". */
  tomorrow?: BusDeparture[];
}

export interface Alert {
  line: string;
  stand: string;
  message: string;
  detectedAt: string;
}

export async function getLiveDepartures(
  atcocode: string,
  signal?: AbortSignal,
  options?: { full?: boolean },
): Promise<StopDepartures> {
  const params = options?.full ? '?full=true' : '';
  const timeout = AbortSignal.timeout(15_000);
  const combined = signal
    ? AbortSignal.any([signal, timeout])
    : timeout;
  const res = await fetch(`/api/departures/${atcocode}${params}`, { signal: combined });

  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: 'Unknown error' })) as { error?: string };
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }

  return res.json() as Promise<StopDepartures>;
}

export async function getAlerts(signal?: AbortSignal): Promise<Alert[]> {
  const res = await fetch('/api/alerts', { signal });

  if (!res.ok) {
    return [];
  }

  return res.json() as Promise<Alert[]>;
}

export function formatTime12h(time24: string): string {
  if (!time24) return '';
  const [hours, minutes] = time24.split(':');
  if (!hours || !minutes) return time24;
  const h = parseInt(hours, 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${minutes} ${ampm}`;
}

export function ukTimeHHMM(now: Date = new Date()): string {
  return now.toLocaleString('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

export function ukDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);
}

/**
 * Index of the first departure at or after `nowHHMM` (zero-padded "HH:MM", UK time)
 * on or after `today` ("YYYY-MM-DD", UK date), or `departures.length` when every bus
 * has already left (including stale departures dated before `today`). Never returns a
 * departed bus as "next".
 */
export function findNextIndex(
  departures: { best_departure_estimate: string; date?: string }[],
  nowHHMM: string,
  today: string = ukDate(),
): number {
  const idx = departures.findIndex((d) => {
    if (d.date) {
      if (d.date < today) return false;
      if (d.date > today) return true;
    }
    return d.best_departure_estimate >= nowHHMM;
  });
  return idx >= 0 ? idx : departures.length;
}

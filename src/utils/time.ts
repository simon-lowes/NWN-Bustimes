export function formatTime12h(time24: string): string {
  if (!time24) return '';
  const [hours, minutes] = time24.split(':');
  if (!hours || !minutes) return time24;
  const h = parseInt(hours, 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${minutes} ${ampm}`;
}

/**
 * Index of the first departure at or after `nowHHMM` (zero-padded "HH:MM", UK time),
 * or `departures.length` when every bus has already left. Never returns a departed
 * bus as "next".
 */
export function findNextIndex(departures: { best_departure_estimate: string }[], nowHHMM: string): number {
  const idx = departures.findIndex((d) => d.best_departure_estimate >= nowHHMM);
  return idx >= 0 ? idx : departures.length;
}

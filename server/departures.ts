import * as cheerio from 'cheerio';

export interface BusDeparture {
  line: string;
  direction: string;
  aimed_departure_time: string;
  expected_departure_time: string;
  best_departure_estimate: string;
  date: string;
}

export interface StopDepartures {
  atcocode: string;
  name: string;
  departures: {
    [line: string]: BusDeparture[];
  };
  /** First page (~12 rows, earliest first) of tomorrow's timetable, for "first bus tomorrow". */
  tomorrow?: BusDeparture[];
}

export interface Alert {
  line: string;
  stand: string;
  message: string;
  detectedAt: string;
}

export const STOP_NAMES: Record<string, string> = {
  '2900H5315': 'Hunstanton Bus Station (Stand A)',
  '2900H5314': 'Hunstanton Bus Station (Stand B)',
  '2900K13139': "King's Lynn Transport Interchange (Stand C)",
  '2900K13141': "King's Lynn Transport Interchange (Stand E)",
  '2900K13143': "King's Lynn Transport Interchange (Stand G)",
  '2900K13144': "King's Lynn Transport Interchange (Stand H)",
};

// What destinations each stand serves — critical for AI context
export const STAND_DESTINATIONS: Record<string, string> = {
  '2900H5315': 'buses to King\'s Lynn',
  '2900H5314': 'buses to Fakenham',
  '2900K13139': 'buses to West Lynn (routes 2, 3)',
  '2900K13141': 'buses to Hospital, South Wootton, North Wootton, Hunstanton (routes 33-36)',
  '2900K13143': 'buses to Fairstead Estate (routes 41, 42)',
  '2900K13144': 'buses to Gaywood, Hospital (routes 3H, 4, 5, 32, 47)',
};

const ALL_ATCO_CODES = Object.keys(STOP_NAMES);

// --- Timetable Cache (bustimes.org, 4-hour TTL) ---

interface CacheEntry {
  data: StopDepartures;
  expires: number;
  date: string; // UK date the timetable is for; refresh when the day changes
}

const timetableCache = new Map<string, CacheEntry>();
const TIMETABLE_TTL = 4 * 60 * 60 * 1000; // 4 hours

// --- Helpers ---

export function getUKTimeNow(): string {
  return new Date().toLocaleString('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * Convert an "HH:MM" or "H:MM" string to minutes since midnight.
 * Returns null when the string is not a valid time so callers can decide
 * how to treat unparseable values (never compared lexicographically).
 */
export function timeToMinutes(time: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * Normalise a scraped "H:MM"/"HH:MM" time to zero-padded "HH:MM", or null if
 * invalid. Padding at the scrape boundary keeps every consumer (frontend sort
 * and "next bus" highlight, AI summary) correct with plain string comparison.
 */
export function normalizeTime(time: string): string | null {
  const minutes = timeToMinutes(time.trim());
  if (minutes === null) return null;
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** The UK calendar date after `today` ("YYYY-MM-DD"). */
export function nextDateStr(today: string): string {
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function todayStr(): string {
  // Use UK timezone, not UTC — avoids off-by-one during BST (midnight-1am)
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).formatToParts(new Date());
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

function groupByLine(departures: BusDeparture[]): Record<string, BusDeparture[]> {
  const grouped: Record<string, BusDeparture[]> = {};
  for (const dep of departures) {
    const bucket = grouped[dep.line];
    if (bucket) {
      bucket.push(dep);
    } else {
      grouped[dep.line] = [dep];
    }
  }
  return grouped;
}

// --- Filter ---

/**
 * Remove departures whose best_departure_estimate is in the past (UK time).
 * Departures dated a future day (e.g. tomorrow) are kept regardless. Departures
 * dated a past day — e.g. yesterday's data still cached across midnight — are
 * always discarded so already-departed buses are never shown as upcoming.
 */
function filterPastDepartures(stop: StopDepartures): StopDepartures {
  const today = todayStr();
  const nowMinutes = timeToMinutes(getUKTimeNow());
  const filtered: Record<string, BusDeparture[]> = {};

  for (const [line, deps] of Object.entries(stop.departures)) {
    const kept = deps.filter((dep) => {
      // Future days (tomorrow onward) are always upcoming.
      if (dep.date > today) return true;
      // Past days (e.g. stale cache from yesterday) have all departed.
      if (dep.date < today) return false;
      // Same day: compare by minutes-since-midnight, never lexicographically,
      // since scraped times may use a single-digit hour ("9:05").
      const depMinutes = timeToMinutes(dep.best_departure_estimate);
      if (depMinutes === null || nowMinutes === null) return true;
      return depMinutes >= nowMinutes;
    });
    if (kept.length > 0) {
      filtered[line] = kept;
    }
  }

  return { ...stop, departures: filtered };
}

// --- Timetable Source: bustimes.org ---

/** Parse one bustimes.org departures page into rows (dated `date`). */
export function parseDeparturesPage(html: string, date: string): BusDeparture[] {
  const $ = cheerio.load(html);
  const departures: BusDeparture[] = [];

  $('table tbody tr').each((_i, row) => {
    const $row = $(row);
    const cells = $row.find('td');
    if (cells.length < 3) return;

    // Route labels are short (e.g. "2", "3H", "X1", "Coasthopper"). Restrict to
    // a plain character set and length at the scrape boundary, since this text
    // later goes into the AI prompt.
    const line = $(cells[0]).text().trim().replace(/[^\w .&/+-]/g, '').slice(0, 20);
    const dirCell = $(cells[1]).clone();
    dirCell.find('.vehicle').remove();
    const direction = dirCell.text().trim();
    const scheduled = normalizeTime($(cells[2]).text());

    if (!line || !scheduled) return;

    departures.push({
      line,
      direction: direction || 'Unknown',
      aimed_departure_time: scheduled,
      expected_departure_time: scheduled,
      best_departure_estimate: scheduled,
      date,
    });
  });

  return departures;
}

/**
 * The "Later" link's time, if it stays on `date`. bustimes.org shows ~12 rows per
 * page; the last page of the day links to the next date with no time, so null
 * means the day is complete.
 */
export function nextPageTime(html: string, date: string): string | null {
  const href = cheerio.load(html)('p.next a').attr('href');
  if (!href) return null;
  const params = new URLSearchParams(href.replace(/^[^?]*\?/, ''));
  const time = params.get('time');
  return params.get('date') === date && time && normalizeTime(time) ? normalizeTime(time) : null;
}

const MAX_PAGES = 15; // ~180 departures; a busy stand runs well under that
const PAGE_DELAY_MS = 300;

async function fetchPage(atcocode: string, date: string, time: string): Promise<Response> {
  const url = `https://bustimes.org/stops/${atcocode}/departures?date=${date}&time=${encodeURIComponent(time)}`;
  return fetch(url, {
    headers: {
      'User-Agent': 'NWN-Bustimes/1.0',
      Accept: 'text/html',
    },
    signal: AbortSignal.timeout(10_000),
  });
}

function dedupe(departures: BusDeparture[]): BusDeparture[] {
  // bustimes.org sometimes returns duplicate rows with different trip IDs,
  // and consecutive pages overlap by one row.
  const seen = new Set<string>();
  return departures.filter((d) => {
    const key = `${d.line}|${d.aimed_departure_time}|${d.direction}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function fetchBustimesXhr(atcocode: string): Promise<StopDepartures | null> {
  const today = todayStr();
  const departures: BusDeparture[] = [];
  // Start at midnight and follow "Later" links so the cache holds the whole day.
  // Only the first page used to be read, so "last bus today" was really the
  // ~12th upcoming bus.
  let time: string | null = '00:00';

  for (let page = 0; time && page < MAX_PAGES; page++) {
    if (page > 0) await new Promise((resolve) => setTimeout(resolve, PAGE_DELAY_MS));
    const res = await fetchPage(atcocode, today, time);

    if (!res.ok) {
      if (page === 0) return null;
      // A later page failed: a partial day would understate the last bus.
      throw new Error(`bustimes.org page ${page + 1} returned ${res.status}`);
    }

    const html = await res.text();
    departures.push(...parseDeparturesPage(html, today));
    const next = nextPageTime(html, today);
    time = next && next > time ? next : null; // guard against a link that doesn't advance
  }

  // Tomorrow's first page, so the app can say when the first bus tomorrow is once
  // today's last has gone. Optional: a failure here must not lose today's data.
  let tomorrow: BusDeparture[] = [];
  try {
    await new Promise((resolve) => setTimeout(resolve, PAGE_DELAY_MS));
    const tomorrowDate = nextDateStr(today);
    const res = await fetchPage(atcocode, tomorrowDate, '00:00');
    if (res.ok) {
      tomorrow = dedupe(parseDeparturesPage(await res.text(), tomorrowDate))
        .sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time));
    }
  } catch (err) {
    console.warn(`[timetable] Tomorrow's first page failed for ${atcocode}:`, err);
  }

  const deduped = dedupe(departures);
  if (deduped.length === 0 && tomorrow.length === 0) return null;

  const name = STOP_NAMES[atcocode] ?? 'Bus Stop';
  return { atcocode, name, departures: groupByLine(deduped), tomorrow };
}

// --- Public API ---

/**
 * Get departures for a stop. Timetable only.
 */
export async function getDepartures(
  atcocode: string,
  options?: { full?: boolean },
): Promise<StopDepartures> {
  const name = STOP_NAMES[atcocode] ?? 'Bus Stop';
  const empty: StopDepartures = { atcocode, name, departures: {} };

  const timetableEntry = timetableCache.get(atcocode);
  // Serve stale data rather than empty — expired timetable data is better than no data.
  // Cache refresh will replace it when it succeeds.
  const base: StopDepartures = timetableEntry ? timetableEntry.data : empty;

  return options?.full ? base : filterPastDepartures(base);
}

/**
 * One stop's block in the AI summary. Distinguishes "no data loaded" from "every
 * bus today has left", so the model can name the departed last bus instead of
 * telling the user to refresh.
 */
export function formatStopSummary(stopName: string, serves: string, full: BusDeparture[], upcoming: BusDeparture[], tomorrow: BusDeparture[] = []): string {
  const header = `${stopName} (${serves})`;
  const first = tomorrow[0];
  const firstTomorrow = first ? ` The first bus tomorrow is Route ${first.line} at ${first.aimed_departure_time}.` : '';
  if (full.length === 0) {
    return first
      ? `${header}: No buses are scheduled from this stop today.${firstTomorrow}`
      : `${header}: No departure data loaded for this stop.`;
  }
  if (upcoming.length === 0) {
    const last = [...full].sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time)).at(-1)!;
    return `${header}: All of today's scheduled buses have already departed. The last one was Route ${last.line} at ${last.aimed_departure_time}.${firstTomorrow}`;
  }

  const byLine = groupByLine(upcoming);
  const depStrings: string[] = [];
  for (const [line, deps] of Object.entries(byLine)) {
    const times = [...new Set(deps.map((d) => d.aimed_departure_time))].sort();
    depStrings.push(`  Route ${line}: ${times.join(', ')} (LAST TODAY: ${times[times.length - 1]})`);
  }
  return `${header}:\n${depStrings.join('\n')}`;
}

/**
 * Build a plain-text summary of current departures for all stops.
 * Used to ground the AI assistant in real timetable data.
 */
export async function getDepartureSummary(): Promise<string> {
  const lines: string[] = [];
  for (const atcocode of ALL_ATCO_CODES) {
    const full = await getDepartures(atcocode, { full: true });
    const upcoming = await getDepartures(atcocode);
    lines.push(formatStopSummary(full.name, STAND_DESTINATIONS[atcocode] ?? '', Object.values(full.departures).flat(), Object.values(upcoming.departures).flat(), full.tomorrow));
  }
  return lines.join('\n\n');
}

/**
 * Alerts are disabled. Returns empty array.
 * Live alert detection was causing more problems than it solved —
 * will be re-enabled when a reliable confirmation method is found.
 */
export function getAlerts(): Alert[] {
  return [];
}

// --- Background Jobs ---

let refreshInFlight = false;

async function refreshTimetableCache(): Promise<void> {
  // A whole-day scrape takes longer than the 60s expiry check; never overlap runs.
  if (refreshInFlight) return;
  refreshInFlight = true;
  try {
    await doRefreshTimetableCache();
  } finally {
    refreshInFlight = false;
  }
}

async function doRefreshTimetableCache(): Promise<void> {
  console.log('[timetable] Refreshing timetable cache for all stops...');
  let populated = 0;

  for (const atcocode of ALL_ATCO_CODES) {
    try {
      const result = await fetchBustimesXhr(atcocode);
      if (result) {
        timetableCache.set(atcocode, { data: result, expires: Date.now() + TIMETABLE_TTL, date: todayStr() });
        populated++;
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    } catch (err) {
      console.warn(`[timetable] Failed for ${atcocode}:`, err);
    }
  }

  console.log(`[timetable] Cache populated for ${populated}/${ALL_ATCO_CODES.length} stops`);
}

function getUKHour(): number {
  const ukTime = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', hour: 'numeric', hour12: false });
  return parseInt(ukTime, 10);
}

function getUKMinute(): number {
  const ukTime = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', minute: 'numeric' });
  return parseInt(ukTime, 10);
}

/**
 * Start background jobs: timetable refresh only.
 * Live sources (nextbuses.mobi, alert detection) are commented out —
 * they were corrupting timetable data and causing incorrect AI responses.
 * Will be re-enabled when a reliable confirmation method is found.
 */
export async function startBackgroundJobs(): Promise<void> {
  await refreshTimetableCache();

  // Refresh when any cache entry has expired, checked every 60s
  setInterval(() => {
    const now = Date.now();
    const today = todayStr();
    const anyExpired = ALL_ATCO_CODES.some((code) => {
      const entry = timetableCache.get(code);
      return !entry || entry.expires <= now || entry.date !== today;
    });
    if (anyExpired) {
      void refreshTimetableCache();
    }
  }, 60_000);

  console.log('[background] Timetable-only background jobs started');
}

// =============================================================================
// DISABLED: Live data sources and alert detection
// Kept for future re-enablement when a reliable confirmation method is found.
// =============================================================================
//
// import type needed: fetchNextBuses, mergeDepartures, checkForAlerts,
// liveCache, LIVE_TTL, cooldown helpers, timeToMinutes, timeDiffMinutes,
// timeAdd, makeDeparture, canRequestSource
//
// See git history (commit 0f263c2) for full implementation including:
// - fetchNextBuses(): nextbuses.mobi scraper
// - mergeDepartures(): live overlay onto timetable
// - checkForAlerts(): dual-source alert detection (nextbuses + bustimes expected times)
// - Live cache with 5-minute TTL
// - Request cooldown (10s between nextbuses.mobi requests)
// =============================================================================

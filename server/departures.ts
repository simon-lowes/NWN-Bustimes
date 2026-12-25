import { selectAll } from 'css-select';
import { getAttributeValue, removeElement, textContent } from 'domutils';
import type { AnyNode, Element } from 'domhandler';
import { parse } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';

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
  /**
   * UK date the timetable is for. Missing when today's timetable has not loaded, so empty
   * `departures` without a date means we don't know, not that there are no buses.
   */
  date?: string;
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

export function getUKTimeNow(now: Date = new Date()): string {
  return now.toLocaleString('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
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

export function todayStr(now: Date = new Date()): string {
  // Use UK timezone, not UTC — avoids off-by-one during BST (midnight-1am)
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

function groupByLine(departures: BusDeparture[]): Record<string, BusDeparture[]> {
  const grouped: Record<string, BusDeparture[]> = {};
  for (const dep of departures) {
    const bucket = Object.hasOwn(grouped, dep.line) ? grouped[dep.line] : undefined;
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
function filterPastDepartures(stop: StopDepartures, now: Date = new Date()): StopDepartures {
  const today = todayStr(now);
  const nowMinutes = timeToMinutes(getUKTimeNow(now));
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

/** Spec-compliant HTML parse into a tree that css-select and domutils can query. */
function parseHtml(html: string) {
  return parse(html, { treeAdapter: adapter });
}

function select(selector: string, root: AnyNode): Element[] {
  return selectAll<AnyNode, Element>(selector, root);
}

/** Parse one bustimes.org departures page into rows (dated `date`). */
export function parseDeparturesPage(html: string, date: string): BusDeparture[] {
  const departures: BusDeparture[] = [];

  for (const row of select('table tbody tr', parseHtml(html))) {
    const [lineCell, dirCell, timeCell] = select('td', row);
    if (!lineCell || !dirCell || !timeCell) continue;

    // Route labels are short (e.g. "2", "3H", "X1", "Coasthopper"). Restrict to
    // a plain character set and length at the scrape boundary, since this text
    // later goes into the AI prompt.
    const line = textContent(lineCell).trim().replace(/[^\w .&/+-]/g, '').slice(0, 20);
    select('.vehicle', dirCell).forEach(removeElement);
    const direction = textContent(dirCell).trim();
    const scheduled = normalizeTime(textContent(timeCell));

    if (!line || !scheduled) continue;

    departures.push({
      line,
      direction: direction || 'Unknown',
      aimed_departure_time: scheduled,
      expected_departure_time: scheduled,
      best_departure_estimate: scheduled,
      date,
    });
  }

  return departures;
}

/**
 * The "Later" link's time, if it stays on `date`. bustimes.org shows ~12 rows per
 * page; the last page of the day links to the next date with no time, so null
 * means the day is complete.
 */
export function nextPageTime(html: string, date: string): string | null {
  const [link] = select('p.next a', parseHtml(html));
  const href = link && getAttributeValue(link, 'href');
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

export interface ScrapeResult {
  data: StopDepartures;
  scrapedDate: string;
}

export interface FetchDeps {
  fetchPage?: (atcocode: string, date: string, time: string) => Promise<Response>;
  now?: () => Date;
  pageDelayMs?: number;
}

export async function fetchBustimesXhr(
  atcocode: string,
  deps: FetchDeps = {},
): Promise<ScrapeResult | null> {
  const getNow = deps.now ?? (() => new Date());
  const doFetchPage = deps.fetchPage ?? fetchPage;
  const pageDelayMs = deps.pageDelayMs ?? PAGE_DELAY_MS;

  // Capture UK date at scrape start — this is the exact table date requested from
  // bustimes.org and stamped onto every row, even if scraping finishes after midnight.
  const scrapedDate = todayStr(getNow());
  const departures: BusDeparture[] = [];
  // Start at midnight and follow "Later" links so the cache holds the whole day.
  // Only the first page used to be read, so "last bus today" was really the
  // ~12th upcoming bus.
  let time: string | null = '00:00';

  for (let page = 0; time && page < MAX_PAGES; page++) {
    if (page > 0 && pageDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pageDelayMs));
    }
    const res = await doFetchPage(atcocode, scrapedDate, time);

    if (!res.ok) {
      if (page === 0) return null;
      // A later page failed: a partial day would understate the last bus.
      throw new Error(`bustimes.org page ${page + 1} returned ${res.status}`);
    }

    const html = await res.text();
    departures.push(...parseDeparturesPage(html, scrapedDate));
    const next = nextPageTime(html, scrapedDate);
    time = next && next > time ? next : null; // guard against a link that doesn't advance
  }

  // Tomorrow's first page, so the app can say when the first bus tomorrow is once
  // today's last has gone. Optional: a failure here must not lose today's data.
  let tomorrow: BusDeparture[] = [];
  try {
    if (pageDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pageDelayMs));
    }
    const tomorrowDate = nextDateStr(scrapedDate);
    const res = await doFetchPage(atcocode, tomorrowDate, '00:00');
    if (res.ok) {
      tomorrow = dedupe(parseDeparturesPage(await res.text(), tomorrowDate))
        .sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time));
    }
  } catch (err) {
    console.warn(`[timetable] Tomorrow's first page failed for ${atcocode}:`, err);
  }

  const deduped = dedupe(departures);
  // A valid HTTP 200 with 0 departures (e.g. a no-service holiday) is an explicit
  // empty-day timetable, not a scrape failure — cache it rather than re-scraping.
  const name = STOP_NAMES[atcocode] ?? 'Bus Stop';
  return {
    data: { atcocode, name, departures: groupByLine(deduped), tomorrow },
    scrapedDate,
  };
}

// --- Per-Stop Failure Backoff ---

export const FAILURE_BACKOFF_MS = [
  2 * 60 * 1000,   // 1st failure: 2 minutes
  5 * 60 * 1000,   // 2nd failure: 5 minutes
  15 * 60 * 1000,  // 3rd failure: 15 minutes
  30 * 60 * 1000,  // 4th+ failure: 30 minutes (cap)
] as const;

export interface StopFailureState {
  consecutiveFailures: number;
  nextRetryAt: number;
}

const stopFailureState = new Map<string, StopFailureState>();

export function getBackoffDelayMs(consecutiveFailures: number): number {
  const idx = Math.max(0, Math.min(consecutiveFailures - 1, FAILURE_BACKOFF_MS.length - 1));
  return FAILURE_BACKOFF_MS[idx]!;
}

function isStopEligibleForRetry(atcocode: string, nowMs: number): boolean {
  const failure = stopFailureState.get(atcocode);
  return !failure || nowMs >= failure.nextRetryAt;
}

function recordStopFailure(atcocode: string, nowMs: number): StopFailureState {
  const prev = stopFailureState.get(atcocode);
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  const delayMs = getBackoffDelayMs(consecutiveFailures);
  const next: StopFailureState = { consecutiveFailures, nextRetryAt: nowMs + delayMs };
  stopFailureState.set(atcocode, next);
  return next;
}

/**
 * Return only the stops whose cache entry is missing, expired, or from another UK day
 * AND whose per-stop failure backoff window has elapsed.
 */
export function getStopsDueForRefresh(now: Date = new Date()): string[] {
  const nowMs = now.getTime();
  const today = todayStr(now);
  return ALL_ATCO_CODES.filter((code) => {
    const entry = timetableCache.get(code);
    const needsRefresh = !entry || entry.expires <= nowMs || entry.date !== today;
    return needsRefresh && isStopEligibleForRetry(code, nowMs);
  });
}

// --- Public API ---

let backgroundJobsStarted = false;

/**
 * Get departures for a stop. Timetable only. The result has no `date` when today's
 * timetable has not loaded.
 */
export async function getDepartures(
  atcocode: string,
  options?: { full?: boolean; now?: Date },
): Promise<StopDepartures> {
  const name = STOP_NAMES[atcocode] ?? 'Bus Stop';
  const empty: StopDepartures = { atcocode, name, departures: {} };
  const now = options?.now ?? new Date();
  const today = todayStr(now);

  const timetableEntry = timetableCache.get(atcocode);
  if (!timetableEntry) return empty;

  // Never serve yesterday's (or another day's) cached timetable after UK midnight
  // rollover — even when full=true. Same-day expired entries remain usable while a
  // refresh runs because a day's scheduled timetable does not change mid-day.
  if (timetableEntry.date !== today) {
    if (backgroundJobsStarted && isStopEligibleForRetry(atcocode, now.getTime())) {
      void refreshTimetableCache({ codes: [atcocode] });
    }
    return empty;
  }

  if (options?.full) {
    const departures: Record<string, BusDeparture[]> = {};
    for (const [line, deps] of Object.entries(timetableEntry.data.departures)) {
      const valid = deps.filter((dep) => dep.date >= today);
      if (valid.length > 0) {
        departures[line] = valid;
      }
    }
    const tomorrow = timetableEntry.data.tomorrow?.filter((dep) => dep.date > today);
    return {
      ...timetableEntry.data,
      date: timetableEntry.date,
      departures,
      ...(tomorrow !== undefined ? { tomorrow } : {}),
    };
  }

  return { ...filterPastDepartures(timetableEntry.data, now), date: timetableEntry.date };
}

/**
 * One stop's block in the AI summary. Distinguishes "no data loaded" from "no buses
 * today" and "every bus today has left", so the model can say so, or name the departed
 * last bus, instead of telling the user to refresh.
 * An empty list only means no buses if `loaded` says today's timetable has loaded.
 */
export function formatStopSummary(
  stopName: string,
  serves: string,
  full: BusDeparture[],
  upcoming: BusDeparture[],
  tomorrow: BusDeparture[] = [],
  today?: string,
  loaded = false,
): string {
  const header = `${stopName} (${serves})`;
  const todayFull = today ? full.filter((d) => d.date === today) : full;
  const todayUpcoming = today ? upcoming.filter((d) => d.date >= today) : upcoming;
  const validTomorrow = today ? tomorrow.filter((d) => d.date > today) : tomorrow;

  // If stale departures from a prior day were supplied (e.g. just after midnight
  // before today's timetable is cached), do not report that all of today's buses
  // have already departed or label today's buses as "tomorrow".
  if (today && full.length > 0 && todayFull.length === 0) {
    return `${header}: No departure data loaded for this stop.`;
  }

  const first = validTomorrow[0];
  const firstTomorrow = first ? ` The first bus tomorrow is Route ${first.line} at ${first.aimed_departure_time}.` : '';
  if (todayFull.length === 0) {
    if (first) return `${header}: No buses are scheduled from this stop today.${firstTomorrow}`;
    // `tomorrow` is also empty when that page failed to load, so say nothing certain about it.
    return loaded
      ? `${header}: No buses are scheduled from this stop today. Tomorrow's buses are not known.`
      : `${header}: No departure data loaded for this stop.`;
  }
  if (todayUpcoming.length === 0) {
    const last = [...todayFull].sort((a, b) => a.aimed_departure_time.localeCompare(b.aimed_departure_time)).at(-1)!;
    return `${header}: All of today's scheduled buses have already departed. The last one was Route ${last.line} at ${last.aimed_departure_time}.${firstTomorrow}`;
  }

  const byLine = groupByLine(todayUpcoming);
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
export async function getDepartureSummary(now: Date = new Date()): Promise<string> {
  const today = todayStr(now);
  const lines: string[] = [];
  for (const atcocode of ALL_ATCO_CODES) {
    const full = await getDepartures(atcocode, { full: true, now });
    const upcoming = await getDepartures(atcocode, { now });
    lines.push(
      formatStopSummary(
        full.name,
        STAND_DESTINATIONS[atcocode] ?? '',
        Object.values(full.departures).flat(),
        Object.values(upcoming.departures).flat(),
        full.tomorrow,
        today,
        full.date !== undefined,
      ),
    );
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

export interface RefreshOptions {
  codes?: string[];
  fetchStop?: (atcocode: string) => Promise<ScrapeResult | null>;
  now?: () => Date;
  interStopDelayMs?: number;
}

let refreshInFlight = false;

export async function refreshTimetableCache(options: RefreshOptions = {}): Promise<number> {
  const codes = options.codes ?? ALL_ATCO_CODES;
  if (codes.length === 0) return 0;
  // A whole-day scrape takes longer than the 60s expiry check; never overlap runs.
  if (refreshInFlight) return 0;
  refreshInFlight = true;
  try {
    return await doRefreshTimetableCache(codes, options);
  } finally {
    refreshInFlight = false;
  }
}

async function doRefreshTimetableCache(codes: string[], options: RefreshOptions): Promise<number> {
  const getNow = options.now ?? (() => new Date());
  const fetchStop = options.fetchStop ?? ((code: string) => fetchBustimesXhr(code, { now: getNow }));
  const interStopDelayMs = options.interStopDelayMs ?? 2_000;

  console.log(`[timetable] Refreshing timetable cache for ${codes.length}/${ALL_ATCO_CODES.length} stops...`);
  let populated = 0;

  for (let i = 0; i < codes.length; i++) {
    const atcocode = codes[i]!;
    try {
      const result = await fetchStop(atcocode);
      const nowMs = getNow().getTime();
      if (result) {
        timetableCache.set(atcocode, {
          data: result.data,
          expires: nowMs + TIMETABLE_TTL,
          date: result.scrapedDate,
        });
        stopFailureState.delete(atcocode);
        populated++;
      } else {
        const state = recordStopFailure(atcocode, nowMs);
        const waitMin = Math.round((state.nextRetryAt - nowMs) / 60_000);
        console.warn(`[timetable] Empty/error response for ${atcocode} (failure #${state.consecutiveFailures}; next retry in ${waitMin}m)`);
      }
    } catch (err) {
      const nowMs = getNow().getTime();
      const state = recordStopFailure(atcocode, nowMs);
      const waitMin = Math.round((state.nextRetryAt - nowMs) / 60_000);
      console.warn(`[timetable] Failed for ${atcocode} (failure #${state.consecutiveFailures}; next retry in ${waitMin}m):`, err);
    }

    if (i < codes.length - 1 && interStopDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, interStopDelayMs));
    }
  }

  console.log(`[timetable] Cache populated for ${populated}/${codes.length} requested stops`);
  return populated;
}

/**
 * Start background jobs: timetable refresh only.
 * Live sources (nextbuses.mobi, alert detection) are commented out —
 * they were corrupting timetable data and causing incorrect AI responses.
 * Will be re-enabled when a reliable confirmation method is found.
 */
export async function startBackgroundJobs(): Promise<void> {
  backgroundJobsStarted = true;
  await refreshTimetableCache();

  // Refresh only stops that are missing, expired, or from a prior UK day (with per-stop backoff)
  setInterval(() => {
    const dueCodes = getStopsDueForRefresh();
    if (dueCodes.length > 0) {
      void refreshTimetableCache({ codes: dueCodes });
    }
  }, 60_000);

  console.log('[background] Timetable-only background jobs started');
}

/** Test-only helpers for inspecting and resetting module cache/backoff state. */
export const _testUtils = {
  reset(): void {
    timetableCache.clear();
    stopFailureState.clear();
    refreshInFlight = false;
    backgroundJobsStarted = false;
  },
  setCacheEntry(atcocode: string, entry: CacheEntry): void {
    timetableCache.set(atcocode, entry);
  },
  getCacheEntry(atcocode: string): CacheEntry | undefined {
    return timetableCache.get(atcocode);
  },
  getFailureState(atcocode: string): StopFailureState | undefined {
    return stopFailureState.get(atcocode);
  },
};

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

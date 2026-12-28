// Jev (TypeSafe AI) fast path for "next/last bus" questions.
// Jev judges (which stand, which intent); code decides and answers from the timetable.
// OFF unless TYPESAFE_API_KEY is set. Any failure or low confidence returns null,
// and the caller falls back to Gemini (today's behaviour).
import { getDepartures, getUKTimeNow, timeToMinutes, todayStr, STOP_NAMES, type BusDeparture } from './departures.js';
import { describeRoutes, goesTo, lynnStandsFor, ROUTES } from './routes.js';
import type { AiResponse } from './aiService.js';

export const JEV_THRESHOLDS = { stand: 0.85, intent: 0.85, destination: 0.85 };
/** Every place that some route goes to. */
const PLACES = [...new Set(Object.values(ROUTES).flatMap((routes) => Object.values(routes).flatMap((route) => route.goesTo)))];
const JEV_URL = 'https://api.typesafe.ai/v1/systemone';

type Choice = { choice: string; probabilities?: Record<string, number> };

export function buildJevRequest(question: string) {
  const stands = Object.keys(STOP_NAMES).map((code) => `${code}: ${STOP_NAMES[code]} - ${describeRoutes(code)}`);
  return {
    model: process.env.JEV_MODEL || 'jev-latest',
    state: { question, stands },
    questions: {
      stand: {
        type: 'choice',
        instructions: 'Which stand in `stands` does the passenger in `question` need to catch their bus from? Answer the stand code, or "unsure" if the question does not pin down one stand.',
        criteria: [...Object.keys(STOP_NAMES), 'unsure'],
      },
      intent: {
        type: 'choice',
        instructions: 'Is `question` asking only for the next bus, only for the last bus today, or something else?',
        criteria: ['next', 'last', 'other'],
      },
      destination: {
        type: 'choice',
        instructions: 'Which place does the passenger in `question` want to go to? "Hospital" is the Queen Elizabeth Hospital and "Fairstead" is the Fairstead Estate. Answer "unsure" if the question does not name one of these places.',
        criteria: [...PLACES, 'unsure'],
      },
    },
  };
}

function confident(c: Choice | undefined, min: number): string | null {
  if (!c || typeof c.choice !== 'string') return null;
  const p = c.probabilities?.[c.choice];
  return typeof p === 'number' && p >= min ? c.choice : null;
}

// Timetable times are bare "HH:MM" strings (UK local), so compare minutes since
// midnight; `new Date("14:35")` is Invalid Date and silently matched nothing.
export function pickDeparture(deps: BusDeparture[], intent: 'next' | 'last', today: string, nowMinutes: number): BusDeparture | null {
  const future = deps
    .map((d) => ({ d, m: timeToMinutes(d.best_departure_estimate || d.aimed_departure_time) }))
    .filter((x): x is { d: BusDeparture; m: number } => x.m !== null && x.d.date === today && x.m >= nowMinutes)
    .sort((a, b) => a.m - b.m);
  const pick = intent === 'next' ? future[0] : future[future.length - 1];
  return pick?.d ?? null;
}

/** "14:35" -> "2:35 PM", matching the UI and the AI's 12-hour rule. */
export function to12h(hhmm: string): string {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** The stand's buses that go to the place, or none if it can also be reached from another stand. */
export function departuresTo(stand: string, place: string, deps: BusDeparture[]): BusDeparture[] {
  const isLynn = stand.startsWith('2900K');
  if (isLynn && lynnStandsFor(place).some((other) => other !== stand)) return [];
  return deps.filter((dep) => goesTo(stand, dep.line, place));
}

/**
 * Names the place from the route table, never the scraped direction text: at
 * King's Lynn stands loop routes read "King's Lynn" (e.g. the 42 to Fairstead).
 */
export function formatFastPathAnswer(stand: string, intent: 'next' | 'last', place: string, dep: BusDeparture): string {
  const label = intent === 'next' ? 'The next scheduled bus' : 'The last scheduled bus today';
  return `${label} to ${place} from ${STOP_NAMES[stand]} is Bus ${dep.line} at ${to12h(dep.best_departure_estimate || dep.aimed_departure_time)}.`;
}

export async function tryJevFastPath(question: string): Promise<AiResponse | null> {
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) return null;
  try {
    const res = await fetch(JEV_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(buildJevRequest(question)),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { answers?: Record<string, Choice> } & Record<string, Choice>;
    const answers = body.answers ?? body;
    const stand = confident(answers.stand, JEV_THRESHOLDS.stand);
    const intent = confident(answers.intent, JEV_THRESHOLDS.intent);
    if (!stand || stand === 'unsure' || !(stand in STOP_NAMES)) return null;
    if (intent !== 'next' && intent !== 'last') return null;
    const place = confident(answers.destination, JEV_THRESHOLDS.destination);
    if (!place || place === 'unsure') return null;
    const data = await getDepartures(stand);
    const all = departuresTo(stand, place, Object.values(data.departures).flat());
    const nowMinutes = timeToMinutes(getUKTimeNow());
    if (nowMinutes === null) return null;
    const dep = pickDeparture(all, intent, todayStr(), nowMinutes);
    if (!dep) return null; // empty may mean data failed to load: let Gemini handle the wording
    return { text: formatFastPathAnswer(stand, intent, place, dep), links: [] };
  } catch {
    return null;
  }
}

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Security

- **Nobody can get around the per-visitor limits by skipping Cloudflare.** Someone who went straight to the server could claim to be a different visitor every time, or use up a real visitor's daily questions. Cloudflare now adds a secret key to every visit, and the server believes the visitor's address only when that key is right. All other visits share one set of limits. The `TRUST_PROXY_HOPS` setting is no longer used, so it is gone.
- **Rate limits now count each visitor separately.** On the live site every visitor reached Express with the same address, so every "per IP" limit was one counter for the whole site: one visitor could block the AI assistant, or the whole site, for everyone else. Visitors are now told apart by Cloudflare's `CF-Connecting-IP` header.
- **Daily AI limits start again at midnight UK time.** They used to run for 24 hours from the first question, so someone told to "try again tomorrow" could still be refused the next morning.
- **Per-visitor daily AI limit.** Each visitor (by IP) can ask 50 questions a day, set with `AI_VISITOR_DAILY_LIMIT`, so one visitor cannot use up the shared daily quota. Disconnecting before the answer no longer refunds the quota, and the page now shows the limit message instead of "something went wrong".
- **qs 6.16.0 → 6.17.1** (npm audit, 2026-11-02). Clears the moderate qs advisory. It comes in through Express and body-parser, and the existing `"qs": "^6.16.0"` override already allowed it, so only the lockfile changes.
- **Untrusted text no longer goes into the Gemini system prompt** (CodeQL "System prompt injection"). The scraped timetable summary, fetched UK time and client location now travel in a delimited `<context_data>` turn that the static system instruction tells the model to treat as data only. Control characters are stripped and the block is capped at 8 KB. Scraped route labels are restricted to a plain character set at the scrape boundary.
- **Rate limiting on all routes** (CodeQL "Missing rate limiting"). A general 300 requests/minute/IP limiter now covers the timetable API, the bustimes.org proxy, static files and the SPA fallback. The AI endpoint keeps its stricter 10/minute limit on top.

### Fixed

- **King's Lynn destinations listed buses that don't go there.** The page treated every bus from a stand as going to every place that the stand was listed for. It gave the 2 and 3 for West Lynn, the 33 to 36 for North Wootton, and the 34 for South Wootton, although none of them go there. It also left out buses that do go, so Gaywood could show "no more buses today" hours too early. The page and the AI assistant now use one table of where each route goes, checked against the stops of every trip. `npm run check-routes` checks it again.
- **"West Lynn" is now "North Lynn".** No bus from the stands this app reads goes to West Lynn.
- **"There are no buses from here today." when the timetable had not loaded.** This showed after midnight on a page left open, when one stand's request failed, and when bustimes.org was down as the server started. `/api/departures/:atcocode` now answers 503 until that stand's timetable for today has loaded, and the card says the bus times could not be loaded. If only some of a card's stands loaded, it shows the buses it has and says that some may be missing. The page tries again every 30 seconds until it has every stand, without clearing the cards.
- **Yesterday's buses stayed up after midnight** if the phone's clock was slightly ahead of the server's. Each timetable now says which day it is for, and the page asks again until it has today's.
- **The AI assistant said "please try refreshing" when there were simply no buses.** On a day with no buses and none known for tomorrow, such as Christmas Day, it was told that the times had not loaded. It is now told that no buses are scheduled today, and to suggest refreshing to someone who doubts an answer only if that stop's times did not load. Otherwise it repeats its answer. Whenever it isn't given the first bus tomorrow, it is told that it doesn't have tomorrow's times, so that it doesn't claim that no buses run tomorrow.
- **A long AI chat stopped working** after roughly 25 to 43 questions. The page sent the whole conversation with every question until it passed the server's 16 KB limit. It now sends only the recent turns the server uses.
- **Network errors displayed as "no buses" instead of error message** — `.catch(() => null)` on departure fetches silently swallowed network failures, showing "No buses running right now" on bad wifi instead of an error. Now tracks fetch successes and shows connection error when all fetches fail.
- **Gemini claiming "live data" / "real-time data"** — system prompt said "VERIFIED LIVE DEPARTURE DATA" which Gemini parroted. Reworded to "SCHEDULED TIMETABLE DATA".
- **Non-deterministic AI answers** — no temperature was set (defaulted to 1.0). Set to 0.2 for consistent factual responses.
- **"No more buses today" at 5pm** — cache TTL expiry returned empty data instead of stale. Now serves expired cache entries until a successful refresh replaces them.
- **Gemini confused by user corrections** — "ground truth, must never be contradicted" instruction conflicted with user saying "that's wrong". New prompt acknowledges data may not have loaded and suggests refreshing.
- **Google Search injecting contradictory transit data** — disabled Google Search tool (kept Maps for walking directions only).

### Added

- The bus cards say which stand to wait at.
- Timeouts across the full request chain: Gemini API 30s, AI client fetch 45s, departures client fetch 15s, bustimes.org proxy 10s
- `Cache-Control: no-store` on all `/api/*` responses to prevent Cloudflare caching error responses
- Cache refresh now triggers on expiry detection (checked every 60s) instead of fixed hours (6/10/14/18)
- System prompt rules: never say "no more buses" without citing the last departed bus; handle empty data as "may not have loaded"

### Removed

- Google Search tool from Gemini config (was a source of hallucinated "live" transit data)

## [0.1.0] - 2026-03-04

### Added

- Initial release of Last Bus Connector
- React 19 + Vite + Tailwind v4 frontend with brutalist transit board design
- Hunstanton and King's Lynn departure cards with next/last bus display
- Destination selector dropdown (Fairstead, QE Hospital, Gaywood, South Wootton, North Wootton, West Lynn)
- AI transit assistant powered by Google Gemini 2.5 Flash (server-side)
- Express backend with bustimes.org CORS proxy and AI endpoint
- Dockerfile for production deployment
- Error boundary component

### Fixed

- AI response text invisible on mobile due to colour inheritance (2026-03-04)

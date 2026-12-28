# NWN-Bustimes (Last Bus Connector)

Timetable-based bus departures and AI transit assistant for North West Norfolk.
Built for an elderly relative (83) — clarity and correctness are paramount.

## Repo
- GitHub: `simon-lowes/NWN-Bustimes`
- Branch: `main` (single branch)

## Stack
- **Frontend:** React 19 + Vite + Tailwind v4
- **Backend:** Express server (`server.ts`) — serves timetable data + proxies AI requests
- **AI:** Google Gemini 2.5 Flash via `@google/genai` SDK (server-side only)
- **Runtime:** Node 22 with `--import=tsx` for TypeScript execution
- **Build:** Vite for frontend, Dockerfile for production (multi-stage)

## Architecture
- `server.ts` — Express entry point: `POST /api/ai/ask`, `GET /api/departures/:atcocode`, `GET /api/alerts`, static file serving. Server blocks startup until timetable cache is populated.
  - `/api/departures/:atcocode` answers 503 until that stand's timetable for today has loaded. A 200 always carries the `date` it is for, so an empty list from `?full=true` really means no buses today.
- `server/departures.ts` — **Timetable-only** data layer:
  - Scrapes bustimes.org HTML for timetable data (parse5 + css-select + domutils; cheerio was dropped because it pins vulnerable versions of these). The departures page is paginated (~12 rows): the scraper starts at `time=00:00` and follows "Later" links while they stay on today's date, so the cache holds the whole day. Times are padded to `HH:MM` at scrape time.
  - 4-hour TTL cache, also refreshed when the UK date changes; serves stale data on expiry until refresh succeeds. Background refresh triggers on expiry detection (checked every 60s) + startup.
  - `getDepartureSummary()` builds plain-text summary injected into every AI prompt. "No departure data loaded" means not loaded; "No buses are scheduled from this stop today" means loaded and empty. An empty `tomorrow` can also mean that page failed to load, so it reads "Tomorrow's buses are not known", never that there are none.
  - Alerts disabled (returns `[]`) — will re-enable when reliable confirmation method found
  - **All live data code (nextbuses.mobi, live cache, alert detection, cooldowns) removed.** See git commit `0f263c2` for full implementation.
- `server/routes.ts` — Where each route goes from each stand. The page, the AI summary and the Jev fast path all use it, because scraped direction text is misleading. A route that isn't in the table, or that only sometimes goes to a place, is never offered for that place. After changing it, and when routes change, run `npm run check-routes` (a few minutes): it compares the table with the stops of every trip on bustimes.org.
- `server/aiService.ts` — Gemini integration:
  - `getUkTime()` fetches authoritative UK time from worldtimeapi.org (3s timeout, fallback to server clock)
  - `askBusQuestion()` injects departure summary + verified UK time into every prompt
  - System instruction: data is "scheduled timetable data" (never "live"); "No departure data loaded" means "may not have loaded" not "no buses"; "No buses are scheduled from this stop today" means there are none, so it must not suggest refreshing. If the user doubts an answer, it may suggest refreshing only when that stop's times did not load. The rules quote the summary's wording, so change both together (`server/aiService.test.ts` checks this); never say "no more buses" without citing last departed bus
  - Temperature 0.2 for consistent factual responses; 30s Gemini API timeout
  - Google Maps tool enabled (walking directions); Google Search disabled (was source of hallucinations)
- `src/services/transportApi.ts` — Thin fetch wrapper for departures + alerts (15s timeout on departures)
- `src/hooks/useBusDepartures.ts` — On-demand fetch (no server polling): fetches on mount/destination change/manual refresh, and when the tab becomes visible with data over 30 min old or from a previous day. The "next bus" index is derived from a local clock that ticks every 30s, so an open page never points at a departed bus. A fetch counts as done only when every stand loaded. Until then each tick quietly asks again for the missing stands (no spinner, and cards with nothing new are left alone). A timetable dated before the page's UK date counts as missing, because phone and server clocks differ by a few seconds at midnight.
- `src/components/BusCard.tsx` — Says "no buses today", "last bus today" or "n of m buses today" only when `allLoaded` is true. Otherwise it says the times could not be loaded or, if some of its stands loaded, shows the buses it knows about and says that some may be missing.
- `src/services/aiService.ts` — Sends only the chat turns the server uses: 500 characters or fewer (`server.ts`), last 20 counting the question (`server/aiService.ts`). Keep the three in step. The server refuses request bodies over 16 KB.
- `src/hooks/useAiAssistant.ts` — AI chat with AbortController + `clearResponse()` for full state reset
- `src/components/ErrorBoundary.tsx` — React error boundary

## ATCO Codes (verified)
- Hunstanton Stand A (departures to KL): `2900H5315`
- Hunstanton Stand B (departures to Fakenham): `2900H5314`
- Hunstanton Bay 1 (arrivals only, NOT for departures): `2900H5316`
- King's Lynn Stand C (routes 2, 3): `2900K13139`
- King's Lynn Stand E (routes 33-36, 44): `2900K13141`
- King's Lynn Stand G (routes 41, 42): `2900K13143`
- King's Lynn Stand H (routes 3H, 4, 5, 32, 47): `2900K13144`

## Deployment
- **Live:** `https://bustimes.simonlowes.cloud`
- **Hosted via:** Dokploy on Hostinger VPS (`<VPS_IP>`)
- **Build type:** Dockerfile (not Nixpacks)
- **Docker service name:** `<DOCKER_SERVICE_NAME>`
- **Container port:** 3001
- **Auto-deploy:** Dokploy redeploys on every push to `main` (verified 26 Sept 2026: a merge went live with no manual step). Manual fallback if a deploy does not appear in the Dokploy Deployments tab:
  ```
  ssh <SSH_USER>@<VPS_IP> "cd /tmp && git clone https://github.com/simon-lowes/NWN-Bustimes.git && cd NWN-Bustimes && sudo docker build -t <DOCKER_SERVICE_NAME>:latest . 2>&1 | tail -5 && sudo docker service update --force --image <DOCKER_SERVICE_NAME>:latest <DOCKER_SERVICE_NAME> 2>&1 | tail -3 && cd /tmp && rm -rf NWN-Bustimes"
  ```
- **Env vars (set via docker service update, not Dokploy UI):**
  - `GEMINI_API_KEY` — Google Gemini API key (restricted to Generative Language API)
  - `PORT=3001`
  - `AI_VISITOR_DAILY_LIMIT=50` (optional, default `50` valid AI requests per visitor per day; people on the same connection share it). Both daily limits start again at midnight UK time.
  - `AI_GLOBAL_DAILY_LIMIT=500` (optional, default `500` requests per day for all visitors together)
- **Edge key:** a Cloudflare rule ("Bus site: secret key…", in Rules > Overview for `simonlowes.cloud`) adds a secret `X-Edge-Key` header to every https visit to this site. `server.ts` has only the key's SHA-256 (`EDGE_KEY_SHA256`), and trusts Cloudflare's `CF-Connecting-IP` only when the key is right. Visits without the key still work, but all share one set of rate limits. If the rule is deleted or its key changes, that means everyone.
  - To change the key, make a new one with `openssl rand -hex 32` (a short key could be worked out from its SHA-256). Put it in the rule, put its SHA-256 (`printf %s "<key>" | sha256sum`) in `server.ts`, and deploy. Everyone shares one set of limits until the deploy is live. Then run the check under 24 December 2026 below, because a wrong SHA-256 gives no error. Never commit the key itself: this repo is public.
- **DNS:** Cloudflare A record → `<VPS_IP>`, orange cloud proxied
- **SSL:** Traefik handles origin cert, Cloudflare handles edge
- **Docker Swarm:** If a host reboot ever leaves `sudo docker service ls` showing `0/1` everywhere, check Swarm lock/service status in private ops notes.

## Key Decisions
- **Timetable-only** — live data sources (nextbuses.mobi) were corrupting timetable data and causing incorrect AI responses. Removed entirely until a reliable confirmation method is found.
- API key is server-side only — never in client bundle
- TypeScript strict mode + `noUncheckedIndexedAccess` enabled
- Route selection filters departures (`server/routes.ts`), not stand selection or direction keyword matching. One stand has buses to different places, and scraped directions show terminus names, not neighborhoods
- `todayStr()` uses UK timezone (Intl.DateTimeFormat), NOT UTC — avoids off-by-one during BST
- Departure summary omits scraped direction text — AI was misinterpreting "to King's Lynn" on buses departing King's Lynn
- `.env` file is local-only, gitignored. Docker gets env vars via service update.

## Known Issues
- Gemini responses can be slow (30s timeout set; Cloudflare 100s proxy timeout as outer bound)
- Dokploy UI wouldn't accept environment variables — had to inject via `sudo docker service update --env-add`
- bustimes.org sometimes returns duplicate rows — deduplication applied at scrape time
- Server blocks startup for 12-20s while populating timetable cache — container restarts cause brief 502s

## Critical Lessons
### 8 March 2026
- AI had zero access to app's own departure data — injecting `getDepartureSummary()` into every prompt was the fix
- `toLocaleString('en-GB')` without `weekday: 'long'` caused Gemini to guess the day wrong
- Server clock can drift — worldtimeapi.org provides authoritative UK time
- bustimes.org direction text is unreliable (e.g., "to King's Lynn" for buses leaving King's Lynn) — use the route table in `server/routes.ts` instead
- `slice(0, 4)` on departure summary hid the last bus — never truncate departure data
- Startup race: server must await timetable cache population before accepting requests

### 20 March 2026
- `.catch(() => null)` on fetch calls is a silent failure antipattern — network errors were displayed as "no buses" instead of error messages
- System prompt wording matters: "VERIFIED LIVE DEPARTURE DATA" caused Gemini to claim it had live/real-time data. Use "SCHEDULED TIMETABLE DATA".
- Default Gemini temperature (1.0) caused non-deterministic answers for factual queries — set to 0.2
- Cache TTL expiry must serve stale data, not empty — expired timetable data is better than no data
- Google Search tool allowed Gemini to pull in contradictory external transit info — disabled
- Every fetch in the chain needs a timeout: Gemini API, client AI fetch, client departures fetch, proxy upstream
- API responses need `Cache-Control: no-store` or Cloudflare may cache error responses
- Fixed-hour refresh schedule (6/10/14/18) had gaps — expiry-based refresh is more robust

### 6 December 2026
- bustimes.org departures are paginated. Reading only the first page made "last bus today" (card and AI summary) the ~12th upcoming bus, e.g. 12:35 instead of 20:35.
- After the last bus, the card used to label the departed last bus "Your next bus". `findNextIndex` now returns `length` when all have gone.
- Jev fast path parsed `HH:MM` with `new Date()` (Invalid Date) and never answered; compare minutes instead.

### 24 December 2026
- On the live site `req.ip` was the same for every visitor (two separate networks counted down one `ratelimit-remaining`), most likely because Traefik replaces Cloudflare's `X-Forwarded-For` with an internal address. All the "per IP" limits were really one counter for the whole site, so one person could lock everyone out. Rate limits now tell visitors apart by Cloudflare's `CF-Connecting-IP` (`visitorKey()` in `server.ts`); use it for any new limiter.
- Anyone who skips Cloudflare can put any address in that header, so since 27 December 2026 it only counts with the right edge key (see Deployment). Keep Cloudflare's "Remove visitor IP headers" setting off, or everyone shares one counter again.
- To check this on the live site, run `curl -sI https://bustimes.simonlowes.cloud/api/alerts | grep -i ratelimit-remaining` on home Wi-Fi. If it says less than 299, wait a minute and run it again. Once it says 299, run it on mobile data within a minute, without opening the site on the phone first. It must say 299 again; 298 or less means the two share one counter, so check the edge key.

### 25 December 2026
- An empty list must never stand for "not loaded". The server, API, hook and card all used one for both, so a failed load read as "There are no buses from here today." The AI summary had it the other way round: on Christmas Day every stand had loaded with no buses, but the assistant was told that nothing had loaded.
- One success is not "loaded". The hook recorded a fetch as done when any stand worked, so the missing stands were never asked for again.
- Gemini follows a rule and ignores an exception added to it. "Suggest refreshing if the user doubts you, except when there are no buses" still suggested refreshing on the live site. Write one rule with the condition first ("Only if ...").
- Tests of the prompt text can't show how Gemini answers. Before merging a prompt change, ask the real model, with follow-ups such as "Are you sure?". Use the real date: with a pretend one, Gemini sometimes said there were no buses although it was sent some.

### 28 December 2026
- Every bus from a stand used to count as going to every place on the stand's label, and nobody had checked the labels. The page sent people to West Lynn on the 2 and 3 (which go to North Lynn and the Woottons), to North Wootton from Stand E (no bus there goes), and to South Wootton on the 34. The assistant said the same. Check where a bus goes from its list of stops (`https://bustimes.org/api/trips/<id>/`), never from its stand or direction.
- West Lynn's buses (54, 54A, 505) don't use the stands this app reads, so it is no longer offered.
- `server/routes.ts` also runs in the browser: avoid new array methods such as `toReversed`, which would break the page on older phones.

## CI and Dependabot
- `smoke-test.yml` runs lint (tsc), build and unit tests (`npm test`, `node:test` files in `server/*.test.ts` and `src/*/*.test.tsx`) on every PR. The hook tests run the real hook in React with a few stubbed browser globals, so there is no jsdom.
- `dependabot-auto-merge.yml` approves and enables auto-merge for non-major Dependabot bumps. `gh pr merge --auto` needs branch protection on `main` with `smoke` as a required check; without it the step fails with "Protected branch rules not configured" and nothing merges.
- A Claude-based `claude-review` job used to run in that workflow. It was removed in September 2026 after failing on every PR since July (expired `CLAUDE_CODE_OAUTH_TOKEN`, plus upstream bugs) with nothing depending on it. The `CLAUDE_CODE_OAUTH_TOKEN` secret can be deleted. To bring it back, see https://code.claude.com/docs/en/github-actions.

import express from 'express';
import { isIP } from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import helmet from 'helmet';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { askBusQuestion } from './server/aiService.js';
import { tryJevFastPath } from './server/jevFastPath.js';
import { getDepartures, getAlerts, startBackgroundJobs, todayStr } from './server/departures.js';

const PORT = parseInt(process.env.PORT || '3001', 10);
const DEFAULT_TRUST_PROXY_HOPS = 2;
const MAX_TRUST_PROXY_HOPS = 10;
const DEFAULT_AI_GLOBAL_DAILY_LIMIT = 500;
const DEFAULT_AI_VISITOR_DAILY_LIMIT = 50;

export type AiHistoryEntry = { role: 'user' | 'model'; text: string };
export type AiLocation = { lat: number; lng: number };
type AiRequestBody = { question: string; history?: AiHistoryEntry[]; location?: AiLocation };

export interface CreateAppOptions {
  trustProxyHops?: number;
  aiPerIpLimit?: number;
  aiVisitorDailyLimit?: number;
  aiGlobalDailyLimit?: number;
  askAi?: (
    question: string,
    history?: AiHistoryEntry[],
    location?: AiLocation
  ) => Promise<unknown>;
  distPath?: string;
}

/**
 * Parse TRUST_PROXY_HOPS safely (non-negative integer up to MAX_TRUST_PROXY_HOPS).
 * Defaults to 2 to match the Cloudflare -> Traefik -> Express production topology.
 */
export function parseTrustProxyHops(
  raw: string | undefined,
  fallback = DEFAULT_TRUST_PROXY_HOPS
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    console.warn(`Invalid TRUST_PROXY_HOPS="${raw}", falling back to ${fallback}`);
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TRUST_PROXY_HOPS) {
    console.warn(`Out-of-range TRUST_PROXY_HOPS="${raw}", falling back to ${fallback}`);
    return fallback;
  }
  return parsed;
}

/**
 * Parse a positive integer environment variable safely, falling back on invalid values.
 */
export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  envName: string
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    console.warn(`Invalid ${envName}="${raw}", falling back to ${fallback}`);
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    console.warn(`Out-of-range ${envName}="${raw}", falling back to ${fallback}`);
    return fallback;
  }
  return parsed;
}

/**
 * Tells visitors apart for the per-visitor rate limits. req.ip can't: on the live site it
 * was the same for everyone, most likely because Traefik replaces Cloudflare's
 * X-Forwarded-For with one internal address.
 * CF-Connecting-IP is set by Cloudflare itself, so visitors coming through it can't fake it.
 * IPv6 addresses are grouped by network, because one home has many.
 */
function visitorKey(req: express.Request): string {
  const cloudflareIp = req.get('CF-Connecting-IP') ?? '';
  return ipKeyGenerator(isIP(cloudflareIp) ? cloudflareIp : (req.ip ?? ''));
}

async function defaultAskAi(
  question: string,
  history?: AiHistoryEntry[],
  location?: AiLocation
): Promise<unknown> {
  return (
    (!history?.length && (await tryJevFastPath(question))) ||
    (await askBusQuestion(question, history, location))
  );
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  const app = express();

  // Trust reverse proxies (Cloudflare -> Traefik = 2 hops by default) when working out
  // req.ip. Rate limiting only falls back to req.ip; see visitorKey().
  const trustProxyHops =
    options.trustProxyHops ?? parseTrustProxyHops(process.env.TRUST_PROXY_HOPS);
  app.set('trust proxy', trustProxyHops);

  const aiPerIpLimit = options.aiPerIpLimit ?? 10;
  const aiVisitorDailyLimit =
    options.aiVisitorDailyLimit ??
    parsePositiveInt(
      process.env.AI_VISITOR_DAILY_LIMIT,
      DEFAULT_AI_VISITOR_DAILY_LIMIT,
      'AI_VISITOR_DAILY_LIMIT'
    );
  const aiGlobalDailyLimit =
    options.aiGlobalDailyLimit ??
    parsePositiveInt(
      process.env.AI_GLOBAL_DAILY_LIMIT,
      DEFAULT_AI_GLOBAL_DAILY_LIMIT,
      'AI_GLOBAL_DAILY_LIMIT'
    );
  const askAi = options.askAi ?? defaultAskAi;

  // Limit non-API SPA fallback hits that trigger filesystem access
  const spaFallbackLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 300, // cap repeated wildcard page fetches per client
    keyGenerator: visitorKey,
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Security headers via helmet
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],  // Tailwind/inline styles + Google Fonts
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
  }));

  // Per-IP rate limit for the AI endpoint — Gemini calls are expensive and slow
  const aiLimiter = rateLimit({
    windowMs: 60 * 1000,   // 1 minute
    max: aiPerIpLimit,     // 10 requests per minute per IP
    keyGenerator: visitorKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please wait a moment and try again.' },
  });

  // Per-visitor daily cap, so one visitor cannot use up the shared daily quota.
  // Both daily limiters have the UK date in their key, so they start again at midnight
  // and "try again tomorrow" is true. They deliberately don't use skipFailedRequests:
  // it refunds a request when the client disconnects early, although Gemini was still called.
  const aiVisitorDailyLimiter = rateLimit({
    windowMs: 24 * 60 * 60 * 1000, // 24 hours
    max: aiVisitorDailyLimit,
    keyGenerator: (req) => `${todayStr()} ${visitorKey(req)}`,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error:
        "You have reached today's limit for questions. Please try again tomorrow. You can still see the bus times on this page.",
    },
  });

  // Global daily cap across all clients to bound worst-case Gemini API spend.
  // Runs last so requests blocked by a per-visitor limit don't use the shared quota.
  const aiGlobalLimiter = rateLimit({
    windowMs: 24 * 60 * 60 * 1000, // 24 hours
    max: aiGlobalDailyLimit,
    keyGenerator: () => todayStr(),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Daily AI assistant limit reached. Please try again tomorrow.' },
  });

  // General limiter for everything else: timetable API, static files and the
  // SPA fallback (which reads from disk). A page load is roughly 20 requests,
  // so 300/min per IP is generous for real users while stopping a single client
  // from hammering the API or the file-system route.
  const generalLimiter = rateLimit({
    windowMs: 60 * 1000,   // 1 minute
    max: 300,              // 300 requests per minute per IP
    keyGenerator: visitorKey,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please wait a moment and try again.' },
  });
  app.use(generalLimiter);

  app.use(express.json({ limit: '16kb' }));

  // Prevent Cloudflare and browsers from caching API responses
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Reject bad input before the daily limiters, so it never counts towards them.
  const validateAiRequest: express.RequestHandler = (req, res, next) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { question, location } = body as Partial<AiRequestBody>;

    if (!question || typeof question !== 'string' || !question.trim()) {
      res.status(400).json({ error: 'Missing or empty "question" field' });
      return;
    }

    if (question.length > 500) {
      res.status(400).json({ error: 'Question is too long (max 500 characters)' });
      return;
    }

    if (location && (typeof location.lat !== 'number' || typeof location.lng !== 'number' || !isFinite(location.lat) || !isFinite(location.lng))) {
      res.status(400).json({ error: 'Invalid location' });
      return;
    }

    next();
  };

  // AI endpoint — proxies to Gemini server-side
  app.post('/api/ai/ask', aiLimiter, validateAiRequest, aiVisitorDailyLimiter, aiGlobalLimiter, async (req, res) => {
    try {
      const { question, history, location } = req.body as AiRequestBody;

      // Validate client-supplied history at the boundary: only keep well-formed
      // turns. A non-array, bad roles, or non-string/oversized text are dropped
      // so forged or malformed entries never reach the model.
      const safeHistory = Array.isArray(history)
        ? history.filter(
            (msg): msg is AiHistoryEntry =>
              !!msg &&
              typeof msg === 'object' &&
              (msg.role === 'user' || msg.role === 'model') &&
              typeof msg.text === 'string' &&
              msg.text.length <= 500
          )
        : undefined;

      const response = await askAi(question, safeHistory, location);
      res.json(response);
    } catch (err) {
      console.error('AI request failed:', err);
      res.status(500).json({ error: 'AI request failed' });
    }
  });

  // Departures — timetable only (live data used exclusively for alert detection)
  app.get('/api/departures/:atcocode', async (req, res) => {
    try {
      // ATCO codes are alphanumeric (e.g., 2900H5315)
      if (!/^[\dA-Za-z]+$/.test(req.params.atcocode)) {
        res.status(400).json({ error: 'Invalid ATCO code' });
        return;
      }

      const full = req.query.full === 'true';
      const data = await getDepartures(req.params.atcocode, { full });
      // Today's timetable has not loaded. Say so: an empty list reads as "no buses today".
      if (!data.date) {
        res.status(503).json({ error: 'Timetable not loaded yet' });
        return;
      }
      res.json(data);
    } catch (err) {
      console.error('Departures fetch failed:', err);
      res.status(502).json({ error: 'No departure data available' });
    }
  });

  // Alerts — cancellations detected by background comparison
  app.get('/api/alerts', (_req, res) => {
    res.json(getAlerts());
  });

  // Reject unknown API endpoints with 404 JSON rather than falling through to SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // In production, serve the built Vite app
  const distPath = options.distPath ?? path.resolve(import.meta.dirname, 'dist');
  app.use(express.static(distPath));

  // SPA fallback — serve index.html for any non-API route
  app.get('/{*splat}', spaFallbackLimiter, (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });

  // Centralized error handler — return clean JSON errors and never leak stack traces
  app.use(
    (
      err: Error & { status?: number; statusCode?: number; type?: string },
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      if (err.type === 'entity.too.large') {
        res.status(413).json({ error: 'Request payload too large' });
        return;
      }
      if (err instanceof SyntaxError && (err.status === 400 || err.statusCode === 400)) {
        res.status(400).json({ error: 'Invalid JSON body' });
        return;
      }
      // Other client errors (e.g. a malformed URL) keep their 4xx status.
      // A 404 here means our own index.html is missing, which is a server fault.
      const status = err.status ?? err.statusCode;
      if (status !== undefined && status >= 400 && status < 500 && status !== 404) {
        res.status(status).json({ error: 'Bad request' });
        return;
      }
      console.error('Unhandled server error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  );

  return app;
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const app = createApp();
  // Populate timetable cache before accepting requests, then start scheduled jobs
  startBackgroundJobs().then(() => {
    app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  });
}

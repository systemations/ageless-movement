import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import authRoutes from './routes/auth.js';
import dashboardRoutes from './routes/dashboard.js';
import exploreRoutes from './routes/explore.js';
import nutritionRoutes from './routes/nutrition.js';
import messagingRoutes from './routes/messaging.js';
import coachRoutes from './routes/coach.js';
import favouritesRoutes from './routes/favourites.js';
import uploadRoutes from './routes/uploads.js';
import contentRoutes from './routes/content.js';
import scheduleRoutes from './routes/schedule.js';
import challengeRoutes from './routes/challenges.js';
import coachesRoutes from './routes/coaches.js';
import athleteRoutes from './routes/athlete.js';
import notificationRoutes from './routes/notifications.js';
import pushRoutes from './routes/push.js';
import benchmarkRoutes from './routes/benchmarks.js';
import onboardingRoutes from './routes/onboarding.js';
import painRoutes from './routes/pain.js';
import goalsRoutes from './routes/goals.js';
import paymentPlansRoutes from './routes/payment-plans.js';
import feedbackRoutes from './routes/feedback.js';
import myWorkoutsRoutes from './routes/my-workouts.js';
import gdprRoutes from './routes/gdpr.js';
import consentRoutes from './routes/consent.js';
import { config } from './lib/config.js';
import { canAccessFile } from './middleware/auth.js';
import { accessLog } from './middleware/accessLog.js';
import { startPostSignupJobRunner } from './jobs/post-signup-tasks.js';
import { startReminderJobRunner } from './jobs/reminders.js';
import { startBackupJob } from './jobs/backup.js';
import { seedAssessmentLessons } from './db/seed-assessment-lessons.js';
import { seedPaymentPlans } from './db/seed-payment-plans.js';
import { sweepEmDashes } from './db/migrate-em-dash-sweep.js';
import { runMigrations } from './db/migrations.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = config.PORT;

// Trust the first proxy hop (Render's TLS terminator) so req.ip reflects
// the real client - otherwise rate limiters would key every request to
// the proxy's IP and effectively do nothing.
if (config.IS_PROD) app.set('trust proxy', 1);

// Security headers via helmet. Defaults are sensible for an API + SPA:
// HSTS (prod only), X-Content-Type-Options, X-Frame-Options, Referrer-Policy,
// plus hidden X-Powered-By. CSP is left off because we serve a React SPA
// from the same origin and locking it down needs per-asset nonces; revisit
// when we move to a strict CSP post-alpha.
// Content-Security-Policy (SECURITY.md L7). The built SPA has zero inline
// scripts (all are external bundles), so script-src can stay 'self' with no
// unsafe-inline. Inline *style attributes* are used throughout the app, so
// style-src needs 'unsafe-inline'. Images come from same-origin /uploads plus
// external thumbnails (Vimeo, handsdan.com) → https:. Vimeo/YouTube players
// are iframes → frame-src. This only enforces in prod, where Express serves
// the SPA; in dev the app is served by Vite and unaffected.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      frameSrc: ['https://player.vimeo.com', 'https://www.youtube.com', 'https://youtube.com'],
      mediaSrc: ["'self'", 'https:', 'blob:'],
      workerSrc: ["'self'", 'blob:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false, // Vimeo iframes break with COEP
  crossOriginResourcePolicy: { policy: 'cross-origin' }, // allow image CDN usage
}));

// CORS policy:
// - Dev: allow every origin (Vite dev server runs on a different port and
//   proxies through; tooling like Postman also needs to work locally).
// - Prod: allow same-origin unconditionally, plus any origin listed in
//   ALLOWED_ORIGINS (comma-separated) for the native shells. Requests without
//   an Origin header (curl, server-to-server health checks) are always allowed.
//
// Two rules here are load-bearing, both learned from an outage (2026-09-02):
//   1. Same-origin is decided by comparing the Origin's host to the request's
//      own host, NOT by the env var. The SPA is served from this same host, and
//      browsers put an Origin on its module scripts (<script crossorigin>) and
//      its fetches. If ALLOWED_ORIGINS omits our own URL those requests must
//      still succeed - the page is not a cross-origin caller of its own API.
//   2. A disallowed origin is refused by WITHHOLDING the CORS header, never by
//      passing an Error to the callback. A thrown error propagates to Express's
//      error handler and turns every response into a 500 - including the static
//      /assets/*.js the app needs to boot - which white-screens the whole site
//      rather than blocking one cross-origin reader.
if (config.IS_PROD) {
  // Delegate form (req, cb) so the check can see the request's own host.
  app.use(cors((req, cb) => {
    const origin = req.headers.origin;
    if (!origin) return cb(null, { origin: true, credentials: true });
    let sameHost = false;
    try { sameHost = new URL(origin).host === req.headers.host; } catch { /* malformed Origin */ }
    const allowed = sameHost || config.ALLOWED_ORIGINS.includes(origin);
    cb(null, { origin: allowed, credentials: true });
  }));
} else {
  app.use(cors());
}
// Cap request body size. Most endpoints are small JSON; image uploads
// use multipart which multer handles separately with its own limit.
// A whole training block (hundreds of exercise rows) is bigger than 1mb.
app.use('/api/coach/clients/:id/blocks/import', express.json({ limit: '5mb' }));
app.use('/api/content/programs/import', express.json({ limit: '5mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// Serve uploaded files
// Served from server/data/uploads so it sits on the Render persistent
// disk. URL path stays /uploads/* - clients and stored URLs don't change.
const uploadsPath = path.join(__dirname, '..', 'data', 'uploads');
// Per-user gate on personal uploaded media (SECURITY.md L1). The am_file cookie
// (set on the first authenticated API call, sent automatically on same-origin
// <img> requests) identifies the requester; canAccessFile then enforces the
// file's registered ownership/visibility — so a private check-in photo or
// benchmark video is only served to its owner + their coach, while shared
// coach content stays readable by any logged-in user. No client/URL changes.
app.use('/uploads', (req, res, next) => {
  if (canAccessFile(req)) return next();
  return res.status(403).json({ error: 'Forbidden' });
}, express.static(uploadsPath));

// Serve version-controlled covers through the same file-access gate, so
// installed native clients can load them using their existing file tokens.
app.use('/uploads/workout-covers', express.static(path.join(__dirname, '..', 'assets', 'workout-covers')));

// Global API rate limiter — a backstop against abuse (runaway client loops,
// credential/token scraping, scripted DoS), NOT a throttle on normal use. A
// data-heavy screen can fire dozens of calls per navigation, so the ceiling is
// set well above human bursts and only bites at automated speeds.
//
// Authenticated traffic is keyed per-user, so one account can never affect
// anyone else — it gets a high ceiling (1000/min) that only a loop or scraper
// reaches. Anonymous traffic is keyed by IP (shared behind NAT/CGNAT), so it
// gets a tighter cap (200/min). Auth routes have their own per-action buckets
// in routes/auth.js (login 10/15m, register 5/1h, reset 10/15m) and are skipped
// here; the health check stays open for uptime monitors.

// Pull the user id from the auth cookie (L2) or Bearer header, for keying and
// sizing the limiter. Decode-without-verify is fine here — real trust still
// runs in authenticateToken. Returns null when the request isn't authenticated.
function rateLimitUserId(req) {
  const cookieMatch = (req.headers.cookie || '').match(/(?:^|;\s*)am_auth=([^;]+)/);
  const raw = cookieMatch
    ? decodeURIComponent(cookieMatch[1])
    : (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);
  if (raw) {
    try {
      const claims = jwt.decode(raw);
      if (claims && claims.id) return String(claims.id);
    } catch { /* not a decodable token — treat as anonymous */ }
  }
  return null;
}

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  // Per-user ceiling for the signed-in app; tighter cap for anonymous IPs.
  max: (req) => (rateLimitUserId(req) ? 1000 : 200),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req, res) => {
    // ipKeyGenerator normalises IPv6 (collapses /64 prefix) so an attacker
    // can't trivially rotate addresses inside a single block.
    const uid = rateLimitUserId(req);
    return uid ? `u:${uid}` : `ip:${ipKeyGenerator(req, res)}`;
  },
  // This middleware is mounted at '/api', so inside it req.path is
  // mount-relative ('/auth/login', not '/api/auth/login'). Match the
  // mount-relative path so the auth + health exemptions actually fire.
  skip: (req) => req.path.startsWith('/auth') || req.path === '/health',
  message: { error: 'Too many requests, please slow down.' },
});
app.use('/api', apiLimiter);

// Access audit log (records authenticated mutations + sensitive reads).
app.use('/api', accessLog);

// CSRF defence-in-depth (SECURITY.md L2): the auth cookie is SameSite=Lax, so
// browsers don't attach it to cross-site state-changing requests. In prod we
// additionally reject mutations whose Origin is present and is neither
// same-host nor an allowed origin. Dev is exempt (open CORS for tooling).
if (config.IS_PROD) {
  app.use('/api', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        let sameHost = false;
        try { sameHost = new URL(origin).host === req.headers.host; } catch { /* malformed */ }
        if (!sameHost && !config.ALLOWED_ORIGINS.includes(origin)) {
          return res.status(403).json({ error: 'Cross-origin request blocked' });
        }
      }
    }
    next();
  });
}

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/explore', exploreRoutes);
app.use('/api/nutrition', nutritionRoutes);
app.use('/api/messages', messagingRoutes);
app.use('/api/coach', coachRoutes);
app.use('/api/favourites', favouritesRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/content', contentRoutes);
app.use('/api/schedule', scheduleRoutes);
app.use('/api/challenges', challengeRoutes);
app.use('/api/coaches', coachesRoutes);
app.use('/api/athlete', athleteRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/benchmarks', benchmarkRoutes);
app.use('/api/onboarding', onboardingRoutes);
app.use('/api/pain', painRoutes);
app.use('/api/goals', goalsRoutes);
app.use('/api/plans', paymentPlansRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/my-workouts', myWorkoutsRoutes);
app.use('/api/gdpr', gdprRoutes);
app.use('/api/consent', consentRoutes);

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Serve static files from React build in production. Vite hashes bundle
// filenames (index-XXXXXXXX.js) so we can cache /assets/* aggressively;
// the HTML shell must stay no-cache so a deploy is picked up immediately.
const clientBuildPath = path.join(__dirname, '..', '..', 'client', 'dist');
app.use(express.static(clientBuildPath, {
  setHeaders: (res, filePath) => {
    if (filePath.includes('/assets/')) {
      // Hashed file - safe to cache for a year (and tell the browser it's
      // immutable so it never even revalidates).
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (filePath.endsWith('index.html')) {
      // Shell must always be fresh so a new deploy reaches the user.
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

// SPA fallback - serve index.html for any non-API route. API 404s get a
// real JSON response so callers don't hang.
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'Not found', path: req.path });
  }
  // Shell must stay fresh - if we let the CDN/browser cache index.html
  // a new deploy's hashed bundle URLs won't reach the user.
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(clientBuildPath, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  startPostSignupJobRunner();
  startReminderJobRunner();
  startBackupJob();
  // Idempotent content seeders. Each one only writes when its target
  // rows are still empty, so this is safe to run on every start (local
  // dev + Render prod). Adds new content without touching coach edits.
  seedAssessmentLessons();
  seedPaymentPlans();
  sweepEmDashes();
  // Run-once content/schema migrations — the non-destructive way to ship
  // content to an already-populated prod DB (vs. a seed reseed that wipes it).
  runMigrations();
});

require('dotenv').config();
const express = require('express');
const compression = require('compression');
const mongoose = require('mongoose');
// imapflow and mailparser are only needed by the mailbox scan, and cost ~95ms of CPU to
// load. Required on first use so the cold start of every other request skips them.
const simpleParser = (...args) => require('mailparser').simpleParser(...args);
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const Settings = require('./models/Settings');
const Contact = require('./models/Contact');
const User = require('./models/User');
const mailer = require('./lib/mailer');
const credentials = require('./lib/credentials');
// createSession/setCookieHeader moved to routes/auth.js with the sign-in flow.
const { resolveSession, destroySession, clearCookieHeader } = require('./lib/session');
const { auditHttpMutations } = require('./lib/activityLog');
const { captureHttpIssues } = require('./lib/issues');
const { trackRequests, perfEndpoint } = require('./lib/perf');
const { recordCronBeats } = require('./lib/cronBeat');
const { attachUser, resolveSoleUserId } = require('./lib/currentUser');
const { isOnboarded } = require('./lib/onboarding');
const { requireOnboarded } = require('./lib/onboardingGuard');
const { requireAdmin } = require('./lib/requireAdmin');
const { requireLibraryAccess, canSeeLibrary } = require('./lib/requireLibraryAccess');
const { resolveWorkerUser } = require('./lib/workerAuth');
const { issueShareToken, revokeShareToken, resolveShareUser, hasShareToken } = require('./lib/shareAuth');
const { usersByStaleness, runForUsers } = require('./lib/fanout');
const { deadline } = require('./lib/http');
const { touchActivity } = require('./lib/lifecycle/activity');
const { touchPortal } = require('./lib/portalPresence');
const { classifyReply } = require('./lib/replyClassifier');
const actionQueue = require('./lib/actionQueue');
const { runBackfillBatch } = require('./routes/contacts');
const { notifyMailboxScan, notifyInterviewsDue } = require('./lib/mailboxNotifications');
const idlePause = require('./lib/idlePause');
const { notify } = require('./lib/notify');
const { createContactIndex } = require('./lib/mailboxContacts');
const Lead = require('./models/Lead');
const { serialize: serializeLead, leadOutcomes } = require('./routes/leads');

const app = express();
// Latency per route for the perf dashboard (lib/perf.js). First, so the time
// includes every middleware below.
app.use(trackRequests);
app.get('/api/internal/perf', perfEndpoint(mongoose));
app.use(cors());
// gzip for clients that ask (Accept-Encoding) — the contact lists are JSON that
// shrinks ~10x. Inngest's handler is left alone: that SDK owns its responses.
app.use(compression({ filter: (req, res) => !req.path.startsWith('/api/inngest') && compression.filter(req, res) }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: false }));
// Every failed /api response lands in the admin's Issues tab. Ahead of the auth
// guard so sign-in failures are seen too; it reads the user only on finish.
app.use('/api', captureHttpIssues);

// ── Auth ─────────────────────────────────────────────────────────────────────
const AUTH_PASSWORD = process.env.AUTH_PASSWORD;
const AUTH_SECRET   = process.env.AUTH_SECRET || 'outreach-default-secret';
const AUTH_COOKIE   = 'outreach_auth';
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // 30 days in seconds

const makeToken = (pw) =>
  crypto.createHmac('sha256', AUTH_SECRET).update(pw).digest('hex');

const AUTH_TOKEN = AUTH_PASSWORD ? makeToken(AUTH_PASSWORD) : null;

// ── Separate "share" credential — a public read-only export view ─────────────
// Independent of the owner password: lets the owner hand out a link + this
// password so outsiders can use the Export tab (and nothing else).
const EXPORT_PASSWORD = process.env.EXPORT_PASSWORD;
const EXPORT_COOKIE   = 'outreach_share';
// Namespaced so it never collides with the owner token even if secrets match.
const EXPORT_TOKEN = EXPORT_PASSWORD ? makeToken('share:' + EXPORT_PASSWORD) : null;

// ── Third independent credential — machine-to-machine cron ──────────────────
// The GitHub Actions workflows send the RAW secret; we HMAC it here and compare,
// exactly as POST /login and /api/share/login do. Sending a pre-derived token
// would gain nothing (it is a bearer credential either way) and would force the
// secret to be HMAC'd by hand to populate the GitHub secret.
const CRON_SECRET = process.env.CRON_SECRET;
const CRON_TOKEN  = CRON_SECRET ? makeToken('cron:' + CRON_SECRET) : null;

// ── Fourth independent credential — the LinkedIn scrape worker ──────────────
// Separate from CRON_SECRET on purpose: that one lives in GitHub Actions, this
// one lives on a laptop, so they should be revocable independently.
// Now a legacy fallback: per-account worker tokens live on the User document
// (lib/workerAuth.js), and this one is only honoured while a single account
// exists, so one shared secret can never claim somebody else's runs.
const WORKER_SECRET = process.env.WORKER_SECRET;

// Constant-time compare of two hex digests. Both sides are fixed-length here, so
// the length precheck that stops timingSafeEqual from throwing cannot leak
// anything about the secret.
const tokenMatches = (candidate, expected) => {
  if (!expected || typeof candidate !== 'string' || candidate.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
  } catch (_) {
    return false;
  }
};

// EXACT paths only, never a prefix — so a sibling endpoint is not reachable with
// a cron secret just because one of these is.
const CRON_PATHS = new Set(['/api/check-mailbox', '/api/campaigns/run-due']);

// Same exact-match rule. These carry the run id in the BODY rather than the
// path precisely so they can be matched exactly — /api/scrapes/:id/... could
// not be, and a prefix match would expose every scrape endpoint to the worker.
const WORKER_PATHS = new Set([
  '/api/scrapes/claim', '/api/scrapes/ingest', '/api/scrapes/finish',
  '/api/scrapes/progress',
  // The Naukri worker runs on the same machine under the same token.
  // /worker-resume is a separate GET-only route rather than the owner's
  // /resume: this Set matches on PATH, not method, so listing the owner path
  // would hand a worker token the power to DELETE the resume too.
  '/api/naukri/claim', '/api/naukri/ingest', '/api/naukri/finish',
  '/api/naukri/progress', '/api/naukri/result', '/api/naukri/worker-resume',
  // Live AI answers during an apply (only when the account switched it on).
  '/api/naukri/ai-answer',
  // Recruiter actions read from Naukri's application history (read-only).
  '/api/naukri/track',
  // A post-apply questionnaire filled (or not) in the platform's Messages.
  '/api/naukri/questionnaire',
  // Who posted a job, read by the worker for "Find recruiter" (job platforms).
  '/api/naukri/recruiters',
  // The same worker endpoints for every job platform (Instahyre, Hirist, and
  // Naukri again under its platform path), each listed EXACTLY — never a
  // /api/p/ prefix, which would expose the owner routes under it too.
  ...require('./lib/platforms').PLATFORM_IDS.flatMap(id => [
    'claim', 'ingest', 'finish', 'progress', 'result', 'worker-resume', 'ai-answer', 'ai-note', 'track', 'recruiters', 'questionnaire',
  ].map(r => `/api/p/${id}/${r}`)),
]);

const isCron = (req) => {
  if (!CRON_TOKEN) return false;   // unset secret => carve-out is inert
  const raw = req.headers['x-cron-secret'];
  if (typeof raw !== 'string' || !raw) return false;
  return tokenMatches(makeToken('cron:' + raw), CRON_TOKEN);
};

// Resolves the ACCOUNT behind a worker token, not just "is this the worker".
// A scrape run, the leads it ingests and the 7-day LinkedIn block it can trigger
// all belong to one user, so the credential has to name them.
const resolveWorker = (req) =>
  resolveWorkerUser(req.headers['x-worker-secret'], { legacySecret: WORKER_SECRET || null });

// Read a cookie value from the raw header and constant-time compare to a token.
const cookieMatches = (req, name, expected) => {
  if (!expected) return false;
  const raw = req.headers.cookie || '';
  const match = raw.split(';').find(c => c.trim().startsWith(name + '='));
  const token = match ? decodeURIComponent(match.trim().slice(name.length + 1)) : '';
  if (token.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  } catch (_) {
    return false;
  }
};

// ── Legacy shared-password login — the rollback path ────────────────────────
// Phase 3 of the multi-tenant migration replaced this with per-user sessions.
// It stays reachable for one deploy cycle so a bug in session auth cannot lock
// the owner out of their own app, but it is OFF unless explicitly switched on:
// it authenticates "whoever knows the password", which has no place once more
// than one account exists.
const LEGACY_LOGIN = process.env.LEGACY_LOGIN === '1' && !!AUTH_TOKEN;

// Escape hatch for local development, replacing the old "no password set means
// no auth" rule. Explicit, because that rule failed open on a missing env var.
const AUTH_OPEN = process.env.AUTH_OPEN === '1';

const isLegacyOwner = (req) => LEGACY_LOGIN && cookieMatches(req, AUTH_COOKIE, AUTH_TOKEN);
const isShare = (req) => cookieMatches(req, EXPORT_COOKIE, EXPORT_TOKEN);

// Exactly the endpoints that cannot require a session, because they are how one
// is obtained. An exact set, matching the CRON_PATHS / WORKER_PATHS discipline
// above rather than the prefix this used to be: a prefix would silently make a
// future /api/auth/users public the day somebody adds it.
const PUBLIC_AUTH_PATHS = new Set([
  '/api/auth/request-code',
  // Public by necessity: whoever uses it has no account by definition.
  '/api/auth/request-access',
  '/api/auth/verify-code',
  '/api/auth/logout',
  '/api/auth/session',
]);

// Signed-link unsubscribe from an email — no session by definition. Exact path;
// the HMAC token it carries is the credential (routes/email.js).
const PUBLIC_EMAIL_PATHS = new Set(['/api/email/unsubscribe']);

const requireAuth = async (req, res, next) => {
  // Local-development bypass. It resolves the owner here, beside the bypass, so
  // that attachUser can stay strict for every real request.
  if (AUTH_OPEN) {
    try { await ensureDb(); req.userId = await resolveSoleUserId(); } catch (_) { /* no account yet */ }
    return next();
  }
  if (req.path === '/login' || PUBLIC_AUTH_PATHS.has(req.path) || PUBLIC_EMAIL_PATHS.has(req.path) || req.path.startsWith('/api/inngest')) return next();
  // The React SPA shell is public so share/unauthenticated visitors can load it;
  // the client renders "Not authorised" for owner-only pages and all owner DATA
  // endpoints below stay gated. The share API self-guards.
  if (req.path === '/app' || req.path.startsWith('/app/')) return next();
  // Trailing slash matters: the carve-out is for the unauthenticated share API
  // under /api/share/, NOT for /api/share-link, which is owner-only management
  // and must stay behind auth. A bare /api/share prefix would swallow it.
  if (req.path.startsWith('/api/share/')) return next();
  // Public profile cards (routes/publicCard.js). The whole /u/ namespace is
  // public by design: it only ever serves what an owner chose to publish.
  if (req.path.startsWith('/u/')) return next();
  // Allow static assets so the login page can load its CSS/JS
  if (/\.(css|js|woff2?|ttf|svg|ico|png|jpg|jpeg)$/.test(req.path)) return next();

  // Scheduled jobs have no cookie to send. Gated to two exact paths, and inert
  // unless CRON_SECRET is configured. Flagged explicitly rather than inferred
  // from "no session", which would also catch legacy-login and AUTH_OPEN
  // requests and make a person's click behave like a sweep over every account.
  if (CRON_PATHS.has(req.path) && isCron(req)) { req.isCron = true; return next(); }

  // The scrape worker runs on a Mac and has no cookie either. Same exact-path
  // rule. Its token identifies the account, so req.userId is set here and every
  // handler downstream stays scoped without knowing how the caller authenticated.
  if (WORKER_PATHS.has(req.path)) {
    try {
      await ensureDb();
      const workerUserId = await resolveWorker(req);
      if (workerUserId) { req.isWorker = true; req.userId = workerUserId; return next(); }
    } catch (err) {
      return res.status(503).json({ error: `Database not available: ${err.message}` });
    }
  }

  // A real per-user session. The lookup needs the database, and this middleware
  // runs ahead of the per-route requireDb, so it connects for itself.
  try {
    await ensureDb();
    const session = await resolveSession(req);
    if (session) {
      req.session = session;
      req.userId = session.userId;
      // A person is using the app: the inactivity email's "last visit".
      touchActivity(session.userId);
      // …and, at minute granularity, "is here now" — job workers check in
      // fast while it is fresh (lib/portalPresence.js).
      touchPortal(session.userId);
      return next();
    }
  } catch (err) {
    return res.status(503).json({ error: `Database not available: ${err.message}` });
  }

  // Only once no session was found. The legacy shared password names no account
  // — it meant "the owner", answerable only while exactly one exists. A signed-in
  // user carrying a stale outreach_auth cookie must never be judged by it.
  if (isLegacyOwner(req)) {
    try {
      req.userId = await resolveSoleUserId();
      return next();
    } catch (err) {
      return res.status(503).json({ error: `The legacy password cannot identify an account: ${err.message}` });
    }
  }

  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // Signed-out visitors to the bare domain get the public landing page rather
  // than a sign-in form. Only here, after every credential check has failed, so
  // a signed-in user still falls through to the `/` → /app/ redirect below.
  if (req.path === '/') return res.sendFile(path.join(__dirname, 'landing.html'));
  res.redirect('/login');
};

app.use(requireAuth);
// After requireAuth, which is what sets req.isCron. Feeds the admin's Sending tab.
app.use(recordCronBeats);

app.get('/login', (_req, res) => res.sendFile(path.join(__dirname, 'login.html')));

app.get('/logout', async (req, res) => {
  try {
    await ensureDb();
    await destroySession(req);
  } catch (_) { /* as above */ }
  res.setHeader('Set-Cookie', clearCookieHeader());
  res.redirect('/login');
});

// ── The app lives at /app ────────────────────────────────────────────────────
// This used to depend on an `outreach_ui=react` cookie, which meant anyone
// arriving without one — a fresh browser, incognito, straight after signing in —
// silently landed on the old interface instead.
//
// The classic pages at the repo root are still SERVED, so an existing bookmark
// to /contacts.html keeps working; they are just no longer what you get by
// default, and nothing links to them any more.
app.get('/', (_req, res) => res.redirect('/app/'));

// React SPA (Vite build) — served behind the same requireAuth as everything else.
app.use('/app', express.static(path.join(__dirname, 'client/dist')));
app.get('/app/*', (req, res, next) => {
  // Only client-side routes fall back to index.html. A request that looks like a
  // file (has an extension) but wasn't served above is a genuinely missing asset —
  // let it 404 instead of returning index.html with a text/html MIME type.
  if (/\.\w+$/.test(req.path)) return next();
  res.sendFile(path.join(__dirname, 'client/dist/index.html'));
});

// Telemetry loader (Clarity + BugTrace). Registered ahead of express.static so
// this wins over the file on disk: the on-disk copy carries a placeholder and
// the real BugTrace key is substituted here, from the environment. Read once
// and cached — the file never changes between requests within a process.
let _telemetryJs = null;
app.get('/js/telemetry.js', (_req, res) => {
  if (_telemetryJs === null) {
    _telemetryJs = fs
      .readFileSync(path.join(__dirname, 'js/telemetry.js'), 'utf8')
      .replaceAll('__BUGTRACE_API_KEY__', process.env.BUGTRACE_API_KEY || '');
  }
  res.type('application/javascript');
  // Short cache: long enough to stay off the server on every page hop, short
  // enough that rotating the key takes effect without a cache-busting rename.
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.send(_telemetryJs);
});

app.use(express.static(__dirname));

// Cached connection promise — one connection attempt shared across all concurrent requests
// on a cold start. Resets on failure so the next request triggers a fresh attempt.
let _dbConnecting = null;

// One-time, fire-and-forget migration for contacts classified before `replyClassifierOk`
// existed. `.lean()` reads (used everywhere in this app) never apply Mongoose schema
// defaults, so every pre-existing contact would otherwise read as replyClassifierOk:
// undefined — indistinguishable from "needs classification" — even ones that were already
// correctly classified. The old code path always wrote the literal reasoning "classification
// failed" on a fallback, so that string is the one reliable signal to tell a real answer
// apart from a disguised failure, without needing to re-spend Gemini quota re-checking
// everyone. Runs once per warm instance; the $exists:false queries become no-ops after that.
let _classifierFlagMigrated = false;
const migrateClassifierFlagOnce = () => {
  if (_classifierFlagMigrated) return;
  _classifierFlagMigrated = true;
  (async () => {
    await Contact.updateMany(
      { replyClassifierOk: { $exists: false }, replyCategory: { $ne: null }, replyCategoryReasoning: { $ne: 'classification failed' } },
      { $set: { replyClassifierOk: true } },
    );
    await Contact.updateMany(
      { replyClassifierOk: { $exists: false } },
      { $set: { replyClassifierOk: false } },
    );
  })().catch(err => console.error('[migrate] replyClassifierOk backfill failed:', err.message));
};

const ensureDb = async () => {
  if (mongoose.connection.readyState === 1) { migrateClassifierFlagOnce(); return; } // already connected (warm instance)
  if (!_dbConnecting) {
    _dbConnecting = db.connect().catch(err => {
      _dbConnecting = null; // reset so the next request retries
      throw err;
    });
  }
  await _dbConnecting;
  migrateClassifierFlagOnce();
};

// Awaits the connection instead of returning 503 on the instant of a cold start.
const requireDb = async (req, res, next) => {
  try {
    await ensureDb();
    next();
  } catch (err) {
    res.status(503).json({ error: `Database not available: ${err.message}` });
  }
};

// ── Public share (read-only export) ──────────────────────────────────────────
// Owner is always allowed; otherwise a valid share cookie is required.
const requireShareAuth = async (req, res, next) => {
  if (AUTH_OPEN || isLegacyOwner(req) || isShare(req)) return next();
  // A per-account link token. This is what makes sharing multi-tenant: the token
  // names WHOSE export is being read, which one global password never could.
  try {
    const shareUserId = await resolveShareUser(req.query.s, { legacySecret: null });
    if (shareUserId) { req.isShareLink = true; req.userId = shareUserId; return next(); }
  } catch (_) { /* fall through */ }

  // A signed-in user may always read their own export.
  try {
    const session = await resolveSession(req);
    if (session) { req.session = session; req.userId = session.userId; return next(); }
  } catch (_) { /* fall through to the share-password check */ }

  // The legacy global share password names no account, so it can only mean
  // anything while exactly one exists. Resolved explicitly here rather than
  // left for attachUser to guess at.
  if (isShare(req)) {
    try { req.userId = await resolveSoleUserId(); return next(); }
    catch (err) { return res.status(503).json({ error: `The share password cannot identify an account: ${err.message}` }); }
  }

  if (!EXPORT_TOKEN) return res.status(503).json({ error: 'Sharing not configured' });
  return res.status(401).json({ error: 'Unauthorized' });
};

// Public profile card pages — see the /u/ carve-out in requireAuth.
app.use('/u', requireDb, require('./routes/publicCard'));

// On the /api/share carve-out, so requireAuth lets it through without resolving
// a session — it has to do that itself to answer whether the caller is signed in.
app.get('/api/share/session', requireDb, async (req, res) => {
  let owner = AUTH_OPEN || isLegacyOwner(req);
  let user = null;
  if (!owner) {
    try {
      const session = await resolveSession(req);
      if (session) {
        const doc = await User.findById(session.userId, { email: 1, name: 1, isAdmin: 1, libraryAccess: 1, status: 1, onboarding: 1, idlePausedAt: 1 }).lean();
        // isAdmin and onboarding live INSIDE `user`, which is only ever
        // populated once resolveSession has succeeded. That keeps them
        // structurally unreachable on the public share path below, which this
        // endpoint also answers.
        //
        // `=== true` rather than a truthiness test: .lean() skips schema
        // defaults, so a row written before isAdmin existed reads as undefined.
        if (doc && doc.status !== 'disabled') {
          owner = true;
          // Accounts made before names were collected have none; the sender name from
          // Settings is the next best thing for the top-bar greeting. Only queried then.
          let name = (doc.name || '').trim();
          if (!name) {
            const s = await Settings.findOne({ userId: doc._id }, { senderName: 1 }).lean();
            const sender = (s?.senderName || '').trim();
            if (sender && sender !== 'Your Name') name = sender;
          }
          user = {
            id: doc._id.toString(),
            email: doc.email,
            name,
            isAdmin: doc.isAdmin === true,
            canSeeLibrary: canSeeLibrary(doc),
            onboarded: isOnboarded(doc),
            // Set while the idle pause holds this account's automations
            // (lib/idlePause.js): the popover and banner show until Continue.
            automationsPausedAt: doc.idlePausedAt || null,
          };
        }
      }
    } catch (_) { /* fall through as signed-out */ }
  }
  let share = isShare(req);
  if (!share && req.query.s) {
    try { share = !!(await resolveShareUser(req.query.s)); } catch (_) { /* not a valid link */ }
  }
  // Per-cookie answer: never let a cache (or a 304) stand in for a fresh check.
  res.set('Cache-Control', 'no-store');
  res.json({ owner, share, user });
});

app.post('/api/share/login', (req, res) => {
  const { password } = req.body;
  if (EXPORT_TOKEN && password && makeToken('share:' + password) === EXPORT_TOKEN) {
    res.setHeader('Set-Cookie',
      `${EXPORT_COOKIE}=${encodeURIComponent(EXPORT_TOKEN)}; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE}; Path=/`
    );
    return res.json({ ok: true });
  }
  res.status(401).json({ error: 'Invalid password' });
});

// Whether the caller is the signed-in owner of the export being read, as
// opposed to someone holding a share link or the share password. Only the
// owner is sent timestamps: a share link reveals WHO you contacted, and dates
// would add WHEN, which nobody sharing a list meant to hand over.
const viewsOwnExport = async (req) => {
  if (AUTH_OPEN || isLegacyOwner(req)) return true;
  try {
    const session = req.session || await resolveSession(req);
    return !!session && String(session.userId) === String(req.userId);
  } catch (_) { return false; }
};

// Mounted ahead of the `/api` attachUser middleware, so requireShareAuth resolves
// the account itself — from a link token, a session, or (single-account only) the
// legacy share cookie. attachUser is the last resort and refuses once there are
// several accounts, since a global password cannot say whose export it wants.
app.get('/api/share/contacts', requireDb, requireShareAuth, attachUser, async (req, res) => {
  try {
    const withDates = await viewsOwnExport(req);
    const docs = await Contact.find({ userId: req.userId, deleted: { $ne: true } })
      .select('name email company role status approvalStatus template source replyCategory repliedAt lastSentAt followUpSentAt createdAt')
      .sort({ createdAt: -1 })
      .lean();
    const date = d => (withDates && d ? d : null);
    // Return only non-sensitive fields — never reply text or bounce reasons.
    const contacts = docs.map(c => ({
      name: c.name,
      email: c.email,
      company: c.company || '',
      role: c.role || '',
      status: c.status,
      approvalStatus: c.approvalStatus || 'pending',
      template: c.template || '',
      source: c.source || 'outreach',
      replyCategory: c.replyCategory || null,
      replied: !!c.repliedAt || c.status === 'replied' || c.status === 'follow-up-replied',
      delivered: !!c.lastSentAt && c.status !== 'bounced' && c.status !== 'failed',
      followedUp: !!c.followUpSentAt || c.status === 'follow-up-sent' || c.status === 'follow-up-replied',
      createdAt: date(c.createdAt),
      lastSentAt: date(c.lastSentAt),
      repliedAt: date(c.repliedAt),
    }));
    res.json({ contacts, withDates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// LinkedIn-harvested leads, in the same shape GET /api/leads returns so the
// export page can reuse the Leads page's filters unchanged.
app.get('/api/share/leads', requireDb, requireShareAuth, attachUser, async (req, res) => {
  try {
    const withDates = await viewsOwnExport(req);
    const [docs, rawOutcomes] = await Promise.all([
      Lead.find({ userId: req.userId, deleted: { $ne: true } }).sort({ fitScore: -1, createdAt: -1 }).lean(),
      leadOutcomes(req.userId),
    ]);
    const leads = docs.map(d => {
      const l = serializeLead(d);
      // Your own notes and the internal dedupe key are not part of an export.
      delete l.applyNote; delete l.applyHistory; delete l.dedupeKey; delete l.userId;
      delete l.deleted; delete l.deletedAt;
      if (!withDates) {
        l.createdAt = null; l.updatedAt = null; l.appliedAt = null;
        l.promotedAt = null; l.batchUpdatedAt = null;
      }
      return l;
    });
    // Outcomes drive the "outreach outcome" filter, which only asks whether a
    // send or reply HAPPENED. For a share viewer the real time is replaced by
    // the epoch: still truthy to that test, but it says nothing about when.
    const mark = d => (d ? (withDates ? d : new Date(0)) : null);
    const outcomes = {};
    for (const [email, o] of Object.entries(rawOutcomes)) {
      outcomes[email] = {
        contactId: o.contactId, status: o.status, approvalStatus: o.approvalStatus, template: o.template,
        lastSentAt: mark(o.lastSentAt), followUpSentAt: mark(o.followUpSentAt), repliedAt: mark(o.repliedAt),
        replySnippet: null, bounceReason: null, failReason: null,
      };
    }
    res.json({ leads, outcomes, withDates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// attachUser sits ahead of every /api route so handlers can rely on req.userId.
// It runs after requireDb because it reads the account from the database.
// ── Share link management (owner only) ──────────────────────────────────────
// Deliberately NOT under /api/share, which is the unauthenticated carve-out.
app.post('/api/share-link', requireDb, attachUser, async (req, res) => {
  try {
    if (!req.session) return res.status(401).json({ error: 'Sign in to manage your share link' });
    const token = await issueShareToken(req.userId);
    res.json({ token, path: `/app/export-contacts?s=${encodeURIComponent(token)}`,
      note: 'Anyone with this link can read your contact export. It is shown once; rotate or revoke it here.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/share-link', requireDb, attachUser, async (req, res) => {
  try {
    if (!req.session) return res.status(401).json({ error: 'Sign in to manage your share link' });
    await revokeShareToken(req.userId);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/share-link', requireDb, attachUser, async (req, res) => {
  try {
    if (!req.session) return res.status(401).json({ error: 'Sign in to manage your share link' });
    res.json({ registered: await hasShareToken(req.userId) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Inngest handler ─────────────────────────────────────────────────────────
// Mounted ABOVE the `/api` owner guard below. Inngest calls this endpoint from
// its own servers with no cookie and no user, so attachUser would 401 it and
// every queued send would sit untouched for ever. It is not unguarded: serve()
// verifies each request against INNGEST_SIGNING_KEY, and each function reads its
// owner from the SendJob it was handed, never from the request.
const { serve } = require('inngest/express');
const { inngest } = require('./inngest');
const { sendEmailBatch, sendSingleEmail, sendEmailBulk, sendEmailDrip, resumeAfterQuota, quotaWatcher, reportFailedFunctions } = require('./inngest-fns');
const { lifecycleDailySweep, weeklyReportSweep, adminDigestSweep, lifecycleDeliver, aiKeysSweep, idlePauseSweep } = require('./lib/lifecycle/inngest');
const { prospectsSearch } = require('./lib/prospectSearch');
const { recruiterLinkedinFind } = require('./lib/recruiterLinkedin');
const { companiesEnrich, companiesEnrichDaily } = require('./lib/discovery/enrich');
const { sourcesHn, sourcesHnDaily, sourcesWeb, sourcesWebDaily } = require('./lib/sources/inngest');
const { profileCardStatsDaily, profileCardStatsRefresh, profileCardLinksWeekly, profileCardLinksCheck } = require('./lib/profileCard/inngest');
const { campaignsRunDue } = require('./lib/campaigns/inngest');
// checkMailboxForUser is declared further down; function declarations are hoisted.
const { mailboxSweep, mailboxCheckUser } = require('./lib/mailbox/inngest').createMailboxFunctions({ checkMailboxForUser });
app.use('/api/inngest', serve({
  client: inngest,
  functions: [sendEmailBatch, sendSingleEmail, sendEmailBulk, sendEmailDrip, resumeAfterQuota, quotaWatcher, lifecycleDailySweep, weeklyReportSweep, adminDigestSweep, lifecycleDeliver, aiKeysSweep, idlePauseSweep, prospectsSearch, recruiterLinkedinFind, companiesEnrich, companiesEnrichDaily, sourcesHn, sourcesHnDaily, sourcesWeb, sourcesWebDaily, reportFailedFunctions, campaignsRunDue, mailboxSweep, mailboxCheckUser, profileCardStatsDaily, profileCardStatsRefresh, profileCardLinksWeekly, profileCardLinksCheck],
}));

// Sign-in is an emailed one-time code; see routes/auth.js and lib/loginCode.js.
// Mounted ABOVE the /api stack below on purpose: none of these endpoints can
// require a req.userId, because they are how one is obtained, and attachUser
// would 401 every one of them. Accounts are still created out of band
// (scripts/invite-user.js, or the admin dashboard) — whitelisting an address is
// what makes it possible to sign in at all.
app.use('/api/auth', requireDb, require('./routes/auth'));

// Public (signed link), so ahead of attachUser.
app.use('/api/email', requireDb, require('./routes/email'));
app.use('/api', requireDb, attachUser, auditHttpMutations);
app.use('/api/reports', requireDb, require('./routes/reports'));
app.use('/api/logs', requireDb, require('./routes/logs'));
app.use('/api/contacts', requireDb, require('./routes/contacts'));
app.use('/api/actions', requireDb, require('./routes/actions'));
// The command palette (⌘K): search across every record, and "Ask" — plain English
// turned into proposed actions the user confirms. Both only read.
app.use('/api/search', requireDb, require('./routes/search'));
app.use('/api/command', requireDb, require('./routes/command'));
app.use('/api/notifications', requireDb, require('./routes/notifications'));
app.use('/api/pulse', requireDb, require('./routes/pulse'));
app.use('/api/runs', requireDb, require('./routes/runs'));
app.use('/api/replies', requireDb, require('./routes/replies'));
app.use('/api/templates', requireDb, require('./routes/templates'));
app.use('/api/settings', requireDb, require('./routes/settings'));
app.use('/api/jobs', requireDb, require('./routes/jobs'));
app.use('/api/leads', requireDb, require('./routes/leads'));
// Leads sources beyond the harvester: Paste text, HN "Who is hiring?", hiring posts.
app.use('/api/sources', requireDb, require('./routes/sources'));
// Discover tab: people found at a company, with guessed work emails. A
// separate store from Lead (the LinkedIn posts board) — see models/Prospect.js.
app.use('/api/prospects', requireDb, require('./routes/prospects'));
// Recruiters tab: recruiters the job platforms named → outreach (directly, or via
// Discover when only a name is known). See routes/recruiters.js.
app.use('/api/recruiters', requireDb, require('./routes/recruiters'));
// Company pages: one company across every module (read-only, lib/companyView.js).
app.use('/api/companies', requireDb, require('./routes/companies'));
app.use('/api/scrapes', requireDb, require('./routes/scrapes'));
// Job platforms. Naukri keeps its own path; every platform (Naukri included)
// is also reachable at /api/p/<id>/…, served by the same router with the
// platform set on the request. An unknown id is a 404, not a fall-through.
const withPlatform = (fixed) => (req, res, next) => {
  const p = fixed || req.params.platform;
  if (p !== 'all' && !require('./lib/platforms').isPlatform(p)) return res.status(404).json({ error: `Unknown platform: ${p}` });
  req.platform = p;
  next();
};
app.use('/api/naukri', requireDb, withPlatform('naukri'), require('./routes/naukri'));
app.use('/api/p/:platform', requireDb, withPlatform(), require('./routes/naukri'));
// Rule engine: scoring policies assigned to job platforms.
app.use('/api/scoring-policies', requireDb, require('./routes/scoringPolicies'));
// People who actually got back to you. A separate store from Contact/Lead so the
// outreach and apply journeys above are never written to — see models/Interview.js.
app.use('/api/interviews', requireDb, require('./routes/interviews'));
app.use('/api/campaigns', requireDb, require('./routes/campaigns'));
// The floating Action Center: counts and the id lists its workflows start from.
app.use('/api/action-center', requireDb, require('./routes/actionCenter'));
app.use('/api/blocklist', requireDb, require('./routes/blocklist'));
// The user's public profile card (the page itself is routes/publicCard.js).
app.use('/api/profile-card', requireDb, require('./routes/profileCard'));
// First-run setup. Below the /api stack above, so it inherits attachUser and
// the mutation audit log like every other owner-scoped router.
app.use('/api/onboarding', requireDb, require('./routes/onboarding'));
// The browser reporting its own crashes for the admin's Issues tab.
app.use('/api/issues', requireDb, require('./routes/issues'));
// Fleet-wide admin. Mounted BELOW the /api stack so it inherits attachUser and
// auditHttpMutations like everything else — moving it above those would lose the
// audit trail on exactly the routes that most need one.
app.use('/api/admin', requireDb, requireAdmin, require('./routes/admin'));
// The shared Library: other accounts' contact data, so it has its own gate —
// an admin turns it on per account (lib/requireLibraryAccess.js).
app.use('/api/library', requireDb, requireLibraryAccess, require('./routes/library'));
// Jobs from every sharing account (read-only), same gate as the Library.
app.use('/api/shared-jobs', requireDb, requireLibraryAccess, require('./routes/sharedJobs'));

// ── Configure Gmail credentials ────────────────────────────────────────────
app.post('/api/config', requireDb, async (req, res) => {
  const { email, appPassword, name } = req.body;
  if (!email || !appPassword) return res.status(400).json({ error: 'email and appPassword required' });
  if (!credentials.isConfigured()) {
    return res.status(503).json({ error: 'CREDENTIAL_KEY is not set, so a Gmail password cannot be stored safely.' });
  }

  try {
    await new Promise((resolve, reject) => {
      mailer.buildTransporter(email, appPassword).verify(err => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    return res.status(400).json({ error: 'Could not connect. Check email/app password.', detail: err.message });
  }

  try {
    // Persisted against this user, encrypted. It used to live in process memory,
    // which a cron invocation never saw and which every other user's request on
    // the same warm instance did.
    const update = { gmailEmail: email, gmailAppPasswordEnc: credentials.encrypt(appPassword) };
    if (name) update.senderName = name;
    const settings = await Settings.getForUser(req.userId);
    await Settings.updateOne({ _id: settings._id, userId: req.userId }, { $set: update });
    res.json({ ok: true, message: `Connected as ${email}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Bounce parsing ─────────────────────────────────────────────────────────
const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const parseBounces = (raw) => {
  const hits = [];
  const finalRecipientRe = /Final-Recipient:\s*rfc822;\s*<?([^\s>]+)>?/gi;
  let match;
  while ((match = finalRecipientRe.exec(raw)) !== null) {
    const email = match[1].toLowerCase();
    const tail = raw.slice(match.index, match.index + 1000);
    const diagnostic = tail.match(/Diagnostic-Code:\s*(?:smtp|x-[\w-]+);\s*([^\r\n]+(?:\r?\n[ \t]+[^\r\n]+)*)/i);
    const status = tail.match(/Status:\s*([\d.]+)/i);
    const reason = diagnostic
      ? diagnostic[1].split(/\r?\n/).map((line, i) => {
          const trimmed = line.trim();
          return i === 0 ? trimmed : trimmed.replace(/^\d{3}[ -]\d+\.\d+\.\d+\s*/, '');
        }).join(' ').trim()
      : (status ? `SMTP status ${status[1]}` : 'Unknown bounce reason');
    hits.push({ email, reason });
  }

  if (hits.length === 0) {
    const bodyMatch = raw.match(/wasn'?t delivered to\s+([^\s]+@[^\s]+?)\s+because/i);
    if (bodyMatch) {
      const email = bodyMatch[1].replace(/[<>.,]+$/, '').toLowerCase();
      const reasonMatch = raw.match(/because[:\s]+(.{10,300}?)[\r\n]/i);
      hits.push({ email, reason: reasonMatch ? reasonMatch[1].trim() : 'Unknown bounce reason' });
    }
  }
  return hits;
};

const REPLY_SNIPPET_MAX_LEN = 400;

const buildSnippet = (text) => {
  if (!text) return null;
  const lines = text.replace(/<[^>]+>/g, ' ').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('>')) break;
    if (/^on .+wrote:$/i.test(trimmed)) break;
    if (/^-{2,}\s*original message\s*-{2,}$/i.test(trimmed)) break;
    kept.push(line);
  }
  let snippet = kept.join('\n').trim();
  if (!snippet) return null;
  if (snippet.length > REPLY_SNIPPET_MAX_LEN) snippet = snippet.slice(0, REPLY_SNIPPET_MAX_LEN).trim() + '…';
  return snippet;
};

const { syncStars } = require('./lib/mailbox/gmailStar');
const { htmlToText } = require('./lib/discovery/website');
// Strips angle brackets from a raw Message-ID header value.
const cleanMsgId = (id) => (id || '').replace(/^<|>$/g, '') || null;

// Has this exact message already been captured in the contact's thread? Lean
// projections only carry `thread.messageId` here, not the full entries.
// Compared bracket-free on both sides: ids the app records at send time come from
// nodemailer as "<id>", ids captured from the mailbox are stored bare.
const threadHasMessageId = (contact, messageId) =>
  !!messageId && (contact.thread || []).some(t => cleanMsgId(t.messageId) === messageId);

// What tryMatchReply / trySentReply look a contact up by. The scan loads those contacts
// (contacts.ensure) before calling them, so both take the message already parsed.
const refTokensOf = (parsed) => [
  parsed.inReplyTo,
  ...(Array.isArray(parsed.references) ? parsed.references : (parsed.references ? [parsed.references] : [])),
].filter(Boolean).map(t => t.replace(/^<|>$/g, ''));
const fromAddrOf = (parsed) => (parsed.from?.value?.[0]?.address || '').toLowerCase();
const toAddrOf = (parsed) => (parsed.to?.value?.[0]?.address || '').toLowerCase();

// tryMatchReply — uses lean maps loaded for this message; writes via findOneAndUpdate (no doc hydration).
// Runs on every scan regardless of whether the contact already has a prior reply, so an
// ongoing back-and-forth (2nd, 3rd, ... reply) keeps getting captured — de-duped purely on
// message-id so the same inbound message is never appended to `thread` twice.
const tryMatchReply = async (parsed, byMessageId, byEmail, replied, userId) => {
  const fromAddr = fromAddrOf(parsed);
  if (!fromAddr || /mailer-daemon|postmaster/i.test(fromAddr)) return;

  const refTokens = refTokensOf(parsed);

  let contact = null;
  for (const token of refTokens) {
    if (byMessageId.has(token)) { contact = byMessageId.get(token); break; }
  }

  if (!contact) {
    const subject = (parsed.subject || '').trim();
    if (/^(re|automatic reply|auto-?reply|out[ -]of[ -]office)\s*:/i.test(subject)) {
      const candidate = byEmail.get(fromAddr);
      if (candidate && !candidate.messageId && parsed.date && parsed.date > candidate.updatedAt) {
        contact = candidate;
      }
    }
  }

  if (!contact) return;

  const inboundMessageId = cleanMsgId(parsed.messageId);
  if (threadHasMessageId(contact, inboundMessageId)) return; // already captured this exact message

  const repliedAt = parsed.date || new Date();
  // Some senders (web-mail portals, ATS tools) send HTML only — no text/plain part.
  // Keep a readable text version so the Mailbox, the snippet and the classifier get
  // words, not markup. The HTML is still stored as-is.
  const bodyText = parsed.text || htmlToText(parsed.html || '');
  const replySnippet = buildSnippet(bodyText);
  const fullBody = bodyText;

  const verdict = await classifyReply({
    subject: parsed.subject, body: fullBody,
    contactEmail: contact.email, contactName: contact.name, userId,
  });
  const { category, reasoning, success, provider } = verdict;

  const threadEntry = {
    direction: 'inbound',
    subject: parsed.subject || '',
    text: bodyText,
    html: parsed.html || '',
    messageId: inboundMessageId,
    inReplyTo: cleanMsgId(parsed.inReplyTo),
    at: repliedAt,
  };

  // Mark in-memory to prevent double-processing (and re-matching by message-id) in the same batch
  contact.thread = [...(contact.thread || []), { messageId: inboundMessageId }];
  if (inboundMessageId) byMessageId.set(inboundMessageId, contact);

  const { action, keepCategory } = actionQueue.onInbound(contact.action, verdict, repliedAt, contact.replyCategory);

  // An out-of-office on top of a live conversation: keep it in the thread, change nothing
  // else — not the category, not the queue, not the "latest reply" the lists show.
  if (keepCategory) {
    await Contact.findOneAndUpdate({ _id: contact._id, userId }, { $push: { thread: threadEntry } });
    return;
  }

  // A reply that comes in after we already sent a follow-up is tracked separately from a
  // reply to the initial email. Once a contact is already `replied`/`follow-up-replied`,
  // later replies keep that status as-is rather than re-deriving it — and so does a status
  // you set by hand after reading them. The new message still reopens the queue item.
  const newStatus = [...KEEP_ON_REPLY, 'replied', 'follow-up-replied'].includes(contact.status)
    ? contact.status
    : (contact.status === 'follow-up-sent' ? 'follow-up-replied' : 'replied');

  contact.status = newStatus;
  contact.action = action;
  contact.replyCategory = success ? category : null;
  contact.lastInboundAt = repliedAt;

  // A new reply always resets replyClassifierOk to false first (this is the "new reply"
  // moment) — it only becomes true if THIS classification attempt actually succeeded. On
  // failure, category/reasoning are left null rather than filled with a fake fallback value,
  // so the UI can tell "not yet classified" apart from a real (if unconfident) verdict.
  await Contact.findOneAndUpdate({ _id: contact._id, userId }, {
    $set: {
      status: newStatus, repliedAt, replySnippet,
      replyRead: false,
      lastInboundAt: repliedAt,
      action,
      replyCategory: success ? category : null,
      replyCategoryReasoning: success ? reasoning : null,
      replyCategorizedAt: success ? new Date() : null,
      classifiedBy: success ? provider : null,
      replyClassifierOk: success,
    },
    $push: {
      statusHistory: { status: newStatus, changedAt: repliedAt, note: newStatus === 'follow-up-replied' ? 'Reply received after follow-up' : 'Reply received' },
      thread: threadEntry,
    },
  });
  replied.push({
    email: contact.email, name: contact.name, repliedAt, snippet: replySnippet, category: success ? category : null,
    // Read by notifyMailboxScan only.
    contactId: String(contact._id), company: contact.company, messageId: inboundMessageId,
    needsYou: action?.state === 'needs-you', unsubscribed: verdict.rule === 'OTHER-2',
  });
};

// Statuses you set by hand after reading a reply. A later message from the same person must
// not quietly undo your triage; it shows up in Needs you instead.
const KEEP_ON_REPLY = ['closed', 'no-openings', 'in-review', 'blocked'];

// trySentReply — matches a message found in the Sent folder (i.e. a reply YOU typed
// directly in Gmail, outside this app) back to a contact via thread message-ids or a
// Re:-subject + recipient-email fallback, and appends it as an outbound thread entry.
// No status change and no classification, but it does answer them: if their latest message
// was waiting on you, the queue item moves to "waiting on them" (lib/actionQueue.js).
// De-duped on message-id, which also naturally skips messages the app already recorded at
// send time (inngest-fns.js), since those already carry the same Message-ID header.
const trySentReply = async (parsed, byMessageId, byEmail, userId) => {
  const toAddr = toAddrOf(parsed);
  if (!toAddr) return;

  const refTokens = refTokensOf(parsed);

  let contact = null;
  for (const token of refTokens) {
    if (byMessageId.has(token)) { contact = byMessageId.get(token); break; }
  }
  if (!contact) {
    const subject = (parsed.subject || '').trim();
    if (/^re\s*:/i.test(subject)) contact = byEmail.get(toAddr) || null;
  }
  if (!contact) return;

  const messageId = cleanMsgId(parsed.messageId);
  if (threadHasMessageId(contact, messageId)) return;

  const threadEntry = {
    direction: 'outbound',
    subject: parsed.subject || '',
    text: parsed.text || '',
    html: parsed.html || '',
    messageId,
    inReplyTo: cleanMsgId(parsed.inReplyTo),
    at: parsed.date || new Date(),
  };

  contact.thread = [...(contact.thread || []), { messageId }];
  if (messageId) byMessageId.set(messageId, contact);

  const at = threadEntry.at;
  const set = {};
  if (!contact.lastOutboundAt || at > new Date(contact.lastOutboundAt)) set.lastOutboundAt = at;
  const moved = actionQueue.onOutbound(contact.action, at, contact.lastInboundAt);
  if (moved) set.action = moved;
  Object.assign(contact, set);

  await Contact.findOneAndUpdate({ _id: contact._id, userId }, {
    ...(Object.keys(set).length ? { $set: set } : {}),
    $push: { thread: threadEntry },
  });
};

// ── Check mailbox ──────────────────────────────────────────────────────────
const BOUNCE_LOOKBACK_DAYS = 7;
const REPLY_LOOKBACK_DAYS = 30;
const BUFFER_MS = 5 * 60 * 1000;
const SLOW_SCAN_MS = 30_000;

// One user's mailbox scan. Extracted from the route so the cron can run it for
// every account: there is no longer a single mailbox to check.
// `sentLookbackDays` widens only the Sent-folder pass — for the one-time catch-up of replies
// you typed in Gmail before the Sent folder was read at all (scripts/backfill-sent-replies.js).
//
// `phase` splits one scan across several calls, each inside Vercel's 60s, for the
// scheduled scan of a mailbox that has gone unchecked for long (lib/mailbox/inngest.js):
//   'inbox'    INBOX and Spam only; returns what it found, stamps nothing
//   'sent'     the Sent folder only
//   'finalize' stamps lastMailboxCheckAt (at carry.startedAt) and sends the
//              notifications for carry.replied / carry.bounced; no backfill, as
//              the full scan skips it after a slow scan too
// No phase is the whole scan, exactly as before.
async function checkMailboxForUser(userId, opts = {}) {
  const sender = await mailer.getSenderFor(userId);
  if (!sender.email || !sender.appPassword) {
    return { ok: false, skipped: 'no_credentials' };
  }

  const lease = await claimMailboxScan(userId);
  if (!lease) return { ok: false, skipped: 'already_running' };
  try {
    return await runMailboxCheck(userId, sender, opts);
  } finally {
    await releaseMailboxScan(userId, lease);
  }
}

// Longer than one 60s function, so a lease outlives the scan that holds it, and
// short enough that one left behind by a killed function frees itself quickly.
const MAILBOX_LEASE_MS = 3 * 60 * 1000;

// The lease's expiry time doubles as its token: release clears only our own.
// A user without a Settings row has no lease to take, and nothing to race.
async function claimMailboxScan(userId) {
  const now = new Date();
  const until = new Date(now.getTime() + MAILBOX_LEASE_MS);
  const claimed = await Settings.findOneAndUpdate(
    { userId, $or: [{ mailboxScanUntil: null }, { mailboxScanUntil: { $lt: now } }] },
    { $set: { mailboxScanUntil: until } },
    { projection: { _id: 1 } },
  );
  if (claimed) return until;
  return (await Settings.exists({ userId })) ? null : 'none';
}

async function releaseMailboxScan(userId, lease) {
  if (lease === 'none') return;
  await Settings.updateOne({ userId, mailboxScanUntil: lease }, { $set: { mailboxScanUntil: null } })
    .catch(err => console.error('[mailbox] lease release failed:', err.message));
}

// `catchUpDays` widens both lookback caps for one scan: the first check after an
// idle pause (lib/idlePause.js), which may follow weeks without any check.
async function runMailboxCheck(userId, sender, { sentLookbackDays = null, phase = null, carry = null, catchUpDays = null } = {}) {
  const settings = await Settings.findOne({ userId: userId }, { 'resume.data': 0 });
  const lastChecked = settings?.lastMailboxCheckAt ?? null;

  const catchUp = Math.min(Number(catchUpDays) || 0, 120);
  const fallbackBounce = new Date(Date.now() - Math.max(BOUNCE_LOOKBACK_DAYS, catchUp) * 24 * 60 * 60 * 1000);
  const fallbackReply  = new Date(Date.now() - Math.max(REPLY_LOOKBACK_DAYS, catchUp)  * 24 * 60 * 60 * 1000);
  const bounceSince = lastChecked
    ? new Date(Math.max(lastChecked.getTime() - BUFFER_MS, fallbackBounce.getTime()))
    : fallbackBounce;
  const replySince = lastChecked
    ? new Date(Math.max(lastChecked.getTime() - BUFFER_MS, fallbackReply.getTime()))
    : fallbackReply;

  const sentSince = sentLookbackDays
    ? new Date(Date.now() - sentLookbackDays * 24 * 60 * 60 * 1000)
    : replySince;

  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true,
    auth: { user: sender.email, pass: sender.appPassword },
    logger: false,
  });
  // A dropped connection (socket timeout) is emitted as an 'error' event; with no
  // listener Node kills the whole process. The command in flight rejects anyway,
  // so the scan still fails normally and reports it.
  client.on('error', (err) => console.error(`[mailbox] IMAP connection error for user ${userId}: ${err.message}`));

  let scanned = 0;
  const bounced = [];
  const replied = [];

  // byEmailAll: for bounce matching (any status)
  // byEmail + byMessageId: for reply/sent matching — any contact that has ever been emailed
  // or replied, or has any thread activity. Deliberately NOT keyed off `status`: you can
  // manually re-triage a replied contact to closed/no-openings/in-review after reading it,
  // which would otherwise silently stop the scanner from noticing any further reply from
  // them. `lastSentAt`/`repliedAt` never get touched by that manual triage.
  // Filled on demand: contacts.ensure() loads the contacts holding the given addresses and
  // message ids, ahead of the lookups that need them (lib/mailboxContacts.js).
  const contacts = createContactIndex(Contact, userId);
  const { byEmailAll, byEmail, byMessageId } = contacts;

  // IMAP SINCE is a date, not a time, so every 5-minute tick matches all of today's mail —
  // and downloading every one of those in full is what pushed a scan towards Vercel's 60s
  // cap. So first read only the envelope and the References header (a few hundred bytes),
  // and download a message in full only if it could matter: a bounce, a message not yet
  // captured that threads onto one of ours, or mail from/to someone we've emailed.
  const knownRef = (ids) => ids.some(id => byMessageId.has(id));
  const refsOf = (msg) => {
    const header = msg.headers ? msg.headers.toString('utf8') : '';
    const ids = (header.match(/<[^>]+>/g) || []).map(cleanMsgId);
    if (msg.envelope?.inReplyTo) ids.push(cleanMsgId(msg.envelope.inReplyTo));
    return ids.filter(Boolean);
  };
  const alreadyCaptured = (msg) => byMessageId.has(cleanMsgId(msg.envelope?.messageId));
  const addr = (list) => (list?.[0]?.address || '').toLowerCase();
  const candidates = async (uids, keep) => {
    if (!uids.length) return [];
    const msgs = [];
    // Collect first, fetch after: imapflow can't run another command inside a fetch loop.
    for await (const msg of client.fetch(uids, { uid: true, envelope: true, headers: ['references'] }, { uid: true })) {
      msgs.push(msg);
    }
    // Load the contacts every key `keep` can look up, then decide.
    await contacts.ensure({
      emails: msgs.flatMap(m => [addr(m.envelope?.from), addr(m.envelope?.to)]),
      messageIds: msgs.flatMap(m => [cleanMsgId(m.envelope?.messageId), ...refsOf(m)]),
    });
    return msgs.filter(keep).map(m => m.uid);
  };

  const scanMailbox = async (mailbox) => {
    let lock;
    try { lock = await client.getMailboxLock(mailbox); } catch (_) { return; }
    try {
      const [reportUids, daemonUids, postmasterUids, replyUids] = await Promise.all([
        client.search({ since: bounceSince, header: { 'content-type': 'multipart/report' } }, { uid: true }),
        client.search({ since: bounceSince, from: 'mailer-daemon' }, { uid: true }),
        client.search({ since: bounceSince, from: 'postmaster' }, { uid: true }),
        client.search({ since: replySince }, { uid: true }),
      ]);
      const bounceUids = new Set([...reportUids, ...daemonUids, ...postmasterUids]);
      const uids = [...new Set([...bounceUids, ...replyUids])];
      scanned += uids.length;

      const wanted = await candidates(uids, (msg) => bounceUids.has(msg.uid) || (
        !alreadyCaptured(msg) && (knownRef(refsOf(msg)) || byEmail.has(addr(msg.envelope?.from)))
      ));

      for (const uid of wanted) {
        const msg = await client.fetchOne(uid, { source: true }, { uid: true });
        if (!msg?.source) continue;
        const raw = msg.source.toString('utf8');
        const hits = parseBounces(raw);

        if (hits.length > 0) {
          await contacts.ensure({ emails: hits.map(h => h.email.toLowerCase()) });
          for (const { email, reason } of hits) {
            const existing = byEmailAll.get(email.toLowerCase());
            if (!existing) continue;

            if (existing.status !== 'bounced') {
              existing.status = 'bounced'; // in-memory: prevents double-processing
              await Contact.findOneAndUpdate({ _id: existing._id, userId: userId }, {
                $set: { status: 'bounced', bounceReason: reason },
                $push: { statusHistory: { status: 'bounced', changedAt: new Date(), note: reason || 'Bounce detected' } },
              });
              bounced.push({ email: existing.email, name: existing.name, reason });
            } else if (reason !== existing.bounceReason && reason.length > (existing.bounceReason || '').length) {
              existing.bounceReason = reason;
              await Contact.findOneAndUpdate({ _id: existing._id, userId: userId }, { bounceReason: reason });
            }
          }
          continue;
        }

        const parsed = await simpleParser(raw);
        await contacts.ensure({ emails: [fromAddrOf(parsed)], messageIds: refTokensOf(parsed) });
        await tryMatchReply(parsed, byMessageId, byEmail, replied, userId);
      }
    } finally {
      lock.release();
    }
  };

  // Scans the Sent folder for replies you typed directly in Gmail (not through this app), so
  // the thread view has your side of the conversation too — and so answering someone in
  // Gmail moves them out of Needs you. Messages the app sent are skipped by message-id.
  const scanSentMailbox = async (mailbox) => {
    let lock;
    try { lock = await client.getMailboxLock(mailbox); } catch (_) { return; }
    try {
      const uids = await client.search({ since: sentSince }, { uid: true });
      scanned += uids.length;
      // Matching by address alone needs a "Re:" subject in trySentReply, so only those are
      // worth downloading — the rest of the mail you sent a contact is your own cold sends.
      const wanted = await candidates(uids, (msg) =>
        !alreadyCaptured(msg) && (knownRef(refsOf(msg))
          || (byEmail.has(addr(msg.envelope?.to)) && /^re\s*:/i.test((msg.envelope?.subject || '').trim())))
      );
      for (const uid of wanted) {
        const msg = await client.fetchOne(uid, { source: true }, { uid: true });
        if (!msg?.source) continue;
        const parsed = await simpleParser(msg.source.toString('utf8'));
        await contacts.ensure({ emails: [toAddrOf(parsed)], messageIds: refTokensOf(parsed) });
        await trySentReply(parsed, byMessageId, byEmail, userId);
      }
    } finally {
      lock.release();
    }
  };

  // Gmail's folder names depend on the account's language ("[Gmail]/Sent Mail",
  // "[Gmail]/Gesendet", ...). The special-use flag is the same everywhere. This used to be
  // the literal '[Gmail]/Sent', which doesn't exist, and the lock failure was swallowed — so
  // replies typed in Gmail were never captured.
  const specialFolder = (boxes, flag, fallback) => {
    const hit = boxes.find(b => b.specialUse === flag);
    if (hit) return hit.path;
    console.warn(`[mailbox] no ${flag} folder found for user ${userId}; trying ${fallback}`);
    return fallback;
  };

  const scanStartedAt = Date.now();
  const doInbox = !phase || phase === 'inbox';
  const doSent = !phase || phase === 'sent';
  if (doInbox || doSent) {
    try {
      await client.connect();
      const boxes = await client.list();
      if (doInbox) {
        for (const mailbox of ['INBOX', specialFolder(boxes, '\\Junk', '[Gmail]/Spam')]) {
          await scanMailbox(mailbox);
        }
      }
      if (doSent) await scanSentMailbox(specialFolder(boxes, '\\Sent', '[Gmail]/Sent Mail'));
      // Gmail stars ↔ Mailbox "important". Best-effort: a failure here must not fail the scan.
      if (doInbox) {
        try {
          const stars = await syncStars(client, boxes, userId);
          if (stars.starred || stars.unstarred || stars.retried) console.log(`[mailbox] stars for user ${userId}:`, stars);
        } catch (err) {
          console.error(`[mailbox] star sync failed for user ${userId}: ${err.message}`);
        }
      }
    } catch (err) {
      throw new Error(`IMAP check failed: ${err.message}`);
    } finally {
      try { await client.logout(); } catch (_) {}
    }
  }
  if (phase === 'inbox' || phase === 'sent') {
    return { ok: true, phase, scanned, bounced, replied, startedAt: new Date(scanStartedAt) };
  }
  if (phase === 'finalize') {
    bounced.push(...(carry?.bounced || []));
    replied.push(...(carry?.replied || []));
    scanned += Number(carry?.scanned) || 0;
  }

  // The phased scan stamps the time it STARTED: mail that arrived while it ran
  // stays inside the next scan's window.
  const checkedAt = phase === 'finalize' && carry?.startedAt ? new Date(carry.startedAt) : new Date();
  await Settings.findOneAndUpdate({ userId: userId }, { lastMailboxCheckAt: checkedAt });

  // In-app notifications for what this scan found. Awaited, not fired and forgotten: on
  // Vercel the function can be frozen once it returns, which would drop the writes.
  // Neither call throws.
  // The high-bounce check needs every bounced contact, not just the ones this scan looked up.
  // The scan's own changes are already written, so the database has them too.
  const bouncedNow = bounced.length
    ? await Contact.find({ userId, deleted: { $ne: true }, status: 'bounced' }, { _id: 1, status: 1 }).lean()
    : [];
  await notifyMailboxScan(userId, { replied, bounced, contacts: bouncedNow });
  await notifyInterviewsDue(userId);

  // Drains the legacy thread/classification backfill in the background, piggybacking on this
  // cron so the "Backfill now" button on Mailbox is a manual override, not the only way it
  // ever runs. One bounded batch per 5-minute tick keeps this well under the function timeout;
  // best-effort — a failure here (e.g. a classifier rate limit) must not fail the mailbox check.
  // Skipped when the scan itself was slow: the backfill has a 20s budget of its own, and the
  // two together must stay under the function's 60s cap. The next tick picks it up.
  let backfill = null;
  if (phase === 'finalize' || Date.now() - scanStartedAt > SLOW_SCAN_MS) {
    backfill = { skipped: 'slow_scan' };
  } else {
    try {
      backfill = await runBackfillBatch(20, userId);
    } catch (err) {
      backfill = { error: err.message };
    }
  }

  return { ok: true, scanned, bounced, replied, lastCheckedAt: phase === 'finalize' ? checkedAt : new Date(), backfill };
}

// routes/admin.js runs one account's scan from the user drawer; handed over
// here because requiring server.js from a router would be circular.
app.locals.checkMailboxForUser = checkMailboxForUser;

// ── Idle pause (lib/idlePause.js) ───────────────────────────────────────────
// What is paused, for the popover. Only the signed-in person's own account.
app.get('/api/account/idle-pause', requireDb, async (req, res) => {
  try {
    if (!req.session) return res.status(401).json({ error: 'Sign in first' });
    const u = await User.findById(req.userId, { idlePausedAt: 1 }).lean();
    if (!u || !u.idlePausedAt) return res.json({ paused: false });
    const summary = await idlePause.pauseSummary(req.userId, { paused: true });
    res.json({
      paused: true,
      pausedAt: u.idlePausedAt,
      // Roughly the last visit: this visit has already moved lastActiveAt, and
      // the sweep pauses on the day the 15 days run out.
      awaySince: new Date(new Date(u.idlePausedAt).getTime() - idlePause.IDLE_PAUSE_DAYS * idlePause.DAY_MS),
      lines: idlePause.summaryLines(summary),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Continue: restarts everything the idle pause held, and catches up the mailbox
// for the whole time it went unchecked (the normal scan looks back 7/30 days).
app.post('/api/account/resume-automations', requireDb, async (req, res) => {
  try {
    if (!req.session) return res.status(401).json({ error: 'Sign in first' });
    const r = await idlePause.resumeIdleUser(req.userId);
    if (!r) return res.json({ ok: true, resumed: false });
    const s = await Settings.findOne({ userId: req.userId }, { gmailAppPasswordEnc: 1, lastMailboxCheckAt: 1 }).lean();
    if (s && s.gmailAppPasswordEnc) {
      const from = s.lastMailboxCheckAt ? new Date(s.lastMailboxCheckAt) : r.pausedAt;
      const catchUpDays = Math.ceil((Date.now() - new Date(from).getTime()) / idlePause.DAY_MS) + 1;
      await inngest.send({ name: 'mailbox/check.user', data: { userId: String(req.userId), phased: true, catchUpDays } })
        .catch(err => console.error('[idle-pause] catch-up mailbox check not queued:', err.message));
    }
    await notify(req.userId, {
      type: 'automations.resumed', title: 'Automations restarted',
      body: 'Campaigns, job-site runs and mailbox checks are back on.', link: '/campaigns',
      dedupeKey: `automations.resumed:${new Date(r.pausedAt).toISOString()}`,
    }).catch(() => {});
    res.json({ ok: true, resumed: true, jobs: r.jobs, jobsNoCredentials: r.jobsNoCredentials });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/check-mailbox
// A signed-in person checks their own mailbox. The cron has no session, so it
// sweeps every account, longest-unchecked first, within a time budget — Vercel
// kills the function at 60s and a killed sweep reports nothing at all.
app.post('/api/check-mailbox', requireDb, async (req, res) => {
  try {
    if (!req.isCron) {
      const result = await checkMailboxForUser(req.userId);
      if (result.skipped === 'no_credentials') {
        return res.status(400).json({ error: 'Not configured. Set up Gmail first.' });
      }
      if (result.skipped === 'already_running') {
        return res.status(409).json({ error: 'A mailbox check is already running. Try again in a minute.' });
      }
      return res.json(result);
    }

    // Measured: a single mailbox scan takes ~50s against a real Gmail account,
    // and Vercel kills the function at 60s. The budget can only stop the loop
    // STARTING another account, never interrupt one in flight, so it is set well
    // below the cost of one scan: in practice a tick handles one account and
    // defers the rest to the next tick, oldest-first so nobody is starved.
    // More than a handful of accounts needs the Inngest fan-out (one event per
    // user, workers in parallel) rather than this serial sweep.
    const userIds = await usersByStaleness('lastMailboxCheckAt');
    const report = await runForUsers(userIds, checkMailboxForUser, { budget: deadline(25_000), area: 'mailbox' });
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Send single email (legacy — kept for step3 fallback) ──────────────────
app.post('/api/send', requireDb, requireOnboarded, async (req, res) => {
  const { to, subject, body, attachResume } = req.body;
  if (!to || !subject || !body) return res.status(400).json({ error: 'to, subject, body are required' });

  try {
    const sender = await mailer.getTransporterFor(req.userId);
    if (!sender) return res.status(400).json({ error: 'Not configured. Set up Gmail first.' });
    const attachments = await mailer.getResumeAttachment(attachResume, req.userId);
    const info = await sender.transporter.sendMail({
      from: `"${sender.name}" <${sender.email}>`,
      to, subject, text: body,
      ...(attachments ? { attachments } : {}),
    });
    res.json({ ok: true, messageId: info.messageId || null });
  } catch (err) {
    res.status(500).json({ error: err.message, code: err.responseCode || err.code || null });
  }
});

// ── Status ──────────────────────────────────────────────────────────────────
app.get('/api/status', requireDb, async (req, res) => {
  try {
    const sender = await mailer.getSenderFor(req.userId);
    res.json({ configured: !!(sender.email && sender.appPassword), email: sender.email, name: sender.name });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Global error handler — catches unhandled throws in any route ─────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[unhandled]', err.message);
  res.locals.issueError = err;   // gives the Issues tab the stack trace
  if (!res.headersSent) res.status(500).json({ error: err.message || 'Internal server error' });
});

// Export for Vercel (serverless). On Vercel, ensureDb() is called lazily per-request via the
// middleware above; the listen block below runs locally and on the VM (cw web).
module.exports = app;
module.exports.checkMailboxForUser = checkMailboxForUser;

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  ensureDb()
    .catch(err => console.error('❌  MongoDB connection error:', err.message))
    .finally(() => {
      const server = app.listen(PORT, () => {
        console.log(`\n✅  Outreach server running at http://localhost:${PORT}`);
        console.log(`   Open http://localhost:${PORT} in your browser\n`);
      });
      // A deploy restarts the container (SIGTERM). Let in-flight requests finish
      // first: an Inngest step cut off after its email went out but before it
      // answered would be retried, and that email sent twice. Docker's stop
      // timeout (30 s, set by cw web) is the hard ceiling.
      process.once('SIGTERM', () => {
        console.log('SIGTERM: finishing in-flight requests');
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 25000).unref();
      });
    });
}

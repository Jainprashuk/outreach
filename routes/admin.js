/**
 * Fleet-wide admin.
 *
 * THIS IS THE ONLY FILE IN THE CODEBASE THAT QUERIES ACROSS USERS. Every other
 * route filters `{ userId: req.userId }`, and that convention is what keeps
 * accounts apart. Two invariants make the exception safe, and
 * scripts/test-admin-isolation.js asserts both:
 *
 *   1. The whole router sits behind requireAdmin.
 *   2. EVERY LEAF THIS FILE EMITS IS A NUMBER, DATE, BOOLEAN, ENUM KEY, OR A
 *      USER'S OWN EMAIL/NAME. No contact name, no company, no subject line, no
 *      email body, no reply text, no token, no hash. The pipelines below $group
 *      and count; none of them $push a document or $first a text field.
 *
 * Deliberately counts-only: there is no content drill-in or impersonation.
 *
 * ONE EXCEPTION, BY THE OWNER'S CHOICE (2026-10-08): the /issues endpoints at
 * the bottom of this file return raw error text — failed recipients, SMTP
 * replies, stack traces, request bodies — because a failure cannot be
 * diagnosed from a count. Invariant 2 above applies to everything else.
 * Credential-shaped keys are still redacted at write time (lib/issues.js).
 *
 * SECOND EXCEPTION, SAME CHOICE, SAME DAY: the /ai-calls endpoints (the Gemini
 * logs tab) return every AI provider request in full — prompts carry reply
 * bodies, conversation transcripts and reply profiles; outputs carry the
 * model's verdicts and drafts. Written by lib/aiCallLog.js, kept 30 days.
 *
 * PER-USER VIEW AND ACTIONS (2026-10-13, owner's choice: numbers only). The
 * /users/:id/analytics endpoint is one account's analytics with every content
 * field stripped by sanitizeForAdmin() — invariant 2 still holds. The per-user
 * actions (pause/resume sending, send a lifecycle email now, check mailbox)
 * act on that account and answer with counts.
 *
 * THIRD EXCEPTION (2026-10-21, owner's choice): POST /users/:id/cloud-worker
 * answers with a freshly issued worker token, ONCE, so the admin can paste it
 * into the cloud VM that runs that account's job-platform workers
 * (deploy/cloud-worker/cw). Only the hash is stored; the token is never readable
 * again, from here or anywhere.
 *
 * FOURTH EXCEPTION (2026-10-25, owner's choice): /platform-runs lists recent
 * job-platform run metadata across accounts (account email, enum status/type,
 * dates, and numeric results only). It never returns job text or raw errors.
 * Its fail-stale action only changes status for runs with no progress for 30
 * minutes and returns the count changed.
 */
const express = require('express');
const mongoose = require('mongoose');

const User = require('../models/User');
const Session = require('../models/Session');
const Settings = require('../models/Settings');
const aiKeys = require('../lib/ai/keys');
const Template = require('../models/Template');
const Contact = require('../models/Contact');
const Campaign = require('../models/Campaign');
const Lead = require('../models/Lead');
const ScrapeRun = require('../models/ScrapeRun');
const NaukriRun = require('../models/NaukriRun');
const SendJob = require('../models/SendJob');
const Interview = require('../models/Interview');
const ActivityLog = require('../models/ActivityLog');
const LoginCode = require('../models/LoginCode');
const AccessRequest = require('../models/AccessRequest');
const Issue = require('../models/Issue');
const AiCall = require('../models/AiCall');
const CronBeat = require('../models/CronBeat');
const { notifyStalledCrons } = require('../lib/cronBeat');
const { buildTimeline, istDateKey, DAILY_SEND_CAP } = require('../lib/campaignRunner');
const { destroyAllForUser } = require('../lib/session');
const { APP, hasApp, inApp } = require('../lib/apps');
const { issueWorkerToken, revokeWorkerToken } = require('../lib/workerAuth');
const { logEvent } = require('../lib/activityLog');
const { sendAccessApproved } = require('../lib/emailOtp');
const { ONBOARDING_VERSION, checkReadiness } = require('../lib/onboarding');
const LifecycleEmail = require('../models/LifecycleEmail');
const { getLifecycleConfig, getLifecycleConfigWithHistory, setLifecycleSwitch } = require('../lib/lifecycle/config');
const { forecast, masterOnConfig } = require('../lib/lifecycle/forecast');
const { TYPES, TYPE_KEYS, isType, MANUAL_EMAILS_PER_DAY } = require('../lib/lifecycle/types');
const { buildMessage, deliver } = require('../lib/lifecycle/deliver');
const { USER_FIELDS } = require('../lib/lifecycle/candidates');
const systemMail = require('../lib/systemMail');
const { buildReportStats } = require('../lib/reportStats');
const { discoverAnalytics } = require('../lib/prospectAnalytics');
const { naukriAnalytics } = require('../lib/naukriAnalytics');
const { failStaleNaukriRuns } = require('../lib/staleNaukriRuns');
const { istMidnight, resolvePeriod, labelFor } = require('../lib/reportPeriod');
const { pauseAllForUser, resumeAllForUser, adminPausedCounts } = require('../lib/userSending');
const idlePause = require('../lib/idlePause');
const unsubscribe = require('../lib/lifecycle/unsubscribe');
const { platformOfDoc, labelOf: platformLabel } = require('../lib/platforms');

const router = express.Router();

const id = (v) => (v == null ? null : String(v));

/**
 * Count documents per user, broken down by one enum field, in a single pass.
 *
 * The two-stage $group into $arrayToObject is deliberate: it survives an enum
 * gaining a value without anyone editing this file, which a dozen hand-written
 * $cond branches would not.
 *
 * `deleted: { $ne: true }` is safe on collections that have no such field — a
 * missing field is not equal to true.
 *
 * NOTE: $arrayToObject throws if a key contains a dot or starts with $. None of
 * the five enums used here do, and $ifNull covers null, but an enum that ever
 * grows free-form values would take this endpoint down with it.
 */
const countByUserAnd = (Model, field, extraInner = {}, extraOuter = {}) => Model.aggregate([
  { $match: { deleted: { $ne: true } } },   // DELIBERATELY UNSCOPED — see file header
  { $group: {
    _id: { u: '$userId', k: { $ifNull: [`$${field}`, 'unknown'] } },
    n: { $sum: 1 },
    ...extraInner,
  } },
  { $group: {
    _id: '$_id.u',
    total: { $sum: '$n' },
    rows: { $push: { k: '$_id.k', v: '$n' } },
    ...extraOuter,
  } },
  { $project: {
    _id: 1, total: 1, by: { $arrayToObject: '$rows' },
    ...Object.fromEntries(Object.keys(extraOuter).map(k => [k, 1])),
  } },
]);

const byUser = (rows) => new Map(rows.map(r => [id(r._id), r]));

/**
 * GET /api/admin/users
 *
 * One read for the whole dashboard. The fleet totals are a fold over the
 * per-user rows, so a separate overview endpoint would double the cost for no
 * extra information.
 *
 * Round trips are constant (~11) regardless of how many accounts exist. The
 * obvious alternative — loop the users, query each collection per user — is
 * N×11 round trips through a 5-connection pool, which at 50 accounts is 110
 * serialised waves and will not finish inside the platform's 60s cap.
 */
router.get('/users', async (req, res) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const [
      users, contacts, campaigns, leads, scrapes, sendJobs, interviews,
      templates, settings, sessions, activity, series, signups,
    ] = await Promise.all([
      // The ONLY source of identity in this file, and the only place a string
      // leaves it. .lean() BYPASSES the toJSON transform in models/User.js, so
      // the token hashes are NOT stripped for us — they are projected in here
      // purely to become booleans, and must never reach the response.
      // Outreach's accounts only — Clientline-only ones belong to the admin app.
      User.find(inApp(), {
        email: 1, name: 1, createdAt: 1, lastLoginAt: 1, isAdmin: 1, status: 1,
        onboarding: 1, workerTokenHash: 1, shareTokenHash: 1, libraryAccess: 1, libraryOptOut: 1,
        lastActiveAt: 1, emailOptOut: 1, emailBlockedByAdmin: 1, aiOwnerFallback: 1, cloudScreenUrl: 1, cloudConsentAt: 1, idlePausedAt: 1,
      }).sort({ createdAt: 1 }).lean(),

      countByUserAnd(Contact, 'status',
        {
          // Two traps live in these three lines.
          //
          // $sum, NOT $max: $max collapses each status group to a 0/1 flag, and
          // summing the group's SIZE against that flag counts every contact in
          // any group containing a single sent one.
          //
          // And $ifNull is load-bearing. In aggregation a MISSING field is
          // undefined, which does NOT equal null — so a bare
          // `$ne: ['$lastSentAt', null]` counts every contact that has never
          // had the field at all. That is the opposite of the query language,
          // where `{ lastSentAt: { $ne: null } }` excludes missing too, and the
          // mismatch is silent: it just inflates the number.
          sent: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$lastSentAt', null] }, null] }, 1, 0] } },
          replied: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$repliedAt', null] }, null] }, 1, 0] } },
          followedUp: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$followUpSentAt', null] }, null] }, 1, 0] } },
          lastSentAt: { $max: '$lastSentAt' },
        },
        {
          everSent: { $sum: '$sent' },
          everReplied: { $sum: '$replied' },
          everFollowedUp: { $sum: '$followedUp' },
          lastSentAt: { $max: '$lastSentAt' },
        }),
      countByUserAnd(Campaign, 'status'),
      countByUserAnd(Lead, 'applyStatus'),
      countByUserAnd(ScrapeRun, 'status', { last: { $max: '$createdAt' } }, { lastRunAt: { $max: '$last' } }),
      countByUserAnd(SendJob, 'status'),
      countByUserAnd(Interview, 'status'),

      Template.aggregate([{ $group: { _id: '$userId', total: { $sum: 1 } } }]),

      // Health, never content. resume.filename is tested but never returned,
      // and resume.data is never touched — pulling those Buffers fleet-wide
      // would be catastrophic on a small instance.
      Settings.aggregate([
        { $group: {
          _id: '$userId',
          // > 1 means the unique index on userId is missing. A live alarm for
          // the duplicate-Settings bug, surfaced where someone will see it.
          docs: { $sum: 1 },
          hasGmail: { $max: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$gmailAppPasswordEnc', ''] } }, 0] }, 1, 0] } },
          hasResume: { $max: { $cond: [{ $ifNull: ['$resume.filename', false] }, 1, 0] } },
          // How many of their own AI keys are saved (0–3) — a count, never a key.
          aiKeyCount: { $max: { $add: ['geminiEnc', 'groqEnc', 'cerebrasEnc'].map(f =>
            ({ $cond: [{ $gt: [{ $strLenCP: { $ifNull: [`$aiKeys.${f}`, ''] } }, 0] }, 1, 0] })) } },
          lastMailboxCheckAt: { $max: '$lastMailboxCheckAt' },
        } },
      ]),

      Session.aggregate([
        { $match: { app: APP, expiresAt: { $gt: new Date() } } },
        { $group: { _id: '$userId', active: { $sum: 1 }, newest: { $max: '$createdAt' } } },
      ]),

      ActivityLog.aggregate([
        { $facet: {
          all: [{ $group: { _id: '$userId', events: { $sum: 1 }, lastEventAt: { $max: '$createdAt' } } }],
          recent: [{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$userId', events: { $sum: 1 } } }],
        } },
      ]),

      // Fleet trend: every send and reply in the window, from statusHistory —
      // the same events lib/reportStats.js counts, so a follow-up no longer hides
      // the first send it overwrote in lastSentAt. Only contacts with history in
      // the window are unwound, which keeps this bounded by recent activity.
      Contact.aggregate([
        { $match: { deleted: { $ne: true }, statusHistory: { $elemMatch: { changedAt: { $gte: since } } } } },
        { $project: { statusHistory: { status: 1, changedAt: 1 } } },
        { $unwind: '$statusHistory' },
        { $match: {
          'statusHistory.changedAt': { $gte: since },
          'statusHistory.status': { $in: ['sent', 'follow-up-sent', 'replied', 'follow-up-replied'] },
        } },
        { $group: {
          _id: {
            k: { $cond: [{ $in: ['$statusHistory.status', ['sent', 'follow-up-sent']] }, 'sent', 'replied'] },
            d: { $dateToString: { format: '%Y-%m-%d', date: '$statusHistory.changedAt', timezone: 'Asia/Kolkata' } },
          },
          n: { $sum: 1 },
        } },
        { $group: { _id: null, rows: { $push: { k: '$_id.k', _id: '$_id.d', n: '$n' } } } },
        { $project: {
          sent: { $filter: { input: '$rows', cond: { $eq: ['$$this.k', 'sent'] } } },
          replied: { $filter: { input: '$rows', cond: { $eq: ['$$this.k', 'replied'] } } },
        } },
      ]),

      User.aggregate([
        { $match: inApp() },
        { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: 'Asia/Kolkata' } }, n: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
    ]);

    // Folded into this response rather than left to a second request, so the
    // dashboard cannot render without showing that somebody is waiting.
    const pendingRequests = await AccessRequest.countDocuments({ status: 'pending', app: APP });

    const cMap = byUser(contacts), kMap = byUser(campaigns), lMap = byUser(leads);
    const rMap = byUser(scrapes), jMap = byUser(sendJobs), iMap = byUser(interviews);
    const tMap = byUser(templates), sMap = byUser(settings), zMap = byUser(sessions);
    const aMap = byUser(activity[0]?.all || []), aRecent = byUser(activity[0]?.recent || []);

    const blank = { total: 0, by: {} };
    const buildRow = (key, base) => ({
      ...base,
      contacts: {
        ...(cMap.get(key) || blank),
        everSent: (cMap.get(key) || {}).everSent || 0,
        everReplied: (cMap.get(key) || {}).everReplied || 0,
        everFollowedUp: (cMap.get(key) || {}).everFollowedUp || 0,
        lastSentAt: (cMap.get(key) || {}).lastSentAt || null,
      },
      campaigns: kMap.get(key) || blank,
      leads: lMap.get(key) || blank,
      scrapes: { ...(rMap.get(key) || blank), lastRunAt: (rMap.get(key) || {}).lastRunAt || null },
      sendJobs: jMap.get(key) || blank,
      interviews: iMap.get(key) || blank,
      activity: {
        events: (aMap.get(key) || {}).events || 0,
        events30d: (aRecent.get(key) || {}).events || 0,
        lastEventAt: (aMap.get(key) || {}).lastEventAt || null,
      },
    });

    const rows = users.map((u) => {
      const key = id(u._id);
      const set = sMap.get(key) || {};
      return buildRow(key, {
        id: key,
        email: u.email,
        name: u.name || '',
        isAdmin: u.isAdmin === true,
        // Booleans only: can they see the shared Library, and do they share into it.
        libraryAccess: u.libraryAccess === true,
        librarySharing: u.libraryOptOut !== true,
        // May this account run on the owner's AI keys when it has none (lib/ai/keys.js).
        aiOwnerFallback: u.aiOwnerFallback === true,
        // Admin-set link to their browser on the cloud VM; null = their own computer.
        cloudScreenUrl: u.cloudScreenUrl || null,
        // When they agreed to their logins living on the VM; null = not yet.
        cloudConsentAt: u.cloudConsentAt || null,
        status: u.status || 'active',
        createdAt: u.createdAt || null,
        lastLoginAt: u.lastLoginAt || null,
        lastActiveAt: u.lastActiveAt || null,
        // Set while the idle pause holds their automations (lib/idlePause.js).
        idlePausedAt: u.idlePausedAt || null,
        // Enum keys only: which email types are off for this account, and why.
        emails: {
          blockedByAdmin: (u.emailBlockedByAdmin || []).filter(isType),
          optOut: u.emailOptOut || [],
        },
        activeSessions: (zMap.get(key) || {}).active || 0,
        onboarding: {
          completedAt: (u.onboarding && u.onboarding.completedAt) || null,
          step: (u.onboarding && u.onboarding.step) || 0,
          skipped: (u.onboarding && u.onboarding.skipped) || [],
          current: (u.onboarding && (u.onboarding.version || 0) >= ONBOARDING_VERSION),
        },
        config: {
          hasGmail: !!set.hasGmail,
          hasResume: !!set.hasResume,
          aiKeyCount: set.aiKeyCount || 0,
          settingsDocs: set.docs || 0,
          templates: (tMap.get(key) || {}).total || 0,
          // Mapped to booleans and the hashes dropped in the same breath. This
          // is the single most likely leak in the file.
          hasWorkerToken: typeof u.workerTokenHash === 'string',
          hasShareToken: typeof u.shareTokenHash === 'string',
          lastMailboxCheckAt: set.lastMailboxCheckAt || null,
        },
      });
    });

    // Documents whose userId is null predate the multi-tenant backfill. They
    // belong to nobody and are invisible to every account, so they are surfaced
    // here rather than silently dropped from the totals.
    const orphan = buildRow('null', { id: null, email: '(unassigned)', name: '', isAdmin: false, status: 'n/a' });
    const hasOrphans = ['contacts', 'campaigns', 'leads', 'scrapes', 'sendJobs', 'interviews']
      .some(k => (orphan[k] || {}).total > 0);

    const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
    const everSent = sum(r => r.contacts.everSent);
    const everReplied = sum(r => r.contacts.everReplied);

    const days_ = new Map();
    for (const d of (series[0]?.sent || [])) days_.set(d._id, { day: d._id, sent: d.n, replied: 0 });
    for (const d of (series[0]?.replied || [])) {
      const row = days_.get(d._id) || { day: d._id, sent: 0, replied: 0 };
      row.replied = d.n; days_.set(d._id, row);
    }

    // The cross-tenant READ is the sensitive operation here, and
    // auditHttpMutations only logs mutations. Throttled to one row per admin per
    // ten minutes so a dashboard left open does not flood the activity log.
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    const recentRead = await ActivityLog.findOne({
      userId: req.userId, category: 'admin', action: 'read-fleet',
      createdAt: { $gt: tenMinutesAgo },
    }, { _id: 1 }).lean();
    if (!recentRead) {
      logEvent({
        userId: req.userId, category: 'admin', action: 'read-fleet',
        message: `Viewed fleet-wide totals for ${rows.length} account(s)`,
        meta: { accounts: rows.length, days },
      }).catch(() => {});
    }

    res.json({
      generatedAt: new Date(),
      days,
      users: rows,
      unassigned: hasOrphans ? orphan : null,
      totals: {
        users: rows.length,
        active: rows.filter(r => r.status === 'active').length,
        invited: rows.filter(r => r.status === 'invited').length,
        disabled: rows.filter(r => r.status === 'disabled').length,
        onboarded: rows.filter(r => r.onboarding.completedAt).length,
        withGmail: rows.filter(r => r.config.hasGmail).length,
        contacts: sum(r => r.contacts.total),
        everSent,
        everReplied,
        replyRate: everSent ? Math.round((everReplied / everSent) * 1000) / 10 : 0,
        leads: sum(r => r.leads.total),
        campaigns: sum(r => r.campaigns.total),
        interviews: sum(r => r.interviews.total),
        activeSessions: sum(r => r.activeSessions),
        scrapeFailures: sum(r => (r.scrapes.by || {}).failed || 0),
        duplicateSettings: rows.filter(r => r.config.settingsDocs > 1).length,
        pendingRequests,
      },
      series: [...days_.values()].sort((a, b) => a.day.localeCompare(b.day)),
      signups: signups.map(s => ({ month: s._id, n: s.n })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Where the live container-log page lives (Dozzle on the VM, `cw logs-ui on`).
 *  Env-driven so the public bundle carries no host and other deployments can
 *  leave it unset. The page has its own Cloudflare Access login. */
router.get('/server-logs', (_req, res) => {
  res.json({ url: String(process.env.LOGS_UI_URL || '').trim() });
});

/** Sign-in codes that could not be delivered — the only view of a mail outage. */
router.get('/otp-health', async (_req, res) => {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const failures = await LoginCode.find(
      { deliveryError: { $ne: null }, createdAt: { $gt: since } },
      { email: 1, deliveryError: 1, createdAt: 1 },
    ).sort({ createdAt: -1 }).limit(50).lean();
    res.json({
      since,
      failures: failures.map(f => ({ email: f.email, error: f.deliveryError, at: f.createdAt })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Whitelist an address. With OTP sign-in, creating the row IS the invitation. */
router.post('/users', async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const name = String((req.body && req.body.name) || '').trim();
    if (!email || !email.includes('@')) return res.status(400).json({ error: 'A valid email address is required' });

    const existing = await User.findOne({ email }, { _id: 1, apps: 1, status: 1 }).lean();
    // Enumeration is moot here — the caller is already an admin and can list
    // every account anyway.
    if (existing && hasApp(existing)) return res.status(409).json({ error: `${email} already has an account` });

    let user;
    if (existing) {
      // A Clientline account: inviting it here adds Outreach to that same
      // account rather than making a second one (email is unique across both).
      await User.updateOne({ _id: existing._id }, { $addToSet: { apps: APP } });
      user = { _id: existing._id, email, status: existing.status };
    } else {
      user = await User.create({
        email, name,
        isAdmin: req.body.isAdmin === true,
        status: 'invited',
        invitedAt: new Date(),
        invitedBy: req.userId,
        onboarding: { startedAt: null, completedAt: null, step: 0, skipped: [], version: 0 },
      });
    }

    // Tell them, unless explicitly asked not to. Whitelisting somebody who
    // never asked is otherwise silent — they have no way to know the account
    // exists, and would only find out if you remembered to message them.
    // Same email as approving a request, because it is the same event to them.
    const notify = req.body.notify !== false;
    const mail = notify
      ? await sendAccessApproved({ to: email, appUrl: process.env.OUTREACH_URL || '' })
      : { delivered: false, skipped: true };

    logEvent({
      userId: req.userId, category: 'admin', action: 'invite',
      message: `Whitelisted ${email}`,
      meta: {
        targetUserId: String(user._id), targetEmail: email,
        isAdmin: req.body.isAdmin === true, emailed: mail.delivered === true,
      },
    }).catch(() => {});

    res.status(201).json({
      ok: true,
      id: String(user._id),
      email: user.email,
      status: user.status,
      emailed: mail.delivered === true,
      // The account exists either way — surfaced so the admin knows whether
      // they still have to tell the person themselves.
      ...(notify && mail.delivered !== true
        ? { warning: 'The account was created, but the notification email could not be sent.' }
        : {}),
    });
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ error: 'That address already has an account' });
    res.status(500).json({ error: err.message });
  }
});

/**
 * Enable, disable or change admin on one account.
 *
 * Disabling is the answer to "delete this account". A hard delete would have to
 * cascade sixteen collections with no transaction available and no undo, and a
 * partial one leaves orphans nobody can ever see. scripts/delete-account.js is
 * the place for that, deliberately offline.
 */
router.patch('/users/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid account id' });
    const target = await User.findById(req.params.id, { email: 1, isAdmin: 1, status: 1 }).lean();
    if (!target) return res.status(404).json({ error: 'No such account' });

    const isSelf = String(req.userId) === String(target._id);
    const wantsStatus = req.body && typeof req.body.status === 'string' ? req.body.status : null;
    const wantsAdmin = req.body && typeof req.body.isAdmin === 'boolean' ? req.body.isAdmin : null;

    if (wantsStatus && !['invited', 'active', 'disabled'].includes(wantsStatus)) {
      return res.status(400).json({ error: 'Unknown status' });
    }
    // Locking yourself out is recoverable only by editing the database by hand.
    if (isSelf && wantsStatus === 'disabled') {
      return res.status(400).json({ error: 'You cannot disable your own account.' });
    }
    if (isSelf && wantsAdmin === false) {
      return res.status(400).json({ error: 'You cannot remove your own admin access.' });
    }

    // And neither may the last one go, or the install becomes unadministerable.
    const losingAnAdmin = target.isAdmin === true && (wantsAdmin === false || wantsStatus === 'disabled');
    if (losingAnAdmin) {
      const remaining = await User.countDocuments({ isAdmin: true, status: { $ne: 'disabled' }, _id: { $ne: target._id } });
      if (remaining < 1) return res.status(400).json({ error: 'That is the only active admin — promote someone else first.' });
    }

    const $set = {};
    if (wantsStatus) $set.status = wantsStatus;
    if (wantsAdmin !== null) $set.isAdmin = wantsAdmin;
    if (!Object.keys($set).length) return res.status(400).json({ error: 'Nothing to change' });

    await User.updateOne({ _id: target._id }, { $set });

    let revoked = 0;
    if (wantsStatus === 'disabled') {
      // requireAuth does not re-read status on every request — destroying the
      // sessions is what actually ends access. Without this a disabled user
      // stays signed in for up to thirty days.
      const result = await destroyAllForUser(target._id);
      revoked = (result && result.deletedCount) || 0;
    }

    const what = wantsStatus ? `status -> ${wantsStatus}` : `admin -> ${wantsAdmin}`;
    logEvent({
      userId: req.userId, category: 'admin', action: 'update-user',
      message: `${target.email}: ${what}`,
      meta: { targetUserId: String(target._id), targetEmail: target.email, ...$set, revoked },
    }).catch(() => {});
    // A second row owned by the person it happened TO. "Someone ended your
    // sessions" belongs in your own log; it names the action, not the admin's
    // other business.
    logEvent({
      userId: target._id, category: 'account', action: 'changed-by-admin',
      message: wantsStatus === 'disabled'
        ? `Your account was disabled and ${revoked} session(s) ended`
        : `An administrator changed your account (${what})`,
      meta: { ...$set },
    }).catch(() => {});

    res.json({ ok: true, revoked });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Turn the shared Library tab on or off for one account. Admins always see it,
 * so this only matters for everyone else. Answers with the flag and nothing else.
 */
router.post('/users/:id/library-access', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid account id' });
    const on = req.body && req.body.on;
    if (typeof on !== 'boolean') return res.status(400).json({ error: 'Expected { on: true|false }' });
    const target = await User.findById(req.params.id, { email: 1 }).lean();
    if (!target) return res.status(404).json({ error: 'No such account' });
    await User.updateOne({ _id: target._id }, { $set: { libraryAccess: on } });
    logEvent({
      userId: req.userId, category: 'admin', action: 'library-access',
      message: `${target.email}: library access -> ${on}`,
      meta: { targetUserId: String(target._id), targetEmail: target.email, libraryAccess: on },
    }).catch(() => {});
    res.json({ ok: true, libraryAccess: on });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Let one account use the owner's AI keys when it has none of its own
 * (lib/ai/keys.js). Off by default. Its own keys, if any, still come first.
 */
router.post('/users/:id/ai-fallback', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid account id' });
    const on = req.body && req.body.on;
    if (typeof on !== 'boolean') return res.status(400).json({ error: 'Expected { on: true|false }' });
    const target = await User.findById(req.params.id, { email: 1 }).lean();
    if (!target) return res.status(404).json({ error: 'No such account' });
    await User.updateOne({ _id: target._id }, { $set: { aiOwnerFallback: on } });
    aiKeys.forget(target._id);
    logEvent({
      userId: req.userId, category: 'admin', action: 'ai-fallback',
      message: `${target.email}: shared AI keys -> ${on}`,
      meta: { targetUserId: String(target._id), targetEmail: target.email, aiOwnerFallback: on },
    }).catch(() => {});
    logEvent({
      userId: target._id, category: 'account', action: 'changed-by-admin',
      message: on ? 'An admin let your account use the shared AI keys when you have none of your own'
                  : 'An admin turned off the shared AI keys for your account — AI now runs on your own keys only',
      meta: { aiOwnerFallback: on },
    }).catch(() => {});
    res.json({ ok: true, aiOwnerFallback: on });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Sign someone out everywhere. Cheap, reversible, and the most useful thing here. */
router.post('/users/:id/revoke-sessions', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid account id' });
    const target = await User.findById(req.params.id, { email: 1 }).lean();
    if (!target) return res.status(404).json({ error: 'No such account' });

    const result = await destroyAllForUser(target._id);
    const revoked = (result && result.deletedCount) || 0;

    logEvent({
      userId: req.userId, category: 'admin', action: 'revoke-sessions',
      message: `Ended ${revoked} session(s) for ${target.email}`,
      meta: { targetUserId: String(target._id), targetEmail: target.email, revoked },
    }).catch(() => {});
    logEvent({
      userId: target._id, category: 'account', action: 'sessions-revoked',
      message: `An administrator ended ${revoked} of your session(s)`,
      meta: { revoked },
    }).catch(() => {});

    res.json({ ok: true, revoked });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Access requests ─────────────────────────────────────────────────────────
// People asking to be let in. Approving one creates their account; rejecting it
// is final, and re-asking does not reopen it (see lib/loginCode.js).

/** The queue. Defaults to pending, which is the only part needing attention. */
router.get('/access-requests', async (req, res) => {
  try {
    const status = ['pending', 'approved', 'rejected', 'all'].includes(req.query.status)
      ? req.query.status : 'pending';
    // Requests to join Outreach; Clientline's queue is the admin app's.
    const filter = status === 'all' ? { app: APP } : { status, app: APP };
    const [requests, pendingCount] = await Promise.all([
      AccessRequest.find(filter).sort({ createdAt: -1 }).limit(200).lean(),
      AccessRequest.countDocuments({ status: 'pending', app: APP }),
    ]);
    res.json({
      pendingCount,
      requests: requests.map(r => ({
        id: String(r._id),
        email: r.email,
        name: r.name || '',
        note: r.note || '',
        status: r.status,
        requestCount: r.requestCount || 1,
        createdAt: r.createdAt,
        lastRequestedAt: r.lastRequestedAt || r.createdAt,
        decidedAt: r.decidedAt || null,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Approve: create the account, then tell them.
 *
 * The account is created FIRST and the email sent after. If the mail fails the
 * approval still stands and they can sign in — the reverse order would promise
 * access that does not exist yet.
 */
router.post('/access-requests/:id/approve', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid request id' });
    const reqDoc = await AccessRequest.findById(req.params.id);
    if (!reqDoc) return res.status(404).json({ error: 'No such request' });
    if (reqDoc.status === 'approved') return res.status(409).json({ error: 'That request was already approved' });

    const existing = await User.findOne({ email: reqDoc.email }, { _id: 1 }).lean();
    let userId;
    if (existing) {
      // Either someone whitelisted them by hand while the request was sitting
      // in the queue, or they already use the other app. Add this app to that
      // account rather than failing on the unique index.
      await User.updateOne({ _id: existing._id }, { $addToSet: { apps: reqDoc.app || APP } });
      userId = existing._id;
    } else {
      const user = await User.create({
        email: reqDoc.email,
        apps: [reqDoc.app || APP],
        name: reqDoc.name || '',
        isAdmin: false,
        status: 'invited',
        invitedAt: new Date(),
        invitedBy: req.userId,
        onboarding: { startedAt: null, completedAt: null, step: 0, skipped: [], version: 0 },
      });
      userId = user._id;
    }

    await AccessRequest.updateOne({ _id: reqDoc._id }, {
      $set: { status: 'approved', decidedAt: new Date(), decidedBy: req.userId },
    });

    // Never throws — see lib/emailOtp.js. The approval is done either way.
    const mail = await sendAccessApproved({
      to: reqDoc.email,
      appUrl: process.env.OUTREACH_URL || '',
    });

    logEvent({
      userId: req.userId, category: 'admin', action: 'approve-access',
      message: `Approved access for ${reqDoc.email}`,
      meta: { targetUserId: String(userId), targetEmail: reqDoc.email, emailed: mail.delivered === true },
    }).catch(() => {});

    res.json({
      ok: true,
      id: String(userId),
      email: reqDoc.email,
      emailed: mail.delivered === true,
      // Surfaced so the admin knows to tell them another way rather than
      // assuming the person has been notified.
      ...(mail.delivered === true ? {} : { warning: 'The account was created, but the notification email could not be sent.' }),
    });
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ error: 'That address already has an account' });
    res.status(500).json({ error: err.message });
  }
});

/** Reject. Final, and deliberately not emailed to the requester. */
router.post('/access-requests/:id/reject', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid request id' });
    const reqDoc = await AccessRequest.findById(req.params.id);
    if (!reqDoc) return res.status(404).json({ error: 'No such request' });
    if (reqDoc.status === 'approved') {
      return res.status(409).json({ error: 'That request was already approved — disable the account instead.' });
    }

    await AccessRequest.updateOne({ _id: reqDoc._id }, {
      $set: {
        status: 'rejected',
        decidedAt: new Date(),
        decidedBy: req.userId,
        decisionNote: String((req.body && req.body.note) || '').trim().slice(0, 500),
      },
    });

    logEvent({
      userId: req.userId, category: 'admin', action: 'reject-access',
      message: `Declined access for ${reqDoc.email}`,
      meta: { targetEmail: reqDoc.email },
    }).catch(() => {});

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Clear a decided request out of the list. Pending ones must be decided first. */
router.delete('/access-requests/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid request id' });
    const reqDoc = await AccessRequest.findById(req.params.id, { status: 1, email: 1 }).lean();
    if (!reqDoc) return res.status(404).json({ error: 'No such request' });
    if (reqDoc.status === 'pending') {
      return res.status(400).json({ error: 'Approve or decline it first.' });
    }
    // Deleting a REJECTED row lets that address ask again, which is the only way
    // back from a rejection. Deliberate: rejection is final, but not permanent.
    await AccessRequest.deleteOne({ _id: reqDoc._id });
    logEvent({
      userId: req.userId, category: 'admin', action: 'clear-access-request',
      message: `Cleared the ${reqDoc.status} request from ${reqDoc.email}`,
      meta: { targetEmail: reqDoc.email, was: reqDoc.status },
    }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Lifecycle emails ─────────────────────────────────────────────────────────
// Switches, counts and samples. Counts are grouped by enum keys (type, status,
// reason) only — no subject, no body, no error text, per the file header.

router.get('/emails', async (_req, res) => {
  try {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [{ config, changes }, grouped, recentFailures] = await Promise.all([
      getLifecycleConfigWithHistory(),
      LifecycleEmail.aggregate([
        { $match: { createdAt: { $gte: since } } },   // DELIBERATELY UNSCOPED — see file header
        { $group: { _id: { t: '$type', s: '$status', r: { $ifNull: ['$reason', 'none'] } }, n: { $sum: 1 } } },
      ]),
      LifecycleEmail.find({ status: 'failed', createdAt: { $gte: since } }, { userId: 1, type: 1, attempts: 1, updatedAt: 1 })
        .sort({ updatedAt: -1 }).limit(10).lean(),
    ]);

    const counts = Object.fromEntries(TYPE_KEYS.map(t => [t, { sent: 0, failed: 0, skipped: 0, testOnly: 0, skippedBy: {} }]));
    for (const g of grouped) {
      const c = counts[g._id.t];
      if (!c) continue;
      if (g._id.s === 'sent') c.sent += g.n;
      else if (g._id.s === 'failed') c.failed += g.n;
      else if (g._id.s === 'skipped') {
        if (g._id.r === 'test-mode') c.testOnly += g.n;
        else { c.skipped += g.n; c.skippedBy[g._id.r] = (c.skippedBy[g._id.r] || 0) + g.n; }
      }
    }

    const failUsers = await User.find({ _id: { $in: recentFailures.map(f => f.userId) } }, { email: 1 }).lean();
    const emailOf = new Map(failUsers.map(u => [id(u._id), u.email]));

    res.json({
      config,
      types: TYPE_KEYS.map(k => ({ key: k, label: TYPES[k].label })),
      counts,
      recentFailures: recentFailures.map(f => ({ email: emailOf.get(id(f.userId)) || '(deleted)', type: f.type, attempts: f.attempts, at: f.updatedAt })),
      changes: changes.map(c => ({ field: c.field, value: c.value, byEmail: c.byEmail, at: c.at })),
      readiness: {
        sender: systemMail.isConfigured(),
        links: !!unsubscribe.appUrl() && unsubscribe.isConfigured(),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/emails', async (req, res) => {
  try {
    const { field, value } = req.body || {};
    const me = await User.findById(req.userId, { email: 1 }).lean();
    const config = await setLifecycleSwitch({ field: String(field || ''), value, admin: { id: req.userId, email: me.email } });
    logEvent({
      userId: req.userId, category: 'admin', action: 'lifecycle-switch',
      message: `Lifecycle emails: ${field} -> ${value ? 'on' : 'off'}`, meta: { field, value },
    }).catch(() => {});
    res.json({ config });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Which lifecycle emails fall due in the next few days, per sweep. Read-only:
 * the same forecast scripts/lifecycle-preview.js prints (lib/lifecycle/forecast.js),
 * minus the subject lines and report numbers — per the file header, only
 * account emails, enum keys and dates leave here.
 *
 * Each item answers twice: `now` with the switches as saved, `ifOn` as if the
 * master switch were on with everything else as saved.
 */
router.get('/emails/upcoming', async (req, res) => {
  try {
    const days = Math.min(7, Math.max(1, Number(req.query.days) || 3));
    const now = new Date();
    const until = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
    const config = await getLifecycleConfig();
    const { runs, midSetup } = await forecast({ now, until, config, hypothetical: masterOnConfig(config, now) });

    // What a setup reminder would ask for — readiness keys, nothing else.
    const setupIds = runs.flatMap(r => r.items).filter(i => i.c.type === 'setup-reminder').map(i => i.c.userId);
    const settings = setupIds.length
      ? await Settings.find({ userId: { $in: setupIds } }, { userId: 1, gmailAppPasswordEnc: 1, senderName: 1 }).lean()
      : [];
    const missingOf = new Map(settings.map(st => [id(st.userId),
      Object.entries(checkReadiness(st)).filter(([, ok]) => !ok).map(([k]) => k)]));

    const verdict = (d) => ({ send: !!d.send, reason: d.reason || null, testMode: !!d.testMode });
    res.json({
      generatedAt: now,
      until,
      days,
      masterOn: !!config.enabled,
      runs: runs.map(r => ({
        at: r.at,
        kind: r.kind,
        items: r.items.map(({ c, dNow, dOn }) => ({
          userId: id(c.userId),
          email: c.user.email,
          name: c.user.name || '',
          type: c.type,
          due: c.due,
          ...(c.type === 'setup-reminder' ? { missing: missingOf.get(id(c.userId)) || ['gmail', 'identity'] } : {}),
          ...(c.type === 'inactive' ? { since: c.context.since } : {}),
          ...(c.type === 'weekly-report' ? { period: { from: c.context.period.from, to: c.context.period.to } } : {}),
          now: verdict(dNow),
          ifOn: verdict(dOn),
        })),
      })),
      midSetup: midSetup.map(u => ({ userId: id(u._id), email: u.email, name: u.name || '' })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * The lifecycle send log, newest first: one row per slot (sent, skipped,
 * failed or claimed). Paged with `before` (an ISO date from the last row).
 * Leaves are enum keys, dates, counts and the account's own email — the
 * provider error text stays out, per the file header.
 */
router.get('/emails/log', async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const q = {};   // DELIBERATELY UNSCOPED — see file header
    if (isType(String(req.query.type || ''))) q.type = String(req.query.type);
    if (['sent', 'skipped', 'failed', 'claimed'].includes(String(req.query.status || ''))) q.status = String(req.query.status);
    if (req.query.testMode === 'only') q.testMode = true;
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !Number.isNaN(before.getTime())) q.createdAt = { $lt: before };

    const rows = await LifecycleEmail.find(q, {
      userId: 1, type: 1, key: 1, status: 1, reason: 1, testMode: 1, attempts: 1, sentAt: 1, createdAt: 1, updatedAt: 1,
    }).sort({ createdAt: -1 }).limit(limit + 1).lean();
    const page = rows.slice(0, limit);
    const users = await User.find({ _id: { $in: [...new Set(page.map(r => id(r.userId)))] } }, { email: 1, name: 1 }).lean();
    const who = new Map(users.map(u => [id(u._id), u]));

    res.json({
      rows: page.map(r => {
        const u = who.get(id(r.userId));
        // The key's tail is a date for inactive ('inactive:<ISO>') and weekly
        // ('week:<YYYY-MM-DD>') slots — what the email was about.
        const tail = String(r.key || '').split(':').slice(1).join(':');
        const about = (r.type === 'inactive' || r.type === 'weekly-report') && tail && !Number.isNaN(new Date(tail.replace(/#test$/, '')).getTime())
          ? new Date(tail.replace(/#test$/, '')) : null;
        return {
          id: id(r._id),
          userId: id(r.userId),
          email: u ? u.email : '(deleted)',
          name: (u && u.name) || '',
          type: r.type,
          status: r.status,
          reason: r.reason || null,
          testMode: !!r.testMode || /#test$/.test(String(r.key || '')),
          attempts: r.attempts || 0,
          about,
          sentAt: r.sentAt,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        };
      }),
      next: rows.length > limit ? page[page.length - 1].createdAt : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Sends one type to the admin, built from the ADMIN'S own data. Ignores the switches. */
router.post('/emails/sample', async (req, res) => {
  try {
    const type = String((req.body && req.body.type) || '');
    if (!isType(type)) return res.status(400).json({ error: 'Unknown email type' });
    if (!systemMail.isConfigured()) return res.status(400).json({ error: 'Set LIFECYCLE_FROM_EMAIL and RESEND_API_KEY first.' });
    // A sample ignores the switches, but not this: without a public URL every
    // link in it, the opt-out included, would be dead.
    if (!unsubscribe.appUrl() || !unsubscribe.isConfigured()) {
      return res.status(400).json({ error: 'Set OUTREACH_URL (the app\'s public URL) and CREDENTIAL_KEY first, or the links in the email will not work.' });
    }
    const me = await User.findById(req.userId, USER_FIELDS).lean();
    const msg = await buildMessage(type, me, { manual: type === 'manual-report' });
    await systemMail.sendSystemEmail({ ...msg, subject: `[Sample] ${msg.subject}`, to: me.email });
    res.json({ ok: true, to: me.email });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

/**
 * "Send today's digest now": the daily admin digest, today so far, to the admin
 * who clicked. Like a sample it ignores the switches (the click is the consent,
 * and it only ever goes to the clicker), but it is recorded in the ledger under
 * `now:<ms>` so the History panel shows it, and capped per day.
 */
router.post('/emails/daily-digest', async (req, res) => {
  try {
    if (!systemMail.isConfigured()) return res.status(400).json({ error: 'Set LIFECYCLE_FROM_EMAIL and RESEND_API_KEY first.' });
    if (!unsubscribe.appUrl() || !unsubscribe.isConfigured()) {
      return res.status(400).json({ error: 'Set OUTREACH_URL (the app\'s public URL) and CREDENTIAL_KEY first, or the links in the email will not work.' });
    }
    const now = new Date();
    const sentToday = await LifecycleEmail.countDocuments({
      userId: req.userId, type: 'admin-daily', key: /^now:/, createdAt: { $gte: istMidnight(now) },
    });
    if (sentToday >= MANUAL_EMAILS_PER_DAY) {
      return res.status(429).json({ error: `You can send the digest by hand up to ${MANUAL_EMAILS_PER_DAY} times a day. It still goes out at 21:00 IST.` });
    }
    const me = await User.findById(req.userId, USER_FIELDS).lean();
    const row = await LifecycleEmail.create({ userId: me._id, type: 'admin-daily', key: `now:${now.getTime()}`, status: 'claimed', to: me.email, attempts: 1 });
    try {
      const msg = await buildMessage('admin-daily', me, { now });
      const { id: providerId } = await systemMail.sendSystemEmail({ ...msg, subject: `[Now] ${msg.subject}`, to: me.email });
      await LifecycleEmail.updateOne({ _id: row._id }, { $set: { status: 'sent', providerId, sentAt: new Date(), reason: msg.quiet ? 'quiet-note' : null } });
    } catch (err) {
      await LifecycleEmail.updateOne({ _id: row._id }, { $set: { status: 'failed', error: String(err.message).slice(0, 300) } });
      throw err;
    }
    logEvent({
      userId: req.userId, category: 'admin', action: 'admin-digest-now', message: 'Sent the daily admin digest by hand',
    }).catch(() => {});
    res.json({ ok: true, to: me.email });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

/** Turn one email type on/off for ONE account. Cannot touch that user's own opt-outs. */
router.patch('/users/:id/emails', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid account id' });
    // Either one type ({ type, blocked }) or every type at once ({ all: true, blocked }).
    const { type, blocked, all } = req.body || {};
    if (typeof blocked !== 'boolean' || (all !== true && !isType(type))) {
      return res.status(400).json({ error: 'Send { type, blocked } or { all: true, blocked }' });
    }
    const target = await User.findById(req.params.id, { email: 1 }).lean();
    if (!target) return res.status(404).json({ error: 'No such account' });
    const update = all === true
      ? { $set: { emailBlockedByAdmin: blocked ? [...TYPE_KEYS] : [] } }
      : blocked ? { $addToSet: { emailBlockedByAdmin: type } } : { $pull: { emailBlockedByAdmin: type } };
    await User.updateOne({ _id: target._id }, update);
    logEvent({
      userId: req.userId, category: 'admin', action: 'lifecycle-user-switch',
      message: `${target.email}: ${all === true ? 'all emails' : TYPES[type].label} -> ${blocked ? 'off' : 'on'}`,
      meta: { targetUserId: id(target._id), type: all === true ? 'all' : type, blocked },
    }).catch(() => {});
    const u = await User.findById(target._id, { emailBlockedByAdmin: 1 }).lean();
    res.json({ ok: true, blockedByAdmin: u.emailBlockedByAdmin || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── One account: analytics (numbers only) and actions ────────────────────────

/**
 * Strips every content field from a report and a Discover summary so what is
 * left obeys invariant 2. Exported for scripts/test-admin-isolation.js.
 * Keeps an allowlist rather than deleting known keys, so a field added to
 * buildReportStats later stays out until someone decides it is a count.
 */
function sanitizeForAdmin(report, discover, naukri) {
  const r = report ? {
    period: report.period,
    previous: report.previous,
    generatedAt: report.generatedAt,
    quiet: report.quiet,
    headline: report.headline,
    outreach: report.outreach,
    series: report.series,
    replyCategories: (report.replyCategories || []).map(c => ({ key: c.key, label: c.label, n: c.n })),
    // A campaign's name is the user's text; its position is not.
    campaigns: (report.campaigns || []).map((c, i) => ({
      name: `Campaign ${i + 1}`, status: c.status, sent: c.sent, remaining: c.remaining, finishedInPeriod: c.finishedInPeriod,
    })),
    pipeline: report.pipeline,
    waiting: { count: (report.waiting && report.waiting.count) || 0 },
    upcomingInterviewCount: (report.upcomingInterviews || []).length,
    bySource: report.bySource,
    naukri: report.naukri && Object.fromEntries(Object.entries(report.naukri).map(([k, v]) => [k, Number(v) || 0])),
  } : null;
  const d = discover ? {
    days: discover.days,
    totals: discover.totals,
    byLabel: discover.byLabel,
    status: discover.status,
    via: discover.via,
    runs: discover.runs,
    searchesPerDay: discover.searchesPerDay,
    allowance: discover.allowance,
    month: discover.month,
  } : null;
  // Naukri: counts only. `queries` (your saved search text) is dropped; reason
  // labels are the app's own (lib/naukriReasons.js), never the worker's text.
  const k = naukri ? {
    days: naukri.days,
    totals: naukri.totals,
    limits: naukri.limits,
    scores: naukri.scores,
    unscored: naukri.unscored,
    stages: naukri.stages,
    responseMedianHours: naukri.responseMedianHours,
    perDay: naukri.perDay,
    reasons: (naukri.reasons || []).map(r => ({ key: r.key, label: r.label, skipped: r.skipped, failed: r.failed })),
    origins: naukri.origins,
    runs: naukri.runs,
    blocked: naukri.blocked,
    autoApproved: naukri.autoApproved,
    ai: naukri.ai,
    tidy: naukri.tidy,
    // Per job platform: the platform's id and name plus counts, nothing else.
    byPlatform: (naukri.byPlatform || []).map(x => ({
      platform: String(x.platform), label: String(x.label),
      ...Object.fromEntries(['found', 'approved', 'applied', 'appliedToday', 'responded', 'shortlisted', 'interviewing', 'runs', 'failedRuns', 'blockedRuns']
        .map(f => [f, Number(x[f]) || 0])),
    })),
  } : null;
  return { report: r, discover: d, naukri: k };
}

const countBy = async (Model, match, field) => {
  const rows = await Model.aggregate([
    { $match: { ...match, deleted: { $ne: true } } },
    { $group: { _id: { $ifNull: [`$${field}`, 'none'] }, n: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map(r => [String(r._id), r.n]));
};

const loadTarget = async (req, res, fields = { email: 1 }) => {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(400).json({ error: 'Not a valid account id' }); return null; }
  const target = await User.findById(req.params.id, fields).lean();
  if (!target) { res.status(404).json({ error: 'No such account' }); return null; }
  return target;
};

/** Two audit rows, as everywhere in this file: one for the admin, one for the person it happened to. */
const auditAction = (req, target, action, message, meta = {}, userMessage = null) => {
  logEvent({
    userId: req.userId, category: 'admin', action,
    message: `${target.email}: ${message}`,
    meta: { targetUserId: id(target._id), targetEmail: target.email, ...meta },
  }).catch(() => {});
  if (userMessage) {
    logEvent({ userId: target._id, category: 'account', action: 'changed-by-admin', message: userMessage, meta }).catch(() => {});
  }
};

/**
 * GET /api/admin/users/:id/analytics?period=…&days=30
 * One account's analytics, counts only. `period` takes the same values as
 * GET /api/reports; `days` is the Discover window.
 */
router.get('/users/:id/analytics', async (req, res) => {
  try {
    const target = await loadTarget(req, res, { email: 1, name: 1, status: 1, isAdmin: 1, lastActiveAt: 1, createdAt: 1, idlePausedAt: 1 });
    if (!target) return;
    let p;
    try { p = resolvePeriod(req.query); } catch (err) { return res.status(400).json({ error: err.message }); }
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 30));
    const userId = target._id;

    const [report, discover, naukri, contactsByStatus, approval, replies, leadsByStatus, leadsByApply, interviewsByStatus, jobsByStatus, campaignsByStatus, paused, settings] = await Promise.all([
      buildReportStats(userId, p),
      discoverAnalytics(userId, { days }),
      naukriAnalytics(userId, { days }),
      countBy(Contact, { userId }, 'status'),
      countBy(Contact, { userId }, 'approvalStatus'),
      countBy(Contact, { userId, repliedAt: { $ne: null } }, 'replyCategory'),
      countBy(Lead, { userId }, 'status'),
      countBy(Lead, { userId }, 'applyStatus'),
      countBy(Interview, { userId }, 'status'),
      countBy(SendJob, { userId }, 'status'),
      countBy(Campaign, { userId }, 'status'),
      adminPausedCounts(userId),
      Settings.findOne({ userId }, { lastMailboxCheckAt: 1, gmailAppPasswordEnc: 1 }).lean(),
    ]);

    // Reading one person's numbers is the sensitive part; log it like read-fleet,
    // throttled per admin per account.
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    const recent = await ActivityLog.findOne({
      userId: req.userId, category: 'admin', action: 'read-user-analytics',
      'meta.targetUserId': id(userId), createdAt: { $gt: tenMinutesAgo },
    }, { _id: 1 }).lean();
    if (!recent) auditAction(req, target, 'read-user-analytics', 'viewed analytics (numbers only)');

    const clean = sanitizeForAdmin(report, discover, naukri);
    res.json({
      user: {
        id: id(userId), email: target.email, name: target.name || '', status: target.status,
        isAdmin: target.isAdmin === true, lastActiveAt: target.lastActiveAt || null, createdAt: target.createdAt,
        idlePausedAt: target.idlePausedAt || null,
      },
      label: labelFor(p),
      report: clean.report,
      discover: clean.discover,
      naukri: clean.naukri,
      pipeline: {
        contacts: contactsByStatus, approval, replies,
        leads: leadsByStatus, leadsByApply, interviews: interviewsByStatus,
      },
      sending: {
        jobs: jobsByStatus, campaigns: campaignsByStatus, pausedByAdmin: paused,
        hasGmail: !!(settings && settings.gmailAppPasswordEnc),
        lastMailboxCheckAt: (settings && settings.lastMailboxCheckAt) || null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fleet-wide job-platform run history. Deliberately returns only account email,
// enum fields, timestamps, and numeric progress/results. In particular, never
// return run.error, progress.label, or per-job results (which contain job text).
router.get('/platform-runs', async (req, res) => {
  try {
    const requestedDays = req.query.days === 'all' ? 0 : Number.parseInt(req.query.days, 10);
    const days = requestedDays === 0 ? 0 : Math.min(90, Math.max(1, requestedDays || 30));
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(10, Number.parseInt(req.query.limit, 10) || 50));
    const statuses = new Set(['queued', 'running', 'done', 'failed', 'blocked', 'cancelled']);
    const kinds = new Set(['refresh', 'harvest', 'apply', 'probe', 'track']);
    const platforms = new Set(require('../lib/platforms').PLATFORM_IDS);
    const status = String(req.query.status || '');
    const kind = String(req.query.kind || '');
    const platform = String(req.query.platform || '');
    const userId = String(req.query.userId || '');
    if (status && !statuses.has(status)) return res.status(400).json({ error: 'Invalid run status' });
    if (kind && !kinds.has(kind)) return res.status(400).json({ error: 'Invalid run type' });
    if (platform && !platforms.has(platform)) return res.status(400).json({ error: 'Invalid platform' });
    if (userId && !mongoose.isValidObjectId(userId)) return res.status(400).json({ error: 'Invalid account' });

    const filter = { deleted: { $ne: true } };
    if (days) filter.createdAt = { $gte: new Date(Date.now() - days * 86400000) };
    if (status) filter.status = status;
    if (kind) filter.kind = kind;
    if (userId) filter.userId = new mongoose.Types.ObjectId(userId);
    if (platform) {
      if (platform === 'naukri') filter.platform = { $in: ['naukri', null] };
      else filter.platform = platform;
    }
    const [rows, total] = await Promise.all([
      NaukriRun.find(filter, {
        userId: 1, platform: 1, kind: 1, status: 1, trigger: 1, dryRun: 1,
        createdAt: 1, claimedAt: 1, finishedAt: 1, progress: 1, stats: 1,
      }).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      NaukriRun.countDocuments(filter),
    ]);
    const userIds = [...new Set(rows.map(r => r.userId && String(r.userId)).filter(Boolean))];
    const users = userIds.length ? await User.find({ _id: { $in: userIds } }, { email: 1 }).lean() : [];
    const emails = new Map(users.map(u => [String(u._id), u.email]));
    const count = (v) => Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0;
    const runs = rows.map(r => {
      const progress = r.progress || {}, stats = r.stats || {};
      const value = (key) => Math.max(count(progress[key]), count(stats[key]));
      const rawPlatform = platformOfDoc(r);
      const safePlatform = platforms.has(rawPlatform) ? rawPlatform : 'naukri';
      return {
        account: r.userId ? (emails.get(String(r.userId)) || '(deleted account)') : '(no account)',
        platform: safePlatform,
        platformLabel: platformLabel(safePlatform),
        kind: kinds.has(r.kind) ? r.kind : 'probe',
        status: statuses.has(r.status) ? r.status : 'failed',
        trigger: r.trigger === 'scheduled' ? 'scheduled' : 'manual',
        dryRun: r.dryRun === true,
        createdAt: r.createdAt || null,
        claimedAt: r.claimedAt || null,
        finishedAt: r.finishedAt || null,
        results: {
          found: value('found'), new: value('new'), updated: count(stats.updated),
          applied: value('applied'), skipped: value('skipped'), failed: value('failed'),
          rehearsed: value('rehearsed'), tracked: value('tracked'),
        },
      };
    });

    logEvent({
      userId: req.userId, category: 'admin', action: 'read-platform-run-history',
      message: 'Viewed fleet job-platform run history',
      meta: { days: days || 'all', page, status: status || 'all', kind: kind || 'all', platform: platform || 'all', accountId: userId || 'all' },
    }).catch(() => {});
    res.json({ runs, total, page, limit, days, pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin-triggered cleanup for runs whose worker stopped reporting progress.
// Uses the same 30-minute cutoff and reporting behavior as the user overview.
router.post('/platform-runs/fail-stale', async (req, res) => {
  try {
    const userId = String((req.body || {}).userId || '');
    if (userId && !mongoose.isValidObjectId(userId)) return res.status(400).json({ error: 'Invalid account' });
    const result = await failStaleNaukriRuns(userId ? new mongoose.Types.ObjectId(userId) : null);
    logEvent({
      userId: req.userId, category: 'admin', action: 'fail-stale-platform-runs',
      message: `Marked ${result.failed} stale job-platform run(s) failed`,
      meta: { failed: result.failed, accountId: userId || 'all', cutoff: result.cutoff },
    }).catch(() => {});
    res.json({ ok: true, failed: result.failed, cutoff: result.cutoff });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** POST /api/admin/users/:id/sending/pause — every live batch and running campaign. */
router.post('/users/:id/sending/pause', async (req, res) => {
  try {
    const target = await loadTarget(req, res);
    if (!target) return;
    const r = await pauseAllForUser(target._id);
    auditAction(req, target, 'pause-sending', `paused ${r.jobs} batch(es), ${r.campaigns} campaign(s)`, r,
      (r.jobs || r.campaigns) ? `An administrator paused your sending (${r.jobs} batch(es), ${r.campaigns} campaign(s))` : null);
    res.json({ ok: true, ...r });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** POST /api/admin/users/:id/sending/resume — only what an admin paused. */
router.post('/users/:id/sending/resume', async (req, res) => {
  try {
    const target = await loadTarget(req, res);
    if (!target) return;
    const r = await resumeAllForUser(target._id);
    auditAction(req, target, 'resume-sending', `resumed ${r.jobs} batch(es), ${r.campaigns} campaign(s)`, r,
      (r.jobs || r.campaigns) ? `An administrator resumed your sending (${r.jobs} batch(es), ${r.campaigns} campaign(s))` : null);
    res.json({ ok: true, ...r });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** POST /api/admin/users/:id/idle-resume — what the user's own Continue does. */
router.post('/users/:id/idle-resume', async (req, res) => {
  try {
    const target = await loadTarget(req, res);
    if (!target) return;
    const r = await idlePause.resumeIdleUser(target._id);
    if (!r) return res.json({ ok: true, resumed: false });
    auditAction(req, target, 'idle-resume', `resumed after idle pause (${r.jobs} batch(es))`, r,
      'An administrator restarted your paused automations');
    res.json({ ok: true, resumed: true, ...r });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Idle pause switch + preview (lib/idlePause.js) ──────────────────────────
async function idlePauseView() {
  const config = await idlePause.getIdlePauseConfig();
  const [plan, paused] = await Promise.all([
    idlePause.idlePlan(new Date(), config),
    User.find(inApp({ idlePausedAt: { $ne: null } }), { email: 1, idlePausedAt: 1 }).sort({ idlePausedAt: -1 }).lean(),
  ]);
  const row = (x) => ({ id: id(x.userId), email: x.email, idleDays: x.idleDays, pauseOn: x.pauseOn });
  return {
    config,
    warnDays: idlePause.IDLE_WARN_DAYS, pauseDays: idlePause.IDLE_PAUSE_DAYS,
    warn: plan.warn.map(row),
    pause: plan.pause.map(row),
    paused: paused.map(u => ({ id: id(u._id), email: u.email, pausedAt: u.idlePausedAt })),
  };
}

router.get('/idle-pause', async (_req, res) => {
  try { res.json(await idlePauseView()); } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/admin/idle-pause { mode: 'off' | 'dry-run' | 'on' }
router.put('/idle-pause', async (req, res) => {
  try {
    const mode = req.body && req.body.mode;
    const admin = await User.findById(req.userId, { email: 1 }).lean();
    try {
      await idlePause.setIdlePauseMode(mode, { id: req.userId, email: admin ? admin.email : '' });
    } catch (err) { return res.status(400).json({ error: err.message }); }
    logEvent({
      userId: req.userId, category: 'admin', action: 'idle-pause-mode',
      message: `Idle pause: ${mode}`, meta: { mode },
    }).catch(() => {});
    res.json(await idlePauseView());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const SENDABLE_NOW = ['weekly-report', 'welcome', 'setup-reminder', 'inactive'];
const SEND_NOW_GAP_MS = 10 * 60 * 1000;

/**
 * POST /api/admin/users/:id/emails/send { type }
 * Sends one lifecycle email now, through the same deliver() as the sweeps, so
 * the user's opt-outs, admin blocks and the switches all still apply.
 */
router.post('/users/:id/emails/send', async (req, res) => {
  try {
    const type = req.body && req.body.type;
    if (!SENDABLE_NOW.includes(type)) return res.status(400).json({ error: `type must be one of ${SENDABLE_NOW.join(', ')}` });
    const target = await loadTarget(req, res);
    if (!target) return;

    const recent = await LifecycleEmail.findOne({
      userId: target._id, type, key: { $regex: '^admin:' }, createdAt: { $gt: new Date(Date.now() - SEND_NOW_GAP_MS) },
    }, { _id: 1 }).lean();
    if (recent) return res.status(429).json({ error: 'That email was sent to this account in the last 10 minutes.' });

    const key = `admin:${Date.now()}`;
    let result;
    try {
      result = await deliver({ type, userId: target._id, key }, { force: true });
    } catch (err) {
      return res.status(502).json({ error: `Send failed: ${err.message}` });
    }
    auditAction(req, target, 'send-email-now', `${TYPES[type].label} -> ${result.status}${result.reason ? ` (${result.reason})` : ''}`,
      { type, status: result.status, reason: result.reason || null });
    res.json({ ok: result.status === 'sent', ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/users/:id/check-mailbox
 * Runs that account's mailbox scan now. A scan takes up to ~50s, so one started
 * in the last minute (by the cron, the user or another admin) is not doubled.
 */
router.post('/users/:id/check-mailbox', async (req, res) => {
  try {
    const target = await loadTarget(req, res);
    if (!target) return;
    const check = req.app.locals.checkMailboxForUser;
    if (typeof check !== 'function') return res.status(503).json({ error: 'Mailbox check is not available on this server.' });

    const s = await Settings.findOne({ userId: target._id }, { lastMailboxCheckAt: 1 }).lean();
    if (s && s.lastMailboxCheckAt && Date.now() - new Date(s.lastMailboxCheckAt).getTime() < 60_000) {
      return res.status(409).json({ error: 'This mailbox was checked less than a minute ago.' });
    }
    const r = await check(target._id);
    if (r.skipped === 'no_credentials') return res.json({ ok: false, skipped: 'no_credentials' });
    if (r.skipped === 'already_running') return res.status(409).json({ error: 'A check of this mailbox is already running.' });
    // replied/bounced are lists of addresses — content. Only their sizes leave.
    const size = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);
    const out = { ok: true, scanned: Number(r.scanned) || 0, replied: size(r.replied), bounced: size(r.bounced) };
    auditAction(req, target, 'check-mailbox', `mailbox checked: ${out.replied} repl(ies), ${out.bounced} bounce(s)`, out);
    res.json(out);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Cloud worker ──────────────────────────────────────────────────────────────
// An account whose job-platform workers run on the cloud VM (deploy/cloud-worker)
// rather than their own computer. The VM needs that account's worker token, and
// the user needs the link to their browser there.

// Only links the cw tool creates: https://screen-<user>.<domain>.
const SCREEN_DOMAIN = (process.env.CLOUD_SCREEN_DOMAIN || 'jainprashuk.in').toLowerCase();
const SCREEN_URL_RE = new RegExp(`^https://screen-[a-z0-9][a-z0-9-]{0,19}\\.${SCREEN_DOMAIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
const normaliseScreenUrl = (v) => String(v || '').trim().toLowerCase().replace(/\/+$/, '');

/**
 * POST /api/admin/users/:id/cloud-worker  { screenUrl, issueToken?: boolean }
 * Saves the link to their cloud browser. With issueToken, also issues a new
 * worker token and returns it ONCE — this replaces any token they had, so a
 * worker on their own computer stops being able to claim runs.
 */
router.post('/users/:id/cloud-worker', async (req, res) => {
  try {
    const target = await loadTarget(req, res);
    if (!target) return;
    const screenUrl = normaliseScreenUrl(req.body && req.body.screenUrl);
    if (!SCREEN_URL_RE.test(screenUrl)) {
      return res.status(400).json({ error: `The screen link must look like https://screen-<name>.${SCREEN_DOMAIN}` });
    }
    const issueToken = req.body && req.body.issueToken === true;
    const before = await User.findById(target._id, { cloudScreenUrl: 1 }).lean();
    // A different browser is a different thing to agree to: ask again.
    const linkChanged = !before || before.cloudScreenUrl !== screenUrl;
    await User.updateOne({ _id: target._id }, {
      $set: { cloudScreenUrl: screenUrl },
      ...(linkChanged ? { $unset: { cloudConsentAt: 1 } } : {}),
    });
    const token = issueToken ? await issueWorkerToken(target._id) : null;
    // Issuing the token is the moment they are being moved to the cloud: tell
    // them, with the disclosure (lib/lifecycle/templates.js cloudBrowser). Goes
    // through every lifecycle switch like any other email; a "no" is reported,
    // never an error.
    let email = null;
    if (issueToken) {
      try {
        email = await deliver({ type: 'cloud-browser', userId: target._id, key: `cloud-browser:${Date.now()}` });
      } catch (err) {
        email = { status: 'failed', reason: String(err.message).slice(0, 200) };
      }
    }
    auditAction(req, target, 'cloud-worker',
      issueToken ? `cloud browser set to ${screenUrl}; new worker token issued` : `cloud browser set to ${screenUrl}`,
      { cloudScreenUrl: screenUrl, tokenIssued: issueToken },
      issueToken ? 'An admin moved your job-platform workers to the cloud. Any worker on your own computer has stopped.'
                 : 'An admin set the link to your cloud browser.');
    res.json({
      ok: true, cloudScreenUrl: screenUrl, ...(token ? { token } : {}),
      ...(email ? { email: { status: email.status, reason: email.reason || null, testMode: !!email.testMode } } : {}),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * DELETE /api/admin/users/:id/cloud-worker[?revokeToken=1]
 * Clears the link; with revokeToken also revokes their worker token, so the
 * cloud container (or anything else holding it) can no longer claim runs.
 */
router.delete('/users/:id/cloud-worker', async (req, res) => {
  try {
    const target = await loadTarget(req, res);
    if (!target) return;
    const revoke = req.query.revokeToken === '1';
    await User.updateOne({ _id: target._id }, { $unset: { cloudScreenUrl: 1, cloudConsentAt: 1 } });
    if (revoke) await revokeWorkerToken(target._id);
    auditAction(req, target, 'cloud-worker-removed',
      revoke ? 'cloud browser removed; worker token revoked' : 'cloud browser removed',
      { tokenRevoked: revoke },
      'An admin removed your cloud browser.');
    res.json({ ok: true, tokenRevoked: revoke });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Issues ────────────────────────────────────────────────────────────────────
// Everything that went wrong for anybody. Written by lib/issues.js.

const ISSUE_SOURCES = ['server', 'validation', 'job', 'client'];
const escapeRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** GET /api/admin/issues?status=open|resolved|all&source=&userId=&q=&limit= */
router.get('/issues', async (req, res) => {
  try {
    const status = ['open', 'resolved', 'all'].includes(req.query.status) ? req.query.status : 'open';
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const filter = {};
    if (status !== 'all') filter.status = status;
    if (ISSUE_SOURCES.includes(req.query.source)) filter.source = req.query.source;
    if (req.query.userId === 'none') filter.userId = null;
    else if (req.query.userId) {
      if (!mongoose.isValidObjectId(req.query.userId)) return res.status(400).json({ error: 'Not a valid account id' });
      filter.userId = new mongoose.Types.ObjectId(String(req.query.userId));
    }
    const q = String(req.query.q || '').trim().slice(0, 100);
    if (q) {
      const re = new RegExp(escapeRe(q), 'i');
      filter.$or = [{ message: re }, { area: re }, { kind: re }];
    }

    const [rows, total, openBySource, users] = await Promise.all([
      Issue.find(filter).sort({ lastSeenAt: -1 }).limit(limit).lean(),
      Issue.countDocuments(filter),
      Issue.aggregate([
        { $match: { status: 'open' } },
        { $group: { _id: '$source', issues: { $sum: 1 }, occurrences: { $sum: '$count' } } },
      ]),
      User.find({}, { email: 1 }).lean(),
    ]);
    const emailOf = new Map(users.map(u => [id(u._id), u.email]));

    res.json({
      issues: rows.map(r => ({
        id: id(r._id), userId: id(r.userId), userEmail: r.userId ? (emailOf.get(id(r.userId)) || '(deleted account)') : null,
        source: r.source, area: r.area, kind: r.kind, message: r.message, detail: r.detail, meta: r.meta || {},
        count: r.count, firstSeenAt: r.firstSeenAt, lastSeenAt: r.lastSeenAt, status: r.status, resolvedAt: r.resolvedAt,
      })),
      total,
      open: Object.fromEntries(openBySource.map(g => [g._id, { issues: g.issues, occurrences: g.occurrences }])),
      users: users.map(u => ({ id: id(u._id), email: u.email })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/admin/issues/status { ids: [...], status: 'open'|'resolved' }
 * Explicit ids only — never "everything matching a filter", so what changes is
 * exactly what the admin was looking at.
 */
router.post('/issues/status', async (req, res) => {
  try {
    const { ids, status } = req.body || {};
    if (!['open', 'resolved'].includes(status)) return res.status(400).json({ error: 'status must be open or resolved' });
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(v => mongoose.isValidObjectId(v))) {
      return res.status(400).json({ error: 'Send 1-500 issue ids' });
    }
    const r = await Issue.updateMany(
      { _id: { $in: ids } },
      { $set: { status, resolvedAt: status === 'resolved' ? new Date() : null } },
    );
    res.json({ ok: true, updated: r.modifiedCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Sending ───────────────────────────────────────────────────────────────────
// How the app is coping with email across every account: what is sending right
// now, what ran, what is scheduled, how close each Gmail is to its cap, and
// whether the scheduler is actually firing. Counts, timestamps and the senders'
// own addresses — no recipient, subject or body leaves this endpoint, except
// the raw failure reason on a batch (same choice as the Issues tab).

const LIVE_JOB = ['pending', 'processing', 'paused'];
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const IST_MS = 5.5 * HOUR;

// What each scheduled job is ASKED to do: paths are .github/workflows, `inngest:`
// names are Inngest crons (lib/campaigns/inngest.js, lib/mailbox/inngest.js).
// Mirrors SCHEDULE in lib/cronBeat.js.
const CRONS = [
  { name: '/api/check-mailbox', label: 'Mailbox check (GitHub)', everyMin: 5 },
  { name: '/api/campaigns/run-due', label: 'Campaign releases (GitHub)', everyMin: 60 },
  { name: 'inngest:mailbox-sweep', label: 'Mailbox check', everyMin: 120 },
  { name: 'inngest:campaigns-run-due', label: 'Campaign releases', everyMin: 60 },
];

const countWhere = (cond) => ({ $size: { $filter: { input: '$items', as: 'i', cond } } });
const st = (v) => ({ $eq: ['$$i.status', v] });

/** How long before a live batch with nothing happening counts as stuck. */
function stallAfterMs(job) {
  if (job.sendMode === 'drip') return Math.max(3 * HOUR / Math.max(1, job.ratePerHour || 5), 20 * MIN);
  return 10 * MIN;
}

/** Most common failure text of a batch, with its count. */
function topError(errors) {
  const m = new Map();
  for (const e of errors || []) if (e) m.set(e, (m.get(e) || 0) + 1);
  let best = null;
  for (const [msg, n] of m) if (!best || n > best.n) best = { msg, n };
  return best;
}

/** When a running campaign next releases, IST hour rules as runDueCampaigns. */
function nextRelease(c, now) {
  const today = istDateKey(new Date(now));
  const ist = new Date(now + IST_MS);
  const slotToday = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), c.runHourIst || 0, 0, 0) - IST_MS;
  const releasedToday = c.lastReleaseOn === today;
  if (!releasedToday && now >= slotToday) return { at: slotToday, dueNow: true };
  return { at: releasedToday ? slotToday + DAY : slotToday, dueNow: false };
}

/** GET /api/admin/sending?days=7 */
router.get('/sending', async (req, res) => {
  try {
    const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
    const now = Date.now();
    const since = new Date(now - days * DAY);
    const todayStart = istMidnight(new Date(now));

    const [jobs, campaigns, users, beats] = await Promise.all([
      SendJob.aggregate([   // DELIBERATELY UNSCOPED — see file header
        { $match: { $or: [
          { status: { $in: LIVE_JOB } },
          { createdAt: { $gte: since } },
          { updatedAt: { $gte: todayStart } },
        ] } },
        { $project: {
          userId: 1, campaignId: 1, status: 1, sendMode: 1, ratePerHour: 1, chunkSize: 1,
          senderEmail: 1, createdAt: 1, updatedAt: 1,
          total: { $size: '$items' },
          sent: countWhere(st('sent')),
          failed: countWhere(st('failed')),
          skipped: countWhere(st('skipped')),
          pending: countWhere(st('pending')),
          sentToday: countWhere({ $and: [st('sent'), { $gte: ['$$i.processedAt', todayStart] }] }),
          failedToday: countWhere({ $and: [st('failed'), { $gte: ['$$i.processedAt', todayStart] }] }),
          firstAt: { $min: '$items.processedAt' },
          lastAt: { $max: '$items.processedAt' },
          errors: { $slice: [{ $map: {
            input: { $filter: { input: '$items', as: 'i', cond: st('failed') } }, as: 'i', in: '$$i.error',
          } }, 100] },
        } },
        { $sort: { createdAt: -1 } },
        { $limit: 1000 },
      ]),
      Campaign.find({ deleted: { $ne: true } },
        { userId: 1, name: 1, status: 1, contactsPerDay: 1, ratePerHour: 1, runHourIst: 1,
          lastReleaseOn: 1, lastReleaseAt: 1, lastError: 1, stats: 1 }).lean(),
      User.find({}, { email: 1, status: 1 }).lean(),
      CronBeat.find({}).lean(),
    ]);

    const emailOf = new Map(users.map(u => [id(u._id), u.email]));
    const campName = new Map(campaigns.map(c => [id(c._id), c.name]));
    const who = (uid) => (uid ? emailOf.get(id(uid)) || '(deleted account)' : '(no account)');

    const shape = (j) => {
      const lastAt = j.lastAt ? new Date(j.lastAt).getTime() : null;
      const createdAt = new Date(j.createdAt).getTime();
      const delay = j.sendMode === 'drip' ? HOUR / Math.max(1, j.ratePerHour || 5) : 1500;
      const live = LIVE_JOB.includes(j.status);
      // Drip items are fanned out at creation with fixed spacing, so the
      // last one is due at createdAt + (total-1)*delay.
      const etaAt = live && j.pending > 0 ? Math.max(now, createdAt + (j.total - 1) * delay) : null;
      const idleMs = now - (lastAt || createdAt);
      const stalled = (j.status === 'processing' || j.status === 'pending') && j.pending > 0
        && idleMs > stallAfterMs(j)
        // A drip that has not reached its next slot yet is waiting, not stuck.
        && !(j.sendMode === 'drip' && createdAt + (j.total - j.pending) * delay > now - stallAfterMs(j));
      const top = topError(j.errors);
      return {
        id: id(j._id), userId: id(j.userId), userEmail: who(j.userId), senderEmail: j.senderEmail || '',
        campaignId: j.campaignId || null, campaignName: j.campaignId ? campName.get(String(j.campaignId)) || '(deleted campaign)' : null,
        status: j.status, sendMode: j.sendMode || 'sequential', ratePerHour: j.ratePerHour || null,
        total: j.total, sent: j.sent, failed: j.failed, skipped: j.skipped, pending: j.pending,
        createdAt: j.createdAt, firstAt: j.firstAt || null, lastAt: j.lastAt || null, updatedAt: j.updatedAt,
        etaAt: etaAt ? new Date(etaAt) : null, idleMs, stalled,
        topError: top ? top.msg : null, topErrorCount: top ? top.n : 0,
      };
    };

    const shaped = jobs.map(shape);
    const live = shaped.filter(j => LIVE_JOB.includes(j.status));
    const past = shaped.filter(j => !LIVE_JOB.includes(j.status) && new Date(j.createdAt) >= since);

    // Per-account Gmail load today. inFlight counts promised-but-unsent items,
    // like sendHeadroom(), so three drips cannot each look safe on their own.
    const load = new Map();
    for (const j of jobs) {
      const k = id(j.userId);
      const cur = load.get(k) || { userId: k, userEmail: who(j.userId), sentToday: 0, failedToday: 0, inFlight: 0, errors: [] };
      cur.sentToday += j.sentToday;
      cur.failedToday += j.failedToday;
      if (j.status === 'pending' || j.status === 'processing') cur.inFlight += j.pending;
      if (j.failedToday) cur.errors.push(...(j.errors || []));
      load.set(k, cur);
    }
    const accounts = [...load.values()]
      .filter(a => a.sentToday || a.failedToday || a.inFlight)
      .map(({ errors, ...a }) => {
        const top = topError(errors);
        return { ...a, cap: DAILY_SEND_CAP, usedPct: Math.round(((a.sentToday + a.inFlight) / DAILY_SEND_CAP) * 100),
          failRate: a.sentToday + a.failedToday ? Math.round((a.failedToday / (a.sentToday + a.failedToday)) * 100) : 0,
          topError: top ? top.msg : null };
      })
      .sort((a, b) => (b.sentToday + b.inFlight) - (a.sentToday + a.inFlight));

    // Scheduled campaign batches.
    const upcoming = campaigns
      .filter(c => c.status === 'running' && (c.stats?.pending || 0) > 0)
      .map(c => {
        const nr = nextRelease(c, now);
        const per = Math.max(1, c.contactsPerDay || 20);
        const pending = c.stats.pending;
        return {
          campaignId: id(c._id), name: c.name, userId: id(c.userId), userEmail: who(c.userId),
          nextAt: new Date(nr.at), dueNow: nr.dueNow, overdueMs: nr.dueNow ? now - nr.at : 0,
          batch: Math.min(per, pending), pending, perDay: per, ratePerHour: c.ratePerHour || 5,
          batchHours: Math.round((Math.min(per, pending) / Math.max(1, c.ratePerHour || 5)) * 10) / 10,
          daysLeft: Math.ceil(pending / per), lastReleaseAt: c.lastReleaseAt || null, lastError: c.lastError || null,
        };
      })
      .sort((a, b) => a.nextAt - b.nextAt);

    const crons = CRONS.map(c => {
      const b = beats.find(x => x.name === c.name);
      const recent = (b?.recent || []).map(d => new Date(d).getTime());
      const in24h = recent.filter(t => t >= now - DAY);
      const gaps = in24h.slice(1).map((t, i) => t - in24h[i]);
      return {
        ...c, lastAt: b?.lastAt || null, lastStatus: b?.lastStatus ?? null, lastMs: b?.lastMs ?? null,
        lastOkAt: b?.lastOkAt || null, lastSummary: b?.lastSummary || null,
        runs24h: in24h.length, expected24h: Math.round(1440 / c.everyMin),
        medianGapMin: gaps.length ? Math.round(gaps.sort((x, y) => x - y)[Math.floor(gaps.length / 2)] / MIN) : null,
      };
    });

    await notifyStalledCrons();

    // ── Things worth a look, worst first ──
    const alerts = [];
    for (const j of live.filter(x => x.stalled)) {
      alerts.push({ level: 'critical', area: 'batch', text: `A ${j.sendMode} batch for ${j.userEmail} has sent nothing for ${Math.round(j.idleMs / MIN)} min with ${j.pending} still queued.`, ref: j.id, userId: j.userId });
    }
    for (const a of accounts) {
      if (a.failedToday >= 5 && a.failRate >= 50) {
        alerts.push({ level: 'critical', area: 'account', text: `${a.userEmail}: ${a.failRate}% of today's sends failed (${a.failedToday}). Most common: ${a.topError || 'unknown'}`, ref: a.userId, userId: a.userId });
      }
      if (a.usedPct >= 100) alerts.push({ level: 'critical', area: 'account', text: `${a.userEmail} is at ${a.sentToday + a.inFlight} of ${a.cap} for today, counting what is queued — over the Gmail daily cap.`, ref: a.userId, userId: a.userId });
      else if (a.usedPct >= 80) alerts.push({ level: 'warning', area: 'account', text: `${a.userEmail} is at ${a.usedPct}% of the ${a.cap}/day Gmail cap, counting what is queued.`, ref: a.userId, userId: a.userId });
    }
    for (const u of upcoming.filter(x => x.dueNow && x.overdueMs > 2 * HOUR)) {
      alerts.push({ level: 'warning', area: 'campaign', text: `Campaign "${u.name}" (${u.userEmail}) has been due for ${Math.round(u.overdueMs / HOUR)}h and not released — waiting on the scheduler.`, ref: u.campaignId, userId: u.userId });
    }
    for (const c of campaigns.filter(x => x.status === 'failed')) {
      alerts.push({ level: 'critical', area: 'campaign', text: `Campaign "${c.name}" (${who(c.userId)}) is in a failed state: ${c.lastError || 'no error recorded'}`, ref: id(c._id), userId: id(c.userId) });
    }
    for (const j of live.filter(x => x.status === 'paused' && now - new Date(x.updatedAt).getTime() > DAY)) {
      alerts.push({ level: 'info', area: 'batch', text: `A batch for ${j.userEmail} has been paused for ${Math.round((now - new Date(j.updatedAt).getTime()) / DAY)} day(s) with ${j.pending} unsent.`, ref: j.id, userId: j.userId });
    }
    for (const c of crons) {
      if (!c.lastAt) alerts.push({ level: 'warning', area: 'scheduler', text: `${c.label} has not been seen since tracking started.`, ref: c.name });
      else if (c.lastStatus >= 400) alerts.push({ level: 'critical', area: 'scheduler', text: `${c.label}'s last run returned HTTP ${c.lastStatus}.`, ref: c.name });
      else if (now - new Date(c.lastAt).getTime() > Math.max(3 * c.everyMin * MIN, 3 * HOUR)) {
        alerts.push({ level: 'warning', area: 'scheduler', text: `${c.label} last ran ${Math.round((now - new Date(c.lastAt).getTime()) / HOUR)}h ago (asked for every ${c.everyMin} min).`, ref: c.name });
      }
    }
    const rank = { critical: 0, warning: 1, info: 2 };
    alerts.sort((a, b) => rank[a.level] - rank[b.level]);

    const sum = (arr, k) => arr.reduce((n, x) => n + (x[k] || 0), 0);
    res.json({
      now: new Date(now), days, dailyCap: DAILY_SEND_CAP,
      totals: {
        liveBatches: live.filter(j => j.status !== 'paused').length,
        pausedBatches: live.filter(j => j.status === 'paused').length,
        stalled: live.filter(j => j.stalled).length,
        queued: sum(live.filter(j => j.status !== 'paused'), 'pending'),
        sentToday: sum(accounts, 'sentToday'),
        failedToday: sum(accounts, 'failedToday'),
        sendingAccounts: accounts.length,
        pastBatches: past.length,
        pastSent: sum(past, 'sent'), pastFailed: sum(past, 'failed'), pastSkipped: sum(past, 'skipped'),
        scheduledToday: upcoming.filter(u => new Date(u.nextAt).getTime() < todayStart.getTime() + DAY).reduce((n, u) => n + u.batch, 0),
      },
      alerts, live, past: past.slice(0, 300), upcoming, accounts, crons,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/admin/sending/timeline?range=24h|7d|30d&scope=all|campaigns — every account on one chart. */
router.get('/sending/timeline', async (req, res) => {
  try {
    const range = ['24h', '7d', '30d'].includes(req.query.range) ? req.query.range : '7d';
    const scope = req.query.scope === 'campaigns' ? 'campaigns' : 'all';
    res.json(await buildTimeline({ range, scope, fleet: true }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Gemini logs ───────────────────────────────────────────────────────────────
// Every request to an AI provider, for anybody, in full. Written by lib/aiCallLog.js.

const AI_RANGES = { '1h': HOUR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY };
const AI_FEATURES = ['classify', 'draft', 'discover', 'sources', 'naukri', 'applynote', 'profilecard', 'command', 'other'];
const AI_FAILED = ['rate-limited', 'auth', 'transient', 'bad-output', 'aborted'];
const preview = (v, n) => { const t = String(v || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

/** Midnight in California — when Gemini's free daily quota resets. */
function pacificMidnight(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(now).map(p => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offset = asUtc - Math.floor(now.getTime() / 1000) * 1000;
  return new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day) - offset);
}

// ── AI keys rollout ──────────────────────────────────────────────────────────
// The switch that moves everyone onto their own AI keys (lib/ai/keys.js), the
// grace date, and how many accounts are ready.

async function aiRolloutView() {
  const cfg = await aiKeys.getAiKeysConfig({ fresh: true });
  const [users, keyed] = await Promise.all([
    User.find(inApp({ status: 'active' }), { aiOwnerFallback: 1 }).lean(),
    Settings.find({ $or: aiKeys.PROVIDERS.map(p => ({ [`aiKeys.${p}Enc`]: { $nin: ['', null] } })) }, { userId: 1, aiKeys: 1 }).lean(),
  ]);
  const keysOf = new Map(keyed.map(s => [id(s.userId), s.aiKeys || {}]));
  // Groq is required; Gemini/Cerebras are backups. A backup without Groq is "no key".
  let withBackup = 0, groqOnly = 0, fallback = 0, none = 0;
  for (const u of users) {
    const k = keysOf.get(id(u._id)) || {};
    if (k.groqEnc && (k.geminiEnc || k.cerebrasEnc)) withBackup++;
    else if (k.groqEnc) groqOnly++;
    else if (u.aiOwnerFallback === true) fallback++;
    else none++;
  }
  return {
    enforce: cfg.enforce, graceUntil: cfg.graceUntil, enforcedAt: cfg.enforcedAt,
    inGrace: cfg.enforce && aiKeys.inGrace(cfg),
    counts: { active: users.length, withBackup, groqOnly, fallback, none },
  };
}

router.get('/ai-keys/rollout', async (req, res) => {
  try { res.json(await aiRolloutView()); } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/admin/ai-keys/rollout { enforce?: boolean, graceUntil?: iso|null }
router.put('/ai-keys/rollout', async (req, res) => {
  try {
    const body = req.body || {};
    const change = {};
    if (body.enforce !== undefined) {
      if (typeof body.enforce !== 'boolean') return res.status(400).json({ error: 'enforce must be true or false' });
      change.enforce = body.enforce;
    }
    if (body.graceUntil !== undefined) {
      const d = body.graceUntil === null ? null : new Date(body.graceUntil);
      if (d && Number.isNaN(d.getTime())) return res.status(400).json({ error: 'graceUntil is not a date' });
      change.graceUntil = d;
    }
    const admin = await User.findById(req.userId, { email: 1 }).lean();
    await aiKeys.setAiKeysConfig({ ...change, admin: { id: req.userId, email: admin ? admin.email : '' } });
    // Announce now rather than at the next hourly sweep. Best-effort: the sweep catches up.
    require('../inngest').inngest.send({ name: 'ai-keys/sweep', data: {} })
      .catch(err => console.error('[ai-keys] sweep event failed:', err.message));
    logEvent({
      userId: req.userId, category: 'admin', action: 'ai-keys-rollout',
      message: `AI keys rollout: ${JSON.stringify(change)}`, meta: change,
    }).catch(() => {});
    res.json(await aiRolloutView());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/admin/ai-calls?range=1h|24h|7d|30d&provider=&feature=&outcome=ok|failed|<kind>
 *   &userId=|none&model=&source=live|history&runId=&q=&slowMs=&before=<iso>&limit=
 * Rows are previews; GET /ai-calls/:id has the full prompt and output.
 */
router.get('/ai-calls', async (req, res) => {
  try {
    const range = AI_RANGES[req.query.range] ? req.query.range : '24h';
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const since = new Date(Date.now() - AI_RANGES[range]);

    // Filters the cards respect too: who and what for. Provider and outcome only
    // narrow the table, so the cards keep comparing the providers side by side.
    const base = { createdAt: { $gte: since } };
    if (req.query.userId === 'none') base.userId = null;
    else if (req.query.userId) {
      if (!mongoose.isValidObjectId(req.query.userId)) return res.status(400).json({ error: 'Not a valid account id' });
      base.userId = new mongoose.Types.ObjectId(String(req.query.userId));
    }
    if (AI_FEATURES.includes(req.query.feature)) base.feature = req.query.feature;

    const filter = { ...base };
    if (req.query.runId) { delete filter.createdAt; filter.runId = String(req.query.runId).slice(0, 40); }
    if (req.query.provider) filter.provider = String(req.query.provider).slice(0, 40);
    // 'owner' includes rows from before keySource existed: those were all the owner's keys.
    if (req.query.keySource === 'user') filter.keySource = 'user';
    else if (req.query.keySource === 'owner') filter.keySource = { $ne: 'user' };
    // Which of an account's keys: its position (1 = key 1) and/or its last 4 characters.
    const keyNo = Number(req.query.keyNo);
    if (Number.isInteger(keyNo) && keyNo > 0) filter.keyNo = keyNo;
    const keyTail = String(req.query.keyTail || '').trim().slice(0, 8);
    if (keyTail) filter.keyTail = keyTail;
    if (req.query.model) filter.model = String(req.query.model).slice(0, 120);
    if (['live', 'history'].includes(req.query.source)) filter.source = req.query.source === 'live' ? { $ne: 'history' } : 'history';
    if (req.query.outcome === 'failed') filter.outcome = { $ne: 'ok' };
    else if (req.query.outcome === 'ok' || AI_FAILED.includes(req.query.outcome)) filter.outcome = req.query.outcome;
    const slowMs = Number(req.query.slowMs);
    if (slowMs > 0) filter.latencyMs = { $gte: slowMs };
    const q = String(req.query.q || '').trim().slice(0, 100);
    if (q) {
      const re = new RegExp(escapeRe(q), 'i');
      filter.$or = [{ prompt: re }, { output: re }, { error: re }, { 'context.contactEmail': re }, { 'context.contactName': re }, { 'context.company': re }];
    }
    const page = { ...filter };
    if (req.query.before) {
      const b = new Date(String(req.query.before));
      if (!Number.isNaN(b.getTime())) page.createdAt = { ...(page.createdAt || {}), $lt: b };
    }

    const sum = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });
    const [rows, total, byProvider, byFeature, byKey, geminiToday, models, users] = await Promise.all([
      AiCall.find(page, { system: 0, params: 0 }).sort({ createdAt: -1 }).limit(limit).lean(),
      AiCall.countDocuments(filter),
      AiCall.aggregate([
        { $match: base },
        { $group: {
          _id: '$provider',
          calls: { $sum: 1 },
          ok: sum({ $eq: ['$outcome', 'ok'] }),
          rateLimited: sum({ $eq: ['$outcome', 'rate-limited'] }),
          failed: sum({ $and: [{ $ne: ['$outcome', 'ok'] }, { $ne: ['$outcome', 'rate-limited'] }] }),
          avgLatencyMs: { $avg: { $cond: [{ $eq: ['$outcome', 'ok'] }, '$latencyMs', null] } },
          maxLatencyMs: { $max: '$latencyMs' },
          tokensIn: { $sum: { $ifNull: ['$tokens.input', 0] } },
          tokensOut: { $sum: { $ifNull: ['$tokens.output', 0] } },
          tokensThinking: { $sum: { $ifNull: ['$tokens.thinking', 0] } },
          lastAt: { $max: '$createdAt' },
          // {at, error} objects compare by `at` first, so $max is the latest failure.
          lastFailure: { $max: { $cond: [{ $eq: ['$outcome', 'ok'] }, null, { at: '$createdAt', error: '$error', outcome: '$outcome' }] } },
        } },
        { $sort: { calls: -1 } },
      ]),
      AiCall.aggregate([
        { $match: base },
        { $group: { _id: '$feature', calls: { $sum: 1 }, ok: sum({ $eq: ['$outcome', 'ok'] }) } },
      ]),
      // Per key: each account's own keys side by side (key 1 / key 2 …), so an uneven
      // spread, an exhausted key or a rejected one is visible. Owner calls are one row per provider.
      AiCall.aggregate([
        { $match: base },
        { $group: {
          _id: { provider: '$provider', own: { $eq: ['$keySource', 'user'] }, keyNo: '$keyNo', keyTail: '$keyTail', userId: { $cond: [{ $eq: ['$keySource', 'user'] }, '$userId', null] } },
          calls: { $sum: 1 },
          ok: sum({ $eq: ['$outcome', 'ok'] }),
          rateLimited: sum({ $eq: ['$outcome', 'rate-limited'] }),
          auth: sum({ $eq: ['$outcome', 'auth'] }),
          tokens: { $sum: { $ifNull: ['$tokens.total', 0] } },
          lastAt: { $max: '$createdAt' },
        } },
        { $sort: { calls: -1 } }, { $limit: 60 },
      ]),
      // The OWNER key's allowance only — a user's own Gemini key has its own.
      AiCall.countDocuments({ provider: 'gemini', keySource: { $ne: 'user' }, createdAt: { $gte: pacificMidnight(new Date()) } }),
      AiCall.distinct('model', { createdAt: { $gte: since } }),
      User.find({}, { email: 1 }).lean(),
    ]);
    const emailOf = new Map(users.map(u => [id(u._id), u.email]));

    res.json({
      range,
      calls: rows.map(r => ({
        id: id(r._id), at: r.createdAt,
        userId: id(r.userId), userEmail: r.userId ? (emailOf.get(id(r.userId)) || '(deleted account)') : null,
        feature: r.feature, runId: r.runId, attempt: r.attempt, provider: r.provider, model: r.model, method: r.method,
        outcome: r.outcome, status: r.status, latencyMs: r.latencyMs, error: r.error,
        keySource: r.keySource || 'owner', keyNo: r.keyNo || null, keyTail: r.keyTail || null,
        finishReason: r.finishReason, tokens: r.tokens || {}, result: r.result || null, context: r.context || {},
        promptPreview: preview(r.prompt, 160), outputPreview: preview(r.output, 200),
        source: r.source || 'live', note: r.note || null,
      })),
      total,
      nextBefore: rows.length === limit ? rows[rows.length - 1].createdAt : null,
      providers: byProvider.map(p => ({ provider: p._id, ...p, _id: undefined })),
      features: Object.fromEntries(byFeature.map(f => [f._id, { calls: f.calls, ok: f.ok }])),
      keys: byKey.map(k => ({
        provider: k._id.provider, own: !!k._id.own, keyNo: k._id.keyNo || null, keyTail: k._id.keyTail || null,
        userId: id(k._id.userId), userEmail: k._id.userId ? (emailOf.get(id(k._id.userId)) || '(deleted account)') : null,
        calls: k.calls, ok: k.ok, rateLimited: k.rateLimited, auth: k.auth, tokens: k.tokens, lastAt: k.lastAt,
      })),
      geminiToday,
      geminiModel: process.env.GEMINI_MODEL || 'gemini-3-flash-preview',
      providerOrder: require('../lib/classify/providers').order(),
      configured: require('../lib/classify/providers').configuredChain().map(p => p.name),
      models: models.filter(Boolean).sort(),
      users: users.map(u => ({ id: id(u._id), email: u.email })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** GET /api/admin/ai-calls/:id — one request in full, plus the other attempts of its run. */
router.get('/ai-calls/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Not a valid id' });
    const r = await AiCall.findById(req.params.id).lean();
    if (!r) return res.status(404).json({ error: 'That call is gone (logs are kept 30 days)' });
    const [user, siblings] = await Promise.all([
      r.userId ? User.findById(r.userId, { email: 1 }).lean() : null,
      r.runId ? AiCall.find({ runId: r.runId }, { provider: 1, model: 1, outcome: 1, latencyMs: 1, attempt: 1, error: 1, createdAt: 1 }).sort({ attempt: 1 }).lean() : [],
    ]);
    res.json({
      id: id(r._id), at: r.createdAt,
      userId: id(r.userId), userEmail: r.userId ? (user ? user.email : '(deleted account)') : null,
      feature: r.feature, runId: r.runId, attempt: r.attempt, provider: r.provider, model: r.model, method: r.method,
      outcome: r.outcome, status: r.status, latencyMs: r.latencyMs, error: r.error, finishReason: r.finishReason,
      keySource: r.keySource || 'owner', keyNo: r.keyNo || null, keyTail: r.keyTail || null,
      tokens: r.tokens || {}, params: r.params || null, result: r.result || null, context: r.context || {},
      system: r.system, prompt: r.prompt, output: r.output,
      source: r.source || 'live', note: r.note || null,
      run: siblings.map(s => ({ id: id(s._id), attempt: s.attempt, provider: s.provider, model: s.model, outcome: s.outcome, latencyMs: s.latencyMs, error: s.error, at: s.createdAt })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.sanitizeForAdmin = sanitizeForAdmin;

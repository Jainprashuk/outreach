/**
 * Idle pause: after 15 days without a visit, everything that runs on its own
 * for an account stops until the person comes back and presses Continue.
 *
 *   day 12  warning email ('idle-pause-warning')
 *   day 15  User.idlePausedAt set, live SendJobs paused (reason 'idle'),
 *           paused email ('idle-paused')
 *   later   popover on the next visit → Continue → resumeIdleUser()
 *
 * "A visit" is a PERSON using the portal: lastActiveAt (requireAuth →
 * touchActivity) or lastLoginAt. Worker polls, cron and automated sends never
 * count, so an account whose worker is busy but whose owner never looks is
 * exactly what this catches.
 *
 * Logging in does not clear the pause; only Continue (or an admin) does. Manual
 * actions taken while paused still work — the person is clearly here.
 *
 * Every scheduled path asks one of: pausedUserIds() / filterActive() (sweeps
 * over many users) or isIdlePaused() (per-request, the worker claim routes).
 * Admins are never paused.
 *
 * Switch (AppConfig key 'idlePause', mode):
 *   'dry-run'  the default, also for a missing row: the sweep only reports
 *   'on'       warns and pauses. liveSince (first switch-on) is the rollout
 *              floor: nobody's idle days are counted from before it.
 *   'off'      the sweep does nothing. Accounts already paused stay paused
 *              (every gate reads the flag, whatever the mode) until they
 *              press Continue or an admin resumes them.
 */
const User = require('../models/User');
const AppConfig = require('../models/AppConfig');
const Settings = require('../models/Settings');
const SendJob = require('../models/SendJob');
const Campaign = require('../models/Campaign');
const CampaignRow = require('../models/CampaignRow');
const NaukriConfig = require('../models/NaukriConfig');
const ScrapeSchedule = require('../models/ScrapeSchedule');
const SourceConfig = require('../models/SourceConfig');
const Lead = require('../models/Lead');
const NaukriJob = require('../models/NaukriJob');
const { inApp } = require('./apps');
const { pauseAllForUser, resumeAllForUser } = require('./userSending');
const { PLATFORM_IDS, siteOf, isEnabled, labelOf } = require('./platforms');

const DAY_MS = 24 * 60 * 60 * 1000;
const IDLE_WARN_DAYS = 12;
const IDLE_PAUSE_DAYS = 15;
const IDLE_REASON = 'idle';
const MODES = ['off', 'dry-run', 'on'];
const KEY = 'idlePause';

// ── Switch ───────────────────────────────────────────────────────────────────

async function getIdlePauseConfig() {
  const row = await AppConfig.findOne({ key: KEY }, { idlePause: 1 }).lean();
  const c = (row && row.idlePause) || {};
  return { mode: MODES.includes(c.mode) ? c.mode : 'dry-run', liveSince: c.liveSince || null };
}

async function setIdlePauseMode(mode, admin) {
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(', ')}`);
  await AppConfig.updateOne(
    { key: KEY },
    {
      $set: { 'idlePause.mode': mode },
      $push: { changes: { $each: [{ field: 'idlePause.mode', value: mode, by: admin.id, byEmail: admin.email, at: new Date() }], $slice: -200 } },
    },
    { upsert: true },
  );
  // Only the first time: switching off and on again must not restart everyone's clock.
  if (mode === 'on') {
    await AppConfig.updateOne({ key: KEY, 'idlePause.liveSince': null }, { $set: { 'idlePause.liveSince': new Date() } });
  }
  _paused.at = 0;
  _one.clear();
  return getIdlePauseConfig();
}

// ── Who is idle ──────────────────────────────────────────────────────────────

/** When this account's quiet spell began. */
function idleAnchor(u, liveSince) {
  return [u.lastActiveAt, u.lastLoginAt, u.createdAt, liveSince]
    .filter(Boolean).map(d => new Date(d))
    .reduce((x, y) => (y > x ? y : x), new Date(0));
}

const pauseOnFor = (u, liveSince) => new Date(idleAnchor(u, liveSince).getTime() + IDLE_PAUSE_DAYS * DAY_MS);
const warnKey = (u, liveSince) => `idle-warn:${idleAnchor(u, liveSince).toISOString()}`;
const pausedKey = (u) => `idle-paused:${new Date(u.idlePausedAt).toISOString()}`;

const SWEEP_FIELDS = { email: 1, name: 1, isAdmin: 1, lastActiveAt: 1, lastLoginAt: 1, createdAt: 1, idlePausedAt: 1 };

/** Active, non-admin, not-yet-paused accounts of this app. `only` limits it to some ids (tests). */
const sweepUsers = (only = null) => User.find(inApp({
  status: 'active', isAdmin: { $ne: true }, idlePausedAt: null,
  ...(only ? { _id: { $in: only } } : {}),
}), SWEEP_FIELDS).lean();

/**
 * What the sweep would do now, without doing it: { warn: [...], pause: [...] }.
 * Each entry: { userId, email, idleDays, anchor, key }. Used by the sweep in
 * both modes and by the admin preview.
 */
async function idlePlan(now = new Date(), cfg = null, { only = null } = {}) {
  cfg = cfg || await getIdlePauseConfig();
  // Dry-run before the first switch-on has no rollout floor yet: preview as if
  // it went on today, which is what will actually happen.
  const liveSince = cfg.liveSince || (cfg.mode === 'on' ? null : now);
  const users = await sweepUsers(only);
  const warn = [], pause = [];
  for (const u of users) {
    const anchor = idleAnchor(u, liveSince);
    const idleMs = now - anchor;
    const entry = { userId: u._id, email: u.email, anchor, idleDays: Math.floor(idleMs / DAY_MS), pauseOn: pauseOnFor(u, liveSince) };
    if (idleMs >= IDLE_PAUSE_DAYS * DAY_MS) pause.push(entry);
    else if (idleMs >= IDLE_WARN_DAYS * DAY_MS) warn.push({ ...entry, key: warnKey(u, liveSince) });
  }
  return { warn, pause, liveSince, mode: cfg.mode };
}

/**
 * The daily sweep's write half. Pauses everyone due and returns the email
 * candidates for both types. In dry-run or off it writes nothing.
 */
async function runIdleSweep(now = new Date(), { only = null } = {}) {
  const cfg = await getIdlePauseConfig();
  const plan = await idlePlan(now, cfg, { only });
  if (cfg.mode !== 'on') {
    return { mode: cfg.mode, wouldWarn: plan.warn.map(w => w.email), wouldPause: plan.pause.map(p => p.email), candidates: [] };
  }

  const candidates = plan.warn.map(w => ({ userId: w.userId, type: 'idle-pause-warning', key: w.key }));
  const paused = [];
  for (const p of plan.pause) {
    // Conditional, so a parallel sweep or a visit that just cleared it wins.
    const r = await User.updateOne({ _id: p.userId, idlePausedAt: null }, { $set: { idlePausedAt: now } });
    if (!r.modifiedCount) continue;
    _one.delete(String(p.userId));
    _paused.at = 0;
    try {
      await pauseAllForUser(p.userId, IDLE_REASON);
    } catch (err) {
      // The flag is set, so every gate already skips them; a live batch that
      // failed to pause here is caught by the send workers' own status check.
      console.error(`[idle-pause] pausing sends for ${p.userId} failed:`, err.message);
    }
    paused.push(p.email);
    candidates.push({ userId: p.userId, type: 'idle-paused', key: pausedKey({ idlePausedAt: now }) });
  }
  return { mode: 'on', warned: plan.warn.length, paused, candidates };
}

/** Continue. Returns what was resumed, or null when the account was not paused. */
async function resumeIdleUser(userId) {
  const user = await User.findOneAndUpdate(
    { _id: userId, idlePausedAt: { $ne: null } },
    { $set: { idlePausedAt: null } },
    { projection: { idlePausedAt: 1 } },   // the doc BEFORE the update: when the pause began
  ).lean();
  _one.delete(String(userId));
  _paused.at = 0;
  if (!user) return null;
  const out = await resumeAllForUser(userId, IDLE_REASON);
  return { ...out, pausedAt: user.idlePausedAt };
}

// ── Gates ────────────────────────────────────────────────────────────────────

// One query per sweep, shared for a few seconds across sweeps that start together.
const _paused = { at: 0, ids: new Set() };
async function pausedIdSet() {
  if (Date.now() - _paused.at < 10_000) return _paused.ids;
  const ids = await User.distinct('_id', { idlePausedAt: { $ne: null } });
  _paused.ids = new Set(ids.map(String));
  _paused.at = Date.now();
  return _paused.ids;
}

/** ObjectIds of paused accounts — for `userId: { $nin: … }` filters. */
async function pausedUserIds() {
  const set = await pausedIdSet();
  return [...set];
}

/** `ids` without the paused ones. Keeps the input's element type. */
async function filterActive(ids) {
  const set = await pausedIdSet();
  return set.size ? ids.filter(id => !set.has(String(id))) : ids;
}

// Per-account answer for the worker claim routes, which poll every ~20s.
const ONE_TTL_MS = 60_000;
const _one = new Map();   // userId -> { at, paused }
async function isIdlePaused(userId) {
  const id = String(userId);
  const hit = _one.get(id);
  if (hit && Date.now() - hit.at < ONE_TTL_MS) return hit.paused;
  const u = await User.findById(userId, { idlePausedAt: 1 }).lean();
  const paused = !!(u && u.idlePausedAt);
  _one.set(id, { at: Date.now(), paused });
  if (_one.size > 5000) _one.clear();
  return paused;
}

// ── What is switched on (emails + popover) ───────────────────────────────────

/**
 * Only what is actually on for this account. `paused` true counts SendJobs that
 * the idle pause holds, false the ones still live (the warning).
 */
async function pauseSummary(userId, { paused = false } = {}) {
  const since = new Date(Date.now() - 30 * DAY_MS);
  const [campaigns, sendJobs, naukri, scrape, sources, settings, leads, jobs] = await Promise.all([
    Campaign.find({ userId, status: 'running', deleted: { $ne: true } }, { _id: 1 }).lean(),
    SendJob.countDocuments(paused
      ? { userId, status: 'paused', pauseReason: IDLE_REASON }
      : { userId, status: { $in: ['pending', 'processing'] } }),
    NaukriConfig.findOne({ userId }, { enabled: 1, schedule: 1, platforms: 1 }).lean(),
    ScrapeSchedule.exists({ userId, enabled: true }),
    SourceConfig.findOne({ userId }, { hnOn: 1, webOn: 1 }).lean(),
    Settings.findOne({ userId }, { gmailAppPasswordEnc: 1 }).lean(),
    Lead.exists({ userId, createdAt: { $gte: since }, deleted: { $ne: true } }),
    NaukriJob.exists({ userId, createdAt: { $gte: since }, deleted: { $ne: true } }),
  ]);
  const queued = campaigns.length
    ? await CampaignRow.countDocuments({ userId, campaignId: { $in: campaigns.map(c => c._id) }, status: 'pending' })
    : 0;
  const jobSites = [];
  if (naukri) {
    for (const id of PLATFORM_IDS) {
      const site = siteOf(naukri, id);
      if (site && isEnabled(site, id) && site.schedule && site.schedule.enabled) jobSites.push(labelOf(id));
    }
  }
  return {
    paused,
    campaigns: campaigns.length,
    queued,
    sendJobs,
    jobSites,
    scrapes: !!scrape,
    sources: [sources && sources.hnOn && 'HN Who is hiring', sources && sources.webOn && 'web search'].filter(Boolean),
    enrichment: !!(leads || jobs),
    mailbox: !!(settings && settings.gmailAppPasswordEnc),
  };
}

const plural = (n, one, many) => `${Number(n).toLocaleString('en-IN')} ${n === 1 ? one : many}`;
const andList = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** The summary as short plain lines, the same in both emails and the popover. */
function summaryLines(s) {
  return [
    s.campaigns ? `${plural(s.campaigns, 'running campaign', 'running campaigns')}${s.queued ? ` (${plural(s.queued, 'email', 'emails')} still queued)` : ''}` : '',
    s.sendJobs ? `${plural(s.sendJobs, 'send batch', 'send batches')} ${s.paused ? 'on hold' : 'in progress'}` : '',
    s.jobSites.length ? `Scheduled job runs and auto-apply on ${andList(s.jobSites)}` : '',
    s.scrapes ? 'Scheduled lead scraping' : '',
    s.sources.length ? `Daily job imports from ${andList(s.sources)}` : '',
    s.enrichment ? 'Daily company research for your leads' : '',
    s.mailbox ? 'Reply and bounce checks on your Gmail' : '',
  ].filter(Boolean);
}

module.exports = {
  IDLE_WARN_DAYS, IDLE_PAUSE_DAYS, IDLE_REASON, DAY_MS,
  getIdlePauseConfig, setIdlePauseMode,
  idleAnchor, pauseOnFor, warnKey, pausedKey, idlePlan, runIdleSweep, resumeIdleUser,
  pausedUserIds, filterActive, isIdlePaused,
  pauseSummary, summaryLines,
};

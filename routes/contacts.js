const express = require('express');
const mongoose = require('mongoose');
const Contact = require('../models/Contact');
const SendJob = require('../models/SendJob');
const ActivityLog = require('../models/ActivityLog');
const { COOLDOWN_LABEL, inCooldown, cooldownRemaining } = require('../lib/cooldown');
const { loadInterviewSets, isInInterview } = require('../lib/interviewGuard');
const { importContacts } = require('../lib/contactImport');
const { classifyReply } = require('../lib/replyClassifier');
const { chainFor } = require('../lib/classify/providers');
const { deadline } = require('../lib/http');
const actionQueue = require('../lib/actionQueue');
const { setGmailStar } = require('../lib/mailbox/gmailStar');
const contactList = require('../lib/contactList');
const contactListDb = require('../lib/contactListDb');
const analyticsSummary = require('../lib/analyticsSummary');
const { queueAnalytics } = require('../lib/queueAnalytics');
const Interview = require('../models/Interview');

const router = express.Router();

const REPLY_CATEGORIES = Contact.schema.path('replyCategory').enumValues;

const serialize = (doc) => {
  const obj = { ...doc };
  obj.id = doc._id.toString();
  delete obj._id;
  delete obj.__v;
  return obj;
};

const BASE_FILTER = { deleted: { $ne: true } };

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

const buildFilter = (tab) => {
  if (tab === 'sent')         return { ...BASE_FILTER, status: 'sent' };
  if (tab === 'bounced')      return { ...BASE_FILTER, status: 'bounced' };
  if (tab === 'replied')      return { ...BASE_FILTER, status: 'replied' };
  if (tab === 'remaining')    return { ...BASE_FILTER, status: 'queued' };
  if (tab === 'in-campaign')  return { ...BASE_FILTER, status: 'in-campaign' };
  if (tab === 'pending')      return { ...BASE_FILTER, approvalStatus: 'pending' };
  // `sent` only — a contact who already replied is a live conversation, and
  // nudging them again three days later reads as a bot. Chasing them is the
  // Interviews section's job, not outreach's.
  if (tab === 'followup-due') return {
    ...BASE_FILTER,
    status: 'sent',
    followUpSentAt: null,
    lastSentAt: { $lt: new Date(Date.now() - THREE_DAYS_MS) },
  };
  if (tab === 'follow-up-sent') return { ...BASE_FILTER, status: 'follow-up-sent' };
  if (tab === 'follow-up-replied') return { ...BASE_FILTER, status: 'follow-up-replied' };
  if (tab === 'closed')         return { ...BASE_FILTER, status: 'closed' };
  if (tab === 'no-openings') return { ...BASE_FILTER, status: 'no-openings' };
  if (tab === 'in-review')   return { ...BASE_FILTER, status: 'in-review' };
  if (tab === 'blocked')     return { ...BASE_FILTER, status: 'blocked' };
  return { ...BASE_FILTER };
};

// Proven complete by scripts/parity/analytics-view.js, which records every field
// the analytics code touches.
const ANALYTICS_FIELDS = {
  name: 1, email: 1, company: 1, status: 1, template: 1, statusHistory: 1,
  lastSentAt: 1, repliedAt: 1, followUpSentAt: 1, createdAt: 1, updatedAt: 1,
};

// Pages that only ever read a few of the contacts get just those — the same objects,
// in the same order, that the full list gave them. The order is taken from the very
// query the full list runs (only the fields the predicate needs are fetched), because
// many contacts share a createdAt (a bulk import) and a narrower query can return
// such ties in a different order — for Send step 3 that order is the send order.
// The predicates are the pages' own, verbatim (`keep`), and `match` is the same rule
// for the database, so only the subset is ever downloaded. The {userId, createdAt}
// index scan gives the full list's order, ties included, without a sort of its own.
// Proven by scripts/parity/*-view.js.
const SUBSET_VIEWS = {
  // pages/Mailbox.tsx: queued (GET /api/actions' match) or with an inbound message.
  mailbox: {
    keep: c => actionQueue.STATES.includes(c.action && c.action.state)
      || (c.thread || []).some(t => t.direction === 'inbound'),
    match: { $or: [
      { $and: [{ $eq: [{ $type: '$action' }, 'object'] }, { $in: [{ $ifNull: ['$action.state', null] }, actionQueue.STATES] }] },
      { $anyElementTrue: [{ $map: {
        input: { $cond: [{ $isArray: '$thread' }, '$thread', []] },
        in: { $eq: ['$$this.direction', 'inbound'] },
      } }] },
    ] },
  },
  // pages/send/Step3.tsx: the approved queue it sends, and the pending ones it counts.
  send: {
    keep: c => (c.status === 'queued' && c.approvalStatus === 'approved') || c.approvalStatus === 'pending',
    match: { $or: [
      { $and: [{ $eq: ['$status', 'queued'] }, { $eq: ['$approvalStatus', 'approved'] }] },
      { $eq: ['$approvalStatus', 'pending'] },
    ] },
  },
};

async function subsetView({ match }, filter) {
  const docs = await Contact.find({ ...filter, $expr: match }, { 'thread.html': 0 })
    .sort({ createdAt: -1 }).hint({ userId: 1, createdAt: -1 }).lean();
  return docs.map(serialize);
}

// GET /api/contacts
router.get('/', async (req, res) => {
  try {
    const { tab, page, limit, ids, view } = req.query;
    const filter = { ...buildFilter(tab), userId: req.userId };
    if (ids) {
      const idList = ids.split(',').filter(Boolean);
      filter._id = { $in: idList };
    }
    // ?view=mailbox / ?view=send — a subset of the full list: the same objects in the
    // same order, just fewer of them. See SUBSET_VIEWS.
    if (Object.hasOwn(SUBSET_VIEWS, view || '')) return res.json(await subsetView(SUBSET_VIEWS[view], filter));

    // Every page loads this list, so it leaves out each message's html body: the Mailbox
    // renders plain text only, and html is by far the heaviest part of a long thread.
    // ?view=analytics — every contact, but only the fields the Analytics page reads
    // (lib/analytics.ts, lib/interviewAnalytics.ts, pages/Analytics.tsx).
    const projection = view === 'analytics' ? ANALYTICS_FIELDS : { 'thread.html': 0 };
    const q = Contact.find(filter, projection).sort({ createdAt: -1 }).lean();

    if (page && limit) {
      const p = Math.max(1, parseInt(page, 10));
      const l = Math.min(500, Math.max(1, parseInt(limit, 10)));
      const [total, contacts] = await Promise.all([
        Contact.countDocuments(filter),
        q.skip((p - 1) * l).limit(l),
      ]);
      return res.json({ contacts: contacts.map(serialize), total, page: p, limit: l, pages: Math.ceil(total / l) });
    }

    const contacts = await q;
    res.json(contacts.map(serialize));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts/sent?page=&limit=&q= — the Mailbox's Sent tab: every contact this
// app has emailed, newest send first, one page at a time (it can be thousands, so it is
// never part of ?view=mailbox). `q` matches name, email or company.
router.get('/sent', async (req, res) => {
  try {
    const filter = { ...BASE_FILTER, userId: req.userId, lastSentAt: { $ne: null } };
    const q = String(req.query.q || '').trim().slice(0, 100);
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: re }, { email: re }, { company: re }];
    }
    const p = Math.max(1, parseInt(req.query.page, 10) || 1);
    const l = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const [total, contacts] = await Promise.all([
      Contact.countDocuments(filter),
      Contact.find(filter, { 'thread.html': 0 }).sort({ lastSentAt: -1, _id: -1 })
        .skip((p - 1) * l).limit(l).lean(),
    ]);
    res.json({ contacts: contacts.map(serialize), total, page: p, pages: Math.ceil(total / l) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts/list — one page of the Dashboard / Contacts table, with the
// tab counts, filtered and sorted on the server by lib/contactList.js (a port of
// the browser code that used to do this over every contact).
//   ?tab=&q=&status=&approval=&template=&category=&source=
//   &createdFrom=&createdTo=&sentFrom=&sentTo=&repliedFrom=&repliedTo=  (ISO instants)
//   &sort=&dir=   (Dashboard only)   &page=&limit=   &ids=1 (also every filtered id, in order)
router.get('/list', async (req, res) => {
  try {
    // Computed in the database; the in-memory version, which downloads every
    // contact, only for an account with data the database version can't match.
    res.json(await contactListDb.listResponse(Contact, req.userId, req.query, serialize)
      || await contactListDb.memoryListResponse(Contact, req.userId, req.query, serialize));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts/analytics-summary?tz=<IANA zone> — everything the Outreach
// analytics page derives from contacts, computed in the database (lib/analyticsSummary.js).
// `tz` is the browser's, for its day/weekday/hour buckets.
const validTz = (tz) => {
  try { if (tz) { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } } catch (_) { /* below */ }
  return 'UTC';
};
router.get('/analytics-summary', async (req, res) => {
  try {
    const [summary, queue] = await Promise.all([
      analyticsSummary.summary(Contact, Interview, req.userId, { tz: validTz(req.query.tz) }),
      // The Needs you queue, for its own card. Added beside the summary, not inside it.
      queueAnalytics(Contact, req.userId),
    ]);
    res.json({ ...summary, queue });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts/analytics-activity — just the Recent activity card's contact side,
// which the page asks for again every minute.
router.get('/analytics-activity', async (req, res) => {
  try {
    const scope = { userId: new mongoose.Types.ObjectId(String(req.userId)), deleted: { $ne: true } };
    res.json(await analyticsSummary.activity(Contact.collection, scope, Date.now()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts/stats — single aggregation instead of 4 countDocuments
// GET /api/contacts/companies — your companies with how many contacts each, for the
// Contacts company filter. Spelling variants that differ only in case or spacing
// are one company, shown as its most common spelling.
router.get('/companies', async (req, res) => {
  try {
    const rows = await Contact.aggregate([
      { $match: { ...BASE_FILTER, userId: new mongoose.Types.ObjectId(String(req.userId)), company: { $nin: [null, ''] } } },
      { $group: { _id: '$company', n: { $sum: 1 } } },
    ]);
    const by = new Map();
    for (const r of rows) {
      const name = String(r._id).trim().replace(/\s+/g, ' ');
      if (!name) continue;
      const key = name.toLowerCase();
      const e = by.get(key) || { company: name, n: 0, best: 0 };
      e.n += r.n;
      if (r.n > e.best) { e.best = r.n; e.company = name; }
      by.set(key, e);
    }
    const companies = [...by.values()].sort((a, b) => b.n - a.n || a.company.localeCompare(b.company))
      .map(({ company, n }) => ({ company, n }));
    res.json({ companies });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Campaign wizard duplicate count: every address you have, lowercased — the same
// set it used to build from the full list, without downloading the contacts.
router.get('/emails', async (req, res) => {
  try {
    const docs = await Contact.find({ ...BASE_FILTER, userId: req.userId }, { email: 1, _id: 0 }).lean();
    const emails = new Set();
    for (const d of docs) if (d.email) emails.add(String(d.email).toLowerCase());
    res.json({ emails: [...emails] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/stats', async (req, res) => {
  try {
    const [agg] = await Contact.aggregate([
      { $match: { ...BASE_FILTER, userId: req.userId } },
      { $group: {
        _id: null,
        total:        { $sum: 1 },
        sent:         { $sum: { $cond: [{ $eq: ['$status', 'sent'] },      1, 0] } },
        bounced:      { $sum: { $cond: [{ $eq: ['$status', 'bounced'] },   1, 0] } },
        replied:      { $sum: { $cond: [{ $eq: ['$status', 'replied'] },   1, 0] } },
        followUpReplied: { $sum: { $cond: [{ $eq: ['$status', 'follow-up-replied'] }, 1, 0] } },
        failed:       { $sum: { $cond: [{ $eq: ['$status', 'failed'] },    1, 0] } },
        pending:      { $sum: { $cond: [{ $eq: ['$approvalStatus', 'pending'] }, 1, 0] } },
        remaining:    { $sum: { $cond: [{ $eq: ['$status', 'queued'] },    1, 0] } },
        followUpDue:  { $sum: { $cond: [{ $and: [
          { $eq: ['$status', 'sent'] },
          { $eq: [{ $ifNull: ['$followUpSentAt', null] }, null] },
          // Same rule as the list (lib/contactListDb.js followUpDue): a missing
          // lastSentAt is null, which $lt would count as older than any date.
          { $ne: [{ $ifNull: ['$lastSentAt', null] }, null] },
          { $lte: ['$lastSentAt', new Date(Date.now() - THREE_DAYS_MS)] },
        ]}, 1, 0] }},
        followUpSent: { $sum: { $cond: [{ $eq: ['$status', 'follow-up-sent'] }, 1, 0] } },
        closed:       { $sum: { $cond: [{ $eq: ['$status', 'closed'] },         1, 0] } },
        noOpenings:  { $sum: { $cond: [{ $eq: ['$status', 'no-openings'] }, 1, 0] } },
        inReview:    { $sum: { $cond: [{ $eq: ['$status', 'in-review'] },   1, 0] } },
        blocked:     { $sum: { $cond: [{ $eq: ['$status', 'blocked'] },     1, 0] } },
      }},
    ]);
    const zero = { total: 0, sent: 0, bounced: 0, replied: 0, followUpReplied: 0, failed: 0, pending: 0, remaining: 0, followUpDue: 0, followUpSent: 0, closed: 0, noOpenings: 0, inReview: 0, blocked: 0 };
    res.json(agg ? { total: agg.total, sent: agg.sent, bounced: agg.bounced, replied: agg.replied, followUpReplied: agg.followUpReplied, failed: agg.failed, pending: agg.pending, remaining: agg.remaining, followUpDue: agg.followUpDue, followUpSent: agg.followUpSent, closed: agg.closed, noOpenings: agg.noOpenings, inReview: agg.inReview, blocked: agg.blocked } : zero);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/contacts/retry-failed — reset all failed contacts to queued
router.post('/retry-failed', async (req, res) => {
  try {
    const failedContacts = await Contact.find({ ...BASE_FILTER, userId: req.userId, status: 'failed' }, { _id: 1 }).lean();
    if (failedContacts.length === 0) return res.json({ ok: true, retried: 0 });
    await Contact.updateMany(
      { _id: { $in: failedContacts.map(c => c._id) }, userId: req.userId },
      { $set: { status: 'queued', approvalStatus: 'approved' } }
    );
    res.json({ ok: true, retried: failedContacts.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/contacts/reset-for-send — reset selected contacts back to queued+pending so they can flow through step2→step3
router.post('/reset-for-send', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'Expected a non-empty ids array' });
    }
    // Contacts emailed inside the cooldown window, blocklisted, already in the
    // interview pipeline, or with a reply you haven't answered are left completely
    // alone — they keep their real status instead of being parked at `queued`.
    const all = await Contact.find({ _id: { $in: ids }, userId: req.userId, deleted: { $ne: true } }).lean();
    const interviewSets = await loadInterviewSets(req.userId);
    const inInterview = (c) => isInInterview({ id: c._id, email: c.email }, interviewSets);
    const skipped = all.filter(c => c.status === 'in-campaign' || c.status === 'blocked' || inCooldown(c) || inInterview(c) || actionQueue.hasUnansweredReply(c));
    const skippedIds = new Set(skipped.map(c => String(c._id)));
    const eligibleIds = all.filter(c => !skippedIds.has(String(c._id))).map(c => c._id);

    if (eligibleIds.length > 0) {
      await Contact.updateMany(
        { _id: { $in: eligibleIds }, userId: req.userId },
        {
          $set: { status: 'queued', approvalStatus: 'pending', editedSubject: null, editedBody: null },
          $push: { statusHistory: { status: 'queued', changedAt: new Date(), note: 'Reset for sending' } },
        }
      );
    }

    const contacts = await Contact.find({ _id: { $in: eligibleIds }, userId: req.userId }).lean();
    res.json({
      ok: true,
      contacts: contacts.map(serialize),
      cooldownLabel: COOLDOWN_LABEL,
      skipped: skipped.map(c => ({
        id: String(c._id), name: c.name, email: c.email, status: c.status,
        lastSentAt: c.lastSentAt, remainingMs: cooldownRemaining(c),
        reason: c.status === 'in-campaign' ? 'in_campaign'
          : c.status === 'blocked' ? 'blocked'
          : inInterview(c) ? 'in_interview'
          : inCooldown(c) ? 'cooldown'
          : 'replied',
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/contacts — bulk create
router.post('/', async (req, res) => {
  try {
    const rows = req.body;
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'Expected a non-empty array of contacts' });
    }
    if (rows.some(r => !r.name || !r.email)) {
      return res.status(400).json({ error: 'Each contact requires name and email' });
    }

    // Dedupe + insert live in lib/contactImport.js so /api/leads/move-to-outreach
    // applies exactly the same rules.
    // fillBlanks: a row whose address is already a contact fills only that contact's
    // EMPTY company/role — an existing value is never overwritten.
    const { created, invalidEmails, filled } = await importContacts(rows, req.userId, { fillBlanks: true });
    if (created.length === 0 && invalidEmails.length === rows.length) {
      return res.status(400).json({
        error: `None of these are valid email addresses (e.g. "${invalidEmails[0]}"). Check which column is mapped to Email.`,
        invalidEmails: invalidEmails.slice(0, 20),
      });
    }

    res.status(201).json({
      created,
      // `skipped` keeps meaning "already existed" — invalid rows are reported apart.
      skipped: rows.length - created.length - invalidEmails.length,
      invalid: invalidEmails.length,
      invalidEmails: invalidEmails.slice(0, 20),
      filled,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/contacts — bulk update (array of {id, ...fields})
router.patch('/', async (req, res) => {
  try {
    const updates = req.body;
    if (!Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ error: 'Expected non-empty array of updates' });
    }
    const allowed = new Set(['approvalStatus', 'status', 'editedSubject', 'editedBody', 'template', 'messageId', 'sentSubject', 'repliedAt', 'replySnippet', 'replyRead']);
    const ops = updates.map(({ id, ...rest }) => {
      const patch = {};
      for (const key of Object.keys(rest)) {
        if (allowed.has(key)) patch[key] = rest[key];
      }
      return { updateOne: { filter: { _id: id, userId: req.userId }, update: { $set: patch } } };
    });
    await Contact.bulkWrite(ops, { ordered: false });
    res.json({ ok: true, count: ops.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Best-effort subject/body to (re)classify from: prefers the latest captured inbound
// thread entry (full body), falling back to the truncated replySnippet for contacts whose
// thread hasn't been backfilled yet.
const latestClassifiableContent = (contact) => {
  const inbound = [...(contact.thread || [])]
    .filter(t => t.direction === 'inbound')
    .sort((a, b) => new Date(b.at) - new Date(a.at))[0];
  return {
    subject: inbound?.subject || (contact.sentSubject ? `Re: ${contact.sentSubject}` : ''),
    body: inbound?.text || contact.replySnippet || '',
  };
};

// When the latest inbound message was received — the thread's newest inbound entry, or
// repliedAt for rows whose thread was never captured.
const latestInboundAt = (contact) => {
  const times = (contact.thread || []).filter(t => t.direction === 'inbound').map(t => new Date(t.at).getTime());
  return times.length ? new Date(Math.max(...times)) : contact.repliedAt;
};

// Stores a classification made after the reply arrived (backfill, or the Classify button),
// and places the contact in the queue if the reply was still waiting on this verdict. An
// item you've already dealt with by hand stays where you put it.
const applyVerdict = (contact, verdict) => {
  const { category, reasoning, success, provider } = verdict;
  if (success) {
    contact.replyCategory = category;
    contact.replyCategoryReasoning = reasoning;
    contact.replyCategorizedAt = new Date();
    contact.classifiedBy = provider;
  }
  contact.replyClassifierOk = success;

  const at = latestInboundAt(contact);
  if (!contact.lastInboundAt && at) contact.lastInboundAt = at;
  const a = contact.action || {};
  const pending = !a.state || (a.state === 'needs-you' && a.reason === 'unclassified');
  if (pending && at) contact.action = actionQueue.onInbound(null, verdict, at).action;
};

// Backfill target: contacts who ACTUALLY REPLIED before the thread/classification pipeline
// existed — i.e. `repliedAt` is set. Mailbox is a conversation view, not a sent-mail log, so
// a contact who was only ever emailed and never replied has nothing to backfill here.
// Deliberately keyed off `repliedAt` rather than `status` — status gets overwritten by manual
// triage (e.g. a replied contact marked `closed`/`no-openings`/`in-review` after you've read
// it), but `repliedAt` never gets touched by that. `replyClassifierOk` (not `replyCategory`)
// is what decides whether classification still needs (re)running — see models/Contact.js.
const needsBackfillFilter = {
  ...BASE_FILTER,
  repliedAt: { $ne: null },
  $or: [
    // Only when there was a send to recover: runBackfillBatch adds the outbound entry only
    // if `lastSentAt` is set. Without this guard a contact who replied but was never
    // emailed by the app matched forever, so the Mailbox backfill loop never emptied.
    { lastSentAt: { $ne: null }, thread: { $not: { $elemMatch: { direction: 'outbound' } } } },
    { thread: { $not: { $elemMatch: { direction: 'inbound' } } } },
    { replyClassifierOk: { $ne: true } },
  ],
};

// The backlog for one account. Without an AI key it may use (lib/ai/keys.js), a reply
// that still needs sorting can't be sorted — matching it anyway would hand the Mailbox
// loop and the cron the same contacts forever. They come back the moment a key is added.
const backfillFilterFor = async (userId) => {
  if ((await chainFor(userId)).length) return { ...needsBackfillFilter, userId };
  return {
    ...needsBackfillFilter,
    $or: needsBackfillFilter.$or.filter(c => !('replyClassifierOk' in c)),
    userId,
  };
};

// GET /api/contacts/backfill-replies/count — how many legacy sends/replies still need backfilling
router.get('/backfill-replies/count', async (req, res) => {
  try {
    const count = await Contact.countDocuments(await backfillFilterFor(req.userId));
    res.json({ count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Processes one bounded batch of the backfill backlog (so a single call can't run past the
// serverless function timeout, and so a classifier rate limit only burns through part of the
// backlog per call instead of failing the whole thing). Shared by the manual "Backfill now"
// button (POST /backfill-replies below) and the automatic mailbox-check cron (server.js), so
// the backlog also drains in the background without anyone visiting Mailbox.
//
// `limit` alone is not a time bound — 50 contacts at a few seconds each overruns the 60s
// serverless cap on its own — so the batch also runs against a wall clock and returns short.
// The caller already loops until `remaining` is 0, so a partial batch just means one more
// round trip, whereas a killed function means the work done so far is lost.
const BACKFILL_BUDGET_MS = 20_000;

const runBackfillBatch = async (limit, userId) => {
  const filter = await backfillFilterFor(userId);
  const contacts = await Contact.find(filter).limit(limit);
  const budget = deadline(BACKFILL_BUDGET_MS);
  let processed = 0;

  for (const contact of contacts) {
    if (budget.expired()) break;
    const hasOutboundThread = (contact.thread || []).some(t => t.direction === 'outbound');
    if (contact.lastSentAt && !hasOutboundThread) {
      // The actual rendered body was never persisted before thread capture existed — only
      // messageId/sentSubject survive a send. editedBody (a user override made before
      // sending) is the closest recoverable approximation; otherwise say so plainly rather
      // than fabricating content.
      contact.thread.push({
        direction: 'outbound',
        subject: contact.sentSubject || '',
        text: contact.editedBody || '(original message body was not stored — sent before thread capture was added)',
        html: '',
        messageId: contact.messageId || null,
        inReplyTo: null,
        at: contact.lastSentAt,
      });
    }

    const hasInboundThread = (contact.thread || []).some(t => t.direction === 'inbound');
    if (contact.repliedAt && !hasInboundThread) {
      contact.thread.push({
        direction: 'inbound',
        subject: contact.sentSubject ? `Re: ${contact.sentSubject}` : '',
        text: contact.replySnippet || '',
        html: '',
        messageId: null,
        inReplyTo: contact.messageId || null,
        at: contact.repliedAt,
      });
    }
    if (!contact.replyClassifierOk) {
      const { subject, body } = latestClassifiableContent(contact);
      const verdict = await classifyReply({
        subject, body, contactEmail: contact.email, contactName: contact.name, userId,
      }, { signal: budget.signal });
      applyVerdict(contact, verdict);
    }
    await contact.save();
    processed++;
  }

  const remaining = await Contact.countDocuments(filter);
  return { processed, remaining };
};

// POST /api/contacts/backfill-replies — processes one bounded batch via runBackfillBatch; the
// frontend calls this repeatedly until `remaining` is 0.
router.post('/backfill-replies', async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, Number(req.body?.limit) || 20));
    const result = await runBackfillBatch(limit, req.userId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/contacts/:id/classify-reply — manual (re)trigger for a contact whose latest reply
// hasn't been successfully classified (replyClassifierOk is false) — e.g. every configured
// provider was rate-limited during the automatic attempt. Re-classifies from the latest
// inbound message and returns the updated contact either way, so the UI can show the new state.
router.post('/:id/classify-reply', async (req, res) => {
  try {
    const contact = await Contact.findOne({ _id: req.params.id, userId: req.userId });
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    if (!contact.repliedAt) return res.status(400).json({ error: 'This contact has no reply to classify yet' });

    const { subject, body } = latestClassifiableContent(contact);
    const verdict = await classifyReply({
      subject, body, contactEmail: contact.email, contactName: contact.name, userId: req.userId,
    });
    applyVerdict(contact, verdict);
    await contact.save();

    if (verdict.noKey) return res.status(409).json({ error: 'Sorting replies with AI needs your own free AI key. Add one in Settings → AI keys.', code: 'AI_KEY_REQUIRED' });
    if (!verdict.success) return res.status(502).json({ error: 'Every classifier provider failed — they may all still be rate-limited. Try again shortly.' });
    res.json(serialize(contact.toObject()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts/:id/thread — full mailbox-style conversation (outbound + inbound, in order)
router.get('/:id/thread', async (req, res) => {
  try {
    const contact = await Contact.findOne({ _id: req.params.id, userId: req.userId }, 'name email company thread replyCategory replyCategoryReasoning').lean();
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    const thread = [...(contact.thread || [])].sort((a, b) => new Date(a.at) - new Date(b.at));
    res.json({
      name: contact.name, email: contact.email, company: contact.company,
      replyCategory: contact.replyCategory, replyCategoryReasoning: contact.replyCategoryReasoning,
      thread,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts/:id/fail-reason — look up error from SendJob items (for contacts failed before failReason was added to Contact)
router.get('/:id/fail-reason', async (req, res) => {
  try {
    const contact = await Contact.findOne({ _id: req.params.id, userId: req.userId }, 'status failReason').lean();
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    if (contact.failReason) return res.json({ reason: contact.failReason });
    const job = await SendJob.findOne(
      { userId: req.userId, items: { $elemMatch: { contactId: req.params.id, status: 'failed' } } },
      { 'items.$': 1 }
    ).lean();
    const reason = job?.items?.[0]?.error || null;
    if (reason) {
      await Contact.findOneAndUpdate({ _id: req.params.id, userId: req.userId }, { failReason: reason });
    }
    res.json({ reason });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/contacts/:id — soft-delete (sets deleted: true, hides from all queries)
router.delete('/:id', async (req, res) => {
  try {
    const contact = await Contact.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId },
      { deleted: true, deletedAt: new Date() },
      { returnDocument: 'after', lean: true }
    );
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/contacts/bulk-delete { ids } — the same soft delete as DELETE /:id,
// for many contacts in one round trip instead of one request each.
//
// The Logs page must read exactly as if each contact had been deleted on its
// own, so this writes the per-contact rows auditHttpMutations would have
// written for those DELETEs, and opts out of its own single row.
router.post('/bulk-delete', async (req, res) => {
  req.skipAudit = true;
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const valid = ids.filter(id => mongoose.isValidObjectId(id));
    const found = valid.length
      ? await Contact.find({ _id: { $in: valid }, userId: req.userId }, { _id: 1 }).lean()
      : [];
    const deleted = found.map(c => String(c._id));
    if (deleted.length) {
      await Contact.updateMany(
        { _id: { $in: deleted }, userId: req.userId },
        { deleted: true, deletedAt: new Date() },
      );
    }

    // A bad id made the single route throw (500); a missing one returned 404.
    const deletedSet = new Set(deleted);
    const status = id => deletedSet.has(id) ? 200 : (mongoose.isValidObjectId(id) ? 404 : 500);
    await ActivityLog.insertMany(ids.map(id => {
      const code = status(id);
      return {
        userId: req.userId,
        category: 'contacts',
        action: code === 200 ? 'delete' : 'failed',
        message: code === 200 ? 'Contacts deleted' : `Contacts action failed (HTTP ${code})`,
        // Router-relative, as the middleware sees req.path once the response finishes.
        meta: { path: `/${id}`, method: 'DELETE', statusCode: code },
      };
    })).catch(err => console.error('Activity log write failed:', err.message));

    res.json({ ok: true, deleted, failed: ids.length - deleted.length });
  } catch (err) {
    req.skipAudit = false; // nothing was logged per contact — let the request itself be recorded
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/contacts/:id
router.patch('/:id', async (req, res) => {
  try {
    const allowed = ['approvalStatus', 'status', 'editedSubject', 'editedBody', 'template', 'messageId', 'sentSubject', 'repliedAt', 'replySnippet', 'replyRead'];
    const update = {};
    for (const key of allowed) {
      if (key in req.body) update[key] = req.body[key];
    }
    // A category you pick by hand is final for this reply: it's marked classified (so the
    // backfill leaves it alone) and moves the conversation to where that category belongs.
    // The next reply from them is classified afresh.
    if ('replyCategory' in req.body) {
      const category = req.body.replyCategory;
      if (!REPLY_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Unknown reply category' });
      Object.assign(update, {
        replyCategory: category,
        replyCategoryReasoning: 'Set by you',
        replyCategorizedAt: new Date(),
        classifiedBy: 'manual',
        replyClassifierOk: true,
        action: actionQueue.forCategory(category, new Date()),
      });
    }
    if ('important' in req.body) {
      if (typeof req.body.important !== 'boolean') return res.status(400).json({ error: 'important must be true or false' });
      update.important = req.body.important;
      update.importantAt = req.body.important ? new Date() : null;
    }
    const op = { $set: update };
    if (update.status) {
      op.$push = { statusHistory: { status: update.status, changedAt: new Date(), note: 'Manual status change' } };
    }
    let contact = await Contact.findOneAndUpdate({ _id: req.params.id, userId: req.userId }, op, { returnDocument: 'after', lean: true });
    if (!contact) return res.status(404).json({ error: 'Contact not found' });
    // Mirror the star to Gmail. The app's flag stands either way; a failed push is retried
    // by the next mailbox scan (lib/mailbox/gmailStar.js syncStars).
    if ('important' in update) {
      const gmailStar = await setGmailStar(req.userId, contact, update.important);
      contact = await Contact.findOneAndUpdate({ _id: contact._id, userId: req.userId }, {
        $set: {
          importantGmailPending: gmailStar === 'failed',
          importantInGmail: gmailStar === 'ok' && update.important,
        },
      }, { returnDocument: 'after', lean: true }) || contact;
      return res.json({ ...serialize(contact), gmailStar });
    }
    res.json(serialize(contact));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.runBackfillBatch = runBackfillBatch;
// For scripts/parity — the exact code the views run.
module.exports.subsetView = subsetView;
module.exports.SUBSET_VIEWS = SUBSET_VIEWS;

// The command palette's two reads (client/src/components/palette):
//
//   GET /api/search?q=&types=&limit=   — what the user typed, across every kind of record
//                                       they own, a few hits per kind.
//   GET /api/search/targets?type=&…    — the records a structured filter picks, for an
//                                       "Ask" command's preview before it runs.
//
// Both only read, and only the caller's own rows: every query starts from
// { userId: req.userId } and leaves soft-deleted rows out. The server returns records,
// never client routes — the palette decides where each kind opens.
const express = require('express');
const Contact = require('../models/Contact');
const Lead = require('../models/Lead');
const NaukriJob = require('../models/NaukriJob');
const Interview = require('../models/Interview');
const Campaign = require('../models/Campaign');
const Template = require('../models/Template');
const Prospect = require('../models/Prospect');
const RecruiterLookup = require('../models/RecruiterLookup');
const ScoringPolicy = require('../models/ScoringPolicy');
const Blocklist = require('../models/Blocklist');
const CompanyPattern = require('../models/CompanyPattern');
const actionQueue = require('../lib/actionQueue');
const { keyFor } = require('../lib/companyKey');
const { platformQuery, isPlatform } = require('../lib/platforms');
const { containsRegex } = require('../lib/escapeRegex');

const router = express.Router();

const NOT_DELETED = { deleted: { $ne: true } };
const MAX_MS = 800;
const domainOf = (email) => (String(email || '').split('@')[1] || '').toLowerCase();
const or = (rx, fields) => ({ $or: fields.map(f => ({ [f]: rx })) });
const join = (...parts) => parts.filter(Boolean).join(' · ');

// One entry per kind of record: how to find it and how to describe a hit.
// `companyOf` feeds the derived Companies group.
const KINDS = {
  contact: {
    find: (userId, rx, limit) => Contact.find(
      { userId, ...NOT_DELETED, ...or(rx, ['name', 'email', 'company', 'role']) },
      { name: 1, email: 1, company: 1, role: 1, status: 1, 'action.state': 1, repliedAt: 1 },
    ).sort({ _id: -1 }).limit(limit),
    toResult: c => ({
      title: c.name || c.email,
      subtitle: join(c.role, c.company, c.email),
      // The Mailbox only lists queued conversations and people who replied; anyone else
      // opens in Contacts instead.
      meta: { email: c.email, company: c.company || '', status: c.status, queue: c.action?.state || null, inMailbox: !!(c.action?.state || c.repliedAt) },
    }),
    companyOf: c => ({ company: c.company, domain: domainOf(c.email) }),
  },
  lead: {
    find: (userId, rx, limit) => Lead.find(
      { userId, ...NOT_DELETED, ...or(rx, ['authorName', 'email', 'company', 'role']) },
      { authorName: 1, email: 1, company: 1, role: 1, status: 1, fitScore: 1 },
    ).sort({ fitScore: -1, _id: -1 }).limit(limit),
    toResult: l => ({
      title: l.authorName || l.email || l.company || 'Lead',
      subtitle: join(l.role, l.company, l.email),
      meta: { email: l.email || '', company: l.company || '', status: l.status, fitScore: l.fitScore ?? null },
    }),
    companyOf: l => ({ company: l.company, domain: domainOf(l.email) }),
  },
  job: {
    find: (userId, rx, limit) => NaukriJob.find(
      { userId, ...NOT_DELETED, ...or(rx, ['title', 'company']) },
      { title: 1, company: 1, location: 1, platform: 1, approval: 1, applyStatus: 1, url: 1 },
    ).sort({ lastSeenAt: -1, _id: -1 }).limit(limit),
    toResult: j => ({
      title: j.title || 'Job',
      subtitle: join(j.company, j.location, j.platform || 'naukri'),
      meta: { company: j.company || '', platform: j.platform || 'naukri', approval: j.approval, applyStatus: j.applyStatus || null, url: j.url || '' },
    }),
    companyOf: j => ({ company: j.company }),
  },
  interview: {
    find: (userId, rx, limit) => Interview.find(
      { userId, ...NOT_DELETED, ...or(rx, ['name', 'email', 'company', 'role', 'phone']) },
      { name: 1, email: 1, company: 1, role: 1, status: 1, interviewAt: 1 },
    ).sort({ lastActivityAt: -1, _id: -1 }).limit(limit),
    toResult: i => ({
      title: i.name || i.company || 'Interview',
      subtitle: join(i.role, i.company, i.status),
      meta: { email: i.email || '', company: i.company || '', status: i.status, interviewAt: i.interviewAt || null },
    }),
    companyOf: i => ({ company: i.company, domain: domainOf(i.email) }),
  },
  campaign: {
    find: (userId, rx, limit) => Campaign.find(
      { userId, ...NOT_DELETED, name: rx }, { name: 1, status: 1 },
    ).sort({ createdAt: -1 }).limit(limit),
    toResult: c => ({ title: c.name, subtitle: join('Campaign', c.status), meta: { status: c.status } }),
  },
  template: {
    find: (userId, rx, limit) => Template.find(
      { userId, ...or(rx, ['name', 'subject', 'key']) }, { key: 1, name: 1, subject: 1 },
    ).limit(limit),
    toResult: t => ({ title: t.name || t.key, subtitle: t.subject || '', meta: { key: t.key } }),
  },
  prospect: {
    find: (userId, rx, limit) => Prospect.find(
      { userId, ...NOT_DELETED, ...or(rx, ['name', 'company', 'email', 'domain']) },
      { name: 1, title: 1, company: 1, email: 1, domain: 1 },
    ).sort({ _id: -1 }).limit(limit),
    toResult: p => ({
      title: p.name || p.email || 'Person',
      subtitle: join(p.title, p.company || p.domain, p.email),
      meta: { email: p.email || '', company: p.company || '', domain: p.domain || '' },
    }),
    companyOf: p => ({ company: p.company, domain: p.domain }),
  },
  recruiter: {
    // A lookup log: the same person can appear once per lookup, so over-fetch and
    // keep the newest row per person.
    find: (userId, rx, limit) => RecruiterLookup.find(
      { userId, name: { $nin: ['', null] }, ...or(rx, ['name', 'company', 'email']) },
      { name: 1, company: 1, jobTitle: 1, email: 1, jobId: 1 },
    ).sort({ createdAt: -1 }).limit(limit * 4),
    dedupe: r => `${String(r.name).toLowerCase()}|${String(r.company || '').toLowerCase()}`,
    toResult: r => ({
      title: r.name,
      subtitle: join('Recruiter', r.jobTitle, r.company, r.email),
      meta: { email: r.email || '', company: r.company || '', jobId: r.jobId ? String(r.jobId) : null },
    }),
  },
  rule: {
    find: (userId, rx, limit) => ScoringPolicy.find({ userId, name: rx }, { name: 1 }).limit(limit),
    toResult: p => ({ title: p.name, subtitle: 'Scoring policy', meta: {} }),
  },
  blocklist: {
    find: (userId, rx, limit) => Blocklist.find({ userId, value: rx }, { value: 1, type: 1, reason: 1 }).limit(limit),
    toResult: b => ({ title: b.value, subtitle: join('Blocked', b.type, b.reason), meta: { type: b.type } }),
  },
};
const ALL_TYPES = [...Object.keys(KINDS), 'company'];

// Companies aren't stored anywhere (lib/companyView.js builds the page on demand), so
// the group comes from the companies the other hits name, plus the user's known
// email patterns — the same keys a Company page link uses.
function companyResults(rx, hitsByType, patterns, limit) {
  const seen = new Map();
  const add = ({ company, domain }) => {
    const key = keyFor({ company, domain });
    if (!key || seen.has(key)) return;
    const label = company || domain;
    if (!label || !(rx.test(company || '') || rx.test(domain || ''))) return;
    seen.set(key, { type: 'company', id: key, title: label, subtitle: join('Company', domain), meta: { domain: domain || '', company: company || '' } });
  };
  for (const [type, rows] of Object.entries(hitsByType)) {
    const of = KINDS[type]?.companyOf;
    if (of) rows.forEach(r => add(of(r)));
  }
  patterns.forEach(p => add({ company: p.companyName, domain: p.domain }));
  return [...seen.values()].slice(0, limit);
}

router.get('/', async (req, res) => {
  const started = Date.now();
  const rx = containsRegex(req.query.q, { min: 2 });
  if (!rx) return res.json({ results: [], tookMs: 0 });

  const wanted = String(req.query.types || '').split(',').filter(t => ALL_TYPES.includes(t));
  const types = wanted.length ? wanted : ALL_TYPES;
  const limit = Math.min(20, Math.max(1, parseInt(req.query.limit, 10) || 5));
  const userId = req.userId;

  // Companies are derived from the people/job hits, so those kinds are always read.
  const readKinds = Object.keys(KINDS).filter(t => types.includes(t) || (types.includes('company') && KINDS[t].companyOf));
  const wantCompanies = types.includes('company');
  // The user's known email patterns name companies too; read alongside, not after.
  const patternsP = wantCompanies
    ? CompanyPattern.find({ userId, ...or(rx, ['domain', 'companyName']) }, { domain: 1, companyName: 1 })
      .limit(limit).maxTimeMS(MAX_MS).lean().catch(() => [])
    : Promise.resolve([]);
  const [settled, patterns] = await Promise.all([
    Promise.allSettled(readKinds.map(t => KINDS[t].find(userId, rx, limit).maxTimeMS(MAX_MS).lean())),
    patternsP,
  ]);

  const hitsByType = {};
  readKinds.forEach((t, i) => { if (settled[i].status === 'fulfilled') hitsByType[t] = settled[i].value; });

  const results = [];
  for (const t of types) {
    if (t === 'company') continue;
    const kind = KINDS[t];
    let rows = hitsByType[t] || [];
    if (kind.dedupe) {
      const keys = new Set();
      rows = rows.filter(r => { const k = kind.dedupe(r); if (keys.has(k)) return false; keys.add(k); return true; });
    }
    rows.slice(0, limit).forEach(r => results.push({ type: t, id: String(r._id), ...kind.toResult(r) }));
  }
  if (wantCompanies) results.push(...companyResults(rx, hitsByType, patterns, limit));

  res.json({ results, tookMs: Date.now() - started });
});

// ── Targets for an "Ask" preview ─────────────────────────────────────────────
// Structured filters only (lib/command/catalog.js TARGET_FILTERS); the free-text `q`
// matches the same fields as the search above.
const TARGET_MAX_IDS = 500;
const TARGET_MAX_ITEMS = 50;

const TARGETS = {
  contact: {
    model: Contact,
    filter: (f, now) => [
      NOT_DELETED,
      f.bucket ? actionQueue.bucketFilter(f.bucket, now) : { 'action.state': { $in: actionQueue.STATES } },
      f.company && { company: containsRegex(f.company) },
      f.q && or(containsRegex(f.q), ['name', 'email', 'company', 'role']),
    ],
    item: c => ({ title: c.name || c.email, subtitle: join(c.company, c.email) }),
  },
  job: {
    model: NaukriJob,
    filter: f => [
      NOT_DELETED,
      f.platform && isPlatform(f.platform) && platformQuery(f.platform),
      f.approval && { approval: f.approval },
      f.company && { company: containsRegex(f.company) },
      f.q && or(containsRegex(f.q), ['title', 'company']),
    ],
    item: j => ({ title: j.title, subtitle: join(j.company, j.platform || 'naukri') }),
  },
  interview: {
    model: Interview,
    filter: f => [
      NOT_DELETED,
      f.status && { status: f.status },
      f.company && { company: containsRegex(f.company) },
      f.q && or(containsRegex(f.q), ['name', 'email', 'company', 'role']),
    ],
    item: i => ({ title: i.name || i.company, subtitle: join(i.role, i.company, i.status) }),
  },
  lead: {
    model: Lead,
    filter: f => [
      NOT_DELETED,
      f.status && { status: f.status },
      f.company && { company: containsRegex(f.company) },
      Number.isFinite(f.minScore) && { fitScore: { $gte: f.minScore } },
      f.q && or(containsRegex(f.q), ['authorName', 'email', 'company', 'role']),
    ],
    item: l => ({ title: l.authorName || l.email || l.company, subtitle: join(l.role, l.company) }),
  },
  campaign: {
    model: Campaign,
    filter: f => [
      NOT_DELETED,
      f.status && { status: f.status },
      f.q && { name: containsRegex(f.q) },
    ],
    item: c => ({ title: c.name, subtitle: join('Campaign', c.status) }),
  },
};

router.get('/targets', async (req, res) => {
  try {
    const spec = TARGETS[req.query.type];
    if (!spec) return res.status(400).json({ error: 'Unknown target type' });
    // Strings only: a query like ?status[$ne]=x must not reach Mongo as an operator.
    const f = {};
    for (const k of ['bucket', 'company', 'q', 'platform', 'approval', 'status']) {
      if (typeof req.query[k] === 'string' && req.query[k].trim()) f[k] = req.query[k].trim().slice(0, 100);
    }
    if (req.query.minScore !== undefined) f.minScore = Number(req.query.minScore);
    const parts = spec.filter(f, new Date()).filter(Boolean);
    const query = { userId: req.userId, $and: parts };
    const rows = await spec.model.find(query).sort({ _id: -1 }).limit(TARGET_MAX_IDS).maxTimeMS(3000).lean();
    res.json({
      count: rows.length,
      capped: rows.length === TARGET_MAX_IDS,
      ids: rows.map(r => String(r._id)),
      items: rows.slice(0, TARGET_MAX_ITEMS).map(r => ({ id: String(r._id), ...spec.item(r) })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.ALL_TYPES = ALL_TYPES;

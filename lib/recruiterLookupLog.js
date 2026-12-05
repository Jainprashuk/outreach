// History of recruiter lookups (models/RecruiterLookup.js): every LinkedIn search
// and every email guess for a job-platform recruiter, found or not.

const mongoose = require('mongoose');
const RecruiterLookup = require('../models/RecruiterLookup');

const str = (v, n = 300) => (v == null ? '' : String(v).slice(0, n));
const MAX_LIST = 200;

/** Record one attempt. Never throws: a lookup must not fail because its log did. */
async function logLookup(userId, entry) {
  try {
    const e = entry || {};
    await RecruiterLookup.create({
      userId,
      kind: e.kind,
      trigger: RecruiterLookup.TRIGGERS.includes(e.trigger) ? e.trigger : 'manual',
      status: e.status,
      error: str(e.error),
      jobId: e.jobId && mongoose.isValidObjectId(e.jobId) ? e.jobId : null,
      key: str(e.key),
      name: str(e.name, 120),
      company: str(e.company, 120),
      jobTitle: str(e.jobTitle, 160),
      query: str(e.query),
      provider: str(e.provider, 20),
      linkedin: str(e.linkedin, 500),
      domain: str(e.domain, 120),
      domainVia: str(e.domainVia, 20),
      candidates: Array.isArray(e.candidates) && e.candidates.length ? e.candidates.slice(0, 6).map(c => str(c, 120)) : undefined,
      pattern: str(e.pattern, 40),
      patternSource: str(e.patternSource, 20),
      email: str(e.email, 200),
      confidence: str(e.confidence, 20),
      prospectId: e.prospectId && mongoose.isValidObjectId(e.prospectId) ? e.prospectId : null,
    });
  } catch (err) {
    console.error('[recruiter-lookup] log failed:', err.message);
  }
}

const view = (d) => {
  const o = { ...d, id: String(d._id) };
  delete o._id; delete o.__v; delete o.userId;
  if (o.jobId) o.jobId = String(o.jobId);
  if (o.prospectId) o.prospectId = String(o.prospectId);
  return o;
};

/**
 * Newest first.
 * @param {object} f  kind, status, refs ([{jobId,key}] — one person's jobs), before (ISO), limit
 */
async function listLookups(userId, f = {}) {
  const q = { userId };
  if (RecruiterLookup.KINDS.includes(f.kind)) q.kind = f.kind;
  if (f.status === 'failed') q.status = { $in: ['none', 'needs-domain', 'skipped', 'blocked', 'capped', 'error'] };
  else if (RecruiterLookup.STATUSES.includes(f.status)) q.status = f.status;
  if (Array.isArray(f.refs) && f.refs.length) {
    q.$or = f.refs.filter(r => r && mongoose.isValidObjectId(r.jobId) && typeof r.key === 'string')
      .slice(0, 50).map(r => ({ jobId: r.jobId, key: r.key }));
    if (!q.$or.length) return [];
  }
  const before = f.before ? new Date(f.before) : null;
  if (before && !Number.isNaN(before.getTime())) q.createdAt = { $lt: before };
  const limit = Math.min(Math.max(Number(f.limit) || 50, 1), MAX_LIST);
  const docs = await RecruiterLookup.find(q).sort({ createdAt: -1 }).limit(limit).lean();
  return docs.map(view);
}

/** Totals by kind and status, and LinkedIn credits spent, all time and last 30 days. */
async function lookupSummary(userId) {
  const since = new Date(Date.now() - 30 * 86400000);
  const uid = new mongoose.Types.ObjectId(String(userId));
  const rows = await RecruiterLookup.aggregate([
    { $match: { userId: uid } },
    { $group: {
      _id: { kind: '$kind', status: '$status' },
      n: { $sum: 1 },
      recent: { $sum: { $cond: [{ $gte: ['$createdAt', since] }, 1, 0] } },
      credits: { $sum: { $cond: [{ $gt: [{ $strLenCP: '$provider' }, 0] }, 1, 0] } },
    } },
  ]);
  const out = {};
  for (const k of RecruiterLookup.KINDS) out[k] = { total: 0, last30: 0, byStatus: {}, credits: 0 };
  for (const r of rows) {
    const s = out[r._id.kind];
    if (!s) continue;
    s.total += r.n; s.last30 += r.recent; s.credits += r.credits;
    s.byStatus[r._id.status] = r.n;
  }
  return out;
}

/** Per (jobId|key): how many lookups and the latest, for the board's rows. */
async function lookupCounts(userId, jobIds) {
  if (!jobIds.length) return new Map();
  const rows = await RecruiterLookup.aggregate([
    { $match: { userId: new mongoose.Types.ObjectId(String(userId)), jobId: { $in: jobIds } } },
    { $sort: { createdAt: -1 } },
    { $group: { _id: { jobId: '$jobId', key: '$key' }, n: { $sum: 1 }, kinds: { $addToSet: '$kind' }, last: { $first: { kind: '$kind', status: '$status', at: '$createdAt' } } } },
  ]);
  return new Map(rows.map(r => [`${r._id.jobId}|${r._id.key}`, { n: r.n, kinds: r.kinds || [], last: r.last }]));
}

module.exports = { logLookup, listLookups, lookupSummary, lookupCounts };

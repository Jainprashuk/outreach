// Recruiters tab: the recruiters job platforms named, and two journeys out of it.
//   A. They showed an address  → POST /to-outreach creates pending Contacts.
//   B. Only a name             → POST /find-emails (or /find-email with a domain you
//      picked) makes Discover people with a guessed address; those move with the
//      existing POST /api/prospects/move.
// Nothing here sends: every Contact lands pending, so Step 2 still decides.

const express = require('express');
const mongoose = require('mongoose');
const NaukriJob = require('../models/NaukriJob');
const Contact = require('../models/Contact');
const { loadRecruiterBoard } = require('../lib/recruiterBoard');
const { recruitersToProspects, RecruiterProspectError } = require('../lib/recruiterProspects');
const { importContacts, isValidEmail } = require('../lib/contactImport');
const { loadBlocklistSets, isBlocked } = require('../lib/blocklist');
const { lookupCompany } = require('../lib/discovery/companyLookup');
const { isPlatform } = require('../lib/platforms');
const ep = require('../lib/emailPatterns');
const { logLookup, listLookups, lookupSummary } = require('../lib/recruiterLookupLog');
const { recruiterAnalytics } = require('../lib/recruiterAnalytics');

const router = express.Router();
const MAX_ITEMS = 200;
const MAX_FIND = 25;
const isId = (id) => mongoose.isValidObjectId(id);
const err500 = (res, err) => res.status(500).json({ error: err.message });

/** [{jobId, key}] → clean list, or null. */
function itemList(raw, max) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  const out = [];
  for (const it of raw) {
    if (!it || !isId(it.jobId) || typeof it.key !== 'string' || !it.key) continue;
    const k = `${it.jobId}|${it.key}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ jobId: String(it.jobId), key: it.key.slice(0, 300) });
  }
  return out.length && out.length <= max ? out : null;
}

/** The jobs behind a list of items, with the named recruiter on each. */
async function resolveItems(userId, items) {
  const jobs = await NaukriJob.find(
    { _id: { $in: [...new Set(items.map(i => i.jobId))] }, userId, deleted: { $ne: true } },
    { title: 1, company: 1, url: 1, recruiters: 1 },
  ).lean();
  const byId = new Map(jobs.map(j => [String(j._id), j]));
  return items.map(it => {
    const job = byId.get(it.jobId);
    const recruiter = job && (job.recruiters || []).find(r => r.key === it.key);
    return { ...it, job, recruiter };
  });
}

/** Server copy of the client's autoPick: the top match, only when it can't be the wrong company. */
function autoPick(list) {
  const top = list[0];
  if (!top || !top.exact) return null;
  return top.source === 'contacts' || top.source === 'typed' || !list.slice(1).some(c => c.exact) ? top : null;
}

// GET /api/recruiters?platform=&q=&posted=&applied=1&tab=
router.get('/', async (req, res) => {
  try {
    const platform = String(req.query.platform || 'all');
    if (platform !== 'all' && !isPlatform(platform)) return res.status(400).json({ error: `Unknown platform: ${platform}` });
    const board = await loadRecruiterBoard(req.userId, {
      platform,
      q: String(req.query.q || '').slice(0, 100),
      postedWithinDays: Number(req.query.posted) || null,
      appliedOnly: req.query.applied === '1',
      tab: String(req.query.tab || ''),
      untried: ['linkedin', 'email'].includes(req.query.untried) ? req.query.untried : null,
    });
    res.json(board);
  } catch (err) { err500(res, err); }
});

// POST /api/recruiters/to-outreach { items:[{jobId, key}], template }
// Journey A: recruiters whose address the platform showed → pending Contacts.
router.post('/to-outreach', async (req, res) => {
  try {
    const items = itemList(req.body && req.body.items, MAX_ITEMS);
    if (!items) return res.status(400).json({ error: `Expected 1–${MAX_ITEMS} recruiters` });
    const template = String((req.body && req.body.template) || '');
    const block = await loadBlocklistSets(req.userId);

    const out = { created: 0, duplicates: 0, blocked: 0, noEmail: 0, missing: 0 };
    const rows = [];
    const seen = new Set();
    for (const { job, recruiter: r } of await resolveItems(req.userId, items)) {
      if (!job || !r) { out.missing++; continue; }
      const email = r.email ? String(r.email).trim().toLowerCase() : '';
      if (!email || !isValidEmail(email)) { out.noEmail++; continue; }
      if (seen.has(email)) continue; // one person, several of their jobs selected
      seen.add(email);
      if (isBlocked(email, block)) { out.blocked++; continue; }
      rows.push({
        name: String(r.name || '').trim() || ep.localPartOf(email),
        email,
        company: String(job.company || r.company || '').trim(),
        role: String(r.title || '').trim(),
        template,
        jobTitle: job.title || '',
        jobUrl: job.url || '',
        naukriJobId: String(job._id),
        linkedin: r.profileUrl || null,
      });
    }

    const { created } = rows.length ? await importContacts(rows, req.userId, { fillBlanks: true }) : { created: [] };
    out.created = created.length;
    out.duplicates = rows.length - created.length;
    // New contacts plus the ones these people already were.
    const existing = await Contact.find({ userId: req.userId, email: { $in: rows.map(r => r.email) }, deleted: { $ne: true } }, { _id: 1 })
      .collation({ locale: 'en', strength: 2 }).lean();
    res.json({ ok: true, ...out, contactIds: existing.map(c => String(c._id)) });
  } catch (err) { err500(res, err); }
});

// POST /api/recruiters/find-emails { items:[{jobId, key}] }
// Journey B, in bulk: work out each company's domain where that is unambiguous and
// guess the address. A company that could be more than one domain comes back with
// its candidates for you to pick (then /find-email).
router.post('/find-emails', async (req, res) => {
  try {
    const items = itemList(req.body && req.body.items, MAX_FIND);
    if (!items) return res.status(400).json({ error: `Expected 1–${MAX_FIND} recruiters` });
    const block = await loadBlocklistSets(req.userId);
    const domainFor = new Map(); // company → {domain} | {candidates}
    const results = [];

    const trigger = items.length > 1 ? 'bulk' : 'manual';
    for (const { jobId, key, job, recruiter: r } of await resolveItems(req.userId, items)) {
      if (!job || !r) { results.push({ jobId, key, status: 'missing' }); continue; }
      // A recruiter at an agency writes from the agency's domain, not the client's.
      const company = String(r.company || job.company || '').trim();
      const base = { kind: 'email', trigger, jobId: job._id, key, name: r.name || '', company, jobTitle: job.title || '' };
      let pick = null;
      const own = r.email && ep.domainOfEmail(r.email);
      if (own && !ep.isFreeMail(own)) pick = { domain: own, via: 'their-email' };
      else if (!company) {
        results.push({ jobId, key, status: 'needs-domain', company, candidates: [] });
        await logLookup(req.userId, { ...base, status: 'needs-domain', error: 'The job has no company name' });
        continue;
      }
      else {
        const ck = company.toLowerCase();
        if (!domainFor.has(ck)) {
          const { candidates } = await lookupCompany(req.userId, company);
          const top = autoPick(candidates);
          domainFor.set(ck, top ? { domain: top.domain, via: 'exact-match' } : { candidates: candidates.slice(0, 6) });
        }
        const d = domainFor.get(ck);
        if (!d.domain) {
          results.push({ jobId, key, status: 'needs-domain', company, candidates: d.candidates });
          await logLookup(req.userId, {
            ...base, status: 'needs-domain', candidates: d.candidates.map(c => c.domain),
            error: d.candidates.length ? `${d.candidates.length} possible domains — pick one` : 'No domain found for this company',
          });
          continue;
        }
        pick = d;
      }
      try {
        const out = await recruitersToProspects(req.userId, { job, domain: pick.domain, companyName: company, key, block, log: { trigger, domainVia: pick.via } });
        const p = out.added[0] || out.existed[0] || null;
        results.push({ jobId, key, status: p ? 'found' : 'skipped', domain: pick.domain, prospect: p });
      } catch (e) {
        if (!(e instanceof RecruiterProspectError)) throw e;
        results.push({ jobId, key, status: 'error', company, error: e.message });
        await logLookup(req.userId, { ...base, status: /blocklist/.test(e.message) ? 'blocked' : 'error', error: e.message, domain: pick.domain, domainVia: pick.via });
      }
    }
    res.json({ results });
  } catch (err) { err500(res, err); }
});

// POST /api/recruiters/find-email { jobId, key, domain }: one recruiter, at a domain you chose.
router.post('/find-email', async (req, res) => {
  try {
    const b = req.body || {};
    const items = itemList([{ jobId: b.jobId, key: b.key }], 1);
    if (!items) return res.status(400).json({ error: 'Bad jobId or key' });
    const [{ job, recruiter: r }] = await resolveItems(req.userId, items);
    if (!job || !r) return res.status(404).json({ error: 'That recruiter wasn’t found' });
    const companyName = String(r.company || job.company || '');
    try {
      const out = await recruitersToProspects(req.userId, {
        job, domain: b.domain, companyName, key: b.key, log: { trigger: 'picked', domainVia: 'picked' },
      });
      res.json({ prospect: out.added[0] || out.existed[0] || null });
    } catch (e) {
      if (e instanceof RecruiterProspectError) {
        await logLookup(req.userId, {
          kind: 'email', trigger: 'picked', domainVia: 'picked', jobId: job._id, key: b.key, name: r.name || '',
          company: companyName, jobTitle: job.title || '', domain: String(b.domain || ''),
          status: /blocklist/.test(e.message) ? 'blocked' : 'error', error: e.message,
        });
      }
      throw e;
    }
  } catch (err) {
    if (err instanceof RecruiterProspectError) return res.status(err.status).json({ error: err.message });
    err500(res, err);
  }
});

// GET /api/recruiters/analytics — Analytics → Recruiters.
router.get('/analytics', async (req, res) => {
  try { res.json(await recruiterAnalytics(req.userId)); } catch (err) { err500(res, err); }
});

// GET /api/recruiters/lookups?kind=&status=&before=&limit= — the lookup history,
// newest first, with totals.
router.get('/lookups', async (req, res) => {
  try {
    const q = req.query;
    const [items, summary] = await Promise.all([
      listLookups(req.userId, { kind: q.kind, status: q.status, before: q.before, limit: q.limit }),
      q.before ? null : lookupSummary(req.userId),
    ]);
    res.json({ items, summary });
  } catch (err) { err500(res, err); }
});

// POST /api/recruiters/lookups/for { refs:[{jobId,key}] } — one person's history
// (a person is several {jobId,key}, one per job they posted).
router.post('/lookups/for', async (req, res) => {
  try {
    const refs = itemList(req.body && req.body.refs, 50);
    if (!refs) return res.status(400).json({ error: 'Expected 1–50 refs' });
    res.json({ items: await listLookups(req.userId, { refs, limit: 100 }) });
  } catch (err) { err500(res, err); }
});

module.exports = router;

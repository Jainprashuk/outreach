// Recruiters a job platform showed for a job (NaukriJob.recruiters) → Discover
// people (Prospects) at the company's domain. An address the platform showed is
// kept as the person's own; a name alone gets the company's decided email format,
// as a search result would. They land as 'ready' rows to review and move — nothing
// here creates a Contact or sends anything.
//
// Shared by POST /api/prospects/from-job (Jobs page) and the Recruiters tab
// (routes/recruiters.js).

const Prospect = require('../models/Prospect');
const Contact = require('../models/Contact');
const ep = require('./emailPatterns');
const finder = require('./patternFinder');
const { loadBlocklistSets } = require('./blocklist');
const { logLookup } = require('./recruiterLookupLog');

const BASE_FILTER = { deleted: { $ne: true } };

const serialize = (doc) => {
  const obj = { ...doc, id: String(doc._id) };
  delete obj._id;
  delete obj.__v;
  return obj;
};

class RecruiterProspectError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Check a domain is one we may build addresses on.
 * @returns {Promise<string>} the normalised domain
 * @throws {RecruiterProspectError} 400 for a free-mail or blocklisted domain
 */
async function checkDomain(userId, rawDomain, block) {
  const domain = ep.normalizeDomain(rawDomain);
  if (!domain || ep.isFreeMail(domain)) throw new RecruiterProspectError(400, 'Need the company’s own domain');
  const sets = block || await loadBlocklistSets(userId);
  if (sets.domains.has(domain)) throw new RecruiterProspectError(400, `${domain} is on your blocklist`);
  return domain;
}

/**
 * @param {string} userId
 * @param {object} opts
 * @param {object} opts.job        NaukriJob (lean) with _id, company, title, recruiters
 * @param {string} opts.domain     the company's email domain
 * @param {string} [opts.companyName]
 * @param {string} [opts.key]      one recruiter's key; all of the job's when absent
 * @param {object} [opts.block]    preloaded blocklist sets
 * @param {object} [opts.log]      {trigger, domainVia}: record each person in the
 *                                 lookup history (lib/recruiterLookupLog.js)
 * @returns {Promise<{added: object[], existed: object[], skipped: string[]}>}
 */
async function recruitersToProspects(userId, { job, domain: rawDomain, companyName, key, block, log }) {
  const domain = await checkDomain(userId, rawDomain, block);
  const people = (job.recruiters || []).filter(r => !key || r.key === key);
  if (!people.length) throw new RecruiterProspectError(404, 'No recruiters were found on this job');

  const company = String(companyName || job.company || '').trim().slice(0, 120);
  const jobLink = { naukriJobId: job._id, jobTitle: String(job.title || '').slice(0, 160) };
  const { decision } = await finder.resolveDomain(userId, domain);
  const SOURCES = Prospect.schema.path('emailSource').enumValues;
  const added = [], existed = [], skipped = [];
  const record = (r, entry) => log && logLookup(userId, {
    kind: 'email', trigger: log.trigger, domainVia: log.domainVia, jobId: job._id, key: r.key,
    name: r.name || '', company, jobTitle: jobLink.jobTitle, domain, ...entry,
  });

  for (const r of people) {
    const name = r.name || '';
    const nk = name ? ep.nameKey(name) : `generic|${ep.localPartOf(r.email)}`;
    if (!nk) { skipped.push(r.key); await record(r, { status: 'skipped', error: 'No name to build an address from' }); continue; }
    const dupe = await Prospect.findOne({ userId, domain, nameKey: nk, ...BASE_FILTER }).lean();
    if (dupe) {
      // Already a Discover person (another search found them first): tie them to
      // this job so the Recruiters tab and a later move know where they came from.
      if (!dupe.naukriJobId) {
        await Prospect.updateOne({ _id: dupe._id, userId }, { $set: jobLink });
        Object.assign(dupe, jobLink);
      }
      existed.push(serialize(dupe));
      await record(r, {
        status: dupe.email ? 'exists' : 'skipped', error: dupe.email ? '' : 'Already in Discover without an address',
        email: dupe.email, pattern: dupe.emailPattern, patternSource: dupe.emailSource, confidence: dupe.emailConfidence, prospectId: dupe._id,
      });
      continue;
    }

    let email = null, pattern = null, confidence = null, source = null, note = '';
    if (r.email) { email = r.email; confidence = ep.isRoleAddress(r.email) ? 'generic' : 'high'; source = 'manual'; }
    else {
      email = ep.generateEmail(name, decision.pattern, domain);
      pattern = email ? decision.pattern : null;
      confidence = email ? decision.confidence || 'low' : null;
      source = email ? (SOURCES.includes(decision.source) ? decision.source : 'default') : null;
      if (!email) note = 'Name is too short to build an address';
    }
    const existing = email ? await Contact.findOne({ userId, email, deleted: { $ne: true } }, { _id: 1 })
      .collation({ locale: 'en', strength: 2 }).lean() : null;
    const doc = await Prospect.create({
      userId, domain, company,
      name: name || `${ep.localPartOf(email)} (${company || domain})`,
      title: r.title || (name ? 'Recruiter' : 'Recruiting mailbox'), nameKey: nk,
      linkedin: r.profileUrl || null, foundVia: ['job'], roleMatch: true,
      knownEmail: r.email || null, knownEmailVia: r.email ? 'job' : null,
      email, emailPattern: pattern, emailConfidence: confidence, emailSource: source, note,
      status: email ? 'ready' : 'new', existingContactId: existing ? String(existing._id) : null,
      ...jobLink,
    });
    added.push(serialize(doc.toObject()));
    await record(r, {
      status: email ? 'found' : 'skipped', error: note, email, pattern, patternSource: source, confidence, prospectId: doc._id,
    });
  }
  return { added, existed, skipped };
}

module.exports = { recruitersToProspects, checkDomain, RecruiterProspectError };

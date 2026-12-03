// The Recruiters tab: every recruiter the job platforms named, one row per person,
// with where they stand in your outreach and how worth emailing they are now.
//
// A recruiter often posts many roles, so rows are grouped by person — by address
// when there is one, else by name at a company — and carry every job they posted.
// Read-only: nothing here writes. The journeys (move to outreach, find an email)
// live in routes/recruiters.js.

const NaukriJob = require('../models/NaukriJob');
const { lookupCounts } = require('./recruiterLookupLog');
const Contact = require('../models/Contact');
const Prospect = require('../models/Prospect');
const ep = require('./emailPatterns');
const { keyOf } = require('./discovery/hiringCompanies');

const DAY = 24 * 3600 * 1000;
const MAX_ROWS = 1500;
const APPLIED = ['applied', 'in-review', 'interviewing', 'offer'];
const SEEN_STAGES = ['viewed', 'shortlisted', 'contacted'];
const STAGES = ['has-email', 'name-only', 'email-found', 'in-outreach'];
const CONTACT_DONE = ['sent', 'follow-up-sent', 'replied', 'follow-up-replied', 'closed', 'no-openings', 'in-review', 'in-campaign'];

/** 'work' | 'personal' | 'role' | null */
function emailKind(email) {
  if (!email) return null;
  if (ep.isRoleAddress(email)) return 'role';
  return ep.isFreeMail(ep.domainOfEmail(email)) ? 'personal' : 'work';
}

/** The person's identity across jobs: their address, else name at a company. */
function personKey(r, job) {
  if (r.email) return `e:${String(r.email).toLowerCase()}`;
  const nk = ep.nameKey(r.name || '');
  if (!nk) return null;
  return `n:${nk}@${keyOf(r.company || job.company || '') || '?'}`;
}

// Founders, CTOs and heads of engineering decide; an email reaches them first-hand.
const DECIDER = /\b(founder|co-?founder|ceo|cto|vp|head|director|engineering manager|hiring manager)\b/i;
// Placeholder titles platforms show when the recruiter left it blank.
const NO_TITLE = /^\s*(na|n\/a|none|nil|-+|\.)\s*$/i;
const cleanTitle = (t) => (NO_TITLE.test(String(t || '')) ? '' : String(t || '').trim());

const jobDate = (j) => new Date(j.postedAt || j.firstSeenAt || j.createdAt || 0).getTime();

/**
 * How worth emailing this person is right now. Built on what the application data
 * showed converts: fresh roles, roles asking ≤3 years, and recruiters who already
 * looked at you.
 * @returns {{score: number, reasons: string[]}}
 */
function scoreRecruiter(row, now = Date.now()) {
  let score = 0;
  const reasons = [];
  const add = (n, why) => { score += n; reasons.push(`${n > 0 ? '+' : ''}${n} ${why}`); };

  const ages = row.jobs.map(j => (now - jobDate(j)) / DAY);
  const freshest = ages.length ? Math.min(...ages) : Infinity;
  if (freshest <= 2) add(3, 'posted in the last 2 days');
  else if (freshest <= 7) add(1, 'posted this week');
  else if (freshest > 30) add(-2, 'every role is over a month old');

  if (row.jobs.some(j => SEEN_STAGES.includes(j.naukriStage))) add(3, 'already looked at your application');
  if (row.jobs.some(j => APPLIED.includes(j.applyStatus))) add(2, 'you applied');

  const mins = row.jobs.map(j => j.experienceMin).filter(n => Number.isFinite(n));
  if (mins.length && Math.min(...mins) <= 3) add(2, 'asks 3 years or less');
  else if (mins.length && mins.every(n => n >= 4)) add(-3, 'every role asks 4+ years');

  // The app's own stack/fit score for the job (lib/naukriScore.js): an email about a
  // role you don't fit is wasted, however fresh.
  const fits = row.jobs.map(j => j.score).filter(n => Number.isFinite(n));
  if (fits.length && Math.max(...fits) >= 60) add(2, 'good fit for your profile');
  else if (fits.length && Math.max(...fits) < 40) add(-2, 'weak fit for your profile');

  if (DECIDER.test(row.title || '')) add(1, 'decision-maker');
  if (row.emailKind === 'work') add(2, 'work email');
  else if (row.emailKind === 'role') add(-1, 'shared inbox');
  if (row.agency) add(-1, 'agency recruiter');
  if (row.jobs.length > 1) add(Math.min(2, row.jobs.length - 1), `${row.jobs.length} open roles`);
  return { score, reasons };
}

/**
 * Jobs (with recruiters) → person rows. Pure.
 * @param {object[]} jobs
 * @param {object} ctx
 * @param {Map<string, object>} ctx.contactsByEmail   lower-cased email → {id, status}
 * @param {Map<string, object>} ctx.prospectsByJobName `${jobId}|${nameKey}` → Prospect
 * @param {number} [ctx.now]
 */
function buildRows(jobs, { contactsByEmail = new Map(), prospectsByJobName = new Map(), now = Date.now() } = {}) {
  const byPerson = new Map();
  for (const job of jobs) {
    for (const r of job.recruiters || []) {
      const pk = personKey(r, job);
      if (!pk) continue;
      let row = byPerson.get(pk);
      if (!row) {
        const email = r.email ? String(r.email).toLowerCase() : null;
        row = {
          id: pk, name: r.name || (email ? ep.localPartOf(email) : ''), title: cleanTitle(r.title),
          email, emailKind: emailKind(email), linkedin: r.profileUrl || null,
          company: job.company || r.company || '', recruiterCompany: r.company || '',
          agency: !!(r.company && job.company && keyOf(r.company) && keyOf(r.company) !== keyOf(job.company)),
          refs: [], jobs: [], prospect: null,
        };
        byPerson.set(pk, row);
      }
      if (!row.linkedin && r.profileUrl) row.linkedin = r.profileUrl;
      if (!row.title && cleanTitle(r.title)) row.title = cleanTitle(r.title);
      row.refs.push({ jobId: String(job._id), key: r.key, linkedinTried: !!r.linkedinTriedAt });
      if (!row.jobs.some(j => j.id === String(job._id))) {
        row.jobs.push({
          id: String(job._id), title: job.title, company: job.company, platform: job.platform || 'naukri',
          url: job.url || '', postedAt: job.postedAt || job.firstSeenAt || null,
          experienceMin: job.experienceMin ?? null, experienceMax: job.experienceMax ?? null,
          applyStatus: job.applyStatus, naukriStage: job.naukriStage || null, score: job.score ?? null,
        });
      }
      const nk = r.name ? ep.nameKey(r.name) : null;
      const p = nk && prospectsByJobName.get(`${job._id}|${nk}`);
      if (p && (!row.prospect || p.status === 'moved')) row.prospect = p;
    }
  }

  const rows = [];
  for (const row of byPerson.values()) {
    row.jobs.sort((a, b) => jobDate(b) - jobDate(a));
    const p = row.prospect;
    const contact = (row.email && contactsByEmail.get(row.email))
      || (p && p.email && contactsByEmail.get(p.email.toLowerCase())) || null;
    row.contact = contact;
    if (contact || (p && p.status === 'moved')) row.stage = 'in-outreach';
    else if (row.email) row.stage = 'has-email';
    else if (p && p.status === 'ready' && p.email) row.stage = 'email-found';
    else row.stage = 'name-only';
    row.contacted = !!(contact && CONTACT_DONE.includes(contact.status));
    Object.assign(row, scoreRecruiter(row, now));
    rows.push(row);
  }
  return rows.sort((a, b) => b.score - a.score || jobDate(b.jobs[0]) - jobDate(a.jobs[0]));
}

/** Filters that apply before the tab split, so tab counts follow them. Pure. */
function filterRows(rows, { q, postedWithinDays, appliedOnly, now = Date.now() } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const maxAge = Number(postedWithinDays) > 0 ? Number(postedWithinDays) * DAY : null;
  return rows.filter(r => {
    if (appliedOnly && !r.jobs.some(j => APPLIED.includes(j.applyStatus))) return false;
    if (maxAge && !r.jobs.some(j => now - jobDate(j) <= maxAge)) return false;
    if (needle) {
      const hay = [r.name, r.email, r.company, r.recruiterCompany, r.title, ...r.jobs.map(j => j.title)].join(' ').toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

function countStages(rows) {
  const counts = Object.fromEntries(STAGES.map(s => [s, 0]));
  for (const r of rows) counts[r.stage]++;
  return counts;
}

const prospectView = (p) => ({
  id: String(p._id), email: p.email || null, emailConfidence: p.emailConfidence || null,
  status: p.status, domain: p.domain, note: p.note || '',
});

/**
 * @param {string} userId
 * @param {{platform?: string, q?: string, postedWithinDays?: number, appliedOnly?: boolean, tab?: string}} opts
 */
async function loadRecruiterBoard(userId, opts = {}) {
  const now = Date.now();
  const filter = { userId, deleted: { $ne: true }, 'recruiters.0': { $exists: true } };
  if (opts.platform && opts.platform !== 'all') {
    filter.platform = opts.platform === 'naukri' ? { $in: ['naukri', null] } : opts.platform;
  }
  const jobs = await NaukriJob.find(filter, {
    title: 1, company: 1, platform: 1, url: 1, postedAt: 1, firstSeenAt: 1, createdAt: 1,
    experienceMin: 1, experienceMax: 1, applyStatus: 1, naukriStage: 1, score: 1, recruiters: 1,
  }).lean();

  const jobIds = jobs.map(j => j._id);
  const prospects = jobIds.length
    ? await Prospect.find({ userId, naukriJobId: { $in: jobIds }, deleted: { $ne: true }, status: { $ne: 'discarded' } },
      { naukriJobId: 1, nameKey: 1, email: 1, emailConfidence: 1, status: 1, domain: 1, note: 1 }).lean()
    : [];
  const prospectsByJobName = new Map(prospects.map(p => [`${p.naukriJobId}|${p.nameKey}`, prospectView(p)]));

  const emails = new Set();
  for (const j of jobs) for (const r of j.recruiters || []) if (r.email) emails.add(String(r.email).toLowerCase());
  for (const p of prospects) if (p.email) emails.add(p.email.toLowerCase());
  const contacts = emails.size
    ? await Contact.find({ userId, email: { $in: [...emails] }, deleted: { $ne: true } }, { email: 1, status: 1 })
      .collation({ locale: 'en', strength: 2 }).lean()
    : [];
  const contactsByEmail = new Map(contacts.map(c => [c.email.toLowerCase(), { id: String(c._id), status: c.status }]));

  const all = filterRows(buildRows(jobs, { contactsByEmail, prospectsByJobName, now }), { ...opts, now });
  // How many lookups ran for each person, and the latest, for the history button.
  const looked = await lookupCounts(userId, jobIds);
  for (const row of all) {
    let n = 0, last = null;
    for (const ref of row.refs) {
      const l = looked.get(`${ref.jobId}|${ref.key}`);
      if (!l) continue;
      n += l.n;
      if (!last || l.last.at > last.at) last = l.last;
    }
    row.lookups = n ? { n, last } : null;
  }
  const counts = countStages(all);
  const tab = STAGES.includes(opts.tab) ? opts.tab : null;
  const rows = tab ? all.filter(r => r.stage === tab) : all;
  const max = opts.maxRows || MAX_ROWS;
  return { rows: rows.slice(0, max), truncated: rows.length > max, counts, jobsWithRecruiters: jobs.length };
}

module.exports = { SEEN_STAGES, loadRecruiterBoard, buildRows, filterRows, countStages, scoreRecruiter, emailKind, personKey, STAGES, APPLIED };

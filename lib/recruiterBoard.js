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
const Campaign = require('../models/Campaign');
const CampaignRow = require('../models/CampaignRow');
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
    let n = 0, last = null, liLogged = false, emailLogged = false;
    for (const ref of row.refs) {
      const l = looked.get(`${ref.jobId}|${ref.key}`);
      if (!l) continue;
      n += l.n;
      if (l.kinds.includes('linkedin')) liLogged = true;
      if (l.kinds.includes('email')) emailLogged = true;
      if (!last || l.last.at > last.at) last = l.last;
    }
    row.lookups = n ? { n, last } : null;
    // Ever searched, on any of their jobs. A prospect means Find email ran before the log existed.
    row.linkedinTried = liLogged || row.refs.some(ref => ref.linkedinTried);
    row.emailTried = emailLogged || !!row.prospect;
  }
  const counts = countStages(all);
  const tab = STAGES.includes(opts.tab) ? opts.tab : null;
  const inTab = tab ? all.filter(r => r.stage === tab) : all;
  // "Never tried" filters (Name only tab): no LinkedIn search yet (and none known), or no email guess yet.
  const untriedFor = {
    linkedin: (r) => !r.linkedin && !r.linkedinTried,
    email: (r) => !r.emailTried,
  };
  const untried = {
    linkedin: inTab.filter(untriedFor.linkedin).length,
    email: inTab.filter(untriedFor.email).length,
  };
  const rows = untriedFor[opts.untried] ? inTab.filter(untriedFor[opts.untried]) : inTab;
  const max = opts.maxRows || MAX_ROWS;
  const page = rows.slice(0, max);
  if (!opts.skipOutreach) await attachOutreach(userId, page);
  return { rows: page, truncated: rows.length > max, counts, untried, jobsWithRecruiters: jobs.length };
}

/**
 * Where each contact stands in outreach: sent / followed up / replied / bounced,
 * when, and the campaign it's in (pending a release or already sent by one).
 * Adds row.outreach to rows that have a contact.
 */
async function attachOutreach(userId, rows) {
  const ids = [...new Set(rows.map(r => r.contact && r.contact.id).filter(Boolean))];
  if (!ids.length) return;
  const [contacts, campRows] = await Promise.all([
    Contact.find({ _id: { $in: ids }, userId }, {
      status: 1, approvalStatus: 1, lastSentAt: 1, followUpSentAt: 1, repliedAt: 1, replyCategory: 1,
      bounceReason: 1, failReason: 1, cardViews: 1, 'action.state': 1, createdAt: 1,
    }).lean(),
    CampaignRow.find({ userId, $or: [{ contactId: { $in: ids } }, { sourceContactId: { $in: ids } }] },
      { campaignId: 1, contactId: 1, sourceContactId: 1, status: 1, releasedAt: 1 }).sort({ createdAt: -1 }).lean(),
  ]);
  const camps = campRows.length
    ? await Campaign.find({ _id: { $in: [...new Set(campRows.map(c => String(c.campaignId)))] }, userId }, { name: 1, status: 1 }).lean()
    : [];
  const campById = new Map(camps.map(c => [String(c._id), c]));
  const campByContact = new Map();
  for (const cr of campRows) {
    const id = cr.contactId || cr.sourceContactId;
    const c = campById.get(String(cr.campaignId));
    if (!id || !c || campByContact.has(id)) continue; // newest first
    campByContact.set(id, { id: String(c._id), name: c.name, status: c.status, row: cr.status });
  }
  const byId = new Map(contacts.map(c => [String(c._id), c]));
  for (const r of rows) {
    const c = r.contact && byId.get(r.contact.id);
    if (!c) continue;
    r.outreach = {
      status: c.status,
      approval: c.approvalStatus || null,
      addedAt: c.createdAt || null,
      sentAt: c.lastSentAt || null,
      followUpAt: c.followUpSentAt || null,
      repliedAt: c.repliedAt || null,
      replyCategory: c.replyCategory || null,
      problem: c.bounceReason || c.failReason || null,
      cardViews: c.cardViews || 0,
      action: (c.action && c.action.state) || null,
      campaign: campByContact.get(r.contact.id) || null,
    };
  }
}

module.exports = { SEEN_STAGES, loadRecruiterBoard, buildRows, filterRows, countStages, scoreRecruiter, emailKind, personKey, STAGES, APPLIED };

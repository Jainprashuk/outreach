// Analytics → Recruiters: is emailing the people behind the jobs worth it?
//   funnel      named → email known → in outreach → emailed → replied
//   baseline    their reply rate next to every other contact you emailed
//   by source   address shown on the job vs guessed (by confidence): replies, bounces
//   by platform, agency vs direct
//   applications  of the jobs you applied to, how often the platform says the
//               recruiter looked — when you also emailed them vs when you didn't
//   lookups     LinkedIn / email lookup totals (lib/recruiterLookupLog.js)
// Built on the Recruiters board rows, so the numbers match the tab.

const Contact = require('../models/Contact');
const { loadRecruiterBoard, APPLIED, SEEN_STAGES } = require('./recruiterBoard');
const { lookupSummary } = require('./recruiterLookupLog');

const blank = () => ({ people: 0, withEmail: 0, emailed: 0, replied: 0, bounced: 0 });

/** Which kind of address a person has: shown on the job, a guess (by confidence), or none. */
function sourceOf(row) {
  if (row.email) return row.emailKind === 'role' ? 'shown-shared' : 'shown';
  const p = row.prospect;
  if (p && p.email) return `guess-${p.emailConfidence || 'low'}`;
  return 'none';
}

/**
 * Pure: board rows + their contacts → the report.
 * @param {object[]} rows               every board row (unfiltered)
 * @param {Map<string, object>} byId    contact id → {lastSentAt, repliedAt, status, bounceReason}
 */
function summarize(rows, byId) {
  const total = blank();
  const bySource = new Map(), byPlatform = new Map(), byKind = { agency: blank(), direct: blank() };
  const apps = { emailed: { jobs: 0, seen: 0 }, notEmailed: { jobs: 0, seen: 0 } };
  let inOutreach = 0;

  for (const r of rows) {
    const c = r.contact ? byId.get(r.contact.id) : null;
    const hasEmail = !!(r.email || (r.prospect && r.prospect.email));
    const emailed = !!(c && c.lastSentAt);
    const replied = !!(c && c.repliedAt);
    const bounced = !!(c && (c.status === 'bounced' || c.bounceReason));
    if (r.stage === 'in-outreach') inOutreach++;

    const buckets = [
      total,
      bySource.get(sourceOf(r)) || bySource.set(sourceOf(r), blank()).get(sourceOf(r)),
      byPlatform.get(r.jobs[0].platform) || byPlatform.set(r.jobs[0].platform, blank()).get(r.jobs[0].platform),
      r.agency ? byKind.agency : byKind.direct,
    ];
    for (const b of buckets) {
      b.people++;
      if (hasEmail) b.withEmail++;
      if (emailed) b.emailed++;
      if (replied) b.replied++;
      if (bounced) b.bounced++;
    }

    for (const j of r.jobs) {
      if (!APPLIED.includes(j.applyStatus)) continue;
      const a = emailed ? apps.emailed : apps.notEmailed;
      a.jobs++;
      if (SEEN_STAGES.includes(j.naukriStage)) a.seen++;
    }
  }

  const list = (m) => [...m.entries()].map(([key, v]) => ({ key, ...v })).sort((a, b) => b.people - a.people);
  return {
    total: { ...total, inOutreach },
    funnel: [
      { key: 'named', n: total.people },
      { key: 'email', n: total.withEmail },
      { key: 'outreach', n: inOutreach },
      { key: 'emailed', n: total.emailed },
      { key: 'replied', n: total.replied },
    ],
    bySource: list(bySource),
    byPlatform: list(byPlatform),
    byKind,
    applications: apps,
  };
}

async function recruiterAnalytics(userId) {
  const board = await loadRecruiterBoard(userId, { maxRows: Infinity, skipOutreach: true });
  const ids = board.rows.map(r => r.contact && r.contact.id).filter(Boolean);
  const contacts = ids.length
    ? await Contact.find({ _id: { $in: ids }, userId }, { lastSentAt: 1, repliedAt: 1, status: 1, bounceReason: 1 }).lean()
    : [];
  const byId = new Map(contacts.map(c => [String(c._id), c]));

  const base = { userId, deleted: { $ne: true }, lastSentAt: { $ne: null } };
  const [everyEmailed, everyReplied, lookups] = await Promise.all([
    Contact.countDocuments(base),
    Contact.countDocuments({ ...base, repliedAt: { $ne: null } }),
    lookupSummary(userId),
  ]);
  const report = summarize(board.rows, byId);
  // Everyone else you emailed: all contacts minus these recruiters.
  report.baseline = {
    emailed: Math.max(0, everyEmailed - report.total.emailed),
    replied: Math.max(0, everyReplied - report.total.replied),
  };
  report.lookups = lookups;
  report.jobsWithRecruiters = board.jobsWithRecruiters;
  return report;
}

module.exports = { recruiterAnalytics, summarize, sourceOf };

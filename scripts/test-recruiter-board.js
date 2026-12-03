// Proves the Recruiters tab rules (lib/recruiterBoard.js): grouping by person,
// email kinds, agency detection, stages and priority. Run with:
//   node scripts/test-recruiter-board.js
//
// No database and no network.

const b = require('../lib/recruiterBoard');

let pass = 0, fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + (detail ? '  << ' + detail : '')); }
};
const eq = (label, got, want) => ok(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const DAY = 24 * 3600 * 1000;
const now = new Date('2026-12-03T10:00:00Z').getTime();
const ago = (d) => new Date(now - d * DAY);
let n = 0;
const oid = () => (++n).toString(16).padStart(24, '0');
const job = (o) => ({ _id: oid(), title: 'SDE 1', company: 'Acme', platform: 'naukri', postedAt: ago(1), experienceMin: 1, applyStatus: 'none', recruiters: [], ...o });

console.log('\nemailKind');
eq('none', b.emailKind(null), null);
eq('work', b.emailKind('priya@acme.com'), 'work');
eq('personal', b.emailKind('priya.hr@gmail.com'), 'personal');
eq('shared inbox', b.emailKind('careers@acme.com'), 'role');

console.log('\ngrouping');
{
  const j1 = job({ recruiters: [{ key: 'e:priya@acme.com', name: 'Priya Shah', email: 'Priya@Acme.com' }] });
  const j2 = job({ title: 'SDE 2', recruiters: [{ key: 'e:priya@acme.com', name: 'Priya Shah', email: 'priya@acme.com' }] });
  const j3 = job({ recruiters: [{ key: 'n:rahul|verma', name: 'Rahul Verma' }] });
  const j4 = job({ title: 'Backend', recruiters: [{ key: 'n:rahul|verma', name: 'Rahul Verma' }] });
  const j5 = job({ company: 'Globex', recruiters: [{ key: 'n:rahul|verma', name: 'Rahul Verma' }] });
  const rows = b.buildRows([j1, j2, j3, j4, j5], { now });
  eq('3 people', rows.length, 3);
  const priya = rows.find(r => r.email === 'priya@acme.com');
  eq('same address across jobs → one row with both jobs', priya && priya.jobs.length, 2);
  eq('both refs kept, for moving from any job', priya && priya.refs.length, 2);
  const rahuls = rows.filter(r => r.name === 'Rahul Verma');
  eq('same name, different company → two people', rahuls.length, 2);
  eq('same name, same company → jobs merged', rahuls.map(r => r.jobs.length).sort(), [1, 2]);
  ok('a nameless, addressless recruiter is skipped', b.buildRows([job({ recruiters: [{ key: 'x', name: '' }] })], { now }).length === 0);
}

console.log('\nagency');
{
  const [r] = b.buildRows([job({ company: 'Acme', recruiters: [{ key: 'a', name: 'Neha Gupta', company: 'TalentStream HR' }] })], { now });
  ok('recruiter company ≠ job company → agency', r.agency === true);
  const [s] = b.buildRows([job({ company: 'Acme Pvt Ltd', recruiters: [{ key: 'a', name: 'Neha Gupta', company: 'Acme' }] })], { now });
  ok('same company, different suffix → not agency', s.agency === false, JSON.stringify(s));
}

console.log('\nstages');
{
  const j = job({ recruiters: [
    { key: 'e:a@acme.com', name: 'Asha Rao', email: 'a@acme.com' },
    { key: 'n:b', name: 'Bina Das' },
    { key: 'n:c', name: 'Chetan Iyer' },
    { key: 'n:d', name: 'Deepak Jain' },
    { key: 'e:e@acme.com', name: 'Esha Sen', email: 'e@acme.com' },
  ] });
  const prospectsByJobName = new Map([
    [`${j._id}|chetan|iyer`, { id: 'p1', email: 'chetan.iyer@acme.com', status: 'ready', emailConfidence: 'medium' }],
    [`${j._id}|deepak|jain`, { id: 'p2', email: 'deepak@acme.com', status: 'moved' }],
  ]);
  const contactsByEmail = new Map([['e@acme.com', { id: 'c1', status: 'sent' }]]);
  const rows = b.buildRows([j], { now, prospectsByJobName, contactsByEmail });
  const stage = (name) => rows.find(r => r.name === name).stage;
  eq('address shown → has-email', stage('Asha Rao'), 'has-email');
  eq('name only → name-only', stage('Bina Das'), 'name-only');
  eq('guessed and ready → email-found', stage('Chetan Iyer'), 'email-found');
  eq('prospect moved → in-outreach', stage('Deepak Jain'), 'in-outreach');
  eq('already a contact → in-outreach', stage('Esha Sen'), 'in-outreach');
  ok('contacted flag from contact status', rows.find(r => r.name === 'Esha Sen').contacted === true);
  eq('counts', b.countStages(rows), { 'has-email': 1, 'name-only': 1, 'email-found': 1, 'in-outreach': 2 });
}

console.log('\npriority');
{
  const s = (row) => b.scoreRecruiter({ emailKind: null, agency: false, ...row }, now).score;
  const fresh = s({ jobs: [{ postedAt: ago(1), experienceMin: 2 }] });
  const stale = s({ jobs: [{ postedAt: ago(40), experienceMin: 2 }] });
  ok('fresh beats stale', fresh > stale, `${fresh} vs ${stale}`);
  ok('viewed your application ranks up', s({ jobs: [{ postedAt: ago(10), naukriStage: 'viewed' }] }) > s({ jobs: [{ postedAt: ago(10) }] }));
  ok('4+ years everywhere ranks down', s({ jobs: [{ postedAt: ago(1), experienceMin: 5 }] }) < fresh);
  ok('work email beats none', s({ emailKind: 'work', jobs: [{ postedAt: ago(1) }] }) > s({ jobs: [{ postedAt: ago(1) }] }));
  ok('agency ranks down', s({ agency: true, jobs: [{ postedAt: ago(1) }] }) < s({ jobs: [{ postedAt: ago(1) }] }));
  ok('good fit ranks above weak fit', s({ jobs: [{ postedAt: ago(1), score: 70 }] }) > s({ jobs: [{ postedAt: ago(1), score: 30 }] }));
  ok('founder ranks up', s({ title: 'Co-Founder', jobs: [{ postedAt: ago(1) }] }) > s({ title: 'HR', jobs: [{ postedAt: ago(1) }] }));
  eq('placeholder title dropped', b.buildRows([job({ recruiters: [{ key: 'z', name: 'Zara Khan', title: 'NA' }] })], { now })[0].title, '');
  const rows = b.buildRows([
    job({ postedAt: ago(40), recruiters: [{ key: 'o', name: 'Old Person' }] }),
    job({ postedAt: ago(1), recruiters: [{ key: 'n', name: 'New Person', email: 'new@acme.com' }] }),
  ], { now });
  eq('rows sorted by score', rows.map(r => r.name), ['New Person', 'Old Person']);
  ok('reasons explain the score', rows[0].reasons.some(r => r.includes('work email')));
}

console.log('\nfilters');
{
  const rows = b.buildRows([
    job({ postedAt: ago(1), applyStatus: 'applied', title: 'React Dev', recruiters: [{ key: 'a', name: 'Asha Rao' }] }),
    job({ postedAt: ago(20), recruiters: [{ key: 'b', name: 'Bina Das' }] }),
  ], { now });
  eq('posted within 7 days', b.filterRows(rows, { postedWithinDays: 7, now }).map(r => r.name), ['Asha Rao']);
  eq('applied only', b.filterRows(rows, { appliedOnly: true, now }).map(r => r.name), ['Asha Rao']);
  eq('search matches job title', b.filterRows(rows, { q: 'react', now }).map(r => r.name), ['Asha Rao']);
  eq('no filters keeps all', b.filterRows(rows, { now }).length, 2);
}

// ── analytics summary
{
  const { summarize, sourceOf } = require('../lib/recruiterAnalytics');
  const job = (o) => ({ id: 'j', platform: 'instahyre', applyStatus: 'none', naukriStage: null, ...o });
  const rows = [
    { email: 'a@x.com', emailKind: 'work', agency: false, stage: 'in-outreach', contact: { id: 'c1' }, prospect: null,
      jobs: [job({ applyStatus: 'applied', naukriStage: 'viewed' })] },
    { email: null, agency: true, stage: 'in-outreach', contact: { id: 'c2' }, prospect: { email: 'b@y.com', emailConfidence: 'low' },
      jobs: [job({ platform: 'hirist', applyStatus: 'applied' })] },
    { email: null, agency: false, stage: 'name-only', contact: null, prospect: null, jobs: [job({ applyStatus: 'applied', naukriStage: 'shortlisted' })] },
  ];
  const byId = new Map([
    ['c1', { lastSentAt: new Date(), repliedAt: new Date() }],
    ['c2', { lastSentAt: new Date(), status: 'bounced' }],
  ]);
  const r = summarize(rows, byId);
  eq('analytics: people / email / emailed / replied / bounced', [r.total.people, r.total.withEmail, r.total.emailed, r.total.replied, r.total.bounced].join(), '3,2,2,1,1');
  eq('analytics: funnel ends at replied', r.funnel.map(f => f.n).join(), '3,2,2,2,1');
  eq('analytics: source of a guessed address', sourceOf(rows[1]), 'guess-low');
  eq('analytics: agency split', [r.byKind.agency.people, r.byKind.direct.people].join(), '1,2');
  eq('analytics: applications split by emailed', [r.applications.emailed.jobs, r.applications.emailed.seen, r.applications.notEmailed.jobs, r.applications.notEmailed.seen].join(), '2,1,1,1');
  eq('analytics: platform buckets', r.byPlatform.map(p => `${p.key}:${p.people}`).join(), 'instahyre:2,hirist:1');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

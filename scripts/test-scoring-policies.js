/**
 * Proves the Rule engine end to end on the DEV database, with a scratch user
 * that is deleted afterwards:
 *   policies — create, duplicate, edit (version bump), Default read-only,
 *              delete refused while in use;
 *   assignment — per platform, never leaking to another;
 *   ingest   — scores with the assigned policy, falls back to Default when
 *              the policy is gone, holds back on a blocking rule or low
 *              coverage, rescoring only pending jobs;
 *   simulate — matches ingest, applies what-if values, writes nothing.
 *
 *   node scripts/test-scoring-policies.js
 */
require('dotenv').config();
process.noDeprecation = true;
if (process.env.NODE_ENV === 'prod') { console.error('Refusing to run with NODE_ENV=prod'); process.exit(1); }
const URI = process.env.MONGODB_URI_DEV;
if (!URI) { console.error('MONGODB_URI_DEV is not set'); process.exit(1); }

const express = require('express');
const mongoose = require('mongoose');
const { isPlatform } = require('../lib/platforms');
const { builtinCopy } = require('../lib/jobScore/defaults');
const { classicCopy } = require('../lib/jobScore/classic');

let pass = 0, fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + (detail ? '  << ' + detail : '')); }
};
const userId = new mongoose.Types.ObjectId();

async function main() {
  await mongoose.connect(URI);
  const NaukriJob = require('../models/NaukriJob');
  const NaukriRun = require('../models/NaukriRun');
  const NaukriConfig = require('../models/NaukriConfig');
  const ScoringPolicy = require('../models/ScoringPolicy');

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req, _res, next) => { req.userId = userId; next(); });
  const withPlatform = (fixed) => (req, res, next) => {
    const p = fixed || req.params.platform;
    if (p !== 'all' && !isPlatform(p)) return res.status(404).json({ error: 'Unknown platform' });
    req.platform = p; next();
  };
  app.use('/api/naukri', withPlatform('naukri'), require('../routes/naukri'));
  app.use('/api/p/:platform', withPlatform(), require('../routes/naukri'));
  app.use('/api/scoring-policies', require('../routes/scoringPolicies'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
  const SP = '/api/scoring-policies';
  const api = (p) => (p === 'naukri' ? '/api/naukri' : `/api/p/${p}`);
  const ingest = async (platform, jobs) => {
    const run = await NaukriRun.create({ userId, platform, kind: 'harvest', status: 'running' });
    return call('POST', `${api(platform)}/ingest`, { runId: String(run._id), jobs });
  };
  // What Instahyre sends: title, company, tags. Nothing else.
  const ih = (id, title, tags, extra = {}) => ({ sourceId: id, title, company: 'Vayu', tags, origins: ['search'], ...extra });
  const SKILLS = ['Node.js', 'MongoDB', 'Express', 'AWS', 'Docker'];

  try {
    console.log('\nsetup');
    await call('PATCH', '/api/naukri/config', { profile: { skills: ['node.js', 'mongodb', 'express', 'aws', 'docker'], totalExperienceMonths: 48, expectedCtcLpa: 15 } });
    await call('PATCH', '/api/p/instahyre/config', { enabled: true, searches: [{ keywords: 'backend engineer' }], apply: { autoApproveEnabled: true } });
    await call('PATCH', '/api/p/hirist/config', { enabled: true, searches: [{ keywords: 'backend engineer' }], apply: { autoApproveEnabled: true } });

    console.log('\npolicies');
    const list0 = await call('GET', SP);
    const builtins = list0.policies.filter(p => p.builtin);
    ok('the four built-in defaults are listed first', builtins.length === 4 && list0.policies[0].id === 'builtin-full', list0.policies.map(p => p.id).join());
    ok('each platform starts on its own built-in', list0.assignments.naukri === 'builtin-full' && list0.assignments.cutshort === 'builtin-full' && list0.assignments.hirist === 'builtin-hirist' && list0.assignments.instahyre === 'builtin-instahyre' && list0.assignments.wellfound === 'builtin-wellfound', JSON.stringify(list0.assignments));
    ok('a built-in shows the platforms using it', JSON.stringify(list0.policies[0].usedBy) === '["naukri","cutshort"]', JSON.stringify(list0.policies[0].usedBy));
    ok('a built-in cannot be edited by its own id', (await call('PATCH', `${SP}/builtin-hirist`, { name: 'x' })).status === 403);
    ok('the list says what each platform sends', list0.platforms.find(p => p.id === 'instahyre').sends.salary === false);
    ok('Default cannot be edited', (await call('PATCH', `${SP}/default`, { name: 'x' })).status === 403);
    ok('Default cannot be deleted', (await call('DELETE', `${SP}/default`)).status === 403);
    const created = await call('POST', SP, { name: 'Strict backend' });
    ok('create a policy from the defaults', created.status === 201 && created.policy.rules.length === builtinCopy().rules.length && created.policy.version === 1, JSON.stringify(created).slice(0, 200));
    const fromHirist = await call('POST', SP, { name: 'From Hirist', from: 'builtin-hirist' });
    ok('duplicate a built-in', fromHirist.status === 201 && fromHirist.policy.rules.length === builtinCopy('builtin-hirist').rules.length, JSON.stringify(fromHirist).slice(0, 160));
    await call('DELETE', `${SP}/${fromHirist.policy.id}`);
    const strictId = created.policy.id;
    const dup = await call('POST', SP, { from: strictId });
    ok('duplicate gets a free name', dup.status === 201 && dup.policy.name === 'Strict backend copy', dup.policy && dup.policy.name);
    const dupAgain = await call('POST', SP, { from: strictId });
    ok('and a second duplicate another', dupAgain.policy.name === 'Strict backend copy (2)', dupAgain.policy && dupAgain.policy.name);
    ok('renaming onto a taken name is refused', (await call('PATCH', `${SP}/${dup.policy.id}`, { name: 'Strict backend' })).status === 409);
    const bad = await call('PATCH', `${SP}/${strictId}`, { rules: [{ kind: 'condition', name: 'evil', when: [{ field: 'password', op: 'containsAny', value: 'x' }], then: {} }] });
    ok('an invalid rule is refused with the reason', bad.status === 400 && /unknown field/.test(bad.error), bad.error);

    // Strict: hold back sales roles, auto at 75, coverage 70.
    // The classic rules (a fixed fixture), so the numbers below stay known.
    const strictRules = classicCopy().rules.map(r => (r.id === 'notmine' ? { ...r, enabled: true } : r));
    const saved = await call('PATCH', `${SP}/${strictId}`, { rules: strictRules, autoApproveMinScore: 75, minCoverage: 70 });
    ok('save bumps the version', saved.status === 200 && saved.policy.version === 2, JSON.stringify(saved).slice(0, 200));

    console.log('\nassignment');
    ok('assigning a policy you do not own is refused', (await call('POST', `${SP}/assign`, { platform: 'instahyre', policyId: String(new mongoose.Types.ObjectId()) })).status === 400);
    const asg = await call('POST', `${SP}/assign`, { platform: 'instahyre', policyId: strictId });
    ok('assign Strict to Instahyre', asg.assignments && asg.assignments.instahyre === strictId);
    ok('Hirist stays on its built-in', asg.assignments.hirist === 'builtin-hirist' && asg.assignments.naukri === 'builtin-full');
    const cfgView = await call('GET', '/api/p/instahyre/config');
    ok('Instahyre\'s config names its policy and thresholds', cfgView.config.scoringPolicy && cfgView.config.scoringPolicy.name === 'Strict backend' && cfgView.config.scoringPolicy.autoApproveMinScore === 75);
    ok('deleting a policy in use is refused, naming the platform', await (async () => { const r = await call('DELETE', `${SP}/${strictId}`); return r.status === 409 && /Instahyre/.test(r.error); })());
    ok('deleting an unused one works', (await call('DELETE', `${SP}/${dupAgain.policy.id}`)).ok === true);

    console.log('\ningest with the assigned policy');
    const r1 = await ingest('instahyre', [
      ih('i1', 'Backend Engineer', SKILLS),                   // perfect → 100, coverage 65 (< 70)
      ih('i2', 'Sales Development Rep', ['Sales']),           // blocked by "Not my kind of role"
    ]);
    const i1 = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i1' }).lean();
    ok('a full Instahyre match scores 100 (rescaled)', i1.score === 100, `${i1.score}`);
    ok('coverage 65% is recorded', i1.scoreCoverage === 65, `${i1.scoreCoverage}`);
    ok('and which policy scored it', i1.scoredBy && i1.scoredBy.name === 'Strict backend' && i1.scoredBy.version === 2, JSON.stringify(i1.scoredBy));
    ok('low coverage keeps it out of auto-approve', i1.approval === 'pending' && r1.autoLowCoverage === 1, `${i1.approval} ${JSON.stringify(r1)}`);
    const i2 = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i2' }).lean();
    ok('the blocking rule holds the sales role (scored below the bar, so not counted)', i2.approval === 'pending' && i2.scoreReasons.includes('Not my kind of role'), JSON.stringify(i2.scoreReasons));
    ok('per-rule hits are stored, skipped ones marked', (i1.scoreHits || []).filter(h => h.skipped).length === 3, JSON.stringify(i1.scoreHits));

    // Lower coverage bar: now the same kind of job auto-approves.
    await call('PATCH', `${SP}/${strictId}`, { minCoverage: 60 });
    const r2 = await ingest('instahyre', [ih('i3', 'Backend Engineer', SKILLS), ih('i4', 'Backend Engineer', SKILLS, { origins: ['search'], companySite: true })]);
    const i3 = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i3' }).lean();
    ok('with coverage ≥ 60 it is auto-approved', i3.approval === 'approved' && i3.approvedBy === 'auto' && r2.autoApproved === 1, `${i3.approval} ${JSON.stringify(r2)}`);
    ok('the score at approval is kept', i3.scoreAtApproval === 100, `${i3.scoreAtApproval}`);
    const i4 = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i4' }).lean();
    ok('a company-site job is held by the company-site rule', i4.approval === 'pending' && r2.autoBlockedByRule === 1, `${i4.approval} ${i4.score} ${JSON.stringify(r2)}`);

    console.log('\nrescoring only while pending');
    await call('POST', `${SP}/assign`, { platform: 'instahyre', policyId: 'default' });
    await ingest('instahyre', [ih('i3', 'Backend Engineer', []), ih('i1', 'Backend Engineer', [])]);
    const i3b = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i3' }).lean();
    const i1b = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i1' }).lean();
    ok('an approved job keeps the score it was approved on', i3b.score === 100 && i3b.scoredBy.name === 'Strict backend', `${i3b.score} ${JSON.stringify(i3b.scoredBy)}`);
    ok('a pending job is rescored, by the policy now assigned', i1b.score < 100 && i1b.scoredBy.policyId === 'builtin-instahyre', `${i1b.score} ${JSON.stringify(i1b.scoredBy)}`);

    console.log('\nfallback');
    await call('POST', `${SP}/assign`, { platform: 'hirist', policyId: dup.policy.id });
    await ScoringPolicy.deleteOne({ _id: dup.policy.id });   // gone behind the route's back
    await ingest('hirist', [{ sourceId: 'h1', title: 'Backend Engineer', company: 'Cobalt', tags: SKILLS, experienceMin: 3, experienceMax: 6, postedText: '1 day ago' }]);
    const h1 = await NaukriJob.findOne({ userId, sourceKey: 'hirist:h1' }).lean();
    ok('a missing policy falls back to the platform\'s built-in', h1 && h1.scoredBy && h1.scoredBy.policyId === 'builtin-hirist', JSON.stringify(h1 && h1.scoredBy));
    const toWf = await call('POST', `${SP}/assign`, { platform: 'cutshort', policyId: 'builtin-wellfound' });
    ok('another platform\'s built-in can be assigned', toWf.assignments.cutshort === 'builtin-wellfound');
    const back = await call('POST', `${SP}/assign`, { platform: 'cutshort', policyId: 'builtin-full' });
    const stored = await NaukriConfig.findOne({ userId }).lean();
    ok('its own built-in is stored as "default"', back.assignments.cutshort === 'builtin-full' && stored.platforms.cutshort.scoringPolicyId === 'default', JSON.stringify(stored.platforms.cutshort.scoringPolicyId));

    console.log('\nsimulate');
    await call('POST', `${SP}/assign`, { platform: 'instahyre', policyId: strictId });
    const before = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i2' }).lean();
    const jobsList = await call('GET', `${SP}/jobs?platform=instahyre&q=sales`);
    ok('job picker searches by title', jobsList.jobs.length === 1 && jobsList.jobs[0].title === 'Sales Development Rep', JSON.stringify(jobsList));
    const sim = await call('POST', `${SP}/simulate`, { platform: 'instahyre', jobId: String(before._id), policyId: strictId });
    const ingestNow = await ingest('instahyre', [ih('i2', 'Sales Development Rep', ['Sales'])]);
    void ingestNow;
    const after = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i2' }).lean();
    ok('simulate gives the same score as ingest', sim.result && sim.result.score === after.score, `${sim.result && sim.result.score} vs ${after.score}`);
    ok('and says it would be held, by which rule', sim.decision === 'held' && sim.checks.rule.blockedBy === 'Not my kind of role', `${sim.decision}`);
    ok('missing fields say the platform does not send them', sim.job.data.salaryText.missing === 'notSent' && sim.job.data.description.missing === 'notSent');
    ok('skipped rules say why', sim.result.hits.filter(h => h.skipped).every(h => h.skipReason === 'notSent'), JSON.stringify(sim.result.hits.filter(h => h.skipped)));
    const draft = await call('POST', `${SP}/simulate`, {
      platform: 'instahyre', jobId: String(before._id),
      policy: { ...saved.policy, minCoverage: 60, rules: strictRules.map(r => (r.id === 'notmine' ? { ...r, enabled: false } : r)) },
      overrides: { title: 'Backend Engineer', tags: SKILLS.join(','), salaryLpa: 5 },
    });
    ok('an unsaved draft and what-if values are simulated', draft.result && draft.result.score === 100 && draft.decision === 'auto', `${draft.result && draft.result.score} ${draft.decision} ${draft.error || ''}`);
    ok('what-if cannot invent data the platform never sends', draft.job.data.salaryText.missing === 'notSent');
    const untouched = await NaukriJob.findOne({ userId, sourceKey: 'instahyre:i2' }).lean();
    ok('simulate wrote nothing', untouched.title === 'Sales Development Rep' && untouched.score === after.score && untouched.approval === 'pending');
    ok('simulate refuses another user\'s job', (await call('POST', `${SP}/simulate`, { platform: 'instahyre', jobId: String(new mongoose.Types.ObjectId()) })).status === 404);
  } finally {
    await Promise.all([
      NaukriJob.deleteMany({ userId }), NaukriRun.deleteMany({ userId }), NaukriConfig.deleteMany({ userId }),
      ScoringPolicy.deleteMany({ userId }),
      require('../models/Notification').deleteMany({ userId }).catch(() => {}),
      require('../models/Issue').deleteMany({ userId }).catch(() => {}),
    ]).catch(() => {});
    server.close();
    await mongoose.disconnect();
  }
}

(async () => {
  try { await main(); } catch (e) { fail++; console.error(e); }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();

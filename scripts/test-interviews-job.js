#!/usr/bin/env node
/**
 * routes/interviews.js — job → interview without the form, follow-up dates and
 * job-site suggestions.
 *
 * Asserts:
 *   - POST { sourceType:'job', sourceId } fills company/role/recruiter from the
 *     job, guesses the stage from the site's words, and marks the job interviewing;
 *   - a second POST for the same job is a 409 carrying the existing record;
 *   - "Followed up" with days=7 sets remindAt; without days it clears it;
 *   - a status change clears remindAt; selected/rejected flow back to the job;
 *   - suggestions list shortlisted/contacted jobs, minus tracked and dismissed ones.
 *
 * Dev database ONLY, scoped to a throwaway userId that is deleted afterwards:
 *   node scripts/test-interviews-job.js
 */
require('dotenv').config();
const mongoose = require('mongoose');

const URI = process.env.MONGODB_URI_DEV;
if (!URI) { console.error('MONGODB_URI_DEV is not set'); process.exit(1); }
const express = require('express');
const NaukriJob = require('../models/NaukriJob');
const Interview = require('../models/Interview');
const SuggestionDismissal = require('../models/SuggestionDismissal');

let pass = 0, fail = 0;
const expect = (cond, m) => { if (cond) { pass++; console.log(`  ok   ${m}`); } else { fail++; console.log(`  FAIL ${m}`); } };
const DAY = 86_400_000;
const userId = new mongoose.Types.ObjectId();

(async () => {
  await mongoose.connect(URI);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.userId = userId; next(); });
  app.use('/api/interviews', require('../routes/interviews'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/interviews`;
  const call = async (method, p, b) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    return { status: res.status, body: await res.json() };
  };

  try {
    const mk = (i, extra) => ({
      userId, platform: 'naukri', sourceId: `ivt-${i}`, sourceKey: `naukri:ivt${i}-${userId}`,
      title: `Backend Engineer ${i}`, company: 'Acme Labs', url: `https://example.com/${i}`,
      approval: 'approved', applyStatus: 'applied', appliedAt: new Date(), ...extra,
    });
    const [j1, j2, j3, j4, j5] = await NaukriJob.insertMany([
      mk(1, { naukriStage: 'contacted', naukriStageAt: new Date(),
        naukriTimeline: [{ id: 1, value: 'Applied', at: new Date(Date.now() - 3 * DAY) }, { id: 9, value: 'Interview scheduled', at: new Date() }],
        recruiters: [{ key: 'r@acme.test', name: 'Riya Sharma', email: 'R@Acme.test', via: 'naukri' }] }),
      mk(2, { naukriStage: 'shortlisted', naukriStageAt: new Date(), naukriTimeline: [{ id: 6, value: 'Shortlisted for assessment', at: new Date() }] }),
      mk(3, { naukriStage: 'contacted', naukriStageAt: new Date(Date.now() - 45 * DAY) }),   // too old
      mk(4, { naukriStage: 'viewed', naukriStageAt: new Date() }),                             // only viewed
      mk(5, { naukriStage: 'contacted', naukriStageAt: new Date() }),                          // will be dismissed
    ]);

    console.log('\nsuggestions');
    let sg = await call('GET', '/suggestions');
    const ids = sg.body.map(x => x.jobId);
    expect(sg.status === 200, 'GET /suggestions answers');
    expect(ids.includes(String(j1._id)) && ids.includes(String(j2._id)) && ids.includes(String(j5._id)), 'shortlisted and contacted jobs are suggested');
    expect(!ids.includes(String(j3._id)), 'a response older than 30 days is not');
    expect(!ids.includes(String(j4._id)), 'a mere view is not');
    expect(sg.body.find(x => x.jobId === String(j1._id)).siteText === 'Interview scheduled', 'the latest site text comes along');

    console.log('\none-click move from a job');
    const c1 = await call('POST', '/', { sourceType: 'job', sourceId: String(j1._id) });
    expect(c1.status === 201, 'created');
    expect(c1.body.name === 'Riya Sharma' && c1.body.email === 'r@acme.test', 'the recruiter the site showed becomes the person');
    expect(c1.body.company === 'Acme Labs' && c1.body.role === 'Backend Engineer 1', 'company and role come from the job');
    expect(c1.body.status === 'asked-to-schedule', '"Interview scheduled" → asked to schedule');
    expect(/example\.com\/1/.test(c1.body.notes), 'the posting link is kept in notes');
    expect((await NaukriJob.findById(j1._id).lean()).applyStatus === 'interviewing', 'the job is now interviewing');

    const c2 = await call('POST', '/', { sourceType: 'job', sourceId: String(j2._id) });
    expect(c2.body.name === 'Acme Labs recruiter', 'no recruiter → "<Company> recruiter"');
    expect(c2.body.status === 'assignment', '"assessment" → assignment');

    const again = await call('POST', '/', { sourceType: 'job', sourceId: String(j1._id) });
    expect(again.status === 409 && again.body.interview && again.body.interview.id === c1.body.id, 'a second click returns the existing record (409)');

    console.log('\nfollow-up dates');
    const f7 = await call('POST', `/${c1.body.id}/followed-up`, { days: 7 });
    const due = new Date(f7.body.remindAt).getTime() - Date.now();
    expect(due > 6.9 * DAY && due < 7.1 * DAY, 'days=7 sets remindAt a week out');
    expect(/next reminder in 7d/.test(f7.body.statusHistory.at(-1).note), 'history says when the next reminder is');
    const fd = await call('POST', `/${c1.body.id}/followed-up`, {});
    expect(fd.body.remindAt === null, 'no days → back to the stage default');
    await call('POST', `/${c1.body.id}/followed-up`, { days: 14 });
    const moved = await call('PATCH', `/${c1.body.id}`, { status: 'scheduled', interviewAt: new Date(Date.now() + 2 * DAY).toISOString() });
    expect(moved.body.remindAt === null, 'a status change clears the picked date');
    const picked = await call('PATCH', `/${c1.body.id}`, { remindAt: new Date(Date.now() + 3 * DAY).toISOString() });
    expect(!!picked.body.remindAt, 'remindAt can be set directly');
    const bad = await call('PATCH', `/${c1.body.id}`, { remindAt: 'not a date' });
    expect(bad.status === 400, 'a bad remindAt is rejected');

    console.log('\njob follows the verdict');
    await call('PATCH', `/${c1.body.id}`, { status: 'selected' });
    expect((await NaukriJob.findById(j1._id).lean()).applyStatus === 'offer', 'selected → job offer');
    await call('PATCH', `/${c2.body.id}`, { status: 'rejected', rejectionReason: 'Went with an internal hire' });
    expect((await NaukriJob.findById(j2._id).lean()).applyStatus === 'rejected', 'rejected → job rejected');

    console.log('\ntracked and dismissed drop out');
    const dis = await call('POST', `/suggestions/${j5._id}/dismiss`);
    expect(dis.body.ok, 'dismiss answers ok');
    sg = await call('GET', '/suggestions');
    const left = sg.body.map(x => x.jobId);
    expect(!left.includes(String(j1._id)) && !left.includes(String(j2._id)), 'tracked jobs are no longer suggested');
    expect(!left.includes(String(j5._id)), '"Not an interview" hides it');

    const nf = await call('POST', '/', { sourceType: 'job', sourceId: String(new mongoose.Types.ObjectId()) });
    expect(nf.status === 404, "someone else's / missing job is a 404");
  } catch (err) {
    fail++;
    console.error('  FAIL threw:', err);
  } finally {
    await Promise.all([
      NaukriJob.deleteMany({ userId }),
      Interview.deleteMany({ userId }),
      SuggestionDismissal.deleteMany({ userId }),
    ]);
    server.close();
    await mongoose.disconnect();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();

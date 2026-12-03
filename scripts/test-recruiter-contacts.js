#!/usr/bin/env node
/**
 * Recruiters from job platforms: the text scan, feed extraction, ingest storage and
 * the Discover hand-off. DEV DATABASE ONLY; scratch user, everything removed.
 *   node scripts/test-recruiter-contacts.js
 */
require('dotenv').config();
process.noDeprecation = true;
if (process.env.NODE_ENV === 'prod') { console.error('Refusing to run with NODE_ENV=prod'); process.exit(1); }
const URI = process.env.MONGODB_URI_DEV;
if (!URI) { console.error('MONGODB_URI_DEV is not set'); process.exit(1); }
const express = require('express');
const mongoose = require('mongoose');
const R = require('../lib/recruiterContacts');
const feed = require('../worker/platforms/shared/feed');

let pass = 0, fail = 0;
const ok = (l, c, d = '') => { c ? pass++ : fail++; console.log((c ? '  ok   ' : '  FAIL ') + l + (c || !d ? '' : '  << ' + d)); };
const userId = new mongoose.Types.ObjectId();

(async () => {
  // ── pure: text scan
  const text = 'Send CV to Priya.Sharma@Acme.com. Ignore noreply@acme.com, logo@acme.png, hr@naukri.com, info@acme.com; also careers@acme.com';
  const em = R.emailsIn(text);
  ok('text scan keeps real addresses', em.includes('priya.sharma@acme.com') && em.includes('careers@acme.com'), JSON.stringify(em));
  ok('text scan drops noise (noreply, image, platform, info)', em.length === 2, JSON.stringify(em));
  ok('name from local part', R.nameFromLocal('priya.sharma') === 'Priya Sharma' && R.nameFromLocal('hr') === null);
  const merged = R.recruitersFor({ description: 'mail priya.sharma@acme.com', feed: [{ name: 'Priya Sharma', title: 'Talent Lead', email: 'priya.sharma@acme.com' }] });
  ok('feed + text merge into one person', merged.length === 1 && merged[0].title === 'Talent Lead', JSON.stringify(merged));
  ok('garbage input gives nothing', R.recruitersFor({ description: '', feed: [null, {}, { name: '' }, 5] }).length === 0);
  // ── pure: feed extraction
  const jobs = feed.jobsInJson({ jobs: [
    { job_id: 1, title: 'Dev', company_name: 'Acme', recruiter: { name: 'Sam Rao', designation: 'HR' } },
    { job_id: 2, title: 'QA', company_name: 'Acme', recruiter_name: 'Lee Wong', recruiter_email: 'lee.wong@acme.com' },
    { job_id: 3, title: 'Ops', company_name: 'Acme' },
  ] });
  ok('feed object recruiter', jobs[0].recruiters && jobs[0].recruiters[0].name === 'Sam Rao');
  ok('feed flat recruiter fields', jobs[1].recruiters && jobs[1].recruiters[0].email === 'lee.wong@acme.com');
  ok('no recruiter => no field', jobs[2].recruiters === undefined);

  // ── ingest + Discover hand-off
  await mongoose.connect(URI);
  const NaukriJob = require('../models/NaukriJob');
  const NaukriRun = require('../models/NaukriRun');
  const Prospect = require('../models/Prospect');
  const Contact = require('../models/Contact');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.userId = userId; next(); });
  app.use('/api/p/:platform', require('../routes/naukri'));
  app.use('/api/prospects', require('../routes/prospects'));
  app.use('/api/recruiters', require('../routes/recruiters'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p) => fetch(base + p).then(async r => ({ status: r.status, ...(await r.json()) }));
  const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(async r => ({ status: r.status, ...(await r.json()) }));

  try {
    const run = await NaukriRun.create({ userId, platform: 'hirist', kind: 'harvest', status: 'running' });
    const row = { sourceId: 'rc-1', title: 'Backend Engineer', company: 'Acme Labs', description: 'Apply: priya.sharma@acmelabs-test.com',
      recruiters: [{ name: 'Sam Rao', title: 'Talent Partner' }] };
    const a = await post('/api/p/hirist/ingest', { runId: String(run._id), jobs: [row] });
    ok('ingest ok', a.created === 1, JSON.stringify(a));
    await post('/api/p/hirist/ingest', { runId: String(run._id), jobs: [{ ...row, description: 'no email now' }] });
    const job = await NaukriJob.findOne({ userId, sourceKey: 'hirist:rc-1' }).lean();
    ok('recruiters stored once, re-harvest does not duplicate or drop', job.recruiters.length === 2, JSON.stringify(job.recruiters));

    const h = await post('/api/prospects/from-job', { jobId: String(job._id), domain: 'acmelabs-test.com', companyName: 'Acme Labs' });
    ok('from-job adds both people', h.status === 201 && h.added.length === 2, JSON.stringify(h));
    const rows = await Prospect.find({ userId }).lean();
    const withMail = rows.find(p => p.knownEmail === 'priya.sharma@acmelabs-test.com');
    ok('address from the job text is kept as their own', withMail && withMail.status === 'ready' && withMail.foundVia[0] === 'job');
    const guessed = rows.find(p => p.name === 'Sam Rao');
    ok('name-only recruiter gets a guessed address on the company domain, never sent',
      guessed && /@acmelabs-test\.com$/.test(guessed.email || '') && guessed.knownEmail == null, JSON.stringify(guessed && guessed.email));
    const again = await post('/api/prospects/from-job', { jobId: String(job._id), domain: 'acmelabs-test.com' });
    ok('second call adds nobody', again.added.length === 0 && again.existed.length === 2, JSON.stringify(again));
    ok('free-mail domain refused', (await post('/api/prospects/from-job', { jobId: String(job._id), domain: 'gmail.com' })).status === 400);
    ok('from-job ties the people to the job', rows.every(p => String(p.naukriJobId) === String(job._id) && p.jobTitle === 'Backend Engineer'));

    // ── Recruiters tab
    const job2 = await NaukriJob.create({ userId, platform: 'instahyre', sourceId: 'rc-2', sourceKey: 'instahyre:rc-2', title: 'React Developer', url: 'https://www.instahyre.com/job-rc-2',
      company: 'Globex Test', postedAt: new Date(), experienceMin: 1, applyStatus: 'applied',
      recruiters: [{ key: 'e:neha@globex-test.com', name: 'Neha Gupta', title: 'NA', email: 'neha@globex-test.com', via: 'feed' },
        { key: 'n:ravi|kumar', name: 'Ravi Kumar', title: 'Talent Acquisition', company: 'Pylon Consulting Test', via: 'feed' }] });
    const board = await get('/api/recruiters');
    ok('board groups people across jobs', board.rows.length === 4, JSON.stringify(board.counts));
    // Priya's address came from the job text (has-email); Sam's was guessed by from-job (email-found).
    ok('board stages', board.counts['has-email'] === 2 && board.counts['email-found'] === 1 && board.counts['name-only'] === 1, JSON.stringify(board.counts));
    const ravi = board.rows.find(r => r.name === 'Ravi Kumar');
    ok('agency recruiter flagged', ravi && ravi.agency === true && ravi.recruiterCompany === 'Pylon Consulting Test');
    ok('placeholder title dropped', board.rows.find(r => r.name === 'Neha Gupta').title === '');
    ok('tab filter', (await get('/api/recruiters?tab=has-email')).rows.length === 2);
    ok('bad platform refused', (await get('/api/recruiters?platform=nope')).status === 400);

    const mv = await post('/api/recruiters/to-outreach', { items: [{ jobId: String(job2._id), key: 'e:neha@globex-test.com' }], template: 't1' });
    ok('journey A: address → pending contact', mv.created === 1 && mv.contactIds.length === 1, JSON.stringify(mv));
    const neha = await Contact.findOne({ userId, email: 'neha@globex-test.com' }).lean();
    ok('contact carries the job and stays pending', neha && neha.jobTitle === 'React Developer' && neha.jobUrl === 'https://www.instahyre.com/job-rc-2' && String(neha.naukriJobId) === String(job2._id)
      && neha.approvalStatus === 'pending' && neha.status === 'queued', JSON.stringify(neha));
    const mv2 = await post('/api/recruiters/to-outreach', { items: [{ jobId: String(job2._id), key: 'e:neha@globex-test.com' }], template: 't1' });
    ok('moving again creates nothing', mv2.created === 0 && mv2.duplicates === 1, JSON.stringify(mv2));
    ok('name-only recruiter cannot go straight to outreach', (await post('/api/recruiters/to-outreach', { items: [{ jobId: String(job2._id), key: 'n:ravi|kumar' }] })).noEmail === 1);

    const fe = await post('/api/recruiters/find-email', { jobId: String(job2._id), key: 'n:ravi|kumar', domain: 'pylon-test.com' });
    ok('journey B: picked domain → guessed address', fe.prospect && /@pylon-test\.com$/.test(fe.prospect.email || ''), JSON.stringify(fe));
    ok('find-email refuses free mail', (await post('/api/recruiters/find-email', { jobId: String(job2._id), key: 'n:ravi|kumar', domain: 'gmail.com' })).status === 400);
    const after = await get('/api/recruiters');
    ok('board: Neha in outreach, Ravi email found', after.rows.find(r => r.name === 'Neha Gupta').stage === 'in-outreach'
      && after.rows.find(r => r.name === 'Ravi Kumar').stage === 'email-found', JSON.stringify(after.counts));
    const moved = await post('/api/prospects/move', { ids: [fe.prospect.id], template: 't1' });
    ok('guessed person moves to outreach', moved.moved === 1, JSON.stringify(moved));
    const raviC = await Contact.findOne({ userId, email: fe.prospect.email }).lean();
    ok('moved agency recruiter: job, link, and the hiring company (not the agency)', raviC && raviC.jobTitle === 'React Developer' && raviC.jobUrl === 'https://www.instahyre.com/job-rc-2'
      && raviC.company === 'Globex Test' && String(raviC.naukriJobId) === String(job2._id), JSON.stringify(raviC));
    ok('board: Ravi now in outreach', (await get('/api/recruiters')).rows.find(r => r.name === 'Ravi Kumar').stage === 'in-outreach');
    const bulk = await post('/api/recruiters/find-emails', { items: [{ jobId: String(job2._id), key: 'e:neha@globex-test.com' }] });
    ok('bulk find uses the work address domain without a lookup', bulk.results[0].status === 'found' && bulk.results[0].domain === 'globex-test.com', JSON.stringify(bulk));

    // Lookup history: every attempt is recorded, found or not.
    const hist = await get('/api/recruiters/lookups?kind=email');
    const picked = hist.items.find(l => l.name === 'Ravi Kumar' && l.status === 'found');
    ok('history: picked-domain guess recorded with domain, format and source', picked && picked.trigger === 'picked' && picked.domainVia === 'picked'
      && picked.domain === 'pylon-test.com' && picked.pattern && picked.email === fe.prospect.email, JSON.stringify(picked));
    ok('history: refused free-mail attempt recorded as failed', hist.items.some(l => l.name === 'Ravi Kumar' && l.status === 'error' && l.domain === 'gmail.com'));
    ok('history: Jobs page from-job recorded', hist.items.some(l => l.trigger === 'jobs-page'));
    ok('history: bulk find records their-email domain', hist.items.some(l => l.key === 'e:neha@globex-test.com' && l.domainVia === 'their-email'));
    ok('history: summary totals', hist.summary && hist.summary.email.total === hist.items.length && hist.summary.linkedin.total === 0, JSON.stringify(hist.summary));
    const failed = await get('/api/recruiters/lookups?status=failed');
    ok('history: failed filter', failed.items.length > 0 && failed.items.every(l => !['found', 'exists'].includes(l.status)));
    const person = await post('/api/recruiters/lookups/for', { refs: [{ jobId: String(job2._id), key: 'n:ravi|kumar' }] });
    ok('history: one person', person.items.length >= 2 && person.items.every(l => l.key === 'n:ravi|kumar'), JSON.stringify(person.items.length));
    const ravi2 = (await get('/api/recruiters')).rows.find(r => r.name === 'Ravi Kumar');
    ok('board row carries its lookup count', ravi2.lookups && ravi2.lookups.n === person.items.length, JSON.stringify(ravi2.lookups));
    const li = await post(`/api/p/all/jobs/${job2._id}/recruiters/${encodeURIComponent('n:ravi|kumar')}/linkedin`, {});
    const liHist = await get('/api/recruiters/lookups?kind=linkedin');
    ok('history: LinkedIn attempt recorded (no key → failed, still logged)', liHist.items.length === 1 && liHist.items[0].trigger === 'manual'
      && (li.status === 'found' || li.status === 'none' || liHist.items[0].status === 'error'), JSON.stringify(liHist.items[0]));
  } finally {
    await NaukriJob.deleteMany({ userId });
    await NaukriRun.deleteMany({ userId });
    await Prospect.deleteMany({ userId });
    await Contact.deleteMany({ userId });
    await require('../models/RecruiterLookup').deleteMany({ userId });
    server.close();
    await mongoose.disconnect();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

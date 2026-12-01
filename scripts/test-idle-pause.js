#!/usr/bin/env node
/**
 * lib/idlePause.js — automations stop after 15 days without a visit, until the
 * user presses Continue.
 *
 * Asserts:
 *   - the anchor is the latest of last visit, last login, sign-up and the
 *     rollout floor (liveSince); worker traffic and sends never count;
 *   - day 12 → warning candidate, day 15 → paused; admins never; dry-run writes nothing;
 *   - a pause holds live SendJobs (reason 'idle') but leaves campaigns 'running',
 *     and every gate (campaign scheduler ids, mailbox sweep, filterActive,
 *     isIdlePaused) skips the account;
 *   - Continue clears the flag and resumes only 'idle' batches — an admin pause stays;
 *   - both emails render, and say only what is switched on.
 *
 * Dev database ONLY, scoped to scratch accounts (the sweep is called with
 * `only`), and the AppConfig row is put back as it was:
 *   node scripts/test-idle-pause.js
 */
require('dotenv').config();
const mongoose = require('mongoose');

const URI = process.env.MONGODB_URI_DEV;
if (!process.env.OUTREACH_URL) process.env.OUTREACH_URL = 'https://outreach.example.invalid';

let pass = 0, fail = 0;
const expect = (cond, m) => { if (cond) { pass++; console.log(`  ok   ${m}`); } else { fail++; console.log(`  FAIL ${m}`); } };
const DAY = 86_400_000;
const ago = (d) => new Date(Date.now() - d * DAY);

function pure() {
  const ip = require('../lib/idlePause');
  const t = require('../lib/lifecycle/templates');

  console.log('\nAnchor');
  const u = { lastActiveAt: ago(20), lastLoginAt: ago(16), createdAt: ago(90) };
  expect(+ip.idleAnchor(u, null) === +u.lastLoginAt, 'latest of visit / login / sign-up');
  const floor = ago(3);
  expect(+ip.idleAnchor(u, floor) === +floor, 'the rollout floor wins when it is later');
  expect(+ip.idleAnchor({ createdAt: ago(2) }, null) === +ago(2) || ip.idleAnchor({ createdAt: ago(2) }, null) > ago(2.001), 'a new invite counts from sign-up');

  console.log('\nSummary lines');
  const lines = ip.summaryLines({ campaigns: 1, queued: 1, sendJobs: 0, jobSites: ['Naukri', 'Hirist'], scrapes: false, sources: [], enrichment: false, mailbox: true });
  expect(lines.length === 3, `only what is on (${lines.length} lines)`);
  expect(lines[0] === '1 running campaign (1 email still queued)', `singulars: "${lines[0]}"`);
  expect(lines[1] === 'Scheduled job runs and auto-apply on Naukri and Hirist', `sites joined: "${lines[1]}"`);

  console.log('\nTemplates');
  const w = t.idlePauseWarning({ name: 'Asha Rao', pauseOn: new Date(), lines });
  expect(/pause in 3 days/.test(w.subject) && /Hi Asha,/.test(w.text) && w.html.includes('Naukri and Hirist'), 'warning renders with the list');
  const empty = t.idlePauseWarning({ name: '', pauseOn: new Date(), lines: [] });
  expect(/Nothing is running/.test(empty.text), 'warning with nothing on says so');
  const p = t.idlePaused({ name: 'Asha', since: ago(15), lines, news: { replies: 2, needsAttention: 1 } });
  expect(/2 replies waiting/.test(p.subject) && /Continue/.test(p.text) && /1 needs your attention/.test(p.text), 'paused notice renders with replies');
  expect(!/<script/i.test(t.idlePaused({ name: '<script>', since: ago(15), lines: ['<b>x</b>'], news: {} }).html), 'HTML is escaped');
}

async function db() {
  if (!URI) { console.log('\n(MONGODB_URI_DEV not set: database checks skipped)'); return; }
  if (/prod/i.test(URI)) throw new Error('Refusing to run against a production URI');
  await mongoose.connect(URI, { serverSelectionTimeoutMS: 20000 });

  const User = require('../models/User');
  const AppConfig = require('../models/AppConfig');
  const SendJob = require('../models/SendJob');
  const Campaign = require('../models/Campaign');
  const Settings = require('../models/Settings');
  const ip = require('../lib/idlePause');
  const { dueAccounts } = require('../lib/mailbox/inngest');
  const { buildMessage } = require('../lib/lifecycle/deliver');

  const saved = await AppConfig.findOne({ key: 'idlePause' }).lean();
  const tag = `idle-test-${Date.now()}`;
  const mk = (n, extra) => ({ email: `${tag}-${n}@example.invalid`, name: n, apps: ['outreach'], status: 'active', createdAt: ago(90), ...extra });
  const [warnU, pauseU, adminU, freshU] = await User.create([
    mk('warn', { lastActiveAt: ago(13), lastLoginAt: ago(13) }),
    mk('pause', { lastActiveAt: ago(16), lastLoginAt: ago(40) }),
    mk('admin', { lastActiveAt: ago(30), isAdmin: true }),
    mk('fresh', { lastActiveAt: ago(1) }),
  ]);
  const ids = [warnU, pauseU, adminU, freshU].map(u => u._id);
  const item = [{ contactId: 'c1', to: 'a@example.invalid', name: 'a', subject: 's', body: 'b', status: 'sent' }];
  const creds = { senderEmail: 'x@example.invalid', senderAppPassword: 'enc' };
  const [liveJob, adminJob] = await SendJob.create([
    { userId: pauseU._id, status: 'processing', items: item, ...creds },
    { userId: pauseU._id, status: 'paused', pauseReason: 'admin', items: item, ...creds },
  ]);
  const camp = await Campaign.create({ userId: pauseU._id, name: 't', templateKey: 'x', status: 'running' });
  await Settings.create([
    { userId: pauseU._id, gmailAppPasswordEnc: 'enc', lastMailboxCheckAt: ago(1) },
    { userId: warnU._id, gmailAppPasswordEnc: 'enc', lastMailboxCheckAt: ago(1) },
  ]);

  try {
    console.log('\nDry run');
    await AppConfig.updateOne({ key: 'idlePause' }, { $set: { 'idlePause.mode': 'dry-run', 'idlePause.liveSince': ago(60) } }, { upsert: true });
    let r = await ip.runIdleSweep(new Date(), { only: ids });
    expect(r.mode === 'dry-run' && r.wouldPause.length === 1 && r.wouldWarn.length === 1, `lists one to pause, one to warn (${r.wouldPause}, ${r.wouldWarn})`);
    expect(!(await User.findById(pauseU._id).lean()).idlePausedAt, 'dry-run pauses nobody');

    console.log('\nOn');
    await AppConfig.updateOne({ key: 'idlePause' }, { $set: { 'idlePause.mode': 'on' } });
    r = await ip.runIdleSweep(new Date(), { only: ids });
    const types = r.candidates.map(c => `${c.type}:${c.userId}`);
    expect(types.includes(`idle-pause-warning:${warnU._id}`), 'day 13 gets the warning');
    expect(types.includes(`idle-paused:${pauseU._id}`), 'day 16 gets paused, with the notice queued');
    expect(!types.some(t => t.endsWith(String(adminU._id)) || t.endsWith(String(freshU._id))), 'admin and a fresh visitor: nothing');
    const p = await User.findById(pauseU._id).lean();
    expect(!!p.idlePausedAt, 'idlePausedAt set');
    expect(!(await User.findById(adminU._id).lean()).idlePausedAt, 'the admin is never paused');
    expect((await SendJob.findById(liveJob._id).lean()).pauseReason === 'idle', 'the live batch is held as idle');
    expect((await Campaign.findById(camp._id).lean()).status === 'running', 'the campaign stays running (the gate skips it)');
    r = await ip.runIdleSweep(new Date(), { only: ids });
    expect(!r.candidates.some(c => c.type === 'idle-paused'), 'a second sweep does not pause or notify again');

    console.log('\nGates');
    expect((await ip.pausedUserIds()).map(String).includes(String(pauseU._id)), 'pausedUserIds has them (campaign scheduler)');
    expect((await ip.filterActive(ids.map(String))).length === 3, 'filterActive drops them (sources, enrichment)');
    expect(await ip.isIdlePaused(pauseU._id) === true, 'isIdlePaused (worker claim routes)');
    const due = (await dueAccounts(Date.now() + 7 * DAY)).due.map(d => d.userId);
    expect(!due.includes(String(pauseU._id)) && due.includes(String(warnU._id)), 'mailbox sweep skips the paused account only');

    console.log('\nEmails');
    const fresh = await User.findById(pauseU._id).lean();
    const m = await buildMessage('idle-paused', fresh);
    expect(/paused your Outreach automations/.test(m.subject) && /Reply and bounce checks/.test(m.text), 'paused notice built from their real switches');
    const w = await buildMessage('idle-pause-warning', await User.findById(warnU._id).lean());
    expect(/pause in 3 days/.test(w.subject), 'warning built');

    console.log('\nContinue');
    const res = await ip.resumeIdleUser(pauseU._id);
    expect(res && res.jobsDone === 1, `the idle batch is released (nothing pending, so done: ${res && res.jobsDone})`);
    expect(!(await User.findById(pauseU._id).lean()).idlePausedAt, 'flag cleared');
    expect(await ip.isIdlePaused(pauseU._id) === false, 'isIdlePaused answers fresh right away');
    expect((await SendJob.findById(adminJob._id).lean()).pauseReason === 'admin', 'an admin pause is not undone by Continue');
    expect(await ip.resumeIdleUser(pauseU._id) === null, 'a second Continue is a no-op');
  } finally {
    await Promise.all([
      User.deleteMany({ _id: { $in: ids } }),
      SendJob.deleteMany({ userId: { $in: ids } }),
      Campaign.deleteMany({ userId: { $in: ids } }),
      Settings.deleteMany({ userId: { $in: ids } }),
    ]);
    if (saved) await AppConfig.replaceOne({ key: 'idlePause' }, saved);
    else await AppConfig.deleteOne({ key: 'idlePause' });
    console.log('\nCleaned up.');
  }
}

pure();
db()
  .then(() => { console.log(`\n${pass} passed, ${fail} failed\n`); if (fail) process.exitCode = 1; })
  .catch(err => { console.error(`\n✗ ${err.message}\n`); process.exitCode = 1; })
  .finally(() => mongoose.connection.close());

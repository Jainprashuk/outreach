#!/usr/bin/env node
/**
 * The interview reminder rules in client/src/lib/interviews.ts — what makes an
 * interview "coming up", "waiting for an outcome" or "due a follow-up", and which
 * of those can open the popup. No database; the TypeScript file is bundled on
 * the fly with the client's esbuild.
 *
 *   node scripts/test-interview-reminders.js
 */
const path = require('path');
const Module = require('module');
const esbuild = require(path.join(__dirname, '../client/node_modules/esbuild'));

const out = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../client/src/lib/interviews.ts')],
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
});
const m = new Module('interviews.ts');
m._compile(out.outputFiles[0].text, 'interviews.ts');
const L = m.exports;

let pass = 0, fail = 0;
const expect = (cond, msg) => { if (cond) { pass++; console.log(`  ok   ${msg}`); } else { fail++; console.log(`  FAIL ${msg}`); } };

const H = 3600_000, D = 24 * H;
// A fixed "now": Wednesday 10:00 local time.
const NOW = new Date(2026, 11, 2, 10, 0, 0);
const at = (ms) => new Date(NOW.getTime() + ms).toISOString();
let n = 0;
const iv = (over) => ({
  id: `iv${++n}`, name: 'Pat', company: 'Acme', role: 'Backend', status: 'initial-discussion',
  interviewAt: null, lastActivityAt: at(-1 * H), remindAt: null, round: '', mode: '', meetingLink: '', ...over,
});

console.log('\nfollow-up rule — per stage');
expect(!L.isFollowUpDue(iv({ lastActivityAt: at(-3.5 * D) }), NOW.getTime()), 'initial-discussion: 3.5 days quiet is not yet due (4)');
expect(L.isFollowUpDue(iv({ lastActivityAt: at(-4 * D) }), NOW.getTime()), 'initial-discussion: 4 days quiet is due');
expect(L.isFollowUpDue(iv({ status: 'asked-to-schedule', lastActivityAt: at(-3 * D) }), NOW.getTime()), 'asked-to-schedule: due at 3 days');
expect(!L.isFollowUpDue(iv({ status: 'assignment', lastActivityAt: at(-4 * D) }), NOW.getTime()), 'assignment: 4 days is fine (5)');
expect(L.isFollowUpDue(iv({ status: 'in-process', lastActivityAt: at(-5 * D) }), NOW.getTime()), 'in-process: due at 5 days');
expect(!L.isFollowUpDue(iv({ status: 'rejected', lastActivityAt: at(-30 * D) }), NOW.getTime()), 'closed interviews are never due');
expect(!L.isFollowUpDue(iv({ status: 'scheduled', interviewAt: at(6 * D), lastActivityAt: at(-10 * D) }), NOW.getTime()),
  'a booked interview next week is never "quiet", however old the last edit');
expect(L.isFollowUpDue(iv({ status: 'scheduled', interviewAt: null, lastActivityAt: at(-3 * D) }), NOW.getTime()),
  'scheduled with no date set falls back to 3 days');

console.log('\nfollow-up rule — a date you picked');
expect(!L.isFollowUpDue(iv({ status: 'asked-to-schedule', lastActivityAt: at(-6 * D), remindAt: at(1 * D) }), NOW.getTime()),
  'remindAt in the future holds it back past the stage default');
expect(L.isFollowUpDue(iv({ lastActivityAt: at(-1 * H), remindAt: at(-1 * H) }), NOW.getTime()),
  'remindAt reached makes it due even right after an edit');

console.log('\ncoming up');
expect(L.isInterviewSoon(iv({ status: 'scheduled', interviewAt: at(4 * H) }), NOW), 'later today is soon');
expect(L.isInterviewSoon(iv({ status: 'scheduled', interviewAt: at(1 * D) }), NOW), 'tomorrow is soon');
expect(!L.isInterviewSoon(iv({ status: 'scheduled', interviewAt: at(2 * D) }), NOW), 'the day after tomorrow is not');
expect(L.isInterviewSoon(iv({ status: 'scheduled', interviewAt: at(-30 * 60_000) }), NOW), 'still soon 30 minutes into the slot');
expect(!L.isInterviewSoon(iv({ status: 'scheduled', interviewAt: at(-2 * H) }), NOW), 'not soon 2 hours after the start');

console.log('\nhow did it go?');
const done = iv({ status: 'scheduled', interviewAt: at(-2 * H), lastActivityAt: at(-2 * D) });
expect(L.needsOutcome(done, NOW.getTime()), 'an interview 2 hours ago with nothing since needs an outcome');
expect(!L.isFollowUpDue(done, NOW.getTime()), '…and is asked about as an outcome, not a follow-up');
expect(!L.needsOutcome({ ...done, lastActivityAt: at(-1 * H) }, NOW.getTime()), 'any edit after the slot clears it');
expect(!L.needsOutcome({ ...done, status: 'selected' }, NOW.getTime()), 'a closed interview never asks');
expect(!L.needsOutcome(iv({ status: 'scheduled', interviewAt: at(-30 * 60_000), lastActivityAt: at(-1 * D) }), NOW.getTime()),
  'not asked during the first hour');

console.log('\nsweep — one list per interview, popup keys');
const soonIv = iv({ status: 'scheduled', interviewAt: at(1 * D), lastActivityAt: at(-9 * D) });
const quiet = iv({ status: 'asked-to-schedule', lastActivityAt: at(-5 * D) });
const fine = iv({ status: 'assignment', lastActivityAt: at(-1 * D) });
const r = L.collectReminders([soonIv, done, quiet, fine], NOW);
expect(r.soon.length === 1 && r.soon[0].id === soonIv.id, 'soon holds only the interview tomorrow');
expect(r.outcome.length === 1 && r.outcome[0].id === done.id, 'outcome holds only the finished one');
expect(r.followUp.length === 1 && r.followUp[0].id === quiet.id, 'follow-up holds only the quiet one (not the booked one)');
expect(L.reminderCount(r) === 3, 'reminderCount adds the three lists');
const keys = L.reminderKeys(r);
expect(keys.length === 2 && keys.every(k => /^(soon|outcome):/.test(k)), 'only soon/outcome produce popup keys — follow-ups never open it');
const moved = L.reminderKeys(L.collectReminders([{ ...soonIv, interviewAt: at(1 * D + H) }], NOW));
expect(!keys.includes(moved[0]), 'moving an interview to a new time makes it a new popup item');
expect(L.keysFor(soonIv).includes(keys.find(k => k.startsWith('soon:'))), 'keysFor covers the key an edit should mark as seen');

console.log('\nupcoming tab');
expect(L.isUpcoming(iv({ status: 'scheduled', interviewAt: at(6 * D) }), NOW.getTime()), 'next week is upcoming');
expect(!L.isUpcoming(iv({ status: 'scheduled', interviewAt: at(-3 * H) }), NOW.getTime()), 'earlier today is no longer upcoming');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

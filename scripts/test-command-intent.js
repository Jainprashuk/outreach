// Proves the palette's "Ask" gate (lib/command/validateIntent.js): whatever the AI
// answers, only catalog actions, arguments and filters get through.
// Run with:  node scripts/test-command-intent.js
//
// No database and no network.
const { validateIntent, toDate } = require('../lib/command/validateIntent');
const { describeCatalog, ACTIONS } = require('../lib/command/catalog');

let pass = 0, fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + (detail ? '  << ' + detail : '')); }
};
const now = new Date('2026-12-05T06:00:00Z'); // a Saturday, 11:30 IST
const v = (obj) => validateIntent(typeof obj === 'string' ? obj : JSON.stringify(obj), { now });

console.log('parsing');
ok('prose around JSON is tolerated', !v('Sure! ```json\n{"intents":[{"action":"nav.go","args":{"page":"mailbox"}}],"explain":"x"}\n```').unsupported);
ok('no JSON → unsupported', v('I cannot do that').unsupported === true);
ok('broken JSON → unsupported', v('{"intents": [').unsupported === true);
ok('explicit unsupported passes its reason', v({ unsupported: true, explain: 'nope' }).explain === 'nope');
ok('empty intents → unsupported', v({ intents: [] }).unsupported === true);

console.log('actions and args');
let r = v({ intents: [{ action: 'queue.snooze', target: { type: 'contact', filters: { bucket: 'follow-up', company: 'Razorpay' } }, args: { until: '2026-12-07' } }], explain: 'Snooze' });
ok('snooze accepted', r.intents?.length === 1, JSON.stringify(r));
ok('bare date → 09:00 IST', r.intents?.[0].args.until === '2026-12-07T03:30:00.000Z', r.intents?.[0].args.until);
ok('filters kept', r.intents?.[0].target.filters.company === 'Razorpay' && r.intents[0].target.filters.bucket === 'follow-up');
ok('target carries a max', r.intents?.[0].target.max === 500);
ok('unknown action refused', v({ intents: [{ action: 'contacts.deleteAll' }] }).unsupported === true);
ok('send is not in the catalog', !ACTIONS['campaign.runNow'] && !ACTIONS['replies.send']);
ok('past date refused', v({ intents: [{ action: 'queue.snooze', target: { type: 'contact' }, args: { until: '2026-11-01' } }] }).unsupported === true);
ok('date > 1 year refused', v({ intents: [{ action: 'queue.snooze', target: { type: 'contact' }, args: { until: '2028-01-01' } }] }).unsupported === true);
ok('missing required arg refused', v({ intents: [{ action: 'queue.snooze', target: { type: 'contact' } }] }).unsupported === true);
ok('bad enum refused', v({ intents: [{ action: 'interview.stage', target: { type: 'interview' }, args: { status: 'hired' } }] }).unsupported === true);
ok('wrong target type refused', v({ intents: [{ action: 'queue.done', target: { type: 'job' } }] }).unsupported === true);
ok('bad filter enum refused', v({ intents: [{ action: 'queue.done', target: { type: 'contact', filters: { bucket: 'everything' } } }] }).unsupported === true);
r = v({ intents: [{ action: 'queue.done', target: { type: 'contact', filters: { bucket: 'needs-you', $where: 'x', userId: 'other' } } }] });
ok('unknown filter keys dropped', r.intents && Object.keys(r.intents[0].target.filters).join() === 'bucket', JSON.stringify(r));
r = v({ intents: [{ action: 'queue.done', target: { type: 'contact', filters: { company: { $ne: '' } } } }] });
ok('object as string filter refused', r.unsupported === true);
r = v({ intents: [{ action: 'nav.go', args: { page: 'interviews', extra: 1 } }] });
ok('nav.go resolves path, drops extra args', r.intents?.[0].args.path === '/interviews' && !('extra' in r.intents[0].args));
ok('nav.go to an unknown page refused', v({ intents: [{ action: 'nav.go', args: { page: 'admin' } }] }).unsupported === true);
r = v({ intents: [{ action: 'interview.stage', target: { type: 'interview', filters: { company: 'Acme' } }, args: { status: 'scheduled' } }] });
ok('per-action max overrides type max', r.intents?.[0].target.max === 10);
r = v({ intents: [{ action: 'blocklist.add', args: { value: 'spam.com' } }] });
ok('blocklist.add marked confirm', r.intents?.[0].danger === 'confirm');

console.log('limits');
const many = Array.from({ length: 6 }, () => ({ action: 'nav.go', args: { page: 'mailbox' } }));
ok('at most 3 intents', v({ intents: many }).intents.length === 3);
r = v({ intents: [{ action: 'nav.go', args: { page: 'mailbox' } }, { action: 'bogus' }] });
ok('partial: good kept, bad counted', r.intents.length === 1 && r.dropped === 1);
ok('long strings cut to 100', v({ intents: [{ action: 'search', args: { q: 'x'.repeat(500) } }] }).intents[0].args.q.length === 100);
ok('toDate rejects garbage', toDate('next tuesday', now) === null);
ok('catalog prompt mentions every action', Object.keys(ACTIONS).every(id => describeCatalog().includes(id)));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

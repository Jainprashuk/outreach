// Proves the scoring rule engine (lib/jobScore). Run with:
//   node scripts/test-job-scoring.js
// No database, no network — the engine and validator are pure.

const { scoreJob } = require('../lib/jobScore/engine');
const { cleanPolicy } = require('../lib/jobScore/validate');
// Engine mechanics are tested against the classic rule set (a fixed fixture);
// the built-in defaults are checked at the end.
const { CLASSIC_POLICY: DEFAULT_POLICY, classicCopy: defaultPolicyCopy } = require('../lib/jobScore/classic');
const { BUILTINS, builtinFor, normalizeAssignment, isBuiltinId } = require('../lib/jobScore/defaults');

let pass = 0, fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + (detail ? '  << ' + detail : '')); }
};

const ctx = {
  searches: [{ keywords: 'backend engineer', enabled: true }],
  filters: {},
  profile: { skills: ['node.js', 'mongodb', 'express', 'aws', 'docker'], totalExperienceMonths: 48, expectedCtcLpa: 15 },
};
// What Instahyre sends: title, company, tags, origins. Nothing else.
const instahyre = (extra = {}) => ({ title: 'Backend Engineer', company: 'Vayu', tags: ['Node.js', 'MongoDB', 'Express', 'AWS', 'Docker'], origins: ['search'], platformLabel: 'Instahyre', ...extra });
const full = (extra = {}) => ({ ...instahyre(), description: 'APIs', experienceMin: 3, experienceMax: 6, salaryText: '18-24 Lacs PA', postedText: '1 day ago', platformLabel: undefined, ...extra });
const policy = (rules, extra = {}) => ({ ...defaultPolicyCopy(), ...extra, rules: [...defaultPolicyCopy().rules, ...rules] });
const cond = (when, then, match = 'all') => ({ id: 'c' + Math.random().toString(36).slice(2, 6), kind: 'condition', name: 'Test rule', enabled: true, match, when, then: { points: 0, blockAuto: false, capScore: null, ...then } });

console.log('\nrescaling and coverage');
const ih = scoreJob(instahyre(), ctx, DEFAULT_POLICY);
ok('a full Instahyre match scores 100', ih.score === 100, `got ${ih.score}`);
ok('judged on title + skills only: coverage 65%', ih.coverage === 65, `got ${ih.coverage}`);
ok('skipped rules are listed as skipped', ih.hits.filter(h => h.skipped).map(h => h.id).sort().join() === 'experience,fresh,salary', ih.hits.map(h => h.id + (h.skipped ? '-' : '+')).join());
const fullHit = scoreJob(full(), ctx, DEFAULT_POLICY);
ok('a full match with every field scores 100 at 100% coverage', fullHit.score === 100 && fullHit.coverage === 100, `${fullHit.score}/${fullHit.coverage}`);
const half = scoreJob(instahyre({ tags: ['Node.js', 'MongoDB'] }), ctx, DEFAULT_POLICY);
ok('2 of 5 skills: (35 + 12) / 65 → 72', half.score === 72, `got ${half.score}`);
const nothing = scoreJob({ title: 'x' }, { searches: [], profile: {} }, DEFAULT_POLICY);
ok('nothing to judge is neutral 50 with 0% coverage', nothing.score === 50 && nothing.coverage === 0, `${nothing.score}/${nothing.coverage}`);

console.log('\nconditions');
const fire = (c, job = full()) => scoreJob(job, ctx, policy([cond([c], { points: -10 })])).hits.some(h => h.name === 'Test rule');
ok('containsAny matches a whole word', fire({ field: 'title', op: 'containsAny', value: 'sales, backend' }));
ok('containsAny ignores part-words', !fire({ field: 'title', op: 'containsAny', value: 'back' }));
ok('containsNone', fire({ field: 'title', op: 'containsNone', value: 'sales, intern' }));
ok('containsAny with no words never fires', !fire({ field: 'company', op: 'containsAny', value: '' }));
ok('number gte', fire({ field: 'salaryLpa', op: 'gte', value: '18' }));
ok('number lte', !fire({ field: 'salaryLpa', op: 'lte', value: '10' }));
ok('number on a missing value never fires', !fire({ field: 'salaryLpa', op: 'lte', value: '10' }, instahyre()));
ok('isMissing on a missing number', fire({ field: 'salaryLpa', op: 'isMissing', value: '' }, instahyre()));
ok('isMissing on a missing text', fire({ field: 'description', op: 'isMissing', value: '' }, instahyre()));
ok('postedAgeDays lte', fire({ field: 'postedAgeDays', op: 'lte', value: '2' }));
ok('origin is', fire({ field: 'origin', op: 'is', value: 'recruiter' }, full({ origins: ['recommended', 'recruiter'] })));
ok('likelyExternal isTrue', fire({ field: 'likelyExternal', op: 'isTrue' }, full({ likelyExternal: true })));
ok('anyText searches tags too', fire({ field: 'anyText', op: 'containsAny', value: 'docker' }));
const anyRule = policy([cond([{ field: 'title', op: 'containsAny', value: 'sales' }, { field: 'company', op: 'containsAny', value: 'vayu' }], { points: 5 }, 'any')]);
ok('match any: one of two is enough', scoreJob(full(), ctx, anyRule).condPoints === 5);
const allRule = policy([cond([{ field: 'title', op: 'containsAny', value: 'sales' }, { field: 'company', op: 'containsAny', value: 'vayu' }], { points: 5 }, 'all')]);
ok('match all: both needed', scoreJob(full(), ctx, allRule).condPoints === 0);

console.log('\neffects');
const blocked = scoreJob(full(), ctx, policy([cond([{ field: 'title', op: 'containsAny', value: 'backend' }], { blockAuto: true })]));
ok('blockAuto holds it back and names the rule', blocked.blockAuto && blocked.blockedBy === 'Test rule');
const capped = scoreJob(full(), ctx, policy([cond([{ field: 'title', op: 'containsAny', value: 'backend' }], { capScore: 49 })]));
ok('capScore caps the score', capped.score === 49, `got ${capped.score}`);
const external = scoreJob(full({ likelyExternal: true }), ctx, DEFAULT_POLICY);
ok('Default: company-site employer is −25 and blocked', external.score === 75 && external.blockAuto, `${external.score} ${external.blockAuto}`);
const notmineOff = scoreJob(full({ title: 'Backend Engineer Intern' }), ctx, DEFAULT_POLICY);
ok('Default: the example rules start off', !notmineOff.blockAuto);
const disabledScale = defaultPolicyCopy(); disabledScale.rules.find(r => r.id === 'salary').enabled = false;
ok('a turned-off scale rule leaves coverage untouched', scoreJob(full({ salaryText: '' }), ctx, disabledScale).coverage === 100);

console.log('\nvalidator');
const v1 = cleanPolicy({ name: 'Strict', rules: defaultPolicyCopy().rules, autoApproveMinScore: 75, minCoverage: 70 });
ok('the default rules pass cleanly', v1.errors.length === 0 && v1.policy.rules.length === DEFAULT_POLICY.rules.length, v1.errors.join('; '));
ok('and still score the same', scoreJob(full(), ctx, { rules: v1.policy.rules }).score === 100);
const v2 = cleanPolicy({ name: 'x', rules: [{ kind: 'condition', name: 'bad', when: [{ field: 'password', op: 'containsAny', value: 'a' }], then: {} }] });
ok('unknown field is refused', v2.errors.some(e => /unknown field/.test(e)));
const v3 = cleanPolicy({ name: 'x', rules: [{ kind: 'condition', name: 'bad', when: [{ field: 'title', op: 'gte', value: '3' }], then: {} }] });
ok('wrong operator for the field is refused', v3.errors.some(e => /can't be used/.test(e)));
const v4 = cleanPolicy({ name: 'x', rules: [{ kind: 'scale', measure: 'eval', name: 'bad' }] });
ok('unknown measure is refused', v4.errors.some(e => /unknown measure/.test(e)));
const v5 = cleanPolicy({ name: 'x', rules: Array.from({ length: 45 }, (_, i) => ({ kind: 'condition', name: 'r' + i, when: [], then: {} })) });
ok('more than 40 rules is refused', v5.errors.some(e => /At most 40/.test(e)) && v5.policy.rules.length === 40);
const v6 = cleanPolicy({ name: 'x', autoApproveMinScore: 5, minCoverage: 500, rules: [{ kind: 'condition', name: 'r', when: [{ field: 'title', op: 'containsAny', value: 'a' }], then: { points: 999, capScore: -4, evil: 1 } }] });
ok('numbers are clamped', v6.policy.autoApproveMinScore === 50 && v6.policy.minCoverage === 100 && v6.policy.rules[0].then.points === 100 && v6.policy.rules[0].then.capScore === 0);
ok('unknown keys are dropped', !('evil' in v6.policy.rules[0].then));
ok('a policy needs a name', cleanPolicy({ rules: [] }).errors.some(e => /name/.test(e)));
const v7 = cleanPolicy({ name: 'x', rules: [{ kind: 'condition', name: 'r', when: [{ field: 'title', op: 'containsAny', value: Array.from({ length: 40 }, (_, i) => 'w' + i).join(',') }], then: {} }] });
ok('too many words is refused', v7.errors.some(e => /at most 30 words/.test(e)));

console.log('\ntitle terms on the rule');
const noSearches = { ...ctx, searches: [], filters: {} };
const wf = { title: 'Front-end Engineer', company: 'Taskade', tags: ['Software Engineer'], postedText: 'Just now', origins: ['recommended'], platformLabel: 'Wellfound' };
const withTerms = (params) => { const p = defaultPolicyCopy(); Object.assign(p.rules.find(r => r.id === 'title').params, params); return p; };
const skippedTitle = scoreJob(wf, noSearches, DEFAULT_POLICY).hits.find(h => h.id === 'title');
ok('no searches and no rule terms: title is skipped', skippedTitle.skipped, JSON.stringify(skippedTitle));
ok('and says it is your settings, not the job', /no title terms/.test(skippedTitle.skipWhy), skippedTitle.skipWhy);
const t1 = scoreJob(wf, noSearches, withTerms({ terms: 'front-end, full stack, backend' })).hits.find(h => h.id === 'title');
ok('rule terms are used when the platform has no searches', !t1.skipped && t1.points === 35, JSON.stringify(t1));
ok('"front-end" matches "Front-end Engineer"', /front-end/.test(t1.why), t1.why);
const t2 = scoreJob({ ...full(), title: 'Data Engineer', origins: ['search'] }, ctx, withTerms({ terms: 'data engineer', useSearches: false })).hits.find(h => h.id === 'title');
ok('useSearches off ignores the saved searches', t2.points === 35 && /data engineer/.test(t2.why), JSON.stringify(t2));
const t3 = scoreJob({ ...full(), title: 'Backend Engineer' }, ctx, withTerms({ terms: 'react developer' })).hits.find(h => h.id === 'title');
ok('rule terms add to the saved searches by default', t3.points === 35, JSON.stringify(t3));
const vt = cleanPolicy({ name: 'x', rules: [{ kind: 'scale', measure: 'titleMatch', name: 't', points: 30, params: { terms: Array.from({ length: 40 }, (_, i) => 'w' + i).join(','), useSearches: false } }] });
ok('validator keeps up to 30 title terms and the switch', vt.policy.rules[0].params.terms.split(', ').length === 30 && vt.policy.rules[0].params.useSearches === false);
const skillsSkip = scoreJob(full(), { ...ctx, profile: { ...ctx.profile, skills: [] } }, DEFAULT_POLICY).hits.find(h => h.id === 'skills');
ok('skills skip names the profile', /profile has no skills/.test(skillsSkip.skipWhy), skillsSkip.skipWhy);
const paySkip = scoreJob(full({ salaryText: 'Not disclosed' }), ctx, DEFAULT_POLICY).hits.find(h => h.id === 'salary');
ok('pay skip names the job', /not stated on this job/.test(paySkip.skipWhy), paySkip.skipWhy);

console.log('\nskill names');
const resumeCtx = { ...ctx, profile: { ...ctx.profile, skills: ['JavaScript (ES6+)', 'React.js', 'Express.js', 'MySQL (SQL)', 'REST / RESTful API Design', 'C/C++', 'Node.js'] } };
const skillsOf = (job) => scoreJob(job, resumeCtx, DEFAULT_POLICY).hits.find(h => h.id === 'skills');
const tagged = skillsOf({ title: 'Software Engineer', tags: ['JavaScript', 'React', 'Express', 'SQL', 'REST'], description: '' });
ok('résumé-style skills match plain tags', /^5 of your skills/.test(tagged.why), tagged.why);
ok('React.js ↔ ReactJS', /React\.js/.test(skillsOf({ title: 'x', tags: ['ReactJS'] }).why || ''));
const prose = skillsOf({ title: 'Support Engineer', tags: [], description: 'You will react quickly, rest well and express ideas to the team.' });
ok('everyday words in a description are not skills', prose.points === 0, prose.why);
const proseFull = skillsOf({ title: 'x', tags: [], description: 'Our stack is React.js and Node.js on MySQL.' });
ok('a skill written in full still counts in the description', /3 of your skills/.test(proseFull.why), proseFull.why);
ok('one-letter names are dropped ("C/C++" never matches "level c")', skillsOf({ title: 'Level C Engineer', tags: [] }).points === 0);
ok('C++ still matches', /C\/C\+\+/.test(skillsOf({ title: 'x', tags: ['C++'] }).why || ''));

console.log('\npay parsing');
const { parseSalaryLpa: lpa } = require('../lib/naukriFilters');
for (const [t, want] of [['10-20 Lacs PA', 10], ['50,000-3 Lacs PA', 0.5], ['1-1.25 Cr PA', 100], ['4-9 Lacs PA (Including Variable: 8.0%)', 4],
  ['₹8L – ₹12L • No equity', 8], ['$20k – $32k', 17], ['$120k – $180k', 102], ['د.إ84k – د.إ120k', 19.32], ['₹10,000 – ₹20,000', 0.1],
  ['0.5% – 4.0%', null], ['No equity', null], ['Not disclosed', null], ['₹40,000 per month', 4.8]]) {
  ok(`"${t}" → ${want}`, lpa(t) === want, `got ${lpa(t)}`);
}

console.log('\nbuilt-in defaults');
ok('one built-in per platform (Naukri and Cutshort share one)', ['naukri', 'cutshort', 'hirist', 'instahyre', 'wellfound'].every(p => builtinFor(p) && builtinFor(p).platforms.includes(p)) && builtinFor('naukri') === builtinFor('cutshort'));
ok('every built-in passes the validator unchanged', BUILTINS.every(b => { const c = cleanPolicy(b); return !c.errors.length && JSON.stringify(c.policy.rules) === JSON.stringify(b.rules); }));
ok('built-ins are frozen all the way down', BUILTINS.every(b => Object.isFrozen(b) && Object.isFrozen(b.rules) && Object.isFrozen(b.rules[0].params)));
ok('a platform\'s own built-in is stored as "default"', normalizeAssignment('hirist', 'builtin-hirist') === 'default' && normalizeAssignment('cutshort', 'builtin-wellfound') === 'builtin-wellfound');
ok('"default" and built-in ids are recognised', isBuiltinId('default') && isBuiltinId('builtin-full') && !isBuiltinId('6b12d62889ada223a497ddff'));
ok('built-ins score a job', BUILTINS.every(b => Number.isFinite(scoreJob(full(), ctx, b).score)));

console.log('\nclassic fixture');
ok('is frozen', Object.isFrozen(DEFAULT_POLICY));
ok('copies are independent', (() => { const c = defaultPolicyCopy(); c.rules[0].points = 1; return DEFAULT_POLICY.rules[0].points === 35; })());

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

// The original fit score (before the Rule engine) as a policy: title 35,
// skills 30, experience 15, freshness 10, salary 10, company-site −25.
//
// NOT offered to anyone — the built-in defaults are in builtins.json. Kept
// as a fixed reference for the engine's tests (scripts/test-naukri-score.js,
// test-job-scoring.js) and lib/naukriScore.js, so a change to the engine
// shows up as a changed score against known numbers.

const CLASSIC_RULES = [
  { id: 'title', kind: 'scale', measure: 'titleMatch', name: 'Title matches your searches', enabled: true, points: 35,
    params: { recommendedFloorPct: 50, recruiterPct: 100, terms: '', useSearches: true } },
  { id: 'skills', kind: 'scale', measure: 'skillsMatch', name: 'Your skills are mentioned', enabled: true, points: 30,
    params: { fullAt: 5 } },
  { id: 'experience', kind: 'scale', measure: 'experienceFit', name: 'Experience fits', enabled: true, points: 15,
    params: { nearYears: 1, nearPct: 50 } },
  { id: 'fresh', kind: 'scale', measure: 'freshness', name: 'Posted recently', enabled: true, points: 10,
    params: { bands: [{ days: 3, pct: 100 }, { days: 7, pct: 70 }, { days: 14, pct: 40 }] } },
  { id: 'salary', kind: 'scale', measure: 'salaryFit', name: 'Pay at or above expected', enabled: true, points: 10,
    params: { belowPct: 0 } },
  { id: 'external', kind: 'condition', name: 'Employer usually applies on its own site', enabled: true, match: 'all',
    when: [{ field: 'likelyExternal', op: 'isTrue', value: '' }],
    then: { points: -25, blockAuto: true, capScore: null } },
  { id: 'notmine', kind: 'condition', name: 'Not my kind of role', enabled: false, match: 'any',
    when: [{ field: 'title', op: 'containsAny', value: 'intern, sales, support, marketing' }],
    then: { points: -30, blockAuto: true, capScore: null } },
  { id: 'wanted', kind: 'condition', name: 'Companies I want', enabled: false, match: 'any',
    when: [{ field: 'company', op: 'containsAny', value: '' }],
    then: { points: 15, blockAuto: false, capScore: null } },
];

const CLASSIC_POLICY = Object.freeze({
  id: 'classic', name: 'Classic (test fixture)', description: 'The pre-Rule-engine fit score.',
  builtin: true, version: 1, autoApproveMinScore: 80, minCoverage: 50, rules: CLASSIC_RULES,
});
const classicCopy = () => JSON.parse(JSON.stringify(CLASSIC_POLICY));

module.exports = { CLASSIC_POLICY, classicCopy };

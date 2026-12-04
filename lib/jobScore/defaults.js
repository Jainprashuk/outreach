// The built-in Default scoring policy.
//
// Lives in code, never in the database, so an improvement here reaches every
// platform that uses it. Read-only in the Rule engine; "Duplicate" makes an
// editable copy. With complete data it scores exactly as lib/naukriScore.js
// always did; with missing data it rescales instead of awarding half points.

const DEFAULT_ID = 'default';

const DEFAULT_RULES = [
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

const DEFAULT_POLICY = Object.freeze({
  id: DEFAULT_ID,
  name: 'Default',
  description: "Today's scoring, rescaled for the data each platform sends.",
  builtin: true,
  version: 1,
  autoApproveMinScore: 80,
  minCoverage: 50,
  rules: DEFAULT_RULES,
});

// A fresh, mutable copy (for "Duplicate" and the migration).
const defaultPolicyCopy = () => JSON.parse(JSON.stringify(DEFAULT_POLICY));

module.exports = { DEFAULT_ID, DEFAULT_POLICY, defaultPolicyCopy };

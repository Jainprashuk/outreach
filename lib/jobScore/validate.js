// Cleans a scoring policy coming from the browser. Everything is whitelisted
// and clamped; unknown keys are dropped. No code and no regex reaches the
// engine: text conditions are whole-word lists.

const { FIELD_TYPE } = require('./engine');

const LIMITS = { rules: 40, conds: 8, words: 30, valueChars: 400, name: 80, description: 200 };
const MEASURES = ['titleMatch', 'skillsMatch', 'experienceFit', 'freshness', 'salaryFit'];
const OPS = {
  text: ['containsAny', 'containsNone', 'isMissing'],
  number: ['gte', 'lte', 'isMissing'],
  origin: ['is'],
  bool: ['isTrue', 'isFalse'],
};
const ORIGINS = ['search', 'recommended', 'recruiter'];

const clamp = (v, lo, hi, d) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const int = (v, lo, hi, d) => Math.round(clamp(v, lo, hi, d));
const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const idOf = (v, i) => (/^[a-zA-Z0-9_-]{1,40}$/.test(String(v || '')) ? String(v) : `r${i}${Date.now().toString(36).slice(-4)}`);

function cleanParams(measure, p = {}) {
  switch (measure) {
    case 'titleMatch': {
      // The rule's own title terms (comma-separated phrases), and whether the
      // platform's saved searches / title filter count too.
      const terms = String(p.terms == null ? '' : p.terms).slice(0, 600).split(',').map(x => str(x, 60)).filter(Boolean).slice(0, LIMITS.words);
      return { recommendedFloorPct: int(p.recommendedFloorPct, 0, 100, 50), recruiterPct: int(p.recruiterPct, 0, 100, 100),
        terms: terms.join(', '), useSearches: p.useSearches !== false };
    }
    case 'skillsMatch': return { fullAt: int(p.fullAt, 1, 20, 5) };
    case 'experienceFit': return { nearYears: clamp(p.nearYears, 0, 5, 1), nearPct: int(p.nearPct, 0, 100, 50) };
    case 'freshness': {
      const bands = (Array.isArray(p.bands) ? p.bands : []).slice(0, 8)
        .map(b => ({ days: int(b && b.days, 0, 365, 7), pct: int(b && b.pct, 0, 100, 50) }))
        .sort((a, b) => a.days - b.days);
      return { bands };
    }
    case 'salaryFit': return { belowPct: int(p.belowPct, 0, 100, 0) };
    default: return {};
  }
}

function cleanCond(c = {}, errors, ruleName) {
  const type = FIELD_TYPE[c.field];
  if (!type) { errors.push(`${ruleName}: unknown field "${c.field}"`); return null; }
  if (!OPS[type].includes(c.op)) { errors.push(`${ruleName}: "${c.op}" can't be used with ${c.field}`); return null; }
  let value = '';
  if (c.op !== 'isMissing') {
    if (type === 'text') {
      const words = String(c.value == null ? '' : c.value).slice(0, LIMITS.valueChars).split(',').map(s => str(s, 60)).filter(Boolean);
      if (words.length > LIMITS.words) errors.push(`${ruleName}: at most ${LIMITS.words} words per condition`);
      value = words.slice(0, LIMITS.words).join(', ');
    } else if (type === 'number') {
      const n = clamp(c.value, -1000, 100000, null);
      value = n == null ? '' : String(n);
    } else if (type === 'origin') {
      value = ORIGINS.includes(c.value) ? c.value : 'recommended';
    }
  }
  return { field: c.field, op: c.op, value };
}

function cleanRule(r = {}, i, errors) {
  const name = str(r.name, LIMITS.name) || `Rule ${i + 1}`;
  const base = { id: idOf(r.id, i), name, enabled: r.enabled !== false };
  if (r.kind === 'scale') {
    if (!MEASURES.includes(r.measure)) { errors.push(`${name}: unknown measure "${r.measure}"`); return null; }
    return { ...base, kind: 'scale', measure: r.measure, points: int(r.points, 0, 60, 10), params: cleanParams(r.measure, r.params) };
  }
  if (r.kind === 'condition') {
    const raw = Array.isArray(r.when) ? r.when : [];
    if (raw.length > LIMITS.conds) errors.push(`${name}: at most ${LIMITS.conds} conditions`);
    const when = raw.slice(0, LIMITS.conds).map(c => cleanCond(c, errors, name)).filter(Boolean);
    const t = r.then || {};
    const capScore = t.capScore == null || t.capScore === '' ? null : int(t.capScore, 0, 100, null);
    return { ...base, kind: 'condition', match: r.match === 'any' ? 'any' : 'all', when,
      then: { points: int(t.points, -100, 100, 0), blockAuto: !!t.blockAuto, capScore } };
  }
  errors.push(`${name}: unknown rule kind "${r.kind}"`);
  return null;
}

/** → { policy, errors } — policy holds only the editable fields. */
function cleanPolicy(input = {}) {
  const errors = [];
  const raw = Array.isArray(input.rules) ? input.rules : [];
  if (raw.length > LIMITS.rules) errors.push(`At most ${LIMITS.rules} rules`);
  const rules = raw.slice(0, LIMITS.rules).map((r, i) => cleanRule(r, i, errors)).filter(Boolean);
  const seen = new Set();
  for (const r of rules) { if (seen.has(r.id)) r.id = idOf(null, seen.size); seen.add(r.id); }
  const policy = {
    name: str(input.name, LIMITS.name),
    description: str(input.description, LIMITS.description),
    autoApproveMinScore: int(input.autoApproveMinScore, 50, 100, 80),
    minCoverage: int(input.minCoverage, 0, 100, 50),
    rules,
  };
  if (!policy.name) errors.push('Give the policy a name');
  return { policy, errors };
}

module.exports = { cleanPolicy, LIMITS, OPS, MEASURES };

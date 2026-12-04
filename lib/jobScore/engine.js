// Scores one job against one scoring policy. Pure: no database, no network.
//
// Two kinds of rule:
//   scale     — graded fit. Earns part of its points. Skipped (not zeroed) when
//               the job doesn't carry the data it needs; the rest are rescaled
//               to 100, and coverage records how much was actually judged.
//   condition — if/then. Adds or removes points after rescaling, can cap the
//               score, and can hold a job back from auto-approve.
//
// ctx is the config the job is judged against: { searches, filters, profile }
// (the same shape lib/naukriScore.js always took).

const { matchable } = require('../naukriAnswers');
const { parseSalaryLpa, parsePostedAgeDays } = require('../naukriFilters');

const STOP = new Set(['and', 'or', 'of', 'in', 'the', 'for', 'a', 'an', 'to', 'with', 'jobs', 'job', 'at', 'remote']);
const words = (s) => matchable(s).split(' ').filter(w => w && !STOP.has(w));
const hasWord = (haystack, phrase) => {
  const p = matchable(phrase);
  return !!p && ` ${haystack} `.includes(` ${p} `);
};
const wordList = (v) => String(v == null ? '' : v).split(',').map(s => s.trim()).filter(Boolean);
const siteName = (job) => job.platformLabel || 'Naukri';

// ── graded measures: { frac 0..1, why } or null when there is nothing to judge ─
const MEASURES = {
  titleMatch(job, ctx, p) {
    const title = ` ${matchable(job.title)} `;
    const terms = titleTerms(ctx, p);
    if (!terms.length) return null;
    let best = 0, bestTerm = '';
    for (const term of terms) {
      const w = words(term);
      if (!w.length) continue;
      const hit = w.filter(x => title.includes(` ${x} `)).length / w.length;
      if (hit > best) { best = hit; bestTerm = term; }
    }
    const origins = job.origins || [];
    // A recruiter on the site already decided you fit it.
    if (origins.includes('recruiter') && best < 1) return { frac: num(p.recruiterPct, 100) / 100, why: `A recruiter on ${siteName(job)} picked you for this` };
    // The site picked it from your profile, not your search words.
    if (origins.includes('recommended') && best < 0.5) return { frac: Math.max(best, num(p.recommendedFloorPct, 50) / 100), why: `Recommended by ${siteName(job)} for your profile` };
    if (best >= 1) return { frac: 1, why: `Title matches your search "${bestTerm}"` };
    if (best > 0) return { frac: best, why: `Title partly matches "${bestTerm}"` };
    return { frac: 0, why: 'Title shares no words with your searches' };
  },

  skillsMatch(job, ctx, p) {
    const skills = ((ctx.profile && ctx.profile.skills) || []).filter(Boolean);
    if (!skills.length) return null;
    // Everything, and the stricter title + tags only (for short names that
    // are also everyday words — see skillVariants).
    const anywhere = matchable([job.title, ...(job.tags || []), job.description].join(' '));
    const titleTags = matchable([job.title, ...(job.tags || [])].join(' '));
    const hits = skills.filter(s => [...skillVariants(s)].some(([v, strict]) => hasWord(strict ? titleTags : anywhere, v)));
    if (!hits.length) return { frac: 0, why: 'None of your skills are mentioned' };
    const shown = hits.slice(0, 4).join(', ') + (hits.length > 4 ? ` +${hits.length - 4}` : '');
    return { frac: Math.min(1, hits.length / Math.max(1, num(p.fullAt, 5))), why: `${hits.length} of your skills: ${shown}` };
  },

  experienceFit(job, ctx, p) {
    const months = ctx.profile && ctx.profile.totalExperienceMonths;
    const f = ctx.filters || {};
    let years = months != null ? months / 12 : null;
    if (years == null && f.minExperienceYears != null && f.maxExperienceYears != null) years = (f.minExperienceYears + f.maxExperienceYears) / 2;
    const lo = job.experienceMin, hi = job.experienceMax;
    if (years == null || (lo == null && hi == null)) return null;
    const min = lo == null ? -Infinity : lo, max = hi == null ? Infinity : hi;
    const band = `${lo ?? 0}–${hi ?? '+'}`;
    if (years >= min && years <= max) return { frac: 1, why: `Your ${Math.floor(years)} yrs fit their ${band}` };
    const off = years < min ? min - years : years - max;
    if (off <= num(p.nearYears, 1)) return { frac: num(p.nearPct, 50) / 100, why: `Experience just outside their ${band} yrs` };
    return { frac: 0, why: `Asks ${band} yrs; you have ${Math.floor(years)}` };
  },

  freshness(job, ctx, p) {
    const age = postedAgeOf(job);
    if (age == null) return null;
    const bands = [...(p.bands || [])].sort((a, b) => a.days - b.days);
    const b = bands.find(x => age <= x.days);
    if (!b) return { frac: 0, why: `Posted ${age} days ago` };
    return { frac: b.pct / 100, why: age <= 3 ? 'Posted in the last 3 days' : age <= 7 ? 'Posted this week' : `Posted ${age} days ago` };
  },

  salaryFit(job, ctx, p) {
    const want = (ctx.profile && ctx.profile.expectedCtcLpa) ?? (ctx.filters && ctx.filters.minSalaryLpa);
    const lpa = parseSalaryLpa(job.salaryText);
    if (want == null || lpa == null) return null;
    if (lpa >= want) return { frac: 1, why: `Pay from ${lpa} LPA` };
    return { frac: num(p.belowPct, 0) / 100, why: `Pay from ${lpa} LPA, below your ${want}` };
  },
};

// A profile skill is often written like a résumé line — "JavaScript (ES6+)",
// "REST / RESTful API Design", "React.js" — while jobs tag "JavaScript",
// "REST", "React". So each skill also matches the names it stands for:
//   - text in brackets is a name of its own ("MySQL (SQL)" → MySQL, SQL)
//   - "A / B" and "A, B" are both ("C/C++" → C++; one-letter names are dropped)
//   - X.js, Xjs and X are the same ("React.js" ↔ "ReactJS" ↔ "React")
// The skill as written matches anywhere; a derived name that is also an
// everyday English word (react, rest, express, next…) only counts in the
// title and tags, so "react quickly" in a description isn't a skill.
// Map of matchable variant → true when it may only match title + tags.
const COMMON_WORDS = new Set(['react', 'rest', 'express', 'next', 'go', 'spring', 'swift', 'flask', 'capacitor', 'agile', 'design', 'git', 'node', 'ember', 'meteor', 'backbone', 'mocha', 'jest', 'chai']);
const variantCache = new Map();
function skillVariants(skill) {
  const key = String(skill || '');
  if (variantCache.has(key)) return variantCache.get(key);
  const out = new Map();
  const add = (v, derived) => {
    const k = matchable(v);
    if (!k || k.replace(/[^a-z0-9]/g, '').length < 2 && !/[+#]/.test(k)) return;
    const strict = derived && COMMON_WORDS.has(k);
    if (!out.has(k) || (out.get(k) && !strict)) out.set(k, strict);
  };
  add(key, false);
  const parts = [key.replace(/\([^)]*\)/g, ' '), ...[...key.matchAll(/\(([^)]*)\)/g)].map(x => x[1])]
    .flatMap(part => part.split(/\s*[\/,]\s*/));
  for (const part of parts) {
    add(part, true);
    const k = matchable(part);
    const js = k.match(/^([a-z0-9]+)\.?js$/);
    if (js) { add(js[1], true); add(`${js[1]}.js`, true); add(`${js[1]}js`, true); }
    else if (/^[a-z][a-z0-9]+$/.test(k)) { add(`${k}.js`, true); add(`${k}js`, true); }
  }
  if (variantCache.size > 2000) variantCache.clear();
  variantCache.set(key, out);
  return out;
}

// What the title is compared with: the rule's own terms, plus (unless turned
// off) the platform's saved searches and "title must include" filter terms.
function titleTerms(ctx, p = {}) {
  const own = wordList(p.terms);
  const fromPlatform = p.useSearches === false ? [] : [
    ...(ctx.searches || []).filter(s => s && s.enabled !== false).map(s => s.keywords || s.label),
    ...((ctx.filters && ctx.filters.titleInclude) || []),
  ];
  return [...own, ...fromPlatform].filter(Boolean);
}

// Why a graded rule had nothing to judge — your settings, or the job.
const SKIP_WHY = {
  titleMatch: () => 'no title terms to compare with — add them to this rule, or save searches for the platform',
  skillsMatch: () => 'your profile has no skills',
  experienceFit: (job, ctx) => {
    const f = ctx.filters || {};
    const mine = (ctx.profile && ctx.profile.totalExperienceMonths) != null || (f.minExperienceYears != null && f.maxExperienceYears != null);
    return mine ? 'no experience range on this job' : 'your experience isn\'t set in your profile';
  },
  freshness: () => 'no posting date on this job',
  salaryFit: (job, ctx) => {
    const want = (ctx.profile && ctx.profile.expectedCtcLpa) ?? (ctx.filters && ctx.filters.minSalaryLpa);
    return want == null ? 'your expected pay isn\'t set in your profile' : 'pay not stated on this job';
  },
};

function num(v, d) { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) ? n : d; }
function postedAgeOf(job) { return parsePostedAgeDays(job.postedText); }

// ── condition fields: the value a condition sees, null/'' when missing ──────
const FIELD_VALUE = {
  title: (j) => matchable(j.title),
  company: (j) => matchable(j.company),
  location: (j) => matchable(j.location),
  tags: (j) => matchable((j.tags || []).join(' ')),
  description: (j) => matchable(j.description),
  anyText: (j) => matchable([j.title, j.company, (j.tags || []).join(' '), j.description].join(' ')),
  salaryLpa: (j) => parseSalaryLpa(j.salaryText),
  experienceMin: (j) => (j.experienceMin == null ? null : j.experienceMin),
  experienceMax: (j) => (j.experienceMax == null ? null : j.experienceMax),
  postedAgeDays: (j) => postedAgeOf(j),
  origin: (j) => j.origins || ['search'],
  likelyExternal: (j) => !!j.likelyExternal,
};
const FIELD_TYPE = {
  title: 'text', company: 'text', location: 'text', tags: 'text', description: 'text', anyText: 'text',
  salaryLpa: 'number', experienceMin: 'number', experienceMax: 'number', postedAgeDays: 'number',
  origin: 'origin', likelyExternal: 'bool',
};

function condHolds(c, job) {
  const get = FIELD_VALUE[c.field];
  if (!get) return false;
  const v = get(job), type = FIELD_TYPE[c.field];
  if (c.op === 'isMissing') return v == null || v === '';
  if (type === 'text') {
    const ws = wordList(c.value);
    if (!ws.length) return false;
    const any = ws.some(w => hasWord(v, w));
    if (c.op === 'containsAny') return any;
    if (c.op === 'containsNone') return !any;
    return false;
  }
  if (type === 'number') {
    const n = num(c.value, null);
    if (v == null || n == null) return false;
    if (c.op === 'gte') return v >= n;
    if (c.op === 'lte') return v <= n;
    return false;
  }
  if (type === 'origin') return c.op === 'is' && v.includes(c.value);
  if (type === 'bool') return c.op === 'isTrue' ? v === true : c.op === 'isFalse' ? v === false : false;
  return false;
}

/**
 * Score a job.
 * @returns {{ score, coverage, base, earned, possible, total, condPoints, cap,
 *             reasons: string[], hits: object[], blockAuto: boolean, blockedBy: string|null }}
 */
function scoreJob(job = {}, ctx = {}, policy = {}) {
  const rules = (policy.rules || []).filter(r => r && r.enabled !== false);
  const hits = [];
  let earned = 0, possible = 0, total = 0, condPoints = 0, cap = 100, blockedBy = null;

  for (const r of rules) {
    if (r.kind === 'scale') {
      const m = MEASURES[r.measure];
      const pts = Math.max(0, num(r.points, 0));
      total += pts;
      const res = m ? m(job, ctx, r.params || {}) : null;
      if (!res) {
        const skipWhy = SKIP_WHY[r.measure] ? SKIP_WHY[r.measure](job, ctx, r.params || {}) : 'nothing to judge';
        hits.push({ id: r.id, name: r.name, kind: 'scale', skipped: true, max: pts, points: 0, why: null, skipWhy });
        continue;
      }
      // Rounded per rule, as the old scorer did, so full-data scores match it exactly.
      const got = Math.round(pts * Math.max(0, Math.min(1, res.frac)));
      earned += got; possible += pts;
      hits.push({ id: r.id, name: r.name, kind: 'scale', skipped: false, max: pts, points: got, why: res.why });
    } else if (r.kind === 'condition') {
      const when = r.when || [];
      if (!when.length) continue;
      const fired = r.match === 'any' ? when.some(c => condHolds(c, job)) : when.every(c => condHolds(c, job));
      if (!fired) continue;
      const then = r.then || {};
      const pts = num(then.points, 0);
      condPoints += pts;
      if (then.capScore != null && then.capScore !== '') cap = Math.min(cap, num(then.capScore, 100));
      if (then.blockAuto && !blockedBy) blockedBy = r.name;
      hits.push({ id: r.id, name: r.name, kind: 'condition', points: pts, blockAuto: !!then.blockAuto, capScore: then.capScore ?? null, why: r.name });
    }
  }

  // Nothing could be judged: neutral, and coverage 0 keeps it from auto-approve.
  const base = possible ? (100 * earned) / possible : 50;
  const score = Math.max(0, Math.min(cap, Math.round(base + condPoints)));
  const coverage = total ? Math.round((100 * possible) / total) : 100;

  // Best-first, neutral (skipped) parts left out; condition reasons after.
  const reasons = [
    ...hits.filter(h => h.kind === 'scale' && !h.skipped && h.why).sort((a, b) => b.points - a.points).map(h => h.why),
    ...hits.filter(h => h.kind === 'condition').map(h => h.why),
  ];
  return { score, coverage, base, earned, possible, total, condPoints, cap, reasons, hits, blockAuto: !!blockedBy, blockedBy };
}

module.exports = { scoreJob, condHolds, titleTerms, skillVariants, MEASURES, FIELD_TYPE, FIELD_VALUE };

// The Rule engine's vocabulary: what each measure, field and operator is
// called, how a rule reads as a sentence, and the starter templates. Mirrors
// lib/jobScore on the server (engine.js, validate.js).
import type {
  ConditionRule, PlatformId, PlatformSends, RuleCondition, RuleField, RuleOp, ScaleRule, ScoringMeasure, ScoringRule,
} from '../../lib/api';

export const PLATFORM_LABEL: Record<PlatformId, string> = {
  naukri: 'Naukri', instahyre: 'Instahyre', hirist: 'Hirist', cutshort: 'Cutshort', wellfound: 'Wellfound',
};
export const PLATFORM_ORDER: PlatformId[] = ['naukri', 'instahyre', 'hirist', 'cutshort', 'wellfound'];

export const MEASURE_LABEL: Record<ScoringMeasure, string> = {
  titleMatch: 'Title matches your searches',
  skillsMatch: 'Your skills are mentioned',
  experienceFit: 'Experience fits',
  freshness: 'Posted recently',
  salaryFit: 'Pay at or above expected',
};
/** The platform data a graded rule needs; none = every platform has it. */
export const MEASURE_NEEDS: Partial<Record<ScoringMeasure, keyof PlatformSends>> = {
  experienceFit: 'experience', freshness: 'posted', salaryFit: 'salary',
};
export const SENDS_LABEL: Record<keyof PlatformSends, string> = {
  salary: 'salary', experience: 'experience range', posted: 'posting date', description: 'description',
};

type FieldType = 'text' | 'number' | 'origin' | 'bool';
export const FIELDS: Record<RuleField, { label: string; type: FieldType }> = {
  title: { label: 'Title', type: 'text' },
  company: { label: 'Company', type: 'text' },
  location: { label: 'Location', type: 'text' },
  tags: { label: 'Tags', type: 'text' },
  description: { label: 'Description', type: 'text' },
  anyText: { label: 'Any text', type: 'text' },
  salaryLpa: { label: 'Pay (LPA)', type: 'number' },
  experienceMin: { label: 'Min experience (yrs)', type: 'number' },
  experienceMax: { label: 'Max experience (yrs)', type: 'number' },
  postedAgeDays: { label: 'Days since posted', type: 'number' },
  origin: { label: 'Found via', type: 'origin' },
  likelyExternal: { label: 'Applies on company site', type: 'bool' },
};
export const OPS: Record<FieldType, Array<[RuleOp, string]>> = {
  text: [['containsAny', 'contains any of'], ['containsNone', 'contains none of'], ['isMissing', 'is missing']],
  number: [['gte', 'is at least'], ['lte', 'is at most'], ['isMissing', 'is missing']],
  origin: [['is', 'is']],
  bool: [['isTrue', 'is true'], ['isFalse', 'is false']],
};
export const ORIGINS: Array<['search' | 'recommended' | 'recruiter', string]> = [
  ['search', 'your search'], ['recommended', 'site recommendation'], ['recruiter', 'a recruiter reaching out'],
];

export const newRuleId = () => `r${Math.random().toString(36).slice(2, 8)}`;
const words = (v: string) => v.split(',').map(s => s.trim()).filter(Boolean);

export function scaleSentence(r: ScaleRule) {
  const p = r.params || {};
  switch (r.measure) {
    case 'titleMatch': {
      const own = (p.terms || '').split(',').map(s => s.trim()).filter(Boolean);
      const source = own.length
        ? `Compared with ${own.slice(0, 4).join(', ')}${own.length > 4 ? ` +${own.length - 4}` : ''}${p.useSearches === false ? '' : ' and your saved searches'}`
        : p.useSearches === false ? 'No title terms set — this rule is always skipped' : 'Compared with your saved searches and title filter';
      return `${source} · recommended jobs get at least ${p.recommendedFloorPct ?? 50}%, recruiter-picked ${p.recruiterPct ?? 100}%`;
    }
    case 'skillsMatch': return `Full points when ${p.fullAt ?? 5} of your skills appear in the title, tags or description`;
    case 'experienceFit': return `Full when your years are in their range · within ${p.nearYears ?? 1} yr gets ${p.nearPct ?? 50}%`;
    case 'freshness': return `${(p.bands || []).map(b => `≤${b.days}d ${b.pct}%`).join(' · ')} · older 0%`;
    case 'salaryFit': return `Full when pay is at or above your expected pay · below gets ${p.belowPct ?? 0}%`;
  }
}

export function condText(c: RuleCondition) {
  const f = FIELDS[c.field];
  if (!f) return '…';
  const op = (OPS[f.type].find(o => o[0] === c.op) || ['', c.op])[1];
  let v = '';
  if (f.type === 'text' && c.op !== 'isMissing') v = words(c.value).join(', ') || '…';
  if (f.type === 'number' && c.op !== 'isMissing') v = c.value === '' ? '…' : c.value;
  if (f.type === 'origin') v = (ORIGINS.find(o => o[0] === c.value) || ['', '…'])[1];
  return `${f.label.toLowerCase()} ${op}${v ? ` ${v}` : ''}`;
}

export function effectText(t: ConditionRule['then']) {
  const out: string[] = [];
  if (t.points) out.push(`${t.points > 0 ? '+' : '−'}${Math.abs(t.points)}`);
  if (t.blockAuto) out.push('never auto-approve');
  if (t.capScore != null) out.push(`cap at ${t.capScore}`);
  return out.join(' · ') || 'no effect yet';
}

export function sentence(r: ScoringRule) {
  if (r.kind === 'scale') return scaleSentence(r);
  const conds = r.when.map(condText).join(r.match === 'any' ? ' or ' : ' and ') || '…';
  return `If ${conds} → ${effectText(r.then)}`;
}

/** Platforms (of those given) that never send what this rule needs. */
export function gapsFor(r: ScoringRule, platforms: PlatformId[], sends: Partial<Record<PlatformId, PlatformSends>>) {
  if (r.kind !== 'scale') return [];
  const need = MEASURE_NEEDS[r.measure];
  if (!need) return [];
  return platforms.filter(p => sends[p] && !sends[p]![need]);
}

const cond = (name: string, match: 'all' | 'any', when: RuleCondition[], then: Partial<ConditionRule['then']>): ConditionRule => ({
  id: newRuleId(), kind: 'condition', name, enabled: true, match, when,
  then: { points: 0, blockAuto: false, capScore: null, ...then },
});
export const TEMPLATES: Array<{ label: string; make: () => ConditionRule }> = [
  { label: 'Skip role types', make: () => cond('Skip these roles', 'any', [{ field: 'title', op: 'containsAny', value: 'intern, trainee' }], { points: -40, blockAuto: true }) },
  { label: 'Boost companies', make: () => cond('Boost these companies', 'any', [{ field: 'company', op: 'containsAny', value: '' }], { points: 15 }) },
  { label: 'Avoid locations', make: () => cond('Avoid these cities', 'any', [{ field: 'location', op: 'containsAny', value: '' }], { points: -20 }) },
  { label: 'Pay too low', make: () => cond('Pay too low', 'all', [{ field: 'salaryLpa', op: 'lte', value: '10' }], { points: -20, blockAuto: true }) },
  { label: 'Must mention a skill', make: () => cond('Must mention Node.js', 'all', [{ field: 'anyText', op: 'containsNone', value: 'node.js, nodejs' }], { capScore: 49 }) },
  { label: 'Blank rule', make: () => cond('New rule', 'all', [{ field: 'title', op: 'containsAny', value: '' }], {}) },
];

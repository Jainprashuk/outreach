import { useState } from 'react';
import type { ConditionRule, PlatformId, PlatformSends, RuleCondition, RuleField, ScaleRule, ScoringPolicy, ScoringRule } from '../../lib/api';
import Switch from '../Switch';
import {
  FIELDS, OPS, ORIGINS, PLATFORM_LABEL, SENDS_LABEL, MEASURE_NEEDS, TEMPLATES, gapsFor, sentence,
} from './ruleText';

// The Rules tab of a policy: the auto-approve bar, the graded rules (scaled to
// 100 together) and the if–then rules (added after). Edits a draft; the page
// owns saving. `readOnly` for the built-in defaults.
export default function RuleBuilder({ policy, readOnly, sends, onChange }: {
  policy: ScoringPolicy; readOnly: boolean;
  sends: Partial<Record<PlatformId, PlatformSends>>;
  onChange: (next: ScoringPolicy) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const usedBy = policy.usedBy || [];
  const scales = policy.rules.filter((r): r is ScaleRule => r.kind === 'scale');
  const conds = policy.rules.filter((r): r is ConditionRule => r.kind === 'condition');

  const setRule = (id: string, next: ScoringRule) => onChange({ ...policy, rules: policy.rules.map(r => (r.id === id ? next : r)) });
  const removeRule = (id: string) => { onChange({ ...policy, rules: policy.rules.filter(r => r.id !== id) }); setOpen(null); };
  const addRule = (r: ConditionRule) => { onChange({ ...policy, rules: [...policy.rules, r] }); setOpen(r.id); setAdding(false); };
  const num = (v: string, lo: number, hi: number) => Math.max(lo, Math.min(hi, Number(v) || 0));

  const row = (r: ScoringRule) => {
    const gaps = gapsFor(r, usedBy, sends);
    const isOpen = open === r.id;
    const pts = r.kind === 'scale' ? r.points : r.then.points;
    return (
      <div key={r.id} className={`rx-rule${r.enabled ? '' : ' off'}${isOpen ? ' open' : ''}`}>
        <div className="rx-rule-row">
          <Switch checked={r.enabled} disabled={readOnly} label={`${r.name} on`} onChange={v => setRule(r.id, { ...r, enabled: v })} />
          <button type="button" className="rx-rule-txt" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.id)}>
            <div className="rx-rule-name">
              {r.name}
              {r.kind === 'condition' && r.then.blockAuto && <span className="rx-chip bad">blocks auto-approve</span>}
              {gaps.length > 0 && <span className="rx-chip warn">skipped on {gaps.map(p => PLATFORM_LABEL[p]).join(', ')}</span>}
            </div>
            <div className="rx-rule-sent">{sentence(r)}</div>
          </button>
          <span className={`rx-pts${r.kind === 'condition' ? (pts < 0 ? ' neg' : pts > 0 ? ' pos' : '') : ''}`}>
            {r.kind === 'condition' && pts > 0 ? '+' : r.kind === 'condition' && pts < 0 ? '−' : ''}{Math.abs(pts)}
          </span>
        </div>
        {isOpen && (r.kind === 'scale' ? scaleEditor(r) : condEditor(r))}
      </div>
    );
  };

  const scaleEditor = (r: ScaleRule) => {
    const p = r.params || {};
    const setP = (k: keyof ScaleRule['params'], v: unknown) => setRule(r.id, { ...r, params: { ...p, [k]: v } });
    const numIn = (k: 'recommendedFloorPct' | 'recruiterPct' | 'fullAt' | 'nearYears' | 'nearPct' | 'belowPct', label: string, lo: number, hi: number) => (
      <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>{label}
        <input type="number" min={lo} max={hi} value={p[k] ?? ''} disabled={readOnly} onChange={e => setP(k, num(e.target.value, lo, hi))} />
      </label>
    );
    const need = MEASURE_NEEDS[r.measure];
    const missingOn = need ? (Object.keys(sends) as PlatformId[]).filter(k => sends[k] && !sends[k]![need]) : [];
    const bands = p.bands || [];
    return (
      <div className="rx-editor">
        {!readOnly && (
          <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 380 }}>Rule name
            <input type="text" value={r.name} onChange={e => setRule(r.id, { ...r, name: e.target.value })} />
          </label>
        )}
        <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>Points (share of the 100)
          <span className="rx-range">
            <input type="range" min={0} max={60} value={r.points} disabled={readOnly} onChange={e => setRule(r.id, { ...r, points: Number(e.target.value) })} />
            <span className="rx-pts" style={{ textAlign: 'left' }}>{r.points}</span>
          </span>
        </label>
        {r.measure === 'titleMatch' && (
          <>
            <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>Title terms
              <textarea rows={2} value={p.terms || ''} disabled={readOnly} placeholder="frontend, front-end, backend, full stack, react, node, software engineer"
                onChange={e => setP('terms', e.target.value)} style={{ width: '100%', resize: 'vertical' }} />
              <span className="rx-hint" style={{ fontWeight: 400 }}>
                Comma-separated. A job scores by the share of a term's words found in its title — "full stack engineer" fully matches
                "Full Stack Engineer", half-matches "Full Stack Developer". Needed on Wellfound and Cutshort, which have no saved searches. Up to 30.
              </span>
            </label>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
              <input type="checkbox" checked={p.useSearches !== false} disabled={readOnly} onChange={e => setP('useSearches', e.target.checked)} />
              Also compare with the platform's saved searches and "title must include" filter
            </label>
            <div className="rx-row">{numIn('recommendedFloorPct', 'Recommended job, at least %', 0, 100)}{numIn('recruiterPct', 'Recruiter picked you, %', 0, 100)}</div>
          </>
        )}
        {r.measure === 'skillsMatch' && <div className="rx-row">{numIn('fullAt', 'Skills needed for full points', 1, 20)}</div>}
        {r.measure === 'experienceFit' && <div className="rx-row">{numIn('nearYears', 'Counts as close within (yrs)', 0, 5)}{numIn('nearPct', 'Close gets %', 0, 100)}</div>}
        {r.measure === 'salaryFit' && <div className="rx-row">{numIn('belowPct', 'Below expected gets %', 0, 100)}</div>}
        {r.measure === 'freshness' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span className="form-label">Age bands</span>
            {bands.map((b, i) => (
              <div key={i} className="rx-band">
                Posted within
                <input type="number" min={0} aria-label="Days" value={b.days} disabled={readOnly}
                  onChange={e => setP('bands', bands.map((x, j) => (j === i ? { ...x, days: num(e.target.value, 0, 365) } : x)))} />
                days →
                <input type="number" min={0} max={100} aria-label="Percent" value={b.pct} disabled={readOnly}
                  onChange={e => setP('bands', bands.map((x, j) => (j === i ? { ...x, pct: num(e.target.value, 0, 100) } : x)))} />
                %
                {!readOnly && <button type="button" className="btn btn-xs" aria-label="Remove band" onClick={() => setP('bands', bands.filter((_, j) => j !== i))}><i className="ti ti-x" /></button>}
              </div>
            ))}
            {!readOnly && bands.length < 8 && <div><button type="button" className="btn btn-xs" onClick={() => setP('bands', [...bands, { days: 30, pct: 10 }])}>Add band</button> <span className="rx-hint">Older than every band scores 0%.</span></div>}
          </div>
        )}
        {missingOn.length > 0 && (
          <div className="rx-hint">
            {missingOn.map(k => PLATFORM_LABEL[k]).join(' and ')} {missingOn.length > 1 ? "don't" : "doesn't"} send the {SENDS_LABEL[need!]}. On {missingOn.length > 1 ? 'those platforms' : 'that platform'} this rule is skipped, the others are scaled up to 100, and coverage drops.
          </div>
        )}
      </div>
    );
  };

  const condEditor = (r: ConditionRule) => {
    const setCond = (i: number, c: RuleCondition) => setRule(r.id, { ...r, when: r.when.map((x, j) => (j === i ? c : x)) });
    return (
      <div className="rx-editor">
        <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 380 }}>Rule name
          <input type="text" value={r.name} disabled={readOnly} onChange={e => setRule(r.id, { ...r, name: e.target.value })} />
        </label>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span className="form-label">When
            <select value={r.match} disabled={readOnly} style={{ marginLeft: 8, width: 'auto' }}
              onChange={e => setRule(r.id, { ...r, match: e.target.value as 'all' | 'any' })}>
              <option value="all">all of these are true</option>
              <option value="any">any of these is true</option>
            </select>
          </span>
          {r.when.map((c, i) => {
            const f = FIELDS[c.field];
            return (
              <div key={i} className="rx-cond">
                <select aria-label="Field" value={c.field} disabled={readOnly} onChange={e => {
                  const field = e.target.value as RuleField; const t = FIELDS[field].type;
                  setCond(i, { field, op: OPS[t][0][0], value: t === 'origin' ? 'recommended' : '' });
                }}>
                  {(Object.keys(FIELDS) as RuleField[]).map(k => <option key={k} value={k}>{FIELDS[k].label}</option>)}
                </select>
                <select aria-label="Operator" value={c.op} disabled={readOnly} onChange={e => setCond(i, { ...c, op: e.target.value as RuleCondition['op'] })}>
                  {OPS[f.type].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
                {c.op === 'isMissing' || f.type === 'bool' ? <span /> : f.type === 'origin' ? (
                  <select aria-label="Value" value={c.value} disabled={readOnly} onChange={e => setCond(i, { ...c, value: e.target.value })}>
                    {ORIGINS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                ) : (
                  <input aria-label="Value" type={f.type === 'number' ? 'number' : 'text'} value={c.value} disabled={readOnly}
                    placeholder={f.type === 'number' ? 'number' : 'words, comma separated'} onChange={e => setCond(i, { ...c, value: e.target.value })} />
                )}
                {!readOnly ? (
                  <button type="button" className="btn btn-xs" aria-label="Remove condition" disabled={r.when.length < 2}
                    onClick={() => setRule(r.id, { ...r, when: r.when.filter((_, j) => j !== i) })}><i className="ti ti-x" /></button>
                ) : <span />}
              </div>
            );
          })}
          {!readOnly && r.when.length < 8 && <div><button type="button" className="btn btn-xs" onClick={() => setRule(r.id, { ...r, when: [...r.when, { field: 'title', op: 'containsAny', value: '' }] })}>Add condition</button></div>}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span className="form-label">Then</span>
          <div className="rx-row">
            <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>Points (−100 to +100)
              <input type="number" min={-100} max={100} value={r.then.points} disabled={readOnly}
                onChange={e => setRule(r.id, { ...r, then: { ...r.then, points: num(e.target.value, -100, 100) } })} />
            </label>
            <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>Cap score at
              <input type="number" min={0} max={100} placeholder="none" value={r.then.capScore ?? ''} disabled={readOnly}
                onChange={e => setRule(r.id, { ...r, then: { ...r.then, capScore: e.target.value === '' ? null : num(e.target.value, 0, 100) } })} />
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, paddingBottom: 6 }}>
              <input type="checkbox" checked={r.then.blockAuto} disabled={readOnly}
                onChange={e => setRule(r.id, { ...r, then: { ...r.then, blockAuto: e.target.checked } })} />
              Never auto-approve (keep it in the inbox)
            </label>
          </div>
        </div>
        {!readOnly && <div><button type="button" className="btn btn-sm btn-danger" onClick={() => removeRule(r.id)}>Delete rule</button></div>}
      </div>
    );
  };

  return (
    <div className="rx-page" style={{ gap: 18 }}>
      <div className="rx-gate">
        <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>Auto-approve at score ≥
          <input type="number" min={50} max={100} value={policy.autoApproveMinScore} disabled={readOnly}
            onChange={e => onChange({ ...policy, autoApproveMinScore: num(e.target.value, 0, 100) })} />
        </label>
        <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>and coverage ≥ (%)
          <input type="number" min={0} max={100} value={policy.minCoverage} disabled={readOnly}
            onChange={e => onChange({ ...policy, minCoverage: num(e.target.value, 0, 100) })} />
        </label>
        <div className="rx-hint" style={{ flex: 1, minWidth: 220 }}>
          Score 50–100. Coverage is how much of the scoring a job could be judged on: it stops auto-approve when a
          platform sent too little to go on. Auto-approve itself is switched on per platform, under Apply.
        </div>
      </div>

      <div className="rx-group">
        <div className="rx-group-h">
          <h3>Graded fit <span style={{ color: 'var(--text3)', fontWeight: 400 }}>· points scaled to 100</span></h3>
          <span className="rx-hint">{scales.filter(r => r.enabled).reduce((a, r) => a + r.points, 0)} points on</span>
        </div>
        <div className="rx-rules">{scales.map(row)}</div>
      </div>

      <div className="rx-group">
        <div className="rx-group-h">
          <h3>If–then rules <span style={{ color: 'var(--text3)', fontWeight: 400 }}>· added after scaling</span></h3>
          {!readOnly && policy.rules.length < 40 && <button type="button" className="btn btn-sm" onClick={() => setAdding(a => !a)}>{adding ? 'Close' : 'Add rule'}</button>}
        </div>
        {adding && (
          <div className="rx-menu" role="group" aria-label="Start from">
            {TEMPLATES.map(t => <button key={t.label} type="button" className="btn btn-sm" onClick={() => addRule(t.make())}>{t.label}</button>)}
          </div>
        )}
        <div className="rx-rules">
          {conds.length ? conds.map(row) : <div className="rx-hint" style={{ padding: 12 }}>No if–then rules. Add one to boost, penalise or hold back jobs.</div>}
        </div>
      </div>
      <div className="rx-hint">Not sure what a rule will do? Try it on a real job in the Simulate tab — unsaved changes are simulated too.</div>
    </div>
  );
}

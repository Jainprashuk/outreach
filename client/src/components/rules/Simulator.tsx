import { useEffect, useRef, useState } from 'react';
import {
  type PlatformId, type ScoringPolicy, type SimOverrides, type SimulateResult, type MissingWhy,
  scoringJobsApi, simulateScoringApi,
} from '../../lib/api';
import { PLATFORM_LABEL, PLATFORM_ORDER } from './ruleText';

// Simulate tab: pick one of your jobs and see exactly what this policy — the
// draft on screen, saved or not — would do with it. What-if changes the job's
// values for the simulation only. Nothing is written.
export default function Simulator({ policy, defaultPlatform }: { policy: ScoringPolicy; defaultPlatform: PlatformId }) {
  const [platform, setPlatform] = useState<PlatformId>(defaultPlatform);
  const [q, setQ] = useState('');
  const [jobs, setJobs] = useState<Array<{ id: string; title: string; company: string }>>([]);
  const [jobId, setJobId] = useState('');
  const [whatIf, setWhatIf] = useState(false);
  const [over, setOver] = useState<SimOverrides>({});
  const [res, setRes] = useState<SimulateResult | null>(null);
  const [err, setErr] = useState('');
  const [loadingJobs, setLoadingJobs] = useState(true);

  // The job dropdown: your latest 50 on this platform, narrowed by the search.
  useEffect(() => {
    let live = true;
    setLoadingJobs(true);
    const t = setTimeout(() => {
      scoringJobsApi(platform, q).then(r => {
        if (!live) return;
        setJobs(r.jobs);
        setJobId(id => (r.jobs.some(j => j.id === id) ? id : r.jobs[0]?.id || ''));
      }).catch(e => live && setErr(e.message)).finally(() => live && setLoadingJobs(false));
    }, q ? 300 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [platform, q]);

  // Re-simulate when the job, the what-if values or the draft policy change.
  const seq = useRef(0);
  useEffect(() => {
    if (!jobId) { setRes(null); return; }
    const mine = ++seq.current;
    const t = setTimeout(() => {
      const body = policy.builtin
        ? { platform, jobId, policyId: 'default', overrides: whatIf ? over : undefined }
        : { platform, jobId, policy: { ...policy, usedBy: undefined }, overrides: whatIf ? over : undefined };
      simulateScoringApi(body).then(r => { if (mine === seq.current) { setRes(r); setErr(''); } })
        .catch(e => { if (mine === seq.current) setErr(e.message); });
    }, 250);
    return () => clearTimeout(t);
  }, [jobId, platform, policy, whatIf, over]);

  const pickPlatform = (p: PlatformId) => { setPlatform(p); setQ(''); setOver({}); setRes(null); };
  const pickJob = (id: string) => { setJobId(id); setOver({}); };

  return (
    <div className="rx-sim">
      <div className="rx-card">
        <div className="rx-sim-pick">
          <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>Platform
            <select value={platform} onChange={e => pickPlatform(e.target.value as PlatformId)}>
              {PLATFORM_ORDER.map(p => <option key={p} value={p}>{PLATFORM_LABEL[p]}</option>)}
            </select>
          </label>
          <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 2, minWidth: 240 }}>Job
            <select value={jobId} onChange={e => pickJob(e.target.value)} disabled={!jobs.length}>
              {!jobs.length && <option value="">{loadingJobs ? 'Loading…' : q ? 'No jobs match' : `No ${PLATFORM_LABEL[platform]} jobs yet`}</option>}
              {jobs.map(j => <option key={j.id} value={j.id}>{j.title}{j.company ? ` · ${j.company}` : ''}</option>)}
            </select>
          </label>
          <label className="form-label" style={{ display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minWidth: 160 }}>Find a job
            <input type="text" value={q} placeholder="Title or company" onChange={e => setQ(e.target.value)} />
          </label>
        </div>
        <div className="rx-hint" style={{ marginTop: 6 }}>Your latest 50 {PLATFORM_LABEL[platform]} jobs; search to find older ones. Nothing here is saved or applied.</div>
      </div>

      {err && <div className="info-box" style={{ background: 'var(--red-bg)', color: 'var(--red)' }}><i className="ti ti-alert-triangle" /> {err}</div>}

      {res && (
        <div className="rx-sim-cols">
          <div className="rx-card" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <Verdict res={res} policy={policy} />
            <Checks res={res} />
            <Calc res={res} />
          </div>
          <div className="rx-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 13.5 }}>Job data as the scorer sees it</strong>
              <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                {whatIf && Object.keys(over).length > 0 && <button type="button" className="btn btn-xs" onClick={() => setOver({})}>Reset values</button>}
                <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
                  <input type="checkbox" checked={whatIf} onChange={e => { setWhatIf(e.target.checked); if (!e.target.checked) setOver({}); }} /> What-if
                </label>
              </span>
            </div>
            {whatIf && <div className="rx-hint">Change values to test your rules. The real job is never changed; fields {res.platform.label} never sends stay locked.</div>}
            <JobData res={res} whatIf={whatIf} over={over} setOver={setOver} />
          </div>
        </div>
      )}
    </div>
  );
}

const DECISION: Record<SimulateResult['decision'], [string, string]> = {
  auto: ['good', 'Would be auto-approved'],
  inbox: ['', 'Would go to your inbox'],
  lowCoverage: ['warn', 'Would go to your inbox'],
  held: ['bad', 'Held in your inbox'],
  duplicate: ['warn', 'Would go to your inbox'],
  switchOff: ['', 'Would pass — but auto-approve is off'],
};

function Verdict({ res, policy }: { res: SimulateResult; policy: ScoringPolicy }) {
  const { result: r, checks: c, platform, stored } = res;
  const [tone, title] = DECISION[res.decision];
  const why = {
    auto: `Goes to Waiting and is applied to at the next scheduled apply run.`,
    inbox: `Score ${r.score} is under this policy's ${c.score.min} for auto-approve. You decide.`,
    lowCoverage: `Coverage ${r.coverage}% is under ${c.coverage.min}%: the score rests on too little information to apply without you.`,
    held: `"${r.blockedBy}" says never auto-approve.`,
    duplicate: `You already applied to or approved this role on another platform.`,
    switchOff: c.platformSwitch.paused ? `${platform.label} is paused.` : `Auto-approve is switched off for ${platform.label} (Job Platforms → Configuration → Apply).`,
  }[res.decision];
  return (
    <div className={`rx-verdict ${tone}`}>
      <div className="rx-verdict-h">
        <span className="rx-big">{r.score}</span>
        <div><div className="rx-verdict-t">{title}</div><div className="rx-verdict-s">{why}</div></div>
      </div>
      <div className="rx-hint">
        Stored today: <strong>{stored.score ?? '—'}</strong>
        {stored.scoredBy ? ` by ${stored.scoredBy.name}${stored.scoredBy.version ? ` v${stored.scoredBy.version}` : ''}` : ' (scored before policies)'}
        {policy.builtin ? '' : ' · simulating your unsaved edits too'}
        {res.job.overridden ? ' · what-if values in use' : ''}
      </div>
    </div>
  );
}

function Checks({ res }: { res: SimulateResult }) {
  const c = res.checks;
  const li = (ok: boolean, text: string) => <li className={ok ? 'ok' : 'no'}><i className={`ti ${ok ? 'ti-check' : 'ti-x'}`} />{text}</li>;
  return (
    <div>
      <strong style={{ fontSize: 13.5 }}>Auto-approve checks</strong>
      <ul className="rx-checks" style={{ marginTop: 6 }}>
        {li(c.score.ok, `Score ${c.score.value} ≥ ${c.score.min}`)}
        {li(c.coverage.ok, `Coverage ${c.coverage.value}% ≥ ${c.coverage.min}%`)}
        {li(c.rule.ok, c.rule.ok ? 'No rule holds it back' : `Held by "${c.rule.blockedBy}"`)}
        {li(c.duplicate.ok, c.duplicate.ok ? 'Not a role you already applied to or approved elsewhere' : 'Already applied to or approved on another platform')}
        {li(c.platformSwitch.ok, c.platformSwitch.paused ? `${res.platform.label} is paused` : c.platformSwitch.enabled ? `Auto-approve is on for ${res.platform.label}` : `Auto-approve is off for ${res.platform.label}`)}
      </ul>
    </div>
  );
}

function Calc({ res }: { res: SimulateResult }) {
  const r = res.result;
  const scale = r.hits.filter(h => h.kind === 'scale');
  const cond = r.hits.filter(h => h.kind === 'condition');
  const sign = (n: number) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n);
  return (
    <div>
      <strong style={{ fontSize: 13.5 }}>How the score was worked out</strong>
      <div className="rx-scroll" style={{ marginTop: 6, border: '0.5px solid var(--border-md)', borderRadius: 'var(--radius)' }}>
        <table className="rx-table rx-calc">
          <thead><tr><th>Rule</th><th>What it saw</th><th className="r">Points</th></tr></thead>
          <tbody>
            {scale.map(h => (
              <tr key={h.id} className={h.skipped ? 'skip' : ''}>
                <td>{h.name}</td>
                <td>{h.skipped ? (h.skipReason === 'notSent' ? `Skipped: ${res.platform.label} doesn't send this` : `Skipped: ${h.skipWhy || 'nothing to judge'}`) : h.why}</td>
                <td className="r">{h.skipped ? '—' : `${h.points} / ${h.max}`}</td>
              </tr>
            ))}
            <tr className="sum"><td colSpan={2}>Graded fit, scaled to 100 ({r.earned} of {r.possible} available points)</td><td className="r">{Math.round(r.base)}</td></tr>
            {cond.map(h => <tr key={h.id}><td>{h.name}</td><td>{[h.blockAuto ? 'never auto-approve' : '', h.capScore != null ? `capped at ${h.capScore}` : ''].filter(Boolean).join(' · ') || 'matched'}</td><td className="r">{sign(h.points)}</td></tr>)}
            {!cond.length && <tr><td colSpan={3} style={{ color: 'var(--text3)' }}>No if–then rule matched this job.</td></tr>}
            <tr className="sum">
              <td colSpan={2}>Score{r.cap < 100 ? ` (capped at ${r.cap})` : ''} · coverage {r.coverage}%</td>
              <td className="r">{Math.round(r.base)}{r.condPoints ? ` ${r.condPoints > 0 ? '+' : '−'} ${Math.abs(r.condPoints)}` : ''} = {r.score}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function JobData({ res, whatIf, over, setOver }: {
  res: SimulateResult; whatIf: boolean; over: SimOverrides; setOver: (o: SimOverrides) => void;
}) {
  const d = res.job.data, sends = res.platform.sends, label = res.platform.label;
  const set = (k: keyof SimOverrides, v: unknown) => setOver({ ...over, [k]: v });
  const nOrNull = (v: string) => (v === '' ? null : Number(v));
  const missing = (m?: MissingWhy) => (m === 'notSent'
    ? <span className="rx-chip warn">{label} doesn't send this</span>
    : <span className="rx-chip">{m === 'notStated' ? 'not stated on this job' : '—'}</span>);
  const shown = (v: string | null | undefined, m?: MissingWhy) => (m ? missing(m) : <span>{v}</span>);
  const origin = d.origins.value.includes('recruiter') ? 'recruiter' : d.origins.value.includes('recommended') ? 'recommended' : 'search';
  const text = (k: 'title' | 'company' | 'location' | 'tags' | 'description', cur: string) => (
    <input type="text" value={(over[k] as string | undefined) ?? cur} onChange={e => set(k, e.target.value)} aria-label={k} />
  );
  const numIn = (k: 'salaryLpa' | 'experienceMin' | 'experienceMax' | 'postedAgeDays', cur: string) => (
    <input type="number" value={over[k] === undefined ? '' : over[k] ?? ''} placeholder={cur || 'blank'} aria-label={k}
      onChange={e => set(k, nOrNull(e.target.value))} />
  );
  const rows: Array<[string, React.ReactNode]> = [
    ['Title', whatIf ? text('title', d.title.value) : d.title.value],
    ['Company', whatIf ? text('company', d.company.value || '') : shown(d.company.value, d.company.missing)],
    ['Location', whatIf ? text('location', d.location.value || '') : shown(d.location.value, d.location.missing)],
    ['Tags / skills listed', whatIf ? text('tags', d.tags.value.join(', ')) : shown(d.tags.value.join(', '), d.tags.missing)],
    ['Description', whatIf && sends.description ? text('description', d.description.value || '')
      : d.description.missing ? missing(d.description.missing) : <span style={{ display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{d.description.value}</span>],
    ['Pay', whatIf && sends.salary ? numIn('salaryLpa', d.salaryText.value || '') : shown(d.salaryText.value, d.salaryText.missing)],
    ['Experience (yrs)', whatIf && sends.experience
      ? <span style={{ display: 'flex', gap: 6 }}>{numIn('experienceMin', String(d.experience.value?.min ?? ''))}{numIn('experienceMax', String(d.experience.value?.max ?? ''))}</span>
      : shown(d.experience.value ? `${d.experience.value.min ?? 0}–${d.experience.value.max ?? '+'}` : null, d.experience.missing)],
    ['Posted', whatIf && sends.posted ? numIn('postedAgeDays', d.postedText.value || '') : shown(d.postedText.value, d.postedText.missing)],
    ['Found via', whatIf
      ? <select value={over.origin ?? origin} onChange={e => set('origin', e.target.value)} aria-label="Found via">
          <option value="search">your search</option><option value="recommended">site recommendation</option><option value="recruiter">a recruiter reaching out</option>
        </select>
      : origin === 'recruiter' ? 'a recruiter reached out' : origin === 'recommended' ? 'site recommendation' : 'your search'],
    ['Applies on company site', whatIf
      ? <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={over.likelyExternal ?? d.likelyExternal.value} onChange={e => set('likelyExternal', e.target.checked)} /> yes</label>
      : d.likelyExternal.value ? 'yes (employer usually sends you off-site)' : 'no'],
  ];
  return (
    <div className="rx-kvs">
      {rows.map(([k, v]) => <div key={k} className="rx-kv"><span className="k">{k}</span><span className="v">{v}</span></div>)}
    </div>
  );
}

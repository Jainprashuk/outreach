import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import Layout from '../components/Layout';
import { CardSkeleton } from '../components/Skeleton';
import { useToast } from '../context/ToastContext';
import {
  type PlatformId, type PlatformSends, type ScoringPolicy,
  createScoringPolicyApi, deleteScoringPolicyApi, scoringPolicyApi, updateScoringPolicyApi,
} from '../lib/api';
import RuleBuilder from '../components/rules/RuleBuilder';
import Simulator from '../components/rules/Simulator';
import { PLATFORM_LABEL } from '../components/rules/ruleText';
import '../styles/rules.css';

// One scoring policy: Rules (edit) and Simulate (try it on a real job).
// Edits are a draft until Save; Simulate always runs the draft.
export default function RulePolicy() {
  const { id = 'default' } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'simulate' ? 'simulate' : 'rules';
  const setTab = (t: 'rules' | 'simulate') => setParams(p => { const n = new URLSearchParams(p); n.set('tab', t); return n; }, { replace: true });
  const toast = useToast();
  const navigate = useNavigate();
  const [saved, setSaved] = useState<ScoringPolicy | null>(null);
  const [draft, setDraft] = useState<ScoringPolicy | null>(null);
  const [sends, setSends] = useState<Partial<Record<PlatformId, PlatformSends>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setSaved(null); setDraft(null); setError('');
    scoringPolicyApi(id).then(r => { setSaved(r.policy); setDraft(r.policy); setSends(r.sends); }).catch(e => setError(e.message));
  }, [id]);

  const dirty = useMemo(() => !!saved && !!draft && JSON.stringify(strip(saved)) !== JSON.stringify(strip(draft)), [saved, draft]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const r = await updateScoringPolicyApi(draft.id, strip(draft));
      setSaved(r.policy); setDraft(r.policy);
      const used = r.policy.usedBy || [];
      toast(used.length ? `Saved as version ${r.policy.version}. New ${used.map(u => PLATFORM_LABEL[u]).join(', ')} jobs use it from the next harvest.` : `Saved as version ${r.policy.version}.`, 'success');
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const duplicate = async () => {
    setBusy(true);
    try {
      const r = await createScoringPolicyApi({ from: id });
      toast(`Created "${r.policy.name}".`, 'success');
      navigate(`/rules/${r.policy.id}`);
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!saved || !confirm(`Delete the policy "${saved.name}"? This can't be undone.`)) return;
    setBusy(true);
    try { await deleteScoringPolicyApi(saved.id); toast(`Deleted "${saved.name}".`, 'success'); navigate('/rules'); }
    catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  const readOnly = !!saved?.builtin;
  const used = saved?.usedBy || [];
  return (
    <Layout title={saved ? saved.name : 'Scoring policy'} subtitle={<Link to="/rules" style={{ color: 'var(--text2)' }}>← Rule engine</Link>}
      actions={draft && (
        <div className="rx-actions">
          <button className="btn btn-sm" onClick={duplicate} disabled={busy}><i className="ti ti-copy" /> Duplicate</button>
          {!readOnly && <button className="btn btn-sm btn-danger" onClick={remove} disabled={busy || used.length > 0}
            title={used.length ? `Used by ${used.map(u => PLATFORM_LABEL[u]).join(', ')} — move them to another policy first` : undefined}>Delete</button>}
          {!readOnly && <button className="btn btn-sm btn-primary" onClick={save} disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save'}</button>}
        </div>
      )}>
      <div className="rx-page">
        {error && <div className="info-box" style={{ background: 'var(--red-bg)', color: 'var(--red)' }}><i className="ti ti-alert-triangle" /> {error}</div>}
        {!draft ? (!error && <CardSkeleton />) : (
          <>
            <div className="rx-head">
              <div className="rx-head-main">
                {readOnly
                  ? <div className="rx-hint">
                      Built-in default for {(saved?.defaultFor || []).map(u => PLATFORM_LABEL[u]).join(' and ') || 'a platform'} — read-only. Duplicate it to make changes;
                      improvements to it reach every platform still on its default.
                    </div>
                  : (
                    <div className="rx-fields">
                      <label className="form-label">Name
                        <input type="text" className="rx-title-in" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
                      </label>
                      <label className="form-label">Description
                        <input type="text" placeholder="What this policy is for (optional)" value={draft.description}
                          onChange={e => setDraft({ ...draft, description: e.target.value })} />
                      </label>
                    </div>
                  )}
                <div className="rx-chips">
                  {saved?.version && !readOnly && <span className="rx-chip">Version {saved.version}{dirty ? ' · unsaved changes' : ''}</span>}
                  {used.length
                    ? used.map(u => <span key={u} className="rx-chip">{PLATFORM_LABEL[u]}</span>)
                    : <span className="rx-hint">Not used by any platform — assign it on the Rule engine page.</span>}
                </div>
              </div>
            </div>

            {!readOnly && used.length > 0 && dirty && (
              <div className="info-box" style={{ background: 'var(--amber-bg)' }}>
                <i className="ti ti-alert-triangle" style={{ color: 'var(--amber)' }} />
                <span><strong>Used by {used.map(u => PLATFORM_LABEL[u]).join(', ')}.</strong> Saving changes how new jobs on {used.length > 1 ? 'all of them' : 'it'} are scored. Jobs already in your lists keep their score.</span>
              </div>
            )}

            <div className="nav-tabs" role="tablist" style={{ display: 'flex' }}>
              <button type="button" role="tab" aria-selected={tab === 'rules'} className={`nav-tab${tab === 'rules' ? ' active' : ''}`} onClick={() => setTab('rules')}>
                <i className="ti ti-list-check" style={{ marginRight: 5 }} />Rules
              </button>
              <button type="button" role="tab" aria-selected={tab === 'simulate'} className={`nav-tab${tab === 'simulate' ? ' active' : ''}`} onClick={() => setTab('simulate')}>
                <i className="ti ti-flask" style={{ marginRight: 5 }} />Simulate
              </button>
            </div>

            {tab === 'rules'
              ? <RuleBuilder policy={draft} readOnly={readOnly} sends={sends} onChange={setDraft} />
              : <Simulator policy={draft} defaultPlatform={used[0] || 'naukri'} />}
          </>
        )}
      </div>
    </Layout>
  );
}

// The fields a save sends (and the dirty check compares).
function strip(p: ScoringPolicy) {
  return { name: p.name, description: p.description, autoApproveMinScore: p.autoApproveMinScore, minCoverage: p.minCoverage, rules: p.rules };
}

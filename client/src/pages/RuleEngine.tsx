import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Layout from '../components/Layout';
import { CardSkeleton } from '../components/Skeleton';
import { useToast } from '../context/ToastContext';
import {
  type PlatformId, type ScoringPlatform, type ScoringPolicy,
  assignScoringPolicyApi, createScoringPolicyApi, scoringPoliciesApi,
} from '../lib/api';
import { PLATFORM_LABEL } from '../components/rules/ruleText';
import '../styles/rules.css';

// Columns of the Platforms table. Title, company and skills/tags come from
// every platform; the rest depend on the site (lib/platforms.js `sends`).
const DATA_POINTS: Array<[true | 'description' | 'salary' | 'experience' | 'posted', string]> = [
  [true, 'Title'], [true, 'Company'], [true, 'Skills / tags'],
  ['description', 'Description'], ['salary', 'Salary'], ['experience', 'Experience'], ['posted', 'Posted date'],
];

// The Rule engine: scoring policies, and which platform uses which. A policy
// is a set of scoring rules plus the bar for auto-approve; open one to edit
// or simulate it (pages/RulePolicy.tsx).
export default function RuleEngine() {
  const toast = useToast();
  const navigate = useNavigate();
  const [policies, setPolicies] = useState<ScoringPolicy[] | null>(null);
  const [assign, setAssign] = useState<Record<PlatformId, string> | null>(null);
  const [platforms, setPlatforms] = useState<ScoringPlatform[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = () => scoringPoliciesApi()
    .then(r => { setPolicies(r.policies); setAssign(r.assignments); setPlatforms(r.platforms); })
    .catch(e => setError(e.message));
  useEffect(() => { load(); }, []);

  const create = async () => {
    setBusy(true);
    try {
      const r = await createScoringPolicyApi({});
      navigate(`/rules/${r.policy.id}`);
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  const reassign = async (platform: PlatformId, policyId: string) => {
    const prev = assign;
    setAssign(a => (a ? { ...a, [platform]: policyId } : a));
    try {
      await assignScoringPolicyApi(platform, policyId);
      const name = policies?.find(p => p.id === policyId)?.name || 'Default';
      toast(`${PLATFORM_LABEL[platform]} now scores new jobs with ${name}.`, 'success');
      load();
    } catch (e: any) { setAssign(prev); toast(e.message, 'error'); }
  };

  return (
    <Layout title="Rule engine" subtitle="Scoring policies decide each job's fit score and whether it can be auto-approved"
      actions={<button className="btn btn-primary btn-sm" onClick={create} disabled={busy}><i className="ti ti-plus" /> New policy</button>}>
      <div className="rx-page">
        {error && <div className="info-box" style={{ background: 'var(--red-bg)', color: 'var(--red)' }}><i className="ti ti-alert-triangle" /> {error}</div>}
        {!policies ? <CardSkeleton /> : (
          <>
            <div className="rx-grid">
              {policies.map(p => {
                const on = p.rules.filter(r => r.enabled).length;
                return (
                  <button key={p.id} type="button" className="rx-pol" onClick={() => navigate(`/rules/${p.id}`)}>
                    <span className="rx-pol-n">{p.name}</span>
                    <span className="rx-pol-kind">
                      {p.builtin
                        ? <span className="rx-chip">Built-in{p.defaultFor?.length ? ` · default for ${p.defaultFor.map(u => PLATFORM_LABEL[u]).join(' + ')}` : ''}</span>
                        : <span className="rx-chip">Your policy</span>}
                    </span>
                    {p.description && <span className="rx-pol-d">{p.description}</span>}
                    <span className="rx-pol-foot">
                      <span className="rx-pol-m">{on} rules on · auto-approve at ≥ {p.autoApproveMinScore} · coverage ≥ {p.minCoverage}%</span>
                      <span className="rx-chips">
                        <span className="rx-hint">Used by</span>
                        {(p.usedBy || []).length
                          ? p.usedBy!.map(u => <span key={u} className="rx-chip">{PLATFORM_LABEL[u]}</span>)
                          : <span className="rx-hint">no platform</span>}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="rx-card">
              <div className="rx-card-h">
                <div>
                  <h2>Platforms</h2>
                  <div className="rx-hint">Which policy scores each platform's new jobs. Jobs already in your lists keep their score. Turning auto-approve on or off stays on each platform, under Job Platforms → Configuration → Apply.</div>
                </div>
              </div>
              <div className="rx-scroll">
                <table className="rx-table rx-matrix">
                  <thead>
                    <tr><th rowSpan={2}>Platform</th><th rowSpan={2}>Policy</th><th colSpan={DATA_POINTS.length} className="rx-group-th">Data it sends</th></tr>
                    <tr>{DATA_POINTS.map(([, label]) => <th key={label} className="c">{label}</th>)}</tr>
                  </thead>
                  <tbody>
                    {platforms.map(pl => {
                      return (
                        <tr key={pl.id}>
                          <td style={{ fontWeight: 550, whiteSpace: 'nowrap' }}>{pl.label}</td>
                          <td>
                            <select aria-label={`Policy for ${pl.label}`} value={assign?.[pl.id] || 'default'} onChange={e => reassign(pl.id, e.target.value)}>
                              {policies.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                            </select>
                          </td>
                          {DATA_POINTS.map(([key, label]) => {
                            const sent = key === true || pl.sends[key];
                            return (
                              <td key={label} className="c">
                                <span className={`rx-dot ${sent ? 'yes' : 'no'}`} title={sent ? `${pl.label} sends ${label.toLowerCase()}` : `${pl.label} doesn't send ${label.toLowerCase()} — rules that need it are skipped`}
                                  aria-label={`${label}: ${sent ? 'sent' : 'not sent'}`}>
                                  <i className={`ti ${sent ? 'ti-check' : 'ti-minus'}`} />
                                </span>
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>
    </Layout>
  );
}

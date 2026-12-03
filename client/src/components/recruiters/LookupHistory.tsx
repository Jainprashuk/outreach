import { createPortal } from 'react-dom';
import { useCallback, useEffect, useState } from 'react';
import { useToast } from '../../context/ToastContext';
import {
  findRecruiterEmailApi, findRecruiterEmailsApi, findRecruiterLinkedinAnyApi, listLookupsApi, personLookupsApi,
  type LookupKind, type LookupQuery, type LookupStatus, type LookupSummaryKind, type RecruiterLookup, type RecruiterRow,
} from '../../lib/api';

// The history of recruiter lookups: every LinkedIn search and email guess, found or
// not (models/RecruiterLookup.js). Shared by the Recruiters tab's "Lookup history"
// view and the per-person history modal.

const STATUS: Record<LookupStatus, { label: string; cls: string }> = {
  found: { label: 'Found', cls: 'badge-sent' },
  exists: { label: 'Already had', cls: 'badge-seen' },
  none: { label: 'Not found', cls: 'badge-closed' },
  'needs-domain': { label: 'Needs domain', cls: 'badge-pending' },
  skipped: { label: 'Skipped', cls: 'badge-closed' },
  blocked: { label: 'Blocked', cls: 'badge-blocked' },
  capped: { label: 'Daily cap', cls: 'badge-pending' },
  error: { label: 'Failed', cls: 'badge-bounced' },
};
const TRIGGER: Record<string, string> = {
  manual: 'you', bulk: 'you (bulk)', picked: 'you picked the domain', 'jobs-page': 'Jobs page',
  approved: 'auto: job approved', recruiter_action: 'auto: recruiter acted', all: 'auto: new job',
};
const DOMAIN_VIA: Record<string, string> = {
  'their-email': 'from their own email', 'exact-match': 'exact company match', picked: 'you picked',
};
const PATTERN_SOURCE: Record<string, string> = {
  own: 'your contacts', leads: 'your leads', github: 'GitHub', website: 'company website', hunter: 'Hunter',
  default: 'default guess', manual: 'shown on the job', web: 'web search', gravatar: 'Gravatar', directory: 'directory', set: 'set by you',
};

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** What a lookup tried, in one line. */
function detail(l: RecruiterLookup) {
  if (l.kind === 'linkedin') {
    const parts = [l.query && `searched ${l.query}`, l.provider && `on ${l.provider}`].filter(Boolean);
    return parts.join(' ');
  }
  const parts: string[] = [];
  if (l.domain) parts.push(`${l.domain}${l.domainVia ? ` (${DOMAIN_VIA[l.domainVia] || l.domainVia})` : ''}`);
  if (l.pattern) parts.push(`format ${l.pattern}${l.patternSource ? ` from ${PATTERN_SOURCE[l.patternSource] || l.patternSource}` : ''}`);
  if (l.confidence) parts.push(`${l.confidence} confidence`);
  return parts.join(' · ');
}

function Retry({ l, onDone }: { l: RecruiterLookup; onDone: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  if (!l.jobId) return null;
  const ref = { jobId: l.jobId, key: l.key };
  const run = async (tag: string, fn: () => Promise<string>) => {
    setBusy(tag);
    try { toast(await fn(), 'info'); onDone(); }
    catch (e) { toast(e instanceof Error ? e.message : 'Lookup failed', 'error'); }
    finally { setBusy(null); }
  };

  if (l.kind === 'linkedin' && ['none', 'error', 'capped'].includes(l.status)) {
    return (
      <button className="btn btn-xs" type="button" disabled={!!busy} title="Search again (uses one search credit)"
        onClick={() => run('li', async () => {
          const out = await findRecruiterLinkedinAnyApi(ref.jobId, ref.key);
          return out.status === 'found' ? 'Found their LinkedIn' : out.status === 'exists' ? 'Already had their LinkedIn' : 'Still no LinkedIn profile';
        })}>
        <i className="ti ti-refresh" /> {busy ? 'Searching…' : 'Retry'}
      </button>
    );
  }
  if (l.kind === 'email' && l.status === 'needs-domain' && l.candidates?.length) {
    return (
      <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
        {l.candidates.slice(0, 3).map(d => (
          <button key={d} className="btn btn-xs" type="button" disabled={!!busy} title={`Guess the address at ${d}`}
            onClick={() => run(d, async () => {
              const { prospect } = await findRecruiterEmailApi({ ...ref, domain: d });
              return prospect?.email ? `Guessed ${prospect.email}` : 'Couldn’t build an address from that name';
            })}>
            {busy === d ? 'Finding…' : d}
          </button>
        ))}
      </span>
    );
  }
  if (l.kind === 'email' && l.status === 'error') {
    return (
      <button className="btn btn-xs" type="button" disabled={!!busy}
        onClick={() => run('em', async () => {
          const { results } = await findRecruiterEmailsApi([ref]);
          const r = results[0];
          return r?.status === 'found' && r.prospect?.email ? `Guessed ${r.prospect.email}`
            : r?.status === 'needs-domain' ? 'Still needs you to pick the domain' : r?.error || 'No address found';
        })}>
        <i className="ti ti-refresh" /> {busy ? 'Finding…' : 'Retry'}
      </button>
    );
  }
  return null;
}

function LookupTable({ items, showWho, onChanged }: { items: RecruiterLookup[]; showWho: boolean; onChanged: () => void }) {
  return (
    <div className="table-card">
      <table>
        <thead>
          <tr>
            <th>When</th>{showWho && <th>Person</th>}<th>Lookup</th><th>Result</th><th>How</th><th />
          </tr>
        </thead>
        <tbody>
          {items.map(l => {
            const st = STATUS[l.status] || { label: l.status, cls: 'badge-closed' };
            return (
              <tr key={l.id}>
                <td style={{ fontSize: 12, whiteSpace: 'nowrap', color: 'var(--text2)' }}>
                  {when(l.createdAt)}
                  <div style={{ fontSize: 11, color: 'var(--text3)' }}>{TRIGGER[l.trigger] || l.trigger}</div>
                </td>
                {showWho && (
                  <td style={{ fontSize: 12 }}>
                    <div style={{ fontWeight: 500 }}>{l.name || '—'}</div>
                    <div style={{ color: 'var(--text3)' }}>{[l.company, l.jobTitle].filter(Boolean).join(' · ')}</div>
                  </td>
                )}
                <td style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                  <i className={`ti ${l.kind === 'linkedin' ? 'ti-brand-linkedin' : 'ti-mail-search'}`} /> {l.kind === 'linkedin' ? 'LinkedIn' : 'Email'}
                </td>
                <td style={{ fontSize: 12 }}>
                  <span className={`badge ${st.cls}`}>{st.label}</span>
                  {l.kind === 'linkedin' && l.linkedin && (
                    <div><a href={l.linkedin} target="_blank" rel="noreferrer">{l.linkedin.replace(/^https?:\/\/(www\.)?/, '').slice(0, 40)}</a></div>
                  )}
                  {l.kind === 'email' && l.email && <div style={{ fontWeight: 500 }}>{l.email}</div>}
                  {l.error && <div style={{ color: 'var(--text3)' }}>{l.error}</div>}
                </td>
                <td style={{ fontSize: 12, color: 'var(--text2)', maxWidth: 320 }}>{detail(l) || '—'}</td>
                <td style={{ textAlign: 'right' }}><Retry l={l} onDone={onChanged} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SummaryCard({ kind, s }: { kind: LookupKind; s: LookupSummaryKind }) {
  const found = (s.byStatus.found || 0) + (s.byStatus.exists || 0);
  const failed = s.total - found;
  return (
    <div className="stat-card">
      <div className="stat-label"><i className={`ti ${kind === 'linkedin' ? 'ti-brand-linkedin' : 'ti-mail-search'}`} /> {kind === 'linkedin' ? 'LinkedIn lookups' : 'Email lookups'}</div>
      <div className="kpi-value stat-value">{s.total.toLocaleString()}</div>
      <div className="stat-sub">
        {found} found · {failed} not · {s.last30} in 30 days{kind === 'linkedin' ? ` · ${s.credits} search credits` : ''}
      </div>
    </div>
  );
}

/** The Recruiters tab's "Lookup history" view. */
export function LookupHistoryView() {
  const [filter, setFilter] = useState<LookupQuery>({ kind: '', status: '' });
  const [items, setItems] = useState<RecruiterLookup[]>([]);
  const [summary, setSummary] = useState<Record<LookupKind, LookupSummaryKind> | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await listLookupsApi(filter);
      setItems(r.items); setSummary(r.summary); setMore(r.items.length >= 50);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load the history'); }
    finally { setLoading(false); }
  }, [filter]);
  useEffect(() => { load(); }, [load]);

  const loadMore = async () => {
    const last = items[items.length - 1];
    if (!last) return;
    const r = await listLookupsApi({ ...filter, before: last.createdAt });
    setItems(x => [...x, ...r.items]); setMore(r.items.length >= 50);
  };

  return (
    <>
      {summary && (
        <div className="stat-grid" style={{ padding: 0, marginBottom: 14 }}>
          <SummaryCard kind="linkedin" s={summary.linkedin} />
          <SummaryCard kind="email" s={summary.email} />
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, marginBottom: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <select value={filter.kind} onChange={e => setFilter(f => ({ ...f, kind: e.target.value as LookupKind | '' }))} style={{ width: 'auto' }} aria-label="Kind">
          <option value="">LinkedIn and email</option><option value="linkedin">LinkedIn</option><option value="email">Email</option>
        </select>
        <select value={filter.status} onChange={e => setFilter(f => ({ ...f, status: e.target.value as LookupQuery['status'] }))} style={{ width: 'auto' }} aria-label="Result">
          <option value="">Any result</option>
          <option value="found">Found</option>
          <option value="failed">Not found or failed</option>
          <option value="needs-domain">Needs domain</option>
          <option value="error">Failed</option>
        </select>
        <span style={{ fontSize: 12, color: 'var(--text3)' }}>History starts 3 Dec 2026; earlier lookups weren’t recorded.</span>
      </div>
      {loading ? (
        <div className="empty-state"><i className="ti ti-loader" />Loading…</div>
      ) : error ? (
        <div className="empty-state"><i className="ti ti-alert-triangle" />{error}</div>
      ) : items.length === 0 ? (
        <div className="empty-state"><i className="ti ti-history" />No lookups match.</div>
      ) : (
        <>
          <LookupTable items={items} showWho onChanged={load} />
          {more && <div style={{ textAlign: 'center', marginTop: 10 }}><button className="btn btn-sm" type="button" onClick={loadMore}>Load more</button></div>}
        </>
      )}
    </>
  );
}

/** One person's lookups, across every job they posted. */
export function PersonLookupsModal({ row, onClose, onChanged }: { row: RecruiterRow; onClose: () => void; onChanged: () => void }) {
  const [items, setItems] = useState<RecruiterLookup[] | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try { setItems((await personLookupsApi(row.refs.slice(0, 50).map(r => ({ jobId: r.jobId, key: r.key })))).items); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not load the history'); }
  }, [row]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="edit-modal-wrap open" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="edit-modal" role="dialog" aria-modal="true" style={{ maxWidth: 860 }}>
        <div className="reply-modal-header">
          <div>
            <div style={{ fontWeight: 600, fontSize: 15 }}>Lookups for {row.name}</div>
            <div style={{ fontSize: 12, color: 'var(--text2)' }}>Every LinkedIn search and email guess for them, newest first.</div>
          </div>
          <button aria-label="Close" className="btn btn-sm" onClick={onClose} type="button"><i className="ti ti-x" /></button>
        </div>
        <div style={{ padding: '14px 0', maxHeight: '65vh', overflow: 'auto' }}>
          {error ? <div className="empty-state"><i className="ti ti-alert-triangle" />{error}</div>
            : !items ? <div className="empty-state"><i className="ti ti-loader" />Loading…</div>
            : items.length === 0 ? <div className="empty-state"><i className="ti ti-history" />No lookups recorded for them yet.</div>
            : <LookupTable items={items} showWho={false} onChanged={() => { load(); onChanged(); }} />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

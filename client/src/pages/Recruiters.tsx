import { createPortal } from 'react-dom';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import Layout from '../components/Layout';
import Avatar from '../components/Avatar';
import ConfidenceBadge from '../components/ConfidenceBadge';
import { SkeletonRows } from '../components/Skeleton';
import { PlatformTag, PLATFORM_LABEL } from '../components/naukri/platform';
import { LookupHistoryView, PersonLookupsModal } from '../components/recruiters/LookupHistory';
import { useApp } from '../context/AppContext';
import { useToast } from '../context/ToastContext';
import { fmtAgo } from '../components/dashboard/format';
import { CATEGORY_LABELS, CATEGORY_BADGE_CLASS } from '../lib/format';
import {
  backfillRecruitersApi, findRecruiterEmailApi, findRecruiterEmailsApi, findRecruiterLinkedinAnyApi,
  listRecruitersApi, moveProspectsApi, recruitersToOutreachApi, updateProspectApi,
  type CompanyCandidate, type PlatformScope, type RecruiterBoard, type RecruiterRef, type RecruiterRow, type RecruiterStage, type RecruiterUntried,
} from '../lib/api';

// Recruiters the job platforms named, one row per person, and the two ways out:
//   has an address → Move to outreach (pending contacts; Step 2 still approves)
//   only a name    → Find email (company domain → its email format → a guess),
//                    then Move to outreach.
// Most applications are never opened; an email to the person hiring is.

const TABS: { key: RecruiterStage; label: string; icon: string; tip: string }[] = [
  { key: 'has-email', label: 'Has email', icon: 'ti-mail', tip: 'The platform showed their address — ready to move to outreach' },
  { key: 'name-only', label: 'Name only', icon: 'ti-user-question', tip: 'Only a name — find their email from the company’s address format' },
  { key: 'email-found', label: 'Email found', icon: 'ti-mail-check', tip: 'Address guessed — check it, then move to outreach' },
  { key: 'in-outreach', label: 'In outreach', icon: 'ti-send', tip: 'Already a contact' },
];
const POSTED = [{ v: 0, l: 'Any time' }, { v: 2, l: 'Last 2 days' }, { v: 7, l: 'Last 7 days' }, { v: 30, l: 'Last 30 days' }];
const PLATFORMS: PlatformScope[] = ['all', 'naukri', 'instahyre', 'hirist', 'wellfound', 'cutshort'];
const FIND_BATCH = 25;
const DAY = 86400000;

const age = (iso: string | null) => {
  if (!iso) return '';
  const d = Math.floor((Date.now() - new Date(iso).getTime()) / DAY);
  return d <= 0 ? 'today' : d === 1 ? '1d ago' : `${d}d ago`;
};
const exp = (min: number | null, max: number | null) =>
  min == null && max == null ? '' : max == null ? `${min}+ yrs` : `${min ?? 0}–${max} yrs`;
/** The ref for the person's newest job — the one an email should be about. */
const mainRef = (r: RecruiterRow): RecruiterRef => {
  const ref = r.refs.find(x => x.jobId === r.jobs[0]?.id) || r.refs[0];
  return { jobId: ref.jobId, key: ref.key };
};
const scoreClass = (s: number) => (s >= 6 ? 'badge-sent' : s >= 3 ? 'badge-queued' : 'badge-closed');
const CONTACT_LABEL: Record<string, string> = {
  queued: 'Pending approval', sent: 'Emailed', 'follow-up-sent': 'Followed up', replied: 'Replied', 'follow-up-replied': 'Replied',
  bounced: 'Bounced', failed: 'Failed', blocked: 'Blocked', 'in-campaign': 'In a campaign', closed: 'Closed', 'no-openings': 'No openings', 'in-review': 'In review',
};

/** The status badge the Outreach column shows — also what its filter picks from. */
const outreachLabel = (r: RecruiterRow) => {
  const o = r.outreach;
  if (!o) return r.contact ? CONTACT_LABEL[r.contact.status] || r.contact.status : 'Moved';
  return o.status === 'queued' && o.approval === 'pending' ? 'Pending approval' : CONTACT_LABEL[o.status] || o.status;
};
type ColFilters = { person: string; company: string; jobs: string; email: string; outreach: string };
const NO_COL_FILTERS: ColFilters = { person: '', company: '', jobs: '', email: '', outreach: '' };
const has = (hay: (string | null | undefined)[], needle: string) =>
  !needle.trim() || hay.filter(Boolean).join(' ').toLowerCase().includes(needle.trim().toLowerCase());
const matchesCols = (r: RecruiterRow, f: ColFilters) =>
  has([r.name, r.title, r.agency ? 'agency' : ''], f.person)
  && has([r.company, r.recruiterCompany], f.company)
  && has(r.jobs.flatMap(j => [j.title, j.company, PLATFORM_LABEL[j.platform] || j.platform]), f.jobs)
  && has([r.email, r.prospect?.email], f.email)
  && (!f.outreach || outreachLabel(r) === f.outreach);

export default function Recruiters() {
  const toast = useToast();
  const [tab, setTab] = useState<RecruiterStage>('has-email');
  const [platform, setPlatform] = useState<PlatformScope>('all');
  const [posted, setPosted] = useState(0);
  const [applied, setApplied] = useState(false);
  // ?q= (the command palette) fills the search.
  const [linkParams] = useSearchParams();
  const [q, setQ] = useState(() => linkParams.get('q') || '');
  const [qDebounced, setQDebounced] = useState(() => linkParams.get('q') || '');
  const linkQ = linkParams.get('q');
  useEffect(() => { if (linkQ !== null) setQ(linkQ); }, [linkQ]);
  const [board, setBoard] = useState<RecruiterBoard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null); // row id or 'bulk'
  const [moveOpen, setMoveOpen] = useState<RecruiterRow[] | null>(null);
  const [picker, setPicker] = useState<{ row: RecruiterRow; company: string; candidates: CompanyCandidate[] } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [view, setView] = useState<'board' | 'history'>('board');
  const [historyFor, setHistoryFor] = useState<RecruiterRow | null>(null);
  // Name only: people never searched on LinkedIn / never given Find email.
  const [untried, setUntried] = useState<RecruiterUntried | null>(null);
  // In outreach: a filter per column, applied to the loaded rows.
  const [colFilters, setColFilters] = useState<ColFilters>(NO_COL_FILTERS);
  useEffect(() => { if (tab !== 'name-only') setUntried(null); if (tab !== 'in-outreach') setColFilters(NO_COL_FILTERS); }, [tab]);

  useEffect(() => { const t = setTimeout(() => setQDebounced(q), 300); return () => clearTimeout(t); }, [q]);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError('');
    try {
      setBoard(await listRecruitersApi({ platform, q: qDebounced, posted, applied, tab, untried: tab === 'name-only' ? untried : null }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load recruiters');
    } finally { setLoading(false); }
  }, [platform, qDebounced, posted, applied, tab, untried]);

  useEffect(() => { setSelected(new Set()); load(); }, [load]);

  const loaded = board?.rows || [];
  const colFiltered = tab === 'in-outreach' && Object.values(colFilters).some(v => v.trim());
  const rows = useMemo(() => (colFiltered ? loaded.filter(r => matchesCols(r, colFilters)) : loaded), [loaded, colFiltered, colFilters]);
  const outreachOptions = useMemo(() => [...new Set(loaded.map(outreachLabel))].sort(), [loaded]);
  const byId = useMemo(() => new Map(rows.map(r => [r.id, r])), [rows]);
  const picked = [...selected].map(id => byId.get(id)).filter(Boolean) as RecruiterRow[];
  const movable = picked.filter(r => r.stage === 'has-email' || r.stage === 'email-found');
  const findable = picked.filter(r => r.stage === 'name-only');
  const selectable = (r: RecruiterRow) => r.stage !== 'in-outreach';
  const selectableRows = rows.filter(selectable);
  const allChecked = selectableRows.length > 0 && selectableRows.every(r => selected.has(r.id));
  const someChecked = selectableRows.some(r => selected.has(r.id));

  const toggleRow = (id: string, on: boolean) => setSelected(s => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const toggleAll = (on: boolean) => setSelected(on ? new Set(selectableRows.map(r => r.id)) : new Set());

  // ── Journey B: find emails ────────────────────────────────────────────────
  const findEmails = async (list: RecruiterRow[]) => {
    if (!list.length) return;
    setBusy(list.length === 1 ? list[0].id : 'bulk');
    let found = 0, ask: { row: RecruiterRow; company: string; candidates: CompanyCandidate[] } | null = null, askCount = 0;
    const errors: string[] = [];
    try {
      for (let i = 0; i < list.length; i += FIND_BATCH) {
        const chunk = list.slice(i, i + FIND_BATCH);
        const { results } = await findRecruiterEmailsApi(chunk.map(mainRef));
        results.forEach((res, k) => {
          if (res.status === 'found' && res.prospect?.email) found++;
          else if (res.status === 'needs-domain') { askCount++; if (!ask) ask = { row: chunk[k], company: res.company || chunk[k].company, candidates: res.candidates || [] }; }
          else if (res.status === 'error' && res.error) errors.push(res.error);
          else if (res.status === 'found' || res.status === 'skipped') errors.push(`${chunk[k].name}: name too short to build an address`);
        });
      }
      const parts = [found ? `Found ${found} address${found === 1 ? '' : 'es'}` : 'No addresses found'];
      if (askCount) parts.push(`${askCount} need you to pick the company`);
      toast(parts.join(' · ') + (errors.length ? ` · ${errors[0]}` : ''), found ? 'success' : askCount ? 'info' : 'error');
      if (ask) setPicker(ask);
      setSelected(new Set());
      await load(true);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not find emails', 'error');
    } finally { setBusy(null); }
  };

  const pickDomain = async (domain: string) => {
    if (!picker) return;
    const { row } = picker;
    setBusy(row.id);
    try {
      const { prospect } = await findRecruiterEmailApi({ ...mainRef(row), domain });
      toast(prospect?.email ? `Guessed ${prospect.email}` : 'Couldn’t build an address from that name', prospect?.email ? 'success' : 'error');
      setPicker(null);
      await load(true);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not find the email', 'error');
    } finally { setBusy(null); }
  };

  const findLinkedin = async (r: RecruiterRow) => {
    setBusy(r.id);
    try {
      const { jobId, key } = mainRef(r);
      const out = await findRecruiterLinkedinAnyApi(jobId, key);
      toast(out.status === 'found' ? 'Found their LinkedIn' : out.status === 'exists' ? 'Already had their LinkedIn' : 'No LinkedIn profile found', out.status === 'none' ? 'info' : 'success');
      await load(true);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not search LinkedIn', 'error');
    } finally { setBusy(null); }
  };

  const saveEmail = async (r: RecruiterRow, email: string) => {
    if (!r.prospect) return;
    setBusy(r.id);
    try {
      await updateProspectApi(r.prospect.id, { email: email.trim() });
      setEditing(null);
      await load(true);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the address', 'error');
    } finally { setBusy(null); }
  };

  const backfill = async () => {
    setBusy('backfill');
    try {
      const r = await backfillRecruitersApi('all', 60);
      toast(r.queued ? `Asked the worker to read who posted ${r.queued} older job${r.queued === 1 ? '' : 's'}` : 'Every recent job has already been checked', 'info');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not queue the jobs', 'error');
    } finally { setBusy(null); }
  };

  const afterMove = async (msg: string) => {
    toast(msg, 'success');
    setMoveOpen(null);
    setSelected(new Set());
    await load(true);
  };

  const counts = board?.counts;
  const cols = 7;

  return (
    <Layout title="Recruiters" subtitle="The people behind the jobs. Email them directly; most applications are never opened."
      actions={
        <button className="btn btn-sm" type="button" onClick={backfill} disabled={busy === 'backfill'}
          title="Ask the worker who posted your older Instahyre, Hirist and Wellfound jobs (last 60 days)">
          <i className="ti ti-user-search" /> {busy === 'backfill' ? 'Queuing…' : 'Find recruiters for older jobs'}
        </button>
      }>
      <div className="section-head" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div className="nav-tabs" style={{ flex: '1 1 100%', marginBottom: 0 }}>
          {TABS.map(t => (
            <button key={t.key} type="button" title={t.tip} className={`nav-tab${view === 'board' && tab === t.key ? ' active' : ''}`} onClick={() => { setTab(t.key); setView('board'); }}>
              <i className={`ti ${t.icon}`} /> {t.label}
              <span style={{ marginLeft: 5, opacity: 0.6, fontSize: 11 }}>{counts ? counts[t.key] : '·'}</span>
            </button>
          ))}
          <button type="button" title="Every LinkedIn search and email guess, found or not" className={`nav-tab${view === 'history' ? ' active' : ''}`} onClick={() => setView('history')}>
            <i className="ti ti-history" /> History
          </button>
        </div>
        {view === 'board' && <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Search name, company or job" style={{ width: 220 }} />
          <select value={platform} onChange={e => setPlatform(e.target.value as PlatformScope)} style={{ width: 'auto' }} aria-label="Platform">
            {PLATFORMS.map(p => <option key={p} value={p}>{p === 'all' ? 'All platforms' : PLATFORM_LABEL[p]}</option>)}
          </select>
          <select value={posted} onChange={e => setPosted(Number(e.target.value))} style={{ width: 'auto' }} aria-label="Posted">
            {POSTED.map(p => <option key={p.v} value={p.v}>{p.l}</option>)}
          </select>
          <label style={{ display: 'inline-flex', gap: 5, alignItems: 'center', fontSize: 12, whiteSpace: 'nowrap' }}>
            <input type="checkbox" checked={applied} onChange={e => setApplied(e.target.checked)} /> Jobs I applied to
          </label>
        </div>}
      </div>

      {view === 'history' ? <LookupHistoryView /> : <>

      {view === 'board' && tab === 'name-only' && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <span style={{ fontSize: 12, color: 'var(--text2)' }}>Never tried:</span>
          {([
            { k: 'linkedin', icon: 'ti-brand-linkedin', l: 'LinkedIn search', tip: 'People nobody has searched LinkedIn for yet, and whose profile isn’t known' },
            { k: 'email', icon: 'ti-mail-search', l: 'Email search', tip: 'People Find email has never run for' },
          ] as const).map(b => (
            <button key={b.k} type="button" title={b.tip} aria-pressed={untried === b.k}
              className={`btn btn-sm${untried === b.k ? ' btn-primary' : ''}`}
              onClick={() => setUntried(u => (u === b.k ? null : b.k))}>
              <i className={`ti ${b.icon}`} /> {b.l}
              <span style={{ marginLeft: 5, opacity: 0.7, fontSize: 11 }}>{board?.untried ? board.untried[b.k] : '·'}</span>
            </button>
          ))}
          {untried && <button type="button" className="btn btn-sm" onClick={() => setUntried(null)}><i className="ti ti-x" /> Show everyone</button>}
        </div>
      )}

      {tab === 'name-only' && rows.length > 0 && (
        <div className="info-box" style={{ marginBottom: 12 }}>
          <i className="ti ti-info-circle" style={{ flexShrink: 0, marginTop: 1 }} />
          <div>Find email works out the company’s domain and its address format (from your own contacts, replies and public sources) and guesses the address. Guesses are labelled by how sure they are; check low ones before moving.</div>
        </div>
      )}

      <div className="table-card">
        <table>
          <thead>
            <tr>
              <th className="cb-col">
                <input type="checkbox" className="row-cb" checked={allChecked} disabled={selectableRows.length === 0}
                  ref={el => { if (el) el.indeterminate = !allChecked && someChecked; }}
                  onChange={e => toggleAll(e.target.checked)} title="Select everyone in this view" />
              </th>
              <th>Person</th><th>Company</th><th>Jobs</th><th>Email</th>
              {tab === 'in-outreach'
                ? <th>Outreach</th>
                : <th title="How worth emailing they are now — hover a score for why">Priority</th>}
              <th />
            </tr>
            {tab === 'in-outreach' && (
              <tr className="col-filters">
                <th className="cb-col" />
                {(['person', 'company', 'jobs', 'email'] as const).map(k => (
                  <th key={k} style={{ fontWeight: 400 }}>
                    <input type="search" value={colFilters[k]} placeholder="Filter…" aria-label={`Filter ${k}`}
                      onChange={e => setColFilters(f => ({ ...f, [k]: e.target.value }))}
                      style={{ width: '100%', minWidth: 80, fontSize: 12, padding: '3px 6px' }} />
                  </th>
                ))}
                <th style={{ fontWeight: 400 }}>
                  <select value={colFilters.outreach} aria-label="Filter outreach status"
                    onChange={e => setColFilters(f => ({ ...f, outreach: e.target.value }))}
                    style={{ width: '100%', minWidth: 110, fontSize: 12, padding: '3px 6px' }}>
                    <option value="">Any status</option>
                    {outreachOptions.map(o => <option key={o} value={o}>{o}</option>)}
                  </select>
                </th>
                <th style={{ textAlign: 'right', fontWeight: 400 }}>
                  {colFiltered && (
                    <button type="button" className="btn btn-xs" onClick={() => setColFilters(NO_COL_FILTERS)} title="Clear the column filters">
                      <i className="ti ti-x" /> {rows.length}/{loaded.length}
                    </button>
                  )}
                </th>
              </tr>
            )}
          </thead>
          <tbody>
            {loading ? (
              <SkeletonRows rows={8} cols={cols} chipCol={1} />
            ) : error ? (
              <tr><td colSpan={cols}><div className="empty-state"><i className="ti ti-alert-triangle" />{error}</div></td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={cols}><div className="empty-state">
                <i className="ti ti-user-star" />
                {board && board.jobsWithRecruiters === 0
                  ? 'No job has named a recruiter yet. Instahyre, Hirist and Wellfound name them — try “Find recruiters for older jobs”.'
                  : 'No one here matches these filters'}
              </div></td></tr>
            ) : rows.map(r => (
              <tr key={r.id}>
                <td className="cb-col">
                  <input type="checkbox" className="row-cb" checked={selected.has(r.id)} disabled={!selectable(r)}
                    onChange={e => toggleRow(r.id, e.target.checked)} />
                </td>
                <td style={{ maxWidth: 230 }}>
                  <div className="contact-chip">
                    <Avatar name={r.name} />
                    <div style={{ minWidth: 0 }}>
                      <div className="name" style={{ whiteSpace: 'normal' }}>
                        {r.name}
                        {r.linkedin && (
                          <a href={r.linkedin} target="_blank" rel="noreferrer" title="Open their LinkedIn profile" style={{ marginLeft: 5 }}>
                            <i className="ti ti-brand-linkedin" />
                          </a>
                        )}
                      </div>
                      <div className="email" style={{ whiteSpace: 'normal' }}>
                        {r.title || <span style={{ color: 'var(--text3)' }}>Recruiter</span>}
                        {r.agency && <span className="badge badge-closed" style={{ marginLeft: 6 }} title={`Works for ${r.recruiterCompany}, hiring for ${r.company}`}>Agency</span>}
                      </div>
                    </div>
                  </div>
                </td>
                <td style={{ fontSize: 12 }}>
                  <div style={{ fontWeight: 500 }}>{r.company || '—'}</div>
                  {r.agency && <div style={{ color: 'var(--text3)' }}>via {r.recruiterCompany}</div>}
                </td>
                <td style={{ fontSize: 12, maxWidth: 260 }}>
                  <JobCell r={r} />
                </td>
                <td style={{ fontSize: 13, maxWidth: 240 }}>
                  <EmailCell r={r} editing={editing === r.id} busy={busy === r.id}
                    onEdit={() => setEditing(r.id)} onCancel={() => setEditing(null)} onSave={email => saveEmail(r, email)} />
                </td>
                {tab === 'in-outreach' ? (
                  <td style={{ fontSize: 12, minWidth: 170, maxWidth: 220 }}><OutreachCell r={r} /></td>
                ) : (
                  <td>
                    <span className={`badge ${scoreClass(r.score)}`} title={r.reasons.join('\n') || 'No signals'}>{r.score}</span>
                  </td>
                )}
                <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                  <RowActions r={r} busy={busy === r.id}
                    onMove={() => setMoveOpen([r])} onFind={() => findEmails([r])} onLinkedin={() => findLinkedin(r)} onHistory={() => setHistoryFor(r)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {board?.truncated && <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 8 }}>Showing the top {loaded.length}. Narrow the filters to see the rest.</div>}

      <div className={`bulk-bar${selected.size > 0 ? ' visible' : ''}`}>
        <span className="bb-count">{selected.size} selected</span>
        {findable.length > 0 && (
          <button className="btn" type="button" onClick={() => findEmails(findable)} disabled={busy === 'bulk'}>
            <i className="ti ti-mail-search" /> {busy === 'bulk' ? 'Finding…' : `Find emails (${findable.length})`}
          </button>
        )}
        <button className="btn btn-send" type="button" onClick={() => setMoveOpen(movable)} disabled={movable.length === 0}
          title={movable.length === 0 ? 'Find their emails first' : undefined}>
          <i className="ti ti-user-plus" /> Move to outreach{movable.length < selected.size ? ` (${movable.length})` : ''}
        </button>
      </div>

      {moveOpen && moveOpen.length > 0 && (
        <MoveModal rows={moveOpen} onClose={() => setMoveOpen(null)} onDone={afterMove} />
      )}
      </>}

      {historyFor && <PersonLookupsModal row={historyFor} onClose={() => setHistoryFor(null)} onChanged={() => load(true)} />}
      {picker && (
        <DomainPicker company={picker.company} name={picker.row.name} candidates={picker.candidates}
          busy={busy === picker.row.id} onPick={pickDomain} onClose={() => setPicker(null)} />
      )}
    </Layout>
  );
}

// ── Cells ───────────────────────────────────────────────────────────────────

function JobCell({ r }: { r: RecruiterRow }) {
  const j = r.jobs[0];
  if (!j) return <>—</>;
  const appliedAny = r.jobs.some(x => ['applied', 'in-review', 'interviewing', 'offer'].includes(x.applyStatus));
  const seen = r.jobs.find(x => x.naukriStage && x.naukriStage !== 'applied');
  const more = r.jobs.slice(1);
  return (
    <div>
      <div style={{ fontWeight: 500, whiteSpace: 'normal' }}>
        {j.url ? <a href={j.url} target="_blank" rel="noreferrer">{j.title}</a> : j.title}
        {more.length > 0 && (
          <span style={{ color: 'var(--text3)', fontWeight: 400 }} title={more.map(x => `${x.title} (${x.company})`).join('\n')}> +{more.length} more</span>
        )}
      </div>
      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center', marginTop: 3, color: 'var(--text2)' }}>
        <PlatformTag id={j.platform} />
        {j.postedAt && <span>{age(j.postedAt)}</span>}
        {exp(j.experienceMin, j.experienceMax) && <span>· {exp(j.experienceMin, j.experienceMax)}</span>}
        {appliedAny && <span className="badge badge-queued">Applied</span>}
        {seen && <span className="badge badge-sent" title="What the platform says happened to your application">{seen.naukriStage}</span>}
      </div>
    </div>
  );
}

function EmailCell({ r, editing, busy, onEdit, onCancel, onSave }: {
  r: RecruiterRow; editing: boolean; busy: boolean; onEdit: () => void; onCancel: () => void; onSave: (email: string) => void;
}) {
  const guessed = r.prospect?.email || '';
  const [value, setValue] = useState(guessed);
  useEffect(() => { if (editing) setValue(guessed); }, [editing, guessed]);

  if (r.email) {
    return (
      <div>
        <div style={{ wordBreak: 'break-all' }}>{r.email}</div>
        {r.emailKind === 'personal' && <span className="badge badge-closed" title="A personal address — likely an independent or agency recruiter">Personal</span>}
        {r.emailKind === 'role' && <span className="badge badge-closed" title="A shared inbox, not a person">Shared inbox</span>}
      </div>
    );
  }
  if (r.prospect && editing) {
    return (
      <form style={{ display: 'flex', gap: 4 }} onSubmit={e => { e.preventDefault(); onSave(value); }}>
        <input type="email" value={value} onChange={e => setValue(e.target.value)} autoFocus style={{ minWidth: 180 }} disabled={busy}
          onKeyDown={e => { if (e.key === 'Escape') onCancel(); }} />
        <button className="btn btn-xs btn-primary" type="submit" disabled={busy || !value.trim()}><i className="ti ti-check" /></button>
        <button className="btn btn-xs" type="button" onClick={onCancel} disabled={busy}><i className="ti ti-x" /></button>
      </form>
    );
  }
  if (guessed) {
    return (
      <div>
        <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
          <span style={{ wordBreak: 'break-all' }}>{guessed}</span>
          {r.stage === 'email-found' && (
            <button type="button" className="btn btn-xs" onClick={onEdit} title="Correct the address" aria-label="Edit address"><i className="ti ti-pencil" /></button>
          )}
        </div>
        <ConfidenceBadge confidence={r.prospect!.emailConfidence} />
      </div>
    );
  }
  if (r.prospect?.note) return <span style={{ color: 'var(--text3)', fontSize: 12 }}>{r.prospect.note}</span>;
  return <span style={{ color: 'var(--text3)' }}>—</span>;
}

const REPLIED = ['replied', 'follow-up-replied'];
const PROBLEM = ['bounced', 'failed', 'blocked'];
const CAMPAIGN_STATE: Record<string, string> = {
  draft: 'draft', running: 'running', paused: 'paused', completed: 'done', failed: 'failed',
};

/** In outreach: status, what happened when, and the campaign it's in. */
function OutreachCell({ r }: { r: RecruiterRow }) {
  const o = r.outreach;
  if (!o) {
    return r.contact
      ? <Link to="/contacts" className="badge badge-queued">{CONTACT_LABEL[r.contact.status] || r.contact.status}</Link>
      : <span style={{ color: 'var(--text3)' }} title="Moved from Discover; no contact found for this address">Moved</span>;
  }
  const replied = REPLIED.includes(o.status);
  const problem = PROBLEM.includes(o.status);
  const pending = o.status === 'queued' && o.approval === 'pending';
  const label = outreachLabel(r);
  const cls = replied ? 'badge-sent' : problem ? 'badge-rejected' : pending ? 'badge-pending' : 'badge-queued';
  const lines: { icon: string; text: string; title?: string }[] = [];
  if (o.sentAt) lines.push({ icon: 'ti-send', text: `Sent ${fmtAgo(o.sentAt)}`, title: new Date(o.sentAt).toLocaleString() });
  else if (o.addedAt) lines.push({ icon: 'ti-clock', text: `Added ${fmtAgo(o.addedAt)}, not sent`, title: new Date(o.addedAt).toLocaleString() });
  if (o.followUpAt) lines.push({ icon: 'ti-repeat', text: `Followed up ${fmtAgo(o.followUpAt)}`, title: new Date(o.followUpAt).toLocaleString() });
  if (o.repliedAt) lines.push({ icon: 'ti-message-reply', text: `Replied ${fmtAgo(o.repliedAt)}`, title: new Date(o.repliedAt).toLocaleString() });
  if (o.cardViews > 0) lines.push({ icon: 'ti-eye', text: `Opened your card${o.cardViews > 1 ? ` ×${o.cardViews}` : ''}` });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'flex-start' }}>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        <Link to={replied ? '/mailbox' : `/contacts?q=${encodeURIComponent(r.email || r.prospect?.email || r.name)}`}
          className={`badge ${cls}`} title={o.problem || 'Open the contact'}>{label}</Link>
        {o.replyCategory && (
          <span className={`badge ${CATEGORY_BADGE_CLASS[o.replyCategory] || 'badge-queued'}`}>{CATEGORY_LABELS[o.replyCategory] || o.replyCategory}</span>
        )}
        {o.action === 'needs-you' && <span className="badge badge-noopenings" title="Waiting on your answer in the Mailbox">Needs you</span>}
      </div>
      {lines.map(l => (
        <span key={l.text} title={l.title} style={{ color: 'var(--text2)', whiteSpace: 'nowrap' }}>
          <i className={`ti ${l.icon}`} style={{ marginRight: 4, color: 'var(--text3)' }} />{l.text}
        </span>
      ))}
      {problem && o.problem && (
        <span style={{ color: 'var(--red)', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 210, whiteSpace: 'nowrap' }} title={o.problem}>{o.problem}</span>
      )}
      {o.campaign && (
        <Link to={`/campaigns/${o.campaign.id}`} style={{ color: 'var(--text2)', maxWidth: 210, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={`${o.campaign.name} — ${o.campaign.status}${o.campaign.row === 'pending' ? ', waiting to be released' : ''}`}>
          <i className="ti ti-speakerphone" style={{ marginRight: 4, color: 'var(--text3)' }} />
          {o.campaign.name}
          <span style={{ color: o.campaign.status === 'paused' || o.campaign.status === 'failed' ? 'var(--red)' : 'var(--text3)' }}>
            {' '}· {CAMPAIGN_STATE[o.campaign.status] || o.campaign.status}{o.campaign.row === 'pending' ? ', queued' : ''}
          </span>
        </Link>
      )}
    </div>
  );
}

function RowActions({ r, busy, onMove, onFind, onLinkedin, onHistory }: {
  r: RecruiterRow; busy: boolean; onMove: () => void; onFind: () => void; onLinkedin: () => void; onHistory: () => void;
}) {
  const liTried = r.refs.some(x => x.linkedinTried);
  const last = r.lookups?.last;
  return (
    <div style={{ display: 'inline-flex', gap: 6 }}>
      {r.lookups && (
        <button className="btn btn-xs" type="button" onClick={onHistory} aria-label="Lookup history"
          title={`${r.lookups.n} lookup${r.lookups.n === 1 ? '' : 's'} — last: ${last?.kind === 'linkedin' ? 'LinkedIn' : 'email'}, ${last?.status.replace('-', ' ')}, ${last ? new Date(last.at).toLocaleDateString() : ''}`}>
          <i className="ti ti-history" /> {r.lookups.n}
        </button>
      )}
      {!r.linkedin && r.name && r.stage !== 'in-outreach' && (
        <button className="btn btn-xs" type="button" onClick={onLinkedin} disabled={busy}
          aria-label={liTried ? 'Retry LinkedIn search' : 'Find LinkedIn'}
          title={liTried ? 'Searched before and not found — search LinkedIn again (one search credit)' : 'Search for their LinkedIn profile (uses one search credit)'}>
          <i className="ti ti-brand-linkedin" />{liTried && <i className="ti ti-refresh" style={{ fontSize: 11 }} />}
        </button>
      )}
      {r.stage === 'name-only' && (
        <button className="btn btn-xs btn-primary" type="button" onClick={onFind} disabled={busy}
          title="Work out the company’s email format and guess their address. Nothing is sent.">
          <i className="ti ti-mail-search" /> {busy ? 'Finding…' : 'Find email'}
        </button>
      )}
      {(r.stage === 'has-email' || r.stage === 'email-found') && (
        <button className="btn btn-xs btn-send" type="button" onClick={onMove} disabled={busy}
          title="Add as a pending contact. Nothing is sent until you approve it in Step 2.">
          <i className="ti ti-user-plus" /> Move to outreach
        </button>
      )}
    </div>
  );
}

// ── Modals ──────────────────────────────────────────────────────────────────

function useEscape(onClose: () => void, disabled: boolean) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !disabled) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, disabled]);
}

function MoveModal({ rows, onClose, onDone }: { rows: RecruiterRow[]; onClose: () => void; onDone: (msg: string) => void }) {
  const app = useApp();
  const options = Object.entries(app.templates).map(([key, t]) => ({ key, name: t.name, usesJob: /\{\{\s*jobTitle\s*\}\}/.test(`${t.subject} ${t.body}`) }));
  // A template that names the job reads best for a recruiter; prefer one.
  const preferred = options.find(o => o.usesJob) || options[0];
  const [template, setTemplate] = useState(preferred?.key || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEscape(onClose, saving);
  useEffect(() => { if (!template && preferred) setTemplate(preferred.key); }, [options.length]);

  const direct = rows.filter(r => r.stage === 'has-email');
  const guessed = rows.filter(r => r.stage === 'email-found' && r.prospect);
  const low = guessed.filter(r => r.prospect!.emailConfidence === 'low').length;
  const personal = direct.filter(r => r.emailKind === 'personal').length;

  const confirm = async () => {
    setSaving(true); setError('');
    try {
      let created = 0, dupes = 0, blocked = 0, notReady = 0;
      if (direct.length) {
        const a = await recruitersToOutreachApi(direct.map(mainRef), template);
        created += a.created; dupes += a.duplicates; blocked += a.blocked;
      }
      if (guessed.length) {
        const b = await moveProspectsApi(guessed.map(r => r.prospect!.id), template);
        created += b.moved; dupes += (b.duplicates || 0) + (b.alreadyMoved || 0); blocked += b.blocked || 0; notReady += b.notReady || 0;
      }
      const parts = [`Moved ${created} to outreach`];
      if (dupes) parts.push(`${dupes} already there`);
      if (blocked) parts.push(`${blocked} blocklisted`);
      if (notReady) parts.push(`${notReady} not ready`);
      onDone(parts.join(' · ') + (created ? '. Approve them in Step 2 to send.' : ''));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not move them');
      setSaving(false);
    }
  };

  return createPortal(
    <div className="edit-modal-wrap open" onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div className="edit-modal" role="dialog" aria-modal="true" style={{ maxWidth: 560 }}>
        <div className="reply-modal-header">
          <div>
            <div style={{ fontWeight: 600, fontSize: 15 }}>Move {rows.length} recruiter{rows.length === 1 ? '' : 's'} to outreach</div>
            <div style={{ fontSize: 12, color: 'var(--text2)' }}>They become pending contacts, with the job attached for {'{{jobTitle}}'}. Nothing is sent until you approve them in Step 2.</div>
          </div>
          <button aria-label="Close" className="btn btn-sm" onClick={onClose} type="button" disabled={saving}><i className="ti ti-x" /></button>
        </div>
        <div style={{ padding: '14px 0' }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            {direct.length > 0 && <span className="contact-count-badge">Address from the platform: {direct.length}</span>}
            {guessed.length > 0 && <span className="contact-count-badge">Guessed address: {guessed.length}</span>}
            {low > 0 && <span className="contact-count-badge" title="No evidence for this company's format yet — a bounce is likely">Low confidence: {low}</span>}
            {personal > 0 && <span className="contact-count-badge">Personal address: {personal}</span>}
          </div>
          <div className="form-group">
            <label className="form-label">Template</label>
            <select value={template} onChange={e => setTemplate(e.target.value)}>
              {options.length === 0 && <option value="">No templates — create one first</option>}
              {options.map(t => <option key={t.key} value={t.key}>{t.name}{t.usesJob ? ' · names the job' : ''}</option>)}
            </select>
            {options.length === 0
              ? <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6 }}><Link to="/templates">Create a template</Link></div>
              : !options.some(o => o.usesJob) && (
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6 }}>
                  Tip: a template with {'{{jobTitle}}'} (“I applied for {'{{jobTitle}}'} at {'{{company}}'}…”) gets more replies from recruiters.
                </div>
              )}
          </div>
          {error && <div className="info-box danger"><i className="ti ti-alert-triangle" /><div>{error}</div></div>}
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn" type="button" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn-primary" type="button" onClick={confirm} disabled={saving || !template}>
            {saving ? <><i className="ti ti-loader" /> Moving…</> : <><i className="ti ti-user-plus" /> Move to outreach</>}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function DomainPicker({ company, name, candidates, busy, onPick, onClose }: {
  company: string; name: string; candidates: CompanyCandidate[]; busy: boolean; onPick: (domain: string) => void; onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  useEscape(onClose, busy);
  return createPortal(
    <div className="edit-modal-wrap open" onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="edit-modal" role="dialog" aria-modal="true" style={{ maxWidth: 480 }}>
        <div className="reply-modal-header">
          <div>
            <div style={{ fontWeight: 600, fontSize: 15 }}>Which company is “{company || 'this'}”?</div>
            <div style={{ fontSize: 12, color: 'var(--text2)' }}>Pick its email domain to guess {name}’s address. The app couldn’t be sure on its own.</div>
          </div>
          <button aria-label="Close" className="btn btn-sm" onClick={onClose} type="button" disabled={busy}><i className="ti ti-x" /></button>
        </div>
        <div style={{ padding: '14px 0', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {candidates.length === 0 && <div style={{ fontSize: 12, color: 'var(--text3)' }}>No matches found — type the domain below.</div>}
          {candidates.map(c => (
            <button key={c.domain} type="button" className="btn" disabled={busy} onClick={() => onPick(c.domain)}
              style={{ justifyContent: 'space-between', display: 'flex', width: '100%' }}>
              <span><strong>{c.domain}</strong>{c.name && <span style={{ color: 'var(--text2)' }}> · {c.name}</span>}</span>
              <span style={{ fontSize: 11, color: 'var(--text3)' }}>
                {c.source === 'contacts' ? `${c.contacts} of your contacts` : c.source === 'directory' ? 'company directory' : 'guess'}
              </span>
            </button>
          ))}
          <form style={{ display: 'flex', gap: 6, marginTop: 8 }} onSubmit={e => { e.preventDefault(); if (typed.trim()) onPick(typed.trim()); }}>
            <input type="text" value={typed} onChange={e => setTyped(e.target.value)} placeholder="or type it, e.g. acme.com" disabled={busy} style={{ flex: 1 }} />
            <button className="btn btn-primary" type="submit" disabled={busy || !typed.trim()}>{busy ? 'Finding…' : 'Use'}</button>
          </form>
        </div>
      </div>
    </div>,
    document.body,
  );
}

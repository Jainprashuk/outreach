import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { companyHref } from '../lib/companyLink';
import Layout from '../components/Layout';
import Avatar from '../components/Avatar';
import InterviewDetailModal from '../components/InterviewDetailModal';
import MoveToInterviewModal from '../components/MoveToInterviewModal';
import { FollowUpButton, OutcomeButtons } from '../components/OutcomeButtons';
import { useToast } from '../context/ToastContext';
import { SkeletonRows } from '../components/Skeleton';
import { useInterviews } from '../context/InterviewContext';
import { interviewFileUrl, type Interview, type InterviewStatus } from '../lib/api';
import {
  daysSinceActivity, INTERVIEW_BADGE_CLASS, INTERVIEW_STATUS_LABELS, INTERVIEW_STATUS_ORDER,
  isFollowUpDue, isInterviewSoon, isTerminal, isUpcoming, MODE_ICON, MODE_LABELS, needsOutcome,
  reminderCount, whenLabel, type ReminderSet,
} from '../lib/interviews';

type Tab = 'action' | 'upcoming' | 'active' | 'closed' | 'all';

const TAB_LABELS: Record<Tab, string> = {
  action: 'Needs action',
  upcoming: 'Upcoming',
  active: 'In play',
  closed: 'Selected / Rejected',
  all: 'All',
};

const TABS: Tab[] = ['action', 'upcoming', 'active', 'closed', 'all'];
const isTab = (t: string | null): t is Tab => !!t && (TABS as string[]).includes(t);

type Why = 'soon' | 'outcome' | 'followUp';
const whyOf = (iv: Interview, r: ReminderSet): Why | null =>
  r.soon.some(x => x.id === iv.id) ? 'soon'
    : r.outcome.some(x => x.id === iv.id) ? 'outcome'
    : r.followUp.some(x => x.id === iv.id) ? 'followUp' : null;

const matchesTab = (iv: Interview, tab: Tab, r: ReminderSet) => {
  if (tab === 'all') return true;
  if (tab === 'action') return whyOf(iv, r) !== null;
  if (tab === 'active') return !isTerminal(iv);
  if (tab === 'upcoming') return isUpcoming(iv);
  return isTerminal(iv);
};

const t = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0);
const WHY_ORDER: Record<Why, number> = { soon: 0, outcome: 1, followUp: 2 };

/** Each tab's natural order. */
const sortFor = (tab: Tab, r: ReminderSet) => (a: Interview, b: Interview) => {
  if (tab === 'action') {
    const wa = WHY_ORDER[whyOf(a, r)!] ?? 9, wb = WHY_ORDER[whyOf(b, r)!] ?? 9;
    if (wa !== wb) return wa - wb;
    return wa === 2 ? t(a.lastActivityAt) - t(b.lastActivityAt) : t(a.interviewAt) - t(b.interviewAt);
  }
  if (tab === 'upcoming') return t(a.interviewAt) - t(b.interviewAt);
  if (tab === 'closed') return t(b.lastActivityAt) - t(a.lastActivityAt);
  // In play / All: anything with a date ahead first (soonest), then most recently touched.
  const ua = isUpcoming(a) ? 0 : 1, ub = isUpcoming(b) ? 0 : 1;
  if (ua !== ub) return ua - ub;
  if (ua === 0) return t(a.interviewAt) - t(b.interviewAt);
  return t(b.lastActivityAt) - t(a.lastActivityAt);
};

const ago = (iso: string | null) => {
  if (!iso) return '';
  const d = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d}d ago`;
};

export default function Interviews() {
  const store = useInterviews();
  const toast = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const r = store.reminders;
  const needsAction = reminderCount(r);

  // Tab lives in the URL (?tab=) so the Dashboard, the popup and the nav can
  // deep-link. With none given: "Needs action" when it has anything, else In play.
  const urlTab = params.get('tab');
  const tab: Tab = isTab(urlTab) ? urlTab : (needsAction > 0 || store.suggestions.length > 0 ? 'action' : 'active');
  const setTab = (next: Tab) => {
    const p = new URLSearchParams(params);
    p.set('tab', next);
    setParams(p, { replace: true });
  };
  const [trackingJob, setTrackingJob] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | InterviewStatus>('');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  // Deep link from the reminder popup: /interviews?open=<id>
  useEffect(() => {
    const open = params.get('open');
    if (!open) return;
    setDetailId(open);
    const p = new URLSearchParams(params);
    p.delete('open');
    setParams(p, { replace: true });
  }, [params, setParams]);

  const counts = useMemo(() => {
    const out = {} as Record<Tab, number>;
    TABS.forEach(x => { out[x] = store.interviews.filter(iv => matchesTab(iv, x, r)).length; });
    return out;
  }, [store.interviews, r]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return store.interviews.filter(iv => {
      if (!matchesTab(iv, tab, r)) return false;
      if (statusFilter && iv.status !== statusFilter) return false;
      if (!q) return true;
      return (iv.name + iv.email + iv.company + iv.role + iv.phone).toLowerCase().includes(q);
    }).sort(sortFor(tab, r));
  }, [store.interviews, tab, statusFilter, search, r]);

  const trackJob = async (jobId: string) => {
    setTrackingJob(jobId);
    try {
      const { interview, existed } = await store.trackJob(jobId);
      toast(existed ? 'Already in Interviews — opening it' : `${interview.company || interview.name} moved to Interviews`, 'success');
      setDetailId(interview.id);
    } catch (e: any) {
      toast('Could not move: ' + e.message, 'error');
    } finally {
      setTrackingJob(null);
    }
  };

  const notInterview = async (jobId: string) => {
    try { await store.dismissSuggestion(jobId); } catch (e: any) { toast('Could not hide: ' + e.message, 'error'); }
  };

  const whyCell = (iv: Interview) => {
    const why = whyOf(iv, r);
    if (why === 'soon') return (
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--amber)', fontWeight: 600, fontSize: 12 }}>{whenLabel(iv.interviewAt)}</span>
        {iv.meetingLink && (
          <a className="btn btn-xs" href={iv.meetingLink} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>
            <i className="ti ti-external-link" /> Join
          </a>
        )}
      </div>
    );
    if (why === 'outcome') return (
      <div>
        <div style={{ color: 'var(--amber)', fontWeight: 600, fontSize: 12, marginBottom: 4 }}>How did it go?</div>
        <OutcomeButtons interview={iv} />
      </div>
    );
    if (why === 'followUp') return (
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--amber)', fontSize: 12 }}>
          {iv.remindAt ? 'Follow-up date reached' : `Follow up · ${daysSinceActivity(iv)}d quiet`}
        </span>
        <FollowUpButton interview={iv} />
      </div>
    );
    return null;
  };
  const showWhy = tab === 'action';

  const detail = detailId ? store.interviews.find(iv => iv.id === detailId) || null : null;
  // A stale deep link (deleted record) shouldn't leave an invisible open modal.
  useEffect(() => { if (detailId && store.loaded && !detail) setDetailId(null); }, [detailId, detail, store.loaded]);

  const busy = !store.loaded && store.interviews.length === 0;

  const docChip = (iv: Interview, kind: 'cv' | 'jd', icon: string) => {
    const file = iv[kind];
    return file ? (
      <a href={interviewFileUrl(iv.id, kind)} onClick={e => e.stopPropagation()}
        title={`${kind.toUpperCase()}: ${file.filename}`}
        style={{ fontSize: 10, padding: '1px 6px', borderRadius: 999, background: 'var(--bg2)', color: 'var(--text2)', textDecoration: 'none' }}>
        <i className={`ti ${icon}`} /> {kind.toUpperCase()}
      </a>
    ) : null;
  };

  return (
    <Layout
      title="Interviews"
      subtitle="People who actually got back to you — tracked separately, with the original contact or lead left untouched."
      actions={
        <button className="btn btn-sm btn-primary" type="button" onClick={() => setAdding(true)}>
          <i className="ti ti-plus" /> Add manually
        </button>
      }
    >
      {store.error && (
        <div className="info-box" style={{ background: 'var(--red-bg)', color: 'var(--red)', borderColor: 'transparent' }}>
          <i className="ti ti-alert-triangle" /><span>{store.error}</span>
        </div>
      )}

      {tab === 'action' && store.suggestions.length > 0 && (
        <div className="table-card" style={{ padding: '12px 14px', marginBottom: 14 }}>
          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 2 }}>
            <i className="ti ti-sparkles" style={{ marginRight: 6, color: 'var(--accent)' }} />
            Job sites say these recruiters responded ({store.suggestions.length})
          </div>
          <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 6 }}>
            Move one here in a click — company and role are filled in from the job — or hide it if it isn't an interview.
          </div>
          {store.suggestions.slice(0, 8).map(sg => (
            <div key={sg.jobId} style={{
              display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap',
              padding: '8px 0', borderTop: '1px solid var(--border)',
            }}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  {sg.url
                    ? <a href={sg.url} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit' }}>{sg.title || 'Untitled role'}</a>
                    : (sg.title || 'Untitled role')}
                  <span style={{ fontWeight: 400, color: 'var(--text2)' }}> · {sg.company || 'Unknown company'}</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text3)' }}>
                  <span style={{ textTransform: 'capitalize' }}>{sg.platform}</span>
                  {' · '}<em>{sg.siteText || (sg.stage === 'contacted' ? 'Recruiter contacted you' : 'Shortlisted')}</em>
                  {sg.stageAt ? ` · ${ago(sg.stageAt)}` : ''}
                </div>
              </div>
              <button className="btn btn-xs btn-primary" type="button" disabled={trackingJob === sg.jobId}
                onClick={() => trackJob(sg.jobId)}>
                <i className="ti ti-calendar-event" /> Move to interview
              </button>
              <button className="btn btn-xs" type="button" onClick={() => notInterview(sg.jobId)}>
                Not an interview
              </button>
            </div>
          ))}
          {store.suggestions.length > 8 && (
            <div style={{ fontSize: 12, color: 'var(--text3)', paddingTop: 6 }}>
              and {store.suggestions.length - 8} more — <a href="#" onClick={e => { e.preventDefault(); navigate('/jobs'); }}>see Jobs</a>
            </div>
          )}
        </div>
      )}

      <div className="section-head">
        <div className="nav-tabs">
          {TABS.map(x => (
            <button type="button" key={x} className={`nav-tab${tab === x ? ' active' : ''}`} onClick={() => setTab(x)}>
              {TAB_LABELS[x]}
              <span style={{ marginLeft: 5, opacity: 0.6, fontSize: 11 }}>
                {x === 'action' ? counts.action + store.suggestions.length : counts[x]}
              </span>
            </button>
          ))}
        </div>
        <span className="contact-count-badge">{filtered.length} tracked</span>
      </div>

      <div className="filter-row" style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <input type="text" placeholder="Search name, email, phone, company…" value={search}
          onChange={e => setSearch(e.target.value)} style={{ flex: 1, minWidth: 180, maxWidth: 300 }} />
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as '' | InterviewStatus)}>
          <option value="">All statuses</option>
          {INTERVIEW_STATUS_ORDER.map(s => (
            <option key={s} value={s}>{INTERVIEW_STATUS_LABELS[s]}</option>
          ))}
        </select>
      </div>

      <div className="table-card">
        <table>
          <thead>
            <tr>
              <th>Person</th><th>Company / Role</th><th>Status</th>
              <th>Interview</th>{showWhy ? <th>Next step</th> : <th>Docs</th>}<th>Last update</th>
            </tr>
          </thead>
          <tbody>
            {busy ? (
              <SkeletonRows rows={6} cols={6} chipCol={0} />
            ) : filtered.length === 0 ? (
              <tr><td colSpan={6}><div className="empty-state">
                <i className={tab === 'action' ? 'ti ti-circle-check' : 'ti ti-user-check'} />
                {store.interviews.length === 0
                  ? 'Nobody here yet — use "Move to interview" on a job, contact or lead when they get back to you.'
                  : tab === 'action' ? 'Nothing needs you right now' : 'No interviews match this view'}
              </div></td></tr>
            ) : filtered.map(iv => {
              const stale = isFollowUpDue(iv);
              return (
                <tr key={iv.id} onClick={() => setDetailId(iv.id)} style={{ cursor: 'pointer' }}
                  title="Click to open the full record">
                  <td>
                    <div className="contact-chip">
                      <Avatar name={iv.name} />
                      <div style={{ minWidth: 0 }}>
                        <div className="name">{iv.name}</div>
                        <div className="email">
                          {iv.email || <span style={{ color: 'var(--text3)' }}>no email</span>}
                          {iv.phone ? <span style={{ color: 'var(--text2)' }}> · {iv.phone}</span> : null}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td style={{ color: 'var(--text2)' }}>
                    {iv.company && companyHref(iv)
                      ? <Link to={companyHref(iv)!} onClick={e => e.stopPropagation()} style={{ color: 'inherit' }} title="Everything about this company">{iv.company}</Link>
                      : (iv.company || '—')}
                    {iv.role ? <div style={{ fontSize: 11, color: 'var(--text3)' }}>{iv.role}</div> : null}
                  </td>
                  <td>
                    <span className={`badge ${INTERVIEW_BADGE_CLASS[iv.status]}`}>
                      {INTERVIEW_STATUS_LABELS[iv.status]}
                    </span>
                    {iv.status === 'rejected' && iv.rejectionReason ? (
                      <div style={{ fontSize: 11, color: 'var(--text3)', maxWidth: 200, whiteSpace: 'normal' }}
                        title={iv.rejectionReason}>{iv.rejectionReason}</div>
                    ) : null}
                  </td>
                  <td style={{ color: isInterviewSoon(iv) || needsOutcome(iv) ? 'var(--amber)' : 'var(--text2)', fontWeight: isInterviewSoon(iv) ? 600 : 400 }}>
                    {iv.interviewAt ? (
                      <>
                        <i className={`ti ${MODE_ICON[iv.mode]}`} style={{ marginRight: 4 }}
                          title={MODE_LABELS[iv.mode]} />
                        {whenLabel(iv.interviewAt)}
                        {iv.round ? <div style={{ fontSize: 11, color: 'var(--text3)' }}>{iv.round}</div> : null}
                      </>
                    ) : <span style={{ color: 'var(--text3)' }}>Not scheduled</span>}
                  </td>
                  {showWhy ? (
                    <td onClick={e => e.stopPropagation()} style={{ cursor: 'default' }}>{whyCell(iv)}</td>
                  ) : (
                    <td>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {docChip(iv, 'cv', 'ti-file-cv')}
                        {docChip(iv, 'jd', 'ti-file-description')}
                        {!iv.cv && !iv.jd ? <span style={{ color: 'var(--text3)' }}>—</span> : null}
                      </div>
                    </td>
                  )}
                  <td style={{ color: stale ? 'var(--amber)' : 'var(--text2)', whiteSpace: 'nowrap' }}>
                    {stale && <i className="ti ti-clock-exclamation" style={{ marginRight: 4 }} />}
                    {daysSinceActivity(iv)}d ago
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {detail && <InterviewDetailModal interview={detail} onClose={() => setDetailId(null)} />}
      {adding && (
        <MoveToInterviewModal
          seed={{ sourceType: 'manual', name: '' }}
          onClose={() => setAdding(false)}
          onCreated={(iv) => { setAdding(false); setDetailId(iv.id); }}
        />
      )}
    </Layout>
  );
}

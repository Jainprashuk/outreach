import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Avatar from './Avatar';
import { OutcomeButtons } from './OutcomeButtons';
import { useInterviews } from '../context/InterviewContext';
import type { Interview } from '../lib/api';
import {
  INTERVIEW_BADGE_CLASS, INTERVIEW_STATUS_LABELS, MODE_ICON, MODE_LABELS, whenLabel,
} from '../lib/interviews';

/**
 * The "Interviews need you" popup. Deliberately quiet:
 *  - only urgent items: an interview today/tomorrow, or one that happened and
 *    still has no outcome. Follow-ups live in the nav badge, the Dashboard and
 *    the "Needs action" tab instead;
 *  - at most once a day, and only when one of those items is new to you
 *    (InterviewContext remembers what you've seen, per account, in localStorage);
 *  - never on the Interviews page itself — that page already shows it all.
 */
export default function InterviewReminders() {
  const store = useInterviews();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const onInterviews = pathname.startsWith('/interviews');
  const { popupDue, showReminders, remindersOpen, dismissReminders } = store;

  useEffect(() => {
    if (popupDue && !onInterviews && !remindersOpen) showReminders();
  }, [popupDue, onInterviews, remindersOpen, showReminders]);

  useEffect(() => {
    if (!remindersOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') dismissReminders(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [remindersOpen, dismissReminders]);

  if (!remindersOpen) return null;

  const { soon, outcome } = store.reminders;

  const open = (iv: Interview) => {
    dismissReminders();
    navigate(`/interviews?open=${iv.id}`);
  };

  const row = (iv: Interview, right: React.ReactNode, sub: React.ReactNode) => (
    <div key={iv.id} className="iv-reminder-row" style={{
      display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
      padding: '10px 0', borderBottom: '1px solid var(--border)',
    }}>
      <Avatar name={iv.name} />
      <div style={{ flex: 1, minWidth: 160 }}>
        <div style={{ fontWeight: 600, fontSize: 13 }}>{iv.name}</div>
        <div style={{ fontSize: 12, color: 'var(--text2)' }}>
          {[iv.role, iv.company].filter(Boolean).join(' · ') || 'No company set'}
        </div>
        <div style={{ fontSize: 12, marginTop: 2 }}>{sub}</div>
      </div>
      <span className={`badge ${INTERVIEW_BADGE_CLASS[iv.status]}`} style={{ fontSize: 10 }}>
        {INTERVIEW_STATUS_LABELS[iv.status]}
      </span>
      <div className="iv-reminder-actions" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>{right}</div>
    </div>
  );

  const heading = (text: string) => (
    <div style={{ fontSize: 11, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.4, margin: '16px 0 2px', fontWeight: 600 }}>
      {text}
    </div>
  );

  return (
    <div className="edit-modal-wrap open" onClick={dismissReminders}>
      <div className="edit-modal" role="dialog" aria-modal="true" aria-label="Interviews need you"
        onClick={e => e.stopPropagation()}
        style={{ maxWidth: 640, maxHeight: '85vh', overflowY: 'auto' }}>
        <div className="reply-modal-header">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 15 }}>
              <i className="ti ti-bell-ringing" style={{ marginRight: 6, color: 'var(--accent)' }} />
              Interviews need you
            </div>
            <div style={{ fontSize: 12, color: 'var(--text2)' }}>
              {[soon.length > 0 && `${soon.length} coming up`, outcome.length > 0 && `${outcome.length} waiting for an outcome`]
                .filter(Boolean).join(' · ')}
            </div>
          </div>
          <button aria-label="Close" className="btn btn-sm" type="button" onClick={dismissReminders}><i className="ti ti-x" /></button>
        </div>

        {soon.length > 0 && (
          <>
            {heading('Coming up')}
            {soon.map(iv => row(iv,
              <>
                {iv.meetingLink && (
                  <a className="btn btn-sm" href={iv.meetingLink} target="_blank" rel="noopener noreferrer">
                    <i className="ti ti-external-link" /> Join
                  </a>
                )}
                <button className="btn btn-sm btn-primary" type="button" onClick={() => open(iv)}>Open</button>
              </>,
              <span style={{ color: 'var(--amber)', fontWeight: 600 }}>
                <i className={`ti ${MODE_ICON[iv.mode]}`} style={{ marginRight: 4 }} />
                {whenLabel(iv.interviewAt)}
                {iv.round ? ` · ${iv.round}` : ''}
                {iv.mode ? ` · ${MODE_LABELS[iv.mode]}` : ''}
              </span>,
            ))}
          </>
        )}

        {outcome.length > 0 && (
          <>
            {heading('How did it go?')}
            {outcome.map(iv => row(iv,
              <OutcomeButtons interview={iv} />,
              <span style={{ color: 'var(--text3)' }}>
                {iv.round ? `${iv.round} · ` : ''}{whenLabel(iv.interviewAt)}
              </span>,
            ))}
          </>
        )}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', marginTop: 16, flexWrap: 'wrap' }}>
          <button className="btn btn-sm" type="button"
            onClick={() => { dismissReminders(); navigate('/interviews?tab=action'); }}>
            <i className="ti ti-users-group" /> Open Interviews
          </button>
          <button className="btn btn-sm btn-primary" type="button" onClick={dismissReminders}>
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}

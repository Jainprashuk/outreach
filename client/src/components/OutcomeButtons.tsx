// The two quick actions an interview reminder asks for, shared by the popup,
// the "Needs action" tab and the detail modal:
//   OutcomeButtons  — "How did it go?" once the interview has happened
//   FollowUpButton  — "Followed up", with a choice of when to be reminded next
import { useState } from 'react';
import { useInterviews } from '../context/InterviewContext';
import { useToast } from '../context/ToastContext';
import type { Interview, InterviewStatus } from '../lib/api';
import { FOLLOW_UP_CHOICES, FOLLOW_UP_DAYS } from '../lib/interviews';

const OUTCOMES: Array<{ status: InterviewStatus; label: string; icon: string; cls?: string }> = [
  { status: 'asked-to-schedule', label: 'Next round', icon: 'ti-arrow-right' },
  { status: 'in-process', label: 'Waiting to hear', icon: 'ti-hourglass' },
  { status: 'selected', label: 'Selected', icon: 'ti-trophy', cls: 'btn-primary' },
  { status: 'rejected', label: 'Rejected', icon: 'ti-x' },
];

export function OutcomeButtons({ interview, onDone }: { interview: Interview; onDone?: () => void }) {
  const store = useInterviews();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const pick = async (status: InterviewStatus, label: string) => {
    let rejectionReason: string | undefined;
    if (status === 'rejected') {
      const r = window.prompt(`Why was ${interview.name} a no? (optional — goes into the history)`, '');
      if (r === null) return; // cancelled
      rejectionReason = r.trim();
    }
    const round = interview.round ? `${interview.round} done` : 'Interview done';
    setBusy(true);
    try {
      await store.update(interview.id, {
        status,
        ...(rejectionReason !== undefined ? { rejectionReason } : {}),
        note: status === 'rejected' ? (rejectionReason || `${round} · rejected`) : `${round} · ${label.toLowerCase()}`,
      });
      toast(`${interview.name}: ${label}`, 'success');
      onDone?.();
    } catch (e: any) {
      toast('Could not update: ' + e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {OUTCOMES.map(o => (
        <button key={o.status} type="button" className={`btn btn-xs ${o.cls || ''}`} disabled={busy}
          onClick={e => { e.stopPropagation(); pick(o.status, o.label); }}>
          <i className={`ti ${o.icon}`} /> {o.label}
        </button>
      ))}
    </div>
  );
}

/** "Followed up ▾" — resets the clock and picks when to be reminded next. */
export function FollowUpButton({ interview, small = true }: { interview: Interview; small?: boolean }) {
  const store = useInterviews();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const stageDefault = FOLLOW_UP_DAYS[interview.status as keyof typeof FOLLOW_UP_DAYS] ?? 3;

  const go = async (days: number) => {
    setBusy(true);
    try {
      await store.markFollowedUp(interview.id, undefined, days);
      toast(`Followed up — next reminder in ${days} days`, 'success');
    } catch (e: any) {
      toast('Could not update: ' + e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <select
      className={`btn ${small ? 'btn-xs' : 'btn-sm'}`}
      style={{ width: 'auto' }}
      value=""
      disabled={busy}
      aria-label="Mark followed up and choose the next reminder"
      title="Mark followed up (the status stays the same) and choose when to be reminded next"
      onClick={e => e.stopPropagation()}
      onChange={e => { if (e.target.value) go(Number(e.target.value)); }}
    >
      <option value="">{busy ? 'Saving…' : 'Followed up ▾'}</option>
      {FOLLOW_UP_CHOICES.map(d => (
        <option key={d} value={d}>Remind me in {d} days{d === stageDefault ? ' (usual)' : ''}</option>
      ))}
    </select>
  );
}

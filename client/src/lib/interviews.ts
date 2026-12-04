// Labels, badges and the two reminder rules for the Interviews store.
// Pure functions only — nothing here fetches or mutates.
import type { Interview, InterviewMode, InterviewStatus, WorkMode } from './api';

export const INTERVIEW_STATUS_ORDER: InterviewStatus[] = [
  'initial-discussion', 'assignment', 'asked-to-schedule', 'scheduled', 'in-process', 'selected', 'rejected',
];

export const INTERVIEW_STATUS_LABELS: Record<InterviewStatus, string> = {
  'initial-discussion': 'Initial Discussion',
  'assignment':         'Assignment',
  'asked-to-schedule':  'Asked to Schedule Interview',
  'scheduled':          'Interview Scheduled',
  'in-process':         'Interviews in Process',
  'selected':           'Selected',
  'rejected':           'Rejected',
};

/** Written into statusHistory by "Mark followed up" — a touch, not a status. */
export const FOLLOWED_UP = 'followed-up';

export const historyLabel = (s: string) =>
  s === FOLLOWED_UP ? 'Followed up' : (INTERVIEW_STATUS_LABELS[s as InterviewStatus] || s);

export const historyBadgeClass = (s: string) =>
  s === FOLLOWED_UP ? 'badge-closed' : (INTERVIEW_BADGE_CLASS[s as InterviewStatus] || 'badge-queued');

export const INTERVIEW_BADGE_CLASS: Record<InterviewStatus, string> = {
  'initial-discussion': 'badge-queued',
  'assignment':         'badge-assignment',
  'asked-to-schedule':  'badge-pending',
  'scheduled':          'badge-inreview',
  'in-process':         'badge-iv-process',
  'selected':           'badge-sent',
  'rejected':           'badge-rejected',
};

/** Nothing left to chase — excluded from every reminder. */
export const TERMINAL_STATUSES: InterviewStatus[] = ['selected', 'rejected'];
export const isTerminal = (iv: Interview) => TERMINAL_STATUSES.includes(iv.status);

export const MODE_LABELS: Record<InterviewMode, string> = {
  '': 'Not set', call: 'Phone call', video: 'Video call', onsite: 'On-site',
};

export const WORK_MODE_LABELS: Record<WorkMode, string> = {
  '': 'Not set', remote: 'Remote', hybrid: 'Hybrid', onsite: 'On-site',
};

export const MODE_ICON: Record<InterviewMode, string> = {
  '': 'ti-help-circle', call: 'ti-phone', video: 'ti-video', onsite: 'ti-building',
};

// ── The three reminder rules ─────────────────────────────────────────────────
//
//  soon      — the interview is today or tomorrow and hasn't finished yet
//  outcome   — the interview happened and nothing has been recorded since
//  followUp  — it's gone quiet for longer than this stage normally takes
//
// Only `soon` and `outcome` are urgent enough to open the popup; `followUp`
// lives in the nav badge, the Dashboard and the "Needs action" tab.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** An interview counts as "done" this long after its start time. */
export const INTERVIEW_GRACE_MS = HOUR_MS;

/**
 * Days of silence before a stage needs chasing. Waiting on a take-home or a
 * decision takes longer than waiting for a slot. `scheduled` only applies when no
 * date is set — a booked interview is never "quiet" before it happens.
 */
export const FOLLOW_UP_DAYS: Record<Exclude<InterviewStatus, 'selected' | 'rejected'>, number> = {
  'initial-discussion': 4,
  'assignment':         5,
  'asked-to-schedule':  3,
  'scheduled':          3,
  'in-process':         5,
};

/** Choices offered by "Followed up ▾". */
export const FOLLOW_UP_CHOICES = [3, 7, 14] as const;

const ts = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : NaN);

/** The interview's start time is still ahead (or under an hour ago). */
const isAhead = (iv: Interview, now: number) =>
  !!iv.interviewAt && ts(iv.interviewAt) + INTERVIEW_GRACE_MS > now;

/**
 * The interview has happened and nothing has been recorded since — "How did it
 * go?". Any edit after the slot (an outcome, a new date, a note) clears it.
 */
export function needsOutcome(iv: Interview, now = Date.now()): boolean {
  if (isTerminal(iv) || !iv.interviewAt) return false;
  const at = ts(iv.interviewAt);
  return now >= at + INTERVIEW_GRACE_MS && ts(iv.lastActivityAt) < at;
}

/** When the next follow-up is due, or null for a closed / booked-ahead interview. */
export function followUpDueAt(iv: Interview, now = Date.now()): number | null {
  if (isTerminal(iv)) return null;
  if (iv.remindAt) return ts(iv.remindAt);
  if (iv.status === 'scheduled' && isAhead(iv, now)) return null;
  if (needsOutcome(iv, now)) return null; // asked differently: "How did it go?"
  const days = FOLLOW_UP_DAYS[iv.status as keyof typeof FOLLOW_UP_DAYS] ?? 3;
  return ts(iv.lastActivityAt) + days * DAY_MS;
}

/** Time to chase: the stage's quiet period (or the date you picked) has passed. */
export function isFollowUpDue(iv: Interview, now = Date.now()): boolean {
  const due = followUpDueAt(iv, now);
  return due !== null && now >= due;
}

export const daysSinceActivity = (iv: Interview, now = Date.now()) =>
  Math.floor((now - ts(iv.lastActivityAt)) / DAY_MS);

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** Whole calendar days from today to `iso`. 0 = today, 1 = tomorrow, -1 = yesterday. */
export const calendarDaysUntil = (iso: string, now = new Date()): number => {
  const target = startOfDay(new Date(iso));
  const today = startOfDay(now);
  return Math.round((target.getTime() - today.getTime()) / DAY_MS);
};

/**
 * Due = an interview today or tomorrow that hasn't finished yet. An hour after
 * the start it stops being "coming up" and becomes "How did it go?".
 */
export function isInterviewSoon(iv: Interview, now = new Date()): boolean {
  if (isTerminal(iv) || !iv.interviewAt) return false;
  if (!isAhead(iv, now.getTime())) return false;
  const days = calendarDaysUntil(iv.interviewAt, now);
  return days === 0 || days === 1;
}

/** A future interview, any distance ahead (the "Upcoming" tab). */
export const isUpcoming = (iv: Interview, now = Date.now()) => !isTerminal(iv) && isAhead(iv, now);

/** "Today at 02:30 PM" / "Tomorrow at 10:00 AM" / "Sep 14, 10:00 AM". */
export function whenLabel(iso: string | null, now = new Date()): string {
  if (!iso) return 'Not scheduled';
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  const days = calendarDaysUntil(iso, now);
  if (days === 0) return `Today at ${time}`;
  if (days === 1) return `Tomorrow at ${time}`;
  if (days === -1) return `Yesterday at ${time}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}, ${time}`;
}

// ── Sweeps used by the popup, the nav badge, the Dashboard and the tabs ──────

export interface ReminderSet {
  soon: Interview[];      // interview today or tomorrow, not over yet
  outcome: Interview[];   // interview over, nothing recorded since
  followUp: Interview[];  // quiet longer than the stage allows
}

export const reminderCount = (r: ReminderSet) => r.soon.length + r.outcome.length + r.followUp.length;

/**
 * Each interview lands in at most one list, in priority order soon → outcome →
 * followUp: being reminded twice about the same person is noise.
 */
export function collectReminders(interviews: Interview[], now = new Date()): ReminderSet {
  const t = now.getTime();
  const soon = interviews.filter(iv => isInterviewSoon(iv, now));
  const taken = new Set(soon.map(iv => iv.id));
  const outcome = interviews.filter(iv => !taken.has(iv.id) && needsOutcome(iv, t));
  outcome.forEach(iv => taken.add(iv.id));
  const followUp = interviews.filter(iv => !taken.has(iv.id) && isFollowUpDue(iv, t));
  soon.sort((a, b) => ts(a.interviewAt) - ts(b.interviewAt));
  outcome.sort((a, b) => ts(a.interviewAt) - ts(b.interviewAt));
  followUp.sort((a, b) => (followUpDueAt(a, t) ?? 0) - (followUpDueAt(b, t) ?? 0));
  return { soon, outcome, followUp };
}

/** Popup bookkeeping: one key per urgent item; a new date is a new key. */
export const reminderKeys = (r: Pick<ReminderSet, 'soon' | 'outcome'>) => [
  ...r.soon.map(iv => `soon:${iv.id}:${iv.interviewAt}`),
  ...r.outcome.map(iv => `outcome:${iv.id}:${iv.interviewAt}`),
];

/** Every urgent key this record could produce — marked seen when you edit it yourself. */
export const keysFor = (iv: Interview) => [`soon:${iv.id}:${iv.interviewAt}`, `outcome:${iv.id}:${iv.interviewAt}`];

/**
 * The reverse of toLocalInputValue: a datetime-local value carries no timezone,
 * so it MUST be resolved to an absolute instant in the browser, where "local"
 * means the user's clock. Sending the bare 'YYYY-MM-DDTHH:mm' would let the
 * server parse it in ITS zone — UTC on Vercel — silently shifting every
 * interview time by the user's offset.
 */
export function fromLocalInputValue(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** `<input type="datetime-local">` needs a LOCAL 'YYYY-MM-DDTHH:mm', not an ISO UTC string. */
export function toLocalInputValue(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

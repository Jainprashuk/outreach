// The idle pause (lib/idlePause.js on the server): after 15 days without a
// visit, everything that runs on its own stops until the person presses Continue.
import { apiFetch } from './api';

export interface IdlePauseInfo {
  paused: boolean;
  pausedAt?: string;
  /** Roughly the last visit before the pause. */
  awaySince?: string;
  /** What is paused, in plain lines — the same list the email showed. */
  lines?: string[];
}

export interface IdleResumeResult {
  ok: boolean;
  resumed: boolean;
  jobs?: number;
  jobsNoCredentials?: number;
}

/** Fired after Continue, so the popover and the banner both close. */
export const AUTOMATIONS_RESUMED_EVENT = 'automations:resumed';

export const idlePauseInfoApi = () => apiFetch<IdlePauseInfo>('/api/account/idle-pause');

export const resumeAutomationsApi = () =>
  apiFetch<IdleResumeResult>('/api/account/resume-automations', { method: 'POST', body: '{}' });

export const shortDay = (iso: string) =>
  new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

// ── Admin ────────────────────────────────────────────────────────────────────

export type IdlePauseMode = 'off' | 'dry-run' | 'on';

export interface IdlePauseRow { id: string; email: string; idleDays: number; pauseOn: string }

export interface AdminIdlePauseView {
  config: { mode: IdlePauseMode; liveSince: string | null };
  warnDays: number;
  pauseDays: number;
  /** Would get (dry-run) or are due (on) the day-12 warning. */
  warn: IdlePauseRow[];
  /** Would be (dry-run) or are due to be (on) paused at the next sweep. */
  pause: IdlePauseRow[];
  /** Paused right now. */
  paused: Array<{ id: string; email: string; pausedAt: string }>;
}

export const adminIdlePauseApi = () => apiFetch<AdminIdlePauseView>('/api/admin/idle-pause');

export const adminSetIdlePauseModeApi = (mode: IdlePauseMode) =>
  apiFetch<AdminIdlePauseView>('/api/admin/idle-pause', { method: 'PUT', body: JSON.stringify({ mode }) });

export const adminIdleResumeApi = (id: string) =>
  apiFetch<IdleResumeResult>(`/api/admin/users/${id}/idle-resume`, { method: 'POST', body: '{}' });
